import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowUpFromLine,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudCheck,
  Copy,
  GitCommitHorizontal,
  Link2,
  RefreshCw,
  ShieldAlert,
  Undo2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type {
  CommitDetail,
  CommitPushState,
  CommitSummary,
  DiffPayload,
  RemoteVerifyResult,
  RepoStatusSummary,
  UncommitResponse,
} from '../../shared/types.ts';
import { api } from '../api.ts';
import {
  MobileDiffViewer,
  getDefaultDiffViewerPreferences,
  type DiffViewerPreferences,
} from './MobileDiffViewer.tsx';
import { CommitTypeBadge, FileStatusBadge, PushStateBadge } from './StatusBadge.tsx';
import { UncommitDialog } from './UncommitDialog.tsx';

export interface CommitCategorySection {
  key: 'unpushed' | 'pushed';
  label: string;
  commits: CommitSummary[];
}

export const COMMIT_CATEGORY_LABELS: Record<'unpushed' | 'pushed', string> = {
  unpushed: 'Unpushed (Local Committed)',
  pushed: 'Pushed',
};

// Splits commits into display sections: unpushed (committed) first, then pushed
// (including remote-only commits). Empty sections are omitted, order is preserved
// within each section, and the input array is never mutated.
export function groupCommitsByCategory(commits: CommitSummary[]): CommitCategorySection[] {
  const unpushed: CommitSummary[] = [];
  const pushed: CommitSummary[] = [];
  for (const commit of commits) {
    if (commit.pushState === 'unpushed') {
      unpushed.push(commit);
    } else {
      pushed.push(commit);
    }
  }
  const sections: CommitCategorySection[] = [];
  if (unpushed.length > 0) {
    sections.push({ key: 'unpushed', label: COMMIT_CATEGORY_LABELS.unpushed, commits: unpushed });
  }
  if (pushed.length > 0) {
    sections.push({ key: 'pushed', label: COMMIT_CATEGORY_LABELS.pushed, commits: pushed });
  }
  return sections;
}

export interface CommitDetailPanelProps {
  selectedCommitSha: string;
  commitDetail: CommitDetail | null;
  detailLoading: boolean;
  detailError?: string | null;
  selectedFilePath: string | null;
  diff: DiffPayload | null;
  diffLoading: boolean;
  diffError: string | null;
  contextLines: number;
  diffPreferences?: DiffViewerPreferences;
  isDesktop: boolean;
  descriptionExpanded?: boolean;
  onToggleDescription?: () => void;
  onBackToCommits: () => void;
  onSelectFile: (filePath: string) => void;
  onCollapseFile: () => void;
  onStepFile: (filePath: string) => void;
  onChangeContextLines: (next: number) => void;
  onChangePreferences?: (next: DiffViewerPreferences) => void;
  onRequestUncommit?: (sha: string) => void;
  registerFileButtonRef?: (filePath: string, el: HTMLButtonElement | null) => void;
  filesPaneRef?: RefObject<HTMLDivElement | null>;
  diffPaneRef?: RefObject<HTMLDivElement | null>;
}

function splitFilePath(filePath: string): { fileName: string; directory: string | null } {
  const lastSlash = filePath.lastIndexOf('/');
  if (lastSlash === -1) {
    return { fileName: filePath, directory: null };
  }
  return {
    fileName: filePath.slice(lastSlash + 1),
    directory: filePath.slice(0, lastSlash),
  };
}

export function CommitDetailPanel({
  selectedCommitSha,
  commitDetail,
  detailLoading,
  detailError = null,
  selectedFilePath,
  diff,
  diffLoading,
  diffError,
  contextLines,
  diffPreferences,
  isDesktop,
  descriptionExpanded,
  onToggleDescription,
  onBackToCommits,
  onSelectFile,
  onCollapseFile,
  onStepFile,
  onChangeContextLines,
  onChangePreferences,
  onRequestUncommit,
  registerFileButtonRef,
  filesPaneRef,
  diffPaneRef,
}: CommitDetailPanelProps) {
  const [localDescriptionExpanded, setLocalDescriptionExpanded] = useState(false);
  const [copiedSha, setCopiedSha] = useState(false);

  useEffect(() => {
    setLocalDescriptionExpanded(false);
    setCopiedSha(false);
  }, [selectedCommitSha]);

  const isDescriptionExpanded = descriptionExpanded ?? localDescriptionExpanded;
  const handleToggleDescription =
    onToggleDescription ?? (() => setLocalDescriptionExpanded((prev) => !prev));
  const commitBody = commitDetail?.commit.body.trim() ?? '';

  const selectedFileIndex = useMemo(() => {
    if (!commitDetail || !selectedFilePath) return -1;
    return commitDetail.files.findIndex((f) => f.path === selectedFilePath);
  }, [commitDetail, selectedFilePath]);

  const commitDiffTotals = useMemo(() => {
    if (!commitDetail) {
      return { additions: 0, deletions: 0, hasTextStats: false };
    }
    let additions = 0;
    let deletions = 0;
    let hasTextStats = false;
    for (const file of commitDetail.files) {
      if (!file.isBinary) {
        hasTextStats = true;
        additions += file.additions;
        deletions += file.deletions;
      }
    }
    return { additions, deletions, hasTextStats };
  }, [commitDetail]);

  const handleCopySha = async () => {
    if (!commitDetail) return;
    try {
      await navigator.clipboard.writeText(commitDetail.commit.sha);
      setCopiedSha(true);
      setTimeout(() => setCopiedSha(false), 1200);
    } catch {
      // Ignore clipboard failures on insecure origins
    }
  };

  // Mobile Drilldown Level 3: Diff of a specific file inside a commit
  const showMobileFileDiff = !isDesktop && Boolean(selectedFilePath);

  const renderDiffViewer = () => (
    <MobileDiffViewer
      diff={selectedFilePath ? diff : null}
      loading={Boolean(selectedFilePath) && diffLoading}
      error={selectedFilePath ? diffError : null}
      contextLines={contextLines}
      onChangeContextLines={onChangeContextLines}
      sectionLabel={`Commit ${selectedCommitSha.slice(0, 7)}`}
      inline={false}
      // Desktop diff pane scrolls independently, so pin the diff toolbar to that pane's top edge
      stickyHeaderTopClassName="top-[52px] lg:top-0"
      preferences={diffPreferences}
      onChangePreferences={onChangePreferences}
      onBack={isDesktop ? undefined : onCollapseFile}
      emptyTitle={
        commitDetail && commitDetail.files.length === 0
          ? 'No changed files in this commit'
          : undefined
      }
      emptyDescription={
        commitDetail && commitDetail.files.length === 0
          ? 'This commit does not modify any tracked files.'
          : 'Select a file from the changed files list to inspect its diff alongside.'
      }
      filePositionLabel={
        commitDetail && selectedFileIndex >= 0
          ? `${selectedFileIndex + 1} / ${commitDetail.files.length}`
          : undefined
      }
      onPrevFile={
        commitDetail && selectedFileIndex > 0
          ? () => onStepFile(commitDetail.files[selectedFileIndex - 1].path)
          : undefined
      }
      onNextFile={
        commitDetail &&
        selectedFileIndex >= 0 &&
        selectedFileIndex < commitDetail.files.length - 1
          ? () => onStepFile(commitDetail.files[selectedFileIndex + 1].path)
          : undefined
      }
    />
  );

  if (detailLoading && !commitDetail) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-[#30363d] bg-[#161b22] p-8 text-center text-sm text-[#8b949e] lg:rounded-none lg:border-0 lg:bg-transparent">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
        <p className="mt-3">Loading commit details...</p>
      </div>
    );
  }

  if (detailError && !commitDetail) {
    return (
      <div className="rounded-2xl border border-rose-500/40 bg-rose-500/10 p-5 text-sm text-rose-200 lg:m-4">
        <button
          type="button"
          onClick={onBackToCommits}
          className="mb-3 inline-flex items-center gap-1.5 rounded-lg bg-[#21262d] px-3 py-1.5 text-xs font-medium text-[#e6edf3] lg:hidden"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to commits
        </button>
        <p>{detailError}</p>
      </div>
    );
  }

  if (!commitDetail) {
    return null;
  }

  const changedFilesLabel = `${commitDetail.files.length} changed ${
    commitDetail.files.length === 1 ? 'file' : 'files'
  }`;

  return (
    <>
      <div
        className={`${
          showMobileFileDiff ? 'hidden lg:flex' : 'flex'
        } min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-[#30363d] bg-[#161b22] lg:rounded-none lg:border-0 lg:bg-transparent`}
      >
        {/* Top Commit Header (subject, bounded scrollable description, author/SHA + aggregate stats) */}
        <div className="shrink-0 border-b border-[#30363d] bg-[#161b22] p-3.5 lg:px-3.5 lg:py-2">
          <div className="flex items-start gap-2.5">
            <button
              type="button"
              onClick={onBackToCommits}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[#30363d] bg-[#21262d] text-[#e6edf3] lg:hidden"
              aria-label="Back to commits"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h3 className="min-w-0 flex-1 text-base font-semibold leading-snug text-[#e6edf3] lg:text-[14px]">
                  {commitDetail.commit.subject}
                </h3>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <PushStateBadge
                    state={commitDetail.commit.pushState}
                    remoteRef={commitDetail.commit.pushedToRefs[0]}
                  />
                  <CommitTypeBadge subject={commitDetail.commit.subject} />
                  {onRequestUncommit && commitDetail.commit.pushState !== 'remote_only' && (
                    <button
                      type="button"
                      onClick={() => onRequestUncommit(commitDetail.commit.sha)}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/20"
                      title={
                        commitDetail.commit.pushState === 'pushed'
                          ? 'Move this already-pushed commit and newer local commits back to the working tree'
                          : 'Move this commit and newer local commits back to the working tree'
                      }
                    >
                      <Undo2 className="h-3 w-3" />
                      Uncommit
                    </button>
                  )}
                </div>
              </div>

              {commitBody && isDescriptionExpanded && (
                <pre className="pane-scroll mt-1.5 max-h-16 overflow-y-auto whitespace-pre-wrap rounded-lg border border-[#30363d]/80 bg-[#0d1117] px-2.5 py-1.5 font-sans text-xs leading-relaxed text-[#c9d1d9]">
                  {commitBody}
                </pre>
              )}

              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[#8b949e]">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium text-[#c9d1d9]">
                    {commitDetail.commit.authorName}
                  </span>
                  <span>·</span>
                  <span title={new Date(commitDetail.commit.authoredAt).toLocaleString()}>
                    {commitDetail.commit.relativeDate}
                  </span>
                  <span>·</span>
                  <button
                    type="button"
                    onClick={() => void handleCopySha()}
                    className="inline-flex items-center gap-1 rounded-md border border-[#30363d] bg-[#0d1117] px-1.5 py-0.5 font-mono text-[11px] text-[#c9d1d9] hover:border-[#484f58]"
                    title={`Copy full SHA (${commitDetail.commit.sha})`}
                  >
                    <span>{commitDetail.commit.shortSha}</span>
                    {copiedSha ? (
                      <Check className="h-3 w-3 text-emerald-400" />
                    ) : (
                      <Copy className="h-3 w-3 text-[#6e7681]" />
                    )}
                  </button>
                  {commitBody && (
                    <button
                      type="button"
                      aria-expanded={isDescriptionExpanded}
                      onClick={handleToggleDescription}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                        isDescriptionExpanded
                          ? 'border-sky-500/45 bg-sky-500/10 text-sky-300'
                          : 'border-[#30363d] bg-[#0d1117] text-[#8b949e] hover:border-[#484f58] hover:text-[#e6edf3]'
                      }`}
                    >
                      {isDescriptionExpanded ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                      {isDescriptionExpanded ? 'Hide description' : 'Description'}
                    </button>
                  )}
                </div>

                {commitDiffTotals.hasTextStats && (
                  <div
                    className="flex shrink-0 items-center gap-1.5 font-mono text-xs font-semibold"
                    title="Total additions and deletions across all changed files in this commit"
                  >
                    <span className="text-emerald-400">+{commitDiffTotals.additions}</span>
                    <span className="text-rose-400">-{commitDiffTotals.deletions}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Bottom Split: Changed Files List (left) alongside Code Changes Diff Viewer (right) */}
        <div className="lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[215px_minmax(0,1fr)] lg:grid-rows-1 lg:overflow-hidden xl:grid-cols-[240px_minmax(0,1fr)] 2xl:grid-cols-[280px_minmax(0,1fr)]">
          {/* Pane 2: Changed Files List (independent vertical scroller on desktop) */}
          <div className="flex min-h-0 flex-col lg:border-r lg:border-[#30363d] lg:bg-[#161b22]/35">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#30363d]/70 bg-[#161b22]/80 px-4 py-2 lg:border-[#30363d] lg:px-3 lg:py-1.5">
              <span className="text-xs font-semibold text-[#c9d1d9]">{changedFilesLabel}</span>
              {commitDiffTotals.hasTextStats && (
                <span
                  className="flex shrink-0 items-center gap-1 font-mono text-[11px] font-semibold"
                  title="Total additions and deletions across all changed files in this commit"
                >
                  <span className="text-emerald-400">+{commitDiffTotals.additions}</span>
                  <span className="text-rose-400">-{commitDiffTotals.deletions}</span>
                </span>
              )}
            </div>

            <div
              ref={filesPaneRef}
              className="pane-scroll min-h-0 flex-1 space-y-1.5 p-3 lg:space-y-0 lg:overflow-y-auto lg:p-0"
            >
              {commitDetail.files.length === 0 ? (
                <p className="px-2 py-4 text-center text-xs text-[#6e7681]">
                  No changed files in this commit.
                </p>
              ) : (
                commitDetail.files.map((file) => {
                  const active = selectedFilePath === file.path;
                  const { fileName, directory } = splitFilePath(file.path);
                  const pathTitle = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
                  const subtitle = file.oldPath
                    ? `${file.oldPath} → ${file.path}`
                    : directory;

                  return (
                    <button
                      key={file.path}
                      ref={(el) => registerFileButtonRef?.(file.path, el)}
                      type="button"
                      title={pathTitle}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => onSelectFile(file.path)}
                      className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition lg:rounded-none lg:border-0 lg:border-b lg:border-[#30363d]/60 lg:px-3 lg:py-2 ${
                        active
                          ? 'border-sky-500/60 bg-sky-500/10 lg:bg-[#1f6feb]/15 lg:shadow-[inset_3px_0_0_#38bdf8]'
                          : 'border-[#30363d]/80 bg-[#0d1117] hover:border-[#484f58] lg:bg-transparent lg:hover:border-[#30363d]/60 lg:hover:bg-[#161b22]/80'
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <FileStatusBadge status={file.status} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-xs font-medium text-[#e6edf3]">
                            {fileName}
                          </div>
                          {subtitle && (
                            <div className="truncate font-mono text-[10px] text-[#6e7681]">
                              {subtitle}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                        {!file.isBinary ? (
                          <>
                            <span className="text-emerald-400">+{file.additions}</span>
                            <span className="text-rose-400">-{file.deletions}</span>
                          </>
                        ) : (
                          <span className="text-[#8b949e]">BIN</span>
                        )}
                        <ChevronRight className="h-4 w-4 text-[#484f58] lg:hidden" />
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Pane 3: Code Changes Diff Viewer (independent vertical & horizontal scroller on desktop) */}
          {!showMobileFileDiff && (
            <div
              ref={diffPaneRef}
              className="pane-scroll hidden min-w-0 bg-[#0d1117] lg:block lg:min-h-0 lg:overflow-y-auto lg:px-2 lg:pb-2"
            >
              <div className="lg:pt-2">{renderDiffViewer()}</div>
            </div>
          )}
        </div>
      </div>

      {/* Mobile Commit File Diff (Drilldown Level 3) */}
      {showMobileFileDiff && <div>{renderDiffViewer()}</div>}
    </>
  );
}

interface HistoryTabProps {
  repoId: string;
  status: RepoStatusSummary;
  refreshTick: number;
  onStatusUpdated: (status: RepoStatusSummary) => void;
  onOpenChanges?: () => void;
  onOpenBranches?: () => void;
}

export function HistoryTab({
  repoId,
  status,
  refreshTick,
  onStatusUpdated,
  onOpenChanges,
  onOpenBranches,
}: HistoryTabProps) {
  const [commits, setCommits] = useState<CommitSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | CommitPushState>('all');
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : false,
  );

  const [selectedCommitSha, setSelectedCommitSha] = useState<string | null>(null);
  const [commitDetail, setCommitDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [diff, setDiff] = useState<DiffPayload | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [contextLines, setContextLines] = useState(3);
  const [diffPreferences, setDiffPreferences] = useState<DiffViewerPreferences>(() =>
    getDefaultDiffViewerPreferences('unified'),
  );

  const [verifyResult, setVerifyResult] = useState<RemoteVerifyResult | null>(null);
  const [remoteBusy, setRemoteBusy] = useState<'verify' | 'fetch' | 'pull' | 'push' | null>(null);
  const [remoteFeedback, setRemoteFeedback] = useState<string | null>(null);
  const [confirmPush, setConfirmPush] = useState(false);
  const [uncommitSha, setUncommitSha] = useState<string | null>(null);
  const [uncommitFeedback, setUncommitFeedback] = useState<string | null>(null);

  const diffCacheRef = useRef<Map<string, DiffPayload>>(new Map());
  const fileRowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const commitsPaneRef = useRef<HTMLDivElement | null>(null);
  const filesPaneRef = useRef<HTMLDivElement | null>(null);
  const diffPaneRef = useRef<HTMLDivElement | null>(null);
  const pendingFileRevealRef = useRef<string | null>(null);
  const isDesktopRef = useRef(isDesktop);
  isDesktopRef.current = isDesktop;

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const sync = () => setIsDesktop(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  // Reset changed-files and code-diff scroll positions independently when switching commits
  useLayoutEffect(() => {
    filesPaneRef.current?.scrollTo({ top: 0 });
    diffPaneRef.current?.scrollTo({ top: 0 });
  }, [selectedCommitSha]);

  const loadCommits = async (offset = 0, append = false) => {
    setLoading(true);
    try {
      const res = await api.getCommits(repoId, 40, offset);
      setCommits((prev) => (append ? [...prev, ...res.commits] : res.commits));
      setHasMore(res.hasMore);
    } catch (err) {
      setRemoteFeedback(err instanceof Error ? err.message : 'Failed to load history');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    diffCacheRef.current.clear();
    pendingFileRevealRef.current = null;
    commitsPaneRef.current?.scrollTo({ top: 0 });
    setSelectedCommitSha(null);
    setCommitDetail(null);
    setDetailLoading(false);
    setDetailError(null);
    setSelectedFilePath(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
    setVerifyResult(null);
    setUncommitSha(null);
    setUncommitFeedback(null);
  }, [repoId]);

  useEffect(() => {
    void loadCommits(0, false);
  }, [repoId, refreshTick]);

  const counts = useMemo(() => {
    return {
      all: commits.length,
      pushed: commits.filter((c) => c.pushState === 'pushed').length,
      unpushed: commits.filter((c) => c.pushState === 'unpushed').length,
      remote_only: commits.filter((c) => c.pushState === 'remote_only').length,
    };
  }, [commits]);

  const filteredCommits = useMemo(() => {
    if (filter === 'all') return commits;
    return commits.filter((c) => c.pushState === filter);
  }, [commits, filter]);

  // Sections shown in the list (Unpushed first, then Pushed), respecting the active filter chip.
  const commitSections = useMemo(() => groupCommitsByCategory(filteredCommits), [filteredCommits]);

  // First commit in displayed (grouped) order — drives desktop default selection.
  const displayedCommits = useMemo(
    () => commitSections.flatMap((section) => section.commits),
    [commitSections],
  );

  // On desktop, mirror GitHub Desktop by keeping a valid commit selected immediately
  useEffect(() => {
    if (!isDesktop || loading) return;
    if (displayedCommits.length === 0) {
      if (selectedCommitSha !== null) {
        setSelectedCommitSha(null);
      }
      return;
    }
    if (!selectedCommitSha || !displayedCommits.some((c) => c.sha === selectedCommitSha)) {
      setSelectedCommitSha(displayedCommits[0].sha);
    }
  }, [isDesktop, loading, displayedCommits, selectedCommitSha]);

  useEffect(() => {
    if (!selectedCommitSha) {
      setCommitDetail(null);
      setDetailLoading(false);
      setDetailError(null);
      setSelectedFilePath(null);
      setDiff(null);
      setDiffError(null);
      setDiffLoading(false);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    setSelectedFilePath(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
    api
      .getCommitDetail(repoId, selectedCommitSha)
      .then((res) => {
        if (!cancelled) {
          setCommitDetail(res);
          if (res.files.length > 0 && isDesktopRef.current) {
            setSelectedFilePath(res.files[0].path);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setCommitDetail(null);
          setDetailError(err instanceof Error ? err.message : 'Failed to load commit details');
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoId, selectedCommitSha]);

  // Ensure resizing into desktop populates the side-by-side diff pane with the first file
  useEffect(() => {
    if (isDesktop && commitDetail && !selectedFilePath && commitDetail.files.length > 0) {
      setSelectedFilePath(commitDetail.files[0].path);
    }
  }, [isDesktop, commitDetail, selectedFilePath]);

  const commitFilesRef = useRef(commitDetail?.files ?? []);
  commitFilesRef.current = commitDetail?.files ?? [];

  useEffect(() => {
    if (!selectedCommitSha || !selectedFilePath) {
      setDiff(null);
      setDiffError(null);
      setDiffLoading(false);
      return;
    }
    let cancelled = false;
    const cacheKey = `${repoId}:${selectedCommitSha}:${selectedFilePath}:${contextLines}`;
    const cached = diffCacheRef.current.get(cacheKey);
    if (cached) {
      setDiff(cached);
      setDiffError(null);
      setDiffLoading(false);
      return;
    }

    setDiff(null);
    setDiffLoading(true);
    setDiffError(null);
    api
      .getCommitFileDiff(repoId, selectedCommitSha, selectedFilePath, contextLines)
      .then((res) => {
        if (cancelled) return;
        if (diffCacheRef.current.size > 40) {
          const firstKey = diffCacheRef.current.keys().next().value;
          if (firstKey) diffCacheRef.current.delete(firstKey);
        }
        diffCacheRef.current.set(cacheKey, res);
        setDiff(res);

        // Quietly prefetch adjacent next file for instant file-list/step transitions
        const files = commitFilesRef.current;
        const idx = files.findIndex((f) => f.path === selectedFilePath);
        const nextFile = idx >= 0 ? files[idx + 1] : undefined;
        if (nextFile) {
          const nextKey = `${repoId}:${selectedCommitSha}:${nextFile.path}:${contextLines}`;
          if (!diffCacheRef.current.has(nextKey)) {
            void api
              .getCommitFileDiff(repoId, selectedCommitSha, nextFile.path, contextLines)
              .then((nextRes) => {
                if (!cancelled) diffCacheRef.current.set(nextKey, nextRes);
              })
              .catch(() => {});
          }
        }
      })
      .catch((err) => {
        if (!cancelled) setDiffError(err instanceof Error ? err.message : 'Failed to load commit diff');
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoId, selectedCommitSha, selectedFilePath, contextLines]);

  const registerFileButtonRef = useCallback((filePath: string, el: HTMLButtonElement | null) => {
    if (el) {
      fileRowRefs.current.set(filePath, el);
    } else {
      fileRowRefs.current.delete(filePath);
    }
  }, []);

  // Reset code diff scroll to top when switching files, and reveal stepped file only inside its own pane
  useLayoutEffect(() => {
    diffPaneRef.current?.scrollTo({ top: 0 });
    const pendingPath = pendingFileRevealRef.current;
    if (!pendingPath || !isDesktop || selectedFilePath !== pendingPath) return;
    pendingFileRevealRef.current = null;

    const pane = filesPaneRef.current;
    const btn = fileRowRefs.current.get(pendingPath);
    if (!pane || !btn) return;

    const paneRect = pane.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    if (btnRect.top < paneRect.top) {
      pane.scrollBy({ top: btnRect.top - paneRect.top - 8, behavior: 'smooth' });
    } else if (btnRect.bottom > paneRect.bottom) {
      pane.scrollBy({ top: btnRect.bottom - paneRect.bottom + 8, behavior: 'smooth' });
    }
  }, [selectedFilePath, isDesktop]);

  const handleSelectFileRow = (filePath: string) => {
    pendingFileRevealRef.current = null;
    setSelectedFilePath(filePath);
  };

  const handleStepFile = (filePath: string) => {
    if (isDesktop) {
      pendingFileRevealRef.current = filePath;
    }
    setSelectedFilePath(filePath);
  };

  const handleCollapseFile = () => {
    pendingFileRevealRef.current = null;
    setSelectedFilePath(null);
    setDiff(null);
  };

  const handleVerifyLive = async () => {
    setRemoteBusy('verify');
    setRemoteFeedback(null);
    try {
      const res = await api.verifyRemote(repoId);
      setVerifyResult(res);
    } catch (err) {
      setRemoteFeedback(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setRemoteBusy(null);
    }
  };

  const handleFetch = async () => {
    setRemoteBusy('fetch');
    setRemoteFeedback(null);
    try {
      const res = await api.fetchRemote(repoId);
      onStatusUpdated(res.status);
      setRemoteFeedback(res.output);
      await loadCommits(0, false);
      const verified = await api.verifyRemote(repoId);
      setVerifyResult(verified);
    } catch (err) {
      setRemoteFeedback(err instanceof Error ? err.message : 'Fetch failed');
    } finally {
      setRemoteBusy(null);
    }
  };

  const handlePull = async () => {
    setRemoteBusy('pull');
    setRemoteFeedback(null);
    try {
      const res = await api.pullRemote(repoId);
      onStatusUpdated(res.status);
      setRemoteFeedback(res.output);
      await loadCommits(0, false);
    } catch (err) {
      setRemoteFeedback(err instanceof Error ? err.message : 'Pull failed');
    } finally {
      setRemoteBusy(null);
    }
  };

  const handlePush = async () => {
    setConfirmPush(false);
    setRemoteBusy('push');
    setRemoteFeedback(null);
    try {
      const res = await api.pushRemote(repoId, !status.upstream);
      onStatusUpdated(res.status);
      setRemoteFeedback(res.output);
      await loadCommits(0, false);
      const verified = await api.verifyRemote(repoId);
      setVerifyResult(verified);
    } catch (err) {
      setRemoteFeedback(err instanceof Error ? err.message : 'Push failed');
    } finally {
      setRemoteBusy(null);
    }
  };

  const handleUncommitted = (res: UncommitResponse) => {
    setUncommitSha(null);
    setUncommitFeedback(
      `Uncommitted ${res.affectedCount} commit${res.affectedCount === 1 ? '' : 's'} from ${res.shortSha}. ` +
        `No file content was lost — changes are ${res.mode === 'soft' ? 'staged' : 'left unstaged'} for review.`,
    );
    diffCacheRef.current.clear();
    pendingFileRevealRef.current = null;
    onStatusUpdated(res.status);
    setSelectedCommitSha(null);
    setSelectedFilePath(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
    void loadCommits(0, false);
  };

  const verifyVerdictStyle = (verdict: RemoteVerifyResult['verdict']) => {
    switch (verdict) {
      case 'synced':
        return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200';
      case 'ahead_unpushed':
      case 'no_remote_branch':
      case 'no_upstream':
        return 'border-amber-500/40 bg-amber-500/10 text-amber-200';
      case 'stale_local_cache':
      case 'behind_remote':
        return 'border-sky-500/40 bg-sky-500/10 text-sky-200';
      default:
        return 'border-rose-500/40 bg-rose-500/10 text-rose-200';
    }
  };

  // Desktop height = viewport - app header (52px + 1px border + safe-area) - main top padding (0.625rem)
  return (
    <div className="space-y-4 pb-24 lg:flex lg:h-[calc(100dvh_-_53px_-_0.625rem_-_env(safe-area-inset-top))] lg:flex-col lg:gap-2 lg:space-y-0 lg:pb-2">
      {/* Remote Sync & Live Verification Bar (compact single-row toolbar on desktop) */}
      <div
        className={`${
          selectedCommitSha ? 'hidden lg:block' : 'block'
        } shrink-0 rounded-2xl border border-[#30363d] bg-[#161b22] p-3 lg:rounded-xl lg:px-3.5 lg:py-1.5`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#8b949e]">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[#8b949e]">
              Remote Push Verification
            </span>
            {status.upstream ? (
              <span className="rounded-full bg-[#21262d] px-2 py-0.5 font-mono text-[11px] text-sky-300">
                {status.upstream}
              </span>
            ) : (
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">
                No upstream set
              </span>
            )}
            <span className="hidden text-[#30363d] sm:inline">|</span>
            <span>
              Branch: <strong className="font-mono text-[#e6edf3]">{status.branch}</strong>
            </span>
            {status.ahead > 0 && (
              <span className="font-medium text-amber-300">↑ {status.ahead} unpushed</span>
            )}
            {status.behind > 0 && (
              <span className="font-medium text-sky-300">↓ {status.behind} behind</span>
            )}
            {status.upstream && status.ahead === 0 && status.behind === 0 && (
              <span className="font-medium text-emerald-400">Up to date locally</span>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {!status.hasRemote && onOpenBranches && (
              <button
                type="button"
                onClick={onOpenBranches}
                className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/40 bg-amber-500/15 px-2.5 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25 lg:rounded-lg lg:py-1"
              >
                <Link2 className="h-3.5 w-3.5" />
                Add Upstream Remote
              </button>
            )}
            <button
              type="button"
              disabled={!status.hasRemote || remoteBusy !== null}
              onClick={() => void handleVerifyLive()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-45 lg:rounded-lg lg:py-1"
            >
              <CloudCheck className={`h-3.5 w-3.5 ${remoteBusy === 'verify' ? 'animate-pulse' : ''}`} />
              {remoteBusy === 'verify' ? 'Verifying...' : 'Verify Live'}
            </button>

            <button
              type="button"
              disabled={!status.hasRemote || remoteBusy !== null}
              onClick={() => void handleFetch()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs font-medium text-[#e6edf3] hover:bg-[#30363d] disabled:opacity-45 lg:rounded-lg lg:py-1"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${remoteBusy === 'fetch' ? 'animate-spin' : ''}`} />
              Fetch
            </button>

            {status.behind > 0 && (
              <button
                type="button"
                disabled={remoteBusy !== null}
                onClick={() => void handlePull()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-45 lg:rounded-lg lg:py-1"
              >
                <ArrowDownToLine className="h-3.5 w-3.5" />
                Pull ({status.behind})
              </button>
            )}

            {(status.ahead > 0 || (!status.upstream && status.hasRemote && status.headSha)) && (
              <button
                type="button"
                disabled={remoteBusy !== null}
                onClick={() => setConfirmPush(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-45 lg:rounded-lg lg:py-1"
              >
                <ArrowUpFromLine className="h-3.5 w-3.5" />
                Push {status.ahead > 0 ? `(${status.ahead})` : ''}
              </button>
            )}
          </div>
        </div>

        {verifyResult && (
          <div className={`mt-2 rounded-xl border p-2.5 text-xs ${verifyVerdictStyle(verifyResult.verdict)}`}>
            <div className="flex items-start gap-2">
              {verifyResult.verdict === 'synced' ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              ) : (
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              )}
              <div className="min-w-0 flex-1">
                <p className="font-medium">{verifyResult.message}</p>
                <div className="mt-0.5 flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-[11px] opacity-85">
                  <span>HEAD: {verifyResult.localHeadSha?.slice(0, 7) ?? 'none'}</span>
                  <span>Server: {verifyResult.remoteLiveSha?.slice(0, 7) ?? 'missing'}</span>
                  <span>Checked: {new Date(verifyResult.checkedAt).toLocaleTimeString()}</span>
                </div>
              </div>
              <button
                type="button"
                aria-label="Dismiss verification result"
                onClick={() => setVerifyResult(null)}
                className="rounded-md p-0.5 opacity-75 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {remoteFeedback && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-[#0d1117] px-3 py-1.5 font-mono text-[11px] text-[#8b949e]">
            <p className="min-w-0 flex-1 truncate" title={remoteFeedback}>
              {remoteFeedback}
            </p>
            <button
              type="button"
              aria-label="Dismiss remote output"
              onClick={() => setRemoteFeedback(null)}
              className="shrink-0 rounded p-0.5 text-[#6e7681] hover:text-[#e6edf3]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
      </div>

      {uncommitFeedback && (
        <div className="shrink-0 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="leading-relaxed">{uncommitFeedback}</p>
            <div className="flex shrink-0 items-center gap-1.5">
              {onOpenChanges && (
                <button
                  type="button"
                  onClick={onOpenChanges}
                  className="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-500"
                >
                  Review in Changes
                </button>
              )}
              <button
                type="button"
                onClick={() => setUncommitFeedback(null)}
                className="rounded-lg border border-rose-500/30 px-2 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/15"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Desktop: GitHub Desktop 3-pane workspace with independent scrollbars for commits, changed files, and code diff */}
      <div className="grid grid-cols-1 gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[245px_minmax(0,1fr)] lg:grid-rows-1 lg:gap-0 lg:overflow-hidden lg:rounded-xl lg:border lg:border-[#30363d] lg:bg-[#0d1117] xl:grid-cols-[270px_minmax(0,1fr)] 2xl:grid-cols-[310px_minmax(0,1fr)]">
        {/* Pane 1: Commit List */}
        <div
          className={`${
            selectedCommitSha ? 'hidden lg:flex' : 'flex'
          } min-h-0 flex-col lg:border-r lg:border-[#30363d] lg:bg-[#161b22]/45`}
        >
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 pb-3 lg:border-b lg:border-[#30363d] lg:bg-[#161b22] lg:px-2.5 lg:py-2">
            {(
              [
                ['all', `All (${counts.all})`],
                ['pushed', `Pushed (${counts.pushed})`],
                ['unpushed', `Unpushed (${counts.unpushed})`],
                ...(counts.remote_only > 0
                  ? [['remote_only', `Remote (${counts.remote_only})`]]
                  : []),
              ] as Array<['all' | CommitPushState, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition lg:px-2.5 lg:py-1 lg:text-[11px] ${
                  filter === key
                    ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                    : 'bg-[#161b22] text-[#8b949e] hover:text-[#e6edf3] lg:bg-[#21262d]/80'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div
            ref={commitsPaneRef}
            className="pane-scroll min-h-0 flex-1 lg:overflow-y-auto"
          >
            {loading && commits.length === 0 ? (
              <div className="rounded-2xl border border-[#30363d] bg-[#161b22] p-8 text-center text-sm text-[#8b949e] lg:m-3">
                Loading commit history...
              </div>
            ) : displayedCommits.length === 0 ? (
              <div className="rounded-2xl border border-[#30363d] bg-[#161b22] p-8 text-center text-sm text-[#8b949e] lg:m-3">
                No commits matching this filter.
              </div>
            ) : (
              <div className="space-y-2 lg:space-y-0">
                {commitSections.map((section) => (
                  <section key={section.key} aria-label={section.label} className="space-y-2 lg:space-y-0">
                    <div className="flex items-center gap-2 px-1 pt-1 lg:border-b lg:border-[#30363d]/70 lg:bg-[#161b22] lg:px-3.5 lg:py-2">
                      <h4 className="text-[11px] font-semibold uppercase tracking-wider text-[#8b949e]">
                        {section.label} ({section.commits.length})
                      </h4>
                    </div>
                    {section.commits.map((commit) => {
                      const isSelected = commit.sha === selectedCommitSha;
                      return (
                        <button
                          key={commit.sha}
                          type="button"
                          aria-current={isSelected ? 'true' : undefined}
                          onClick={() => setSelectedCommitSha(commit.sha)}
                          className={`w-full rounded-2xl border p-3.5 text-left transition lg:rounded-none lg:border-0 lg:border-b lg:border-[#30363d]/70 lg:px-3.5 lg:py-2.5 ${
                            isSelected
                              ? 'border-sky-500/60 bg-sky-500/10 lg:bg-[#1f6feb]/15 lg:shadow-[inset_3px_0_0_#38bdf8]'
                              : 'border-[#30363d] bg-[#161b22] hover:border-[#484f58] lg:bg-transparent lg:hover:bg-[#161b22]/80'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="mb-1 flex flex-wrap items-center gap-1.5">
                                <PushStateBadge
                                  state={commit.pushState}
                                  remoteRef={commit.pushedToRefs[0]}
                                />
                                <CommitTypeBadge subject={commit.subject} />
                                <span className="font-mono text-[11px] text-[#6e7681]">
                                  {commit.shortSha}
                                </span>
                              </div>
                              <div className="line-clamp-2 text-sm font-medium text-[#e6edf3] lg:text-[13px]">
                                {commit.subject}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[#8b949e]">
                                <span>{commit.authorName}</span>
                                <span>·</span>
                                <span>{commit.relativeDate}</span>
                              </div>
                            </div>
                            <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-[#484f58] lg:hidden" />
                          </div>
                        </button>
                      );
                    })}
                  </section>
                ))}

                {hasMore && (
                  <div className="pt-1 lg:p-2.5">
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => void loadCommits(commits.length, true)}
                      className="w-full rounded-xl border border-[#30363d] bg-[#161b22] py-2.5 text-xs font-medium text-[#e6edf3] hover:bg-[#21262d]"
                    >
                      {loading ? 'Loading...' : 'Load older commits'}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right Area: Commit Header + Side-by-Side Changed Files & Code Changes Diff */}
        <div
          className={`min-h-0 min-w-0 flex-col ${
            selectedCommitSha ? 'flex' : 'hidden lg:flex'
          } lg:overflow-hidden lg:bg-[#0d1117]`}
        >
          {!selectedCommitSha ? (
            <div className="hidden flex-1 flex-col items-center justify-center p-8 text-center lg:flex">
              <GitCommitHorizontal className="h-10 w-10 text-[#484f58]" />
              <h3 className="mt-3 text-sm font-medium text-[#e6edf3]">Select a commit</h3>
              <p className="mt-1 max-w-xs text-xs text-[#8b949e]">
                Inspect pushed or local unpushed commits, browse changed files, and view code diffs side by side.
              </p>
            </div>
          ) : (
            <CommitDetailPanel
              selectedCommitSha={selectedCommitSha}
              commitDetail={commitDetail}
              detailLoading={detailLoading}
              detailError={detailError}
              selectedFilePath={selectedFilePath}
              diff={diff}
              diffLoading={diffLoading}
              diffError={diffError}
              contextLines={contextLines}
              diffPreferences={diffPreferences}
              isDesktop={isDesktop}
              onBackToCommits={() => {
                pendingFileRevealRef.current = null;
                setSelectedCommitSha(null);
                setSelectedFilePath(null);
                setDiff(null);
              }}
              onSelectFile={handleSelectFileRow}
              onCollapseFile={handleCollapseFile}
              onStepFile={handleStepFile}
              onChangeContextLines={setContextLines}
              onChangePreferences={setDiffPreferences}
              onRequestUncommit={setUncommitSha}
              registerFileButtonRef={registerFileButtonRef}
              filesPaneRef={filesPaneRef}
              diffPaneRef={diffPaneRef}
            />
          )}
        </div>
      </div>

      {uncommitSha && (
        <UncommitDialog
          repoId={repoId}
          sha={uncommitSha}
          onClose={() => setUncommitSha(null)}
          onUncommitted={handleUncommitted}
        />
      )}

      {/* Confirm Push Modal */}
      {confirmPush && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-[#30363d] bg-[#161b22] p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-[#e6edf3]">Push commits to remote?</h3>
            <p className="mt-2 text-xs leading-relaxed text-[#8b949e]">
              Push branch <code className="text-sky-300">{status.branch}</code>{' '}
              {status.upstream ? (
                <>
                  to <code className="text-sky-300">{status.upstream}</code> ({status.ahead} commit(s)).
                </>
              ) : (
                <>and set upstream tracking on remote.</>
              )}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmPush(false)}
                className="rounded-xl border border-[#30363d] bg-[#21262d] px-4 py-2 text-xs font-medium text-[#e6edf3]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handlePush()}
                className="rounded-xl bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500"
              >
                Push Now
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
