import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCli } from '../src/cli.js';
import { auditDirectories, diffDirectories, getDefaultSkillDirs, syncDirectories } from '../src/skillsync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'skillsync.js');
const EM_DASH_CHAR = String.fromCharCode(0x2014);

function makeTempDir(prefix = 'skillsync-test-') {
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

test('CLI --help and --version work via bin entrypoint', () => {
  const helpOut = execFileSync(process.execPath, [BIN_PATH, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /skillsync v0\.1\.0/);
  assert.match(helpOut, /skillsync audit/);
  assert.match(helpOut, /skillsync diff/);
  assert.match(helpOut, /skillsync sync/);

  const verOut = execFileSync(process.execPath, [BIN_PATH, '--version'], { encoding: 'utf8' });
  assert.equal(verOut.trim(), '0.1.0');
});

test('audit validates clean skills and catches broken frontmatter, broken links, >500 lines warning, and em dashes', (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Valid skill with working scripts/ and references/ links
  writeSkill(
    tmp,
    'alpha-valid',
    [
      '---',
      'name: alpha-valid',
      'description: >',
      '  Clean skill with valid scripts and references.',
      '---',
      '# Alpha Skill',
      'Run [helper](scripts/run.js) and read [guide](references/guide.md).',
      'External link [docs](https://example.com) and anchor [top](#alpha-skill) are fine.',
    ].join('\n'),
    {
      'scripts/run.js': 'console.log("ok");\n',
      'references/guide.md': '# Guide\nAll good.\n',
    },
  );

  // 2. Oversized skill (>500 lines) -> warning only, still valid
  const bodyLines = Array.from({ length: 505 }, (_, idx) => `Line ${idx + 1}`).join('\n');
  writeSkill(
    tmp,
    'beta-oversized',
    `---\nname: beta-oversized\ndescription: Large skill file\n---\n${bodyLines}\n`,
  );

  // 3. Broken skill: missing description, broken scripts/ & references/ links, and U+2014 em dash
  writeSkill(
    tmp,
    'gamma-broken',
    [
      '---',
      'name: gamma-broken',
      '---',
      `# Broken ${EM_DASH_CHAR} Title`,
      'Broken script [missing](scripts/missing.js) and [ref](references/nope.md).',
    ].join('\n'),
  );

  const report = auditDirectories([tmp]);
  assert.equal(report.ok, false);
  assert.equal(report.summary.skillsScanned, 3);
  assert.equal(report.summary.validSkills, 2);
  assert.equal(report.summary.invalidSkills, 1);
  assert.equal(report.summary.warnings, 1);

  const alpha = report.skills.find((s) => s.key === 'alpha-valid');
  assert.equal(alpha.valid, true);
  assert.equal(alpha.issues.length, 0);

  const beta = report.skills.find((s) => s.key === 'beta-oversized');
  assert.equal(beta.valid, true);
  assert.equal(beta.warningCount, 1);
  assert.equal(beta.issues[0].code, 'OVERSIZED_SKILL_MD');

  const gamma = report.skills.find((s) => s.key === 'gamma-broken');
  assert.equal(gamma.valid, false);
  const codes = new Set(gamma.issues.map((i) => i.code));
  assert.ok(codes.has('FRONTMATTER_MISSING_DESCRIPTION'));
  assert.ok(codes.has('BROKEN_RELATIVE_LINK'));
  assert.ok(codes.has('EM_DASH_FOUND'));
});

test('CLI audit --dirs --json and diff --json return expected exit codes and payloads', async (t) => {
  const dirA = makeTempDir('skillsync-cli-a-');
  const dirB = makeTempDir('skillsync-cli-b-');
  t.after(() => {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  writeSkill(dirA, 'clean-one', '---\nname: clean-one\ndescription: Valid skill\n---\n# Clean\n');
  const auditLogs = [];
  const auditExit = await runCli(['audit', '--dirs', dirA, '--json'], {
    stdout: (m) => auditLogs.push(m),
  });
  assert.equal(auditExit, 0);
  const auditJson = JSON.parse(auditLogs.join('\n'));
  assert.equal(auditJson.ok, true);
  assert.equal(auditJson.summary.validSkills, 1);

  const diffLogs = [];
  const diffExit = await runCli(['diff', '--from', dirA, '--to', dirB, '--json'], {
    stdout: (m) => diffLogs.push(m),
  });
  assert.equal(diffExit, 0);
  const diffJson = JSON.parse(diffLogs.join('\n'));
  assert.equal(diffJson.summary.missing, 1);
});

test('diff classifies missing, outdated, identical, and diverged skills accurately', (t) => {
  const dirA = makeTempDir('skillsync-a-');
  const dirB = makeTempDir('skillsync-b-');
  t.after(() => {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  // identical
  const sameContent = '---\nname: same\ndescription: Identical skill\n---\nSame body.\n';
  writeSkill(dirA, 'same', sameContent);
  writeSkill(dirB, 'same', sameContent);

  // missing in dirB
  writeSkill(dirA, 'new-skill', '---\nname: new-skill\ndescription: New in A\n---\nBody.\n');

  // outdated in dirB (A has newer timestamp than B)
  const outdatedA = writeSkill(
    dirA,
    'outdated-skill',
    '---\nname: outdated-skill\ndescription: V2\n---\nUpdated v2.\n',
  );
  const outdatedB = writeSkill(
    dirB,
    'outdated-skill',
    '---\nname: outdated-skill\ndescription: V1\n---\nOld v1.\n',
  );
  const past = new Date(Date.now() - 20_000);
  const now = new Date();
  fs.utimesSync(path.join(outdatedB, 'SKILL.md'), past, past);
  fs.utimesSync(path.join(outdatedA, 'SKILL.md'), now, now);

  // diverged in dirB (B modified more recently than A)
  const divergedA = writeSkill(
    dirA,
    'diverged-skill',
    '---\nname: diverged-skill\ndescription: A\n---\nSource edit.\n',
  );
  const divergedB = writeSkill(
    dirB,
    'diverged-skill',
    '---\nname: diverged-skill\ndescription: B\n---\nLocal target edit.\n',
  );
  const future = new Date(Date.now() + 20_000);
  fs.utimesSync(path.join(divergedA, 'SKILL.md'), now, now);
  fs.utimesSync(path.join(divergedB, 'SKILL.md'), future, future);

  const diff = diffDirectories(dirA, dirB);
  assert.deepEqual(diff.summary, {
    missing: 1,
    outdated: 1,
    identical: 1,
    diverged: 1,
    total: 4,
  });

  const byKey = Object.fromEntries(diff.skills.map((s) => [s.key, s.status]));
  assert.equal(byKey['same'], 'identical');
  assert.equal(byKey['new-skill'], 'missing');
  assert.equal(byKey['outdated-skill'], 'outdated');
  assert.equal(byKey['diverged-skill'], 'diverged');
});

test('sync defaults to dry-run and writes changes only with --apply', async (t) => {
  const dirA = makeTempDir('skillsync-src-');
  const dirB = makeTempDir('skillsync-dst-');
  t.after(() => {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  writeSkill(
    dirA,
    'fresh-skill',
    '---\nname: fresh-skill\ndescription: Fresh\n---\n# Fresh\n',
    { 'scripts/tool.js': 'export const ok = true;\n' },
  );

  const srcUpdated = writeSkill(
    dirA,
    'existing-skill',
    '---\nname: existing-skill\ndescription: V2\n---\nVersion 2\n',
  );
  const dstOld = writeSkill(
    dirB,
    'existing-skill',
    '---\nname: existing-skill\ndescription: V1\n---\nVersion 1\n',
  );
  const older = new Date(Date.now() - 10_000);
  fs.utimesSync(path.join(dstOld, 'SKILL.md'), older, older);
  fs.utimesSync(path.join(srcUpdated, 'SKILL.md'), new Date(), new Date());

  // 1. CLI dry-run (no --apply)
  const dryLogs = [];
  const dryExit = await runCli(['sync', '--from', dirA, '--to', dirB, '--json'], {
    stdout: (msg) => dryLogs.push(msg),
  });
  assert.equal(dryExit, 0);
  const dryJson = JSON.parse(dryLogs.join('\n'));
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.applied, false);
  assert.equal(dryJson.summary.created, 1);
  assert.equal(dryJson.summary.updated, 1);

  // Verify disk was NOT mutated during dry-run
  assert.equal(fs.existsSync(path.join(dirB, 'fresh-skill')), false);
  assert.match(fs.readFileSync(path.join(dirB, 'existing-skill', 'SKILL.md'), 'utf8'), /Version 1/);

  // 2. CLI apply (--apply)
  const applyLogs = [];
  const applyExit = await runCli(['sync', '--from', dirA, '--to', dirB, '--apply', '--json'], {
    stdout: (msg) => applyLogs.push(msg),
  });
  assert.equal(applyExit, 0);
  const applyJson = JSON.parse(applyLogs.join('\n'));
  assert.equal(applyJson.dryRun, false);
  assert.equal(applyJson.applied, true);

  assert.equal(fs.existsSync(path.join(dirB, 'fresh-skill', 'scripts', 'tool.js')), true);
  assert.match(fs.readFileSync(path.join(dirB, 'existing-skill', 'SKILL.md'), 'utf8'), /Version 2/);

  // Post-sync diff should show both skills identical
  const postDiff = diffDirectories(dirA, dirB);
  assert.equal(postDiff.summary.identical, 2);

  // Local edit in dirB after sync should be detected as diverged via manifest
  fs.writeFileSync(
    path.join(dirB, 'existing-skill', 'SKILL.md'),
    '---\nname: existing-skill\ndescription: Local tweak\n---\nEdited locally\n',
    'utf8',
  );
  const divergedDiff = diffDirectories(dirA, dirB);
  const editedEntry = divergedDiff.skills.find((s) => s.key === 'existing-skill');
  assert.equal(editedEntry.status, 'diverged');

  // Sync without --force skips diverged skill
  const safeSync = syncDirectories(dirA, dirB, { apply: true });
  assert.equal(safeSync.summary.skippedDiverged, 1);
  assert.match(
    fs.readFileSync(path.join(dirB, 'existing-skill', 'SKILL.md'), 'utf8'),
    /Edited locally/,
  );
});

test('repository contains zero U+2014 em dashes across all tracked files', () => {
  const offenders = [];

  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scan(full);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(full, 'utf8');
        if (content.includes(EM_DASH_CHAR)) {
          offenders.push(path.relative(REPO_ROOT, full));
        }
      }
    }
  }

  scan(REPO_ROOT);
  assert.deepEqual(offenders, [], `Found U+2014 em dash in: ${offenders.join(', ')}`);
});

// ---- staged sync regression tests (local synthetic fixtures only) ----

const SKILL_V1 = '---\nname: demo\ndescription: V1\n---\nVersion 1\n';
const SKILL_V2 = '---\nname: demo\ndescription: V2\n---\nVersion 2\n';

function syncFixture(t) {
  const src = makeTempDir('skillsync-fix-src-');
  const dst = makeTempDir('skillsync-fix-dst-');
  t.after(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dst, { recursive: true, force: true });
  });
  const newSkill = writeSkill(src, 'demo', SKILL_V2, { 'scripts/tool.js': 'export const v = 2;\n' });
  const oldSkill = writeSkill(dst, 'demo', SKILL_V1, { 'notes.txt': 'old only\n' });
  const older = new Date(Date.now() - 20_000);
  fs.utimesSync(path.join(oldSkill, 'SKILL.md'), older, older);
  fs.utimesSync(path.join(oldSkill, 'notes.txt'), older, older);
  fs.utimesSync(path.join(newSkill, 'SKILL.md'), new Date(), new Date());
  return { src, dst, oldSkill, newSkill };
}
const leftovers = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('.skillsync-'));
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

test('staged sync replaces an outdated skill and leaves no temp directories', (t) => {
  const { src, dst, oldSkill } = syncFixture(t);
  const report = syncDirectories(src, dst, { apply: true });
  assert.equal(report.summary.updated, 1);
  assert.equal(report.summary.failed, 0);
  assert.match(read(oldSkill, 'SKILL.md'), /Version 2/);
  assert.equal(fs.existsSync(path.join(oldSkill, 'notes.txt')), false);
  assert.equal(read(oldSkill, 'scripts', 'tool.js'), 'export const v = 2;\n');
  assert.deepEqual(leftovers(dst), []);
  assert.equal(diffDirectories(src, dst).summary.identical, 1);
});

test('a failed copy preserves the old skill, cleans its stage and still syncs other skills', (t) => {
  const { src, dst, oldSkill } = syncFixture(t);
  writeSkill(src, 'other', '---\nname: other\ndescription: O\n---\nOther\n');
  const hooks = { afterStage: ({ toDir }) => { if (path.basename(toDir) === 'demo') throw new Error('disk full (simulated)'); } };
  assert.throws(
    () => syncDirectories(src, dst, { apply: true, hooks }),
    (err) => {
      assert.equal(err.name, 'SkillSyncError');
      assert.match(err.message, /originals preserved/);
      assert.equal(err.report.summary.failed, 1);
      assert.equal(err.report.summary.created, 1);
      return true;
    },
  );
  assert.match(read(oldSkill, 'SKILL.md'), /Version 1/);
  assert.equal(read(oldSkill, 'notes.txt'), 'old only\n');
  assert.deepEqual(leftovers(dst), []);
  assert.match(read(dst, 'other', 'SKILL.md'), /Other/);
  const manifest = JSON.parse(read(dst, '.skillsync.json'));
  assert.equal(manifest.skills.demo, undefined);
  assert.ok(manifest.skills.other);
});

test('a destination edited after the diff is not clobbered', (t) => {
  const { src, dst, oldSkill } = syncFixture(t);
  const hooks = { beforeSwap: () => fs.writeFileSync(path.join(oldSkill, 'notes.txt'), 'concurrent edit\n') };
  assert.throws(() => syncDirectories(src, dst, { apply: true, hooks }), /destination_changed/);
  assert.equal(read(oldSkill, 'notes.txt'), 'concurrent edit\n');
  assert.match(read(oldSkill, 'SKILL.md'), /Version 1/);
  assert.deepEqual(leftovers(dst), []);
});

test('a destination edited while the copy is being staged is detected as stale', (t) => {
  const { src, dst, oldSkill } = syncFixture(t);
  const hooks = { afterStage: () => fs.writeFileSync(path.join(oldSkill, 'late.txt'), 'late\n') };
  assert.throws(() => syncDirectories(src, dst, { apply: true, hooks }), /destination_changed/);
  assert.equal(read(oldSkill, 'late.txt'), 'late\n');
  assert.deepEqual(leftovers(dst), []);
});

test('an edit that lands while the old copy is moved aside is restored, not lost', (t) => {
  const { src, dst, oldSkill } = syncFixture(t);
  const hooks = { afterMoveAside: ({ backup }) => fs.writeFileSync(path.join(backup, 'notes.txt'), 'edit in window\n') };
  assert.throws(() => syncDirectories(src, dst, { apply: true, hooks }), /destination_changed/);
  assert.equal(read(oldSkill, 'notes.txt'), 'edit in window\n');
  assert.match(read(oldSkill, 'SKILL.md'), /Version 1/);
  assert.deepEqual(leftovers(dst), []);
});

test('a replacement that fails verification is rolled back and the bad copy is kept', (t) => {
  const { src, dst, oldSkill } = syncFixture(t);
  const hooks = { afterSwap: ({ toDir }) => fs.writeFileSync(path.join(toDir, 'extra.txt'), 'corrupt\n') };
  let message = '';
  try {
    syncDirectories(src, dst, { apply: true, hooks });
  } catch (err) {
    message = err.message;
    assert.equal(err.failures[0].code, 'verification_failed');
    assert.ok(fs.existsSync(err.failures[0].recoveryPath));
    assert.equal(read(err.failures[0].recoveryPath, 'extra.txt'), 'corrupt\n');
  }
  assert.match(message, /recovery:/);
  assert.match(read(oldSkill, 'SKILL.md'), /Version 1/);
  assert.equal(read(oldSkill, 'notes.txt'), 'old only\n');
  assert.equal(leftovers(dst).length, 1);
});

test('an old copy edited after the swap is kept as recovery data instead of being removed', (t) => {
  const { src, dst, oldSkill } = syncFixture(t);
  const hooks = { afterSwap: ({ backup }) => fs.writeFileSync(path.join(backup, 'notes.txt'), 'edited late\n') };
  const report = syncDirectories(src, dst, { apply: true, hooks });
  const action = report.actions.find((a) => a.key === 'demo');
  assert.ok(action.recoveryPath);
  assert.match(action.warning, /kept as recovery data/);
  assert.equal(read(action.recoveryPath, 'notes.txt'), 'edited late\n');
  assert.match(read(oldSkill, 'SKILL.md'), /Version 2/);
});

test('linked sources and linked target roots are rejected without touching the destination', (t) => {
  const { src, dst, oldSkill } = syncFixture(t);
  const outside = makeTempDir('skillsync-fix-outside-');
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 's');
  try {
    fs.symlinkSync(outside, path.join(src, 'demo', 'linked'), 'junction');
  } catch {
    t.diagnostic('link creation unavailable');
    return;
  }
  assert.throws(() => syncDirectories(src, dst, { apply: true }), /linked_source/);
  assert.match(read(oldSkill, 'SKILL.md'), /Version 1/);
  assert.deepEqual(leftovers(dst), []);
  assert.ok(fs.existsSync(path.join(outside, 'secret.txt')), 'link target untouched');

  const linkedRoot = path.join(makeTempDir('skillsync-fix-root-'), 'to');
  t.after(() => fs.rmSync(path.dirname(linkedRoot), { recursive: true, force: true }));
  fs.symlinkSync(outside, linkedRoot, 'junction');
  assert.throws(() => syncDirectories(src, linkedRoot, { apply: true }), /Linked sync root rejected/);
  assert.deepEqual(fs.readdirSync(outside), ['secret.txt']);
});

test('--force overwrite of a diverged skill also goes through the staged swap', (t) => {
  const { src, dst, oldSkill } = syncFixture(t);
  fs.writeFileSync(path.join(oldSkill, 'SKILL.md'), `${SKILL_V1}local change\n`);
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(oldSkill, 'SKILL.md'), future, future);
  const skipped = syncDirectories(src, dst, { apply: true });
  assert.equal(skipped.summary.skippedDiverged, 1);
  assert.match(read(oldSkill, 'SKILL.md'), /local change/);
  const forced = syncDirectories(src, dst, { apply: true, force: true });
  assert.equal(forced.summary.overwritten, 1);
  assert.match(read(oldSkill, 'SKILL.md'), /Version 2/);
  assert.deepEqual(leftovers(dst), []);
});

test('audit does not flag placeholder prose as a broken link but still flags real targets', (t) => {
  const root = makeTempDir('skillsync-fix-audit-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeSkill(root, 'prose', [
    '---', 'name: prose', 'description: P', '---',
    'Say "I added the row to [Team roster](its link)." after an edit.',
    'See [real](references/real.md "Title") and [gone](missing.md "Title") and [gone2](missing2.md).',
    'Also [bad](two words here).',
    '',
  ].join('\n'), { 'references/real.md': 'ok\n' });
  const report = auditDirectories([root]);
  const targets = report.skills[0].issues.filter((i) => i.code === 'BROKEN_RELATIVE_LINK').map((i) => i.target).sort();
  assert.deepEqual(targets, ['missing.md', 'missing2.md']);
});

test('default roots include active common agent skills', (t) => {
  const home = makeTempDir();
  const dir = path.join(home, '.agents', 'skills');
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.ok(getDefaultSkillDirs(home).includes(dir));
});

test('replacing a skill keeps old entries that were excluded from the comparison', (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const from = path.join(root, 'from');
  const to = path.join(root, 'to');
  const skill = value => ['---', 'name: test-skill', 'description: Test skill', '---', value, ''].join('\n');
  writeSkill(from, 'test-skill', skill('# Updated skill'));
  writeSkill(to, 'test-skill', skill('# Old skill'), { '.git/marker': 'owned excluded data' });
  const report = syncDirectories(from, to, { apply: true, force: true });
  const action = report.actions.find(item => item.key === 'test-skill');
  assert.ok(action.recoveryPath);
  assert.equal(fs.readFileSync(path.join(action.recoveryPath, '.git', 'marker'), 'utf8'), 'owned excluded data');
  assert.match(fs.readFileSync(path.join(to, 'test-skill', 'SKILL.md'), 'utf8'), /Updated skill/);
});
