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

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Hash everything a sync can copy: regular files at any depth (including hidden
 * folders), empty folders, and links. Links and special files are never copied,
 * but they are hashed and listed in `unsafe` so a change to one is detected and
 * a sync refuses to run over them. Only IGNORED_NAMES are skipped, and the copy
 * step uses the same rule, so what is hashed is what is installed.
 */
export function computeSkillSnapshot(skillDir) {
  const entries = [];
  const files = [];
  const unsafe = [];
  let maxMtimeMs = 0;

  function walk(currentDir) {
    const names = fs.readdirSync(currentDir);
    let visible = 0;
    for (const name of names) {
      if (IGNORED_NAMES.has(name)) continue;
      visible += 1;
      const fullPath = path.join(currentDir, name);
      const relPath = path.relative(skillDir, fullPath).split(path.sep).join('/');
      const stat = fs.lstatSync(fullPath);

      if (stat.isSymbolicLink()) {
        unsafe.push(relPath);
        const target = fs.readlinkSync(fullPath);
        entries.push({ relPath, line: `L\0${relPath}\0${target}\n` });
      } else if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile()) {
        if (stat.mtimeMs > maxMtimeMs) {
          maxMtimeMs = stat.mtimeMs;
        }
        const buf = fs.readFileSync(fullPath);
        const fileHash = crypto.createHash('sha256').update(buf).digest('hex');
        files.push({ relPath, hash: fileHash, size: buf.length, mtimeMs: stat.mtimeMs });
        entries.push({ relPath, line: `${relPath}\0${buf.length}\0${fileHash}\n` });
      } else {
        unsafe.push(relPath);
        entries.push({ relPath, line: `S\0${relPath}\n` });
      }
    }
    if (visible === 0 && currentDir !== skillDir) {
      const relPath = path.relative(skillDir, currentDir).split(path.sep).join('/');
      entries.push({ relPath, line: `D\0${relPath}\n` });
    }
  }

  walk(skillDir);
  entries.sort((x, y) => compareCodePoints(x.relPath, y.relPath));
  files.sort((x, y) => compareCodePoints(x.relPath, y.relPath));

  const dirHasher = crypto.createHash('sha256');
  for (const entry of entries) {
    dirHasher.update(entry.line);
  }

  return {
    hash: dirHasher.digest('hex'),
    maxMtimeMs,
    fileCount: files.length,
    files,
    unsafe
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

function describeError(err) {
  return err && err.message ? err.message : String(err);
}

function hasEntry(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Refuse a destination that could write outside the target root. Every existing
 * path component between the root and the destination must be a real directory
 * (no symlink or junction), and the deepest existing one must resolve inside the
 * real target root. Checked lexically AND through the filesystem.
 */
export function assertSafeTarget(rootDir, destDir) {
  const rel = path.relative(rootDir, destDir);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing to replace ${destDir}: not inside the target root ${rootDir}`);
  }
  const realRoot = fs.realpathSync(rootDir);
  let current = rootDir;
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write through a link or junction at ${current}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Refusing to replace ${destDir}: ${current} is not a folder`);
    }
    const real = fs.realpathSync(current);
    const expected = path.join(realRoot, path.relative(rootDir, current));
    if (real.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`Refusing to write: ${current} resolves outside the target root`);
    }
  }
}

/**
 * Copy exactly what computeSkillSnapshot hashes: folders and regular files,
 * hidden ones included. A link or special file anywhere in the source is an
 * error rather than something to copy or follow.
 */
function copySkillTree(srcDir, destDir, baseDir = srcDir) {
  fs.mkdirSync(destDir);
  for (const name of fs.readdirSync(srcDir)) {
    if (IGNORED_NAMES.has(name)) continue;
    const from = path.join(srcDir, name);
    const to = path.join(destDir, name);
    const stat = fs.lstatSync(from);
    if (stat.isDirectory()) {
      copySkillTree(from, to, baseDir);
    } else if (stat.isFile()) {
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    } else {
      const rel = path.relative(baseDir, from).split(path.sep).join('/');
      throw new Error(`Refusing to copy ${rel}: links and special files are not allowed in skill folders`);
    }
  }
}

function writeManifest(toDir, manifest) {
  const manifestPath = path.join(toDir, MANIFEST_FILE);
  const tmpPath = `${manifestPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, manifestPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/**
 * Install a verified copy of srcDir at destDir without ever leaving destDir
 * missing or half written, and without discarding the original yet.
 *
 * 1. Check the destination path is safe, then copy into a hidden sibling stage
 *    folder and verify its hash against expectedHash (the source hash from the
 *    diff, so a source that changed since is rejected too).
 * 2. If destDir exists, move it aside to a hidden sibling backup, re-hash the
 *    backup against expectedDestHash (nobody edited it since the diff), then
 *    rename the stage into place. Any failure, including a read error during
 *    verification, restores the backup and removes the stage.
 * 3. The returned handle keeps the backup until finalize(). undo() puts the
 *    original back (or removes a newly created folder). Callers finalize only
 *    after everything that describes the change, such as the manifest, is
 *    published.
 *
 * If a restore itself fails, the backup is kept and its path is in the error.
 */
export function replaceSkillDirectory(
  srcDir,
  destDir,
  expectedHash,
  expectedDestHash = null,
  rootDir = null
) {
  if (rootDir) assertSafeTarget(rootDir, destDir);
  const parentDir = path.dirname(destDir);
  fs.mkdirSync(parentDir, { recursive: true });
  if (rootDir) assertSafeTarget(rootDir, destDir);

  const token = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const stageDir = path.join(parentDir, `.skillsync-stage-${token}`);
  const backupDir = path.join(parentDir, `.skillsync-backup-${token}`);
  const undoDir = path.join(parentDir, `.skillsync-undo-${token}`);
  const discardStage = () => fs.rmSync(stageDir, { recursive: true, force: true });

  try {
    copySkillTree(srcDir, stageDir);
    const staged = computeSkillSnapshot(stageDir);
    if (staged.hash !== expectedHash) {
      throw new Error(
        `Verification failed: staged copy of ${srcDir} does not match the source (source changed or copy corrupted)`
      );
    }
  } catch (err) {
    discardStage();
    throw err;
  }

  // The path could have been swapped for a link while the copy ran.
  try {
    if (rootDir) assertSafeTarget(rootDir, destDir);
  } catch (err) {
    discardStage();
    throw err;
  }

  if (!hasEntry(destDir)) {
    try {
      fs.renameSync(stageDir, destDir);
    } catch (err) {
      discardStage();
      throw err;
    }
    return {
      created: true,
      undo() {
        fs.rmSync(destDir, { recursive: true, force: true });
      },
      finalize() {}
    };
  }

  try {
    fs.renameSync(destDir, backupDir);
  } catch (err) {
    discardStage();
    throw err;
  }

  const restore = (cause) => {
    discardStage();
    try {
      fs.renameSync(backupDir, destDir);
    } catch (restoreErr) {
      throw new Error(
        `${describeError(cause)}; restore failed (${describeError(restoreErr)}); backup retained at ${backupDir}`
      );
    }
    throw cause;
  };

  try {
    if (expectedDestHash && computeSkillSnapshot(backupDir).hash !== expectedDestHash) {
      throw new Error(`Destination ${destDir} changed since the diff was computed; left untouched`);
    }
    fs.renameSync(stageDir, destDir);
  } catch (err) {
    restore(err);
  }

  return {
    created: false,
    backupDir,
    undo() {
      try {
        fs.renameSync(destDir, undoDir);
      } catch (err) {
        throw new Error(`could not move the new copy aside (${describeError(err)}); backup retained at ${backupDir}`);
      }
      try {
        fs.renameSync(backupDir, destDir);
      } catch (err) {
        try {
          fs.renameSync(undoDir, destDir);
        } catch {
          // Nothing more can be done safely; both copies are kept.
        }
        throw new Error(`could not restore the original (${describeError(err)}); backup retained at ${backupDir}`);
      }
      fs.rmSync(undoDir, { recursive: true, force: true });
    },
    finalize() {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  };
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

export function syncDirectories(fromDirInput, toDirInput, options = {}) {
  const apply = Boolean(options.apply);
  const force = Boolean(options.force);
  const diff = diffDirectories(fromDirInput, toDirInput, options);

  const actions = [];
  const counts = { created: 0, updated: 0, overwritten: 0 };
  let skippedDiverged = 0;
  let unchanged = 0;
  let failed = 0;
  const pending = [];

  const manifest = fs.existsSync(diff.to) ? readManifest(diff.to) : { skills: {} };
  const nextSkills = { ...manifest.skills };

  if (apply) {
    fs.mkdirSync(diff.to, { recursive: true });
  }

  function failedAction(item, action, err) {
    return {
      key: item.key,
      status: item.status,
      action: 'failed',
      attempted: action,
      applied: false,
      error: describeError(err)
    };
  }

  function install(item, action, counterKey) {
    const base = { key: item.key, status: item.status, action };
    if (!apply) {
      counts[counterKey] += 1;
      actions.push({ ...base, applied: false });
      return;
    }
    try {
      const handle = replaceSkillDirectory(item.fromDir, item.toDir, item.fromHash, item.toHash, diff.to);
      counts[counterKey] += 1;
      actions.push({ ...base, applied: true });
      pending.push({ item, handle, counterKey, actionIndex: actions.length - 1, action });
      nextSkills[item.key] = { hash: item.fromHash, syncedAt: new Date().toISOString() };
    } catch (err) {
      failed += 1;
      actions.push(failedAction(item, action, err));
    }
  }

  // Undo every applied replacement, newest first. Returns the failures, if any.
  function rollbackPending(reason) {
    const problems = [];
    for (const entry of [...pending].reverse()) {
      try {
        entry.handle.undo();
        counts[entry.counterKey] -= 1;
        failed += 1;
        actions[entry.actionIndex] = failedAction(
          entry.item,
          entry.action,
          new Error(`rolled back: ${reason}`)
        );
      } catch (err) {
        problems.push(`${entry.item.key}: ${describeError(err)}`);
        counts[entry.counterKey] -= 1;
        failed += 1;
        actions[entry.actionIndex] = failedAction(
          entry.item,
          entry.action,
          new Error(`${reason}; rollback incomplete: ${describeError(err)}`)
        );
      }
    }
    pending.length = 0;
    return problems;
  }

  let manifestError = null;
  const leftoverBackups = [];

  try {
    for (const item of diff.skills) {
      if (item.status === 'identical') {
        unchanged += 1;
        if (apply) {
          nextSkills[item.key] = { hash: item.fromHash, syncedAt: new Date().toISOString() };
        }
        actions.push({
          key: item.key,
          status: item.status,
          action: 'noop',
          applied: false
        });
        continue;
      }

      if (item.status === 'missing') {
        install(item, 'create', 'created');
        continue;
      }

      if (item.status === 'outdated') {
        install(item, 'update', 'updated');
        continue;
      }

      if (item.status === 'diverged') {
        if (force && item.fromDir) {
          install(item, 'overwrite', 'overwritten');
        } else {
          skippedDiverged += 1;
          actions.push({
            key: item.key,
            status: item.status,
            action: 'skip-diverged',
            applied: false
          });
        }
      }
    }
  } catch (err) {
    rollbackPending(describeError(err));
    throw err;
  }

  if (apply) {
    try {
      writeManifest(diff.to, { ...manifest, skills: nextSkills });
    } catch (err) {
      manifestError = `manifest could not be published: ${describeError(err)}`;
      const problems = rollbackPending(manifestError);
      if (problems.length > 0) {
        manifestError += `; rollback problems: ${problems.join('; ')}`;
      }
    }
    // The change is described on disk now, so the originals can go.
    for (const entry of pending) {
      try {
        entry.handle.finalize();
      } catch {
        if (entry.handle.backupDir) leftoverBackups.push(entry.handle.backupDir);
      }
    }
  }

  return {
    dryRun: !apply,
    applied: apply,
    from: diff.from,
    to: diff.to,
    manifestError,
    leftoverBackups,
    summary: {
      created: counts.created,
      updated: counts.updated,
      overwritten: counts.overwritten,
      unchanged,
      skippedDiverged,
      failed,
      total: diff.skills.length
    },
    actions
  };
}
