import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runCli } from '../src/cli.js';
import {
  assertSafeTarget,
  computeSkillSnapshot,
  diffDirectories,
  syncDirectories
} from '../src/skillsync.js';

// All fixtures are synthetic temp directories under the OS temp dir (set TEMP to D:
// for the task). Nothing here touches a real skill store or any global location.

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

function cleanup(t, ...dirs) {
  t.after(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });
}

function setupUpdateScenario(t, extraSrc = {}, extraDst = {}) {
  const src = makeTempDir('skillsync-swap-src-');
  const dst = makeTempDir('skillsync-swap-dst-');
  cleanup(t, src, dst);
  const srcSkill = writeSkill(
    src,
    'swap-skill',
    '---\nname: swap-skill\ndescription: V2\n---\nVersion 2\n',
    { 'scripts/new.js': 'export const v = 2;\n', ...extraSrc }
  );
  const dstSkill = writeSkill(
    dst,
    'swap-skill',
    '---\nname: swap-skill\ndescription: V1\n---\nVersion 1\n',
    { 'scripts/old.js': 'export const v = 1;\n', ...extraDst }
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

function mockCopyFailingOnSecondFile(t) {
  const realCopy = fs.copyFileSync;
  let calls = 0;
  t.mock.method(fs, 'copyFileSync', (from, to, mode) => {
    calls += 1;
    if (calls === 2) throw new Error('simulated copy failure');
    return realCopy(from, to, mode);
  });
}

test('sync --apply keeps the original destination when copying the replacement fails midway', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(t);
  mockCopyFailingOnSecondFile(t);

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
  const realCopy = fs.copyFileSync;
  t.mock.method(fs, 'copyFileSync', (from, to, mode) => {
    realCopy(from, to, mode);
    if (to.endsWith('SKILL.md')) fs.writeFileSync(to, 'corrupted in transit\n', 'utf8');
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

test('an unreadable backup during verification restores the live destination', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(t);
  const realReaddir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (p, opts) => {
    if (String(p).includes('.skillsync-backup-')) {
      throw new Error('simulated read error on backup');
    }
    return realReaddir(p, opts);
  });

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /simulated read error on backup/);
  t.mock.restoreAll();
  assertOriginalDestinationIntact(dstSkill);
  assert.deepEqual(listNames(dst), ['swap-skill']);
});

test('a later failure keeps earlier results in the manifest and leaves no staging artifacts', (t) => {
  const src = makeTempDir('skillsync-multi-src-');
  const dst = makeTempDir('skillsync-multi-dst-');
  cleanup(t, src, dst);
  writeSkill(src, 'a-first', '---\nname: a-first\ndescription: A\n---\nA body\n');
  writeSkill(src, 'b-second', '---\nname: b-second\ndescription: B\n---\nB body\n');

  const realCopy = fs.copyFileSync;
  t.mock.method(fs, 'copyFileSync', (from, to, mode) => {
    if (from.includes('b-second')) throw new Error('simulated copy failure');
    return realCopy(from, to, mode);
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

  mockCopyFailingOnSecondFile(t);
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
  assert.equal(report.manifestError, null);
  assert.deepEqual(report.leftoverBackups, []);
  assert.match(fs.readFileSync(path.join(dstSkill, 'SKILL.md'), 'utf8'), /Version 2/);
  assert.equal(fs.existsSync(path.join(dstSkill, 'scripts', 'old.js')), false);
  assert.equal(fs.existsSync(path.join(dstSkill, 'scripts', 'new.js')), true);
  assert.deepEqual(fs.readdirSync(dst).sort(), ['.skillsync.json', 'swap-skill']);
});

test('CLI sync exits non-zero when any skill fails to apply', async (t) => {
  const { src, dst } = setupUpdateScenario(t);
  t.mock.method(fs, 'copyFileSync', () => {
    throw new Error('simulated copy failure');
  });
  const logs = [];
  const exit = await runCli(['sync', '--from', src, '--to', dst, '--apply', '--json'], {
    stdout: (m) => logs.push(m)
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
  t.mock.method(fs, 'copyFileSync', () => {
    throw new Error('simulated copy failure');
  });
  const logs = [];
  const exit = await runCli(['sync', '--from', src, '--to', dst, '--apply'], {
    stdout: (m) => logs.push(m),
    stderr: () => {}
  });
  assert.equal(exit, 1);
  const out = logs.join('\n');
  assert.match(out, /FAILED update: swap-skill \(outdated\): simulated copy failure/);
  assert.match(out, /1 failed\./);
});

test('non-Error failures are reported and leave no stage behind', (t) => {
  const { src, dst } = setupUpdateScenario(t);
  t.mock.method(fs, 'copyFileSync', () => {
    throw 'plain string failure'; // eslint-disable-line no-throw-literal
  });
  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.actions[0].error, 'plain string failure');
  assert.deepEqual(listNames(dst), ['swap-skill']);
});

test('sync refuses to replace the target root itself', (t) => {
  const srcParent = makeTempDir('skillsync-root-src-');
  const dstParent = makeTempDir('skillsync-root-dst-');
  cleanup(t, srcParent, dstParent);
  const src = writeSkill(srcParent, 'one-skill', '---\nname: one-skill\ndescription: V2\n---\nV2\n');
  const dst = writeSkill(dstParent, 'one-skill', '---\nname: one-skill\ndescription: V1\n---\nV1\n');
  setTreeMtime(dst, new Date(Date.now() - 60_000));
  setTreeMtime(src, new Date());

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /not inside the target root/);
  assert.match(fs.readFileSync(path.join(dst, 'SKILL.md'), 'utf8'), /V1/);
  assert.deepEqual(fs.readdirSync(dstParent).sort(), ['one-skill']);
});

// ----------------------------------------------------------- link and junction safety

test('a junction in the target parent chain cannot redirect writes outside the target root', (t) => {
  const src = makeTempDir('skillsync-link-src-');
  const dst = makeTempDir('skillsync-link-dst-');
  const outside = makeTempDir('skillsync-link-outside-');
  cleanup(t, src, dst, outside);
  writeSkill(src, 'group/inner', '---\nname: inner\ndescription: I\n---\nBody\n');
  // dst/group is a junction to a folder outside the target root.
  fs.symlinkSync(outside, path.join(dst, 'group'), 'junction');

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /link or junction|outside the target root/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing may be written through the junction');
  assert.equal(fs.existsSync(path.join(dst, 'group')), true);
});

test('assertSafeTarget rejects links at any depth and accepts ordinary nested folders', (t) => {
  const root = makeTempDir('skillsync-guard-root-');
  const outside = makeTempDir('skillsync-guard-outside-');
  cleanup(t, root, outside);
  fs.mkdirSync(path.join(root, 'real', 'deeper'), { recursive: true });
  assert.doesNotThrow(() => assertSafeTarget(root, path.join(root, 'real', 'deeper', 'skill')));
  assert.doesNotThrow(() => assertSafeTarget(root, path.join(root, 'not-yet', 'skill')));

  fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
  assert.throws(() => assertSafeTarget(root, path.join(root, 'linked', 'skill')), /link or junction/);
  fs.symlinkSync(outside, path.join(root, 'real', 'deeper', 'leaf'), 'junction');
  assert.throws(() => assertSafeTarget(root, path.join(root, 'real', 'deeper', 'leaf')), /link or junction/);
  assert.throws(() => assertSafeTarget(root, path.join(root, '..', 'elsewhere')), /not inside/);
  assert.throws(() => assertSafeTarget(root, root), /not inside/);
});

test('a link inside a source skill is rejected, never copied or followed', (t) => {
  const { src, dst, srcSkill, dstSkill } = setupUpdateScenario(t);
  const secret = makeTempDir('skillsync-link-secret-');
  cleanup(t, secret);
  fs.writeFileSync(path.join(secret, 'private.txt'), 'private\n', 'utf8');
  fs.symlinkSync(secret, path.join(srcSkill, 'escape'), 'junction');
  setTreeMtime(srcSkill, new Date());

  assert.ok(computeSkillSnapshot(srcSkill).unsafe.includes('escape'));
  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /links and special files are not allowed/);
  assertOriginalDestinationIntact(dstSkill);
  assert.deepEqual(listNames(dst), ['swap-skill']);
  assert.deepEqual(fs.readdirSync(secret), ['private.txt']);
});

// ------------------------------------------------------- hash everything that is copied

test('hidden folders are hashed, copied, and protect local edits from being overwritten', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(
    t,
    { '.provider/config.json': '{"v":2}\n' },
    { '.provider/config.json': '{"v":1}\n' }
  );
  assert.notEqual(
    computeSkillSnapshot(path.join(src, 'swap-skill')).hash,
    computeSkillSnapshot(dstSkill).hash
  );

  // A local edit to hidden config makes the destination diverged, so a plain sync leaves it alone.
  fs.writeFileSync(path.join(dstSkill, '.provider', 'config.json'), '{"local":true}\n', 'utf8');
  setTreeMtime(dstSkill, new Date(Date.now() + 60_000));
  assert.equal(diffDirectories(src, dst).skills[0].status, 'diverged');
  const skipped = syncDirectories(src, dst, { apply: true });
  assert.equal(skipped.summary.skippedDiverged, 1);
  assert.match(fs.readFileSync(path.join(dstSkill, '.provider', 'config.json'), 'utf8'), /local/);

  // --force installs the source including its hidden folder, verified by hash.
  const forced = syncDirectories(src, dst, { apply: true, force: true });
  assert.equal(forced.summary.overwritten, 1);
  assert.match(fs.readFileSync(path.join(dstSkill, '.provider', 'config.json'), 'utf8'), /"v":2/);
  assert.equal(diffDirectories(src, dst).skills[0].status, 'identical');
});

test('a hidden edit between the diff and the swap is not overwritten', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(
    t,
    {},
    { '.provider/config.json': '{"v":1}\n' }
  );
  const realRename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    calls += 1;
    if (calls === 1) {
      fs.writeFileSync(path.join(from, '.provider', 'config.json'), '{"edited":true}\n', 'utf8');
    }
    return realRename(from, to);
  });
  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.failed, 1);
  assert.match(report.actions[0].error, /changed since/i);
  assert.match(fs.readFileSync(path.join(dstSkill, '.provider', 'config.json'), 'utf8'), /edited/);
  assert.match(fs.readFileSync(path.join(dstSkill, 'SKILL.md'), 'utf8'), /Version 1/);
});

test('a hidden-only difference is no longer reported as identical', (t) => {
  const src = makeTempDir('skillsync-hid-src-');
  const dst = makeTempDir('skillsync-hid-dst-');
  cleanup(t, src, dst);
  const body = '---\nname: same\ndescription: Same\n---\nSame\n';
  writeSkill(src, 'same', body, { '.provider/config.json': '{"a":1}\n' });
  writeSkill(dst, 'same', body, { '.provider/config.json': '{"a":2}\n' });
  assert.notEqual(diffDirectories(src, dst).skills[0].status, 'identical');
  writeSkill(dst, 'same', body, { '.provider/config.json': '{"a":1}\n' });
  assert.equal(diffDirectories(src, dst).skills[0].status, 'identical');
});

test('empty folders are part of the hash and are copied', (t) => {
  const src = makeTempDir('skillsync-empty-src-');
  const dst = makeTempDir('skillsync-empty-dst-');
  cleanup(t, src, dst);
  const skill = writeSkill(src, 'with-empty', '---\nname: x\ndescription: y\n---\nB\n');
  const withoutDir = computeSkillSnapshot(skill).hash;
  fs.mkdirSync(path.join(skill, 'assets', 'empty'), { recursive: true });
  assert.notEqual(computeSkillSnapshot(skill).hash, withoutDir);

  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.created, 1);
  assert.equal(fs.statSync(path.join(dst, 'with-empty', 'assets', 'empty')).isDirectory(), true);
  assert.equal(diffDirectories(src, dst).skills[0].status, 'identical');
});

// --------------------------------------------- originals survive until the manifest is published

function failManifestRename(t) {
  const realRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to).endsWith('.skillsync.json')) throw new Error('simulated manifest rename failure');
    return realRename(from, to);
  });
}

test('a manifest publication failure rolls back updates and creations and keeps the originals', (t) => {
  const { src, dst, dstSkill } = setupUpdateScenario(t);
  writeSkill(src, 'brand-new', '---\nname: brand-new\ndescription: N\n---\nNew\n');
  failManifestRename(t);

  const report = syncDirectories(src, dst, { apply: true });
  assert.match(report.manifestError, /manifest could not be published: simulated manifest rename failure/);
  assert.equal(report.summary.failed, 2);
  assert.equal(report.summary.updated, 0);
  assert.equal(report.summary.created, 0);
  assert.ok(report.actions.every((a) => a.action === 'failed' && /rolled back/.test(a.error)));
  assertOriginalDestinationIntact(dstSkill);
  assert.equal(fs.existsSync(path.join(dst, 'brand-new')), false);
  assert.deepEqual(fs.readdirSync(dst).sort(), ['swap-skill'], 'no backups, stages, manifest or tmp files remain');
});

test('a manifest failure keeps an existing manifest untouched', (t) => {
  const { src, dst } = setupUpdateScenario(t);
  const first = syncDirectories(src, dst, { apply: true });
  assert.equal(first.summary.updated, 1);
  const manifestBefore = fs.readFileSync(path.join(dst, '.skillsync.json'), 'utf8');

  // New source version, then fail publication.
  fs.writeFileSync(
    path.join(src, 'swap-skill', 'SKILL.md'),
    '---\nname: swap-skill\ndescription: V3\n---\nVersion 3\n',
    'utf8'
  );
  setTreeMtime(path.join(src, 'swap-skill'), new Date(Date.now() + 120_000));
  failManifestRename(t);
  const report = syncDirectories(src, dst, { apply: true });
  assert.ok(report.manifestError);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(path.join(dst, '.skillsync.json'), 'utf8'), manifestBefore);
  assert.match(fs.readFileSync(path.join(dst, 'swap-skill', 'SKILL.md'), 'utf8'), /Version 2/);
  assert.deepEqual(listNames(dst), ['swap-skill']);
});

test('when a manifest failure rollback is also incomplete, the retained backup is reported', (t) => {
  const { src, dst } = setupUpdateScenario(t);
  const realRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to).endsWith('.skillsync.json')) throw new Error('simulated manifest rename failure');
    // The undo step moves the new copy aside; make that fail.
    if (String(to).includes('.skillsync-undo-')) throw new Error('simulated undo failure');
    return realRename(from, to);
  });

  const report = syncDirectories(src, dst, { apply: true });
  assert.match(report.manifestError, /rollback problems: .*backup retained at .*\.skillsync-backup-/);
  const backups = listNames(dst).filter((n) => n.startsWith('.skillsync-backup-'));
  assert.equal(backups.length, 1);
  assert.match(fs.readFileSync(path.join(dst, backups[0], 'SKILL.md'), 'utf8'), /Version 1/);
});

test('originals are kept until the manifest is published, then backups are removed', (t) => {
  const { src, dst } = setupUpdateScenario(t);
  const realRename = fs.renameSync;
  let backupsSeenAtPublish = null;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to).endsWith('.skillsync.json')) {
      backupsSeenAtPublish = fs.readdirSync(dst).filter((n) => n.startsWith('.skillsync-backup-')).length;
    }
    return realRename(from, to);
  });
  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(backupsSeenAtPublish, 1, 'the original must still exist while the manifest is being published');
  assert.equal(report.manifestError, null);
  assert.deepEqual(fs.readdirSync(dst).sort(), ['.skillsync.json', 'swap-skill']);
});

test('CLI exits non-zero and reports a manifest publication failure', async (t) => {
  const { src, dst } = setupUpdateScenario(t);
  failManifestRename(t);
  const logs = [];
  const exit = await runCli(['sync', '--from', src, '--to', dst, '--apply'], {
    stdout: (m) => logs.push(m),
    stderr: () => {}
  });
  assert.equal(exit, 1);
  assert.match(logs.join('\n'), /! manifest could not be published/);
});

test('a hidden config edited locally after a sync is detected through the manifest and kept', (t) => {
  const src = makeTempDir('skillsync-man-src-');
  const dst = makeTempDir('skillsync-man-dst-');
  cleanup(t, src, dst);
  const srcSkill = writeSkill(src, 's', 'V1 body', { '.provider/config.json': 'SOURCE-CONFIG' });
  assert.equal(syncDirectories(src, dst, { apply: true }).summary.created, 1);

  const dstConfig = path.join(dst, 's', '.provider', 'config.json');
  fs.writeFileSync(dstConfig, 'LOCAL-EDIT', 'utf8');
  fs.writeFileSync(path.join(srcSkill, 'SKILL.md'), 'V2 body', 'utf8');
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(srcSkill, 'SKILL.md'), later, later);

  const entry = diffDirectories(src, dst).skills[0];
  assert.equal(entry.status, 'diverged');
  assert.equal(entry.reason, 'target_modified_since_sync');
  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.skippedDiverged, 1);
  assert.equal(fs.readFileSync(dstConfig, 'utf8'), 'LOCAL-EDIT');
});

test('the hash of an ordinary skill keeps the earlier format, so existing manifests stay valid', (t) => {
  const root = makeTempDir('skillsync-format-');
  cleanup(t, root);
  const skill = writeSkill(root, 'plain', 'body\n', {
    'scripts/run.js': 'run();\n',
    'references/deep/guide.md': 'guide\n'
  });
  const lines = ['SKILL.md', 'references/deep/guide.md', 'scripts/run.js'].map((rel) => {
    const buf = fs.readFileSync(path.join(skill, ...rel.split('/')));
    return `${rel}\0${buf.length}\0${crypto.createHash('sha256').update(buf).digest('hex')}\n`;
  });
  const expected = crypto.createHash('sha256').update(lines.join('')).digest('hex');
  assert.equal(computeSkillSnapshot(skill).hash, expected);
});
