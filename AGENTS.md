# AGENTS.md — GitDock Web Engineering & Agent Guide

> Concise repository map, invariants, and agent rules for **GitDock Web** (`gitdock-web`). Detailed operational guides live in [`docs/`](docs/):
> - [Commit Standard & GitHub Workflow](docs/commit-standard.md)
> - [Runner, Ports & Networking Guide](docs/runner-and-networking.md)
> - [Testing & Performance SLAs](docs/testing-and-performance.md)

---

## 1. Project Identity & Core Goals

**GitDock Web** is a mobile-first web companion for GitHub Desktop–style workflows: inspecting **unstaged**, **untracked**, **staged**, **stashed**, **conflicted**, and **verified pushed vs. unpushed** diffs over LAN or Tailscale without touching privileged web ports (`80` / `443`). Users can also **stash/apply/pop/drop** changes, **discard uncommitted changes** (per file, staged files, or the whole working tree with optional untracked cleanup), and **uncommit** local commits with a read-only preview before any history rewrite.

- **Zero-Build Native TypeScript Backend**: Node.js `>= 22.18` / `26.x` runs `.ts` directly (`node src/server/index.ts`, `node scripts/dev.ts`, `node --test`).
- **Single-Port Production & Coordinated Dev Runner**: Production (`npm start`) serves `/api/*` and `dist/client` from one unprivileged port (`7745` default). Dev (`npm run dev`) coordinates `--watch` backend and Vite HMR (`5173` default) with dynamic conflict-free port resolution.
- **Native Git CLI Engine**: Shells out via `execFile('git', ..., { shell: false })` with `-c core.quotepath=false` and bounded per-repo concurrency (`MAX_CONCURRENT_PER_REPO = 4`).
- **Mobile-First Diff UI**: React 19 + Tailwind CSS v4 + `@git-diff-view/react` defaulting to `Unified` + word-wrap on mobile (`Split` available on desktop). The sticky top app bar keeps a one-tap local branch switcher beside the repository switcher on every tab, on mobile and desktop.
- **Code Tab**: VS Code-style collapsible folder explorer with search and All/Modified/Added/Deleted filters (filter choice persists in `localStorage`). Modified/added/deleted working-tree files receive colored names + M/A/D marks and the footer reports files · modified · added · deleted; unchanged files stay default, and ancestor folders show a subtle dot/count summary in modified, added, deleted order instead of file-like badges (deleted-only folders tint rose with a deleted count, never a letter badge). Source preview marks added/modified lines and shows deleted lines inline with their previous code against HEAD, defaults to word-wrap, and adds a VS Code-style change overview ruler beside the scrollbar, plus working/last-commit diff views. Tree and file reads are cached server-side (bounded TTL) and client-side; folders/search results render in bounded chunks so large repos stay responsive.

---

## 2. Mandatory Agent & GitHub Commit Standard

Whenever asked to **commit** changes or prepare commits/PRs in this repository, **always** enforce the 4-type standard (full guide in [docs/commit-standard.md](docs/commit-standard.md)):

- **Format**: `<type>(<scope>): <summary>` or `<type>: <summary>`.
- **Summary & Description Rule**:
  - Header line (`summary`) must be a concise high-level outline capped at **`<= 50` characters** (`MAX_COMMIT_SUBJECT_LENGTH = 50`) so commit titles never truncate.
  - Always include a detailed commit **description (body)** separated by a blank line (`git commit -m "<summary>" -m "<detailed body>"`) explaining what changed and why.
- **Only 4 canonical `<type>` values are allowed**:
  - `bugfix` — bug fixes, error fixes, regressions (replaces `fix`/`hotfix`)
  - `features` — new user-facing features, APIs, CLI flags (replaces `feat`)
  - `chores` — config, deps, build, docs, CI, Git hooks, tests (replaces `chore`/`docs`/`ci`)
  - `improvement` — performance optimization, refactor, UX polish (replaces `perf`/`refactor`)
- **Required workflow when executing any commit request**:
  1. Inspect `git status` and diffs first; split unrelated types into logical commits unless asked to combine.
  2. Never use aliases like `feat:`, `fix:`, `chore:`, `refactor:` or bypass validation with `--no-verify`.
  3. Keep summary header `<= 50` chars and place full implementation details in the commit description body.
  4. Validate header if needed with `npm run check:commit -- --message "<header>"` (`scripts/validate-commit-msg.ts`).
  5. Automatic enforcement runs via `.githooks/commit-msg` (auto-installed on `npm install` via `prepare` / `npm run hooks:install`), GitDock Web's Commit Composer (`ChangesTab.tsx`), and GitHub Actions ([`.github/workflows/commit-standard.yml`](.github/workflows/commit-standard.yml)).

---

## 3. Core Commands

| Command | Purpose |
| :--- | :--- |
| `npm run dev` / `dev:pick` | Dev runner (backend watch + Vite HMR + auto proxy) / interactive port picker |
| `npm run start` / `start:ts` | Serve `/api/*` + `dist/client` (`start:ts` binds `0.0.0.0:8001` for direct same-LAN access + Tailscale Serve `:8443` → `127.0.0.1:8001`; pairing token still required; `--host 127.0.0.1` for loopback-only) |
| `npm run build` | `tsc --noEmit && vite build` into `dist/client` |
| `npm run typecheck` | Static TS verification across `src/`, `scripts/`, `tests/`, `vite.config.ts` |
| `npm test` / `npm run test:perf` | Native `node --test` suite / sequential SLA + bundle budget check |
| `npm run verify` | Full verification (`typecheck` + `build` + `test`) |
| `npm run check:commit` / `hooks:install` | Validate commit messages/ranges or configure local `core.hooksPath` -> `.githooks` |
| `npm run pm2:setup` / `pm2:remove` | Run unattended via global PM2 + install/remove Windows Startup auto-launch |

> See [docs/runner-and-networking.md](docs/runner-and-networking.md) for all CLI flags, port specs (`list`, `range`, `auto`, `off`), env variables, Tailscale setup, and PM2 unattended daemon management.

---

## 4. Repository Structure

```text
git-web/
├── AGENTS.md                         # Concise agent guide & critical invariants
├── CODE_OF_CONDUCT.md                # Contributor Covenant v2.1
├── CONTRIBUTING.md                   # Contributor setup, coding rules & PR workflow
├── LICENSE                           # MIT License
├── README.md                         # User quick start & overview
├── SECURITY.md                       # Threat model, built-in guardrails & vulnerability reporting
├── ecosystem.config.cjs              # PM2 daemon configuration (single fork, port 8001 preset)
├── docs/
│   ├── commit-standard.md            # Detailed 4-type commit guide & agent commit playbook
│   ├── runner-and-networking.md      # CLI flags, port specs, env vars, LAN/Tailscale setup
│   └── testing-and-performance.md    # Test inventory, Windows sandbox note, perf SLAs
├── .github/
│   ├── ISSUE_TEMPLATE/               # Bug report & feature request forms + security link
│   ├── PULL_REQUEST_TEMPLATE.md      # PR checklist referencing 4-type commit standard
│   └── workflows/commit-standard.yml # CI enforcement on push & PR + cross-platform verification
├── .githooks/
│   └── commit-msg                    # Local Git hook calling scripts/validate-commit-msg.ts
├── scripts/
│   ├── dev.ts                        # Flexible project runner + interactive wizard
│   ├── install-hooks.ts              # Configures repo-local `core.hooksPath` -> `.githooks`
│   ├── perf.ts                       # Sequential performance & bundle SLA runner
│   ├── pm2-autostart.ts              # Registers PM2 dump + silent Windows Startup launcher
│   ├── pm2-entry.mjs                 # ESM bridge launching `startServer()` cleanly under PM2
│   ├── runner-core.ts                # Pure CLI parsing & port plan resolution
│   └── validate-commit-msg.ts        # Commit header & `--range` validator CLI
├── src/
│   ├── shared/
│   │   ├── commit-standard.ts        # Pure 4-type commit parser, formatter & validator
│   │   └── types.ts                  # Shared client/server DTOs
│   ├── server/
│   │   ├── index.ts                  # Hono app factory (`createGitDockApp`) & CLI server
│   │   ├── auth.ts                   # Pairing token, loopback bypass, cookie/header auth
│   │   ├── terminal.ts               # Web Command Prompt: cwd confinement, builtin cd, run registry, shell exec + tree kill
│   │   ├── ports.ts                  # Port spec parser, TCP prober & safe port resolver
│   │   ├── interactive-ports.ts      # Buffered TTY/pipe interactive port wizard
│   │   ├── network.ts                # LAN IPv4 discovery, Tailscale detect, QR SVG
│   │   ├── fs/browse.ts              # Host directory browser & `.git` repo detector
│   │   ├── repos/store.ts            # RepoStore (`.gitweb-repos.json` + nearby discovery)
│   │   └── git/
│   │       ├── runner.ts             # Safe `git` `execFile`/`spawn`, per-repo queue (max 4)
│   │       ├── parsers.ts            # Porcelain v2 `-z`, unified patch, numstat parsers
│   │       ├── status.ts             # Single source of truth for `git status` scope/flags
│   │       ├── cache.ts              # Bounded TTL/LRU cache for tree & file reads
│   │       └── service.ts            # Status, tree/file cache, diffs, stage, discard, commit, uncommit, ls-remote
│   └── client/
│       ├── main.tsx / index.css / api.ts / App.tsx
│       └── components/
│           ├── ChangesTab.tsx        # Unified GitHub Desktop-style Changes + checkboxes, collapsible Changes/Stashed sections, discard, 4-type commit composer, diff host
│           ├── CodeTab.tsx           # VS Code-style explorer shell, source & diff preview
│           ├── CodeExplorer.tsx      # Collapsible folder tree, search results, M/A markers
│           ├── HistoryTab.tsx        # Commit history, commit-type badges, uncommit, `ls-remote` verify
│           ├── BranchesTab.tsx       # Local/remote branch management, upstream tracking set/unset, create tracked `main`, local remote-branch delete
│           ├── DeleteBranchDialog.tsx    # Confirmation modal for deleting a local branch (safe/force)
│           ├── DeleteRemoteBranchDialog.tsx # Confirmation modal for deleting a remote branch (`git push --delete`, no force)
│           ├── TerminalTab.tsx       # Lazy-loaded Command Prompt (CMD): NDJSON stream console, in-repo `cd`, history, Stop/Clear
│           ├── MobileDiffViewer.tsx  # `@git-diff-view/react` unified/split/raw viewer
│           ├── UncommitDialog.tsx    # Shared safe uncommit preview + confirmation modal
│           ├── FolderBrowser.tsx     # Interactive host folder & `.git` picker widget
│           ├── RepoModal.tsx         # Add/switch/remove repositories modal
│           ├── BranchSwitcher.tsx    # Global sticky-header modal to checkout a local branch
│           ├── ConnectModal.tsx      # QR pairing, LAN & Tailscale HTTPS modal
│           └── StatusBadge.tsx       # `FileStatusBadge`, `PushStateBadge`, `CommitTypeBadge`
└── tests/                            # Native `node --test` unit, HTTP, diff, and SLA suites
```

---

## 5. HTTP API Summary (`src/server/index.ts`)

- **Auth & System**: `GET /api/health`, `GET /api/auth/session`, `POST /api/auth/pair`, `GET /api/network`, `GET /api/fs/browse` (`?path=&nearest=1&hidden=1`)
- **Repositories**: `GET /api/repos`, `POST /api/repos`, `DELETE /api/repos/:id`
- **Working Tree, Stashes & Commits**: `GET /api/repos/:id/status`, `GET /api/repos/:id/tree` (flat file list + working/HEAD metadata; UI marks working M/A only), `GET /api/repos/:id/file` (`?path=`, cached source content with index/HEAD fallback), `GET /api/repos/:id/diff` (`?path=&section=&context=&hint=untracked&base=head|section&oldPath=`), `POST /api/repos/:id/stage|unstage|commit` (`commit` accepts optional `{ paths }` for selective auto-stage commits), `POST /api/repos/:id/discard` (`{ path }`, `{ paths: [] }`, or `{ includeUntracked: true }` for a whole-tree discard), `GET/POST /api/repos/:id/stashes`, `GET/DELETE /api/repos/:id/stashes/:ref`, `GET /api/repos/:id/stashes/:ref/diff`, `POST /api/repos/:id/stashes/:ref/apply` (`{ pop }`), `GET /api/repos/:id/commits`, `GET /api/repos/:id/commits/:sha`, `GET /api/repos/:id/commits/:sha/diff`, `GET /api/repos/:id/commits/:sha/uncommit-preview`, `POST /api/repos/:id/commits/:sha/uncommit` (`{ mode: 'soft' | 'mixed', confirmPushed }`)
- **Remote & Branches**: `GET /api/repos/:id/remote/verify`, `POST /api/repos/:id/remote/fetch|pull|push`, `GET/POST /api/repos/:id/remotes`, `PATCH/DELETE /api/repos/:id/remotes/:name` (list/add/update/remove upstream remote URL), `GET /api/repos/:id/branches`, `POST /api/repos/:id/branches/checkout`, `POST/DELETE /api/repos/:id/branches/upstream` (set/clear a local branch's remote-tracking upstream), `POST /api/repos/:id/branches/track` (create a tracking branch, e.g. local `main` from `origin/main`), `DELETE /api/repos/:id/branches` (`{ branch, force? }`; local `refs/heads/*` only, rejects current branch, safe `git branch -d`, `git branch -D` only with explicit `force: true`, 409 `code: 'BRANCH_NOT_MERGED'` / `'BRANCH_IS_CURRENT'` / `'BRANCH_IN_USE'`, 404 `'BRANCH_NOT_FOUND'`), `DELETE /api/repos/:id/branches/remote` (`{ branch }` existing remote-tracking shortName e.g. `origin/feature/x`; `git push --delete -- <remote> <branch>`, no `--force`, 200 `{ status, output }`, 400 `'REMOTE_BRANCH_INVALID'` — bad body/name/remote candidate, 404 `'REMOTE_BRANCH_NOT_FOUND'` — tracking ref or remote ref missing, 502 `'REMOTE_DELETE_FAILED'` — other push failure with redacted stderr), `GET /api/repos/:id/events` (SSE `connected` / `repo-changed` / `ping`)
- **Web Command Prompt**: `POST /api/repos/:id/terminal/exec` (`{ command, cwd? }` → NDJSON `application/x-ndjson` stream of `start` / `cwd` / `stdout` / `stderr` / `notice` / `error` / `exit` events; 4xx JSON validation errors happen before streaming), `POST /api/repos/:id/terminal/kill` (`{ runId }`, repo-scoped; 404 when no matching active run)

---

## 6. Critical Coding Conventions & Gotchas

- **TypeScript (`tsconfig.json`)**: `erasableSyntaxOnly: true` is strict — **never** use `enum`, `namespace`, or constructor parameter properties (`private foo`). Always include `.ts`/`.tsx` extensions in relative imports (`NodeNext`). Keep `src/shared/*` free of Node built-ins and DOM globals.
- **Security & Process Safety**: Always spawn binaries via `execFile`/`spawn` with `shell: false`. Pass every working-tree file path through `assertSafeRepoPath` (and `assertSafeWorktreeTarget` for disk reads/deletes), validate stash refs with `assertStashRef`, validate branch names before `checkoutBranch`, keep ports `< 1024` blocked unless `allowPrivileged` is set, enforce `Host` + CSRF origin/header checks and reverse-proxy spoofing guards in `src/server/auth.ts`, and honor optional `--workspace-root` confinement when configured.
- **Destructive Git Actions**: `discardChanges` never touches conflicted paths, restores tracked paths from HEAD, and only deletes untracked/new paths when explicitly targeted or opted into via `includeUntracked`. `uncommitCommit` refuses root, merge, detached-HEAD, and non-ancestor commits, and requires `confirmPushed: true` before rewriting local history for commits that exist on a remote-tracking ref — always keep the confirmation UI in front of these endpoints. `deleteBranch` deletes local `refs/heads/*` only (never the current branch, even with `force: true`), defaults to `git branch -d`, uses `git branch -D` only with explicit `force: true`, leaves `refs/remotes/*` untouched, and maps git's not-fully-merged refusal to 409 `BRANCH_NOT_MERGED` which drives the UI's `Force delete` warning — always keep the confirmation modal in front of it. `deleteRemoteBranch` requires an existing local remote-tracking `refs/remotes/*` shortName, resolves its remote by longest prefix from `git remote` and validates it with `assertSafeRemoteName` without falling back to a shorter remote, rejects `refs/...`/leading `-`/control chars/`HEAD`/`*/HEAD` and validates `check-ref-format refs/heads/<branch>` (never `--branch`), then runs only `git push --delete -- <remote> <branch>` (no `--force`, no `:branch` refspec, 40s timeout); it never deletes local branches, never edits upstream config, never touches other remotes, redacts `scheme://userinfo@` credentials and control chars from output/errors, and always requires the confirmation modal.
- **Architecture & Socket Gotchas**:
  - Do not call `.unref()` on probe sockets in `isPortAvailable` / `getEphemeralPort`.
  - Resolve Vite via `path.resolve(root, 'node_modules/vite/bin/vite.js')` + `process.execPath` (`shell: false`), not `import.meta.resolve('vite/bin/vite.js')`.
  - Preserve `serveHttpsPort8443Url` alongside `serveHttpsUrl` in `ServerNetworkInfo.tailscale`.
  - Read-only `git` commands pass `{ readOnly: true }` (`GIT_OPTIONAL_LOCKS=0`) so polling never triggers SSE refresh loops; `diff` blobs use `readGitBlobsBatch` (`cat-file --batch`) and `getRepoStatus` reads `.git/config` before falling back to `git remote`.
  - Read repository status through `readGitStatus()` in `src/server/git/status.ts`; the default `worktree` scope forces `--untracked-files=all` so Git lists every file inside a new directory instead of one `? folder/` row (which breaks per-file diffs/discards and diverges from GitHub Desktop). Use the `branch` scope for metadata-only reads (commit detail, remote verify) to skip untracked enumeration.
  - Keep Git's `untracked` status in the data model for diff/stage/discard decisions, but present new worktree files as `Added` in the badge (GitHub Desktop parity); the tooltip still explains that they are untracked until staged.
  - Code-tab reads use `getRepoTree` / `getRepoFileContent` and bounded `TtlCache` entries. Invalidate through `invalidateRepoCodeCache(repoPath)` after mutating Git operations, and from the SSE watcher for external edits; never cache repository content without a bounded TTL.
  - UI components reset `diffLoading` / `diffError` cleanly whenever `!selected` / `FlatFiles` empties, and client calls flow through `requestJson` in `src/client/api.ts` (which sends `X-GitDock-Request: 1` for anti-CSRF).
  - Persist the active workspace tab in `localStorage` (`gitdock_active_tab`) with validation against `TabKey`, and persist Changes section collapse states (`changes`, `stashed`) in `localStorage` (`gitdock_changes_collapsed_sections`).
  - **Web Command Prompt (`src/server/terminal.ts`)**: Line-based, non-interactive OS shell execution behind the existing `/api/*` auth + CSRF gate is intentional. Never use `shell: true`; run `cmd.exe` (`ComSpec`) via `spawn(comspec, [...], { shell: false, windowsVerbatimArguments: true, windowsHide: true })` with `/d /v:on /s /c` and pass the user command through an env var (`!GITDOCK_TERM_CMD!` delayed expansion) so quoting stays verbatim and cmd runs under UTF-8 (`chcp 65001>nul` + inner cmd — builtin `echo` otherwise emits OEM CP437 bytes). On POSIX use `/bin/sh -c` with `detached: true` (process group). cwd is validated lexically **and** via `fs.realpath` containment, rejects `.git`, requires a directory, and never leaves the repo root; builtin `cd` updates the repo-relative cwd (errors leave cwd unchanged, exit 1). Limits: 4096-char commands (no `\0\r\n`), 5-minute timeout, 1 MiB stdout+stderr cap (notice + keep draining), 2 concurrent runs per repo → `429 TERMINAL_BUSY`. Kill trees via `taskkill /pid <pid> /T /F` (win32) or `process.kill(-pid, 'SIGKILL')` (POSIX) with a fallback timer that destroys stdio; kills are repo-scoped (`killTerminalRun(repoId, runId)`), `killAllTerminalRuns()` runs on server shutdown, and client disconnect (`c.req.raw.signal` + `stream.onAbort`) aborts and kills the child. No PTY/stdin. Terminal history lives in `localStorage` (`gitdock_terminal_history:<repoId>`, max 50); the `terminal` tab key persists in `gitdock_active_tab`, and `TerminalTab` uses `key={status.repo.id}` so switching repos resets cwd/entries. Never render terminal output with `dangerouslySetInnerHTML` (strip ANSI/control chars, render as React text).

---

## 7. Pre-Handoff Verification

After any non-trivial change (full details & SLAs in [docs/testing-and-performance.md](docs/testing-and-performance.md)):
1. Run `npm run typecheck` (must exit 0).
2. Run `npm run build` if client files, `src/shared/*`, or `vite.config.ts` changed.
3. Run relevant `node --test` suites and `npm run test:perf` (must meet all latency & bundle budgets).
4. Update [AGENTS.md](AGENTS.md), [README.md](README.md), and relevant files in [`docs/`](docs/) whenever conventions, CLI flags, routes, or directory structure change.
