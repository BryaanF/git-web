import { Square, SquareTerminal, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { TerminalEvent } from '../../shared/types.ts';
import { ApiAuthError, api, streamTerminalExec } from '../api.ts';

interface TerminalTabProps {
  repoId: string;
  repoName: string;
}

type EntryKind = 'command' | 'stdout' | 'stderr' | 'system' | 'error' | 'notice' | 'exit';

interface TerminalEntry {
  id: number;
  kind: EntryKind;
  text: string;
  meta?: 'ok' | 'fail';
}

const HISTORY_KEY_PREFIX = 'gitdock_terminal_history:';
const MAX_HISTORY = 50;
const MAX_LINES = 5000;
const MAX_LINE_LENGTH = 4000;
const STICK_THRESHOLD_PX = 48;

// Matches CSI, OSC, and two-character escape sequences.
const ANSI_RE =
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])|\u009B[0-?]*[ -/]*[@-~]/g;

function sanitizeOutput(text: string): string {
  return text
    .replace(ANSI_RE, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function splitLongLine(line: string): string[] {
  if (line.length <= MAX_LINE_LENGTH) return [line];
  const pieces: string[] = [];
  for (let i = 0; i < line.length; i += MAX_LINE_LENGTH) {
    pieces.push(line.slice(i, i + MAX_LINE_LENGTH));
  }
  return pieces;
}

function loadHistory(repoId: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(HISTORY_KEY_PREFIX + repoId);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(-MAX_HISTORY);
  } catch {
    return [];
  }
}

function saveHistory(repoId: string, history: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(HISTORY_KEY_PREFIX + repoId, JSON.stringify(history));
  } catch {
    // Storage unavailable or full; history stays in memory for this session.
  }
}

function entryColor(entry: TerminalEntry): string {
  switch (entry.kind) {
    case 'stdout':
      return 'text-[#e6edf3]';
    case 'stderr':
    case 'error':
      return 'text-rose-300';
    case 'command':
      return 'text-sky-300';
    case 'notice':
    case 'system':
      return 'text-[#8b949e]';
    case 'exit':
      return entry.meta === 'ok' ? 'text-emerald-400' : 'text-rose-300';
  }
}

export function TerminalTab({ repoId, repoName }: TerminalTabProps) {
  const [entries, setEntries] = useState<TerminalEntry[]>([]);
  const [cwd, setCwd] = useState('');
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);

  const nextIdRef = useRef(1);

  const historyRef = useRef<string[]>(loadHistory(repoId));
  const historyIndexRef = useRef<number | null>(null);
  const draftRef = useRef('');

  const runningRef = useRef(false);
  const runIdRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const killTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const stdoutBufRef = useRef('');
  const stderrBufRef = useRef('');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);

  const appendEntries = (items: Array<{ kind: EntryKind; text: string; meta?: 'ok' | 'fail' }>) => {
    if (!mountedRef.current || items.length === 0) return;
    const withIds: TerminalEntry[] = items.map((item) => {
      nextIdRef.current += 1;
      return { id: nextIdRef.current, kind: item.kind, text: item.text, meta: item.meta };
    });
    setEntries((prev) => {
      let next = [...prev, ...withIds];
      if (next.length > MAX_LINES) {
        const overflow = next.length - MAX_LINES;
        next = next.slice(overflow);
        nextIdRef.current += 1;
        next.unshift({
          id: nextIdRef.current,
          kind: 'system',
          text: `… ${overflow} older lines dropped (limit ${MAX_LINES})`,
        });
        if (next.length > MAX_LINES) {
          next = next.slice(next.length - MAX_LINES);
        }
      }
      return next;
    });
  };

  const flushStreamBuffers = () => {
    const items: Array<{ kind: EntryKind; text: string }> = [];
    if (stdoutBufRef.current.length > 0) {
      for (const piece of splitLongLine(stdoutBufRef.current)) {
        items.push({ kind: 'stdout', text: piece });
      }
      stdoutBufRef.current = '';
    }
    if (stderrBufRef.current.length > 0) {
      for (const piece of splitLongLine(stderrBufRef.current)) {
        items.push({ kind: 'stderr', text: piece });
      }
      stderrBufRef.current = '';
    }
    appendEntries(items);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (killTimerRef.current) {
        clearTimeout(killTimerRef.current);
        killTimerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const pushHistory = (command: string) => {
    const prev = historyRef.current;
    if (prev[prev.length - 1] === command) return;
    const next = [...prev, command].slice(-MAX_HISTORY);
    historyRef.current = next;
    saveHistory(repoId, next);
  };

  const clearKillTimer = () => {
    if (killTimerRef.current) {
      clearTimeout(killTimerRef.current);
      killTimerRef.current = null;
    }
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
  };

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    const command = input.trim();
    if (!command || runningRef.current) return;

    const promptPrefix = `${repoName}${cwd ? `/${cwd}` : ''} >`;
    appendEntries([{ kind: 'command', text: `${promptPrefix} ${command}` }]);
    setInput('');
    historyIndexRef.current = null;
    draftRef.current = '';
    pushHistory(command);

    runningRef.current = true;
    setRunning(true);
    runIdRef.current = null;
    stdoutBufRef.current = '';
    stderrBufRef.current = '';
    stickRef.current = true;

    const controller = new AbortController();
    abortRef.current = controller;
    let gotExit = false;

    const handleStreamChunk = (kind: 'stdout' | 'stderr', data: string) => {
      const sanitized = sanitizeOutput(data);
      const bufferRef = kind === 'stdout' ? stdoutBufRef : stderrBufRef;
      const combined = bufferRef.current + sanitized;
      const parts = combined.split(/\r?\n/);
      bufferRef.current = parts.pop() ?? '';
      if (parts.length === 0) return;
      const items: Array<{ kind: EntryKind; text: string }> = [];
      for (const line of parts) {
        for (const piece of splitLongLine(line)) {
          items.push({ kind, text: piece });
        }
      }
      appendEntries(items);
    };

    try {
      await streamTerminalExec(
        repoId,
        cwd ? { command, cwd } : { command },
        {
          signal: controller.signal,
          onEvent: (ev: TerminalEvent) => {
            switch (ev.type) {
              case 'start':
                runIdRef.current = ev.runId;
                break;
              case 'cwd':
                setCwd(ev.cwd);
                break;
              case 'stdout':
              case 'stderr':
                handleStreamChunk(ev.type, ev.data);
                break;
              case 'notice':
                appendEntries([{ kind: 'notice', text: ev.message }]);
                break;
              case 'error':
                appendEntries([{ kind: 'error', text: ev.message }]);
                break;
              case 'exit': {
                gotExit = true;
                flushStreamBuffers();
                clearKillTimer();
                const markers: string[] = [];
                if (ev.timedOut) markers.push('timed out');
                if (ev.killed || ev.aborted) markers.push('stopped');
                if (ev.truncated) markers.push('output truncated');
                const codeLabel = ev.exitCode === null ? 'no exit code' : String(ev.exitCode);
                const duration = `${(ev.durationMs / 1000).toFixed(1)}s`;
                const text = `exited with code ${codeLabel}${markers
                  .map((marker) => ` · ${marker}`)
                  .join('')} · ${duration}`;
                appendEntries([
                  {
                    kind: 'exit',
                    text,
                    meta: ev.exitCode === 0 && markers.length === 0 ? 'ok' : 'fail',
                  },
                ]);
                runningRef.current = false;
                setRunning(false);
                runIdRef.current = null;
                break;
              }
            }
          },
        },
      );
      if (!gotExit) {
        flushStreamBuffers();
        appendEntries([{ kind: 'system', text: 'Connection closed.' }]);
      }
    } catch (err) {
      flushStreamBuffers();
      clearKillTimer();
      if (controller.signal.aborted) {
        appendEntries([{ kind: 'system', text: 'Stopped.' }]);
      } else if (err instanceof ApiAuthError) {
        appendEntries([{ kind: 'error', text: err.message }]);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        appendEntries([{ kind: 'error', text: message }]);
      }
    } finally {
      clearKillTimer();
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      runningRef.current = false;
      setRunning(false);
      runIdRef.current = null;
    }
  };

  const handleStop = async () => {
    const activeRunId = runIdRef.current;
    if (!activeRunId) {
      abortRef.current?.abort();
      return;
    }
    clearKillTimer();
    killTimerRef.current = setTimeout(() => {
      killTimerRef.current = null;
      abortRef.current?.abort();
    }, 2000);
    try {
      await api.killTerminalRun(repoId, activeRunId);
    } catch {
      clearKillTimer();
      abortRef.current?.abort();
    }
  };

  const handleClear = () => {
    setEntries([]);
    stickRef.current = true;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const hist = historyRef.current;
    if (event.key === 'ArrowUp') {
      if (hist.length === 0) return;
      event.preventDefault();
      if (historyIndexRef.current === null) {
        draftRef.current = input;
        historyIndexRef.current = hist.length - 1;
      } else if (historyIndexRef.current > 0) {
        historyIndexRef.current -= 1;
      }
      setInput(hist[historyIndexRef.current]);
    } else if (event.key === 'ArrowDown') {
      if (historyIndexRef.current === null) return;
      event.preventDefault();
      if (historyIndexRef.current < hist.length - 1) {
        historyIndexRef.current += 1;
        setInput(hist[historyIndexRef.current]);
      } else {
        historyIndexRef.current = null;
        setInput(draftRef.current);
      }
    } else if (event.key === 'Escape') {
      historyIndexRef.current = null;
      setInput('');
    }
  };

  const prompt = `${repoName}${cwd ? `/${cwd}` : ''} >`;
  const shellLabel =
    typeof navigator !== 'undefined' && /win/i.test(navigator.platform) ? 'cmd.exe' : 'sh';

  return (
    <section className="flex h-[calc(100dvh-9.5rem)] min-h-[60dvh] flex-col overflow-hidden rounded-2xl border border-[#30363d] bg-[#0d1117] md:h-[calc(100dvh-6.5rem)]">
      <div className="flex items-center justify-between gap-2 border-b border-[#30363d] bg-[#161b22] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <SquareTerminal className="h-4 w-4 shrink-0 text-emerald-400" />
          <span className="truncate text-xs font-semibold text-[#e6edf3]">{repoName}</span>
          <span className="hidden rounded-md border border-[#30363d] bg-[#0d1117] px-1.5 py-0.5 font-mono text-[10px] text-[#8b949e] sm:inline">
            {shellLabel}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleClear}
            title="Clear output"
            aria-label="Clear terminal output"
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[#30363d] bg-[#161b22] px-2 text-[11px] font-medium text-[#8b949e] hover:border-[#484f58] hover:text-[#e6edf3]"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </button>
          {running && (
            <button
              type="button"
              onClick={() => void handleStop()}
              aria-label="Stop running command"
              title="Stop running command"
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20"
            >
              <Square className="h-3 w-3 fill-current" />
              Stop
            </button>
          )}
        </div>
      </div>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto p-3 font-mono text-xs leading-relaxed"
      >
        {entries.length === 0 && (
          <div className="space-y-1 font-mono text-xs text-[#8b949e]">
            <p>Command Prompt is ready in {repoName}.</p>
          </div>
        )}
        {entries.map((entry) => (
          <pre
            key={entry.id}
            className={`whitespace-pre-wrap break-words font-mono ${entryColor(entry)}`}
          >
            {entry.text.length > 0 ? entry.text : '\u00A0'}
          </pre>
        ))}
      </div>

      <form onSubmit={handleSubmit} className="border-t border-[#30363d] bg-[#0d1117] px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="shrink-0 font-mono text-xs text-emerald-400">{prompt}</span>
          <input
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              historyIndexRef.current = null;
            }}
            onKeyDown={handleKeyDown}
            disabled={running}
            autoFocus
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="send"
            placeholder={running ? 'Running…' : 'Type a command and press Enter'}
            className="min-w-0 flex-1 bg-transparent font-mono text-xs text-[#e6edf3] outline-none placeholder-[#484f58]"
          />
        </div>
        <p className="mt-1.5 truncate font-mono text-[10px] text-[#6e7681]">
          Non-interactive commands only · cd stays inside the repository · Enter runs · ↑/↓ history
        </p>
      </form>
    </section>
  );
}
