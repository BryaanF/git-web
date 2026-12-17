import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TerminalEvent, TerminalExitEvent } from '../shared/types.ts';

export const TERMINAL_TIMEOUT_MS = 5 * 60_000;
export const TERMINAL_MAX_OUTPUT_BYTES = 1024 * 1024;
export const TERMINAL_MAX_CONCURRENT_PER_REPO = 2;
export const TERMINAL_MAX_COMMAND_LENGTH = 4096;
export const TERMINAL_KILL_FALLBACK_MS = 2000;

export type TerminalInputErrorCode =
  | 'invalid_command'
  | 'invalid_cwd'
  | 'cwd_outside_repo'
  | 'cwd_not_directory';

export class TerminalInputError extends Error {
  readonly code: TerminalInputErrorCode;

  constructor(code: TerminalInputErrorCode, message: string) {
    super(message);
    this.name = 'TerminalInputError';
    this.code = code;
  }
}

export class TerminalBusyError extends Error {
  readonly code = 'TERMINAL_BUSY';

  constructor(message = 'Too many commands are already running in this repository. Stop one or wait for it to finish.') {
    super(message);
    this.name = 'TerminalBusyError';
  }
}

export type TerminalEmitter = (event: TerminalEvent) => void | Promise<void>;

export interface TerminalLimits {
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxConcurrentRuns?: number;
  killFallbackMs?: number;
  spawnImpl?: typeof spawn;
}

export interface TerminalExecutionInput {
  repoId: string;
  repoPath: string;
  command: string;
  cwd?: string;
}

export interface PreparedTerminalExecution {
  runId: string;
  command: string;
  cwd: string;
  isCd: boolean;
  run: (emit: TerminalEmitter, signal?: AbortSignal) => Promise<void>;
}

interface ActiveRun {
  runId: string;
  repoId: string;
  child: ChildProcess | null;
  killTree: () => void;
  killed: boolean;
  settled: boolean;
}

const activeRuns = new Map<string, ActiveRun>();

function looksAbsolutePath(raw: string): boolean {
  if (path.isAbsolute(raw)) return true;
  if (raw.startsWith('/') || raw.startsWith('\\')) return true;
  if (/^[a-zA-Z]:/.test(raw)) return true;
  return false;
}

/**
 * Resolves a repository-relative cwd to a real directory inside the repo.
 * Lexical resolution is followed by realpath containment so symlinks/junctions
 * cannot escape the repository root.
 */
export async function resolveTerminalCwd(
  repoRoot: string,
  requestedCwd?: string,
): Promise<{ absPath: string; relPath: string }> {
  const raw = typeof requestedCwd === 'string' ? requestedCwd : '';
  if (/[\0\r\n]/.test(raw)) {
    throw new TerminalInputError('invalid_cwd', 'Working directory must not contain control characters');
  }
  const trimmed = raw.trim();
  const displayRequested = trimmed || '.';

  if (looksAbsolutePath(trimmed)) {
    throw new TerminalInputError('cwd_outside_repo', 'Working directory must stay inside the repository');
  }

  const rootAbs = path.resolve(repoRoot);
  const normalized = trimmed.replace(/\\/g, '/');
  const segments = normalized.split('/').filter((seg) => seg.length > 0);
  const lexicalTarget = segments.length === 0 ? rootAbs : path.resolve(rootAbs, segments.join(path.sep));
  const lexicalRel = path.relative(rootAbs, lexicalTarget);

  if (
    lexicalRel.startsWith('..') ||
    path.isAbsolute(lexicalRel) ||
    lexicalRel.split(path.sep).includes('.git')
  ) {
    throw new TerminalInputError('cwd_outside_repo', 'Working directory must stay inside the repository');
  }

  let realRoot: string;
  try {
    realRoot = await fs.realpath(rootAbs);
  } catch {
    throw new TerminalInputError('cwd_not_directory', `Repository root is not accessible: ${displayRequested}`);
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(lexicalTarget);
  } catch {
    throw new TerminalInputError('cwd_not_directory', `No such directory: ${displayRequested}`);
  }

  const rel = path.relative(realRoot, realTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep).includes('.git')) {
    throw new TerminalInputError('cwd_outside_repo', 'Working directory must stay inside the repository');
  }

  let stat;
  try {
    stat = await fs.stat(realTarget);
  } catch {
    throw new TerminalInputError('cwd_not_directory', `No such directory: ${displayRequested}`);
  }
  if (!stat.isDirectory()) {
    throw new TerminalInputError('cwd_not_directory', `Not a directory: ${displayRequested}`);
  }

  return {
    absPath: realTarget,
    relPath: rel === '' ? '' : rel.split(path.sep).join('/'),
  };
}

/**
 * Recognises a simple `cd [target]` builtin. Anything containing shell
 * metacharacters or stray quotes returns null so it runs in the shell instead.
 */
export function parseCdCommand(command: string): { target: string } | null {
  const trimmed = command.trim();
  const match = /^cd(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;

  const remainder = (match[1] ?? '').trim();
  if (!remainder) return { target: '' };

  if (remainder.startsWith('"') && remainder.endsWith('"') && remainder.length >= 2) {
    const inner = remainder.slice(1, -1);
    if (inner.includes('"')) return null;
    return { target: inner.trim() };
  }
  if (remainder.includes('"') || /[&|;<>^]/.test(remainder)) {
    return null;
  }
  return { target: remainder };
}

export function countActiveTerminalRuns(repoId?: string): number {
  if (repoId === undefined) return activeRuns.size;
  let count = 0;
  for (const entry of activeRuns.values()) {
    if (entry.repoId === repoId) count += 1;
  }
  return count;
}

export function killTerminalRun(repoId: string, runId: string): boolean {
  const entry = activeRuns.get(runId);
  if (!entry || entry.repoId !== repoId) return false;
  entry.killed = true;
  entry.killTree();
  return true;
}

export function killAllTerminalRuns(): void {
  for (const entry of activeRuns.values()) {
    entry.killed = true;
    entry.killTree();
  }
}

function formatLimitLabel(maxOutputBytes: number): string {
  if (maxOutputBytes === 1024 * 1024) return '1 MiB';
  if (maxOutputBytes >= 1024 && maxOutputBytes % 1024 === 0) return `${maxOutputBytes / 1024} KiB`;
  return `${maxOutputBytes} bytes`;
}

export async function prepareTerminalExecution(
  input: TerminalExecutionInput,
  limits: TerminalLimits = {},
): Promise<PreparedTerminalExecution> {
  const rawCommand = typeof input.command === 'string' ? input.command : '';
  const command = rawCommand.trim();
  if (!command) {
    throw new TerminalInputError('invalid_command', 'Command is required');
  }
  if (command.length > TERMINAL_MAX_COMMAND_LENGTH) {
    throw new TerminalInputError(
      'invalid_command',
      `Command exceeds the ${TERMINAL_MAX_COMMAND_LENGTH} character limit`,
    );
  }
  if (/[\0\r\n]/.test(command)) {
    throw new TerminalInputError('invalid_command', 'Command must not contain NUL or newline characters');
  }
  if (input.cwd !== undefined && typeof input.cwd !== 'string') {
    throw new TerminalInputError('invalid_cwd', 'cwd must be a string');
  }

  const resolved = await resolveTerminalCwd(input.repoPath, input.cwd);
  const cdInfo = parseCdCommand(command);
  const runId = crypto.randomUUID();

  if (cdInfo) {
    return {
      runId,
      command,
      cwd: resolved.relPath,
      isCd: true,
      run: async (emit) => {
        const startedAt = Date.now();
        let chain: Promise<void> = Promise.resolve();
        const send = (event: TerminalEvent): Promise<void> => {
          chain = chain
            .then(async () => {
              try {
                await emit(event);
              } catch {
                // Ignore client-side write failures; the process is already finishing.
              }
            })
            .catch(() => {});
          return chain;
        };

        await send({
          type: 'start',
          runId,
          command,
          cwd: resolved.relPath,
          repoId: input.repoId,
          startedAt: new Date(startedAt).toISOString(),
        });

        const baseRel = resolved.relPath;
        const target = cdInfo.target;
        let next: { absPath: string; relPath: string } | null = null;
        let failure: 'outside' | 'missing' | 'not_directory' = 'missing';

        if (target === '') {
          try {
            next = await resolveTerminalCwd(input.repoPath, '');
          } catch {
            failure = 'outside';
          }
        } else if (looksAbsolutePath(target)) {
          failure = 'outside';
        } else {
          const combined = baseRel
            ? `${baseRel}/${target.replace(/\\/g, '/')}`
            : target.replace(/\\/g, '/');
          try {
            next = await resolveTerminalCwd(input.repoPath, combined);
          } catch (err) {
            if (err instanceof TerminalInputError) {
              if (err.code === 'cwd_outside_repo') failure = 'outside';
              else if (err.code === 'cwd_not_directory') {
                failure = err.message.startsWith('Not a directory') ? 'not_directory' : 'missing';
              }
            }
          }
        }

        if (next) {
          await send({ type: 'cwd', cwd: next.relPath });
          await send({
            type: 'exit',
            exitCode: 0,
            signal: null,
            durationMs: Math.max(0, Date.now() - startedAt),
          });
          return;
        }

        let message: string;
        if (failure === 'outside') {
          message = 'cd: cannot leave repository root\n';
        } else if (failure === 'not_directory') {
          message = `cd: not a directory: ${target}\n`;
        } else {
          message = `cd: no such directory: ${target}\n`;
        }
        await send({ type: 'cwd', cwd: baseRel });
        await send({ type: 'stderr', data: message });
        await send({
          type: 'exit',
          exitCode: 1,
          signal: null,
          durationMs: Math.max(0, Date.now() - startedAt),
        });
      },
    };
  }

  const maxConcurrent = limits.maxConcurrentRuns ?? TERMINAL_MAX_CONCURRENT_PER_REPO;
  if (countActiveTerminalRuns(input.repoId) >= maxConcurrent) {
    throw new TerminalBusyError();
  }

  const timeoutMs = limits.timeoutMs ?? TERMINAL_TIMEOUT_MS;
  const maxOutputBytes = limits.maxOutputBytes ?? TERMINAL_MAX_OUTPUT_BYTES;
  const killFallbackMs = limits.killFallbackMs ?? TERMINAL_KILL_FALLBACK_MS;
  const spawnImpl = limits.spawnImpl ?? spawn;

  const entry: ActiveRun = {
    runId,
    repoId: input.repoId,
    child: null,
    killTree: () => {},
    killed: false,
    settled: false,
  };
  // Reserve the per-repo slot synchronously so concurrent requests see it.
  activeRuns.set(runId, entry);

  const limitLabel = formatLimitLabel(maxOutputBytes);

  return {
    runId,
    command,
    cwd: resolved.relPath,
    isCd: false,
    run: async (emit, signal) => {
      const startedAt = Date.now();
      let writeChain: Promise<void> = Promise.resolve();
      const send = (event: TerminalEvent): Promise<void> => {
        writeChain = writeChain
          .then(async () => {
            try {
              await emit(event);
            } catch {
              // Swallow sink failures so process bookkeeping always completes.
            }
          })
          .catch(() => {});
        return writeChain;
      };

      try {
        await send({
          type: 'start',
          runId,
          command,
          cwd: resolved.relPath,
          repoId: input.repoId,
          startedAt: new Date(startedAt).toISOString(),
        });

        if (signal?.aborted) {
          await send({
            type: 'exit',
            exitCode: null,
            signal: null,
            durationMs: Math.max(0, Date.now() - startedAt),
            aborted: true,
          });
          return;
        }
        if (entry.killed) {
          await send({
            type: 'exit',
            exitCode: null,
            signal: null,
            durationMs: Math.max(0, Date.now() - startedAt),
            killed: true,
          });
          return;
        }

        const isWin = process.platform === 'win32';
        let child: ChildProcess;
        try {
          if (isWin) {
            const comspec = process.env.ComSpec || 'cmd.exe';
            // cmd.exe caches its output code page at startup, so a plain
            // `chcp 65001>nul & ...` prefix still leaves builtin `echo` writing
            // OEM (CP437) bytes (verified on Windows 11). Instead the outer cmd
            // switches to UTF-8 and launches a second, inner cmd (which starts
            // under CP 65001) that executes the user command verbatim. The
            // command travels via an env var expanded with delayed expansion
            // (`!VAR!`, /v:on), which is not re-parsed for command separators
            // or quotes, keeping user quoting intact.
            const innerCommand =
              `chcp 65001>nul & "${comspec}" /d /s /c "!GITDOCK_TERM_CMD!"`;
            child = spawnImpl(
              comspec,
              ['/d', '/v:on', '/s', '/c', `"${innerCommand}"`],
              {
                cwd: resolved.absPath,
                shell: false,
                windowsHide: true,
                windowsVerbatimArguments: true,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: { ...process.env, GITDOCK_TERM_CMD: command },
              },
            );
          } else {
            child = spawnImpl('/bin/sh', ['-c', command], {
              cwd: resolved.absPath,
              shell: false,
              detached: true,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
              env: process.env,
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await send({ type: 'error', message: `Failed to start shell: ${message}` });
          await send({
            type: 'exit',
            exitCode: null,
            signal: null,
            durationMs: Math.max(0, Date.now() - startedAt),
          });
          return;
        }

        entry.child = child;
        const spawnedAt = Date.now();

        await new Promise<void>((resolveRun) => {
          let settled = false;
          let timedOut = false;
          let aborted = false;
          let truncated = false;
          let noticeSent = false;
          let emittedBytes = 0;
          let killRequested = false;
          let killFallbackTimer: ReturnType<typeof setTimeout> | null = null;
          let forceFinalizeTimer: ReturnType<typeof setTimeout> | null = null;
          let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
          let deferredKillTimer: ReturnType<typeof setTimeout> | null = null;
          let backupKillTimer: ReturnType<typeof setTimeout> | null = null;
          let outDecoder = new TextDecoder('utf-8');
          let errDecoder = new TextDecoder('utf-8');
          let finalize: (exitCode: number | null, exitSignal: string | null) => void = () => {};

          const doKill = () => {
            if (killRequested) return;
            killRequested = true;
            const pid = child.pid;
            if (isWin) {
              const runTaskkill = () => {
                if (settled) return;
                if (pid != null) {
                  try {
                    const tk = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
                      shell: false,
                      windowsHide: true,
                      stdio: 'ignore',
                    });
                    tk.on('error', () => {
                      try {
                        child.kill();
                      } catch {
                        // Child already gone
                      }
                    });
                    tk.on('close', () => {
                      try {
                        child.kill();
                      } catch {
                        // Child already gone
                      }
                    });
                  } catch {
                    try {
                      child.kill();
                    } catch {
                      // Child already gone
                    }
                  }
                } else {
                  try {
                    child.kill();
                  } catch {
                    // Child already gone
                  }
                }
              };
              // On Windows the wrapper is an outer cmd that launches an inner
              // cmd for the user command. Killing in the first few ms can race
              // the inner cmd creation and orphan grandchildren, so give the
              // wrapper a brief moment to finish spawning before taskkill /T.
              const elapsed = Date.now() - spawnedAt;
              if (elapsed < 120) {
                deferredKillTimer = setTimeout(runTaskkill, 120 - elapsed);
              } else {
                runTaskkill();
              }
              // If taskkill /T raced the inner cmd spawn and missed the child
              // tree, kill any remaining cmd children of the wrapper by parent
              // PID (a dead parent's children still report its PID).
              if (pid != null) {
                backupKillTimer = setTimeout(() => {
                  backupKillTimer = null;
                  if (settled) return;
                  const script =
                    `$ErrorActionPreference='SilentlyContinue'; ` +
                    `$p = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | Select-Object -ExpandProperty ProcessId); ` +
                    `foreach ($id in $p) { taskkill /pid $id /T /F | Out-Null }; ` +
                    `taskkill /pid ${pid} /T /F | Out-Null`;
                  try {
                    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
                      shell: false,
                      windowsHide: true,
                      stdio: 'ignore',
                    });
                  } catch {
                    // Best-effort backup; the kill fallback timer still runs.
                  }
                }, 350);
              }
            } else if (pid != null) {
              try {
                process.kill(-pid, 'SIGKILL');
              } catch {
                try {
                  child.kill('SIGKILL');
                } catch {
                  // Child already gone
                }
              }
            } else {
              try {
                child.kill('SIGKILL');
              } catch {
                // Child already gone
              }
            }

            if (killFallbackTimer) clearTimeout(killFallbackTimer);
            killFallbackTimer = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                // Child already gone
              }
              try {
                child.stdout?.destroy();
              } catch {
                // Ignore
              }
              try {
                child.stderr?.destroy();
              } catch {
                // Ignore
              }
              if (!settled) {
                forceFinalizeTimer = setTimeout(() => {
                  finalize(null, 'SIGKILL');
                }, 1000);
              }
            }, killFallbackMs);
          };

          const onAbortListener = () => {
            if (settled) return;
            aborted = true;
            doKill();
          };

          finalize = (exitCode: number | null, exitSignal: string | null) => {
            if (settled) return;
            settled = true;
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (killFallbackTimer) clearTimeout(killFallbackTimer);
            if (forceFinalizeTimer) clearTimeout(forceFinalizeTimer);
            if (deferredKillTimer) clearTimeout(deferredKillTimer);
            if (backupKillTimer) clearTimeout(backupKillTimer);
            signal?.removeEventListener('abort', onAbortListener);

            if (!truncated) {
              const outRest = outDecoder.decode();
              if (outRest) void send({ type: 'stdout', data: outRest });
              const errRest = errDecoder.decode();
              if (errRest) void send({ type: 'stderr', data: errRest });
            } else {
              outDecoder = new TextDecoder('utf-8');
              errDecoder = new TextDecoder('utf-8');
            }

            const exitEvent: TerminalExitEvent = {
              type: 'exit',
              exitCode,
              signal: exitSignal,
              durationMs: Math.max(0, Date.now() - startedAt),
            };
            if (timedOut) exitEvent.timedOut = true;
            if (entry.killed) exitEvent.killed = true;
            if (aborted) exitEvent.aborted = true;
            if (truncated) exitEvent.truncated = true;
            void send(exitEvent).then(
              () => resolveRun(),
              () => resolveRun(),
            );
          };

          const emitNotice = () => {
            if (noticeSent) return;
            noticeSent = true;
            void send({
              type: 'notice',
              code: 'output_truncated',
              message: `Output truncated at ${limitLabel} (draining remaining output)`,
            });
          };

          const handleData = (kind: 'stdout' | 'stderr', chunk: Buffer | Uint8Array | string) => {
            if (settled) return;
            let buf: Buffer;
            if (typeof chunk === 'string') buf = Buffer.from(chunk, 'utf8');
            else if (Buffer.isBuffer(chunk)) buf = chunk;
            else buf = Buffer.from(chunk);
            if (buf.length === 0) return;

            if (emittedBytes >= maxOutputBytes) {
              truncated = true;
              emitNotice();
              return;
            }

            const remaining = maxOutputBytes - emittedBytes;
            let slice = buf;
            let overflow = false;
            if (buf.length > remaining) {
              slice = buf.subarray(0, remaining);
              overflow = true;
            }
            emittedBytes += slice.length;
            const decoder = kind === 'stdout' ? outDecoder : errDecoder;
            const text = decoder.decode(slice, { stream: true });
            if (text) void send({ type: kind, data: text });
            if (overflow) {
              truncated = true;
              emitNotice();
            }
          };

          child.stdout?.on('data', (chunk) => handleData('stdout', chunk));
          child.stderr?.on('data', (chunk) => handleData('stderr', chunk));
          child.stdout?.on('error', () => {});
          child.stderr?.on('error', () => {});

          let errorEmitted = false;
          child.on('error', (err: Error) => {
            if (settled) return;
            if (!errorEmitted) {
              errorEmitted = true;
              void send({ type: 'error', message: `Failed to start shell: ${err.message}` });
            }
            finalize(null, null);
          });

          child.on('close', (code, sig) => {
            finalize(code ?? null, sig ?? null);
          });

          timeoutTimer = setTimeout(() => {
            if (settled) return;
            timedOut = true;
            doKill();
          }, timeoutMs);

          entry.killTree = doKill;
          if (entry.killed) {
            doKill();
          }

          if (signal) {
            if (signal.aborted) {
              aborted = true;
              doKill();
            } else {
              signal.addEventListener('abort', onAbortListener, { once: true });
            }
          }
        });

        await writeChain;
      } finally {
        entry.settled = true;
        activeRuns.delete(runId);
      }
    },
  };
}
