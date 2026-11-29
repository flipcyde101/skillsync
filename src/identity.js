import fs from 'node:fs';

/**
 * Wave A6 identity receipt evaluation.
 *
 * This module evaluates one bounded JSON receipt that someone else produced.
 * It never reads skill folders, never queries a host or runtime, never writes,
 * and never installs anything. Every hash in the receipt is a claim to be
 * checked for consistency, not something this code recomputes.
 */

export const RECEIPT_SCHEMA = 'skillsync.identity-receipt/1';
export const RESULT_SCHEMA = 'skillsync.identity-result/1';

export const LIMITS = Object.freeze({
  maxInputBytes: 65536,
  maxEvidence: 8,
  maxFiles: 32,
  maxCustomizedFiles: 8,
  maxErrors: 32,
});

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,3}$/;
const ALGORITHMS = new Set(['sha256']);
const KINDS = ['metadata', 'explicit-file-read', 'native-discovery', 'behavioral-observation'];
const CHANNEL_KEY = {
  metadata: 'metadata',
  'explicit-file-read': 'explicitFileRead',
  'native-discovery': 'nativeDiscovery',
  'behavioral-observation': 'behavioralObservation',
};
const STRENGTH_ORDER = ['none', 'metadata', 'explicit-file-read', 'native-discovery'];

const NOTE =
  'Evaluates the supplied receipt only. It does not query a live host, read installed files, or install anything.';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function addError(errors, code, where) {
  if (errors.length < LIMITS.maxErrors) errors.push({ code, path: where });
}

function checkObject(value, where, allowed, required, errors) {
  if (!isPlainObject(value)) {
    addError(errors, 'not-an-object', where);
    return false;
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) addError(errors, 'unknown-field', `${where}.${key.slice(0, 32)}`);
  }
  for (const key of required) {
    if (!(key in value)) addError(errors, 'missing-field', `${where}.${key}`);
  }
  return true;
}

function checkId(value, where, errors) {
  if (typeof value !== 'string' || !ID_RE.test(value)) addError(errors, 'invalid-id', where);
}

function checkHash(value, where, errors) {
  if (typeof value !== 'string' || !HASH_RE.test(value)) addError(errors, 'invalid-hash', where);
}

function checkAlgorithm(value, where, errors) {
  if (typeof value !== 'string' || !ALGORITHMS.has(value)) addError(errors, 'invalid-algorithm', where);
}

function checkPath(value, where, errors) {
  if (
    typeof value !== 'string' ||
    value.length > 128 ||
    !PATH_RE.test(value) ||
    value.split('/').some((seg) => seg === '.' || seg === '..')
  ) {
    addError(errors, 'invalid-path', where);
  }
}

function checkFileList(list, where, errors) {
  if (!Array.isArray(list)) {
    addError(errors, 'not-an-array', where);
    return;
  }
  if (list.length > LIMITS.maxFiles) addError(errors, 'too-many-items', where);
  const seen = new Set();
  list.slice(0, LIMITS.maxFiles).forEach((entry, i) => {
    const at = `${where}[${i}]`;
    if (!checkObject(entry, at, ['path', 'hash'], ['path', 'hash'], errors)) return;
    checkPath(entry.path, `${at}.path`, errors);
    checkHash(entry.hash, `${at}.hash`, errors);
    if (typeof entry.path === 'string') {
      if (seen.has(entry.path)) addError(errors, 'duplicate-path', `${at}.path`);
      seen.add(entry.path);
    }
  });
}

function validateReceipt(receipt, errors) {
  if (
    !checkObject(
      receipt,
      'receipt',
      ['schema', 'receiptId', 'skill', 'host', 'source', 'installed', 'evidence'],
      ['schema', 'receiptId', 'skill', 'host'],
      errors,
    )
  ) {
    return;
  }
  if (receipt.schema !== RECEIPT_SCHEMA) addError(errors, 'unsupported-schema', 'receipt.schema');
  checkId(receipt.receiptId, 'receipt.receiptId', errors);

  if (checkObject(receipt.skill, 'receipt.skill', ['id', 'entrypoint'], ['id', 'entrypoint'], errors)) {
    checkId(receipt.skill.id, 'receipt.skill.id', errors);
    checkPath(receipt.skill.entrypoint, 'receipt.skill.entrypoint', errors);
  }
  if (checkObject(receipt.host, 'receipt.host', ['id'], ['id'], errors)) {
    checkId(receipt.host.id, 'receipt.host.id', errors);
  }

  const src = receipt.source;
  if (src !== undefined && src !== null) {
    const req = ['reviewRef', 'algorithm', 'folderHash', 'entrypointHash'];
    if (checkObject(src, 'receipt.source', [...req, 'files'], req, errors)) {
      checkId(src.reviewRef, 'receipt.source.reviewRef', errors);
      checkAlgorithm(src.algorithm, 'receipt.source.algorithm', errors);
      checkHash(src.folderHash, 'receipt.source.folderHash', errors);
      checkHash(src.entrypointHash, 'receipt.source.entrypointHash', errors);
      if ('files' in src) checkFileList(src.files, 'receipt.source.files', errors);
    }
  }

  const inst = receipt.installed;
  if (inst !== undefined && inst !== null) {
    const req = ['hostId', 'resolvedPathId', 'algorithm', 'folderHash', 'entrypointHash'];
    if (checkObject(inst, 'receipt.installed', [...req, 'files', 'customization'], req, errors)) {
      checkId(inst.hostId, 'receipt.installed.hostId', errors);
      checkId(inst.resolvedPathId, 'receipt.installed.resolvedPathId', errors);
      checkAlgorithm(inst.algorithm, 'receipt.installed.algorithm', errors);
      checkHash(inst.folderHash, 'receipt.installed.folderHash', errors);
      checkHash(inst.entrypointHash, 'receipt.installed.entrypointHash', errors);
      if ('files' in inst) checkFileList(inst.files, 'receipt.installed.files', errors);
      if ('customization' in inst) {
        const c = inst.customization;
        const at = 'receipt.installed.customization';
        if (checkObject(c, at, ['disposition', 'files'], ['disposition'], errors)) {
          if (c.disposition !== 'preserved') addError(errors, 'invalid-enum', `${at}.disposition`);
          if ('files' in c) {
            if (!Array.isArray(c.files)) {
              addError(errors, 'not-an-array', `${at}.files`);
            } else {
              if (c.files.length > LIMITS.maxCustomizedFiles) addError(errors, 'too-many-items', `${at}.files`);
              c.files.slice(0, LIMITS.maxCustomizedFiles).forEach((p, i) => checkPath(p, `${at}.files[${i}]`, errors));
            }
          }
        }
      }
    }
  }

  const ev = receipt.evidence;
  if (ev !== undefined && ev !== null) {
    if (!Array.isArray(ev)) {
      addError(errors, 'not-an-array', 'receipt.evidence');
    } else {
      if (ev.length > LIMITS.maxEvidence) addError(errors, 'too-many-items', 'receipt.evidence');
      ev.slice(0, LIMITS.maxEvidence).forEach((entry, i) => validateEvidence(entry, `receipt.evidence[${i}]`, errors));
    }
  }
}

function validateEvidence(entry, where, errors) {
  if (!isPlainObject(entry)) {
    addError(errors, 'not-an-object', where);
    return;
  }
  if (!KINDS.includes(entry.kind)) addError(errors, 'invalid-enum', `${where}.kind`);
  if (entry.status !== 'observed' && entry.status !== 'unavailable') {
    addError(errors, 'invalid-enum', `${where}.status`);
    return;
  }
  if (entry.status === 'unavailable') {
    checkObject(entry, where, ['kind', 'status', 'hostId'], ['kind', 'status'], errors);
    if ('hostId' in entry) checkId(entry.hostId, `${where}.hostId`, errors);
    return;
  }
  const behavioral = entry.kind === 'behavioral-observation';
  const base = ['kind', 'status', 'hostId', 'skillId', 'identifiesSkill'];
  const identity = ['resolvedPathId', 'algorithm', 'folderHash'];
  const required = behavioral ? base : [...base, ...identity];
  if (!checkObject(entry, where, [...base, ...identity], required, errors)) return;
  checkId(entry.hostId, `${where}.hostId`, errors);
  checkId(entry.skillId, `${where}.skillId`, errors);
  if (typeof entry.identifiesSkill !== 'boolean') addError(errors, 'invalid-boolean', `${where}.identifiesSkill`);
  if ('resolvedPathId' in entry) checkId(entry.resolvedPathId, `${where}.resolvedPathId`, errors);
  if ('algorithm' in entry) checkAlgorithm(entry.algorithm, `${where}.algorithm`, errors);
  if ('folderHash' in entry) checkHash(entry.folderHash, `${where}.folderHash`, errors);
}

function emptyChannels(state) {
  const out = {};
  for (const kind of KINDS) out[CHANNEL_KEY[kind]] = { state, countsForHost: false };
  return out;
}

function unverified(reasons, extra = {}) {
  return {
    schema: RESULT_SCHEMA,
    ok: false,
    status: 'unverified',
    hostNativeVerified: false,
    receiptId: null,
    skillId: null,
    hostId: null,
    strongestCountedEvidence: 'none',
    source: null,
    installed: null,
    comparison: null,
    channels: null,
    reasons,
    note: NOTE,
    ...extra,
  };
}

/** Result for an input that could not be read or parsed as a receipt. */
export function unreadableResult(code) {
  return unverified([{ code, path: 'input' }]);
}

function changedFiles(a, b) {
  const left = new Map(a.map((f) => [f.path, f.hash]));
  const right = new Map(b.map((f) => [f.path, f.hash]));
  const out = [];
  for (const p of new Set([...left.keys(), ...right.keys()])) {
    if (left.get(p) !== right.get(p)) out.push(p);
  }
  return out.sort();
}

/**
 * Evaluate a parsed receipt. Returns a `skillsync.identity-result/1` object.
 * Anything malformed, stale, mismatched or conflicting yields `unverified`.
 */
export function verifyIdentityReceipt(receipt) {
  const errors = [];
  validateReceipt(receipt, errors);
  if (errors.length > 0) {
    return unverified(errors.map((e) => ({ code: `malformed-${e.code}`, path: e.path })));
  }

  const reasons = [];
  // Blocking reasons make the receipt unverified. Informational reasons are
  // pushed straight onto `reasons` and never block (explicit divergence states).
  let blockers = 0;
  const fatal = (code, where) => {
    blockers += 1;
    reasons.push({ code, path: where });
  };
  const skill = receipt.skill;
  const host = receipt.host;
  const src = receipt.source ?? null;
  const inst = receipt.installed ?? null;
  const evidence = receipt.evidence ?? [];

  // Installed observation must belong to the intended host.
  if (inst && inst.hostId !== host.id) fatal('installed-host-mismatch', 'receipt.installed.hostId');

  // Internal consistency of hashes.
  for (const [label, side] of [['source', src], ['installed', inst]]) {
    if (!side || !side.files) continue;
    const entry = side.files.find((f) => f.path === skill.entrypoint);
    if (entry && entry.hash !== side.entrypointHash) fatal(`${label}-entrypoint-hash-conflict`, `receipt.${label}.files`);
  }
  if (src && inst && src.algorithm !== inst.algorithm) fatal('algorithm-mismatch', 'receipt.installed.algorithm');

  // Source versus installed comparison.
  let comparison = {
    state: 'not-comparable',
    folderHashEqual: null,
    entrypointHashEqual: null,
    changedFiles: null,
    customizationDeclared: Boolean(inst && inst.customization),
  };
  if (src && inst && src.algorithm === inst.algorithm) {
    const folderEqual = src.folderHash === inst.folderHash;
    const entryEqual = src.entrypointHash === inst.entrypointHash;
    const changed = src.files && inst.files ? changedFiles(src.files, inst.files) : null;
    let state;
    if (folderEqual) {
      state = 'equal';
      if (!entryEqual) fatal('entrypoint-hash-conflict', 'receipt.installed.entrypointHash');
      if (changed && changed.length > 0) fatal('file-hash-conflict', 'receipt.installed.files');
    } else if (!inst.customization) {
      state = 'diverged-undeclared';
    } else {
      const declared = inst.customization.files;
      if (declared && changed && changed.some((p) => !declared.includes(p))) {
        state = 'diverged-undeclared';
        reasons.push({ code: 'customization-files-not-covering-changes', path: 'receipt.installed.customization.files' });
      } else {
        state = 'customized-preserved';
      }
    }
    comparison = {
      state,
      folderHashEqual: folderEqual,
      entrypointHashEqual: entryEqual,
      changedFiles: changed,
      customizationDeclared: Boolean(inst.customization),
    };
  }

  // Evidence channels.
  const channels = emptyChannels('not-supplied');
  const observedByKey = new Map();
  evidence.forEach((entry, i) => {
    const where = `receipt.evidence[${i}]`;
    const ch = channels[CHANNEL_KEY[entry.kind]];
    if (entry.status === 'unavailable') {
      if (ch.state === 'confirmed') fatal('evidence-conflict', where);
      else if (ch.state === 'not-supplied') ch.state = 'unavailable';
      return;
    }
    let rejected = null;
    if (entry.hostId !== host.id) rejected = 'evidence-host-mismatch';
    else if (entry.skillId !== skill.id) rejected = 'evidence-skill-mismatch';
    else if (entry.kind !== 'behavioral-observation' && !inst) rejected = 'evidence-without-installed';
    else if (inst && entry.resolvedPathId !== undefined && entry.resolvedPathId !== inst.resolvedPathId) {
      rejected = 'evidence-path-mismatch';
    } else if (inst && entry.algorithm !== undefined && entry.algorithm !== inst.algorithm) {
      rejected = 'evidence-algorithm-mismatch';
    } else if (inst && entry.folderHash !== undefined && entry.folderHash !== inst.folderHash) {
      rejected = 'evidence-hash-stale';
    } else if (!entry.identifiesSkill) {
      rejected = 'evidence-not-identifying';
    }
    if (rejected) {
      fatal(`${entry.kind}-${rejected}`, where);
      ch.state = 'rejected';
      return;
    }
    if (ch.state === 'unavailable') fatal('evidence-conflict', where);
    const key = `${entry.kind}|${entry.hostId}|${entry.resolvedPathId ?? ''}`;
    const prior = observedByKey.get(key);
    if (prior !== undefined && prior !== (entry.folderHash ?? '')) fatal('evidence-conflict', where);
    observedByKey.set(key, entry.folderHash ?? '');
    if (ch.state !== 'rejected') ch.state = 'confirmed';
  });

  const blocked = blockers > 0;
  channels.nativeDiscovery.countsForHost = channels.nativeDiscovery.state === 'confirmed' && !blocked;
  if (channels.behavioralObservation.state === 'not-supplied') channels.behavioralObservation.state = 'unavailable';
  channels.metadata.countsForHost = false;
  channels.explicitFileRead.countsForHost = false;
  channels.behavioralObservation.countsForHost = false;

  let strongest = 'none';
  for (const kind of ['metadata', 'explicit-file-read', 'native-discovery']) {
    if (channels[CHANNEL_KEY[kind]].state === 'confirmed' && STRENGTH_ORDER.indexOf(kind) > STRENGTH_ORDER.indexOf(strongest)) {
      strongest = kind;
    }
  }

  let status;
  if (blocked) status = 'unverified';
  else if (!inst) status = 'installed-unobserved';
  else if (!src) status = 'source-unreviewed';
  else if (comparison.state === 'diverged-undeclared') status = 'diverged-undeclared';
  else if (comparison.state === 'customized-preserved') status = 'customized-preserved';
  else status = channels.nativeDiscovery.countsForHost ? 'verified-native' : 'equal-unobserved';

  const hostNativeVerified = status === 'verified-native';
  const statusReason = {
    'equal-unobserved': ['no-native-discovery-for-host', 'receipt.evidence'],
    'source-unreviewed': ['source-review-absent', 'receipt.source'],
    'installed-unobserved': ['installed-observation-absent', 'receipt.installed'],
    'diverged-undeclared': ['installed-differs-from-reviewed-source', 'receipt.installed'],
    'customized-preserved': ['installed-customized-preserved', 'receipt.installed.customization'],
  }[status];
  if (statusReason) reasons.push({ code: statusReason[0], path: statusReason[1] });

  return {
    schema: RESULT_SCHEMA,
    ok: hostNativeVerified,
    status,
    hostNativeVerified,
    receiptId: receipt.receiptId,
    skillId: skill.id,
    hostId: host.id,
    strongestCountedEvidence: blocked ? 'none' : strongest,
    source: src
      ? {
          state: 'reviewed-reference',
          reviewRef: src.reviewRef,
          algorithm: src.algorithm,
          folderHash: src.folderHash,
          entrypointHash: src.entrypointHash,
        }
      : { state: 'absent', reviewRef: null, algorithm: null, folderHash: null, entrypointHash: null },
    installed: inst
      ? {
          state: 'observed',
          hostId: inst.hostId,
          resolvedPathId: inst.resolvedPathId,
          algorithm: inst.algorithm,
          folderHash: inst.folderHash,
          entrypointHash: inst.entrypointHash,
        }
      : { state: 'absent', hostId: null, resolvedPathId: null, algorithm: null, folderHash: null, entrypointHash: null },
    comparison,
    channels,
    reasons,
    note: NOTE,
  };
}

/** Read one bounded UTF-8 JSON file (regular file only) and evaluate it. Read-only. */
export function verifyReceiptFile(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return unreadableResult('input-unreadable');
  }
  if (!stat.isFile()) return unreadableResult('input-not-a-regular-file');
  if (stat.size > LIMITS.maxInputBytes) return unreadableResult('input-too-large');
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    return unreadableResult('input-unreadable');
  }
  if (buf.length > LIMITS.maxInputBytes) return unreadableResult('input-too-large');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return unreadableResult('input-not-utf8');
  }
  if (text.charCodeAt(0) === 0xfeff) return unreadableResult('input-has-bom');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unreadableResult('input-not-json');
  }
  return verifyIdentityReceipt(parsed);
}

export function formatIdentityResult(result) {
  const lines = [
    `Identity receipt ${result.receiptId ?? '(unreadable)'}: ${result.status.toUpperCase()}`,
    `  host-native verified: ${result.hostNativeVerified ? 'yes' : 'no'}`,
  ];
  if (result.skillId) lines.push(`  skill: ${result.skillId} on host ${result.hostId}`);
  if (result.comparison) lines.push(`  source vs installed: ${result.comparison.state}`);
  if (result.channels) {
    for (const [name, ch] of Object.entries(result.channels)) {
      lines.push(`  ${name}: ${ch.state}${ch.countsForHost ? ' (counts for host)' : ''}`);
    }
  }
  for (const r of result.reasons) lines.push(`  - ${r.code} (${r.path})`);
  lines.push(`  ${result.note}`);
  return lines.join('\n');
}
