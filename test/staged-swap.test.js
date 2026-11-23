import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runCli } from '../src/cli.js';
import { diffDirectories, syncDirectories } from '../src/skillsync.js';

// All fixtures are synthetic temp directories. Nothing here touches a real skill store.

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkill(rootDir, skillName, content, extraFiles = {}) {
  const skillDir = path.join(rootDir, ...skillName.split('/'));
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf8');
  for (const [relPath, fileContent] of Object.entries(extraFiles)) {
    const fullPath = path.join(skillDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, fileContent, 'utf8');
  }
  return skillDir;
}

function setTreeMtime(dir, date) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) setTreeMtime(full, date);
    else fs.utimesSync(full, date, date);
  }
}

function listNames(dir) {
  return fs.readdirSync(dir).filter((n) => n !== '.skillsync.json').sort();
}

function setupUpdateScenario(t) {
  const src = makeTempDir('skillsync-swap-src-');
  const dst = makeTempDir('skillsync-swap-dst-');
  t.after(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dst, { recursive: true, force: true });
  });
  const srcSkill = writeSkill(
    src,
    'swap-skill',
    '---\nname: swap-skill\ndescription: V2\n---\nVersion 2\n',
    { 'scripts/new.js': 'export const v = 2;\n' },
  );
  const dstSkill = writeSkill(
    dst,
    'swap-skill',
    '---\nname: swap-skill\ndescription: V1\n---\nVersion 1\n',
    { 'scripts/old.js': 'export const v = 1;\n' },
  );
  // Every file gets an explicit mtime so source-vs-target ordering never depends on creation timing.
  setTreeMtime(dstSkill, new Date(Date.now() - 60_000));
  setTreeMtime(srcSkill, new Date());
  return { src, dst, srcSkill, dstSkill };
}

function assertOriginalDestinationIntact(dstSkill) {
  assert.match(fs.readFileSync(path.join(dstSkill, 'SKILL.md'), 'utf8'), /Version 1/);
  assert.equal(fs.existsSync(path.join(dstSkill, 'scripts', 'old.js')), true);
  assert.equal(fs.existsSync(path.join(dstSkill, 'scripts', 'new.js')), false);
}

test('sync --apply keeps the original destination when copying the replacement fails midway', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(t);
  const realCp = fs.cpSync;
  t.mock.method(fs, 'cpSync', (from, to, opts) => {
    realCp(from, to, opts);
    // Simulate a failure after the copy started, leaving a partial replacement behind.
    fs.rmSync(path.join(to, 'scripts', 'new.js'), { force: true });
    throw new Error('simulated copy failure');
  });

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.equal(report.summary.updated, 0);
  assert.equal(report.actions[0].action, 'failed');
  assert.match(report.actions[0].error, /simulated copy failure/);

  assertOriginalDestinationIntact(dstSkill);
  assert.deepEqual(listNames(dst), ['swap-skill']);
  t.mock.restoreAll();
  assert.equal(diffDirectories(src, dst).skills[0].status, 'outdated');
});

test('sync --apply rejects a staged copy whose hash does not match the source', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(t);
  const realCp = fs.cpSync;
  t.mock.method(fs, 'cpSync', (from, to, opts) => {
    realCp(from, to, opts);
    fs.writeFileSync(path.join(to, 'SKILL.md'), 'corrupted in transit\n', 'utf8');
  });

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /verif/i);
  assertOriginalDestinationIntact(dstSkill);
  assert.deepEqual(listNames(dst), ['swap-skill']);
});

test('sync --apply restores the original destination when the final swap fails', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(t);
  const realRename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    calls += 1;
    // Call 1 moves the original aside, call 2 moves the stage into place (fail it).
    if (calls === 2) throw new Error('simulated swap failure');
    return realRename(from, to);
  });

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /simulated swap failure/);
  assertOriginalDestinationIntact(dstSkill);
  assert.deepEqual(listNames(dst), ['swap-skill']);
});

test('sync --apply reports the retained backup when rollback also fails', (t) => {
  const { src, dst } = setupUpdateScenario(t);
  const realRename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    calls += 1;
    if (calls >= 2 && !from.endsWith('.tmp')) throw new Error(`simulated rename failure ${calls}`);
    return realRename(from, to);
  });

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /backup retained at .*\.skillsync-backup-/);
  const backups = listNames(dst).filter((n) => n.startsWith('.skillsync-backup-'));
  assert.equal(backups.length, 1);
  assert.match(fs.readFileSync(path.join(dst, backups[0], 'SKILL.md'), 'utf8'), /Version 1/);
});

test('sync --apply does not replace a destination that changed after the diff', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(t);
  const realRename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    calls += 1;
    if (calls === 1) {
      // Another process edits the destination between the diff and the swap.
      fs.writeFileSync(path.join(from, 'scripts', 'old.js'), 'export const v = 99;\n', 'utf8');
    }
    return realRename(from, to);
  });

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /changed since/i);
  assert.match(fs.readFileSync(path.join(dstSkill, 'scripts', 'old.js'), 'utf8'), /99/);
  assert.deepEqual(listNames(dst), ['swap-skill']);
});

test('a later failure keeps earlier results in the manifest and leaves no staging artifacts', (t) => {
  const src = makeTempDir('skillsync-multi-src-');
  const dst = makeTempDir('skillsync-multi-dst-');
  t.after(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dst, { recursive: true, force: true });
  });
  writeSkill(src, 'a-first', '---\nname: a-first\ndescription: A\n---\nA body\n');
  writeSkill(src, 'b-second', '---\nname: b-second\ndescription: B\n---\nB body\n');

  const realCp = fs.cpSync;
  t.mock.method(fs, 'cpSync', (from, to, opts) => {
    if (from.endsWith('b-second')) throw new Error('simulated copy failure');
    return realCp(from, to, opts);
  });

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.created, 1);
  assert.equal(report.summary.failed, 1);
  assert.equal(fs.existsSync(path.join(dst, 'a-first', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(dst, 'b-second')), false);
  assert.deepEqual(fs.readdirSync(dst).sort(), ['.skillsync.json', 'a-first']);

  const manifest = JSON.parse(fs.readFileSync(path.join(dst, '.skillsync.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.skills), ['a-first']);
});

test('--force replaces a diverged skill through the same staged swap and recovers on failure', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(t);
  setTreeMtime(dstSkill, new Date(Date.now() + 60_000));
  assert.equal(diffDirectories(src, dst).skills[0].status, 'diverged');

  const realCp = fs.cpSync;
  t.mock.method(fs, 'cpSync', (from, to, opts) => {
    realCp(from, to, opts);
    throw new Error('simulated copy failure');
  });
  const failed = syncDirectories(src, dst, { apply: true, force: true });
  assert.equal(failed.summary.failed, 1);
  assertOriginalDestinationIntact(dstSkill);
  t.mock.restoreAll();

  const ok = syncDirectories(src, dst, { apply: true, force: true });
  assert.equal(ok.summary.overwritten, 1);
  assert.equal(ok.summary.failed, 0);
  assert.equal(diffDirectories(src, dst).skills[0].status, 'identical');
  assert.deepEqual(listNames(dst), ['swap-skill']);
});

test('a successful update swaps the new copy in and leaves only the skill and manifest', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(t);
  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.updated, 1);
  assert.equal(report.summary.failed, 0);
  assert.match(fs.readFileSync(path.join(dstSkill, 'SKILL.md'), 'utf8'), /Version 2/);
  assert.equal(fs.existsSync(path.join(dstSkill, 'scripts', 'old.js')), false);
  assert.equal(fs.existsSync(path.join(dstSkill, 'scripts', 'new.js')), true);
  assert.deepEqual(fs.readdirSync(dst).sort(), ['.skillsync.json', 'swap-skill']);
});

test('CLI sync exits non-zero when any skill fails to apply', async (t) => {
  const { src, dst } = setupUpdateScenario(t);
  t.mock.method(fs, 'cpSync', () => {
    throw new Error('simulated copy failure');
  });
  const logs = [];
  const exit = await runCli(['sync', '--from', src, '--to', dst, '--apply', '--json'], {
    stdout: (m) => logs.push(m),
  });
  assert.equal(exit, 1);
  assert.equal(JSON.parse(logs.join('\n')).summary.failed, 1);
});

test('sync dry-run never creates staging or manifest files', (t) => {
  const { src, dst } = setupUpdateScenario(t);
  const before = fs.readdirSync(dst).sort();
  const report = syncDirectories(src, dst);
  assert.equal(report.dryRun, true);
  assert.equal(report.summary.updated, 1);
  assert.deepEqual(fs.readdirSync(dst).sort(), before);
});

test('text output names the failed skill, the attempted action and the reason', async (t) => {
  const { src, dst } = setupUpdateScenario(t);
  t.mock.method(fs, 'cpSync', () => {
    throw new Error('simulated copy failure');
  });
  const logs = [];
  const errs = [];
  const exit = await runCli(['sync', '--from', src, '--to', dst, '--apply'], {
    stdout: (m) => logs.push(m),
    stderr: (m) => errs.push(m),
  });
  assert.equal(exit, 1);
  const out = logs.join('\n');
  assert.match(out, /FAILED update: swap-skill \(outdated\): simulated copy failure/);
  assert.match(out, /1 failed\./);
});

test('a failure before the stage exists surfaces the original error, and non-Error throws are reported', (t) => {
  const { src, dst } = setupUpdateScenario(t);
  t.mock.method(fs, 'cpSync', () => {
    throw 'plain string failure'; // eslint-disable-line no-throw-literal
  });
  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.actions[0].error, 'plain string failure');
  assert.deepEqual(listNames(dst), ['swap-skill']);
});

test('sync refuses to replace the target root itself', (t) => {
  const srcParent = makeTempDir('skillsync-root-src-');
  const dstParent = makeTempDir('skillsync-root-dst-');
  t.after(() => {
    fs.rmSync(srcParent, { recursive: true, force: true });
    fs.rmSync(dstParent, { recursive: true, force: true });
  });
  const src = writeSkill(srcParent, 'one-skill', '---\nname: one-skill\ndescription: V2\n---\nV2\n');
  const dst = writeSkill(dstParent, 'one-skill', '---\nname: one-skill\ndescription: V1\n---\nV1\n');
  setTreeMtime(dst, new Date(Date.now() - 60_000));
  setTreeMtime(src, new Date());

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /not inside the target root/);
  assert.match(fs.readFileSync(path.join(dst, 'SKILL.md'), 'utf8'), /V1/);
  assert.deepEqual(
    fs.readdirSync(dstParent).sort(),
    ['one-skill'],
  );
});
