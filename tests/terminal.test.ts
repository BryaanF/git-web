import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { serve, type ServerType } from '@hono/node-server';
import { createAuthManager } from '../src/server/auth.ts';
import { createGitDockApp } from '../src/server/index.ts';
import { RepoStore } from '../src/server/repos/store.ts';
import {
  countActiveTerminalRuns,
  killAllTerminalRuns,
  killTerminalRun,
  parseCdCommand,
  prepareTerminalExecution,
  resolveTerminalCwd,
  TerminalBusyError,
  TerminalInputError,
} from '../src/server/terminal.ts';
import type { TerminalEvent, TerminalExitEvent } from '../src/shared/types.ts';

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';
const TOKEN = 'test-token-1234567890';

function nodeEval(js: string): string {
  return IS_WIN ? `node -e "${js.replace(/"/g, '\\"')}"` : `node -e '${js.replace(/'/g, "'\\''")}'`;
}

const LONG_NODE_CMD = nodeEval('setInterval(()=>{},1000)');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Sink {
  events: TerminalEvent[];
  exitPromise: Promise<TerminalExitEvent>;
  exit: TerminalExitEvent | null;
  emit: (event: TerminalEvent) => void;
}

function createSink(): Sink {
  const events: TerminalEvent[] = [];
  let resolveExit: ((event: TerminalExitEvent) => void) | null = null;
  const sink: Sink = {
    events,
    exit: null,
    exitPromise: new Promise<TerminalExitEvent>((resolve) => {
      resolveExit = resolve;
    }),
    emit: (event: TerminalEvent) => {
      events.push(event);
      if (event.type === 'exit') {
        sink.exit = event;
        resolveExit?.(event);
      }
    },
  };
  return sink;
}

async function waitFor<T>(
  check: () => T | null | undefined | Promise<T | null | undefined>,
  timeoutMs = 6000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function setupRepo(tmpPrefix = 'gitdock-terminal-'): Promise<{ tmpBase: string; repo: string }> {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), tmpPrefix));
  const repo = path.join(tmpBase, 'repo');
  await fs.mkdir(path.join(repo, 'src', 'nested'), { recursive: true });
  await fs.mkdir(path.join(repo, 'dir with space'), { recursive: true });
  await fs.mkdir(path.join(repo, '.git'), { recursive: true });
  await fs.writeFile(path.join(repo, 'note.txt'), 'hello', 'utf8');
  return { tmpBase, repo };
}

async function cleanupTmp(tmpBase: string): Promise<void> {
  killAllTerminalRuns();
  await sleep(80);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fs.rm(tmpBase, { recursive: true, force: true });
      return;
    } catch {
      await sleep(120);
    }
  }
}

function joinOutput(events: TerminalEvent[], type: 'stdout' | 'stderr'): string {
  return events
    .filter((ev): ev is Extract<TerminalEvent, { type: 'stdout' | 'stderr' }> => ev.type === type)
    .map((ev) => ev.data)
    .join('');
}

async function runCollect(
  repoPath: string,
  repoId: string,
  command: string,
  options: {
    cwd?: string;
    limits?: Parameters<typeof prepareTerminalExecution>[1];
    signal?: AbortSignal;
  } = {},
): Promise<{ events: TerminalEvent[]; exit: TerminalExitEvent }> {
  const execution = await prepareTerminalExecution(
    { repoId, repoPath, command, cwd: options.cwd },
    options.limits,
  );
  const sink = createSink();
  await execution.run(sink.emit, options.signal);
  assert.ok(sink.exit, 'run() resolved without an exit event');
  return { events: sink.events, exit: sink.exit };
}

async function initGitRepo(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
}

async function createHttpHarness(): Promise<{
  baseUrl: string;
  repoId: string;
  repoPath: string;
  tmpBase: string;
  close: () => Promise<void>;
}> {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-terminal-http-'));
  const dataDir = path.join(tmpBase, 'data');
  const repoPath = path.join(tmpBase, 'repo');
  await fs.mkdir(dataDir, { recursive: true });
  await initGitRepo(repoPath);

  const repoStore = new RepoStore(dataDir);
  await repoStore.init([]);
  const repo = await repoStore.addRepo(repoPath);
  const auth = await createAuthManager(dataDir, { explicitToken: TOKEN });
  const app = createGitDockApp({
    repoStore,
    auth,
    port: 0,
    host: '127.0.0.1',
  });

  let server: ServerType | null = null;
  const port = await new Promise<number>((resolve, reject) => {
    const created = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      resolve(info.port);
    });
    created.once('error', reject);
    server = created;
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    repoId: repo.id,
    repoPath,
    tmpBase,
    close: async () => {
      killAllTerminalRuns();
      await sleep(50);
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await cleanupTmp(tmpBase);
    },
  };
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'x-forwarded-for': '100.64.0.2',
    'X-GitWeb-Token': TOKEN,
    'X-GitDock-Request': '1',
    'Content-Type': 'application/json',
    Accept: 'application/x-ndjson',
    ...extra,
  };
}

async function readNdjson(res: Response): Promise<TerminalEvent[]> {
  const text = await res.text();
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TerminalEvent);
}

async function* readNdjsonLines(res: Response): AsyncGenerator<TerminalEvent> {
  assert.ok(res.body, 'response body missing');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) yield JSON.parse(line) as TerminalEvent;
        idx = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield JSON.parse(buffer) as TerminalEvent;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore
    }
  }
}

test('1. cwd confinement (lexical + realpath + .git + non-directory)', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const realRepo = await fs.realpath(repo);

    const sub = await resolveTerminalCwd(repo, 'src');
    assert.equal(sub.relPath, 'src');
    assert.equal(sub.absPath, await fs.realpath(path.join(repo, 'src')));

    const rootDefault = await resolveTerminalCwd(repo);
    assert.equal(rootDefault.relPath, '');
    assert.equal(rootDefault.absPath, realRepo);

    const rootEmpty = await resolveTerminalCwd(repo, '');
    assert.equal(rootEmpty.relPath, '');

    const rootDot = await resolveTerminalCwd(repo, '.');
    assert.equal(rootDot.relPath, '');

    const expectCode = async (requested: string, code: string) => {
      await assert.rejects(
        () => resolveTerminalCwd(repo, requested),
        (err: unknown) => err instanceof TerminalInputError && err.code === code,
        `expected ${JSON.stringify(requested)} to fail with ${code}`,
      );
    };

    await expectCode('..', 'cwd_outside_repo');
    await expectCode('src/../../x', 'cwd_outside_repo');
    await expectCode('src\\..\\..', 'cwd_outside_repo');
    await expectCode('C:\\Windows', 'cwd_outside_repo');
    await expectCode('/etc', 'cwd_outside_repo');
    await expectCode('\\\\server\\share', 'cwd_outside_repo');
    await expectCode('bad\0dir', 'invalid_cwd');
    await expectCode('bad\ndir', 'invalid_cwd');
    await expectCode('does-not-exist', 'cwd_not_directory');
    await expectCode('note.txt', 'cwd_not_directory');
    await expectCode('.git', 'cwd_outside_repo');

    const outside = path.join(tmpBase, 'outside');
    await fs.mkdir(path.join(outside, 'sub'), { recursive: true });
    const linkPath = path.join(repo, 'escape');
    let linkCreated = false;
    try {
      await fs.symlink(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
    } catch {
      linkCreated = false;
    }
    if (linkCreated) {
      await expectCode('escape', 'cwd_outside_repo');
      await expectCode('escape/sub', 'cwd_outside_repo');
    }
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('2. builtin cd behavior stays inside repo and reports errors without changing cwd', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    assert.deepEqual(parseCdCommand('cd'), { target: '' });
    assert.deepEqual(parseCdCommand('CD src'), { target: 'src' });
    assert.equal(parseCdCommand('cd sub && echo hi'), null);
    assert.equal(parseCdCommand('cd; dir'), null);
    assert.equal(parseCdCommand('echo hi'), null);

    const cdInto = await runCollect(repo, 'cd-repo', 'cd src');
    assert.ok(cdInto.events.some((e) => e.type === 'cwd' && e.cwd === 'src'));
    assert.equal(cdInto.exit.exitCode, 0);

    const cdUp = await runCollect(repo, 'cd-repo', 'cd ..', { cwd: 'src/nested' });
    assert.ok(cdUp.events.some((e) => e.type === 'cwd' && e.cwd === 'src'));
    assert.equal(cdUp.exit.exitCode, 0);

    const cdEscape = await runCollect(repo, 'cd-repo', 'cd ..');
    assert.equal(cdEscape.exit.exitCode, 1);
    const escapeCwd = cdEscape.events.find((e) => e.type === 'cwd');
    assert.ok(escapeCwd && escapeCwd.type === 'cwd' && escapeCwd.cwd === '');
    assert.match(joinOutput(cdEscape.events, 'stderr'), /repository root/i);

    const cdSpaces = await runCollect(repo, 'cd-repo', 'cd "dir with space"');
    assert.ok(cdSpaces.events.some((e) => e.type === 'cwd' && e.cwd === 'dir with space'));
    assert.equal(cdSpaces.exit.exitCode, 0);

    const cdRoot = await runCollect(repo, 'cd-repo', 'cd', { cwd: 'src' });
    assert.ok(cdRoot.events.some((e) => e.type === 'cwd' && e.cwd === ''));
    assert.equal(cdRoot.exit.exitCode, 0);

    const cdDrive = await runCollect(repo, 'cd-repo', 'cd C:\\');
    assert.equal(cdDrive.exit.exitCode, 1);
    assert.equal(
      (cdDrive.events.find((e) => e.type === 'cwd') as { cwd: string } | undefined)?.cwd,
      '',
    );

    const cdParentTarget = await runCollect(repo, 'cd-repo', 'cd ../x');
    assert.equal(cdParentTarget.exit.exitCode, 1);

    const cdMissing = await runCollect(repo, 'cd-repo', 'cd nope');
    assert.equal(cdMissing.exit.exitCode, 1);
    assert.match(joinOutput(cdMissing.events, 'stderr'), /no such directory: nope/i);

    const cdCompound = await runCollect(repo, 'cd-repo', 'cd src && echo hi');
    assert.equal(cdCompound.exit.exitCode, 0);
    assert.ok(joinOutput(cdCompound.events, 'stdout').includes('hi'));
    assert.ok(!cdCompound.events.some((e) => e.type === 'cwd'));
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('3. stdout and stderr are delivered on separate channels', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const command = IS_WIN ? 'echo out & echo err 1>&2' : 'echo out; echo err 1>&2';
    const { events, exit } = await runCollect(repo, 'streams-repo', command);
    assert.equal(exit.exitCode, 0);
    const stdout = joinOutput(events, 'stdout');
    const stderr = joinOutput(events, 'stderr');
    assert.match(stdout, /out/);
    assert.match(stderr, /err/);
    assert.ok(!stderr.includes('out'));
    assert.ok(!stdout.includes('err'));
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('4. exit codes propagate', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const failing = IS_WIN ? 'exit /b 3' : 'exit 3';
    const failed = await runCollect(repo, 'exit-repo', failing);
    assert.equal(failed.exit.exitCode, 3);

    const ok = await runCollect(repo, 'exit-repo', IS_WIN ? 'echo ok' : 'echo ok');
    assert.equal(ok.exit.exitCode, 0);
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('5. quoting and argument passthrough', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const quoted = await runCollect(repo, 'quote-repo', 'echo "quoted text"');
    assert.match(joinOutput(quoted.events, 'stdout'), /quoted text/);

    const spacing = await runCollect(repo, 'quote-repo', 'echo one   two');
    assert.match(joinOutput(spacing.events, 'stdout'), /one   two/);

    const chained = await runCollect(repo, 'quote-repo', 'echo a & echo b');
    const chainedOut = joinOutput(chained.events, 'stdout');
    assert.match(chainedOut, /a/);
    assert.match(chainedOut, /b/);
    assert.equal(chained.exit.exitCode, 0);

    if (IS_WIN) {
      const piped = await runCollect(repo, 'quote-repo', 'echo abc | findstr abc');
      assert.match(joinOutput(piped.events, 'stdout'), /abc/);
    } else {
      const piped = await runCollect(repo, 'quote-repo', 'printf \'%s\\n\' "a b"');
      assert.match(joinOutput(piped.events, 'stdout'), /a b/);
    }
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('6. UTF-8 output decodes correctly', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const command = IS_WIN ? 'echo héllo ✓' : "printf 'héllo ✓\\n'";
    const { events, exit } = await runCollect(repo, 'utf8-repo', command);
    assert.equal(exit.exitCode, 0);
    const stdout = joinOutput(events, 'stdout');
    assert.ok(stdout.includes('héllo'), `expected UTF-8 héllo in stdout, got: ${JSON.stringify(stdout)}`);
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('7. command timeout kills the process tree and releases the slot', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const command = IS_WIN ? 'ping -n 30 127.0.0.1' : 'sleep 30';
    const startedAt = Date.now();
    const execution = await prepareTerminalExecution(
      { repoId: 'timeout-repo', repoPath: repo, command },
      { timeoutMs: 300 },
    );
    const sink = createSink();
    await withTimeout(execution.run(sink.emit), 6000, 'timed out command to settle');
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 5000, `timed-out run took too long: ${elapsed}ms`);
    assert.ok(sink.exit, 'missing exit event');
    assert.equal(sink.exit.timedOut, true);
    assert.equal(countActiveTerminalRuns(), 0);
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('8. killTerminalRun marks killed and kills the process tree', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const js = "require('fs').writeFileSync('child.pid',String(process.pid));setInterval(()=>{},1000)";
    const command = nodeEval(js);
    const execution = await prepareTerminalExecution({
      repoId: 'kill-repo',
      repoPath: repo,
      command,
    });
    const sink = createSink();
    const runPromise = execution.run(sink.emit);

    const startEvent = await waitFor(
      () => sink.events.find((e) => e.type === 'start'),
      5000,
      'start event',
    );
    assert.ok(startEvent.type === 'start');
    const runId = startEvent.runId;

    const pidFile = path.join(repo, 'child.pid');
    const childPid = await waitFor(
      async () => {
        try {
          const raw = (await fs.readFile(pidFile, 'utf8')).trim();
          const parsed = Number.parseInt(raw, 10);
          return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
        } catch {
          return null;
        }
      },
      8000,
      'child.pid file',
    );
    assert.ok(childPid > 0);

    assert.equal(killTerminalRun('kill-repo', runId), true);
    const exit = await withTimeout(sink.exitPromise, 8000, 'killed run exit');
    assert.equal(exit.killed, true);

    await waitFor(
      () => {
        try {
          process.kill(childPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      4000,
      'child process to die',
    );

    await withTimeout(runPromise, 5000, 'killed run promise');
    assert.equal(killTerminalRun('kill-repo', runId), false);
    assert.equal(countActiveTerminalRuns(), 0);
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('9. killTerminalRun is repo-scoped (cannot kill another repo run)', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const execution = await prepareTerminalExecution({
      repoId: 'repo-a',
      repoPath: repo,
      command: LONG_NODE_CMD,
    });
    const sink = createSink();
    const runPromise = execution.run(sink.emit);
    const startEvent = await waitFor(
      () => sink.events.find((e) => e.type === 'start'),
      5000,
      'start event',
    );
    assert.ok(startEvent.type === 'start');

    assert.equal(killTerminalRun('other-repo', startEvent.runId), false);
    await sleep(150);
    assert.equal(sink.exit, null, 'run should still be active after wrong-repo kill');
    assert.equal(countActiveTerminalRuns('repo-a'), 1);
    assert.equal(countActiveTerminalRuns('other-repo'), 0);

    assert.equal(killTerminalRun('repo-a', startEvent.runId), true);
    const exit = await withTimeout(sink.exitPromise, 8000, 'exit after kill');
    assert.equal(exit.killed, true);
    await withTimeout(runPromise, 5000, 'run promise');
    assert.equal(countActiveTerminalRuns(), 0);
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('10. abort signal kills the run and releases the slot', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const execution = await prepareTerminalExecution({
      repoId: 'abort-repo',
      repoPath: repo,
      command: LONG_NODE_CMD,
    });
    const sink = createSink();
    const controller = new AbortController();
    const runPromise = execution.run(sink.emit, controller.signal);
    await waitFor(
      () => sink.events.find((e) => e.type === 'start'),
      5000,
      'start event',
    );

    controller.abort();
    const exit = await withTimeout(sink.exitPromise, 8000, 'aborted exit');
    assert.equal(exit.aborted, true);
    await withTimeout(runPromise, 5000, 'aborted run promise');
    assert.equal(countActiveTerminalRuns(), 0);
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('11. output cap truncates, emits a single notice, and keeps draining', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const command = nodeEval(
      "process.stdout.write('x'.repeat(5000));process.stderr.write('e'.repeat(200))",
    );
    const execution = await prepareTerminalExecution(
      { repoId: 'cap-output-repo', repoPath: repo, command },
      { maxOutputBytes: 512 },
    );
    const sink = createSink();
    await withTimeout(execution.run(sink.emit), 8000, 'output cap run');
    assert.ok(sink.exit);
    assert.equal(sink.exit.exitCode, 0);
    assert.equal(sink.exit.truncated, true);

    const notices = sink.events.filter((e) => e.type === 'notice');
    assert.equal(notices.length, 1);
    assert.ok(notices[0].type === 'notice' && notices[0].code === 'output_truncated');

    const totalBytes =
      Buffer.byteLength(joinOutput(sink.events, 'stdout'), 'utf8') +
      Buffer.byteLength(joinOutput(sink.events, 'stderr'), 'utf8');
    assert.ok(totalBytes <= 512, `expected <= 512 payload bytes, got ${totalBytes}`);
    assert.equal(countActiveTerminalRuns(), 0);
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('12. per-repo concurrency cap rejects with TerminalBusyError and frees on exit', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const limits = { maxConcurrentRuns: 1 };
    const first = await prepareTerminalExecution(
      { repoId: 'cap-repo', repoPath: repo, command: LONG_NODE_CMD },
      limits,
    );
    const sink = createSink();
    const runPromise = first.run(sink.emit);
    await waitFor(
      () => sink.events.find((e) => e.type === 'start'),
      5000,
      'first run start',
    );

    await assert.rejects(
      () =>
        prepareTerminalExecution(
          { repoId: 'cap-repo', repoPath: repo, command: 'echo second' },
          limits,
        ),
      TerminalBusyError,
    );

    // Different repoId has its own capacity.
    const other = await prepareTerminalExecution(
      { repoId: 'cap-repo-2', repoPath: repo, command: IS_WIN ? 'echo other' : 'echo other' },
      limits,
    );
    const otherSink = createSink();
    await withTimeout(other.run(otherSink.emit), 5000, 'other repo run');
    assert.ok(otherSink.exit && otherSink.exit.exitCode === 0);

    assert.equal(killTerminalRun('cap-repo', first.runId), true);
    await withTimeout(sink.exitPromise, 8000, 'first run exit');
    await withTimeout(runPromise, 5000, 'first run promise');

    const reused = await prepareTerminalExecution(
      { repoId: 'cap-repo', repoPath: repo, command: 'echo again' },
      limits,
    );
    const reusedSink = createSink();
    await withTimeout(reused.run(reusedSink.emit), 5000, 'reused slot run');
    assert.equal(reusedSink.exit?.exitCode, 0);
    assert.equal(countActiveTerminalRuns(), 0);
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('13. spawn failure emits error + exit(null) without throwing or leaking the slot', async () => {
  const { tmpBase, repo } = await setupRepo();
  try {
    const failingSpawn = (() => {
      const fake = new EventEmitter() as EventEmitter & {
        pid?: number;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      fake.pid = undefined;
      fake.stdout = new PassThrough();
      fake.stderr = new PassThrough();
      fake.kill = () => true;
      process.nextTick(() => {
        const err = Object.assign(new Error('spawn cmd.exe ENOENT'), { code: 'ENOENT' });
        fake.emit('error', err);
      });
      return fake;
    }) as unknown as typeof spawn;

    const execution = await prepareTerminalExecution(
      { repoId: 'spawn-fail-repo', repoPath: repo, command: 'echo never' },
      { spawnImpl: failingSpawn },
    );
    const sink = createSink();
    await withTimeout(execution.run(sink.emit), 5000, 'spawn failure run');

    const errors = sink.events.filter((e) => e.type === 'error');
    assert.equal(errors.length, 1);
    assert.match((errors[0] as { message: string }).message, /failed to start shell/i);
    assert.ok(sink.exit);
    assert.equal(sink.exit.exitCode, null);
    assert.equal(countActiveTerminalRuns(), 0);
  } finally {
    await cleanupTmp(tmpBase);
  }
});

test('14. HTTP exec enforces auth/CSRF and returns NDJSON events', async () => {
  const h = await createHttpHarness();
  try {
    const url = `${h.baseUrl}/api/repos/${encodeURIComponent(h.repoId)}/terminal/exec`;
    const body = JSON.stringify({ command: 'echo hi' });

    const unauth = await fetch(url, {
      method: 'POST',
      headers: { 'x-forwarded-for': '100.64.0.2', 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(unauth.status, 401);

    const badOrigin = await fetch(url, {
      method: 'POST',
      headers: authHeaders({ Origin: 'http://evil.example' }),
      body,
    });
    assert.equal(badOrigin.status, 403);

    const csrfLess = await fetch(url, {
      method: 'POST',
      headers: {
        'x-forwarded-for': '100.64.0.2',
        Cookie: 'gitdock_token=x',
        'Content-Type': 'text/plain',
      },
      body,
    });
    assert.equal(csrfLess.status, 403);

    const okRes = await fetch(url, {
      method: 'POST',
      headers: authHeaders(),
      body,
    });
    assert.equal(okRes.status, 200);
    const contentType = okRes.headers.get('content-type') ?? '';
    assert.ok(contentType.startsWith('application/x-ndjson'), `unexpected content-type: ${contentType}`);
    const events = await readNdjson(okRes);
    const types = events.map((e) => e.type);
    assert.ok(types.includes('start'));
    assert.ok(types.includes('stdout'));
    assert.ok(types.includes('exit'));
    const exit = events.find((e) => e.type === 'exit') as TerminalExitEvent;
    assert.equal(exit.exitCode, 0);
    const stdout = joinOutput(events, 'stdout');
    assert.match(stdout, /hi/);
  } finally {
    await h.close();
  }
});

test('15. HTTP streaming shape, 400 validation before stream, and kill endpoint', async () => {
  const h = await createHttpHarness();
  try {
    const execUrl = `${h.baseUrl}/api/repos/${encodeURIComponent(h.repoId)}/terminal/exec`;
    const killUrl = `${h.baseUrl}/api/repos/${encodeURIComponent(h.repoId)}/terminal/kill`;

    // Normal command: start (with runId), stdout, exit 0
    const okRes = await fetch(execUrl, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ command: 'echo hi' }),
    });
    assert.equal(okRes.status, 200);
    const events = await readNdjson(okRes);
    const start = events.find((e) => e.type === 'start') as { runId?: string } | undefined;
    assert.ok(start && typeof start.runId === 'string' && start.runId.length > 0);
    assert.match(joinOutput(events, 'stdout'), /hi/);
    const exit0 = events.find((e) => e.type === 'exit') as TerminalExitEvent;
    assert.equal(exit0.exitCode, 0);

    // Bad cwd: 400 JSON before any streaming starts
    const badCwd = await fetch(execUrl, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ command: 'dir', cwd: '..' }),
    });
    assert.equal(badCwd.status, 400);
    assert.ok((badCwd.headers.get('content-type') ?? '').includes('application/json'));
    const badBody = (await badCwd.json()) as { error?: string; code?: string };
    assert.equal(badBody.code, 'cwd_outside_repo');
    assert.ok(badBody.error);

    // Unknown runId kill: 404
    const missingKill = await fetch(killUrl, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ runId: 'does-not-exist' }),
    });
    assert.equal(missingKill.status, 404);

    // Long run over HTTP: read start, kill by runId, stream yields exit with killed: true
    const longRes = await fetch(execUrl, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ command: LONG_NODE_CMD }),
    });
    assert.equal(longRes.status, 200);
    assert.ok(longRes.body);
    const reader = longRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let runId: string | null = null;
    let exitEvent: TerminalExitEvent | null = null;
    let killStatus = 0;
    let killOk = false;

    while (!exitEvent) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const ev = JSON.parse(line) as TerminalEvent;
          if (ev.type === 'start' && !runId) {
            runId = ev.runId;
            const killRes = await fetch(killUrl, {
              method: 'POST',
              headers: authHeaders(),
              body: JSON.stringify({ runId }),
            });
            killStatus = killRes.status;
            const payload = (await killRes.json()) as { ok?: boolean };
            killOk = payload.ok === true;
          } else if (ev.type === 'exit') {
            exitEvent = ev;
          }
        }
        idx = buffer.indexOf('\n');
      }
    }
    if (!exitEvent) {
      buffer += decoder.decode();
      if (buffer.trim()) {
        const ev = JSON.parse(buffer) as TerminalEvent;
        if (ev.type === 'exit') exitEvent = ev;
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore
    }
    assert.equal(killStatus, 200);
    assert.equal(killOk, true);
    assert.ok(exitEvent, 'expected exit event on stream');
    assert.equal(exitEvent.killed, true);
    assert.equal(countActiveTerminalRuns(), 0);
  } finally {
    await h.close();
  }
});

test('16. output streams incrementally before the command exits', async () => {
  const h = await createHttpHarness();
  try {
    const execUrl = `${h.baseUrl}/api/repos/${encodeURIComponent(h.repoId)}/terminal/exec`;
    const command = IS_WIN
      ? 'echo first & ping -n 2 127.0.0.1 >nul & echo second'
      : 'echo first; sleep 1; echo second';
    const res = await fetch(execUrl, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ command }),
    });
    assert.equal(res.status, 200);
    let firstStdoutAt: number | null = null;
    let exitAt: number | null = null;
    let stdoutAll = '';
    for await (const ev of readNdjsonLines(res)) {
      if (ev.type === 'stdout' && ev.data.includes('first') && firstStdoutAt === null) {
        firstStdoutAt = Date.now();
      }
      if (ev.type === 'stdout') stdoutAll += ev.data;
      if (ev.type === 'exit') {
        exitAt = Date.now();
        assert.equal(ev.exitCode, 0);
      }
    }
    assert.ok(firstStdoutAt !== null, 'never saw first stdout chunk');
    assert.ok(exitAt !== null, 'never saw exit event');
    assert.ok(
      exitAt - firstStdoutAt >= 300,
      `expected incremental streaming gap >= 300ms, got ${exitAt - firstStdoutAt}ms`,
    );
    assert.match(stdoutAll, /second/);
    assert.equal(countActiveTerminalRuns(), 0);
  } finally {
    await h.close();
  }
});
