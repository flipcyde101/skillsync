import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EM_DASH = '\u2014';
const MANIFEST_FILE = '.skillsync.json';
const IGNORED_NAMES = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', MANIFEST_FILE]);
const TEXT_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.sh',
  '.ps1',
  '.json',
  '.yml',
  '.yaml',
  '.toml',
]);

export function expandHome(inputPath, homeDir = os.homedir()) {
  if (!inputPath) return inputPath;
  const trimmed = inputPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export function getDefaultSkillDirs(homeDir = os.homedir()) {
  const candidates = [
    'D:\\Codex\\Tools\\OwnerRepoSuite\\skills',
    path.join(homeDir, '.codex', 'skills'),
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.gemini', 'config', 'skills'),
    path.join(homeDir, '.claude', 'skills'),
  ];
  return candidates.filter((dir) => fs.existsSync(dir));
}

export function discoverSkills(rootDir, maxDepth = 4) {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) {
    return [];
  }

  const rootSkillMd = path.join(resolvedRoot, 'SKILL.md');
  if (fs.existsSync(rootSkillMd) && fs.statSync(rootSkillMd).isFile()) {
    return [
      {
        key: path.basename(resolvedRoot),
        dir: resolvedRoot,
        skillMdPath: rootSkillMd,
      },
    ];
  }

  const found = [];

  function walk(currentDir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || IGNORED_NAMES.has(entry.name)) continue;

      const subDir = path.join(currentDir, entry.name);
      const skillMd = path.join(subDir, 'SKILL.md');
      if (fs.existsSync(skillMd) && fs.statSync(skillMd).isFile()) {
        const relKey = path.relative(resolvedRoot, subDir).split(path.sep).join('/');
        found.push({
          key: relKey,
          dir: subDir,
          skillMdPath: skillMd,
        });
      } else {
        walk(subDir, depth + 1);
      }
    }
  }

  walk(resolvedRoot, 1);
  found.sort((a, b) => a.key.localeCompare(b.key));
  return found;
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseFrontmatter(rawContent) {
  const clean = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const lines = clean.split(/\r?\n/);

  if (lines.length === 0 || lines[0].trim() !== '---') {
    return {
      hasFrontmatter: false,
      error: 'Missing opening YAML frontmatter delimiter (---) on line 1',
      attributes: {},
      bodyStartLine: 1,
    };
  }

  let closeIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      closeIndex = i;
      break;
    }
  }

  if (closeIndex === -1) {
    return {
      hasFrontmatter: false,
      error: 'Unclosed YAML frontmatter block (missing closing ---)',
      attributes: {},
      bodyStartLine: 1,
    };
  }

  const attributes = {};
  let i = 1;
  while (i < closeIndex) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }

    const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) {
      i += 1;
      continue;
    }

    const key = match[1];
    const rawValue = match[2].trim();

    if (/^[|>][-+]?$/.test(rawValue)) {
      const blockLines = [];
      i += 1;
      while (i < closeIndex) {
        const nextLine = lines[i];
        if (nextLine.trim() === '') {
          blockLines.push('');
          i += 1;
        } else if (/^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine.trim());
          i += 1;
        } else {
          break;
        }
      }
      attributes[key] = blockLines.filter(Boolean).join(' ').trim();
      continue;
    }

    const parts = rawValue ? [unquoteYamlScalar(rawValue)] : [];
    i += 1;
    while (i < closeIndex && /^[ \t]+\S/.test(lines[i])) {
      parts.push(lines[i].trim());
      i += 1;
    }
    attributes[key] = parts.join(' ').trim();
  }

  return {
    hasFrontmatter: true,
    error: null,
    attributes,
    bodyStartLine: closeIndex + 2,
  };
}

function stripInlineCode(line) {
  return line.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length));
}

function normalizeRelativeTarget(rawTarget) {
  let target = rawTarget.trim();
  if (!target) return null;

  if (target.startsWith('<') && target.includes('>')) {
    target = target.slice(1, target.indexOf('>')).trim();
  } else {
    const spaceIdx = target.search(/\s/);
    if (spaceIdx !== -1) {
      // A Markdown destination may only be followed by a title: "t", 't' or (t). Anything else,
      // such as the placeholder prose "[Team roster](its link)", is not a link to resolve.
      const rest = target.slice(spaceIdx).trim();
      if (!/^(?:"[^"]*"|'[^']*'|\([^)]*\))$/.test(rest)) return null;
      target = target.slice(0, spaceIdx).trim();
    }
  }

  if (!target || target.startsWith('#') || target.startsWith('//')) {
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
    return null;
  }
  if (target.startsWith('/') || target.startsWith('\\')) {
    return null;
  }
  if (/[{}<>$*]/.test(target)) {
    return null;
  }

  const noHash = target.split('#')[0].split('?')[0].trim();
  if (!noHash) return null;

  try {
    return decodeURIComponent(noHash);
  } catch {
    return noHash;
  }
}

export function findBrokenRelativeLinks(rawContent, skillDir) {
  const lines = rawContent.split(/\r?\n/);
  const broken = [];
  let inFence = false;
  let fenceMarker = '';

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = markerChar;
      } else if (markerChar === fenceMarker) {
        inFence = false;
        fenceMarker = '';
      }
      continue;
    }
    if (inFence) continue;

    const cleaned = stripInlineCode(line);
    const candidates = [];

    const mdLinkRegex = /!?\[[^\]]*\]\(([^)]+)\)/g;
    let m;
    while ((m = mdLinkRegex.exec(cleaned)) !== null) {
      candidates.push(m[1]);
    }

    const refDefMatch = cleaned.match(/^\s*\[[^\]]+\]:\s*(\S+)/);
    if (refDefMatch) {
      candidates.push(refDefMatch[1]);
    }

    const htmlLinkRegex = /\b(?:href|src)=["']([^"']+)["']/gi;
    while ((m = htmlLinkRegex.exec(cleaned)) !== null) {
      candidates.push(m[1]);
    }

    for (const rawTarget of candidates) {
      const relPath = normalizeRelativeTarget(rawTarget);
      if (!relPath) continue;

      const resolved = path.resolve(skillDir, relPath);
      if (!fs.existsSync(resolved)) {
        broken.push({
          line: idx + 1,
          target: relPath,
        });
      }
    }
  }

  return broken;
}

function countLines(content) {
  if (!content) return 0;
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function findEmDashesInSkill(skillDir) {
  const hits = [];

  function walk(currentDir) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.')) {
          walk(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) continue;

      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_EXTENSIONS.has(ext)) continue;

      let text;
      try {
        text = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      if (!text.includes(EM_DASH)) continue;

      const lines = text.split(/\r?\n/);
      let count = 0;
      let firstLine = 1;
      let recordedFirst = false;
      for (let i = 0; i < lines.length; i += 1) {
        const lineMatches = lines[i].split(EM_DASH).length - 1;
        if (lineMatches > 0) {
          count += lineMatches;
          if (!recordedFirst) {
            firstLine = i + 1;
            recordedFirst = true;
          }
        }
      }

      hits.push({
        file: path.relative(skillDir, fullPath).split(path.sep).join('/'),
        line: firstLine,
        count,
      });
    }
  }

  walk(skillDir);
  return hits;
}

export function auditSkill(skill) {
  const issues = [];
  const rawContent = fs.readFileSync(skill.skillMdPath, 'utf8');
  const lineCount = countLines(rawContent);

  const fm = parseFrontmatter(rawContent);
  if (!fm.hasFrontmatter) {
    issues.push({
      severity: 'error',
      code: 'FRONTMATTER_INVALID',
      line: 1,
      message: fm.error,
    });
  } else {
    if (!fm.attributes.name || !fm.attributes.name.trim()) {
      issues.push({
        severity: 'error',
        code: 'FRONTMATTER_MISSING_NAME',
        line: 1,
        message: 'YAML frontmatter is missing a non-empty "name" field',
      });
    }
    if (!fm.attributes.description || !fm.attributes.description.trim()) {
      issues.push({
        severity: 'error',
        code: 'FRONTMATTER_MISSING_DESCRIPTION',
        line: 1,
        message: 'YAML frontmatter is missing a non-empty "description" field',
      });
    }
  }

  const brokenLinks = findBrokenRelativeLinks(rawContent, skill.dir);
  for (const link of brokenLinks) {
    issues.push({
      severity: 'error',
      code: 'BROKEN_RELATIVE_LINK',
      line: link.line,
      target: link.target,
      message: `Broken relative file link "${link.target}" on line ${link.line}`,
    });
  }

  if (lineCount > 500) {
    issues.push({
      severity: 'warning',
      code: 'OVERSIZED_SKILL_MD',
      line: 501,
      lineCount,
      message: `SKILL.md is ${lineCount} lines (exceeds 500 line recommendation)`,
    });
  }

  const emDashHits = findEmDashesInSkill(skill.dir);
  for (const hit of emDashHits) {
    issues.push({
      severity: 'error',
      code: 'EM_DASH_FOUND',
      file: hit.file,
      line: hit.line,
      count: hit.count,
      message: `Found ${hit.count} U+2014 em dash character(s) in ${hit.file} (first on line ${hit.line})`,
    });
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  return {
    key: skill.key,
    name: fm.attributes.name || null,
    dir: skill.dir,
    lineCount,
    valid: errorCount === 0,
    errorCount,
    warningCount,
    issues,
  };
}

export function auditDirectories(dirs, options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const targetDirs =
    dirs && dirs.length > 0
      ? dirs.map((d) => path.resolve(expandHome(d, homeDir)))
      : getDefaultSkillDirs(homeDir);

  const results = [];
  const dirSummaries = [];
  let totalErrors = 0;
  let totalWarnings = 0;

  for (const rootDir of targetDirs) {
    if (!fs.existsSync(rootDir)) {
      totalErrors += 1;
      dirSummaries.push({
        dir: rootDir,
        exists: false,
        skillCount: 0,
      });
      results.push({
        key: rootDir,
        name: null,
        dir: rootDir,
        lineCount: 0,
        valid: false,
        errorCount: 1,
        warningCount: 0,
        issues: [
          {
            severity: 'error',
            code: 'DIRECTORY_NOT_FOUND',
            line: 0,
            message: `Skill directory does not exist: ${rootDir}`,
          },
        ],
      });
      continue;
    }

    const skills = discoverSkills(rootDir);
    dirSummaries.push({
      dir: rootDir,
      exists: true,
      skillCount: skills.length,
    });

    for (const skill of skills) {
      const report = auditSkill(skill);
      report.rootDir = rootDir;
      totalErrors += report.errorCount;
      totalWarnings += report.warningCount;
      results.push(report);
    }
  }

  return {
    ok: totalErrors === 0 && (!options.strict || totalWarnings === 0),
    directories: dirSummaries,
    summary: {
      directoriesScanned: targetDirs.length,
      skillsScanned: results.filter((r) => r.issues[0]?.code !== 'DIRECTORY_NOT_FOUND').length,
      validSkills: results.filter((r) => r.valid).length,
      invalidSkills: results.filter((r) => !r.valid).length,
      errors: totalErrors,
      warnings: totalWarnings,
    },
    skills: results,
  };
}

export function computeSkillSnapshot(skillDir) {
  const files = [];
  let maxMtimeMs = 0;

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.')) {
          walk(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) continue;

      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs > maxMtimeMs) {
        maxMtimeMs = stat.mtimeMs;
      }
      const relPath = path.relative(skillDir, fullPath).split(path.sep).join('/');
      const buf = fs.readFileSync(fullPath);
      const fileHash = crypto.createHash('sha256').update(buf).digest('hex');
      files.push({
        relPath,
        hash: fileHash,
        size: buf.length,
        mtimeMs: stat.mtimeMs,
      });
    }
  }

  walk(skillDir);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const dirHasher = crypto.createHash('sha256');
  for (const file of files) {
    dirHasher.update(`${file.relPath}\0${file.size}\0${file.hash}\n`);
  }

  return {
    hash: dirHasher.digest('hex'),
    maxMtimeMs,
    fileCount: files.length,
    files,
  };
}

function readManifest(toDir) {
  const manifestPath = path.join(toDir, MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) {
    return { skills: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.skills && typeof parsed.skills === 'object') {
      return parsed;
    }
  } catch {
    // Ignore corrupt manifest and fall back to mtime/hash comparison
  }
  return { skills: {} };
}

function writeManifest(toDir, manifest) {
  const manifestPath = path.join(toDir, MANIFEST_FILE);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

export function diffDirectories(fromDirInput, toDirInput, options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const fromDir = path.resolve(expandHome(fromDirInput, homeDir));
  const toDir = path.resolve(expandHome(toDirInput, homeDir));

  if (!fs.existsSync(fromDir)) {
    throw new Error(`Source directory does not exist: ${fromDir}`);
  }

  const fromSkills = discoverSkills(fromDir);
  const toSkills = fs.existsSync(toDir) ? discoverSkills(toDir) : [];

  const fromMap = new Map(fromSkills.map((s) => [s.key, s]));
  const toMap = new Map(toSkills.map((s) => [s.key, s]));
  const manifest = fs.existsSync(toDir) ? readManifest(toDir) : { skills: {} };

  const allKeys = Array.from(new Set([...fromMap.keys(), ...toMap.keys()])).sort((a, b) =>
    a.localeCompare(b),
  );

  const entries = [];
  const counts = {
    missing: 0,
    outdated: 0,
    identical: 0,
    diverged: 0,
    total: allKeys.length,
  };

  for (const key of allKeys) {
    const src = fromMap.get(key);
    const dst = toMap.get(key);

    if (src && !dst) {
      const snapFrom = computeSkillSnapshot(src.dir);
      counts.missing += 1;
      entries.push({
        key,
        status: 'missing',
        fromHash: snapFrom.hash,
        toHash: null,
        fromDir: src.dir,
        toDir: path.join(toDir, ...key.split('/')),
      });
      continue;
    }

    if (!src && dst) {
      const snapTo = computeSkillSnapshot(dst.dir);
      counts.diverged += 1;
      entries.push({
        key,
        status: 'diverged',
        reason: 'only_in_target',
        fromHash: null,
        toHash: snapTo.hash,
        fromDir: null,
        toDir: dst.dir,
      });
      continue;
    }

    const snapFrom = computeSkillSnapshot(src.dir);
    const snapTo = computeSkillSnapshot(dst.dir);

    if (snapFrom.hash === snapTo.hash) {
      counts.identical += 1;
      entries.push({
        key,
        status: 'identical',
        fromHash: snapFrom.hash,
        toHash: snapTo.hash,
        fromDir: src.dir,
        toDir: dst.dir,
      });
      continue;
    }

    const recorded = manifest.skills[key];
    let status;
    let reason;

    if (recorded && typeof recorded.hash === 'string') {
      if (snapTo.hash === recorded.hash) {
        status = 'outdated';
        reason = 'source_updated_since_sync';
      } else {
        status = 'diverged';
        reason = 'target_modified_since_sync';
      }
    } else if (snapTo.maxMtimeMs > snapFrom.maxMtimeMs) {
      status = 'diverged';
      reason = 'target_newer_than_source';
    } else {
      status = 'outdated';
      reason = 'source_newer_or_ahead';
    }

    counts[status] += 1;
    entries.push({
      key,
      status,
      reason,
      fromHash: snapFrom.hash,
      toHash: snapTo.hash,
      fromDir: src.dir,
      toDir: dst.dir,
    });
  }

  return {
    from: fromDir,
    to: toDir,
    summary: counts,
    skills: entries,
  };
}

export class SkillSyncError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SkillSyncError';
    Object.assign(this, details);
  }
}

function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// Reject the root, the target and every existing component between them when it is a link
// (symlink or Windows junction), so a staged swap never follows a link out of the target root.
function assertNoLinkedPath(root, target) {
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SkillSyncError(`Target ${target} is outside the sync root ${root}`, { code: 'path_outside_root' });
  }
  let current = root;
  const parts = rel ? rel.split(path.sep) : [];
  if (isLink(current)) throw new SkillSyncError(`Linked sync root rejected: ${current}`, { code: 'linked_path' });
  for (const part of parts) {
    current = path.join(current, part);
    if (isLink(current)) throw new SkillSyncError(`Linked path rejected: ${current}`, { code: 'linked_path' });
  }
}

// Entries the content hash skips are also never copied, so stage and source hash the same and
// anything excluded in an old destination stays only in the preserved backup.
function isHashExcluded(entry) {
  return IGNORED_NAMES.has(entry.name) || (entry.isDirectory() && entry.name.startsWith('.'));
}

// Every existing ancestor of the sync root (and the root itself) must be a real directory.
// lstat also reports dangling links, which existsSync would treat as absent.
function assertNoLinkedAncestors(root) {
  let current = path.resolve(root);
  for (;;) {
    if (isLink(current)) throw new SkillSyncError(`Linked sync root or ancestor rejected: ${current}`, { code: 'linked_path' });
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function lexists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function assertPlainTree(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (isHashExcluded(entry)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
      throw new SkillSyncError(`Source contains a link or special file, refusing to copy: ${full}`, { code: 'linked_source' });
    }
    if (entry.isDirectory()) assertPlainTree(full);
  }
}

let tempCounter = 0;
function taskTempName(toDir, kind) {
  tempCounter += 1;
  const tag = `${process.pid}-${Date.now().toString(36)}-${tempCounter}`;
  return path.join(path.dirname(toDir), `.skillsync-${kind}-${path.basename(toDir)}-${tag}`);
}

// Only ever removes a path this call created: a dot-prefixed skillsync sibling of the target.
function removeTaskOwned(tempPath, toDir) {
  const base = path.basename(tempPath);
  if (path.dirname(tempPath) !== path.dirname(toDir) || !base.startsWith('.skillsync-') || isLink(tempPath)) return;
  fs.rmSync(tempPath, { recursive: true, force: true });
}

/**
 * Replace (or create) one skill directory without ever deleting the original first.
 * 1. Stage a copy beside the target (same volume) and verify it against the source hash.
 * 2. Confirm the destination still matches the diffed hash (no concurrent edit).
 * 3. Rename the destination aside, rename the stage into place, verify, then drop the old copy.
 * Any failure restores the original; recovery data is kept and its path reported.
 */
function hasUnhashedEntries(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).some(entry => {
    if (IGNORED_NAMES.has(entry.name)) return true;
    if (entry.isDirectory()) {
      return entry.name.startsWith('.') || hasUnhashedEntries(path.join(dir, entry.name));
    }
    return !entry.isFile();
  });
}

function replaceSkillDir(item, syncRoot, hooks = {}) {
  const { fromDir, toDir } = item;
  assertNoLinkedAncestors(syncRoot);
  assertNoLinkedPath(syncRoot, toDir);
  assertNoLinkedPath(syncRoot, path.dirname(toDir));
  const exists = lexists(toDir);
  if (isLink(fromDir)) throw new SkillSyncError(`Linked source rejected: ${fromDir}`, { code: 'linked_source' });
  assertPlainTree(fromDir);
  fs.mkdirSync(path.dirname(toDir), { recursive: true });
  assertNoLinkedPath(syncRoot, path.dirname(toDir));

  if (exists && computeSkillSnapshot(toDir).hash !== item.toHash) {
    throw new SkillSyncError(`Destination changed since it was compared, not overwriting: ${toDir}`, { code: 'destination_changed' });
  }
  if (!exists && item.toHash) {
    throw new SkillSyncError(`Destination disappeared since it was compared: ${toDir}`, { code: 'destination_changed' });
  }

  const stage = taskTempName(toDir, 'stage');
  try {
    fs.mkdirSync(stage);
    fs.cpSync(fromDir, stage, {
      recursive: true,
      errorOnExist: true,
      force: false,
      filter: (src) => {
        if (src === fromDir) return true;
        const isDir = fs.lstatSync(src).isDirectory();
        return !isHashExcluded({ name: path.basename(src), isDirectory: () => isDir });
      },
    });
    hooks.afterStage?.({ stage, toDir });
    if (computeSkillSnapshot(fromDir).hash !== item.fromHash) {
      throw new SkillSyncError(`Source changed during sync: ${fromDir}`, { code: 'source_changed' });
    }
  } catch (err) {
    removeTaskOwned(stage, toDir);
    throw err;
  }
  if (computeSkillSnapshot(stage).hash !== item.fromHash) {
    throw new SkillSyncError(`Staged copy failed verification; kept for inspection: ${stage}`, {
      code: 'stage_verification_failed',
      recoveryPath: stage,
    });
  }

  hooks.beforeSwap?.({ stage, toDir });

  // Links may appear between the first check and the rename; check again right before touching paths.
  try {
    assertNoLinkedAncestors(syncRoot);
    assertNoLinkedPath(syncRoot, toDir);
  } catch (err) {
    removeTaskOwned(stage, toDir);
    throw err;
  }

  if (!exists) {
    if (lexists(toDir)) {
      removeTaskOwned(stage, toDir);
      throw new SkillSyncError(`Destination appeared during sync, not overwriting: ${toDir}`, { code: 'destination_changed' });
    }
    try {
      fs.renameSync(stage, toDir);
    } catch (err) {
      removeTaskOwned(stage, toDir);
      throw new SkillSyncError(`Could not place new skill ${toDir}: ${err.message}`, { code: 'rename_failed' });
    }
    hooks.afterSwap?.({ toDir, backup: null });
    if (computeSkillSnapshot(toDir).hash !== item.fromHash) {
      const failed = taskTempName(toDir, 'failed');
      try {
        hooks.beforeQuarantine?.({ toDir, failed });
        fs.renameSync(toDir, failed);
      } catch (err) {
        throw new SkillSyncError(
          `Created skill failed verification and ${toDir} could not be quarantined (${err.message}); it remains discoverable and unverified`,
          { code: 'verification_failed_locked', recoveryPath: toDir },
        );
      }
      throw new SkillSyncError(`Created skill failed verification; unverified copy quarantined at ${failed}`, {
        code: 'verification_failed',
        recoveryPath: failed,
      });
    }
    return { recoveryPath: null };
  }

  const backup = taskTempName(toDir, 'old');
  try {
    fs.renameSync(toDir, backup);
  } catch (err) {
    removeTaskOwned(stage, toDir);
    throw new SkillSyncError(`Could not move ${toDir} aside, original untouched: ${err.message}`, { code: 'rename_failed' });
  }
  const restoreOriginal = (reason, extra = {}) => {
    try {
      fs.renameSync(backup, toDir);
    } catch (restoreErr) {
      throw new SkillSyncError(`${reason}. RESTORE FAILED, original kept at ${backup}: ${restoreErr.message}`, {
        code: 'restore_failed',
        recoveryPath: backup,
      });
    }
    return extra;
  };

  hooks.afterMoveAside?.({ backup, toDir });
  if (computeSkillSnapshot(backup).hash !== item.toHash) {
    restoreOriginal('Destination was edited while being replaced');
    removeTaskOwned(stage, toDir);
    throw new SkillSyncError(`Destination changed during replacement, original restored: ${toDir}`, { code: 'destination_changed' });
  }

  try {
    fs.renameSync(stage, toDir);
  } catch (err) {
    restoreOriginal(`Replacement failed: ${err.message}`);
    removeTaskOwned(stage, toDir);
    throw new SkillSyncError(`Replacement failed, original restored: ${err.message}`, { code: 'rename_failed' });
  }

  hooks.afterSwap?.({ toDir, backup });
  if (computeSkillSnapshot(toDir).hash !== item.fromHash) {
    const failed = taskTempName(toDir, 'failed');
    try {
      hooks.beforeQuarantine?.({ toDir, failed });
      fs.renameSync(toDir, failed);
    } catch (err) {
      // The bad destination cannot be moved (for example a locked file). The original stays safe at backup.
      throw new SkillSyncError(
        `Replacement failed verification and ${toDir} could not be quarantined (${err.message}). The original is preserved at ${backup}`,
        { code: 'verification_failed_locked', recoveryPath: backup },
      );
    }
    restoreOriginal('Replacement failed verification');
    throw new SkillSyncError(`Replacement failed verification, original restored; bad copy kept at ${failed}`, {
      code: 'verification_failed',
      recoveryPath: failed,
    });
  }

  if (computeSkillSnapshot(backup).hash !== item.toHash) {
    return { recoveryPath: backup, warning: 'Old copy changed after comparison; it is kept as recovery data' };
  }
  try {
    if (hasUnhashedEntries(backup)) {
      return { recoveryPath: backup, warning: 'The old copy contains data outside the comparison; it is kept as recovery data' };
    }
  } catch {
    return { recoveryPath: backup, warning: 'The old copy could not be inventoried; it is kept as recovery data' };
  }
  removeTaskOwned(backup, toDir);
  return { recoveryPath: null };
}

function writeManifestAtomic(toDir, manifest) {
  const manifestPath = path.join(toDir, MANIFEST_FILE);
  const tmp = `${manifestPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, manifestPath);
}

export function syncDirectories(fromDirInput, toDirInput, options = {}) {
  const apply = Boolean(options.apply);
  const force = Boolean(options.force);
  const diff = diffDirectories(fromDirInput, toDirInput, options);

  const actions = [];
  const failures = [];
  let created = 0;
  let updated = 0;
  let overwritten = 0;
  let skippedDiverged = 0;
  let unchanged = 0;

  if (apply) assertNoLinkedAncestors(diff.to);
  const manifest = fs.existsSync(diff.to) ? readManifest(diff.to) : { skills: {} };

  if (apply) {
    fs.mkdirSync(diff.to, { recursive: true });
    assertNoLinkedPath(diff.to, diff.to);
  }

  const record = (item) => {
    manifest.skills[item.key] = { hash: item.fromHash, syncedAt: new Date().toISOString() };
  };

  for (const item of diff.skills) {
    if (item.status === 'identical') {
      unchanged += 1;
      if (apply) record(item);
      actions.push({ key: item.key, status: item.status, action: 'noop', applied: false });
      continue;
    }

    let action = null;
    if (item.status === 'missing') action = 'create';
    else if (item.status === 'outdated') action = 'update';
    else if (item.status === 'diverged' && force && item.fromDir) action = 'overwrite';

    if (!action) {
      skippedDiverged += 1;
      actions.push({ key: item.key, status: item.status, action: 'skip-diverged', applied: false });
      continue;
    }

    if (apply) {
      try {
        const result = replaceSkillDir(item, diff.to, options.hooks);
        record(item);
        const entry = { key: item.key, status: item.status, action, applied: true };
        if (result.recoveryPath) {
          entry.recoveryPath = result.recoveryPath;
          entry.warning = result.warning;
        }
        actions.push(entry);
      } catch (err) {
        failures.push({ key: item.key, code: err.code || 'error', message: err.message, recoveryPath: err.recoveryPath || null });
        actions.push({
          key: item.key, status: item.status, action, applied: false, error: err.message, code: err.code || 'error',
          recoveryPath: err.recoveryPath || null,
        });
        continue;
      }
    } else {
      actions.push({ key: item.key, status: item.status, action, applied: false });
    }
    if (action === 'create') created += 1;
    else if (action === 'update') updated += 1;
    else overwritten += 1;
  }

  if (apply) {
    writeManifestAtomic(diff.to, manifest);
  }

  const report = {
    dryRun: !apply,
    applied: apply,
    from: diff.from,
    to: diff.to,
    summary: {
      created,
      updated,
      overwritten,
      unchanged,
      skippedDiverged,
      failed: failures.length,
      total: diff.skills.length,
    },
    actions,
  };

  if (failures.length) {
    const detail = failures
      .map((f) => `${f.key} (${f.code}): ${f.message}${f.recoveryPath ? ` [recovery: ${f.recoveryPath}]` : ''}`)
      .join('; ');
    throw new SkillSyncError(`Sync finished with ${failures.length} failed skill(s), originals preserved: ${detail}`, { report, failures });
  }
  return report;
}