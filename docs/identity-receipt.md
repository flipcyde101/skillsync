# Identity receipt (Wave A6)

`skillsync verify-receipt --input FILE [--json]` evaluates one identity receipt.
It is read-only and evaluates only the supplied JSON. It does not query a live
host, does not read installed skill folders, does not recompute hashes and
installs nothing. Hashes in the receipt are claims that are checked for
consistency with each other, not re-derived. Existing `audit`, `diff` and `sync`
behavior, default roots and output are unchanged.

Exit code: `0` only when the result status is `verified-native`. Every other
status, including malformed input, exits `1`. Missing `--input` is a usage
error (exit `1`, message on stderr).

## Input limits

- One regular file (not a symlink or directory), UTF-8 without BOM, at most 65536 bytes.
- At most 8 `evidence` entries, 32 `files` entries per side, 8 `customization.files`.
- Unknown fields anywhere are rejected. At most 32 error reasons are reported.
- IDs are synthetic: `^[a-z0-9][a-z0-9._-]{0,63}$`. Hashes: 64 lowercase hex, algorithm `sha256` only.
- Paths are relative, `/`-separated, up to 4 segments, characters `A-Za-z0-9._-`, no `.` or `..` segments, at most 128 chars.

## Receipt: `skillsync.identity-receipt/1`

```json
{
  "schema": "skillsync.identity-receipt/1",
  "receiptId": "rcpt-0001",
  "skill": { "id": "skill-alpha", "entrypoint": "SKILL.md" },
  "host": { "id": "host-a" },
  "source": {
    "reviewRef": "review-0001",
    "algorithm": "sha256",
    "folderHash": "<64 hex>",
    "entrypointHash": "<64 hex>",
    "files": [{ "path": "SKILL.md", "hash": "<64 hex>" }]
  },
  "installed": {
    "hostId": "host-a",
    "resolvedPathId": "path-1",
    "algorithm": "sha256",
    "folderHash": "<64 hex>",
    "entrypointHash": "<64 hex>",
    "files": [{ "path": "SKILL.md", "hash": "<64 hex>" }],
    "customization": { "disposition": "preserved", "files": ["agents/routing.yaml"] }
  },
  "evidence": [
    {
      "kind": "native-discovery",
      "status": "observed",
      "hostId": "host-a",
      "skillId": "skill-alpha",
      "identifiesSkill": true,
      "resolvedPathId": "path-1",
      "algorithm": "sha256",
      "folderHash": "<64 hex>"
    },
    { "kind": "behavioral-observation", "status": "unavailable", "hostId": "host-a" }
  ]
}
```

Required: `schema`, `receiptId`, `skill`, `host`. Optional (absent or `null` means absent):
`source`, `installed`, `evidence` (default empty).

- `source`: the reviewed pinned source identity. `reviewRef` is a synthetic reference
  to the review receipt; this command trusts it only as a label. Required: `reviewRef`,
  `algorithm`, `folderHash`, `entrypointHash`. Optional `files`.
- `installed`: independently observed installed identity. Required: `hostId`,
  `resolvedPathId` (synthetic ID of the exact resolved installed path), `algorithm`,
  `folderHash`, `entrypointHash`. Optional `files` and `customization`
  (`disposition` must be `preserved`; optional `files` lists the customized paths).
- `evidence[].kind`: `metadata`, `explicit-file-read`, `native-discovery`,
  `behavioral-observation`.
- `evidence[].status`: `observed` or `unavailable`.
  - `unavailable` entries allow only `kind`, `status`, optional `hostId`.
  - `observed` entries require `hostId`, `skillId`, `identifiesSkill` (boolean, true only
    when the runtime result actually named the skill). For all kinds except
    `behavioral-observation` they also require `resolvedPathId`, `algorithm`, `folderHash`
    (behavioral may include them).

## Result: `skillsync.identity-result/1`

```json
{
  "schema": "skillsync.identity-result/1",
  "ok": true,
  "status": "verified-native",
  "hostNativeVerified": true,
  "receiptId": "rcpt-0001",
  "skillId": "skill-alpha",
  "hostId": "host-a",
  "strongestCountedEvidence": "native-discovery",
  "source": { "state": "reviewed-reference", "reviewRef": "...", "algorithm": "sha256", "folderHash": "...", "entrypointHash": "..." },
  "installed": { "state": "observed", "hostId": "...", "resolvedPathId": "...", "algorithm": "sha256", "folderHash": "...", "entrypointHash": "..." },
  "comparison": {
    "state": "equal",
    "folderHashEqual": true,
    "entrypointHashEqual": true,
    "changedFiles": null,
    "customizationDeclared": false
  },
  "channels": {
    "metadata": { "state": "not-supplied", "countsForHost": false },
    "explicitFileRead": { "state": "not-supplied", "countsForHost": false },
    "nativeDiscovery": { "state": "confirmed", "countsForHost": true },
    "behavioralObservation": { "state": "unavailable", "countsForHost": false }
  },
  "reasons": [{ "code": "...", "path": "receipt.evidence[0]" }],
  "note": "Evaluates the supplied receipt only. ..."
}
```

`source.state` is `reviewed-reference` or `absent`; `installed.state` is `observed` or
`absent` (absent sides carry `null` fields). `comparison.state` is `equal`,
`customized-preserved`, `diverged-undeclared` or `not-comparable`. `changedFiles` is a
sorted path list only when both sides supply `files`, else `null`.

`channels.*.state`: `confirmed`, `rejected`, `unavailable`, `not-supplied`.
`behavioralObservation` is `unavailable` unless the receipt itself carries an observed,
host-matching, skill-identifying entry; it is never inferred from other channels and
never counts as installed identity. `countsForHost` is true only for `nativeDiscovery`,
and only when the entry matches the intended `host.id`, the installed `resolvedPathId`,
algorithm and `folderHash`, `identifiesSkill` is true, the skill ID matches, and the
receipt has no other blocking reason. `explicitFileRead` and `metadata` are weaker and
never count for the host.

`strongestCountedEvidence`: `none` < `metadata` < `explicit-file-read` < `native-discovery`
(highest confirmed channel; `none` when the receipt is blocked).

### `status` (first match wins)

1. `unverified`: malformed receipt or unreadable input (reasons start `malformed-` or
   `input-`), installed host differs from `host.id`, any observed evidence that is
   host/path/skill/algorithm mismatched, stale hash or not identifying, conflicting
   evidence (same kind and path with different hashes, or observed plus unavailable for
   one kind), algorithm mismatch between source and installed, or internally inconsistent
   hashes (equal folder hash with different entrypoint or file hashes, or a `files`
   entrypoint entry differing from `entrypointHash`). Failure result has `channels`,
   `source`, `installed`, `comparison` all `null`.
2. `installed-unobserved`: no `installed` observation.
3. `source-unreviewed`: no `source` review.
4. `diverged-undeclared`: folder hashes differ with no `customization`, or changed files
   not covered by `customization.files`.
5. `customized-preserved`: folder hashes differ and customization is declared (and covers
   the changed files when both `files` lists exist). Reported, never altered, never verified.
6. `verified-native`: hashes equal and native discovery counts for the host.
7. `equal-unobserved`: hashes equal but no native discovery counts (for example explicit
   read only).

`hostNativeVerified` and `ok` are true only for `verified-native`.

Divergence is reported explicitly and never blocks: `diverged-undeclared` and
`customized-preserved` are both valid, non-verified outcomes. The command only
reports them. It never changes, restores or overwrites any installed file, so local
customization is preserved. When `customization.files` does not cover the changed
files, the status is `diverged-undeclared` (not `unverified`) and an informational
reason `customization-files-not-covering-changes` is listed. Reasons are either
blocking (they force `unverified`) or informational (status-describing:
`no-native-discovery-for-host`, `source-review-absent`, `installed-observation-absent`,
`installed-differs-from-reviewed-source`, `installed-customized-preserved`,
`customization-files-not-covering-changes`). Reasons are listed in evaluation order: installed host, hash consistency,
source/installed comparison, then evidence entries in array order, then the
status-describing reason last. Only a genuinely malformed or
unreadable input yields all-`null` sections; any other `unverified` result still carries
`source`, `installed`, `comparison` and `channels`.

## Host Readback consumption

Host Readback should emit receipts with synthetic IDs, one per skill and intended host,
set `identifiesSkill` only when the runtime result named the skill, and read `status`,
`hostNativeVerified` and `channels.nativeDiscovery.countsForHost` from the result.
A result of any status other than `verified-native` must be treated as unverified for the
host. Fixtures: `test/fixtures/identity/`.
