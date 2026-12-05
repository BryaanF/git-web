import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  FileDiff,
  RefreshCw,
  Search,
  WrapText,
  X,
} from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DiffPayload,
  RepoFileContent,
  RepoStatusSummary,
  RepoTreeFile,
  RepoTreeResponse,
} from '../../shared/types.ts';
import { api } from '../api.ts';
import { CodeExplorer } from './CodeExplorer.tsx';
import {
  MobileDiffViewer,
  getDefaultDiffViewerPreferences,
  type DiffViewerPreferences,
} from './MobileDiffViewer.tsx';
import { FileStatusBadge } from './StatusBadge.tsx';

type CodeFilter = 'all' | 'changed' | 'added';
type DiffScope = 'working' | 'lastCommit';

const MAX_CACHED_TREES = 5;

// Persists across Code-tab unmounts so switching between Changes/History/Code
// can instantly restore the file list while revalidating in the background.
const codeTreeCache = new Map<string, RepoTreeResponse>();

function cacheTree(repoId: string, tree: RepoTreeResponse): void {
  setBoundedCache(codeTreeCache, repoId, tree, MAX_CACHED_TREES);
}

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

const FILTERS: Array<{ key: CodeFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'changed', label: 'Changed' },
  { key: 'added', label: 'Added' },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileNameOf(filePath: string): string {
  const slash = filePath.lastIndexOf('/');
  return slash >= 0 ? filePath.slice(slash + 1) : filePath;
}

function isAddedStatus(status: RepoTreeFile['status']): boolean {
  return status === 'added' || status === 'untracked' || status === 'copied';
}

function SourceCodeViewer({ file, wrap }: { file: RepoFileContent; wrap: boolean }) {
  if (file.isTooLarge || file.isBinary || file.source === 'missing' || file.content === undefined) {
    return (
      <div className="rounded-2xl border border-[#30363d] bg-[#161b22] p-8 text-center">
        <FileCode2 className="mx-auto h-9 w-9 text-[#484f58]" />
        <h3 className="mt-2.5 text-sm font-semibold text-[#e6edf3]">Preview unavailable</h3>
        <p className="mt-1 text-xs text-[#8b949e]">
          {file.note ??
            (file.isBinary ? 'Binary file preview unavailable.' : 'This file cannot be previewed.')}
        </p>
      </div>
    );
  }

  if (!file.content) {
    return (
      <div className="rounded-2xl border border-[#30363d] bg-[#0d1117] p-8 text-center text-xs text-[#6e7681]">
        This file is empty.
      </div>
    );
  }

  const content = file.content.replace(/\r\n/g, '\n');
  const displayContent = content.endsWith('\n') ? content.slice(0, -1) : content;
  const lines = displayContent.split('\n');
  const gutter = Array.from({ length: lines.length }, (_, index) => String(index + 1)).join('\n');

  return (
    <div className="overflow-hidden rounded-lg border border-[#2b2b2b] bg-[#1e1e1e]">
      {file.note && (
        <div className="border-b border-[#2b2b2b] bg-[#252526] px-3 py-2 text-[11px] text-amber-200">
          {file.note}
        </div>
      )}
      <div className="overflow-auto">
        <div className="flex min-w-full font-mono text-xs leading-5" style={{ fontSize: 12 }}>
          <pre
            aria-hidden="true"
            className="shrink-0 select-none border-r border-[#2b2b2b] bg-[#1e1e1e] px-3 py-2 text-right text-[#6e7681]"
          >
            {gutter}
          </pre>
          <pre
            className={`min-w-0 flex-1 px-3 py-2 text-[#d4d4d4] ${
              wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
            }`}
          >
            {displayContent}
          </pre>
        </div>
      </div>
    </div>
  );
}

interface CodeTabProps {
  repoId: string;
  status: RepoStatusSummary;
  refreshTick: number;
}

export function CodeTab({ repoId, status, refreshTick }: CodeTabProps) {
  const initialTree = codeTreeCache.get(repoId) ?? null;
  const [tree, setTree] = useState<RepoTreeResponse | null>(initialTree);
  const [treeLoading, setTreeLoading] = useState(!initialTree);
  const [treeRefreshing, setTreeRefreshing] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [filter, setFilter] = useState<CodeFilter>('all');

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [file, setFile] = useState<RepoFileContent | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [wrapSource, setWrapSource] = useState(false);
  const [copied, setCopied] = useState(false);

  const [viewMode, setViewMode] = useState<'source' | 'diff'>('source');
  const [diffScope, setDiffScope] = useState<DiffScope>('working');
  const [diff, setDiff] = useState<DiffPayload | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [contextLines, setContextLines] = useState(3);
  const [diffPreferences, setDiffPreferences] = useState<DiffViewerPreferences>(() =>
    getDefaultDiffViewerPreferences('unified'),
  );

  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : false,
  );
  const [reloadNonce, setReloadNonce] = useState(0);

  const fileCacheRef = useRef<Map<string, RepoFileContent>>(new Map());
  const diffCacheRef = useRef<Map<string, DiffPayload>>(new Map());
  const listPaneRef = useRef<HTMLDivElement | null>(null);
  const codePaneRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia('(min-width: 1024px)');
    const sync = () => setIsDesktop(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  // Reset navigation and per-repository caches when the active repository changes.
  useEffect(() => {
    fileCacheRef.current.clear();
    diffCacheRef.current.clear();
    setSelectedPath(null);
    setFile(null);
    setFileError(null);
    setFileLoading(false);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
    setViewMode('source');
    setFilter('all');
    setQuery('');
  }, [repoId]);

  // Cached content is immediately available on tab switches, but SSE refreshes
  // must re-read the worktree.
  useEffect(() => {
    fileCacheRef.current.clear();
    diffCacheRef.current.clear();
  }, [repoId, refreshTick]);

  useEffect(() => {
    let cancelled = false;
    const cached = codeTreeCache.get(repoId);
    if (cached) {
      setTree(cached);
      setTreeLoading(false);
      setTreeRefreshing(true);
    } else {
      setTree(null);
      setTreeLoading(true);
      setTreeRefreshing(false);
    }
    setTreeError(null);

    api
      .getRepoTree(repoId)
      .then((res) => {
        if (cancelled) return;
        cacheTree(repoId, res);
        setTree(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setTreeError(err instanceof Error ? err.message : 'Failed to load repository tree');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setTreeLoading(false);
          setTreeRefreshing(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [repoId, refreshTick, reloadNonce]);

  const selectedFile = useMemo(
    () => tree?.files.find((fileItem) => fileItem.path === selectedPath),
    [tree, selectedPath],
  );

  // Keep a valid file selected on desktop; on mobile the list is shown first.
  useEffect(() => {
    if (!tree || tree.files.length === 0) return;
    if (selectedPath && tree.files.some((fileItem) => fileItem.path === selectedPath)) {
      return;
    }
    if (!isDesktop) {
      setSelectedPath(null);
      return;
    }
    const firstChanged =
      tree.files.find((fileItem) => fileItem.status !== 'unchanged') ?? tree.files[0];
    setSelectedPath(firstChanged.path);
  }, [tree, isDesktop, selectedPath]);

  useEffect(() => {
    if (!selectedPath) {
      setFile(null);
      setFileError(null);
      setFileLoading(false);
      return;
    }

    let cancelled = false;
    const cacheKey = `${repoId}\0${selectedPath}`;
    const cached = fileCacheRef.current.get(cacheKey);
    if (cached) {
      setFile(cached);
      setFileError(null);
      setFileLoading(false);
    } else {
      setFile(null);
      setFileError(null);
      setFileLoading(true);
    }

    api
      .getRepoFile(repoId, selectedPath)
      .then((res) => {
        if (cancelled) return;
        setBoundedCache(fileCacheRef.current, cacheKey, res, 50);
        setFile(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setFileError(err instanceof Error ? err.message : 'Failed to load file');
        }
      })
      .finally(() => {
        if (!cancelled) setFileLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [repoId, selectedPath, refreshTick, reloadNonce]);

  const hasWorkingDiff = Boolean(selectedFile?.section);
  const hasLastCommitDiff = Boolean(selectedFile?.lastCommitStatus && tree?.lastCommit);

  useEffect(() => {
    setViewMode('source');
    setCopied(false);
  }, [selectedPath]);

  useEffect(() => {
    if (hasWorkingDiff) {
      setDiffScope('working');
    } else if (hasLastCommitDiff) {
      setDiffScope('lastCommit');
    }
    if (viewMode === 'diff' && !hasWorkingDiff && !hasLastCommitDiff) {
      setViewMode('source');
    }
  }, [hasWorkingDiff, hasLastCommitDiff, selectedPath, viewMode]);

  useEffect(() => {
    if (viewMode !== 'diff' || !selectedFile) {
      setDiff(null);
      setDiffError(null);
      setDiffLoading(false);
      return;
    }
    if (diffScope === 'working' && !selectedFile.section) {
      setDiff(null);
      setDiffLoading(false);
      return;
    }
    if (diffScope === 'lastCommit' && !tree?.lastCommit) {
      setDiff(null);
      setDiffLoading(false);
      return;
    }

    let cancelled = false;
    const sectionKey = diffScope === 'working' ? selectedFile.section ?? 'unstaged' : 'HEAD';
    const cacheKey = `${repoId}\0${diffScope}\0${sectionKey}\0${selectedFile.path}\0${contextLines}`;
    const cached = diffCacheRef.current.get(cacheKey);
    if (cached) {
      setDiff(cached);
      setDiffError(null);
      setDiffLoading(false);
    } else {
      setDiff(null);
      setDiffError(null);
      setDiffLoading(true);
    }

    const request =
      diffScope === 'working'
        ? api.getWorkingDiff(
            repoId,
            selectedFile.path,
            selectedFile.section ?? 'unstaged',
            contextLines,
            selectedFile.isUntracked ? 'untracked' : undefined,
          )
        : api.getCommitFileDiff(
            repoId,
            tree!.lastCommit!.sha,
            selectedFile.path,
            contextLines,
          );

    request
      .then((res) => {
        if (cancelled) return;
        setBoundedCache(diffCacheRef.current, cacheKey, res, 40);
        setDiff(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setDiffError(err instanceof Error ? err.message : 'Failed to load diff');
        }
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    repoId,
    viewMode,
    diffScope,
    selectedFile,
    tree,
    contextLines,
    refreshTick,
    reloadNonce,
  ]);

  useEffect(() => {
    codePaneRef.current?.scrollTo({ top: 0 });
    if (!isDesktop && typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, [selectedPath, viewMode, isDesktop]);

  useEffect(() => {
    listPaneRef.current?.scrollTo({ top: 0 });
    if (!isDesktop && typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, [filter, deferredQuery, isDesktop]);

  const counts = useMemo(() => {
    const files = tree?.files ?? [];
    return {
      all: files.length,
      changed: files.filter(
        (fileItem) => fileItem.status !== 'unchanged' && !isAddedStatus(fileItem.status),
      ).length,
      added: files.filter((fileItem) => isAddedStatus(fileItem.status)).length,
    };
  }, [tree]);

  const filteredFiles = useMemo(() => {
    return (tree?.files ?? []).filter((fileItem) => {
      if (filter === 'changed') {
        return fileItem.status !== 'unchanged' && !isAddedStatus(fileItem.status);
      }
      if (filter === 'added') return isAddedStatus(fileItem.status);
      return true;
    });
  }, [tree, filter]);

  const navigationFiles = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase();
    if (!needle) return filteredFiles;
    return filteredFiles.filter((fileItem) => fileItem.path.toLowerCase().includes(needle));
  }, [filteredFiles, deferredQuery]);

  const selectedIndex = navigationFiles.findIndex((fileItem) => fileItem.path === selectedPath);

  const selectRelative = (delta: number) => {
    if (selectedIndex < 0) return;
    const next = navigationFiles[selectedIndex + delta];
    if (!next) return;
    setSelectedPath(next.path);
  };

  const copySource = async () => {
    if (!file?.content) return;
    try {
      await navigator.clipboard.writeText(file.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Ignore clipboard failures on insecure origins.
    }
  };

  return (
    <div className="pb-24 lg:flex lg:h-[calc(100dvh_-_53px_-_1rem_-_env(safe-area-inset-top))] lg:flex-col lg:pb-0">
      <div className="grid grid-cols-1 gap-3 lg:min-h-0 lg:flex-1 lg:grid-cols-[320px_1fr] lg:grid-rows-1 lg:overflow-hidden">
        <div
          className={`flex min-h-0 flex-col ${selectedPath ? 'hidden lg:flex' : 'flex'} lg:min-h-0 lg:overflow-hidden lg:pr-1`}
        >
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[#2b2b2b] bg-[#1e1e1e]">
            <div className="flex items-center justify-between border-b border-[#2b2b2b] px-3 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#8b949e]" />
                <div className="min-w-0">
                  <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[#cccccc]">
                    Explorer
                  </h2>
                  <p className="truncate text-[10px] text-[#8b949e]">
                    {status.repo.name} · {tree?.branch ?? status.branch}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReloadNonce((value) => value + 1)}
                disabled={treeRefreshing}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[#8b949e] hover:bg-[#2a2d2e] hover:text-[#e6edf3] disabled:opacity-50"
                title="Refresh code tree"
                aria-label="Refresh code tree"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${treeRefreshing ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <div className="border-b border-[#2b2b2b] p-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8b949e]" />
                <input
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search files..."
                  className="h-7 w-full rounded-sm border border-[#3c3c3c] bg-[#3c3c3c] py-1 pl-8 pr-7 text-[12px] text-[#cccccc] placeholder-[#8b949e] focus:border-sky-500 focus:outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[#8b949e] hover:bg-[#505050] hover:text-white"
                    aria-label="Clear search"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>

              <div className="mt-1.5 flex flex-wrap gap-1">
                {FILTERS.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setFilter(item.key)}
                    className={`rounded px-2 py-0.5 text-[10px] font-medium transition ${
                      filter === item.key
                        ? 'bg-[#37373d] text-white'
                        : 'text-[#cccccc] hover:bg-[#2a2d2e]'
                    }`}
                  >
                    {item.label} ({counts[item.key]})
                  </button>
                ))}
              </div>
            </div>

            {treeError && (
              <div className="border-b border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200">
                {treeError}
              </div>
            )}

            <div
              ref={listPaneRef}
              className="min-h-0 max-h-[70dvh] flex-1 overflow-y-auto lg:max-h-none"
            >
              {treeLoading && !tree ? (
                <div className="flex min-h-[180px] flex-col items-center justify-center p-6 text-center">
                  <div className="h-5 w-5 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
                  <p className="mt-2 text-[11px] text-[#8b949e]">Scanning repository files...</p>
                </div>
              ) : (
                <CodeExplorer
                  files={filteredFiles}
                  selectedPath={selectedPath}
                  searchQuery={deferredQuery}
                  onSelect={setSelectedPath}
                />
              )}
            </div>

            {tree && (
              <div className="border-t border-[#2b2b2b] px-3 py-1.5 text-[10px] text-[#8b949e]">
                {counts.all.toLocaleString()} files · {counts.changed.toLocaleString()} changed ·{' '}
                {counts.added.toLocaleString()} added
              </div>
            )}
          </div>
        </div>

        <div
          ref={codePaneRef}
          className={`pane-scroll ${selectedPath ? 'block' : 'hidden lg:block'} lg:min-h-0 lg:overflow-y-auto lg:pr-1`}
        >
          {!selectedPath || !selectedFile ? (
            <div className="hidden min-h-[420px] flex-col items-center justify-center rounded-2xl border border-dashed border-[#30363d] bg-[#161b22]/50 p-8 text-center lg:flex">
              <FileCode2 className="h-10 w-10 text-[#484f58]" />
              <h3 className="mt-3 text-sm font-medium text-[#e6edf3]">
                Select a file to inspect its source
              </h3>
              <p className="mt-1 max-w-sm text-xs text-[#8b949e]">
                Browse folders like VS Code, search by path, and filter changed or added files.
              </p>
            </div>
          ) : viewMode === 'source' ? (
            <div className="flex flex-col gap-2">
              <div className="sticky top-[52px] z-20 rounded-lg border border-[#2b2b2b] bg-[#252526] px-3 py-2 shadow-lg lg:top-0">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedPath(null)}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-[#cccccc] hover:bg-[#3c3c3c] lg:hidden"
                      aria-label="Back to files"
                    >
                      <ArrowLeft className="h-4 w-4" />
                    </button>
                    <FileCode2 className="h-4 w-4 shrink-0 text-sky-400" />
                    <span className="min-w-0 truncate text-xs text-[#cccccc]">
                      {fileNameOf(selectedFile.path)}
                    </span>
                    {selectedFile.status !== 'unchanged' && (
                      <FileStatusBadge status={selectedFile.status} showLabel />
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    <button
                      type="button"
                      onClick={() => selectRelative(-1)}
                      disabled={selectedIndex <= 0}
                      className="flex h-6 w-6 items-center justify-center rounded text-[#cccccc] hover:bg-[#3c3c3c] disabled:opacity-35"
                      title="Previous file"
                      aria-label="Previous file"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => selectRelative(1)}
                      disabled={selectedIndex < 0 || selectedIndex >= navigationFiles.length - 1}
                      className="flex h-6 w-6 items-center justify-center rounded text-[#cccccc] hover:bg-[#3c3c3c] disabled:opacity-35"
                      title="Next file"
                      aria-label="Next file"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                    <div className="ml-1 flex items-center rounded border border-[#3c3c3c] bg-[#1e1e1e] p-0.5">
                      <button
                        type="button"
                        onClick={() => setViewMode('source')}
                        className="rounded-sm bg-[#37373d] px-2 py-0.5 text-[10px] font-medium text-white"
                      >
                        Source
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode('diff')}
                        disabled={!hasWorkingDiff && !hasLastCommitDiff}
                        className="rounded-sm px-2 py-0.5 text-[10px] font-medium text-[#cccccc] hover:bg-[#3c3c3c] disabled:opacity-35"
                      >
                        Diff
                      </button>
                    </div>
                  </div>
                </div>

                <div className="mt-1 flex flex-wrap items-center justify-between gap-1.5 border-t border-[#2b2b2b] pt-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-0.5 text-[10px] text-[#8b949e]">
                    {selectedFile.path.split('/').map((part, index, parts) => (
                      <span key={`${part}-${index}`} className="inline-flex items-center gap-0.5">
                        {index > 0 && <ChevronRight className="h-2.5 w-2.5 text-[#6e7681]" />}
                        <span className={index === parts.length - 1 ? 'text-[#cccccc]' : ''}>
                          {part}
                        </span>
                      </span>
                    ))}
                    {selectedIndex >= 0 && (
                      <span className="ml-1 font-mono text-[#6e7681]">
                        ({selectedIndex + 1}/{navigationFiles.length})
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="mr-1 text-[10px] text-[#6e7681]">
                      {file
                        ? `${formatBytes(file.byteSize)} · ${file.lineCount.toLocaleString()} lines`
                        : 'Loading file...'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setWrapSource((value) => !value)}
                      className={`inline-flex h-6 items-center gap-1 rounded px-1.5 text-[10px] font-medium ${
                        wrapSource
                          ? 'bg-[#37373d] text-white'
                          : 'text-[#cccccc] hover:bg-[#3c3c3c]'
                      }`}
                      title="Toggle source line wrapping"
                    >
                      <WrapText className="h-3 w-3" />
                      Wrap {wrapSource ? 'ON' : 'OFF'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void copySource()}
                      disabled={!file?.content}
                      className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[10px] font-medium text-[#cccccc] hover:bg-[#3c3c3c] disabled:opacity-35"
                    >
                      <Copy className="h-3 w-3" />
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>
              </div>

              {fileLoading && !file ? (
                <div className="flex min-h-[320px] flex-col items-center justify-center rounded-2xl border border-[#30363d] bg-[#161b22] p-8 text-center">
                  <div className="h-6 w-6 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
                  <p className="mt-3 text-xs text-[#8b949e]">Reading file...</p>
                </div>
              ) : fileError ? (
                <div className="rounded-2xl border border-rose-500/40 bg-rose-500/10 p-5 text-sm text-rose-200">
                  {fileError}
                </div>
              ) : file ? (
                <SourceCodeViewer file={file} wrap={wrapSource} />
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#30363d] bg-[#161b22] px-3 py-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedPath(null)}
                    className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#30363d] bg-[#21262d] text-[#e6edf3] lg:hidden"
                    aria-label="Back to files"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </button>
                  <FileDiff className="h-4 w-4 text-sky-400" />
                  <span className="text-xs font-semibold text-[#e6edf3]">Diff preview</span>
                  <button
                    type="button"
                    onClick={() => setViewMode('source')}
                    className="rounded-lg border border-[#30363d] bg-[#0d1117] px-2 py-1 text-[11px] font-medium text-[#8b949e] hover:text-[#e6edf3]"
                  >
                    Source
                  </button>
                </div>
                <div className="flex items-center gap-1">
                  {hasWorkingDiff && (
                    <button
                      type="button"
                      onClick={() => setDiffScope('working')}
                      className={`rounded-lg px-2 py-1 text-[11px] font-medium ${
                        diffScope === 'working'
                          ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                          : 'text-[#8b949e] hover:text-[#e6edf3]'
                      }`}
                    >
                      Working
                    </button>
                  )}
                  {hasLastCommitDiff && (
                    <button
                      type="button"
                      onClick={() => setDiffScope('lastCommit')}
                      className={`rounded-lg px-2 py-1 text-[11px] font-medium ${
                        diffScope === 'lastCommit'
                          ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                          : 'text-[#8b949e] hover:text-[#e6edf3]'
                      }`}
                    >
                      Last commit
                    </button>
                  )}
                </div>
              </div>

              <MobileDiffViewer
                diff={diff}
                loading={diffLoading}
                error={diffError}
                contextLines={contextLines}
                onChangeContextLines={setContextLines}
                preferences={diffPreferences}
                onChangePreferences={setDiffPreferences}
                onBack={!isDesktop ? () => setSelectedPath(null) : undefined}
                sectionLabel={diffScope === 'working' ? selectedFile.section : 'last commit'}
                filePositionLabel={
                  selectedIndex >= 0
                    ? `${selectedIndex + 1} / ${navigationFiles.length}`
                    : undefined
                }
                onPrevFile={selectedIndex > 0 ? () => selectRelative(-1) : undefined}
                onNextFile={
                  selectedIndex >= 0 && selectedIndex < navigationFiles.length - 1
                    ? () => selectRelative(1)
                    : undefined
                }
                stickyHeaderTopClassName="top-[52px] lg:top-0"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
