import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCli } from '../src/cli.js';
import { LIMITS, RESULT_SCHEMA, verifyIdentityReceipt, verifyReceiptFile } from '../src/identity.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures', 'identity');

function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
}

function nativeEntry(receipt) {
  return receipt.evidence.find((e) => e.kind === 'native-discovery');
}

function tmpFile(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillsync-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'receipt.json');
  fs.writeFileSync(file, content);
  return file;
}

async function cli(args) {
  const out = [];
  const err = [];
  const code = await runCli(args, { stdout: (m) => out.push(m), stderr: (m) => err.push(m) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('native discovery matching host, path and hash on equal reviewed source is verified', () => {
  const r = verifyIdentityReceipt(fixture('verified-native'));
  assert.equal(r.schema, RESULT_SCHEMA);
  assert.equal(r.status, 'verified-native');
  assert.equal(r.ok, true);
  assert.equal(r.hostNativeVerified, true);
  assert.equal(r.comparison.state, 'equal');
  assert.equal(r.channels.nativeDiscovery.countsForHost, true);
  assert.equal(r.channels.explicitFileRead.state, 'confirmed');
  assert.equal(r.channels.explicitFileRead.countsForHost, false);
  assert.equal(r.channels.behavioralObservation.state, 'unavailable');
  assert.equal(r.strongestCountedEvidence, 'native-discovery');
});

test('equal hashes with only an explicit file read stay equal-but-unobserved', () => {
  const r = verifyIdentityReceipt(fixture('equal-unobserved'));
  assert.equal(r.status, 'equal-unobserved');
  assert.equal(r.hostNativeVerified, false);
  assert.equal(r.comparison.state, 'equal');
  assert.equal(r.channels.explicitFileRead.state, 'confirmed');
  assert.equal(r.channels.nativeDiscovery.state, 'not-supplied');
  assert.equal(r.strongestCountedEvidence, 'explicit-file-read');
  assert.ok(r.reasons.some((x) => x.code === 'no-native-discovery-for-host'));
});

test('explicit read never upgrades to native discovery and metadata is weaker still', () => {
  const rec = fixture('equal-unobserved');
  rec.evidence.push({
    kind: 'metadata',
    status: 'observed',
    hostId: 'host-a',
    skillId: 'skill-alpha',
    identifiesSkill: true,
    resolvedPathId: 'path-1',
    algorithm: 'sha256',
    folderHash: rec.installed.folderHash,
  });
  const r = verifyIdentityReceipt(rec);
  assert.equal(r.hostNativeVerified, false);
  assert.equal(r.channels.metadata.state, 'confirmed');
  assert.equal(r.channels.metadata.countsForHost, false);
  assert.equal(r.strongestCountedEvidence, 'explicit-file-read');
});

test('source review absent is source-unreviewed even with matching native discovery', () => {
  const r = verifyIdentityReceipt(fixture('source-absent'));
  assert.equal(r.status, 'source-unreviewed');
  assert.equal(r.hostNativeVerified, false);
  assert.equal(r.source.state, 'absent');
  assert.equal(r.comparison.state, 'not-comparable');
  assert.equal(r.channels.nativeDiscovery.state, 'confirmed');
});

test('customized routing file declared as preserved is reported, not treated as verified or changed', () => {
  const r = verifyIdentityReceipt(fixture('customized-routing'));
  assert.equal(r.status, 'customized-preserved');
  assert.equal(r.hostNativeVerified, false);
  assert.equal(r.comparison.state, 'customized-preserved');
  assert.equal(r.comparison.folderHashEqual, false);
  assert.equal(r.comparison.entrypointHashEqual, true);
  assert.deepEqual(r.comparison.changedFiles, ['agents/routing.yaml']);
  assert.equal(r.channels.nativeDiscovery.state, 'confirmed');
});

test('divergence without a customization declaration, or beyond the declared files, is diverged-undeclared', () => {
  const noDecl = fixture('customized-routing');
  delete noDecl.installed.customization;
  assert.equal(verifyIdentityReceipt(noDecl).status, 'diverged-undeclared');

  const wrongFiles = fixture('customized-routing');
  wrongFiles.installed.customization.files = ['agents/other.yaml'];
  const r = verifyIdentityReceipt(wrongFiles);
  assert.equal(r.status, 'diverged-undeclared');
  assert.ok(r.reasons.some((x) => x.code === 'customization-files-not-covering-changes'));
});

test('stale native hash is rejected and the receipt stays unverified', () => {
  const rec = fixture('verified-native');
  nativeEntry(rec).folderHash = 'f'.repeat(64);
  const r = verifyIdentityReceipt(rec);
  assert.equal(r.status, 'unverified');
  assert.equal(r.hostNativeVerified, false);
  assert.equal(r.channels.nativeDiscovery.state, 'rejected');
  assert.equal(r.channels.nativeDiscovery.countsForHost, false);
  assert.ok(r.reasons.some((x) => x.code === 'native-discovery-evidence-hash-stale'));
});

test('mismatched host, path, skill or non-identifying runtime result is unverified', () => {
  const cases = [
    ['hostId', 'host-b', 'evidence-host-mismatch'],
    ['resolvedPathId', 'path-2', 'evidence-path-mismatch'],
    ['skillId', 'skill-beta', 'evidence-skill-mismatch'],
    ['identifiesSkill', false, 'evidence-not-identifying'],
  ];
  for (const [field, value, code] of cases) {
    const rec = fixture('verified-native');
    nativeEntry(rec)[field] = value;
    const r = verifyIdentityReceipt(rec);
    assert.equal(r.status, 'unverified', field);
    assert.equal(r.hostNativeVerified, false, field);
    assert.ok(r.reasons.some((x) => x.code === `native-discovery-${code}`), field);
  }
});

test('installed observation for a different host is unverified', () => {
  const rec = fixture('verified-native');
  rec.installed.hostId = 'host-b';
  const r = verifyIdentityReceipt(rec);
  assert.equal(r.status, 'unverified');
  assert.ok(r.reasons.some((x) => x.code === 'installed-host-mismatch'));
});

test('conflicting evidence and internally inconsistent hashes are unverified', () => {
  const dup = fixture('verified-native');
  dup.evidence.push({ ...nativeEntry(dup), folderHash: 'f'.repeat(64) });
  assert.equal(verifyIdentityReceipt(dup).status, 'unverified');

  const unavailable = fixture('verified-native');
  unavailable.evidence.push({ kind: 'native-discovery', status: 'unavailable', hostId: 'host-a' });
  const u = verifyIdentityReceipt(unavailable);
  assert.equal(u.status, 'unverified');
  assert.ok(u.reasons.some((x) => x.code === 'evidence-conflict'));

  const entry = fixture('verified-native');
  entry.installed.entrypointHash = 'f'.repeat(64);
  const e = verifyIdentityReceipt(entry);
  assert.equal(e.status, 'unverified');
  assert.ok(e.reasons.some((x) => x.code === 'entrypoint-hash-conflict'));
});

test('installed absent is installed-unobserved and behavioral is never inferred', () => {
  const rec = fixture('verified-native');
  delete rec.installed;
  rec.evidence = [];
  const r = verifyIdentityReceipt(rec);
  assert.equal(r.status, 'installed-unobserved');
  assert.equal(r.installed.state, 'absent');
  assert.equal(r.channels.behavioralObservation.state, 'unavailable');
  assert.equal(r.channels.behavioralObservation.countsForHost, false);

  const withNative = fixture('verified-native');
  assert.equal(verifyIdentityReceipt(withNative).channels.behavioralObservation.state, 'unavailable');
});

test('observed behavioral evidence is reported but never counts as installed identity', () => {
  const rec = fixture('equal-unobserved');
  rec.evidence.push({
    kind: 'behavioral-observation',
    status: 'observed',
    hostId: 'host-a',
    skillId: 'skill-alpha',
    identifiesSkill: true,
  });
  const r = verifyIdentityReceipt(rec);
  assert.equal(r.channels.behavioralObservation.state, 'confirmed');
  assert.equal(r.channels.behavioralObservation.countsForHost, false);
  assert.equal(r.status, 'equal-unobserved');
});

test('malformed receipts are unverified with bounded, value-free reasons', () => {
  const bad = [
    null,
    [],
    'text',
    { schema: 'skillsync.identity-receipt/2' },
    { ...fixture('verified-native'), extra: true },
    { ...fixture('verified-native'), receiptId: 'Bad ID' },
    { ...fixture('verified-native'), evidence: new Array(LIMITS.maxEvidence + 1).fill({}) },
  ];
  const sub = fixture('verified-native');
  sub.installed.folderHash = 'ABC';
  bad.push(sub);
  const alg = fixture('verified-native');
  alg.source.algorithm = 'md5';
  bad.push(alg);
  const trav = fixture('customized-routing');
  trav.installed.files[1].path = '../escape';
  bad.push(trav);
  for (const value of bad) {
    const r = verifyIdentityReceipt(value);
    assert.equal(r.status, 'unverified');
    assert.equal(r.hostNativeVerified, false);
    assert.equal(r.channels, null);
    assert.ok(r.reasons.length > 0 && r.reasons.length <= LIMITS.maxErrors);
    assert.ok(r.reasons.every((x) => x.code.startsWith('malformed-')));
  }
});

test('file input: oversize, non-UTF-8, BOM, non-JSON, missing and directory inputs are unverified', (t) => {
  const big = verifyReceiptFile(tmpFile(t, 'x'.repeat(LIMITS.maxInputBytes + 1)));
  assert.equal(big.reasons[0].code, 'input-too-large');
  const bin = verifyReceiptFile(tmpFile(t, Buffer.from([0xff, 0xfe, 0xfd])));
  assert.equal(bin.reasons[0].code, 'input-not-utf8');
  const bom = verifyReceiptFile(tmpFile(t, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')])));
  assert.equal(bom.reasons[0].code, 'input-has-bom');
  const notJson = verifyReceiptFile(tmpFile(t, '{nope'));
  assert.equal(notJson.reasons[0].code, 'input-not-json');
  assert.equal(verifyReceiptFile(path.join(FIXTURES, 'missing.json')).reasons[0].code, 'input-unreadable');
  assert.equal(verifyReceiptFile(FIXTURES).reasons[0].code, 'input-not-a-regular-file');
  for (const r of [big, bin, bom, notJson]) assert.equal(r.status, 'unverified');
});

test('CLI verify-receipt: exit 0 only for verified-native, JSON and text output, input required', async () => {
  const ok = await cli(['verify-receipt', '--input', path.join(FIXTURES, 'verified-native.json'), '--json']);
  assert.equal(ok.code, 0);
  assert.equal(JSON.parse(ok.out).status, 'verified-native');

  const weak = await cli(['verify-receipt', '--input', path.join(FIXTURES, 'equal-unobserved.json'), '--json']);
  assert.equal(weak.code, 1);
  assert.equal(JSON.parse(weak.out).status, 'equal-unobserved');

  const text = await cli(['verify-receipt', '--input', path.join(FIXTURES, 'customized-routing.json')]);
  assert.equal(text.code, 1);
  assert.match(text.out, /CUSTOMIZED-PRESERVED/);
  assert.match(text.out, /does not query a live host/);

  const missing = await cli(['verify-receipt']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /requires --input/);
});

test('verify-receipt leaves the input file and fixtures byte-identical', async (t) => {
  const file = tmpFile(t, fs.readFileSync(path.join(FIXTURES, 'verified-native.json')));
  const before = fs.readFileSync(file);
  await cli(['verify-receipt', '--input', file, '--json']);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('existing commands and default help lines are unchanged by A6', async () => {
  const help = await cli(['--help']);
  assert.match(help.out, /skillsync audit \[--dirs/);
  assert.match(help.out, /skillsync diff --from/);
  assert.match(help.out, /skillsync sync --from/);
  assert.match(help.out, /verify-receipt --input/);
  const unknown = await cli(['nonsense']);
  assert.equal(unknown.code, 1);
});
