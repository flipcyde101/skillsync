# skillsync

Zero-dependency Node 24 ESM CLI to audit, diff, and sync local AI agent skill directories across Codex, Gemini, and Claude.

## Features

- **`skillsync audit`**: Scans skill directories (defaults to existing paths among `D:\Codex\Tools\OwnerRepoSuite\skills`, `~/.codex/skills`, `~/.agents/skills`, `~/.gemini/config/skills`, `~/.claude/skills`) and checks:
  - YAML frontmatter (`name` and `description` required)
  - Broken relative file links (`scripts/`, `references/`, local Markdown targets)
  - Oversized `SKILL.md` files (`>500` lines warning)
  - Forbidden U+2014 em dash characters
- **`skillsync diff`**: Compares two skill directories by deterministic SHA-256 folder content hash (`missing`, `outdated`, `identical`, `diverged`).
- **`skillsync sync`**: Safe dry-run by default. Copies `missing` and `outdated` skills from `--from` to `--to` only when `--apply` is provided.

## Sync safety

- `sync --apply` never deletes a skill before its replacement is ready. Each skill is copied into a hidden `.skillsync-stage-*` sibling directory (same volume), verified by content hash against the source, then swapped in with renames. The previous copy is moved to `.skillsync-old-*` and only removed after the new copy verifies.
- The destination is re-hashed against the diff just before the swap and again after the old copy is moved aside. If it changed (a concurrent edit), nothing is overwritten and the original is restored.
- If a copy, rename or verification fails, the original is restored and the command exits with an error listing each failed skill. A copy that failed verification, or an old copy edited after the swap, is kept and its path is printed as recovery data. Other skills in the same run still sync.
- If a swapped-in copy fails verification, the bad copy is quarantined as `.skillsync-failed-*` and the original restored. If the bad copy cannot be moved (for example a locked file), the error reports `recoveryPath` pointing at the preserved original in `.skillsync-old-*`. A newly created skill that fails verification is quarantined the same way so it is not discoverable; if that move fails, its path is reported as unverified.
- The copy skips exactly what the comparison hash skips (`.git`, `node_modules`, `__pycache__`, `.DS_Store`, the control manifest and hidden directories); such entries in the old destination are kept in the recovery copy, never deleted.
- Linked (symlink or junction) sync roots, any existing ancestor of the root, target paths (including dangling links) and source trees are rejected before any directory is created or renamed. Links inside excluded source directories are ignored because they are not copied.
- `sync` text output lists `recovery:` and `warning:` lines and `FAILED` actions. With `--json` a failed run still prints `ok: false`, `error`, `report` and `failures`.
- Limits: the swap is not atomic against writers that hold files open inside the skill, old copies containing entries excluded from the comparison are retained for recovery, and a brief window exists between the final existence check and the rename when creating a new skill.

## Identity receipts

`skillsync verify-receipt --input FILE --json` evaluates one bounded JSON identity receipt
(read-only; no live host query, no installs). Schema and result shape:
[docs/identity-receipt.md](docs/identity-receipt.md).

## Requirements

- Node.js 24+

## Usage

```powershell
# Show CLI help or version
node ./bin/skillsync.js --help
node ./bin/skillsync.js --version

# Audit default skill directories (or custom comma-separated paths)
node ./bin/skillsync.js audit
node ./bin/skillsync.js audit --dirs "D:\SkillsA,D:\SkillsB" --json

# Compare two skill folders
node ./bin/skillsync.js diff --from "D:\SkillsA" --to "D:\SkillsB" --json

# Preview sync (dry-run by default)
node ./bin/skillsync.js sync --from "D:\SkillsA" --to "D:\SkillsB"

# Apply sync changes to disk
node ./bin/skillsync.js sync --from "D:\SkillsA" --to "D:\SkillsB" --apply
```

## Development and Testing (Windows PowerShell)

Use `npm.cmd` in Windows PowerShell to avoid `.ps1` execution policy blocks:

```powershell
node --test
npm.cmd test
```

## License

MIT
