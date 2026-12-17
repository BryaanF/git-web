# Testing & Performance Standards

Verification guide, backend/frontend performance benchmarks, and production bundle budgets for **GitDock Web**.

---

## 1. Test Suite Inventory

| Test File | Coverage |
| :--- | :--- |
| [`tests/cache.test.ts`](../tests/cache.test.ts) | TTL expiry, LRU eviction, and repository-scoped cache invalidation |
| [`tests/branch-upstream.test.ts`](../tests/branch-upstream.test.ts) | Branch upstream management: set/unset upstream, create tracking branch, `main` vs `master` preference, and upstream ref validation |
| [`tests/commit-standard.test.ts`](../tests/commit-standard.test.ts) | Parser, formatter, 4-type commit validation, `--range` checks, and CLI validator |
| [`tests/diff-view.test.ts`](../tests/diff-view.test.ts) | Working-tree diff payloads, `@git-diff-view/file` patch headers, `ChangesTab` empty state, unified `Changes` merging (`buildUnifiedWorkingChanges`), collapsible `Changes` and `Stashed Changes` persistence, new-file (`untracked` → `Added`) badge presentation, `CodeTab` shell, `CodeExplorer` folder-tree, status-marker, and parent-folder summary behavior, plus `BranchSwitcher` local-branch rendering (current badge, remote filtering, closed-state) |
| [`tests/stash.test.ts`](../tests/stash.test.ts) | Stash ref validation, `-z` numstat/name-status parsing, stash create (`-u`/`--keep-index`), tracked/untracked/renamed stash diffs, apply/pop/conflict/drop lifecycle, selective commit (`{ paths }`) + unborn/renamed `HEAD` diffs, and `/api/repos/:id/stashes*` + `/commit` HTTP API integration |
| [`tests/terminal.test.ts`](../tests/terminal.test.ts) | Web Command Prompt: cwd lexical + realpath confinement (incl. `.git`, symlink/junction escape), builtin `cd` (stay-in-repo, errors keep cwd), stdout/stderr separation, exit codes, shell quoting/args passthrough, UTF-8, timeout, tree kill, repo-scoped kill isolation, abort, output cap + notice, per-repo concurrency cap, spawn failure, HTTP auth/CSRF + NDJSON shape + kill endpoint + incremental streaming |
| [`tests/fs-browse.test.ts`](../tests/fs-browse.test.ts) | Host folder browser, `.git` detection, auth `401`/`200`, CSRF/origin checks, DNS-rebinding guard, rate limit, and `--workspace-root` confinement |
| [`tests/git-engine.test.ts`](../tests/git-engine.test.ts) | Porcelain-v2 parser, file-level vs branch-only status scopes, code tree working/HEAD markers, source/index/HEAD file-content fallback, HEAD-based working diff (staged + unstaged), path traversal & branch-flag injection guards, discard (staged/unstaged/rename/untracked), uncommit safety + soft/mixed resets, and `git init --bare` + `push` integration |
| [`tests/network.test.ts`](../tests/network.test.ts) | Port spec parser, safe non-privileged port resolver, and LAN/Tailscale network discovery |
| [`tests/performance.test.ts`](../tests/performance.test.ts) | Parser, HTTP/Git E2E (including cached code tree/file reads), `DiffFile`/React SSR render SLAs, and Vite bundle budgets |
| [`tests/pm2-autostart.test.ts`](../tests/pm2-autostart.test.ts) | PM2 ecosystem preset, silent Windows Startup VBS generator, and Task Scheduler args |
| [`tests/remotes.test.ts`](../tests/remotes.test.ts) | Remote name/URL validation (injection guards), `git remote -v` parsing, add/update/remove remotes, and repo `hasRemote`/remote-name status |
| [`tests/runner.test.ts`](../tests/runner.test.ts) | CLI runner parsing, cross-service port de-confliction, and Vite proxy wiring |
| [`tests/source-line-marks.test.ts`](../tests/source-line-marks.test.ts) | Source-view line markers: added/modified classification, deletion anchors, no-newline handling, and overview-ruler segment merging |

### Running Checks
```bash
npm run typecheck
npm run build
npm test
npm run test:perf
npm run verify
```

---

## 2. Performance Budgets (SLAs in `tests/performance.test.ts`)

Performance tests run sequentially (`suite(..., { concurrency: 1 })` and `--test-concurrency=1` via `npm run test:perf` / `npm test`) with `>= 20` samples for percentile metrics so `p50` and `p95` stay free of worker contention:

- **Backend parsers**:
  - `parseStatusPorcelainV2Z` (500 entries): `p95 <= 20 ms`
  - `parseUnifiedPatch` (60 hunks): `p95 <= 20 ms`
- **Backend HTTP + Git endpoints** (80-file repo, 1,000-line modified file):
  - `GET /api/health`: `p95 <= 30 ms`
  - `GET /api/repos/:id/status`: `p50 <= 320 ms` / `p95 <= 450 ms`
  - `GET /api/repos/:id/tree` cold: `<= 1000 ms`; warm/cached: `p95 <= 200 ms`
  - `GET /api/repos/:id/file` (large source, cached): `p95 <= 120 ms`
  - `GET /api/repos/:id/diff` (unstaged/staged): `p50 <= 420 ms` / `p95 <= 1200 ms`
  - `GET /api/repos/:id/diff` (untracked `?hint=untracked`): `p95 <= 50 ms`
  - `GET /api/repos/:id/commits`: `p50 <= 450 ms` / `p95 <= 1200 ms`
  - 8-endpoint concurrent burst: total `<= 2000 ms`
- **Frontend diff & React SSR render**:
  - `DiffFile` unified parse + highlight: 400 lines `p95 <= 120 ms`, 2,500 lines `p95 <= 500 ms`
  - `MobileDiffViewer` (400 lines): `p50 <= 80 ms` / `p95 <= 320 ms`
  - `ChangesTab` (100 files): `p50 <= 160 ms` / `p95 <= 320 ms`
  - `HistoryTab` shell: `p95 <= 80 ms`
- **Frontend production bundle (`dist/client`)**:
  - Entry JS `<= 100 KB` raw (`<= 35 KB` gzip)
  - Max single JS chunk `<= 500 KB`
  - Total CSS `<= 120 KB`
  - HTML `<= 10 KB`
  - The Command Prompt (`TerminalTab`) is lazy-loaded so it adds no new budget: its separate chunk stays well under the single-chunk cap and the entry bundle is unchanged in size class.
- **Large-repository guardrails**:
  - Code-tab tree responses are cached for 2 seconds (10 repos) and file content for 30 seconds (100 entries, 256 KB max cached content; mtime/size validated).
  - The Code tab uses a lazily expanded folder tree, renders at most 400 children per folder, and caps search results at 300; this keeps DOM bounded even for 20k+ file repositories.

---

## 3. Environment Notes

- **`tests/git-engine.test.ts` inside restricted Windows sandboxes**: The Git integration subtest executes `git push -u origin main` against a local bare repository. Inside restricted Windows sandboxes, MSYS `sh.exe` bundled with Git for Windows can fail with `NtCreateDirectoryObject ... 0xC0000022`. Run `tests/git-engine.test.ts` in a standard local terminal whenever modifying `src/server/git/*`.
- **Safe runner smoke checks**: Use `--dry-run` to validate CLI parsing and live port resolution without binding ports, or run `scripts/dev.ts` on non-default test ports and stop it immediately after testing.
