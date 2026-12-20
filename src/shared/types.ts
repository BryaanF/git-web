export type FileChangeStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflicted'
  | 'typechange';

export type ChangeSection = 'unstaged' | 'staged' | 'conflicted';

export interface RepoEntry {
  id: string;
  name: string;
  path: string;
  remoteUrl?: string;
  addedAt: string;
}

export interface ChangedFile {
  path: string;
  oldPath?: string;
  status: FileChangeStatus;
  section: ChangeSection;
  isUntracked?: boolean;
  isBinary?: boolean;
  additions?: number;
  deletions?: number;
}

export interface RepoStatusSummary {
  repo: RepoEntry;
  branch: string;
  headSha: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  isDetached: boolean;
  hasRemote: boolean;
  remoteName: string | null;
  unstaged: ChangedFile[];
  staged: ChangedFile[];
  conflicted: ChangedFile[];
  lastRefreshedAt: string;
}

export interface RemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface RemotesResponse {
  remotes: RemoteInfo[];
}

export interface RemoteMutationResponse extends RemotesResponse {
  status: RepoStatusSummary;
}

export interface DiffPayload {
  path: string;
  oldPath?: string;
  patch: string;
  hunks: string[];
  oldContent?: string;
  newContent?: string;
  lang: string;
  isBinary: boolean;
  isTooLarge: boolean;
  lineCount: number;
  additions: number;
  deletions: number;
  status: FileChangeStatus;
  note?: string;
}

export type RepoTreeFileStatus = FileChangeStatus | 'unchanged';

export interface RepoTreeFile {
  path: string;
  status: RepoTreeFileStatus;
  section?: ChangeSection;
  stagedStatus?: FileChangeStatus;
  unstagedStatus?: FileChangeStatus;
  isUntracked?: boolean;
  lastCommitStatus?: FileChangeStatus;
  lastCommitOldPath?: string;
}

export interface RepoTreeLastCommit {
  sha: string;
  shortSha: string;
  subject: string;
  authoredAt: string;
}

export interface RepoTreeResponse {
  repoId: string;
  branch: string;
  headSha: string | null;
  upstream: string | null;
  lastCommit: RepoTreeLastCommit | null;
  files: RepoTreeFile[];
  generatedAt: string;
}

export interface RepoFileContent {
  path: string;
  content?: string;
  lang: string;
  isBinary: boolean;
  isTooLarge: boolean;
  lineCount: number;
  byteSize: number;
  source: 'worktree' | 'index' | 'head' | 'missing';
  note?: string;
}

export interface DiscardResult {
  discarded: string[];
  untrackedDeleted: string[];
  skippedConflicted: string[];
}

export interface DiscardResponse extends DiscardResult {
  status: RepoStatusSummary;
}

export type UncommitMode = 'soft' | 'mixed';

export interface UncommitPreview {
  sha: string;
  shortSha: string;
  subject: string;
  branch: string;
  isDetached: boolean;
  isHead: boolean;
  isRoot: boolean;
  isMerge: boolean;
  isAncestor: boolean;
  isPushed: boolean;
  pushedToRefs: string[];
  affectedCount: number;
  canUncommit: boolean;
  reason?: string;
}

export interface UncommitResult {
  sha: string;
  shortSha: string;
  subject: string;
  previousHeadSha: string;
  newHeadSha: string | null;
  affectedCount: number;
  mode: UncommitMode;
  wasPushed: boolean;
  pushedToRefs: string[];
}

export interface UncommitResponse extends UncommitResult {
  status: RepoStatusSummary;
}

export type CommitPushState = 'pushed' | 'unpushed' | 'remote_only';

export interface CommitSummary {
  sha: string;
  shortSha: string;
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  relativeDate: string;
  parents: string[];
  refs: string[];
  pushState: CommitPushState;
  pushedToRefs: string[];
}

export interface CommitHistoryResponse {
  commits: CommitSummary[];
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  hasMore: boolean;
}

export interface CommitChangedFile {
  path: string;
  oldPath?: string;
  status: FileChangeStatus;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface CommitDetail {
  commit: CommitSummary;
  files: CommitChangedFile[];
}

export interface StashEntry {
  ref: string;
  index: number;
  sha: string;
  shortSha: string;
  message: string;
  branch: string;
  createdAt: string;
  relativeDate: string;
}

export interface StashDetail {
  stash: StashEntry;
  files: CommitChangedFile[];
}

export interface StashListResponse {
  stashes: StashEntry[];
}

export interface StashMutationResponse {
  status: RepoStatusSummary;
  stashes: StashEntry[];
  output: string;
}

export type RemoteVerifyVerdict =
  | 'synced'
  | 'ahead_unpushed'
  | 'behind_remote'
  | 'diverged'
  | 'stale_local_cache'
  | 'no_remote_branch'
  | 'no_upstream'
  | 'error';

export interface RemoteVerifyResult {
  ok: boolean;
  checkedAt: string;
  remoteName: string | null;
  remoteUrl: string | null;
  branch: string;
  upstreamRef: string | null;
  localHeadSha: string | null;
  localTrackingSha: string | null;
  remoteLiveSha: string | null;
  verdict: RemoteVerifyVerdict;
  message: string;
  aheadCount: number;
  behindCount: number;
}

export interface BranchItem {
  name: string;
  shortName: string;
  isCurrent: boolean;
  isRemote: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  lastCommitSha: string;
  lastCommitSubject: string;
  lastCommitDate: string;
}

export interface ServerNetworkInfo {
  port: number;
  clientPort?: number | null;
  host: string;
  localUrl: string;
  lanUrls: Array<{ label: string; url: string; pairUrl: string; qrSvg: string }>;
  tailscale: {
    installed: boolean;
    running: boolean;
    ipv4: string | null;
    dnsName: string | null;
    servePort?: number | null;
    serveHttpsUrl?: string | null;
    serveHttpsPort8443Url: string | null;
    serveCommand: string;
    tailscaleUrl: string | null;
    pairUrl: string | null;
    tailscaleQrSvg: string | null;
  };
  authEnabled: boolean;
  pairingUrl: string;
  pairingQrSvg: string;
  avoidsPrivilegedPorts: boolean;
}

export interface DirectoryQuickRoot {
  label: string;
  path: string;
}

export interface DirectoryBrowseEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface DirectoryBrowseResponse {
  currentPath: string;
  parentPath: string | null;
  currentIsGitRepo: boolean;
  entries: DirectoryBrowseEntry[];
  roots: DirectoryQuickRoot[];
  truncated?: boolean;
}

export interface TerminalExecRequest {
  command: string;
  cwd?: string;
}

export interface TerminalKillRequest {
  runId: string;
}

export interface TerminalStartEvent {
  type: 'start';
  runId: string;
  command: string;
  cwd: string;
  repoId: string;
  startedAt: string;
}

export interface TerminalCwdEvent {
  type: 'cwd';
  /** Repo-relative path with '/' separators; '' means the repository root. */
  cwd: string;
}

export interface TerminalOutputEvent {
  type: 'stdout' | 'stderr';
  data: string;
}

export interface TerminalNoticeEvent {
  type: 'notice';
  code: 'output_truncated';
  message: string;
}

export interface TerminalErrorEvent {
  type: 'error';
  message: string;
  code?: string;
}

export interface TerminalExitEvent {
  type: 'exit';
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  timedOut?: boolean;
  killed?: boolean;
  aborted?: boolean;
  truncated?: boolean;
}

export type TerminalEvent =
  | TerminalStartEvent
  | TerminalCwdEvent
  | TerminalOutputEvent
  | TerminalNoticeEvent
  | TerminalErrorEvent
  | TerminalExitEvent;

export interface TerminalKillResponse {
  ok: boolean;
}
