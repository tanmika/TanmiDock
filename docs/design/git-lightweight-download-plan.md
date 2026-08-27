# Git Lightweight Download Plan

## Goal

Reduce local storage usage when downloading large Git LFS binary libraries. The primary target is libraries such as libTSAI, where historical Git objects are not needed by tanmi-dock.

## Evidence

- Existing libTSAI local `.git` size was about 10G.
- A shallow clone with `--depth 1`, `--single-branch`, `--no-checkout`, and `GIT_LFS_SKIP_SMUDGE=1` keeps Git history limited to the target branch while avoiding the per-Blob remote requests caused by `blob:none`.
- The tested lightweight clone kept `.git` around 2.4M and `.git/lfs` at 0B before platform LFS pull.

## Design

`downloadToTemp` remains the single public entry point. It first attempts a Git lightweight download and falls back to the existing codepac download when Git cannot safely complete the request.

The caller still receives the same `DownloadResult` shape:

- `tempDir`
- `libDir`
- `allPlatformDirs`
- `platformDirs`
- `sharedFiles`
- `cleanedPlatforms`

## Git Flow

1. Create the same temporary directory used by the current codepac flow.
2. Clone with:
   - `--depth 1`
   - `--single-branch`
   - `--no-checkout`
   - `--branch <branch>`
   - `GIT_LFS_SKIP_SMUDGE=1`
3. Checkout the configured commit.
4. If checkout fails, fetch the commit with `--depth 1` and retry checkout.
5. Pull LFS files only for inferred include paths.
6. Reuse the existing platform scanning and cleanup logic.

## Include Rules

The LFS include list is generated from the existing platform and sparse helpers:

- Always include requested platform target directories.
- Include sparse `common` paths when sparse can be resolved.
- Include valid sparse entries for the requested platforms.
- When sparse cannot be resolved, skip Git lightweight download and use codepac.

## Risk Controls

- Git command failure falls back to codepac.
- Git LFS unavailability falls back to codepac.
- Git clone or sparse checkout failure falls back to codepac.
- Checkout failure retries a depth-1 fetch for the target commit before falling back.
- Git-created library directories are removed before codepac fallback.
- Existing `downloadToTemp` result behavior is preserved for upper layers.

## Verification

- Unit tests cover Git success, Git fallback, checkout retry, sparse include generation, unresolved sparse fallback, and platform cleanup.
- `npm run build` validates TypeScript.
- `npm test` validates the current test suite.
