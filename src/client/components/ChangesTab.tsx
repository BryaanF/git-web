import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Send,
  Trash2,
  Undo2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  COMMIT_TYPES,
  COMMIT_TYPE_META,
  MAX_COMMIT_SUBJECT_LENGTH,
  formatCommitSubject,
  parseCommitSubject,
  type CommitType,
} from '../../shared/commit-standard.ts';
import type {
  ChangedFile,
  CommitChangedFile,
  DiffPayload,
  FileChangeStatus,
  RepoStatusSummary,
  StashDetail,
  StashEntry,
} from '../../shared/types.ts';
import { api } from '../api.ts';
import { MobileDiffViewer } from './MobileDiffViewer.tsx';
import { FileStatusBadge } from './StatusBadge.tsx';
import { UncommitDialog } from './UncommitDialog.tsx';

interface ChangesTabProps {
  repoId: string;
  status: RepoStatusSummary;
  refreshTick: number;
  onStatusUpdated: (status: RepoStatusSummary) => void;
  onCommitted: () => void;
}

type SelectedTarget =
  | {
      kind: 'working';
      path: string;
      section: 'unstaged' | 'staged' | 'conflicted';
      oldPath?: string;
      isUntracked?: boolean;
    }
  | {
      kind: 'stash';
      stashRef: string;
      path: string;
      oldPath?: string;
    };

export interface WorkingChangeEntry {
  path: string;
  oldPath?: string;
  status: FileChangeStatus;
  section: 'unstaged' | 'staged';
  isUntracked: boolean;
  hasStaged: boolean;
  hasUnstaged: boolean;
  additions?: number;
  deletions?: number;
  isBinary?: boolean;
}

/**
 * Merges Git's `staged` and `unstaged` lists into one unified GitHub Desktop-style
 * `Changes` list against HEAD so a partially-staged file (`MM`, `AM`, `RM`) appears
 * once instead of twice.
 */
export function buildUnifiedWorkingChanges(status: RepoStatusSummary): WorkingChangeEntry[] {
  const byPath = new Map<string, { staged?: ChangedFile; unstaged?: ChangedFile }>();

  for (const file of status.staged) {
    const slot = byPath.get(file.path) ?? {};
    slot.staged = file;
    byPath.set(file.path, slot);
  }
  for (const file of status.unstaged) {
    const slot = byPath.get(file.path) ?? {};
    slot.unstaged = file;
    byPath.set(file.path, slot);
  }

  const entries: WorkingChangeEntry[] = [];
  for (const [filePath, pair] of byPath) {
    const { staged, unstaged } = pair;
    const isUntracked = Boolean(
      unstaged?.isUntracked || (!staged && unstaged?.status === 'untracked'),
    );
    const oldPath = staged?.oldPath ?? unstaged?.oldPath;

    let unifiedStatus: FileChangeStatus;
    if (isUntracked) {
      unifiedStatus = 'untracked';
    } else if (unstaged?.status === 'deleted') {
      unifiedStatus = 'deleted';
    } else if (
      staged &&
      (staged.status === 'added' || staged.status === 'copied' || staged.status === 'renamed')
    ) {
      unifiedStatus = staged.status;
    } else if (unstaged) {
      unifiedStatus = unstaged.status;
    } else {
      unifiedStatus = staged?.status ?? 'modified';
    }

    const statSource = staged ?? unstaged;
    entries.push({
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      status: unifiedStatus,
      section: unstaged ? 'unstaged' : 'staged',
      isUntracked,
      hasStaged: Boolean(staged),
      hasUnstaged: Boolean(unstaged),
      ...(typeof statSource?.additions === 'number' ? { additions: statSource.additions } : {}),
      ...(typeof statSource?.deletions === 'number' ? { deletions: statSource.deletions } : {}),
      ...(statSource?.isBinary !== undefined ? { isBinary: statSource.isBinary } : {}),
    });
  }

  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export const CHANGES_COLLAPSED_STORAGE_KEY = 'gitdock_changes_collapsed_sections';

export type CollapsibleChangeSectionKey = 'changes' | 'stashed';

export interface CollapsedChangeSections {
  changes: boolean;
  stashed: boolean;
}

const DEFAULT_COLLAPSED_SECTIONS: CollapsedChangeSections = {
  changes: false,
  stashed: false,
};

export function readStoredCollapsedSections(): CollapsedChangeSections {
  if (typeof window === 'undefined') return { ...DEFAULT_COLLAPSED_SECTIONS };
  try {
    const storage = window.localStorage;
    if (!storage) return { ...DEFAULT_COLLAPSED_SECTIONS };
    const raw = storage.getItem(CHANGES_COLLAPSED_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_COLLAPSED_SECTIONS };
    const parsed = JSON.parse(raw) as Partial<Record<CollapsibleChangeSectionKey, unknown>> | null;
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_COLLAPSED_SECTIONS };
    }
    return {
      changes: typeof parsed.changes === 'boolean' ? parsed.changes : false,
      stashed: typeof parsed.stashed === 'boolean' ? parsed.stashed : false,
    };
  } catch {
    return { ...DEFAULT_COLLAPSED_SECTIONS };
  }
}

export function writeStoredCollapsedSections(sections: CollapsedChangeSections): void {
  if (typeof window === 'undefined') return;
  try {
    const storage = window.localStorage;
    if (!storage) return;
    storage.setItem(CHANGES_COLLAPSED_STORAGE_KEY, JSON.stringify(sections));
  } catch {
    // Ignore storage write errors (e.g. private browsing quota or disabled storage)
  }
}

interface CollapsibleChangeSectionProps {
  sectionKey: CollapsibleChangeSectionKey;
  title: string;
  count: number;
  collapsed: boolean;
  onToggleCollapse: () => void;
  borderClassName: string;
  dotClassName: string;
  titleClassName: string;
  lineStats?: { additions: number; deletions: number };
  leadingControl?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}

function CollapsibleChangeSection({
  sectionKey,
  title,
  count,
  collapsed,
  onToggleCollapse,
  borderClassName,
  dotClassName,
  titleClassName,
  lineStats,
  leadingControl,
  action,
  children,
}: CollapsibleChangeSectionProps) {
  const contentId = `changes-section-${sectionKey}`;

  return (
    <section className={`rounded-2xl border ${borderClassName} bg-[#161b22] p-3`}>
      <div className={`flex items-center justify-between gap-2 ${collapsed ? '' : 'mb-2.5'}`}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {leadingControl}
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-expanded={!collapsed}
            aria-controls={contentId}
            title={collapsed ? `Expand ${title}` : `Collapse ${title}`}
            className="group flex min-w-0 flex-1 items-center gap-2 rounded-lg py-0.5 text-left transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-500/60"
          >
            {collapsed ? (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#8b949e] transition group-hover:text-[#e6edf3]" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#8b949e] transition group-hover:text-[#e6edf3]" />
            )}
            <span className={`h-2 w-2 shrink-0 rounded-full ${dotClassName}`} />
            <h3 className={`truncate text-xs font-semibold uppercase tracking-wider ${titleClassName}`}>
              {title} ({count})
            </h3>
            {lineStats && (
              <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] font-semibold">
                <span className="text-emerald-400">+{lineStats.additions}</span>
                <span className="text-rose-400">-{lineStats.deletions}</span>
              </span>
            )}
          </button>
        </div>
        {action}
      </div>
      <div id={contentId} hidden={collapsed}>
        {!collapsed && children}
      </div>
    </section>
  );
}

export function ChangesTab({
  repoId,
  status,
  refreshTick,
  onStatusUpdated,
  onCommitted,
}: ChangesTabProps) {
  const [filter, setFilter] = useState<'changes' | 'stashed'>('changes');
  const [selected, setSelected] = useState<SelectedTarget | null>(null);
  const [diff, setDiff] = useState<DiffPayload | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [contextLines, setContextLines] = useState(3);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<CollapsedChangeSections>(
    readStoredCollapsedSections,
  );
  const [excludedPaths, setExcludedPaths] = useState<Set<string>>(() => new Set());

  const [stashes, setStashes] = useState<StashEntry[]>([]);
  const [stashesLoaded, setStashesLoaded] = useState(false);
  const [stashesError, setStashesError] = useState<string | null>(null);
  const [expandedStashRefs, setExpandedStashRefs] = useState<Set<string>>(() => new Set());
  const [stashDetails, setStashDetails] = useState<Record<string, StashDetail>>({});
  const [stashDetailLoading, setStashDetailLoading] = useState<Record<string, boolean>>({});
  const [stashDetailErrors, setStashDetailErrors] = useState<Record<string, string>>({});

  const [stashModalOpen, setStashModalOpen] = useState(false);
  const [stashMessage, setStashMessage] = useState('');
  const [stashIncludeUntracked, setStashIncludeUntracked] = useState(true);
  const [confirmDropStash, setConfirmDropStash] = useState<StashEntry | null>(null);

  const toggleSectionCollapse = (section: CollapsibleChangeSectionKey) => {
    setCollapsedSections((prev) => {
      const next: CollapsedChangeSections = {
        ...prev,
        [section]: !prev[section],
      };
      writeStoredCollapsedSections(next);
      return next;
    });
  };

  const [commitType, setCommitType] = useState<CommitType | 'custom' | null>(null);
  const [commitScope, setCommitScope] = useState('');
  const [commitSummary, setCommitSummary] = useState('');
  const [commitDesc, setCommitDesc] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState<WorkingChangeEntry | null>(null);
  const [confirmDiscardAll, setConfirmDiscardAll] = useState(false);
  const [discardIncludeUntracked, setDiscardIncludeUntracked] = useState(false);
  const [uncommitSha, setUncommitSha] = useState<string | null>(null);

  const diffCacheRef = useRef<Map<string, DiffPayload>>(new Map());
  const loadedTargetKeyRef = useRef<string | null>(null);
  const prevRefreshTickRef = useRef<number>(refreshTick);
  const diffPaneRef = useRef<HTMLDivElement | null>(null);
  const selectAllCheckboxRef = useRef<HTMLInputElement | null>(null);

  const changes = useMemo(() => buildUnifiedWorkingChanges(status), [status]);

  const changeLineStats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    let hasStats = false;
    for (const entry of changes) {
      if (entry.isBinary) continue;
      if (typeof entry.additions === 'number' && typeof entry.deletions === 'number') {
        hasStats = true;
        additions += entry.additions;
        deletions += entry.deletions;
      }
    }
    return hasStats ? { additions, deletions } : undefined;
  }, [changes]);

  const flatWorkingItems = useMemo(() => {
    if (filter === 'stashed') return [];
    const items: Array<{
      path: string;
      section: 'unstaged' | 'staged' | 'conflicted';
      oldPath?: string;
      isUntracked?: boolean;
    }> = [];
    for (const file of status.conflicted) {
      items.push({
        path: file.path,
        section: 'conflicted',
        oldPath: file.oldPath,
      });
    }
    for (const entry of changes) {
      items.push({
        path: entry.path,
        section: entry.section,
        oldPath: entry.oldPath,
        isUntracked: entry.isUntracked,
      });
    }
    return items;
  }, [changes, filter, status.conflicted]);

  const checkedChanges = useMemo(
    () => changes.filter((entry) => !excludedPaths.has(entry.path)),
    [changes, excludedPaths],
  );
  const allChecked = changes.length > 0 && checkedChanges.length === changes.length;
  const someChecked = checkedChanges.length > 0 && checkedChanges.length < changes.length;

  useEffect(() => {
    if (selectAllCheckboxRef.current) {
      selectAllCheckboxRef.current.indeterminate = someChecked;
    }
  }, [someChecked]);

  // Drop stale exclusions once a file is committed, discarded, or stashed
  useEffect(() => {
    const activePaths = new Set(changes.map((entry) => entry.path));
    setExcludedPaths((prev) => {
      if (prev.size === 0) return prev;
      let mutated = false;
      const next = new Set<string>();
      for (const filePath of prev) {
        if (activePaths.has(filePath)) {
          next.add(filePath);
        } else {
          mutated = true;
        }
      }
      return mutated ? next : prev;
    });
  }, [changes]);

  // Clear cache and selection state when repository switches
  useEffect(() => {
    diffCacheRef.current.clear();
    loadedTargetKeyRef.current = null;
    setSelected(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
    setActionError(null);
    setActionNotice(null);
    setExcludedPaths(new Set());
    setConfirmDiscard(null);
    setConfirmDiscardAll(false);
    setUncommitSha(null);
    setStashes([]);
    setStashesLoaded(false);
    setStashesError(null);
    setExpandedStashRefs(new Set());
    setStashDetails({});
    setStashDetailLoading({});
    setStashDetailErrors({});
    setStashModalOpen(false);
    setConfirmDropStash(null);
  }, [repoId]);

  // Load stash list on mount, repo change, or external/manual refreshTick
  useEffect(() => {
    let cancelled = false;
    setStashesError(null);
    api
      .listStashes(repoId)
      .then((res) => {
        if (cancelled) return;
        setStashes(res.stashes);
        setStashesLoaded(true);
        setStashDetails({});
        setStashDetailLoading({});
        setStashDetailErrors({});
      })
      .catch((err) => {
        if (cancelled) return;
        setStashesLoaded(true);
        setStashesError(err instanceof Error ? err.message : 'Failed to load stashes');
      });

    return () => {
      cancelled = true;
    };
  }, [repoId, refreshTick]);

  const loadStashDetail = useCallback(
    async (stashRef: string) => {
      setStashDetailLoading((prev) => ({ ...prev, [stashRef]: true }));
      setStashDetailErrors((prev) => {
        if (!prev[stashRef]) return prev;
        const next = { ...prev };
        delete next[stashRef];
        return next;
      });
      try {
        const detail = await api.getStashDetail(repoId, stashRef);
        setStashDetails((prev) => ({ ...prev, [stashRef]: detail }));
      } catch (err) {
        setStashDetailErrors((prev) => ({
          ...prev,
          [stashRef]: err instanceof Error ? err.message : 'Failed to load stash files',
        }));
      } finally {
        setStashDetailLoading((prev) => ({ ...prev, [stashRef]: false }));
      }
    },
    [repoId],
  );

  // Re-fetch details for any expanded stashes after a refresh invalidates stashDetails
  useEffect(() => {
    if (!stashesLoaded) return;
    const validRefs = new Set(stashes.map((entry) => entry.ref));
    for (const ref of expandedStashRefs) {
      if (
        validRefs.has(ref) &&
        !stashDetails[ref] &&
        !stashDetailLoading[ref] &&
        !stashDetailErrors[ref]
      ) {
        void loadStashDetail(ref);
      }
    }
  }, [
    expandedStashRefs,
    loadStashDetail,
    stashDetailErrors,
    stashDetailLoading,
    stashDetails,
    stashes,
    stashesLoaded,
  ]);

  // Clear or preserve valid selection when status/filter/stashes refresh, and auto-select on desktop
  useEffect(() => {
    if (selected) {
      if (selected.kind === 'working') {
        const stillExists = flatWorkingItems.some(
          (f) => f.path === selected.path && f.section === selected.section,
        );
        if (!stillExists) {
          setSelected(null);
          setDiff(null);
          setDiffError(null);
          setDiffLoading(false);
          loadedTargetKeyRef.current = null;
        }
        return;
      }

      if (stashesLoaded && !stashes.some((entry) => entry.ref === selected.stashRef)) {
        setSelected(null);
        setDiff(null);
        setDiffError(null);
        setDiffLoading(false);
        loadedTargetKeyRef.current = null;
      }
      return;
    }

    if (
      typeof window !== 'undefined' &&
      window.innerWidth >= 1024 &&
      flatWorkingItems.length > 0 &&
      filter !== 'stashed'
    ) {
      const first = flatWorkingItems[0];
      setSelected({
        kind: 'working',
        path: first.path,
        section: first.section,
        oldPath: first.oldPath,
        isUntracked: first.isUntracked,
      });
    }
  }, [filter, flatWorkingItems, selected, stashes, stashesLoaded]);

  // Each file starts at the top of its own diff scroll pane (desktop split view)
  const selectedIdentity =
    selected?.kind === 'working'
      ? `working:${selected.section}:${selected.path}`
      : selected?.kind === 'stash'
        ? `stash:${selected.stashRef}:${selected.path}`
        : null;

  useEffect(() => {
    diffPaneRef.current?.scrollTo({ top: 0 });
  }, [selectedIdentity]);

  const selectedFileMeta = useMemo(() => {
    if (!selected || selected.kind !== 'working') return undefined;
    return flatWorkingItems.find((f) => f.path === selected.path && f.section === selected.section);
  }, [flatWorkingItems, selected]);

  const selectedIndex = useMemo(() => {
    if (!selected || selected.kind !== 'working') return -1;
    return flatWorkingItems.findIndex(
      (f) => f.path === selected.path && f.section === selected.section,
    );
  }, [flatWorkingItems, selected]);

  const selectedStashFiles: CommitChangedFile[] = useMemo(() => {
    if (!selected || selected.kind !== 'stash') return [];
    return stashDetails[selected.stashRef]?.files ?? [];
  }, [selected, stashDetails]);

  const selectedStashFileIndex = useMemo(() => {
    if (!selected || selected.kind !== 'stash') return -1;
    return selectedStashFiles.findIndex((f) => f.path === selected.path);
  }, [selected, selectedStashFiles]);

  const flatWorkingItemsRef = useRef(flatWorkingItems);
  flatWorkingItemsRef.current = flatWorkingItems;
  const selectedIndexRef = useRef<number>(selectedIndex);
  selectedIndexRef.current = selectedIndex;

  useEffect(() => {
    const tickChanged = prevRefreshTickRef.current !== refreshTick;
    prevRefreshTickRef.current = refreshTick;

    if (tickChanged) {
      diffCacheRef.current.clear();
    }

    if (!selected) {
      setDiff(null);
      setDiffError(null);
      setDiffLoading(false);
      loadedTargetKeyRef.current = null;
      return;
    }

    let cancelled = false;
    const targetKey =
      selected.kind === 'working'
        ? `${repoId}:working:${selected.section}:${selected.path}:${contextLines}`
        : `${repoId}:stash:${selected.stashRef}:${selected.path}:${contextLines}`;

    const isSameTargetBackgroundRefresh =
      tickChanged && loadedTargetKeyRef.current === targetKey;

    const cached = !tickChanged ? diffCacheRef.current.get(targetKey) : undefined;
    if (cached) {
      loadedTargetKeyRef.current = targetKey;
      setDiff(cached);
      setDiffError(null);
      setDiffLoading(false);
    } else {
      if (!isSameTargetBackgroundRefresh) {
        setDiff(null);
        setDiffLoading(true);
      }
      setDiffError(null);

      const diffPromise =
        selected.kind === 'working'
          ? api.getWorkingDiff(
              repoId,
              selected.path,
              selected.section,
              contextLines,
              selectedFileMeta?.isUntracked ? 'untracked' : undefined,
              selected.section === 'conflicted' ? undefined : 'head',
              selected.oldPath ?? selectedFileMeta?.oldPath,
            )
          : api.getStashFileDiff(
              repoId,
              selected.stashRef,
              selected.path,
              contextLines,
              selected.oldPath,
            );

      diffPromise
        .then((res) => {
          if (cancelled) return;
          if (diffCacheRef.current.size > 40) {
            const firstKey = diffCacheRef.current.keys().next().value;
            if (firstKey) diffCacheRef.current.delete(firstKey);
          }
          diffCacheRef.current.set(targetKey, res);
          loadedTargetKeyRef.current = targetKey;
          setDiff((prev) => {
            if (
              prev &&
              prev.path === res.path &&
              prev.patch === res.patch &&
              prev.status === res.status &&
              prev.additions === res.additions &&
              prev.deletions === res.deletions
            ) {
              return prev;
            }
            return res;
          });

          // Prefetch next adjacent working file quietly for instant Next-file navigation
          if (selected.kind === 'working') {
            const currentIdx = selectedIndexRef.current;
            const nextFile =
              currentIdx >= 0 ? flatWorkingItemsRef.current[currentIdx + 1] : undefined;
            if (nextFile) {
              const nextKey = `${repoId}:working:${nextFile.section}:${nextFile.path}:${contextLines}`;
              if (!diffCacheRef.current.has(nextKey)) {
                const nextHint = nextFile.isUntracked ? 'untracked' : undefined;
                void api
                  .getWorkingDiff(
                    repoId,
                    nextFile.path,
                    nextFile.section,
                    contextLines,
                    nextHint,
                    nextFile.section === 'conflicted' ? undefined : 'head',
                    nextFile.oldPath,
                  )
                  .then((nextDiff) => {
                    if (!cancelled) {
                      diffCacheRef.current.set(nextKey, nextDiff);
                    }
                  })
                  .catch(() => {});
              }
            }
          }
        })
        .catch((err) => {
          if (!cancelled && !isSameTargetBackgroundRefresh) {
            setDiffError(err instanceof Error ? err.message : 'Failed to load diff');
          }
        })
        .finally(() => {
          if (!cancelled) setDiffLoading(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [
    repoId,
    selected,
    selectedFileMeta?.isUntracked,
    selectedFileMeta?.oldPath,
    contextLines,
    refreshTick,
  ]);

  const runAction = async (
    key: string,
    fn: () => Promise<RepoStatusSummary | { status: RepoStatusSummary }>,
  ): Promise<RepoStatusSummary | null> => {
    setBusyAction(key);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await fn();
      const next = 'status' in res ? res.status : res;
      onStatusUpdated(next);
      return next;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Action failed');
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const resetStashCaches = () => {
    setExpandedStashRefs(new Set());
    setStashDetails({});
    setStashDetailLoading({});
    setStashDetailErrors({});
    for (const key of diffCacheRef.current.keys()) {
      if (key.includes(':stash:')) {
        diffCacheRef.current.delete(key);
      }
    }
  };

  const runStashAction = async (
    key: string,
    fn: () => Promise<{ status: RepoStatusSummary; stashes: StashEntry[]; output: string }>,
    options: { clearStashSelection?: boolean; resetExpanded?: boolean } = {},
  ) => {
    setBusyAction(key);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await fn();
      onStatusUpdated(res.status);
      setStashes(res.stashes);
      setStashesLoaded(true);
      setStashesError(null);
      if (options.resetExpanded) {
        resetStashCaches();
      }
      if (options.clearStashSelection && selected?.kind === 'stash') {
        setSelected(null);
      }
      setActionNotice(res.output);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Stash action failed');
      // Apply/pop conflict may leave conflicted files and keep stash intact; refresh both quietly.
      void api.getStatus(repoId).then(onStatusUpdated).catch(() => {});
      void api
        .listStashes(repoId)
        .then((res) => {
          setStashes(res.stashes);
          setStashesLoaded(true);
        })
        .catch(() => {});
    } finally {
      setBusyAction(null);
    }
  };

  const detectedCommitMeta = useMemo(() => parseCommitSubject(commitSummary), [commitSummary]);
  const formattedCommitSummary = useMemo(
    () =>
      formatCommitSubject({
        type: commitType,
        scope: commitScope,
        summary: commitSummary,
      }),
    [commitType, commitScope, commitSummary],
  );
  const commitHasValidType =
    commitType === 'custom' || Boolean(commitType) || Boolean(detectedCommitMeta);
  const commitTooLong =
    commitType !== 'custom' && formattedCommitSummary.length > MAX_COMMIT_SUBJECT_LENGTH;
  const isCommitDisabled =
    busyAction !== null ||
    checkedChanges.length === 0 ||
    !commitSummary.trim() ||
    !commitHasValidType ||
    commitTooLong;

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !formattedCommitSummary.trim() ||
      checkedChanges.length === 0 ||
      !commitHasValidType ||
      commitTooLong
    ) {
      return;
    }
    setBusyAction('commit');
    setActionError(null);
    setActionNotice(null);
    try {
      const targetPaths = checkedChanges.map((entry) => entry.path);
      const res = await api.commit(repoId, formattedCommitSummary, commitDesc, targetPaths);
      onStatusUpdated(res.status);
      setExcludedPaths(new Set());
      setCommitType(null);
      setCommitScope('');
      setCommitSummary('');
      setCommitDesc('');
      onCommitted();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Commit failed');
    } finally {
      setBusyAction(null);
    }
  };

  const toggleFileChecked = (filePath: string) => {
    setExcludedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) {
        next.delete(filePath);
      } else {
        next.add(filePath);
      }
      return next;
    });
  };

  const toggleAllChecked = () => {
    if (allChecked) {
      setExcludedPaths(new Set(changes.map((entry) => entry.path)));
    } else {
      setExcludedPaths(new Set());
    }
  };

  const renderConflictedRow = (file: ChangedFile) => {
    const isSelected =
      selected?.kind === 'working' &&
      selected.path === file.path &&
      selected.section === 'conflicted';

    return (
      <div
        key={`conflicted:${file.path}`}
        className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 transition ${
          isSelected
            ? 'border-sky-500/60 bg-sky-500/10'
            : 'border-[#30363d]/80 bg-[#0d1117] hover:border-[#484f58]'
        }`}
      >
        <button
          type="button"
          onClick={() =>
            setSelected({
              kind: 'working',
              path: file.path,
              section: 'conflicted',
              oldPath: file.oldPath,
            })
          }
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          <FileStatusBadge status={file.status} />
          <div className="min-w-0 flex-1">
            <div className="truncate font-mono text-xs font-medium text-[#e6edf3]">
              {file.path.split('/').pop()}
            </div>
            <div className="truncate font-mono text-[11px] text-[#6e7681]">
              {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
            </div>
          </div>
          <ChevronRight className="h-4 w-4 shrink-0 text-[#484f58] lg:hidden" />
        </button>
      </div>
    );
  };

  const renderChangeRow = (entry: WorkingChangeEntry) => {
    const isSelected =
      selected?.kind === 'working' &&
      selected.section !== 'conflicted' &&
      selected.path === entry.path;
    const isChecked = !excludedPaths.has(entry.path);

    return (
      <div
        key={entry.path}
        className={`flex items-center gap-2.5 rounded-xl border px-3 py-2.5 transition ${
          isSelected
            ? 'border-sky-500/60 bg-sky-500/10'
            : 'border-[#30363d]/80 bg-[#0d1117] hover:border-[#484f58]'
        }`}
      >
        <input
          type="checkbox"
          checked={isChecked}
          disabled={busyAction !== null}
          onChange={() => toggleFileChecked(entry.path)}
          aria-label={`Include ${entry.path} in commit`}
          className="h-4 w-4 shrink-0 cursor-pointer rounded border-[#30363d] bg-[#0d1117] accent-sky-500"
        />
        <button
          type="button"
          onClick={() =>
            setSelected({
              kind: 'working',
              path: entry.path,
              section: entry.section,
              oldPath: entry.oldPath,
              isUntracked: entry.isUntracked,
            })
          }
          className={`flex min-w-0 flex-1 items-center gap-2.5 text-left transition ${
            isChecked ? '' : 'opacity-60'
          }`}
        >
          <FileStatusBadge status={entry.status} />
          <div className="min-w-0 flex-1">
            <div className="truncate font-mono text-xs font-medium text-[#e6edf3]">
              {entry.path.split('/').pop()}
            </div>
            <div className="truncate font-mono text-[11px] text-[#6e7681]">
              {entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path}
            </div>
          </div>
          <ChevronRight className="h-4 w-4 shrink-0 text-[#484f58] lg:hidden" />
        </button>

        <button
          type="button"
          disabled={busyAction !== null}
          onClick={() => setConfirmDiscard(entry)}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#30363d] bg-[#161b22] text-[#8b949e] hover:border-rose-500/40 hover:text-rose-400"
          title="Discard changes"
          aria-label={`Discard ${entry.path}`}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  };

  const totalWorking = changes.length + status.conflicted.length;
  const stashableCount = changes.length;
  const untrackedFiles = changes.filter((entry) => entry.isUntracked);
  const uncommitTargetSha = status.headSha && !status.isDetached ? status.headSha : null;
  const trackedWorkingCount = changes.filter(
    (entry) => !entry.isUntracked && entry.status !== 'added' && entry.status !== 'copied',
  ).length;
  const newlyAddedCount = changes.filter(
    (entry) => entry.isUntracked || entry.status === 'added' || entry.status === 'copied',
  ).length;
  const discardableCount = trackedWorkingCount + newlyAddedCount;
  const discardRemovesFile = Boolean(
    confirmDiscard &&
      (confirmDiscard.isUntracked ||
        confirmDiscard.status === 'added' ||
        confirmDiscard.status === 'copied'),
  );

  const toggleStashExpand = (stashRef: string) => {
    setExpandedStashRefs((prev) => {
      const next = new Set(prev);
      if (next.has(stashRef)) {
        next.delete(stashRef);
      } else {
        next.add(stashRef);
      }
      return next;
    });
    if (!stashDetails[stashRef] && !stashDetailLoading[stashRef]) {
      void loadStashDetail(stashRef);
    }
  };

  const openCreateStashModal = () => {
    setStashMessage('');
    setStashIncludeUntracked(untrackedFiles.length > 0);
    setStashModalOpen(true);
  };

  const renderStashedSection = () => (
    <CollapsibleChangeSection
      sectionKey="stashed"
      title="Stashed Changes"
      count={stashes.length}
      collapsed={collapsedSections.stashed}
      onToggleCollapse={() => toggleSectionCollapse('stashed')}
      borderClassName="border-violet-500/25"
      dotClassName="bg-violet-400"
      titleClassName="text-violet-300"
      action={
        stashableCount > 0 ? (
          <button
            type="button"
            disabled={busyAction !== null || !status.headSha}
            onClick={openCreateStashModal}
            title={
              status.headSha
                ? 'Stash uncommitted changes'
                : 'Create an initial commit before stashing changes'
            }
            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-violet-500/15 px-2.5 py-1 text-[11px] font-medium text-violet-200 hover:bg-violet-500/25 disabled:opacity-45"
          >
            <Archive className="h-3 w-3" />
            Stash
          </button>
        ) : undefined
      }
    >
      {stashesError && (
        <p className="mb-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
          {stashesError}
        </p>
      )}
      {stashes.length === 0 ? (
        <p className="py-2 text-xs text-[#6e7681]">
          {stashableCount > 0
            ? 'No stashed changes yet. Click Stash to temporarily set aside uncommitted edits.'
            : 'No stashed changes.'}
        </p>
      ) : (
        <div className="space-y-2">
          {stashes.map((entry) => {
            const isExpanded = expandedStashRefs.has(entry.ref);
            const detail = stashDetails[entry.ref];
            const isDetailLoading = Boolean(stashDetailLoading[entry.ref]);
            const detailError = stashDetailErrors[entry.ref];
            const stashContentId = `stash-files-${entry.index}`;

            return (
              <div
                key={`${entry.ref}:${entry.sha}`}
                className="rounded-xl border border-[#30363d]/80 bg-[#0d1117] p-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => toggleStashExpand(entry.ref)}
                    aria-expanded={isExpanded}
                    aria-controls={stashContentId}
                    className="group flex min-w-0 flex-1 items-start gap-2 text-left"
                  >
                    {isExpanded ? (
                      <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8b949e] group-hover:text-[#e6edf3]" />
                    ) : (
                      <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8b949e] group-hover:text-[#e6edf3]" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded border border-violet-500/35 bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-200">
                          {entry.ref}
                        </span>
                        {entry.branch && (
                          <span className="max-w-[140px] truncate rounded bg-[#161b22] px-1.5 py-0.5 font-mono text-[10px] text-[#8b949e]">
                            {entry.branch}
                          </span>
                        )}
                        {entry.relativeDate && (
                          <span className="text-[10px] text-[#6e7681]">{entry.relativeDate}</span>
                        )}
                      </div>
                      <div
                        className="mt-1 truncate text-xs font-medium text-[#e6edf3]"
                        title={entry.message}
                      >
                        {entry.message}
                      </div>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runStashAction(
                          `stash-pop:${entry.ref}`,
                          () => api.applyStash(repoId, entry.ref, { pop: true }),
                          { clearStashSelection: true, resetExpanded: true },
                        )
                      }
                      title={`Pop ${entry.ref} (apply and remove from stash)`}
                      className="rounded-lg border border-sky-500/35 bg-sky-500/10 px-2 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/20 disabled:opacity-45"
                    >
                      Pop
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runStashAction(
                          `stash-apply:${entry.ref}`,
                          () => api.applyStash(repoId, entry.ref, { pop: false }),
                        )
                      }
                      title={`Apply ${entry.ref} (keep stash entry)`}
                      className="rounded-lg border border-[#30363d] bg-[#161b22] px-2 py-1 text-[11px] font-medium text-[#c9d1d9] hover:border-[#484f58] hover:text-white disabled:opacity-45"
                    >
                      Apply
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setConfirmDropStash(entry)}
                      title={`Drop ${entry.ref}`}
                      aria-label={`Drop ${entry.ref}`}
                      className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#30363d] bg-[#161b22] text-[#8b949e] hover:border-rose-500/40 hover:text-rose-400 disabled:opacity-45"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div id={stashContentId} hidden={!isExpanded}>
                  {isExpanded && (
                    <div className="mt-2 border-t border-[#30363d]/70 pt-2">
                      {isDetailLoading && !detail ? (
                        <p className="py-1 text-[11px] text-[#8b949e]">Loading stashed files...</p>
                      ) : detailError ? (
                        <p className="py-1 text-[11px] text-rose-300">{detailError}</p>
                      ) : detail && detail.files.length === 0 ? (
                        <p className="py-1 text-[11px] text-[#6e7681]">
                          No file diffs recorded in this stash.
                        </p>
                      ) : (
                        <div className="space-y-1">
                          {(detail?.files ?? []).map((file) => {
                            const isFileSelected =
                              selected?.kind === 'stash' &&
                              selected.stashRef === entry.ref &&
                              selected.path === file.path;
                            return (
                              <button
                                key={`${entry.ref}:${file.path}`}
                                type="button"
                                onClick={() =>
                                  setSelected({
                                    kind: 'stash',
                                    stashRef: entry.ref,
                                    path: file.path,
                                    oldPath: file.oldPath,
                                  })
                                }
                                className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                                  isFileSelected
                                    ? 'border-sky-500/60 bg-sky-500/10'
                                    : 'border-[#30363d]/60 bg-[#161b22] hover:border-[#484f58]'
                                }`}
                              >
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                  <FileStatusBadge status={file.status} />
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate font-mono text-[11px] font-medium text-[#e6edf3]">
                                      {file.path.split('/').pop()}
                                    </div>
                                    <div className="truncate font-mono text-[10px] text-[#6e7681]">
                                      {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                                    </div>
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                                  {file.isBinary ? (
                                    <span className="text-[#8b949e]">BIN</span>
                                  ) : (
                                    <>
                                      <span className="text-emerald-400">+{file.additions}</span>
                                      <span className="text-rose-400">-{file.deletions}</span>
                                    </>
                                  )}
                                  <ChevronRight className="h-3.5 w-3.5 text-[#484f58] lg:hidden" />
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </CollapsibleChangeSection>
  );

  // Desktop height = viewport - app header (52px + 1px border + safe-area) - main top padding (1rem)
  return (
    <div className="pb-24 lg:flex lg:h-[calc(100dvh_-_53px_-_1rem_-_env(safe-area-inset-top))] lg:flex-col lg:pb-0">
      {actionError && (
        <div className="mb-3 shrink-0 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          {actionError}
        </div>
      )}
      {actionNotice && !actionError && (
        <div className="mb-3 flex shrink-0 items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200">
          <span className="truncate">{actionNotice}</span>
          <button
            type="button"
            onClick={() => setActionNotice(null)}
            className="shrink-0 text-[11px] font-medium text-emerald-300/80 hover:text-emerald-200"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Desktop: fixed-height split with independent scroll panes (list left, diff right) */}
      <div className="grid grid-cols-1 gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[380px_1fr] lg:grid-rows-1 lg:overflow-hidden">
        {/* File List Pane (Hidden on mobile when a file diff is open) */}
        <div
          className={`pane-scroll space-y-4 ${selected ? 'hidden lg:block' : 'block'} lg:min-h-0 lg:overflow-y-auto lg:pr-1`}
        >
          {/* Segment filter chips + bulk history/working-tree actions */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setFilter('changes')}
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${
                  filter === 'changes'
                    ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                    : 'bg-[#161b22] text-[#8b949e]'
                }`}
              >
                Changes ({totalWorking})
              </button>
              <button
                type="button"
                onClick={() => setFilter('stashed')}
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${
                  filter === 'stashed'
                    ? 'bg-violet-500/20 text-violet-300 ring-1 ring-violet-500/40'
                    : 'bg-[#161b22] text-[#8b949e]'
                }`}
              >
                Stashed ({stashes.length})
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {uncommitTargetSha && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => setUncommitSha(uncommitTargetSha)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-45"
                  title="Move the latest commit back into the working tree"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  Undo Last Commit
                </button>
              )}
              {stashableCount > 0 && (
                <button
                  type="button"
                  disabled={busyAction !== null || !status.headSha}
                  onClick={openCreateStashModal}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/35 bg-violet-500/10 px-2.5 py-1.5 text-[11px] font-medium text-violet-200 hover:bg-violet-500/20 disabled:opacity-45"
                  title={
                    status.headSha
                      ? 'Save uncommitted changes to a stash'
                      : 'Create an initial commit before stashing changes'
                  }
                >
                  <Archive className="h-3.5 w-3.5" />
                  Stash
                </button>
              )}
              {discardableCount > 0 && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setDiscardIncludeUntracked(false);
                    setConfirmDiscardAll(true);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#30363d] bg-[#161b22] px-2.5 py-1.5 text-[11px] font-medium text-[#8b949e] hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-45"
                  title="Discard every uncommitted change"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Discard All
                </button>
              )}
            </div>
          </div>

          {filter === 'stashed' ? (
            renderStashedSection()
          ) : totalWorking === 0 ? (
            <>
              <div className="rounded-2xl border border-[#30363d] bg-[#161b22] p-8 text-center">
                <CheckCircle2 className="mx-auto h-9 w-9 text-emerald-400/80" />
                <h3 className="mt-2.5 text-sm font-semibold text-[#e6edf3]">Working tree clean</h3>
                <p className="mt-1 text-xs text-[#8b949e]">
                  No changed files. Check History to verify pushed commits or uncommit a mistake.
                </p>
              </div>
              {renderStashedSection()}
            </>
          ) : (
            <>
              {status.conflicted.length > 0 && (
                <section className="rounded-2xl border border-rose-500/40 bg-rose-500/5 p-3">
                  <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-rose-300">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    Merge Conflicts ({status.conflicted.length})
                  </div>
                  <div className="space-y-1.5">{status.conflicted.map(renderConflictedRow)}</div>
                </section>
              )}

              {changes.length > 0 && (
                <CollapsibleChangeSection
                  sectionKey="changes"
                  title="Changes"
                  count={changes.length}
                  lineStats={changeLineStats}
                  collapsed={collapsedSections.changes}
                  onToggleCollapse={() => toggleSectionCollapse('changes')}
                  borderClassName="border-[#30363d]"
                  dotClassName="bg-sky-400"
                  titleClassName="text-sky-300"
                  leadingControl={
                    <input
                      ref={selectAllCheckboxRef}
                      type="checkbox"
                      checked={allChecked}
                      disabled={busyAction !== null}
                      onChange={toggleAllChecked}
                      aria-label="Select all changed files for commit"
                      title={allChecked ? 'Deselect all files' : 'Select all files'}
                      className="h-4 w-4 shrink-0 cursor-pointer rounded border-[#30363d] bg-[#0d1117] accent-sky-500"
                    />
                  }
                  action={
                    <span className="shrink-0 font-mono text-[11px] text-[#8b949e]">
                      {checkedChanges.length}/{changes.length} selected
                    </span>
                  }
                >
                  <div className="space-y-1.5">{changes.map(renderChangeRow)}</div>
                </CollapsibleChangeSection>
              )}

              {renderStashedSection()}

              {/* Commit Composer */}
              <form
                onSubmit={(e) => void handleCommit(e)}
                className="space-y-2.5 rounded-2xl border border-[#30363d] bg-[#161b22] p-3.5"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#e6edf3]">
                    Commit Changes ({checkedChanges.length}
                    {checkedChanges.length !== changes.length ? ` of ${changes.length}` : ''})
                  </span>
                  <span className="font-mono text-[11px] text-[#8b949e]">{status.branch}</span>
                </div>

                {/* 4-type Commit Standard Selector */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {COMMIT_TYPES.map((type) => {
                      const active = commitType === type || (!commitType && detectedCommitMeta?.type === type);
                      const activeColors: Record<CommitType, string> = {
                        bugfix: 'border-rose-500/60 bg-rose-500/20 text-rose-200 ring-1 ring-rose-500/35',
                        features: 'border-emerald-500/60 bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-500/35',
                        chores: 'border-zinc-400/60 bg-zinc-500/20 text-zinc-100 ring-1 ring-zinc-400/35',
                        improvement: 'border-sky-500/60 bg-sky-500/20 text-sky-200 ring-1 ring-sky-500/35',
                      };
                      return (
                        <button
                          key={type}
                          type="button"
                          title={COMMIT_TYPE_META[type].description}
                          onClick={() => setCommitType((prev) => (prev === type ? null : type))}
                          className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] font-semibold transition ${
                            active
                              ? activeColors[type]
                              : 'border-[#30363d] bg-[#0d1117] text-[#8b949e] hover:border-[#484f58] hover:text-[#e6edf3]'
                          }`}
                        >
                          {type}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      title="Freeform commit header for external repositories"
                      onClick={() => setCommitType((prev) => (prev === 'custom' ? null : 'custom'))}
                      className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                        commitType === 'custom'
                          ? 'border-[#58a6ff]/60 bg-[#58a6ff]/15 text-sky-200'
                          : 'border-[#30363d] bg-[#0d1117] text-[#6e7681] hover:text-[#c9d1d9]'
                      }`}
                    >
                      custom
                    </button>
                  </div>

                  {commitType && commitType !== 'custom' && (
                    <input
                      type="text"
                      value={commitScope}
                      onChange={(e) => setCommitScope(e.target.value)}
                      placeholder="Scope (optional, e.g. ui, git, api)"
                      className="w-full rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-1.5 font-mono text-xs text-[#e6edf3] placeholder-[#484f58] focus:border-sky-500 focus:outline-none"
                    />
                  )}
                </div>

                <input
                  type="text"
                  value={commitSummary}
                  onChange={(e) => setCommitSummary(e.target.value)}
                  placeholder={
                    commitType && commitType !== 'custom'
                      ? `Short summary (e.g. ${COMMIT_TYPE_META[commitType].example.replace(/^[^:]+:\s*/, '')})`
                      : 'Commit summary (select a type above or write <type>: <summary>)'
                  }
                  className="w-full rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2 text-sm text-[#e6edf3] placeholder-[#484f58] focus:border-sky-500 focus:outline-none"
                />

                {formattedCommitSummary ? (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#0d1117] px-2.5 py-1.5 text-[11px]">
                      <span className="truncate font-mono text-[#c9d1d9]" title={formattedCommitSummary}>
                        {commitHasValidType ? formattedCommitSummary : 'Select type: bugfix / features / chores / improvement'}
                      </span>
                      <span
                        className={`shrink-0 font-mono ${
                          commitTooLong
                            ? 'font-semibold text-rose-400'
                            : formattedCommitSummary.length >= 42
                              ? 'text-amber-400'
                              : 'text-[#6e7681]'
                        }`}
                      >
                        {formattedCommitSummary.length}/{MAX_COMMIT_SUBJECT_LENGTH}
                      </span>
                    </div>
                    {commitTooLong && (
                      <p className="text-[11px] text-rose-400">
                        Summary max {MAX_COMMIT_SUBJECT_LENGTH} characters — keep the header concise and move details into the description.
                      </p>
                    )}
                  </div>
                ) : (
                  !commitType && (
                    <p className="text-[11px] text-[#6e7681]">
                      Commit standard: <code className="text-[#8b949e]">bugfix</code>,{' '}
                      <code className="text-[#8b949e]">features</code>,{' '}
                      <code className="text-[#8b949e]">chores</code>, or{' '}
                      <code className="text-[#8b949e]">improvement</code> (max {MAX_COMMIT_SUBJECT_LENGTH} chars).
                    </p>
                  )
                )}

                <textarea
                  rows={3}
                  value={commitDesc}
                  onChange={(e) => setCommitDesc(e.target.value)}
                  placeholder="Change details / description (explain what changed and why)"
                  className="w-full resize-none rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2 text-xs text-[#e6edf3] placeholder-[#484f58] focus:border-sky-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={isCommitDisabled}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Send className="h-4 w-4" />
                  {busyAction === 'commit'
                    ? 'Committing...'
                    : checkedChanges.length === 0
                      ? 'Select files to commit'
                      : `Commit to ${status.branch}`}
                </button>
              </form>
            </>
          )}
        </div>

        {/* Diff Viewer Pane */}
        <div
          ref={diffPaneRef}
          className={`pane-scroll ${selected ? 'block' : 'hidden lg:block'} lg:min-h-0 lg:overflow-y-auto lg:pr-1`}
        >
          <MobileDiffViewer
            diff={selected ? diff : null}
            loading={Boolean(selected) && diffLoading}
            error={selected ? diffError : null}
            contextLines={contextLines}
            onChangeContextLines={setContextLines}
            onBack={selected ? () => setSelected(null) : undefined}
            stickyHeaderTopClassName="top-[52px] lg:top-0"
            sectionLabel={
              selected?.kind === 'working'
                ? selected.section === 'conflicted'
                  ? 'Conflicted'
                  : 'Changes'
                : selected?.kind === 'stash'
                  ? selected.stashRef
                  : undefined
            }
            emptyTitle={
              filter === 'stashed'
                ? stashes.length === 0
                  ? 'No stashed changes'
                  : 'Select a stashed file'
                : totalWorking === 0
                  ? 'No changed files'
                  : flatWorkingItems.length === 0
                    ? 'No files in this filter'
                    : undefined
            }
            emptyDescription={
              filter === 'stashed'
                ? stashes.length === 0
                  ? 'Stash uncommitted changes to save them temporarily and keep your working tree clean.'
                  : 'Expand a stash on the left and choose a file to inspect its diff.'
                : totalWorking === 0
                  ? 'Working tree is clean. Modify or add files to inspect diffs here.'
                  : flatWorkingItems.length === 0
                    ? 'Switch filters on the left to inspect changes.'
                    : undefined
            }
            filePositionLabel={
              selected?.kind === 'working' && selectedIndex >= 0
                ? `${selectedIndex + 1} / ${flatWorkingItems.length}`
                : selected?.kind === 'stash' && selectedStashFileIndex >= 0
                  ? `${selectedStashFileIndex + 1} / ${selectedStashFiles.length}`
                  : undefined
            }
            onPrevFile={
              selected?.kind === 'working' && selectedIndex > 0
                ? () => {
                    const prev = flatWorkingItems[selectedIndex - 1];
                    setSelected({
                      kind: 'working',
                      path: prev.path,
                      section: prev.section,
                      oldPath: prev.oldPath,
                      isUntracked: prev.isUntracked,
                    });
                  }
                : selected?.kind === 'stash' && selectedStashFileIndex > 0
                  ? () => {
                      const prev = selectedStashFiles[selectedStashFileIndex - 1];
                      setSelected({
                        kind: 'stash',
                        stashRef: selected.stashRef,
                        path: prev.path,
                        oldPath: prev.oldPath,
                      });
                    }
                  : undefined
            }
            onNextFile={
              selected?.kind === 'working' &&
              selectedIndex >= 0 &&
              selectedIndex < flatWorkingItems.length - 1
                ? () => {
                    const next = flatWorkingItems[selectedIndex + 1];
                    setSelected({
                      kind: 'working',
                      path: next.path,
                      section: next.section,
                      oldPath: next.oldPath,
                      isUntracked: next.isUntracked,
                    });
                  }
                : selected?.kind === 'stash' &&
                    selectedStashFileIndex >= 0 &&
                    selectedStashFileIndex < selectedStashFiles.length - 1
                  ? () => {
                      const next = selectedStashFiles[selectedStashFileIndex + 1];
                      setSelected({
                        kind: 'stash',
                        stashRef: selected.stashRef,
                        path: next.path,
                        oldPath: next.oldPath,
                      });
                    }
                  : undefined
            }
          />
        </div>
      </div>

      {/* Per-file discard confirmation dialog */}
      {confirmDiscard && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-[#30363d] bg-[#161b22] p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-[#e6edf3]">
              {discardRemovesFile ? 'Delete uncommitted file?' : 'Discard changes?'}
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-[#8b949e]">
              {discardRemovesFile ? (
                <>
                  This permanently deletes{' '}
                  <code className="break-all text-rose-300">{confirmDiscard.path}</code>
                  {confirmDiscard.hasStaged
                    ? ' from the index and from disk.'
                    : ' from disk.'}{' '}
                  The file is not part of any commit yet.
                </>
              ) : (
                <>
                  This restores{' '}
                  <code className="break-all text-rose-300">{confirmDiscard.path}</code> to the last
                  commit (HEAD)
                  {confirmDiscard.hasStaged ? ' and unstages it' : ''}. All local edits to this
                  file are lost.
                </>
              )}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDiscard(null)}
                className="rounded-xl border border-[#30363d] bg-[#21262d] px-4 py-2 text-xs font-medium text-[#e6edf3]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = confirmDiscard;
                  setConfirmDiscard(null);
                  void runAction(`discard:${target.path}`, () =>
                    api.discardFiles(repoId, { paths: [target.path] }),
                  );
                }}
                className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500"
              >
                {discardRemovesFile ? 'Delete file' : 'Discard'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Discard all uncommitted changes dialog */}
      {confirmDiscardAll && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-2xl border border-[#30363d] bg-[#161b22] p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-[#e6edf3]">Discard all changes?</h3>
            <p className="mt-2 text-xs leading-relaxed text-[#8b949e]">
              {trackedWorkingCount > 0 ? (
                <>
                  This permanently restores{' '}
                  <strong className="text-[#e6edf3]">
                    {trackedWorkingCount} tracked file(s)
                  </strong>{' '}
                  with staged or unstaged changes back to the last commit (HEAD) and unstages them.
                  This cannot be undone.
                </>
              ) : (
                <>No tracked files have changes. Only uncommitted new files are affected.</>
              )}
            </p>
            <p className="mt-1.5 text-[11px] text-[#6e7681]">
              New files that were never committed are kept unless you opt in below.
            </p>

            {newlyAddedCount > 0 && (
              <label className="mt-3 flex items-start gap-2 rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2.5 text-xs text-[#c9d1d9]">
                <input
                  type="checkbox"
                  checked={discardIncludeUntracked}
                  onChange={(e) => setDiscardIncludeUntracked(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-rose-500"
                />
                <span>
                  Also delete{' '}
                  <strong className="text-rose-300">{newlyAddedCount} new file(s)</strong> that were
                  never committed.
                </span>
              </label>
            )}

            {status.conflicted.length > 0 && (
              <p className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
                {status.conflicted.length} conflicted file(s) will be skipped. Resolve merge
                conflicts manually.
              </p>
            )}

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDiscardAll(false)}
                className="rounded-xl border border-[#30363d] bg-[#21262d] px-4 py-2 text-xs font-medium text-[#e6edf3]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmDiscardAll(false);
                  setSelected(null);
                  void runAction('discard-all', () =>
                    api.discardFiles(repoId, {
                      includeUntracked: discardIncludeUntracked,
                    }),
                  );
                }}
                className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500"
              >
                Discard all
              </button>
            </div>
          </div>
        </div>
      )}

      {uncommitSha && (
        <UncommitDialog
          repoId={repoId}
          sha={uncommitSha}
          onClose={() => setUncommitSha(null)}
          onUncommitted={(res) => {
            setUncommitSha(null);
            onStatusUpdated(res.status);
            onCommitted();
            const parsed = parseCommitSubject(res.subject);
            if (parsed) {
              setCommitType(parsed.type);
              setCommitScope(parsed.scope ?? '');
              setCommitSummary(parsed.description);
            }
          }}
        />
      )}

      {/* Create stash dialog */}
      {stashModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Stash uncommitted changes"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setStashModalOpen(false);
              void runStashAction(
                'stash-create',
                () =>
                  api.createStash(repoId, {
                    message: stashMessage.trim() || undefined,
                    includeUntracked: stashIncludeUntracked,
                  }),
                { clearStashSelection: true, resetExpanded: true },
              );
            }}
            className="w-full max-w-md rounded-2xl border border-[#30363d] bg-[#161b22] p-5 shadow-2xl"
          >
            <div className="flex items-start gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-violet-500/15 text-violet-300">
                <Archive className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-base font-semibold text-[#e6edf3]">Stash changes</h3>
                <p className="mt-0.5 text-xs text-[#8b949e]">
                  Save local modifications temporarily and restore a clean working tree.
                </p>
              </div>
            </div>

            <div className="mt-4 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-[#c9d1d9]">
                  Message (optional)
                </label>
                <input
                  type="text"
                  value={stashMessage}
                  onChange={(e) => setStashMessage(e.target.value)}
                  placeholder="e.g. WIP: refactor auth handler"
                  className="w-full rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2 text-sm text-[#e6edf3] placeholder-[#484f58] focus:border-violet-500 focus:outline-none"
                />
              </div>

              {untrackedFiles.length > 0 && (
                <label className="flex items-start gap-2 rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2.5 text-xs text-[#c9d1d9]">
                  <input
                    type="checkbox"
                    checked={stashIncludeUntracked}
                    onChange={(e) => setStashIncludeUntracked(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-violet-500"
                  />
                  <span>
                    Include <strong className="text-violet-300">{untrackedFiles.length}</strong>{' '}
                    untracked file(s)
                  </span>
                </label>
              )}
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setStashModalOpen(false)}
                className="rounded-xl border border-[#30363d] bg-[#21262d] px-4 py-2 text-xs font-medium text-[#e6edf3]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busyAction !== null}
                className="rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-45"
              >
                Stash changes
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Drop stash confirmation dialog */}
      {confirmDropStash && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Drop stash confirmation"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <div className="w-full max-w-sm rounded-2xl border border-[#30363d] bg-[#161b22] p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-[#e6edf3]">
              Drop {confirmDropStash.ref}?
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-[#8b949e]">
              This permanently removes{' '}
              <code className="text-violet-300">{confirmDropStash.ref}</code> (
              <span className="text-[#c9d1d9]">{confirmDropStash.message}</span>). This action
              cannot be undone.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDropStash(null)}
                className="rounded-xl border border-[#30363d] bg-[#21262d] px-4 py-2 text-xs font-medium text-[#e6edf3]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = confirmDropStash;
                  setConfirmDropStash(null);
                  void runStashAction(
                    `stash-drop:${target.ref}`,
                    () => api.dropStash(repoId, target.ref),
                    { clearStashSelection: true, resetExpanded: true },
                  );
                }}
                className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500"
              >
                Drop stash
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
