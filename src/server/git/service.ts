import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BranchItem,
  ChangeSection,
  CommitDetail,
  CommitHistoryResponse,
  CommitPushState,
  CommitSummary,
  DiffPayload,
  DiscardResult,
  FileChangeStatus,
  RemoteInfo,
  RemoteVerifyResult,
  RepoEntry,
  RepoFileContent,
  RepoStatusSummary,
  RepoTreeFile,
  RepoTreeLastCommit,
  RepoTreeResponse,
  StashDetail,
  StashEntry,
  UncommitMode,
  UncommitPreview,
  UncommitResult,
} from '../../shared/types.ts';
import { TtlCache } from './cache.ts';
import {
  buildUntrackedUnifiedPatch,
  inferLanguageFromPath,
  mapXYCodeToStatus,
  parseDiffFilesOutputZ,
  parseUnifiedPatch,
  type ParsedGitStatus,
} from './parsers.ts';
import { GitCommandError, runGit, runGitBinaryWithInput } from './runner.ts';
import { readGitStatus } from './status.ts';

const MAX_READ_BYTES = 512 * 1024;
const MAX_CONTENT_BYTES = 180 * 1024;
const MAX_CACHED_FILE_BYTES = 256 * 1024;

/**
 * Commit SHAs are matched by prefix: 40 hex chars for SHA-1 repositories, 64 for
 * SHA-256 repositories (`git init --object-format=sha256`), and abbreviated forms down
 * to 4 chars. This is the single source of truth for Git-facing commit SHA checks.
 */
const COMMIT_SHA_PATTERN = /^[0-9a-fA-F]{4,64}$/;

function assertCommitSha(sha: string): string {
  const trimmed = sha.trim();
  if (!COMMIT_SHA_PATTERN.test(trimmed)) {
    throw new Error('Invalid commit SHA');
  }
  return trimmed;
}

interface CachedRepoFile {
  signature: string;
  value: RepoFileContent;
}

interface TreeStatusAccumulator {
  staged?: FileChangeStatus;
  unstaged?: FileChangeStatus;
  isUntracked?: boolean;
  conflicted?: boolean;
}

interface LastCommitChange {
  status: FileChangeStatus;
  oldPath?: string;
}

const repoTreeCache = new TtlCache<string, RepoTreeResponse>(10, 2000);
const repoFileCache = new TtlCache<string, CachedRepoFile>(100, 30_000);

/**
 * Drops cached code-tab artifacts for one repository. Mutations call this
 * directly, and the SSE watcher calls it for external editor changes.
 */
export function invalidateRepoCodeCache(repoPath: string): void {
  repoTreeCache.delete(repoPath);
  const prefix = `${repoPath}\0`;
  repoFileCache.deleteWhere((key) => key.startsWith(prefix));
}

export function assertSafeRepoPath(repoRoot: string, filePath: string): string {
  if (!filePath || /[\0\r\n]/.test(filePath)) {
    throw new Error(`Invalid repository file path: ${filePath}`);
  }
  const normalizedRoot = path.resolve(repoRoot);
  const resolvedTarget = path.resolve(normalizedRoot, filePath);
  const relative = path.relative(normalizedRoot, resolvedTarget);

  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes('.git')
  ) {
    throw new Error(`Invalid repository file path: ${filePath}`);
  }
  return resolvedTarget;
}

async function resolveRealpathOrParent(targetPath: string): Promise<string | null> {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      return await fs.realpath(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

async function assertSafeWorktreeTarget(repoRoot: string, filePath: string): Promise<string> {
  const resolvedTarget = assertSafeRepoPath(repoRoot, filePath);
  const [realRoot, realTargetOrAncestor] = await Promise.all([
    fs.realpath(path.resolve(repoRoot)).catch(() => path.resolve(repoRoot)),
    resolveRealpathOrParent(resolvedTarget),
  ]);
  if (realTargetOrAncestor) {
    const rel = path.relative(realRoot, realTargetOrAncestor);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Repository path resolves outside root: ${filePath}`);
    }
  }
  return resolvedTarget;
}

function toGitSlashPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function looksBinary(buffer: Buffer): boolean {
  const checkLength = Math.min(buffer.length, 8192);
  for (let i = 0; i < checkLength; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

async function readGitBlob(repoPath: string, spec: string): Promise<string | undefined> {
  try {
    const contentRes = await runGit(repoPath, ['cat-file', 'blob', spec], {
      allowNonZeroExit: true,
      readOnly: true,
      maxBuffer: MAX_CONTENT_BYTES + 16_384,
    });
    if (contentRes.exitCode !== 0) return undefined;
    if (Buffer.byteLength(contentRes.stdout, 'utf8') > MAX_CONTENT_BYTES) return undefined;
    if (contentRes.stdout.includes('\0')) return undefined;
    return contentRes.stdout;
  } catch {
    return undefined;
  }
}

async function readGitBlobsBatch(repoPath: string, specs: string[]): Promise<Array<string | undefined>> {
  if (specs.length === 0) return [];
  try {
    const out = await runGitBinaryWithInput(
      repoPath,
      ['cat-file', '--batch'],
      `${specs.join('\n')}\n`,
      {
        readOnly: true,
        maxOutputBytes: specs.length * MAX_CONTENT_BYTES + 65_536,
      },
    );

    const results: Array<string | undefined> = [];
    let offset = 0;

    for (let i = 0; i < specs.length; i += 1) {
      if (offset >= out.length) {
        results.push(undefined);
        continue;
      }
      const nlIdx = out.indexOf(0x0a, offset);
      if (nlIdx < 0) {
        results.push(undefined);
        break;
      }
      const header = out.subarray(offset, nlIdx).toString('utf8').replace(/\r$/, '');
      offset = nlIdx + 1;

      if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
        results.push(undefined);
        continue;
      }

      const match = header.match(/^[0-9a-f]{40,64}\s+(\S+)\s+(\d+)$/i);
      if (!match) {
        results.push(undefined);
        break;
      }

      const objType = match[1];
      const byteSize = Number.parseInt(match[2], 10);
      const endOffset = offset + byteSize;
      if (!Number.isFinite(byteSize) || endOffset > out.length) {
        results.push(undefined);
        break;
      }

      const slice = out.subarray(offset, endOffset);
      offset = endOffset + 1;

      if (objType !== 'blob' || byteSize > MAX_CONTENT_BYTES || looksBinary(slice)) {
        results.push(undefined);
      } else {
        results.push(slice.toString('utf8'));
      }
    }

    return results;
  } catch {
    return specs.map(() => undefined);
  }
}

async function readWorktreeText(repoPath: string, filePath: string): Promise<{ text?: string; isBinary: boolean; isTooLarge: boolean }> {
  const absPath = await assertSafeWorktreeTarget(repoPath, filePath);
  try {
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) {
      return { isBinary: false, isTooLarge: false };
    }
    if (stat.size > MAX_READ_BYTES) {
      return { isBinary: false, isTooLarge: true };
    }
    const buf = await fs.readFile(absPath);
    if (looksBinary(buf)) {
      return { isBinary: true, isTooLarge: false };
    }
    return { text: buf.toString('utf8'), isBinary: false, isTooLarge: false };
  } catch {
    return { isBinary: false, isTooLarge: false };
  }
}

export async function validateGitRepo(candidatePath: string): Promise<{ rootPath: string; name: string; remoteUrl?: string }> {
  const resolved = path.resolve(candidatePath);
  const topRes = await runGit(resolved, ['rev-parse', '--show-toplevel'], { readOnly: true });
  const rootPath = path.resolve(topRes.stdout.trim());
  const remoteRes = await runGit(rootPath, ['remote', 'get-url', 'origin'], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  return {
    rootPath,
    name: path.basename(rootPath) || rootPath,
    remoteUrl: remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : undefined,
  };
}

async function readLocalRemoteNamesFast(repoPath: string): Promise<string[] | null> {
  try {
    const config = await fs.readFile(path.join(repoPath, '.git', 'config'), 'utf8');
    // Fall back to `git remote` when conditional includes are present.
    if (/^\s*\[include(?:If)?\b/im.test(config)) {
      return null;
    }
    const remotes: string[] = [];
    for (const line of config.split(/\r?\n/)) {
      const match = line.match(/^\s*\[remote\s+"([^"]+)"\]\s*(?:[#;].*)?$/);
      if (match) {
        remotes.push(match[1]);
      }
    }
    return remotes;
  } catch {
    return null;
  }
}

interface WorkingTreeStat {
  additions?: number;
  deletions?: number;
  isBinary?: boolean;
}

const MAX_UNTRACKED_STAT_FILES = 200;

/**
 * Reads per-file tracked line stats with one read-only `git diff HEAD --numstat`
 * pass, falling back to `--cached` for unborn HEAD repositories. Runs
 * concurrently with `readGitStatus()` so `/status` does not pay for two git
 * reads sequentially. Failures simply return an empty map.
 */
async function readWorkingTreeDiffStats(repoPath: string): Promise<Map<string, WorkingTreeStat>> {
  const statsByPath = new Map<string, WorkingTreeStat>();

  try {
    const headRes = await runGit(repoPath, ['diff', 'HEAD', '--numstat', '-z', '-M'], {
      allowNonZeroExit: true,
      readOnly: true,
    });
    let numstat = headRes.exitCode === 0 ? headRes.stdout : null;
    if (numstat === null) {
      const cachedRes = await runGit(repoPath, ['diff', '--cached', '--numstat', '-z', '-M'], {
        allowNonZeroExit: true,
        readOnly: true,
      });
      numstat = cachedRes.exitCode === 0 ? cachedRes.stdout : '';
    }
    for (const file of parseDiffFilesOutputZ(numstat, '')) {
      statsByPath.set(file.path, {
        additions: file.additions,
        deletions: file.deletions,
        isBinary: file.isBinary,
      });
    }
  } catch {
    // Status must stay resilient when numstat computation fails.
  }
  return statsByPath;
}

/**
 * Attaches per-file working-tree line stats (`additions`/`deletions`) to the
 * parsed status entries, merging pre-fetched tracked diff stats with bounded
 * worktree reads for untracked files. Failures or oversized files simply leave
 * the optional stats unset.
 */
async function attachWorkingTreeStats(
  repoPath: string,
  parsed: ParsedGitStatus,
  statsByPath: Map<string, WorkingTreeStat>,
): Promise<void> {
  const untrackedPaths: string[] = [];
  const seenUntracked = new Set<string>();
  for (const file of parsed.unstaged) {
    if (!file.isUntracked || statsByPath.has(file.path) || seenUntracked.has(file.path)) continue;
    seenUntracked.add(file.path);
    untrackedPaths.push(file.path);
  }
  await Promise.all(
    untrackedPaths.slice(0, MAX_UNTRACKED_STAT_FILES).map(async (filePath) => {
      const read = await readWorktreeText(repoPath, filePath);
      if (read.isBinary) {
        statsByPath.set(filePath, { additions: 0, deletions: 0, isBinary: true });
      } else if (typeof read.text === 'string') {
        statsByPath.set(filePath, { additions: countTextLines(read.text), deletions: 0 });
      }
    }),
  );

  for (const list of [parsed.unstaged, parsed.staged]) {
    for (const file of list) {
      const stat = statsByPath.get(file.path);
      if (!stat) continue;
      if (stat.isBinary) file.isBinary = true;
      if (typeof stat.additions === 'number') file.additions = stat.additions;
      if (typeof stat.deletions === 'number') file.deletions = stat.deletions;
    }
  }
}

export async function getRepoStatus(repo: RepoEntry): Promise<RepoStatusSummary> {
  const [parsed, diffStats] = await Promise.all([
    readGitStatus(repo.path),
    readWorkingTreeDiffStats(repo.path),
  ]);
  await attachWorkingTreeStats(repo.path, parsed, diffStats);
  let hasRemote = Boolean(parsed.upstream);
  let remoteName = parsed.upstream ? parsed.upstream.split('/')[0] : null;

  if (!parsed.upstream) {
    let remotes = await readLocalRemoteNamesFast(repo.path);
    if (remotes === null) {
      const remotesRes = await runGit(repo.path, ['remote'], { readOnly: true });
      remotes = remotesRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
    hasRemote = remotes.length > 0;
    remoteName = remotes[0] ?? null;
  }

  return {
    repo,
    branch: parsed.branch,
    headSha: parsed.headSha,
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    isDetached: parsed.isDetached,
    hasRemote,
    remoteName,
    unstaged: parsed.unstaged,
    staged: parsed.staged,
    conflicted: parsed.conflicted,
    lastRefreshedAt: new Date().toISOString(),
  };
}

function countTextLines(text: string): number {
  if (!text) return 0;
  const normalized = text.replace(/\r\n/g, '\n');
  return (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n').length;
}

async function readLastCommitMeta(repoPath: string): Promise<RepoTreeLastCommit | null> {
  const res = await runGit(
    repoPath,
    ['log', '-1', '--format=%H%x1f%s%x1f%aI', 'HEAD'],
    { allowNonZeroExit: true, readOnly: true },
  );
  if (res.exitCode !== 0 || !res.stdout.trim()) return null;

  const parts = res.stdout.trim().split('\x1f');
  const sha = parts[0]?.trim();
  if (!sha) return null;
  const authoredAt = parts.length > 2 ? parts[parts.length - 1] : '';
  const subject = parts.length > 2 ? parts.slice(1, -1).join('\x1f') : (parts[1] ?? '');
  return {
    sha,
    shortSha: sha.slice(0, 7),
    subject,
    authoredAt,
  };
}

async function readLastCommitChanges(repoPath: string): Promise<Map<string, LastCommitChange>> {
  const changes = new Map<string, LastCommitChange>();
  const res = await runGit(
    repoPath,
    ['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', '--root', 'HEAD'],
    { allowNonZeroExit: true, readOnly: true },
  );
  if (res.exitCode !== 0) return changes;

  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const code = parts[0]?.[0] ?? 'M';
    if ((code === 'R' || code === 'C') && parts.length >= 3) {
      changes.set(parts[2], { status: mapXYCodeToStatus(code), oldPath: parts[1] });
    } else if (parts.length >= 2) {
      changes.set(parts[1], { status: mapXYCodeToStatus(code) });
    }
  }
  return changes;
}

function resolveTreeFileState(info: TreeStatusAccumulator | undefined): {
  status: RepoTreeFile['status'];
  section?: ChangeSection;
  stagedStatus?: FileChangeStatus;
  unstagedStatus?: FileChangeStatus;
  isUntracked?: boolean;
} {
  if (!info) return { status: 'unchanged' };

  const stagedStatus = info.staged;
  const unstagedStatus = info.unstaged;
  const isUntracked = Boolean(info.isUntracked);

  if (info.conflicted) {
    return {
      status: 'conflicted',
      section: 'conflicted',
      stagedStatus,
      unstagedStatus,
      isUntracked,
    };
  }

  let status: RepoTreeFile['status'] = 'unchanged';
  if (isUntracked) {
    status = 'untracked';
  } else if (stagedStatus === 'added' || stagedStatus === 'copied') {
    status = stagedStatus;
  } else if (unstagedStatus) {
    status = unstagedStatus;
  } else if (stagedStatus) {
    status = stagedStatus;
  }

  let section: ChangeSection | undefined;
  if (isUntracked || unstagedStatus) {
    section = 'unstaged';
  } else if (stagedStatus) {
    section = 'staged';
  }

  return { status, section, stagedStatus, unstagedStatus, isUntracked };
}

/**
 * Flat, file-level repository tree used by the Code tab. It combines indexed
 * files, untracked files, working-tree statuses, and the files changed by HEAD
 * so the UI can mark unchanged/modified/new/last-commit rows in one pass.
 */
export async function getRepoTree(repo: RepoEntry): Promise<RepoTreeResponse> {
  const cached = repoTreeCache.get(repo.path);
  if (cached) return cached;

  const [parsed, filesRes, lastCommit, lastCommitChanges] = await Promise.all([
    readGitStatus(repo.path),
    runGit(repo.path, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      readOnly: true,
    }),
    readLastCommitMeta(repo.path),
    readLastCommitChanges(repo.path),
  ]);

  const statusByPath = new Map<string, TreeStatusAccumulator>();
  const statusEntry = (filePath: string): TreeStatusAccumulator => {
    let info = statusByPath.get(filePath);
    if (!info) {
      info = {};
      statusByPath.set(filePath, info);
    }
    return info;
  };

  for (const file of parsed.staged) {
    statusEntry(file.path).staged = file.status;
  }
  for (const file of parsed.unstaged) {
    const info = statusEntry(file.path);
    info.unstaged = file.status;
    info.isUntracked = Boolean(file.isUntracked);
  }
  for (const file of parsed.conflicted) {
    statusEntry(file.path).conflicted = true;
  }

  const pathSet = new Set(filesRes.stdout.split('\0').filter(Boolean));
  for (const filePath of statusByPath.keys()) {
    pathSet.add(filePath);
  }

  const files: RepoTreeFile[] = [...pathSet]
    .sort((a, b) => a.localeCompare(b))
    .map((filePath) => {
      const state = resolveTreeFileState(statusByPath.get(filePath));
      const last = lastCommitChanges.get(filePath);
      return {
        path: filePath,
        ...state,
        ...(last
          ? { lastCommitStatus: last.status, lastCommitOldPath: last.oldPath }
          : {}),
      };
    });

  const response: RepoTreeResponse = {
    repoId: repo.id,
    branch: parsed.branch,
    headSha: parsed.headSha,
    upstream: parsed.upstream,
    lastCommit,
    files,
    generatedAt: new Date().toISOString(),
  };
  repoTreeCache.set(repo.path, response);
  return response;
}

/**
 * Reads one file for the Code tab. Content is cached against the file's
 * mtime/size, with index/HEAD fallback for deleted files.
 */
export async function getRepoFileContent(
  repoPath: string,
  filePath: string,
): Promise<RepoFileContent> {
  assertSafeRepoPath(repoPath, filePath);
  const gitPath = toGitSlashPath(filePath);
  const lang = inferLanguageFromPath(gitPath);
  const cacheKey = `${repoPath}\0${gitPath}`;

  const absPath = await assertSafeWorktreeTarget(repoPath, gitPath);
  let stat: Stats | null = null;
  try {
    stat = await fs.stat(absPath);
  } catch {
    stat = null;
  }

  const signature = stat?.isFile()
    ? `${stat.mtimeMs}:${stat.size}`
    : stat?.isDirectory()
      ? 'directory'
      : 'missing';

  const cached = repoFileCache.get(cacheKey);
  if (cached && cached.signature === signature) {
    return cached.value;
  }

  let result: RepoFileContent;

  if (stat?.isFile()) {
    if (stat.size > MAX_READ_BYTES) {
      result = {
        path: gitPath,
        lang,
        isBinary: false,
        isTooLarge: true,
        lineCount: 0,
        byteSize: stat.size,
        source: 'worktree',
        note: 'File exceeds the 512 KB code preview limit.',
      };
    } else {
      const buffer = await fs.readFile(absPath);
      if (looksBinary(buffer)) {
        result = {
          path: gitPath,
          lang,
          isBinary: true,
          isTooLarge: false,
          lineCount: 0,
          byteSize: buffer.length,
          source: 'worktree',
          note: 'Binary file preview unavailable.',
        };
      } else {
        const content = buffer.toString('utf8');
        result = {
          path: gitPath,
          content,
          lang,
          isBinary: false,
          isTooLarge: false,
          lineCount: countTextLines(content),
          byteSize: buffer.length,
          source: 'worktree',
        };
      }
    }
  } else {
    const [indexBlob, headBlob] = await readGitBlobsBatch(repoPath, [
      `:${gitPath}`,
      `HEAD:${gitPath}`,
    ]);
    const content = indexBlob ?? headBlob;
    if (content !== undefined) {
      const source: RepoFileContent['source'] = indexBlob !== undefined ? 'index' : 'head';
      result = {
        path: gitPath,
        content,
        lang,
        isBinary: false,
        isTooLarge: false,
        lineCount: countTextLines(content),
        byteSize: Buffer.byteLength(content, 'utf8'),
        source,
        note:
          source === 'index'
            ? 'File is not in the working tree; showing indexed content.'
            : 'File is not in the working tree or index; showing HEAD content.',
      };
    } else {
      result = {
        path: gitPath,
        lang,
        isBinary: false,
        isTooLarge: false,
        lineCount: 0,
        byteSize: 0,
        source: 'missing',
        note: 'File is not available in the working tree, index, or HEAD.',
      };
    }
  }

  if (
    result.source === 'missing' ||
    result.isTooLarge ||
    result.byteSize <= MAX_CACHED_FILE_BYTES
  ) {
    repoFileCache.set(
      cacheKey,
      { signature, value: result },
      result.source === 'missing' ? 1500 : 30_000,
    );
  }
  return result;
}

function buildUntrackedDiffPayload(
  gitPath: string,
  lang: string,
  disk: { text?: string; isBinary: boolean; isTooLarge: boolean },
): DiffPayload {
  if (disk.isTooLarge) {
    return {
      path: gitPath,
      patch: '',
      hunks: [],
      lang,
      isBinary: false,
      isTooLarge: true,
      lineCount: 0,
      additions: 0,
      deletions: 0,
      status: 'untracked',
      note: 'Untracked file exceeds 512 KB preview limit.',
    };
  }
  if (disk.isBinary) {
    return {
      path: gitPath,
      patch: '',
      hunks: [],
      lang,
      isBinary: true,
      isTooLarge: false,
      lineCount: 0,
      additions: 0,
      deletions: 0,
      status: 'untracked',
      note: 'Binary untracked file.',
    };
  }
  const text = disk.text ?? '';
  const patch = buildUntrackedUnifiedPatch(gitPath, text);
  const parsed = parseUnifiedPatch(patch);
  return {
    path: gitPath,
    patch,
    hunks: parsed.hunks,
    oldContent: '',
    newContent: text.length <= MAX_CONTENT_BYTES ? text : undefined,
    lang,
    isBinary: false,
    isTooLarge: false,
    lineCount: parsed.lineCount,
    additions: parsed.additions,
    deletions: 0,
    status: 'untracked',
  };
}

function selectSingleFilePatch(rawPatch: string, targetPath: string): string {
  const normalized = rawPatch.replace(/\r\n/g, '\n');
  const sections = normalized.split(/(?=^diff --git )/m).filter(Boolean);
  if (sections.length <= 1) return rawPatch;

  return (
    sections.find((section) => section.includes(`\n+++ b/${targetPath}\n`)) ??
    sections.find((section) => section.includes(`\nrename to ${targetPath}\n`)) ??
    sections.find((section) => section.includes(` b/${targetPath}\n`)) ??
    sections[0]
  );
}

function inferPatchFileStatus(
  patch: string,
  fallback: FileChangeStatus = 'modified',
): FileChangeStatus {
  if (patch.includes('\ndeleted file mode ')) return 'deleted';
  if (patch.includes('\nnew file mode ')) return 'added';
  if (patch.includes('\nrename from ')) return 'renamed';
  return fallback;
}

export async function getWorkingFileDiff(
  repoPath: string,
  filePath: string,
  section: 'unstaged' | 'staged' | 'conflicted',
  contextLines = 3,
  hintStatus?: 'untracked',
  base: 'section' | 'head' = 'section',
  oldPath?: string,
): Promise<DiffPayload> {
  assertSafeRepoPath(repoPath, filePath);
  const gitPath = toGitSlashPath(filePath);
  let gitOldPath: string | undefined;
  if (oldPath) {
    assertSafeRepoPath(repoPath, oldPath);
    gitOldPath = toGitSlashPath(oldPath);
  }
  const lang = inferLanguageFromPath(gitPath);
  const ctx = Math.max(0, Math.min(contextLines, 50));

  if (base === 'head') {
    if (hintStatus === 'untracked') {
      const disk = await readWorktreeText(repoPath, gitPath);
      return buildUntrackedDiffPayload(gitPath, lang, disk);
    }

    const diffPaths = gitOldPath && gitOldPath !== gitPath ? [gitPath, gitOldPath] : [gitPath];
    const [diffRes, headBlob, disk] = await Promise.all([
      runGit(
        repoPath,
        ['diff', 'HEAD', '--no-color', '-M', `--unified=${ctx}`, '--', ...diffPaths],
        { allowNonZeroExit: true, readOnly: true },
      ),
      readGitBlob(repoPath, `HEAD:${gitOldPath ?? gitPath}`),
      readWorktreeText(repoPath, gitPath),
    ]);

    if (diffRes.exitCode !== 0) {
      // Unborn repository (no HEAD commit yet): show worktree/staged file as added.
      const headExists = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], {
        allowNonZeroExit: true,
        readOnly: true,
      });
      if (headExists.exitCode !== 0) {
        if (disk.text !== undefined || disk.isBinary || disk.isTooLarge) {
          const payload = buildUntrackedDiffPayload(gitPath, lang, disk);
          return { ...payload, status: 'added' };
        }
        const indexBlob = await readGitBlob(repoPath, `:${gitPath}`);
        if (indexBlob !== undefined) {
          const payload = buildUntrackedDiffPayload(gitPath, lang, {
            text: indexBlob,
            isBinary: false,
            isTooLarge: false,
          });
          return { ...payload, status: 'added' };
        }
      } else {
        throw new GitCommandError(diffRes.stderr.trim() || 'Failed to read diff against HEAD', {
          code: diffRes.exitCode,
          stderr: diffRes.stderr,
          stdout: diffRes.stdout,
          args: ['diff', 'HEAD', '--', ...diffPaths],
        });
      }
    }

    if (!diffRes.stdout.trim() && headBlob === undefined) {
      const untrackedCheck = await runGit(
        repoPath,
        ['ls-files', '--others', '--exclude-standard', '--', gitPath],
        { readOnly: true },
      );
      if (untrackedCheck.stdout.trim().length > 0) {
        return buildUntrackedDiffPayload(gitPath, lang, disk);
      }
    }

    const patchText = selectSingleFilePatch(diffRes.stdout, gitPath);
    const parsed = parseUnifiedPatch(patchText);
    const status = inferPatchFileStatus(patchText);

    let resolvedOldBlob = headBlob;
    let resolvedOldPath = status === 'added' || status === 'deleted' ? undefined : gitOldPath;
    if (status === 'renamed') {
      const renameMatch = /^rename from (.+)$/m.exec(patchText);
      const detectedOldPath = renameMatch?.[1]?.trim();
      if (detectedOldPath) {
        resolvedOldPath = resolvedOldPath ?? detectedOldPath;
        if (resolvedOldBlob === undefined) {
          resolvedOldBlob = await readGitBlob(repoPath, `HEAD:${detectedOldPath}`);
        }
      }
    }

    const oldContent =
      parsed.isBinary ? undefined : status === 'added' ? '' : resolvedOldBlob;
    const newContent =
      !parsed.isBinary &&
      status !== 'deleted' &&
      !disk.isBinary &&
      !disk.isTooLarge &&
      (disk.text?.length ?? 0) <= MAX_CONTENT_BYTES
        ? disk.text
        : status === 'deleted' && !parsed.isBinary
          ? ''
          : undefined;

    return {
      path: gitPath,
      ...(resolvedOldPath ? { oldPath: resolvedOldPath } : {}),
      patch: patchText,
      hunks: parsed.hunks,
      oldContent,
      newContent,
      lang,
      isBinary: parsed.isBinary,
      isTooLarge: parsed.lineCount > 4500,
      lineCount: parsed.lineCount,
      additions: parsed.additions,
      deletions: parsed.deletions,
      status,
    };
  }

  if (section === 'staged') {
    const [diffRes, blobs] = await Promise.all([
      runGit(
        repoPath,
        ['diff', '--staged', '--no-color', '-M', `--unified=${ctx}`, '--', gitPath],
        { readOnly: true },
      ),
      readGitBlobsBatch(repoPath, [`HEAD:${gitPath}`, `:${gitPath}`]),
    ]);
    const [oldContent, newContent] = blobs;
    const parsed = parseUnifiedPatch(diffRes.stdout);

    let status: FileChangeStatus = 'modified';
    if (diffRes.stdout.includes('\nnew file mode ')) status = 'added';
    else if (diffRes.stdout.includes('\ndeleted file mode ')) status = 'deleted';
    else if (diffRes.stdout.includes('\nrename from ')) status = 'renamed';

    return {
      path: gitPath,
      patch: diffRes.stdout,
      hunks: parsed.hunks,
      oldContent: parsed.isBinary ? undefined : oldContent,
      newContent: parsed.isBinary ? undefined : newContent,
      lang,
      isBinary: parsed.isBinary,
      isTooLarge: parsed.lineCount > 4500,
      lineCount: parsed.lineCount,
      additions: parsed.additions,
      deletions: parsed.deletions,
      status,
    };
  }

  if (section === 'unstaged' && hintStatus === 'untracked') {
    const disk = await readWorktreeText(repoPath, gitPath);
    return buildUntrackedDiffPayload(gitPath, lang, disk);
  }

  const [diffRes, indexBlob, disk] = await Promise.all([
    runGit(
      repoPath,
      ['diff', '--no-color', '-M', `--unified=${ctx}`, '--', gitPath],
      { readOnly: true },
    ),
    readGitBlob(repoPath, `:${gitPath}`),
    readWorktreeText(repoPath, gitPath),
  ]);

  if (!diffRes.stdout.trim() && indexBlob === undefined) {
    const untrackedCheck = await runGit(
      repoPath,
      ['ls-files', '--others', '--exclude-standard', '--', gitPath],
      { readOnly: true },
    );
    if (untrackedCheck.stdout.trim().length > 0) {
      return buildUntrackedDiffPayload(gitPath, lang, disk);
    }
  }

  const parsed = parseUnifiedPatch(diffRes.stdout);
  const oldContent = !parsed.isBinary ? indexBlob : undefined;
  const newContent =
    !parsed.isBinary &&
    !disk.isBinary &&
    !disk.isTooLarge &&
    (disk.text?.length ?? 0) <= MAX_CONTENT_BYTES
      ? disk.text
      : undefined;

  let status: FileChangeStatus = section === 'conflicted' ? 'conflicted' : 'modified';
  if (diffRes.stdout.includes('\ndeleted file mode ')) status = 'deleted';
  else if (diffRes.stdout.includes('\nnew file mode ')) status = 'added';

  return {
    path: gitPath,
    patch: diffRes.stdout,
    hunks: parsed.hunks,
    oldContent,
    newContent,
    lang,
    isBinary: parsed.isBinary,
    isTooLarge: parsed.lineCount > 4500,
    lineCount: parsed.lineCount,
    additions: parsed.additions,
    deletions: parsed.deletions,
    status,
  };
}

const COMMIT_FIELD_SEP = '\x1f';
const COMMIT_RECORD_SEP = '\x1e';

function formatRelativeIso(isoDate: string): string {
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return isoDate;
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return `${diffMonth}mo ago`;
  return `${Math.floor(diffMonth / 12)}y ago`;
}

function parseLogRecords(
  raw: string,
  pushClassifier: (sha: string) => { pushState: CommitPushState; pushedToRefs: string[] },
): CommitSummary[] {
  const commits: CommitSummary[] = [];
  const records = raw.split(COMMIT_RECORD_SEP);

  for (const rec of records) {
    const trimmed = rec.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(COMMIT_FIELD_SEP);
    if (fields.length < 7) continue;

    const [sha, authorName, authorEmail, authoredAt, parentsRaw, refsRaw, subject, ...bodyParts] = fields;
    const cleanSha = sha.trim();
    const { pushState, pushedToRefs } = pushClassifier(cleanSha);

    commits.push({
      sha: cleanSha,
      shortSha: cleanSha.slice(0, 7),
      authorName: authorName.trim(),
      authorEmail: authorEmail.trim(),
      authoredAt: authoredAt.trim(),
      relativeDate: formatRelativeIso(authoredAt.trim()),
      parents: parentsRaw.trim() ? parentsRaw.trim().split(' ') : [],
      refs: refsRaw
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean),
      subject: subject ?? '',
      body: bodyParts.join(COMMIT_FIELD_SEP).trim(),
      pushState,
      pushedToRefs,
    });
  }

  return commits;
}

export async function getCommitHistory(
  repoPath: string,
  limit = 40,
  offset = 0,
): Promise<CommitHistoryResponse> {
  const prettyFormat = `%H${COMMIT_FIELD_SEP}%an${COMMIT_FIELD_SEP}%ae${COMMIT_FIELD_SEP}%aI${COMMIT_FIELD_SEP}%P${COMMIT_FIELD_SEP}%D${COMMIT_FIELD_SEP}%s${COMMIT_FIELD_SEP}%b${COMMIT_RECORD_SEP}`;
  const fetchLimit = limit + 1;

  const [refsRes, logRes] = await Promise.all([
    runGit(
      repoPath,
      [
        'for-each-ref',
        '--format=%(HEAD)%09%(refname)%09%(refname:short)%09%(objectname)%09%(upstream:short)%09%(upstream:track,nobracket)',
        'refs/heads',
        'refs/remotes',
      ],
      { allowNonZeroExit: true, readOnly: true },
    ),
    runGit(
      repoPath,
      ['log', 'HEAD', `--max-count=${fetchLimit}`, `--skip=${offset}`, `--format=${prettyFormat}`],
      { allowNonZeroExit: true, readOnly: true },
    ),
  ]);

  let branch = 'HEAD';
  let headSha: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const allRemoteRefs: string[] = [];

  for (const rawLine of refsRes.stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const [headMark = '', fullRef = '', shortName = '', objSha = '', upstreamShort = '', trackText = ''] =
      rawLine.split('\t');

    if (fullRef.startsWith('refs/remotes/')) {
      if (shortName && fullRef && !fullRef.endsWith('/HEAD')) {
        allRemoteRefs.push(shortName);
      }
      continue;
    }

    if (headMark.trim() === '*' && fullRef.startsWith('refs/heads/')) {
      branch = shortName || branch;
      headSha = objSha || null;
      upstream = upstreamShort || null;
      const aheadMatch = trackText.match(/ahead\s+(\d+)/i);
      const behindMatch = trackText.match(/behind\s+(\d+)/i);
      ahead = aheadMatch ? Number.parseInt(aheadMatch[1], 10) : 0;
      behind = behindMatch ? Number.parseInt(behindMatch[1], 10) : 0;
    }
  }

  // Fallback for detached HEAD or unborn repo where no refs/heads/* matches *(HEAD)
  if (!headSha && logRes.exitCode === 0 && logRes.stdout.trim()) {
    const parsedStatus = await readGitStatus(repoPath, 'branch');
    branch = parsedStatus.branch;
    headSha = parsedStatus.headSha;
    upstream = parsedStatus.upstream;
    ahead = parsedStatus.ahead;
    behind = parsedStatus.behind;
  } else if (!headSha) {
    // Unborn repo (no commits yet): extract symbolic branch name quickly if available
    try {
      const headFile = await fs.readFile(path.join(repoPath, '.git', 'HEAD'), 'utf8');
      const refMatch = headFile.trim().match(/^ref:\s*refs\/heads\/(.+)$/);
      if (refMatch) branch = refMatch[1];
    } catch {
      // Keep default 'HEAD'
    }
  }

  // Empty unborn repo guard
  if (!headSha || logRes.exitCode !== 0) {
    return {
      commits: [],
      branch,
      upstream,
      ahead: 0,
      behind: 0,
      hasMore: false,
    };
  }

  const unpushedSet = new Set<string>();
  const remoteOnlySet = new Set<string>();
  let markAllUnpushed = false;

  if (upstream) {
    const [aheadRes, behindRes] = await Promise.all([
      ahead > 0
        ? runGit(repoPath, ['rev-list', `${upstream}..HEAD`], {
            allowNonZeroExit: true,
            readOnly: true,
          })
        : Promise.resolve(null),
      behind > 0
        ? runGit(repoPath, ['rev-list', `HEAD..${upstream}`], {
            allowNonZeroExit: true,
            readOnly: true,
          })
        : Promise.resolve(null),
    ]);

    if (aheadRes && aheadRes.exitCode === 0) {
      for (const sha of aheadRes.stdout.split(/\r?\n/)) {
        if (sha.trim()) unpushedSet.add(sha.trim());
      }
    }
    if (behindRes && behindRes.exitCode === 0) {
      for (const sha of behindRes.stdout.split(/\r?\n/)) {
        if (sha.trim()) remoteOnlySet.add(sha.trim());
      }
    }
  } else if (allRemoteRefs.length === 0) {
    // No remote tracking refs exist locally, so every commit in HEAD is unpushed
    markAllUnpushed = true;
  } else {
    // No upstream tracking branch set on current branch:
    // Commits not reachable from ANY remote ref are unpushed!
    const localOnlyRes = await runGit(repoPath, ['rev-list', 'HEAD', '--not', '--remotes'], {
      allowNonZeroExit: true,
      readOnly: true,
    });
    if (localOnlyRes.exitCode === 0) {
      for (const sha of localOnlyRes.stdout.split(/\r?\n/)) {
        if (sha.trim()) unpushedSet.add(sha.trim());
      }
    }
  }

  const headCommits = parseLogRecords(logRes.stdout, (sha) => {
    const isUnpushed = markAllUnpushed || unpushedSet.has(sha);
    return {
      pushState: isUnpushed ? 'unpushed' : 'pushed',
      pushedToRefs: isUnpushed
        ? []
        : upstream
          ? [upstream]
          : allRemoteRefs.slice(0, 2),
    };
  });

  const hasMore = headCommits.length > limit;
  const slicedHeadCommits = hasMore ? headCommits.slice(0, limit) : headCommits;

  // On page 0, if remote has incoming commits not yet pulled, prepend them clearly!
  let remoteOnlyCommits: CommitSummary[] = [];
  if (offset === 0 && upstream && remoteOnlySet.size > 0) {
    const incomingRes = await runGit(
      repoPath,
      ['log', `HEAD..${upstream}`, '--max-count=20', `--format=${prettyFormat}`],
      { readOnly: true },
    );
    remoteOnlyCommits = parseLogRecords(incomingRes.stdout, () => ({
      pushState: 'remote_only',
      pushedToRefs: upstream ? [upstream] : [],
    }));
  }

  return {
    commits: [...remoteOnlyCommits, ...slicedHeadCommits],
    branch,
    upstream,
    ahead,
    behind,
    hasMore,
  };
}

export async function getCommitDetail(repoPath: string, sha: string): Promise<CommitDetail> {
  const requestedSha = assertCommitSha(sha);

  const prettyFormat = `%H${COMMIT_FIELD_SEP}%an${COMMIT_FIELD_SEP}%ae${COMMIT_FIELD_SEP}%aI${COMMIT_FIELD_SEP}%P${COMMIT_FIELD_SEP}%D${COMMIT_FIELD_SEP}%s${COMMIT_FIELD_SEP}%b${COMMIT_RECORD_SEP}`;

  const [metaRes, numstatRes, nameStatusRes, status, remoteContainsRes] = await Promise.all([
    runGit(repoPath, ['show', '--no-patch', `--format=${prettyFormat}`, requestedSha]),
    runGit(repoPath, ['diff-tree', '--no-commit-id', '--numstat', '-r', '-M', '--root', '-z', requestedSha]),
    runGit(repoPath, ['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', '--root', '-z', requestedSha]),
    readGitStatus(repoPath, 'branch'),
    runGit(repoPath, ['branch', '-r', '--contains', requestedSha], { allowNonZeroExit: true, readOnly: true }),
  ]);

  const remoteRefsContaining = remoteContainsRes.exitCode === 0
    ? remoteContainsRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.includes(' -> '))
    : [];

  let isRemoteOnly = false;
  if (status.upstream) {
    const ancestorRes = await runGit(repoPath, ['merge-base', '--is-ancestor', requestedSha, 'HEAD'], {
      allowNonZeroExit: true,
    });
    if (ancestorRes.exitCode !== 0 && remoteRefsContaining.length > 0) {
      isRemoteOnly = true;
    }
  }

  const commits = parseLogRecords(metaRes.stdout, () => {
    if (isRemoteOnly) {
      return { pushState: 'remote_only', pushedToRefs: remoteRefsContaining };
    }
    const pushed = status.upstream
      ? remoteRefsContaining.includes(status.upstream)
      : remoteRefsContaining.length > 0;
    return {
      pushState: pushed ? 'pushed' : 'unpushed',
      pushedToRefs: remoteRefsContaining,
    };
  });

  if (commits.length === 0) {
    throw new Error(`Commit ${requestedSha} not found`);
  }

  const files = parseDiffFilesOutputZ(numstatRes.stdout, nameStatusRes.stdout);
  return {
    commit: commits[0],
    files,
  };
}

export async function getCommitFileDiff(
  repoPath: string,
  sha: string,
  filePath: string,
  contextLines = 3,
): Promise<DiffPayload> {
  const requestedSha = assertCommitSha(sha);
  assertSafeRepoPath(repoPath, filePath);
  const gitPath = toGitSlashPath(filePath);

  const lang = inferLanguageFromPath(gitPath);
  const ctx = Math.max(0, Math.min(contextLines, 50));

  const [diffRes, commitBlobs] = await Promise.all([
    runGit(
      repoPath,
      ['show', '--no-color', '--format=', '-M', `--unified=${ctx}`, '--root', requestedSha, '--', gitPath],
      { readOnly: true },
    ),
    readGitBlobsBatch(repoPath, [`${requestedSha}^:${gitPath}`, `${requestedSha}:${gitPath}`]),
  ]);
  const [oldBlob, newBlob] = commitBlobs;
  const parsed = parseUnifiedPatch(diffRes.stdout);

  let status: FileChangeStatus = 'modified';
  if (diffRes.stdout.includes('\nnew file mode ')) status = 'added';
  else if (diffRes.stdout.includes('\ndeleted file mode ')) status = 'deleted';
  else if (diffRes.stdout.includes('\nrename from ')) status = 'renamed';

  const oldContent = parsed.isBinary ? undefined : status === 'added' ? '' : oldBlob;
  const newContent = parsed.isBinary ? undefined : status === 'deleted' ? '' : newBlob;

  return {
    path: gitPath,
    patch: diffRes.stdout,
    hunks: parsed.hunks,
    oldContent,
    newContent,
    lang,
    isBinary: parsed.isBinary,
    isTooLarge: parsed.lineCount > 4500,
    lineCount: parsed.lineCount,
    additions: parsed.additions,
    deletions: parsed.deletions,
    status,
  };
}

/**
 * Performs a fast, read-only live verification against the actual remote repository
 * via `git ls-remote` so users can be 100% sure commits are truly pushed on the server.
 */
export async function verifyRemoteSync(repoPath: string): Promise<RemoteVerifyResult> {
  const checkedAt = new Date().toISOString();
  const status = await readGitStatus(repoPath, 'branch');

  const remotesRes = await runGit(repoPath, ['remote'], { readOnly: true });
  const remotes = remotesRes.stdout
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);

  const remoteName = status.upstream ? status.upstream.split('/')[0] : (remotes[0] ?? null);
  if (!remoteName) {
    return {
      ok: false,
      checkedAt,
      remoteName: null,
      remoteUrl: null,
      branch: status.branch,
      upstreamRef: null,
      localHeadSha: status.headSha,
      localTrackingSha: null,
      remoteLiveSha: null,
      verdict: 'no_upstream',
      message: 'No Git remote configured for this repository.',
      aheadCount: status.ahead,
      behindCount: status.behind,
    };
  }

  const remoteUrlRes = await runGit(repoPath, ['remote', 'get-url', remoteName], { allowNonZeroExit: true });
  const remoteUrl = remoteUrlRes.exitCode === 0 ? remoteUrlRes.stdout.trim() : null;

  const targetRemoteBranch = status.upstream
    ? status.upstream.slice(remoteName.length + 1)
    : status.branch;

  let localTrackingSha: string | null = null;
  if (status.upstream) {
    const trackRes = await runGit(repoPath, ['rev-parse', status.upstream], { allowNonZeroExit: true });
    if (trackRes.exitCode === 0) localTrackingSha = trackRes.stdout.trim();
  }

  const lsRes = await runGit(
    repoPath,
    ['ls-remote', '--heads', remoteName, `refs/heads/${targetRemoteBranch}`],
    { allowNonZeroExit: true, timeoutMs: 15_000 },
  );

  if (lsRes.exitCode !== 0) {
    return {
      ok: false,
      checkedAt,
      remoteName,
      remoteUrl,
      branch: status.branch,
      upstreamRef: status.upstream,
      localHeadSha: status.headSha,
      localTrackingSha,
      remoteLiveSha: null,
      verdict: 'error',
      message: lsRes.stderr.trim() || `Unable to reach remote "${remoteName}".`,
      aheadCount: status.ahead,
      behindCount: status.behind,
    };
  }

  const firstLine = lsRes.stdout.trim().split(/\r?\n/)[0] ?? '';
  const remoteLiveSha = firstLine ? firstLine.split(/\s+/)[0] : null;

  if (!remoteLiveSha) {
    return {
      ok: true,
      checkedAt,
      remoteName,
      remoteUrl,
      branch: status.branch,
      upstreamRef: status.upstream,
      localHeadSha: status.headSha,
      localTrackingSha,
      remoteLiveSha: null,
      verdict: 'no_remote_branch',
      message: `Branch "${targetRemoteBranch}" does not exist on ${remoteName} yet. Commits are local only.`,
      aheadCount: status.ahead,
      behindCount: status.behind,
    };
  }

  if (status.headSha && remoteLiveSha === status.headSha) {
    return {
      ok: true,
      checkedAt,
      remoteName,
      remoteUrl,
      branch: status.branch,
      upstreamRef: status.upstream,
      localHeadSha: status.headSha,
      localTrackingSha,
      remoteLiveSha,
      verdict: 'synced',
      message: `Live check confirmed: ${remoteName}/${targetRemoteBranch} matches HEAD (${remoteLiveSha.slice(0, 7)}). All commits are pushed.`,
      aheadCount: 0,
      behindCount: 0,
    };
  }

  if (localTrackingSha && remoteLiveSha !== localTrackingSha) {
    return {
      ok: true,
      checkedAt,
      remoteName,
      remoteUrl,
      branch: status.branch,
      upstreamRef: status.upstream,
      localHeadSha: status.headSha,
      localTrackingSha,
      remoteLiveSha,
      verdict: 'stale_local_cache',
      message: `Remote server is at ${remoteLiveSha.slice(0, 7)}, while local ${status.upstream ?? remoteName} cache is at ${localTrackingSha.slice(0, 7)}. Tap Fetch to refresh.`,
      aheadCount: status.ahead,
      behindCount: status.behind,
    };
  }

  if (!status.upstream) {
    return {
      ok: true,
      checkedAt,
      remoteName,
      remoteUrl,
      branch: status.branch,
      upstreamRef: null,
      localHeadSha: status.headSha,
      localTrackingSha: null,
      remoteLiveSha,
      verdict: 'no_upstream',
      message: `Remote branch ${remoteName}/${targetRemoteBranch} exists at ${remoteLiveSha.slice(0, 7)}, but local branch has no upstream set.`,
      aheadCount: status.ahead,
      behindCount: status.behind,
    };
  }

  if (status.ahead > 0 && status.behind === 0) {
    return {
      ok: true,
      checkedAt,
      remoteName,
      remoteUrl,
      branch: status.branch,
      upstreamRef: status.upstream,
      localHeadSha: status.headSha,
      localTrackingSha,
      remoteLiveSha,
      verdict: 'ahead_unpushed',
      message: `Verified live: ${status.ahead} local commit(s) NOT yet pushed to ${remoteName}/${targetRemoteBranch}.`,
      aheadCount: status.ahead,
      behindCount: 0,
    };
  }

  if (status.ahead === 0 && status.behind > 0) {
    return {
      ok: true,
      checkedAt,
      remoteName,
      remoteUrl,
      branch: status.branch,
      upstreamRef: status.upstream,
      localHeadSha: status.headSha,
      localTrackingSha,
      remoteLiveSha,
      verdict: 'behind_remote',
      message: `Verified live: local branch is behind ${remoteName}/${targetRemoteBranch} by ${status.behind} commit(s).`,
      aheadCount: 0,
      behindCount: status.behind,
    };
  }

  return {
    ok: true,
    checkedAt,
    remoteName,
    remoteUrl,
    branch: status.branch,
    upstreamRef: status.upstream,
    localHeadSha: status.headSha,
    localTrackingSha,
    remoteLiveSha,
    verdict: 'diverged',
    message: `Diverged from ${remoteName}/${targetRemoteBranch}: ${status.ahead} ahead, ${status.behind} behind.`,
    aheadCount: status.ahead,
    behindCount: status.behind,
  };
}

export async function stageFiles(repoPath: string, paths?: string[]): Promise<void> {
  if (!paths || paths.length === 0) {
    await runGit(repoPath, ['add', '-A']);
    invalidateRepoCodeCache(repoPath);
    return;
  }
  const safePaths = paths.map((p) => {
    assertSafeRepoPath(repoPath, p);
    return toGitSlashPath(p);
  });
  await runGit(repoPath, ['add', '--', ...safePaths]);
  invalidateRepoCodeCache(repoPath);
}

export async function unstageFiles(repoPath: string, paths?: string[]): Promise<void> {
  const headCheck = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], { allowNonZeroExit: true });
  const hasHead = headCheck.exitCode === 0;

  if (!paths || paths.length === 0) {
    if (hasHead) {
      await runGit(repoPath, ['reset', 'HEAD', '--']);
    } else {
      await runGit(repoPath, ['rm', '-r', '--cached', '--ignore-unmatch', '.']);
    }
    invalidateRepoCodeCache(repoPath);
    return;
  }

  const safePaths = paths.map((p) => {
    assertSafeRepoPath(repoPath, p);
    return toGitSlashPath(p);
  });

  if (hasHead) {
    await runGit(repoPath, ['reset', 'HEAD', '--', ...safePaths]);
  } else {
    await runGit(repoPath, ['rm', '--cached', '--ignore-unmatch', '--', ...safePaths]);
  }
  invalidateRepoCodeCache(repoPath);
}

function normalizeGitRelativePath(filePath: string): string {
  return toGitSlashPath(filePath.trim())
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
}

function uniqueSorted(paths: Iterable<string>): string[] {
  return [...new Set(paths)].sort((a, b) => a.localeCompare(b));
}

async function listUntrackedPaths(repoPath: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const res = await runGit(
    repoPath,
    ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths],
    { readOnly: true },
  );
  return res.stdout.split('\0').filter(Boolean);
}

async function listTrackedPaths(repoPath: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const res = await runGit(repoPath, ['ls-files', '-z', '--', ...paths], { readOnly: true });
  return res.stdout.split('\0').filter(Boolean);
}

export interface DiscardChangesOptions {
  /** Explicit repo-relative paths. Omit (or pass an empty list) to discard every change. */
  paths?: string[];
  /** Bulk discard only: also delete untracked files (never applied to explicit paths, which always delete new files). */
  includeUntracked?: boolean;
}

/**
 * Discards uncommitted worktree/index changes for the requested paths (or the whole repo).
 *
 * - Tracked modifications, deletions, type changes, and renames are restored from HEAD.
 * - Staged changes are unstaged first, then restored from HEAD.
 * - Newly added files (untracked, or staged but absent from HEAD) are removed from disk when
 *   explicitly targeted, or when a bulk discard opts into `includeUntracked`.
 * - Conflicted files are never touched; bulk discards report them in `skippedConflicted`.
 */
export async function discardChanges(
  repoPath: string,
  options: DiscardChangesOptions = {},
): Promise<DiscardResult> {
  const rawPaths = Array.isArray(options.paths) ? options.paths : [];
  const explicit = rawPaths.length > 0;
  const requested = new Set<string>();

  for (const raw of rawPaths) {
    const normalized = normalizeGitRelativePath(raw);
    if (!normalized) {
      throw new Error('File path is required');
    }
    assertSafeRepoPath(repoPath, normalized);
    requested.add(normalized);
  }

  const status = await readGitStatus(repoPath);

  const conflicted = new Set(
    status.conflicted.map((file) => normalizeGitRelativePath(file.path)),
  );
  if (explicit) {
    for (const target of requested) {
      if (conflicted.has(target)) {
        throw new Error(
          `Cannot discard conflicted file "${target}". Resolve the merge conflict manually.`,
        );
      }
    }
  }

  const matchesRequest = (filePath: string): boolean =>
    !explicit || requested.has(normalizeGitRelativePath(filePath));

  const stagedTargets = new Set<string>();
  const restoreTargets = new Set<string>();
  const removeTargets = new Set<string>();
  let matchedCount = 0;

  for (const entry of [
    ...status.staged.map((file) => ({ file, staged: true })),
    ...status.unstaged.map((file) => ({ file, staged: false })),
  ]) {
    const normalizedPath = normalizeGitRelativePath(entry.file.path);
    const normalizedOldPath = entry.file.oldPath
      ? normalizeGitRelativePath(entry.file.oldPath)
      : undefined;

    if (!matchesRequest(normalizedPath) && !(normalizedOldPath && matchesRequest(normalizedOldPath))) {
      continue;
    }
    matchedCount += 1;

    const isNewFile =
      entry.file.isUntracked ||
      entry.file.status === 'untracked' ||
      entry.file.status === 'added' ||
      entry.file.status === 'copied';

    if (isNewFile) {
      // Explicit targets always delete new files; bulk discards keep them unless opted in.
      if (explicit || options.includeUntracked) {
        removeTargets.add(normalizedPath);
        if (entry.staged) stagedTargets.add(normalizedPath);
      }
      continue;
    }

    restoreTargets.add(normalizedPath);
    if (normalizedOldPath) restoreTargets.add(normalizedOldPath);
    if (entry.staged) {
      stagedTargets.add(normalizedPath);
      if (normalizedOldPath) stagedTargets.add(normalizedOldPath);
    }
  }

  if (explicit && matchedCount === 0) {
    throw new Error(`No uncommitted changes found for ${[...requested].join(', ')}`);
  }

  if (stagedTargets.size > 0) {
    await unstageFiles(repoPath, [...stagedTargets]);
  }

  const restoreList = [...restoreTargets];
  const [untrackedAfterReset, trackedAfterReset] = await Promise.all([
    listUntrackedPaths(repoPath, restoreList),
    listTrackedPaths(repoPath, restoreList),
  ]);
  const trackedSet = new Set(trackedAfterReset);

  // Files that were staged as new but never existed in HEAD become untracked after reset.
  for (const target of untrackedAfterReset) {
    if (explicit || options.includeUntracked) {
      removeTargets.add(target);
    }
  }

  const checkoutTargets = restoreList.filter(
    (target) => trackedSet.has(target) && !removeTargets.has(target),
  );
  if (checkoutTargets.length > 0) {
    await runGit(repoPath, ['checkout', '--', ...checkoutTargets]);
  }

  const untrackedDeleted: string[] = [];
  for (const target of uniqueSorted(removeTargets)) {
    if (trackedSet.has(target)) continue;
    const absPath = await assertSafeWorktreeTarget(repoPath, target);
    await fs.rm(absPath, { force: true, recursive: true });
    untrackedDeleted.push(target);
  }

  invalidateRepoCodeCache(repoPath);
  return {
    discarded: uniqueSorted(checkoutTargets),
    untrackedDeleted,
    skippedConflicted: explicit
      ? []
      : uniqueSorted(status.conflicted.map((file) => normalizeGitRelativePath(file.path))),
  };
}

export async function createCommit(
  repoPath: string,
  summary: string,
  description = '',
  paths?: string[],
): Promise<{ sha: string }> {
  const cleanSummary = summary.trim();
  if (!cleanSummary) {
    throw new Error('Commit summary is required');
  }

  if (Array.isArray(paths)) {
    const normalizedTargets = uniqueSorted(
      paths.map((filePath) => {
        const trimmed = filePath.trim();
        assertSafeRepoPath(repoPath, trimmed);
        return toGitSlashPath(trimmed);
      }),
    );
    if (normalizedTargets.length === 0) {
      throw new Error('Select at least one changed file to commit.');
    }

    const currentStatus = await readGitStatus(repoPath);
    const targetSet = new Set(normalizedTargets);
    for (const entry of [...currentStatus.staged, ...currentStatus.unstaged]) {
      const entryPath = toGitSlashPath(entry.path);
      if (targetSet.has(entryPath) && entry.oldPath) {
        const oldGitPath = toGitSlashPath(entry.oldPath);
        assertSafeRepoPath(repoPath, oldGitPath);
        targetSet.add(oldGitPath);
      }
    }

    // Reset index first so unchecked staged files are never swept into a selective commit.
    await unstageFiles(repoPath);
    await runGit(repoPath, ['add', '-A', '--', ...uniqueSorted(targetSet)]);
  }

  const args = ['commit', '-m', cleanSummary];
  if (description.trim()) {
    args.push('-m', description.trim());
  }
  await runGit(repoPath, args);
  const headRes = await runGit(repoPath, ['rev-parse', 'HEAD']);
  invalidateRepoCodeCache(repoPath);
  return { sha: headRes.stdout.trim() };
}

/**
 * Read-only safety summary used by the uncommit confirmation dialog. A commit can be
 * uncommitted only when it is a non-root, non-merge ancestor of the current branch HEAD
 * (soft/mixed reset moves the selected commit and every newer commit back into the index).
 */
export async function getUncommitPreview(repoPath: string, sha: string): Promise<UncommitPreview> {
  const requestedSha = assertCommitSha(sha);

  const resolveRes = await runGit(repoPath, ['rev-parse', '--verify', `${requestedSha}^{commit}`], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  if (resolveRes.exitCode !== 0) {
    throw new Error(`Commit ${requestedSha} not found`);
  }
  const fullSha = resolveRes.stdout.trim();

  const [metaRes, parentsRes, headRes, branchRes, remoteContainsRes] = await Promise.all([
    runGit(repoPath, ['show', '--no-patch', '--format=%s', fullSha], { readOnly: true }),
    runGit(repoPath, ['rev-list', '--parents', '-n', '1', fullSha], { readOnly: true }),
    runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], {
      allowNonZeroExit: true,
      readOnly: true,
    }),
    runGit(repoPath, ['symbolic-ref', '--short', '-q', 'HEAD'], {
      allowNonZeroExit: true,
      readOnly: true,
    }),
    runGit(repoPath, ['branch', '-r', '--contains', fullSha], {
      allowNonZeroExit: true,
      readOnly: true,
    }),
  ]);

  const subject = metaRes.stdout.trim().split(/\r?\n/)[0] ?? '';
  const parents = parentsRes.stdout
    .trim()
    .split(/\s+/)
    .slice(1)
    .filter(Boolean);
  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : null;
  const isDetached = branchRes.exitCode !== 0;
  const branch = isDetached ? '' : branchRes.stdout.trim();
  const pushedToRefs =
    remoteContainsRes.exitCode === 0
      ? remoteContainsRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.includes(' -> '))
      : [];

  const isAncestor = headSha
    ? (
        await runGit(repoPath, ['merge-base', '--is-ancestor', fullSha, 'HEAD'], {
          allowNonZeroExit: true,
          readOnly: true,
        })
      ).exitCode === 0
    : false;

  let affectedCount = 0;
  if (isAncestor && parents.length === 1) {
    const countRes = await runGit(repoPath, ['rev-list', '--count', `${fullSha}^..HEAD`], {
      allowNonZeroExit: true,
      readOnly: true,
    });
    if (countRes.exitCode === 0) {
      affectedCount = Number.parseInt(countRes.stdout.trim(), 10) || 0;
    }
  }

  const isRoot = parents.length === 0;
  const isMerge = parents.length > 1;
  const isHead = Boolean(headSha) && headSha === fullSha;

  let reason: string | undefined;
  if (!headSha) reason = 'Repository has no commits yet.';
  else if (isDetached) reason = 'Detached HEAD: switch to a branch before uncommitting.';
  else if (isRoot) reason = 'The initial commit cannot be uncommitted. Create a correction commit instead.';
  else if (isMerge) reason = 'Merge commits cannot be uncommitted. Use revert for merge history.';
  else if (!isAncestor) reason = 'This commit is not part of the current branch history.';

  return {
    sha: fullSha,
    shortSha: fullSha.slice(0, 7),
    subject,
    branch,
    isDetached,
    isHead,
    isRoot,
    isMerge,
    isAncestor,
    isPushed: pushedToRefs.length > 0,
    pushedToRefs,
    affectedCount: reason ? 0 : affectedCount,
    canUncommit: !reason,
    ...(reason ? { reason } : {}),
  };
}

export interface UncommitOptions {
  /** `soft` keeps uncommitted changes staged (default), `mixed` leaves them unstaged. */
  mode?: UncommitMode;
  /** Required when the target commit already exists on a remote-tracking branch. */
  confirmPushed?: boolean;
}

/**
 * Moves the selected commit (and any newer commits on the current branch) back out of
 * history with `git reset --soft|--mixed <sha>^`, preserving every file change.
 */
export async function uncommitCommit(
  repoPath: string,
  sha: string,
  options: UncommitOptions = {},
): Promise<UncommitResult> {
  const mode: UncommitMode = options.mode === 'mixed' ? 'mixed' : 'soft';
  const preview = await getUncommitPreview(repoPath, sha);

  if (!preview.canUncommit) {
    throw new Error(preview.reason ?? 'This commit cannot be uncommitted.');
  }
  if (preview.isPushed && !options.confirmPushed) {
    throw new Error(
      `Commit ${preview.shortSha} is already pushed to ${preview.pushedToRefs.join(', ') || 'a remote'}. Confirm to rewrite local history only.`,
    );
  }

  const previousHeadRes = await runGit(repoPath, ['rev-parse', 'HEAD'], { readOnly: true });
  const previousHeadSha = previousHeadRes.stdout.trim();

  await runGit(repoPath, ['reset', `--${mode}`, `${preview.sha}^`]);

  const newHeadRes = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  const newHeadSha = newHeadRes.exitCode === 0 ? newHeadRes.stdout.trim() : null;
  invalidateRepoCodeCache(repoPath);

  return {
    sha: preview.sha,
    shortSha: preview.shortSha,
    subject: preview.subject,
    previousHeadSha,
    newHeadSha,
    affectedCount: preview.affectedCount,
    mode,
    wasPushed: preview.isPushed,
    pushedToRefs: preview.pushedToRefs,
  };
}

export async function fetchRemote(repoPath: string): Promise<{ output: string }> {
  const res = await runGit(repoPath, ['fetch', '--all', '--prune'], { timeoutMs: 30_000 });
  return { output: (res.stdout + '\n' + res.stderr).trim() || 'Fetched remote references.' };
}

export async function pullBranch(repoPath: string): Promise<{ output: string }> {
  const res = await runGit(repoPath, ['pull', '--ff-only'], { timeoutMs: 30_000 });
  invalidateRepoCodeCache(repoPath);
  return { output: (res.stdout + '\n' + res.stderr).trim() || 'Branch updated.' };
}

export async function pushBranch(repoPath: string, setUpstream = false): Promise<{ output: string }> {
  if (setUpstream) {
    const branchRes = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = branchRes.stdout.trim();
    const remotesRes = await runGit(repoPath, ['remote']);
    const remote = remotesRes.stdout.split(/\r?\n/).map((r) => r.trim()).find(Boolean) ?? 'origin';
    const res = await runGit(repoPath, ['push', '-u', remote, branch], { timeoutMs: 40_000 });
    return { output: (res.stdout + '\n' + res.stderr).trim() || `Pushed ${branch} to ${remote}.` };
  }

  const res = await runGit(repoPath, ['push'], { timeoutMs: 40_000 });
  return { output: (res.stdout + '\n' + res.stderr).trim() || 'Pushed commits to remote.' };
}

const REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const MAX_REMOTE_URL_LENGTH = 2048;
const REMOTE_URL_PROTOCOL_PATTERN = /^(?:https?|ssh|git|file):\/\//i;
const REMOTE_SCP_LIKE_PATTERN = /^[A-Za-z0-9._~-]+@[A-Za-z0-9._-]+:\S+$/;
const REMOTE_TRANSPORT_HELPER_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*::/;

export function assertSafeRemoteName(name: string): string {
  const cleanName = name.trim();
  if (
    !REMOTE_NAME_PATTERN.test(cleanName) ||
    cleanName.includes('..') ||
    cleanName.endsWith('.lock') ||
    CONTROL_CHAR_PATTERN.test(cleanName)
  ) {
    throw new Error(`Invalid remote name: ${name}`);
  }
  return cleanName;
}

export function assertSafeRemoteUrl(url: string): string {
  const cleanUrl = url.trim();
  const unsupported = () =>
    new Error(
      'Unsupported remote URL. Use https://, http://, ssh://, git://, file://, git@host:path, or a local absolute path.',
    );
  if (!cleanUrl || cleanUrl.length > MAX_REMOTE_URL_LENGTH) throw unsupported();
  if (CONTROL_CHAR_PATTERN.test(cleanUrl)) throw unsupported();
  if (cleanUrl.startsWith('-')) throw unsupported();
  if (REMOTE_TRANSPORT_HELPER_PATTERN.test(cleanUrl)) throw unsupported();

  const allowed =
    REMOTE_URL_PROTOCOL_PATTERN.test(cleanUrl) ||
    REMOTE_SCP_LIKE_PATTERN.test(cleanUrl) ||
    /^[A-Za-z]:[\\/]/.test(cleanUrl) ||
    /^\\\\[^\\]/.test(cleanUrl) ||
    cleanUrl.startsWith('/');
  if (!allowed) throw unsupported();
  return cleanUrl;
}

export async function listRemotes(repoPath: string): Promise<RemoteInfo[]> {
  const res = await runGit(repoPath, ['remote', '-v'], { readOnly: true });
  const byName = new Map<string, RemoteInfo>();
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^([^\t]+)\t(.+) \((fetch|push)\)\s*$/.exec(line);
    if (!match) continue;
    const [, name, url, kind] = match;
    const entry = byName.get(name) ?? { name, fetchUrl: '', pushUrl: '' };
    if (kind === 'fetch') entry.fetchUrl = url;
    else if (kind === 'push') entry.pushUrl = url;
    byName.set(name, entry);
  }
  const remotes = [...byName.values()].map((remote) => ({
    ...remote,
    pushUrl: remote.pushUrl || remote.fetchUrl,
  }));
  remotes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return remotes;
}

export async function addRemote(repoPath: string, name: string, url: string): Promise<void> {
  const safeName = assertSafeRemoteName(name);
  const safeUrl = assertSafeRemoteUrl(url);
  try {
    await runGit(repoPath, ['remote', 'add', safeName, safeUrl]);
  } catch (err) {
    if (err instanceof GitCommandError) {
      throw new Error(err.stderr.trim() || err.message);
    }
    throw err;
  }
}

export async function setRemoteUrl(repoPath: string, name: string, url: string): Promise<void> {
  const safeName = assertSafeRemoteName(name);
  const safeUrl = assertSafeRemoteUrl(url);
  try {
    await runGit(repoPath, ['remote', 'set-url', safeName, safeUrl]);
  } catch (err) {
    if (err instanceof GitCommandError) {
      throw new Error(err.stderr.trim() || err.message);
    }
    throw err;
  }
}

export async function removeRemote(repoPath: string, name: string): Promise<void> {
  const safeName = assertSafeRemoteName(name);
  try {
    await runGit(repoPath, ['remote', 'remove', safeName]);
  } catch (err) {
    if (err instanceof GitCommandError) {
      throw new Error(err.stderr.trim() || err.message);
    }
    throw err;
  }
}

export async function listBranches(repoPath: string): Promise<BranchItem[]> {
  const format = '%(refname)%09%(refname:short)%09%(HEAD)%09%(upstream:short)%09%(upstream:track)%09%(objectname:short)%09%(contents:subject)%09%(committerdate:relative)';
  const res = await runGit(
    repoPath,
    [
      'for-each-ref',
      '--sort=-committerdate',
      `--format=${format}`,
      'refs/heads',
      'refs/remotes',
    ],
    { readOnly: true },
  );

  const items: BranchItem[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [refname, shortName, headMark, upstream, track, sha, subject, date] = line.split('\t');
    if (refname.endsWith('/HEAD')) continue;

    let ahead: number | undefined;
    let behind: number | undefined;
    if (track) {
      const aMatch = /ahead (\d+)/.exec(track);
      const bMatch = /behind (\d+)/.exec(track);
      if (aMatch) ahead = Number.parseInt(aMatch[1], 10);
      if (bMatch) behind = Number.parseInt(bMatch[1], 10);
    }

    items.push({
      name: refname,
      shortName,
      isCurrent: headMark === '*',
      isRemote: refname.startsWith('refs/remotes/'),
      upstream: upstream || undefined,
      ahead,
      behind,
      lastCommitSha: sha ?? '',
      lastCommitSubject: subject ?? '',
      lastCommitDate: date ?? '',
    });
  }
  return items;
}

async function assertValidBranchName(repoPath: string, branchName: string): Promise<string> {
  const cleanName = branchName.trim();
  if (!cleanName) {
    throw new Error('Branch name is required');
  }
  if (cleanName.startsWith('-') || CONTROL_CHAR_PATTERN.test(cleanName)) {
    throw new Error('Invalid branch name');
  }
  const refCheck = await runGit(repoPath, ['check-ref-format', '--branch', cleanName], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  if (refCheck.exitCode !== 0) {
    throw new Error(`Invalid Git branch name: ${cleanName}`);
  }
  return cleanName;
}

/**
 * Validates a `remote/branch` reference against the repository's configured
 * remotes and the existing remote-tracking refs. No network access happens
 * here, so upstream selection only works for refs already fetched locally.
 */
async function resolveRemoteTrackingRef(repoPath: string, upstreamRef: string): Promise<string> {
  const cleanRef = upstreamRef.trim();
  if (!cleanRef || cleanRef.startsWith('-') || CONTROL_CHAR_PATTERN.test(cleanRef)) {
    throw new Error('Upstream must be a remote-tracking branch, e.g. origin/main');
  }

  const remotesRes = await runGit(repoPath, ['remote'], { readOnly: true });
  const remotes = remotesRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const remote = remotes.find((name) => cleanRef.startsWith(`${name}/`));
  if (!remote) {
    throw new Error('Upstream must be a remote-tracking branch, e.g. origin/main');
  }

  const remoteBranch = cleanRef.slice(remote.length + 1);
  const refCheck = await runGit(repoPath, ['check-ref-format', '--branch', remoteBranch], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  if (refCheck.exitCode !== 0) {
    throw new Error(`Invalid upstream branch: ${cleanRef}`);
  }

  const exists = await runGit(
    repoPath,
    ['rev-parse', '--verify', '--quiet', `refs/remotes/${cleanRef}`],
    { allowNonZeroExit: true, readOnly: true },
  );
  if (exists.exitCode !== 0) {
    throw new Error(`Remote branch not found: ${cleanRef}`);
  }

  return cleanRef;
}

export async function checkoutBranch(repoPath: string, branchName: string, create = false): Promise<void> {
  const cleanName = await assertValidBranchName(repoPath, branchName);
  try {
    if (create) {
      await runGit(repoPath, ['checkout', '-b', cleanName]);
    } else {
      await runGit(repoPath, ['checkout', cleanName]);
    }
    invalidateRepoCodeCache(repoPath);
  } catch (err) {
    if (err instanceof GitCommandError) {
      throw new Error(err.stderr.trim() || err.message);
    }
    throw err;
  }
}

/**
 * Points an existing local branch at an already-fetched remote-tracking ref.
 * Purely local config work: no fetch/push is performed.
 */
export async function setBranchUpstream(
  repoPath: string,
  branchName: string,
  upstreamRef: string,
): Promise<void> {
  const branch = await assertValidBranchName(repoPath, branchName);
  const upstream = await resolveRemoteTrackingRef(repoPath, upstreamRef);

  const branchCheck = await runGit(
    repoPath,
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    { allowNonZeroExit: true, readOnly: true },
  );
  if (branchCheck.exitCode !== 0) {
    throw new Error(`Branch not found: ${branch}`);
  }

  try {
    await runGit(repoPath, ['branch', `--set-upstream-to=${upstream}`, branch]);
  } catch (err) {
    if (err instanceof GitCommandError) {
      throw new Error(err.stderr.trim() || err.message);
    }
    throw err;
  }
}

export async function unsetBranchUpstream(repoPath: string, branchName: string): Promise<void> {
  const branch = await assertValidBranchName(repoPath, branchName);

  const configCheck = await runGit(repoPath, ['config', '--get', `branch.${branch}.remote`], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  if (configCheck.exitCode !== 0) {
    throw new Error(`Branch has no upstream: ${branch}`);
  }

  try {
    await runGit(repoPath, ['branch', '--unset-upstream', branch]);
  } catch (err) {
    if (err instanceof GitCommandError) {
      throw new Error(err.stderr.trim() || err.message);
    }
    throw err;
  }
}

/**
 * Creates a new local branch tracking an already-fetched remote-tracking ref
 * and checks it out (`git checkout --track -b <branch> <upstream>`).
 */
export async function createTrackingBranch(
  repoPath: string,
  branchName: string,
  upstreamRef: string,
): Promise<void> {
  const branch = await assertValidBranchName(repoPath, branchName);
  const upstream = await resolveRemoteTrackingRef(repoPath, upstreamRef);

  const branchCheck = await runGit(
    repoPath,
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    { allowNonZeroExit: true, readOnly: true },
  );
  if (branchCheck.exitCode === 0) {
    throw new Error(`Branch already exists: ${branch}`);
  }

  try {
    await runGit(repoPath, ['checkout', '--track', '-b', branch, upstream]);
    invalidateRepoCodeCache(repoPath);
  } catch (err) {
    if (err instanceof GitCommandError) {
      throw new Error(err.stderr.trim() || err.message);
    }
    throw err;
  }
}

export class BranchDeleteError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BranchDeleteError';
    this.code = code;
  }
}

export class BranchNotFoundError extends BranchDeleteError {
  constructor(message: string) {
    super('BRANCH_NOT_FOUND', message);
    this.name = 'BranchNotFoundError';
  }
}

export class BranchCurrentError extends BranchDeleteError {
  constructor(message: string) {
    super('BRANCH_IS_CURRENT', message);
    this.name = 'BranchCurrentError';
  }
}

export class BranchNotMergedError extends BranchDeleteError {
  constructor(message: string) {
    super('BRANCH_NOT_MERGED', message);
    this.name = 'BranchNotMergedError';
  }
}

export class BranchInUseError extends BranchDeleteError {
  constructor(message: string) {
    super('BRANCH_IN_USE', message);
    this.name = 'BranchInUseError';
  }
}

/**
 * Deletes a local branch (`refs/heads/*` only). The current branch is always
 * rejected, safe delete is the default (`git branch -d`), and `-D` is used
 * only when `force === true`. Remote-tracking refs are never touched.
 */
export async function deleteBranch(
  repoPath: string,
  branchName: string,
  force = false,
): Promise<void> {
  const branch = await assertValidBranchName(repoPath, branchName);

  const branchCheck = await runGit(
    repoPath,
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    { allowNonZeroExit: true, readOnly: true },
  );
  if (branchCheck.exitCode !== 0) {
    throw new BranchNotFoundError(`Branch not found: ${branch}`);
  }

  const headCheck = await runGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  if (headCheck.exitCode === 0 && headCheck.stdout.trim() === branch) {
    throw new BranchCurrentError(`Cannot delete the current branch: ${branch}`);
  }

  try {
    await runGit(repoPath, ['branch', force === true ? '-D' : '-d', '--', branch]);
  } catch (err) {
    if (err instanceof GitCommandError) {
      const stderr = err.stderr.trim();
      if (force !== true && /not fully merged/i.test(stderr)) {
        throw new BranchNotMergedError(
          `Branch "${branch}" is not fully merged into the current branch. Use force delete to discard its unmerged commits.`,
        );
      }
      if (/used by worktree|checked out at/i.test(stderr)) {
        throw new BranchInUseError(
          stderr || `Branch is checked out in another worktree: ${branch}`,
        );
      }
      throw new Error(stderr || err.message);
    }
    throw err;
  }

  invalidateRepoCodeCache(repoPath);
}

export class RemoteBranchDeleteError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RemoteBranchDeleteError';
    this.code = code;
  }
}

export class RemoteBranchInvalidError extends RemoteBranchDeleteError {
  constructor(message: string) {
    super('REMOTE_BRANCH_INVALID', message);
    this.name = 'RemoteBranchInvalidError';
  }
}

export class RemoteBranchNotFoundError extends RemoteBranchDeleteError {
  constructor(message: string) {
    super('REMOTE_BRANCH_NOT_FOUND', message);
    this.name = 'RemoteBranchNotFoundError';
  }
}

export class RemoteBranchDeleteFailedError extends RemoteBranchDeleteError {
  constructor(message: string) {
    super('REMOTE_DELETE_FAILED', message);
    this.name = 'RemoteBranchDeleteFailedError';
  }
}

const MAX_REMOTE_DELETE_OUTPUT_LENGTH = 2000;
const URL_USERINFO_PATTERN = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s@]+@/g;
const REMOTE_REF_MISSING_PATTERN = /remote ref does not exist|unable to delete .*remote ref does not exist/i;

function redactRemoteDeleteText(raw: string): string {
  const withoutCredentials = raw.replace(URL_USERINFO_PATTERN, '$1***@');
  const withoutControlChars = withoutCredentials.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const trimmed = withoutControlChars.trim();
  if (trimmed.length <= MAX_REMOTE_DELETE_OUTPUT_LENGTH) return trimmed;
  // Reserve one code unit for the ellipsis and never split a surrogate pair.
  let end = MAX_REMOTE_DELETE_OUTPUT_LENGTH - 1;
  const lastUnit = trimmed.charCodeAt(end - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end -= 1;
  return `${trimmed.slice(0, end)}…`;
}

/**
 * Deletes a remote branch on one configured remote (`git push --delete -- <remote> <branch>`).
 * Accepts only an existing local remote-tracking shortName (`remote/branch`), never forces,
 * never passes a `:branch` refspec, and leaves local branches, upstream config, and other
 * remotes untouched. The remote is resolved by longest-prefix match without fallback.
 */
export async function deleteRemoteBranch(
  repoPath: string,
  trackingRef: string,
): Promise<{ output: string }> {
  if (typeof trackingRef !== 'string') {
    throw new RemoteBranchInvalidError('Remote branch must be a remote-tracking branch, e.g. origin/main');
  }
  const clean = trackingRef.trim();
  if (
    !clean ||
    clean.startsWith('-') ||
    clean.startsWith('refs/') ||
    CONTROL_CHAR_PATTERN.test(clean)
  ) {
    throw new RemoteBranchInvalidError('Remote branch must be a remote-tracking branch, e.g. origin/main');
  }

  const remotesRes = await runGit(repoPath, ['remote'], { readOnly: true });
  const remotes = remotesRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const remoteCandidate = remotes.find((name) => clean.startsWith(`${name}/`));
  if (!remoteCandidate) {
    throw new RemoteBranchInvalidError(`Remote branch must start with a configured remote: ${clean}`);
  }

  let safeRemote: string;
  try {
    safeRemote = assertSafeRemoteName(remoteCandidate);
  } catch {
    throw new RemoteBranchInvalidError(`Unsupported remote name: ${remoteCandidate}`);
  }

  const branchPart = clean.slice(remoteCandidate.length + 1);
  if (
    !branchPart ||
    branchPart === 'HEAD' ||
    branchPart.endsWith('/HEAD') ||
    branchPart.startsWith('refs/') ||
    branchPart.startsWith('-') ||
    CONTROL_CHAR_PATTERN.test(branchPart)
  ) {
    throw new RemoteBranchInvalidError(`Invalid remote branch name: ${clean}`);
  }

  const refCheck = await runGit(repoPath, ['check-ref-format', `refs/heads/${branchPart}`], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  if (refCheck.exitCode !== 0) {
    throw new RemoteBranchInvalidError(`Invalid remote branch name: ${clean}`);
  }

  const exists = await runGit(
    repoPath,
    ['show-ref', '--verify', '--quiet', `refs/remotes/${clean}`],
    { allowNonZeroExit: true, readOnly: true },
  );
  if (exists.exitCode !== 0) {
    throw new RemoteBranchNotFoundError(`Remote branch not found: ${clean}`);
  }

  try {
    const res = await runGit(repoPath, ['push', '--delete', '--', safeRemote, branchPart], {
      timeoutMs: 40_000,
    });
    invalidateRepoCodeCache(repoPath);
    const rawOutput = (res.stdout + '\n' + res.stderr).trim() || `Deleted remote branch ${clean}.`;
    return { output: redactRemoteDeleteText(rawOutput) };
  } catch (err) {
    if (err instanceof GitCommandError) {
      const detail = redactRemoteDeleteText(err.stderr.trim() || err.message);
      if (REMOTE_REF_MISSING_PATTERN.test(detail)) {
        throw new RemoteBranchNotFoundError(`Remote branch not found on remote: ${clean}`);
      }
      throw new RemoteBranchDeleteFailedError(
        detail || `Failed to delete remote branch: ${clean}`,
      );
    }
    throw err;
  }
}

const STASH_REF_PATTERN = /^stash@\{(\d+)\}$/;

export function assertStashRef(ref: string): string {
  const trimmed = ref.trim();
  if (!STASH_REF_PATTERN.test(trimmed)) {
    throw new Error(`Invalid stash reference: ${ref}`);
  }
  return trimmed;
}

function parseStashTitle(rawTitle: string): { branch: string; message: string } {
  const wipMatch = /^WIP on ([^:]+):\s*(.*)$/.exec(rawTitle);
  if (wipMatch) {
    const rawBranch = wipMatch[1].trim();
    const rest = wipMatch[2].trim();
    return {
      branch: rawBranch === '(no branch)' ? 'detached' : rawBranch,
      message: rest ? `WIP: ${rest}` : rawTitle,
    };
  }
  const customMatch = /^On ([^:]+):\s*(.*)$/.exec(rawTitle);
  if (customMatch) {
    const rawBranch = customMatch[1].trim();
    const rest = customMatch[2].trim();
    return {
      branch: rawBranch === '(no branch)' ? 'detached' : rawBranch,
      message: rest || rawTitle,
    };
  }
  return { branch: '', message: rawTitle };
}

export async function listStashes(repoPath: string): Promise<StashEntry[]> {
  const format = `%gd${COMMIT_FIELD_SEP}%H${COMMIT_FIELD_SEP}%aI${COMMIT_FIELD_SEP}%gs${COMMIT_RECORD_SEP}`;
  const res = await runGit(repoPath, ['stash', 'list', `--format=${format}`], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    return [];
  }

  const entries: StashEntry[] = [];
  for (const record of res.stdout.split(COMMIT_RECORD_SEP)) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const [refRaw = '', shaRaw = '', createdAtRaw = '', ...titleParts] =
      trimmed.split(COMMIT_FIELD_SEP);
    const ref = refRaw.trim();
    const sha = shaRaw.trim();
    const match = STASH_REF_PATTERN.exec(ref);
    if (!match || !sha) continue;

    const createdAt = createdAtRaw.trim();
    const rawTitle = titleParts.join(COMMIT_FIELD_SEP).trim();
    const { branch, message } = parseStashTitle(rawTitle);

    entries.push({
      ref,
      index: Number.parseInt(match[1], 10),
      sha,
      shortSha: sha.slice(0, 7),
      message: message || ref,
      branch,
      createdAt,
      relativeDate: createdAt ? formatRelativeIso(createdAt) : '',
    });
  }
  return entries;
}

async function resolveStashEntry(repoPath: string, stashRef: string): Promise<StashEntry> {
  const safeRef = assertStashRef(stashRef);
  const stashes = await listStashes(repoPath);
  const match = stashes.find((entry) => entry.ref === safeRef);
  if (!match) {
    throw new Error(`Stash ${safeRef} not found`);
  }
  return match;
}

export async function getStashDetail(repoPath: string, stashRef: string): Promise<StashDetail> {
  const stash = await resolveStashEntry(repoPath, stashRef);
  const [numstatRes, nameStatusRes] = await Promise.all([
    runGit(
      repoPath,
      ['stash', 'show', '--include-untracked', '-M', '--numstat', '-z', stash.ref],
      { allowNonZeroExit: true, readOnly: true },
    ),
    runGit(
      repoPath,
      ['stash', 'show', '--include-untracked', '-M', '--name-status', '-z', stash.ref],
      { allowNonZeroExit: true, readOnly: true },
    ),
  ]);

  const files = parseDiffFilesOutputZ(numstatRes.stdout, nameStatusRes.stdout);
  return { stash, files };
}

export async function getStashFileDiff(
  repoPath: string,
  stashRef: string,
  filePath: string,
  contextLines = 3,
  oldPath?: string,
): Promise<DiffPayload> {
  const stash = await resolveStashEntry(repoPath, stashRef);
  assertSafeRepoPath(repoPath, filePath);
  const gitPath = toGitSlashPath(filePath);
  let gitOldPath: string | undefined;
  if (oldPath) {
    assertSafeRepoPath(repoPath, oldPath);
    gitOldPath = toGitSlashPath(oldPath);
  }

  const lang = inferLanguageFromPath(gitPath);
  const ctx = Math.max(0, Math.min(contextLines, 50));
  const diffPaths = gitOldPath && gitOldPath !== gitPath ? [gitPath, gitOldPath] : [gitPath];

  const [diffRes, blobs] = await Promise.all([
    runGit(
      repoPath,
      ['diff', '--no-color', '-M', `--unified=${ctx}`, `${stash.ref}^1`, stash.ref, '--', ...diffPaths],
      { allowNonZeroExit: true, readOnly: true },
    ),
    readGitBlobsBatch(repoPath, [
      `${stash.ref}^1:${gitOldPath ?? gitPath}`,
      `${stash.ref}:${gitPath}`,
    ]),
  ]);

  if (diffRes.stdout.trim()) {
    const patchText = selectSingleFilePatch(diffRes.stdout, gitPath);
    const parsed = parseUnifiedPatch(patchText);
    const status = inferPatchFileStatus(patchText);

    let [oldBlob, newBlob] = blobs;
    let resolvedOldPath = status === 'added' || status === 'deleted' ? undefined : gitOldPath;
    if (status === 'renamed') {
      const renameMatch = /^rename from (.+)$/m.exec(patchText);
      const detectedOldPath = renameMatch?.[1]?.trim();
      if (detectedOldPath) {
        resolvedOldPath = resolvedOldPath ?? detectedOldPath;
        if (oldBlob === undefined) {
          oldBlob = await readGitBlob(repoPath, `${stash.ref}^1:${detectedOldPath}`);
        }
      }
    }

    return {
      path: gitPath,
      ...(resolvedOldPath ? { oldPath: resolvedOldPath } : {}),
      patch: patchText,
      hunks: parsed.hunks,
      oldContent: parsed.isBinary ? undefined : status === 'added' ? '' : oldBlob,
      newContent: parsed.isBinary ? undefined : status === 'deleted' ? '' : newBlob,
      lang,
      isBinary: parsed.isBinary,
      isTooLarge: parsed.lineCount > 4500,
      lineCount: parsed.lineCount,
      additions: parsed.additions,
      deletions: parsed.deletions,
      status,
    };
  }

  // Untracked files saved via `git stash push -u` reside in the 3rd parent (`^3`).
  const p3Check = await runGit(repoPath, ['rev-parse', '--verify', `${stash.ref}^3`], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  if (p3Check.exitCode === 0) {
    const [p3DiffRes, p3Blob] = await Promise.all([
      runGit(
        repoPath,
        [
          'diff-tree',
          '--no-commit-id',
          '-p',
          '--no-color',
          '--root',
          `--unified=${ctx}`,
          `${stash.ref}^3`,
          '--',
          gitPath,
        ],
        { allowNonZeroExit: true, readOnly: true },
      ),
      readGitBlob(repoPath, `${stash.ref}^3:${gitPath}`),
    ]);

    if (p3DiffRes.stdout.trim()) {
      const parsedP3 = parseUnifiedPatch(p3DiffRes.stdout);
      return {
        path: gitPath,
        patch: p3DiffRes.stdout,
        hunks: parsedP3.hunks,
        oldContent: parsedP3.isBinary ? undefined : '',
        newContent: parsedP3.isBinary ? undefined : p3Blob,
        lang,
        isBinary: parsedP3.isBinary,
        isTooLarge: parsedP3.lineCount > 4500,
        lineCount: parsedP3.lineCount,
        additions: parsedP3.additions,
        deletions: parsedP3.deletions,
        status: 'untracked',
      };
    }
  }

  return {
    path: gitPath,
    patch: '',
    hunks: [],
    lang,
    isBinary: false,
    isTooLarge: false,
    lineCount: 0,
    additions: 0,
    deletions: 0,
    status: 'modified',
    note: 'No diff lines found for this file in the selected stash.',
  };
}

export interface CreateStashOptions {
  message?: string;
  includeUntracked?: boolean;
  keepIndex?: boolean;
  paths?: string[];
}

export async function createStash(
  repoPath: string,
  options: CreateStashOptions = {},
): Promise<{ output: string }> {
  const headCheck = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  if (headCheck.exitCode !== 0) {
    throw new Error('Cannot stash changes before the repository has at least one commit.');
  }

  const args = ['stash', 'push'];
  if (options.includeUntracked) {
    args.push('--include-untracked');
  }
  if (options.keepIndex) {
    args.push('--keep-index');
  }

  const cleanMessage = (options.message ?? '').replace(/[\0\r\n]+/g, ' ').trim();
  if (cleanMessage) {
    args.push('-m', cleanMessage);
  }

  const rawPaths = Array.isArray(options.paths) ? options.paths : [];
  if (rawPaths.length > 0) {
    const safePaths = rawPaths.map((filePath) => {
      assertSafeRepoPath(repoPath, filePath);
      return toGitSlashPath(filePath);
    });
    args.push('--', ...safePaths);
  }

  const res = await runGit(repoPath, args);
  const output = `${res.stdout}\n${res.stderr}`.trim();
  if (output.includes('No local changes to save')) {
    throw new Error(
      options.includeUntracked
        ? 'No local changes to stash.'
        : 'No tracked changes to stash. Enable "Include untracked files" to stash new files.',
    );
  }

  invalidateRepoCodeCache(repoPath);
  return { output: output || 'Saved working directory and index state.' };
}

export async function applyStash(
  repoPath: string,
  stashRef: string,
  options: { pop?: boolean } = {},
): Promise<{ output: string }> {
  const stash = await resolveStashEntry(repoPath, stashRef);
  const subcommand = options.pop ? 'pop' : 'apply';
  try {
    const res = await runGit(repoPath, ['stash', subcommand, stash.ref]);
    return {
      output:
        `${res.stdout}\n${res.stderr}`.trim() ||
        `${options.pop ? 'Popped' : 'Applied'} ${stash.ref}.`,
    };
  } catch (err) {
    if (err instanceof GitCommandError) {
      const details = `${err.stderr}\n${err.stdout}`.trim() || err.message;
      throw new Error(details);
    }
    throw err;
  } finally {
    invalidateRepoCodeCache(repoPath);
  }
}

export async function dropStash(repoPath: string, stashRef: string): Promise<{ output: string }> {
  const stash = await resolveStashEntry(repoPath, stashRef);
  const res = await runGit(repoPath, ['stash', 'drop', stash.ref]);
  return {
    output: `${res.stdout}\n${res.stderr}`.trim() || `Dropped ${stash.ref}.`,
  };
}
