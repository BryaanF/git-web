import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  RefreshCw,
  Search,
  WrapText,
  X,
} from 'lucide-react';
import {
  Fragment,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type {
  DiffPayload,
  RepoFileContent,
  RepoStatusSummary,
  RepoTreeFile,
  RepoTreeResponse,
} from '../../shared/types.ts';
import { api } from '../api.ts';
import {
  buildSourceLineMarks,
  buildSourceOverviewSegments,
  hasSourceLineMarks,
  type SourceLineMarkKind,
  type SourceLineMarks,
} from '../source-line-marks.ts';
import { CodeExplorer } from './CodeExplorer.tsx';
import {
  MobileDiffViewer,
  getDefaultDiffViewerPreferences,
  type DiffViewerPreferences,
} from './MobileDiffViewer.tsx';
import { FileStatusBadge } from './StatusBadge.tsx';

type CodeFilter = 'all' | 'modified' | 'added' | 'deleted';
type DiffScope = 'working' | 'lastCommit';

const MAX_CACHED_TREES = 5;
const CODE_FILTER_STORAGE_KEY = 'gitdock_code_filter';
const VALID_CODE_FILTERS: readonly CodeFilter[] = ['all', 'modified', 'added', 'deleted'];

function readStoredCodeFilter(): CodeFilter {
  if (typeof window === 'undefined') return 'all';
  const stored = localStorage.getItem(CODE_FILTER_STORAGE_KEY);
  return VALID_CODE_FILTERS.includes(stored as CodeFilter) ? (stored as CodeFilter) : 'all';
}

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
  { key: 'modified', label: 'Modified' },
  { key: 'added', label: 'Added' },
  { key: 'deleted', label: 'Deleted' },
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

function isModifiedStatus(status: RepoTreeFile['status']): boolean {
  return status !== 'unchanged' && status !== 'deleted' && !isAddedStatus(status);
}

function gutterMarkClass(mark: SourceLineMarkKind | undefined): string {
  if (mark === 'added') {
    return 'border-l-2 border-emerald-400/80 bg-emerald-500/15 text-emerald-300';
  }
  if (mark === 'modified') {
    return 'border-l-2 border-amber-400/80 bg-amber-500/15 text-amber-300';
  }
  return 'border-l-2 border-transparent text-[#6e7681]';
}

function contentMarkClass(mark: SourceLineMarkKind | undefined): string {
  if (mark === 'added') return 'bg-emerald-500/10';
  if (mark === 'modified') return 'bg-amber-500/10';
  return '';
}

function DeletedSourceLines({ lines, wrap }: { lines: string[]; wrap: boolean }) {
  return (
    <>
      {lines.map((line, index) => (
        <Fragment key={index}>
          <span
            className="select-none border-r border-[#2b2b2b] border-l-2 border-rose-500/70 bg-[#2d1619] px-3 text-right text-rose-400/90"
            title="Deleted line (not in the current file)"
          >
            −
          </span>
          <span
            className={`bg-[#2d1619] px-3 text-rose-200/90 ${
              wrap ? 'min-w-0 whitespace-pre-wrap break-words' : 'whitespace-pre'
            }`}
          >
            {line.length > 0 ? line : '\u00A0'}
          </span>
        </Fragment>
      ))}
    </>
  );
}

function overviewSegmentClass(kind: SourceLineMarkKind | 'deleted'): string {
  if (kind === 'added') return 'bg-emerald-400';
  if (kind === 'modified') return 'bg-amber-400';
  return 'bg-rose-400';
}

interface OverviewMarkerPosition {
  top: number;
  height: number;
}

interface CodeOverviewRulerProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  marks: SourceLineMarks;
  lineCount: number;
  wrap: boolean;
}

function CodeOverviewRuler({ scrollRef, marks, lineCount, wrap }: CodeOverviewRulerProps) {
  const totalLines = Math.max(1, lineCount);
  const segments = useMemo(() => buildSourceOverviewSegments(marks), [marks]);
  const [thumb, setThumb] = useState({ top: 0, height: 100, visible: false });
  const [markerPositions, setMarkerPositions] = useState<Map<string, OverviewMarkerPosition>>(
    () => new Map(),
  );
  const draggingRef = useRef(false);

  const updateThumb = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const scrollable = element.scrollHeight - element.clientHeight;
    const height =
      element.scrollHeight > 0
        ? Math.min(100, (element.clientHeight / element.scrollHeight) * 100)
        : 100;
    const top = scrollable > 1 ? (element.scrollTop / scrollable) * (100 - height) : 0;
    setThumb((previous) => {
      const visible = scrollable > 1;
      if (
        previous.visible === visible &&
        Math.abs(previous.top - top) < 0.05 &&
        Math.abs(previous.height - height) < 0.05
      ) {
        return previous;
      }
      return { top, height, visible };
    });
  }, [scrollRef]);

  const measureMarkers = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const contentHeight = Math.max(1, element.scrollHeight);
    const containerRect = element.getBoundingClientRect();
    const maxTopPercent = 100 - (2 / Math.max(1, element.clientHeight)) * 100;
    const next = new Map<string, OverviewMarkerPosition>();

    for (const segment of segments) {
      const key = `${segment.kind}-${segment.start}-${segment.end}`;
      const startLine = Math.min(totalLines, Math.max(1, segment.start));
      const endLine = Math.min(totalLines, Math.max(startLine, segment.end));
      const startElement = element.querySelector<HTMLElement>(
        `[data-source-line="${startLine}"]`,
      );
      let topPx: number;
      let heightPx: number;

      if (startElement) {
        const startRect = startElement.getBoundingClientRect();
        if (segment.start > totalLines) {
          // Deletion after the last rendered line: pin it to the bottom.
          topPx = contentHeight - 2;
          heightPx = 2;
        } else {
          topPx = startRect.top - containerRect.top + element.scrollTop;
          const endElement =
            endLine === startLine
              ? startElement
              : element.querySelector<HTMLElement>(`[data-source-line="${endLine}"]`);
          const endRect = endElement?.getBoundingClientRect() ?? startRect;
          heightPx = Math.max(2, endRect.bottom - startRect.top);
        }
      } else {
        // Fallback for unexpected missing rows: estimate from line numbers.
        topPx = ((startLine - 1) / totalLines) * contentHeight;
        heightPx = Math.max(2, (1 / totalLines) * contentHeight);
      }

      if (segment.kind === 'deleted') {
        heightPx = Math.min(4, Math.max(2, heightPx));
      }

      next.set(key, {
        top: Math.max(0, Math.min(maxTopPercent, (topPx / contentHeight) * 100)),
        height: Math.max(0.01, (heightPx / contentHeight) * 100),
      });
    }

    setMarkerPositions((previous) => {
      if (previous.size === next.size) {
        let same = true;
        for (const [key, value] of next) {
          const old = previous.get(key);
          if (
            !old ||
            Math.abs(old.top - value.top) > 0.01 ||
            Math.abs(old.height - value.height) > 0.01
          ) {
            same = false;
            break;
          }
        }
        if (same) return previous;
      }
      return next;
    });
  }, [scrollRef, segments, totalLines]);

  useLayoutEffect(() => {
    measureMarkers();
  }, [measureMarkers, wrap]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const updateLayout = () => {
      updateThumb();
      measureMarkers();
    };
    updateLayout();
    element.addEventListener('scroll', updateThumb, { passive: true });
    const observer = new ResizeObserver(updateLayout);
    observer.observe(element);
    // The scroller's own box is capped; observe the wrapped content so marker
    // positions follow real line heights (fonts/CSS applying, wrap toggles).
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    window.addEventListener('resize', updateLayout);
    return () => {
      element.removeEventListener('scroll', updateThumb);
      observer.disconnect();
      window.removeEventListener('resize', updateLayout);
    };
  }, [scrollRef, updateThumb, measureMarkers]);

  useEffect(() => {
    updateThumb();
  }, [wrap, lineCount, marks, updateThumb]);

  const scrollFromPointer = (clientY: number, track: HTMLElement) => {
    const element = scrollRef.current;
    if (!element) return;
    const rect = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
    element.scrollTop = ratio * (element.scrollHeight - element.clientHeight);
  };

  const scrollPercent = thumb.visible
    ? Math.round((thumb.top / Math.max(1, 100 - thumb.height)) * 100)
    : 0;

  return (
    <div
      role="scrollbar"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={scrollPercent}
      aria-label="Code change overview"
      className="relative w-3.5 shrink-0 cursor-pointer touch-none select-none overflow-hidden border-l border-[#2b2b2b] bg-[#0d1117]"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        draggingRef.current = true;
        scrollFromPointer(event.clientY, event.currentTarget);
      }}
      onPointerMove={(event) => {
        if (draggingRef.current) {
          scrollFromPointer(event.clientY, event.currentTarget);
        }
      }}
      onPointerUp={(event) => {
        draggingRef.current = false;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onPointerCancel={() => {
        draggingRef.current = false;
      }}
    >
      {thumb.visible && (
        <div
          className="pointer-events-none absolute inset-x-1 rounded-full bg-[#484f58]/90"
          style={{ top: `${thumb.top}%`, height: `${thumb.height}%`, minHeight: 18 }}
        />
      )}
      {segments.map((segment) => {
        const start = Math.min(totalLines, Math.max(1, segment.start));
        const end = Math.min(totalLines, Math.max(start, segment.end));
        const fallbackTop = ((start - 1) / totalLines) * 100;
        const fallbackHeight = ((end - start + 1) / totalLines) * 100;
        const measured = markerPositions.get(`${segment.kind}-${segment.start}-${segment.end}`);
        const top = measured?.top ?? fallbackTop;
        const height = measured?.height ?? fallbackHeight;
        return (
          <span
            key={`${segment.kind}-${segment.start}-${segment.end}`}
            className={`pointer-events-none absolute inset-x-[3px] z-10 rounded-[1px] ${overviewSegmentClass(segment.kind)}`}
            style={{ top: `${top}%`, height: `${height}%`, minHeight: 2 }}
          />
        );
      })}
    </div>
  );
}

function SourceCodeViewer({
  file,
  wrap,
  marks,
}: {
  file: RepoFileContent;
  wrap: boolean;
  marks: SourceLineMarks | null;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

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
  const deletions = marks?.deletions;
  const trailingDeleted = deletions?.get(lines.length + 1) ?? [];
  const showMarks = hasSourceLineMarks(marks);

  const codeBody =
    showMarks && marks ? (
      <div
        className={`py-2 font-mono text-xs leading-5 ${
          wrap ? 'min-w-full' : 'w-max min-w-full'
        }`}
        style={{
          fontSize: 12,
          display: 'grid',
          gridTemplateColumns: wrap ? 'auto minmax(0, 1fr)' : 'auto minmax(max-content, 1fr)',
        }}
      >
        {lines.map((line, index) => {
          const lineNumber = index + 1;
          const mark = marks.lines.get(lineNumber);
          const deletedBefore = deletions?.get(lineNumber) ?? [];
          return (
            <Fragment key={lineNumber}>
              {deletedBefore.length > 0 && (
                <DeletedSourceLines lines={deletedBefore} wrap={wrap} />
              )}
              <span
                className={`select-none border-r border-[#2b2b2b] px-3 text-right tabular-nums ${gutterMarkClass(mark)}`}
                title={
                  mark === 'added'
                    ? 'Added line'
                    : mark === 'modified'
                      ? 'Modified line'
                      : undefined
                }
              >
                {lineNumber}
              </span>
              <span
                data-source-line={lineNumber}
                className={`px-3 text-[#d4d4d4] ${
                  wrap ? 'min-w-0 whitespace-pre-wrap break-words' : 'whitespace-pre'
                } ${contentMarkClass(mark)}`}
              >
                {line.length > 0 ? line : '\u00A0'}
              </span>
            </Fragment>
          );
        })}
        {trailingDeleted.length > 0 && <DeletedSourceLines lines={trailingDeleted} wrap={wrap} />}
      </div>
    ) : (
      <div className="flex min-w-full font-mono text-xs leading-5" style={{ fontSize: 12 }}>
        <pre
          aria-hidden="true"
          className="shrink-0 select-none border-r border-[#2b2b2b] bg-[#1e1e1e] px-3 py-2 text-right text-[#6e7681]"
        >
          {Array.from({ length: lines.length }, (_, index) => String(index + 1)).join('\n')}
        </pre>
        <pre
          className={`min-w-0 flex-1 px-3 py-2 text-[#d4d4d4] ${
            wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
          }`}
        >
          {displayContent}
        </pre>
      </div>
    );

  return (
    <div className="overflow-hidden rounded-lg border border-[#2b2b2b] bg-[#1e1e1e]">
      {file.note && (
        <div className="border-b border-[#2b2b2b] bg-[#252526] px-3 py-2 text-[11px] text-amber-200">
          {file.note}
        </div>
      )}
      {showMarks && marks ? (
        <div className="flex items-stretch">
          <div
            ref={scrollRef}
            className="source-scroll min-w-0 max-h-[70dvh] flex-1 overflow-auto lg:max-h-[calc(100dvh-11rem)]"
          >
            {codeBody}
          </div>
          <CodeOverviewRuler
            scrollRef={scrollRef}
            marks={marks}
            lineCount={lines.length}
            wrap={wrap}
          />
        </div>
      ) : (
        <div className="overflow-auto">{codeBody}</div>
      )}
    </div>
  );
}

interface FilePaneHeaderProps {
  selectedFile: RepoTreeFile;
  selectedIndex: number;
  navigationCount: number;
  viewMode: 'source' | 'diff';
  onChangeViewMode: (mode: 'source' | 'diff') => void;
  hasWorkingDiff: boolean;
  hasLastCommitDiff: boolean;
  diffScope: DiffScope;
  onChangeDiffScope: (scope: DiffScope) => void;
  sourceMarks: SourceLineMarks | null;
  file: RepoFileContent | null;
  wrapSource: boolean;
  onToggleWrapSource: () => void;
  copied: boolean;
  onCopySource: () => void;
  onBack: () => void;
  onPrevious: () => void;
  onNext: () => void;
  canPrevious: boolean;
  canNext: boolean;
}

function FilePaneHeader({
  selectedFile,
  selectedIndex,
  navigationCount,
  viewMode,
  onChangeViewMode,
  hasWorkingDiff,
  hasLastCommitDiff,
  diffScope,
  onChangeDiffScope,
  sourceMarks,
  file,
  wrapSource,
  onToggleWrapSource,
  copied,
  onCopySource,
  onBack,
  onPrevious,
  onNext,
  canPrevious,
  canNext,
}: FilePaneHeaderProps) {
  const segmentedContainerClass =
    'flex items-center rounded-lg border border-[#30363d] bg-[#0d1117] p-0.5';
  const segmentedButtonBaseClass =
    'h-6 rounded-md px-2.5 text-[11px] font-medium transition-colors';

  return (
    <div className="sticky top-[52px] z-20 rounded-xl border border-[#30363d] bg-[#161b22] px-3 py-2 lg:top-0">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[#8b949e] hover:bg-[#21262d] hover:text-[#e6edf3] lg:hidden"
            aria-label="Back to files"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <FileCode2 className="h-4 w-4 shrink-0 text-sky-400" />
          <span className="min-w-0 truncate text-xs font-semibold text-[#e6edf3]">
            {fileNameOf(selectedFile.path)}
          </span>
          {selectedFile.status !== 'unchanged' && (
            <FileStatusBadge status={selectedFile.status} showLabel />
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          <button
            type="button"
            onClick={onPrevious}
            disabled={!canPrevious}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[#8b949e] hover:bg-[#21262d] hover:text-[#e6edf3] disabled:opacity-35"
            title="Previous file"
            aria-label="Previous file"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onNext}
            disabled={!canNext}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[#8b949e] hover:bg-[#21262d] hover:text-[#e6edf3] disabled:opacity-35"
            title="Next file"
            aria-label="Next file"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
          <div className={`ml-1 ${segmentedContainerClass}`}>
            <button
              type="button"
              onClick={() => onChangeViewMode('source')}
              aria-pressed={viewMode === 'source'}
              className={`${segmentedButtonBaseClass} ${
                viewMode === 'source'
                  ? 'bg-[#21262d] text-[#e6edf3]'
                  : 'text-[#8b949e] hover:text-[#e6edf3]'
              }`}
            >
              Source
            </button>
            <button
              type="button"
              onClick={() => onChangeViewMode('diff')}
              disabled={!hasWorkingDiff && !hasLastCommitDiff}
              aria-pressed={viewMode === 'diff'}
              className={`${segmentedButtonBaseClass} disabled:opacity-35 ${
                viewMode === 'diff'
                  ? 'bg-[#21262d] text-[#e6edf3]'
                  : 'text-[#8b949e] hover:text-[#e6edf3]'
              }`}
            >
              Diff
            </button>
          </div>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[#30363d] pt-2">
        <div className="flex min-w-0 flex-wrap items-center gap-0.5 text-[10px] text-[#8b949e]">
          {selectedFile.path.split('/').map((part, index, parts) => (
            <span key={`${part}-${index}`} className="inline-flex items-center gap-0.5">
              {index > 0 && <ChevronRight className="h-2.5 w-2.5 text-[#6e7681]" />}
              <span className={index === parts.length - 1 ? 'text-[#e6edf3]' : ''}>{part}</span>
            </span>
          ))}
          {selectedIndex >= 0 && (
            <span className="ml-1 font-mono text-[#6e7681]">
              ({selectedIndex + 1}/{navigationCount})
            </span>
          )}
        </div>

        {viewMode === 'source' ? (
          <div className="flex flex-wrap items-center justify-end gap-1">
            {hasSourceLineMarks(sourceMarks) && (
              <span
                className="mr-1 inline-flex items-center gap-1.5 rounded border border-[#30363d] bg-[#0d1117] px-1.5 py-0.5 text-[10px]"
                title="Line markers from uncommitted changes against HEAD"
              >
                <span
                  className="inline-flex items-center gap-0.5 text-emerald-300"
                  title={`${sourceMarks.addedCount} added line${sourceMarks.addedCount === 1 ? '' : 's'}`}
                >
                  <span className="h-2 w-2 rounded-[2px] bg-emerald-400/80" />
                  {`+${sourceMarks.addedCount}`}
                </span>
                <span
                  className="inline-flex items-center gap-0.5 text-amber-300"
                  title={`${sourceMarks.modifiedCount} modified line${sourceMarks.modifiedCount === 1 ? '' : 's'}`}
                >
                  <span className="h-2 w-2 rounded-[2px] bg-amber-400/80" />
                  {`~${sourceMarks.modifiedCount}`}
                </span>
                <span
                  className="inline-flex items-center gap-0.5 text-rose-300"
                  title={`${sourceMarks.deletedCount} deleted line${sourceMarks.deletedCount === 1 ? '' : 's'}`}
                >
                  <span className="h-2 w-2 rounded-[2px] bg-rose-500/80" />
                  {`−${sourceMarks.deletedCount}`}
                </span>
              </span>
            )}
            <span className="mr-1 text-[10px] text-[#6e7681]">
              {file
                ? `${formatBytes(file.byteSize)} · ${file.lineCount.toLocaleString()} lines`
                : 'Loading file...'}
            </span>
            <button
              type="button"
              onClick={onToggleWrapSource}
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium ${
                wrapSource
                  ? 'bg-[#21262d] text-[#e6edf3]'
                  : 'text-[#8b949e] hover:bg-[#21262d] hover:text-[#e6edf3]'
              }`}
              title="Toggle source line wrapping"
            >
              <WrapText className="h-3 w-3" />
              Wrap {wrapSource ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              onClick={onCopySource}
              disabled={!file?.content}
              className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-[#8b949e] hover:bg-[#21262d] hover:text-[#e6edf3] disabled:opacity-35"
            >
              <Copy className="h-3 w-3" />
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-1">
            {(hasWorkingDiff || hasLastCommitDiff) && (
              <div className={segmentedContainerClass}>
                {hasWorkingDiff && (
                  <button
                    type="button"
                    onClick={() => onChangeDiffScope('working')}
                    aria-pressed={diffScope === 'working'}
                    className={`${segmentedButtonBaseClass} ${
                      diffScope === 'working'
                        ? 'bg-[#21262d] text-[#e6edf3]'
                        : 'text-[#8b949e] hover:text-[#e6edf3]'
                    }`}
                  >
                    Working
                  </button>
                )}
                {hasLastCommitDiff && (
                  <button
                    type="button"
                    onClick={() => onChangeDiffScope('lastCommit')}
                    aria-pressed={diffScope === 'lastCommit'}
                    className={`${segmentedButtonBaseClass} ${
                      diffScope === 'lastCommit'
                        ? 'bg-[#21262d] text-[#e6edf3]'
                        : 'text-[#8b949e] hover:text-[#e6edf3]'
                    }`}
                  >
                    Last commit
                  </button>
                )}
              </div>
            )}
          </div>
        )}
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
  const [filter, setFilter] = useState<CodeFilter>(readStoredCodeFilter);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [file, setFile] = useState<RepoFileContent | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [wrapSource, setWrapSource] = useState(true);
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
  const [sourceMarks, setSourceMarks] = useState<SourceLineMarks | null>(null);

  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : false,
  );
  const [reloadNonce, setReloadNonce] = useState(0);

  const fileCacheRef = useRef<Map<string, RepoFileContent>>(new Map());
  const diffCacheRef = useRef<Map<string, DiffPayload>>(new Map());
  const marksCacheRef = useRef<Map<string, SourceLineMarks>>(new Map());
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
    marksCacheRef.current.clear();
    setSelectedPath(null);
    setFile(null);
    setFileError(null);
    setFileLoading(false);
    setSourceMarks(null);
    setDiff(null);
    setDiffError(null);
    setDiffLoading(false);
    setViewMode('source');
    setQuery('');
  }, [repoId]);

  useEffect(() => {
    localStorage.setItem(CODE_FILTER_STORAGE_KEY, filter);
  }, [filter]);

  // Cached content is immediately available on tab switches, but SSE refreshes
  // must re-read the worktree.
  useEffect(() => {
    fileCacheRef.current.clear();
    diffCacheRef.current.clear();
    marksCacheRef.current.clear();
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

  // Source-view line markers mirror the working tree against HEAD so large
  // refactors can be spotted without opening the diff view.
  useEffect(() => {
    if (
      viewMode !== 'source' ||
      !selectedFile?.section ||
      selectedFile.status === 'conflicted' ||
      !file ||
      file.isBinary ||
      file.isTooLarge ||
      file.source !== 'worktree'
    ) {
      setSourceMarks(null);
      return;
    }

    let cancelled = false;
    const cacheKey = `${repoId}\0${selectedFile.section}\0${selectedFile.path}`;
    const cached = marksCacheRef.current.get(cacheKey);
    if (cached) {
      setSourceMarks(cached);
      return;
    }

    setSourceMarks(null);
    api
      .getWorkingDiff(
        repoId,
        selectedFile.path,
        selectedFile.section,
        0,
        selectedFile.isUntracked ? 'untracked' : undefined,
        'head',
      )
      .then((diff) => {
        if (cancelled) return;
        const next = buildSourceLineMarks(diff);
        setBoundedCache(marksCacheRef.current, cacheKey, next, 40);
        setSourceMarks(next);
      })
      .catch(() => {
        if (!cancelled) setSourceMarks(null);
      });

    return () => {
      cancelled = true;
    };
  }, [repoId, viewMode, selectedFile, file, refreshTick, reloadNonce]);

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
      modified: files.filter((fileItem) => isModifiedStatus(fileItem.status)).length,
      added: files.filter((fileItem) => isAddedStatus(fileItem.status)).length,
      deleted: files.filter((fileItem) => fileItem.status === 'deleted').length,
    };
  }, [tree]);

  const filteredFiles = useMemo(() => {
    return (tree?.files ?? []).filter((fileItem) => {
      if (filter === 'modified') return isModifiedStatus(fileItem.status);
      if (filter === 'added') return isAddedStatus(fileItem.status);
      if (filter === 'deleted') return fileItem.status === 'deleted';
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
                {counts.all.toLocaleString()} files · {counts.modified.toLocaleString()} modified ·{' '}
                {counts.added.toLocaleString()} added · {counts.deleted.toLocaleString()} deleted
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
                Browse folders like VS Code, search by path, and filter modified, added, or deleted files.
              </p>
            </div>
          ) : viewMode === 'source' ? (
            <div className="flex flex-col gap-2">
              <FilePaneHeader
                selectedFile={selectedFile}
                selectedIndex={selectedIndex}
                navigationCount={navigationFiles.length}
                viewMode={viewMode}
                onChangeViewMode={setViewMode}
                hasWorkingDiff={hasWorkingDiff}
                hasLastCommitDiff={hasLastCommitDiff}
                diffScope={diffScope}
                onChangeDiffScope={setDiffScope}
                sourceMarks={sourceMarks}
                file={file}
                wrapSource={wrapSource}
                onToggleWrapSource={() => setWrapSource((value) => !value)}
                copied={copied}
                onCopySource={() => void copySource()}
                onBack={() => setSelectedPath(null)}
                onPrevious={() => selectRelative(-1)}
                onNext={() => selectRelative(1)}
                canPrevious={selectedIndex > 0}
                canNext={selectedIndex >= 0 && selectedIndex < navigationFiles.length - 1}
              />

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
                <SourceCodeViewer file={file} wrap={wrapSource} marks={sourceMarks} />
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <FilePaneHeader
                selectedFile={selectedFile}
                selectedIndex={selectedIndex}
                navigationCount={navigationFiles.length}
                viewMode={viewMode}
                onChangeViewMode={setViewMode}
                hasWorkingDiff={hasWorkingDiff}
                hasLastCommitDiff={hasLastCommitDiff}
                diffScope={diffScope}
                onChangeDiffScope={setDiffScope}
                sourceMarks={sourceMarks}
                file={file}
                wrapSource={wrapSource}
                onToggleWrapSource={() => setWrapSource((value) => !value)}
                copied={copied}
                onCopySource={() => void copySource()}
                onBack={() => setSelectedPath(null)}
                onPrevious={() => selectRelative(-1)}
                onNext={() => selectRelative(1)}
                canPrevious={selectedIndex > 0}
                canNext={selectedIndex >= 0 && selectedIndex < navigationFiles.length - 1}
              />

              <MobileDiffViewer
                diff={diff}
                loading={diffLoading}
                error={diffError}
                contextLines={contextLines}
                onChangeContextLines={setContextLines}
                preferences={diffPreferences}
                onChangePreferences={setDiffPreferences}
                embeddedHeader
                sectionLabel={diffScope === 'working' ? selectedFile.section : 'last commit'}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
