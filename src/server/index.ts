import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { stream, streamSSE } from 'hono/streaming';
import { createAuthManager, setAuthCookie, type AuthManager } from './auth.ts';
import { browseDirectories } from './fs/browse.ts';
import { GitCommandError } from './git/runner.ts';
import {
  addRemote,
  applyStash,
  BranchCurrentError,
  BranchInUseError,
  BranchNotFoundError,
  BranchNotMergedError,
  checkoutBranch,
  createCommit,
  createStash,
  createTrackingBranch,
  deleteBranch,
  deleteRemoteBranch,
  discardChanges,
  dropStash,
  fetchRemote,
  getCommitDetail,
  getCommitFileDiff,
  getCommitHistory,
  getRepoFileContent,
  getRepoStatus,
  getRepoTree,
  getStashDetail,
  getStashFileDiff,
  getUncommitPreview,
  getWorkingFileDiff,
  invalidateRepoCodeCache,
  listBranches,
  listRemotes,
  listStashes,
  pullBranch,
  pushBranch,
  RemoteBranchDeleteError,
  RemoteBranchDeleteFailedError,
  RemoteBranchInvalidError,
  RemoteBranchNotFoundError,
  removeRemote,
  setBranchUpstream,
  setRemoteUrl,
  stageFiles,
  uncommitCommit,
  unsetBranchUpstream,
  unstageFiles,
  verifyRemoteSync,
} from './git/service.ts';
import { createPromptSession, promptServicePort } from './interactive-ports.ts';
import {
  buildNetworkInfo,
  DEFAULT_PORT,
  DEFAULT_TAILSCALE_PORT,
  PRIVILEGED_WEB_PORTS,
  parsePortSpec,
  renderTerminalQr,
  resolvePortSpec,
} from './network.ts';
import { RepoStore } from './repos/store.ts';
import {
  killAllTerminalRuns,
  killTerminalRun,
  prepareTerminalExecution,
  TerminalBusyError,
  TerminalInputError,
} from './terminal.ts';
import type { TerminalEvent } from '../shared/types.ts';

interface CliConfig {
  portSpec: string;
  tailscalePort: number | null;
  clientPort: number | null;
  host: string;
  noAuth: boolean;
  repoPaths: string[];
  workspaceRoot?: string;
  allowPrivilegedPort: boolean;
  strictPort: boolean;
  ensureBuild: boolean;
  forceBuild: boolean;
  interactive: boolean;
  help: boolean;
}

function parseTailscalePortValue(raw: string): number | null {
  const spec = parsePortSpec(raw);
  if (spec.mode === 'disabled') return null;
  if (spec.mode === 'candidates' && !spec.hasRange && spec.candidates.length === 1) {
    return spec.candidates[0];
  }
  throw new Error(`Invalid --tailscale-port value "${raw}". Expected a port number (1-65535) or "off".`);
}

function splitFlagAndValue(argv: string[], index: number): { flag: string; value?: string; consumedNext: boolean } {
  const current = argv[index];
  const eqIdx = current.indexOf('=');
  if (eqIdx > 0 && current.startsWith('-')) {
    return {
      flag: current.slice(0, eqIdx),
      value: current.slice(eqIdx + 1),
      consumedNext: false,
    };
  }
  const next = argv[index + 1];
  if (next !== undefined) {
    return { flag: current, value: next, consumedNext: true };
  }
  return { flag: current, value: undefined, consumedNext: false };
}

function parseCliArgs(argv: string[]): CliConfig {
  const envPortSpec =
    process.env.GITWEB_SERVER_PORT?.trim() ||
    process.env.GITWEB_PORT?.trim() ||
    process.env.PORT?.trim() ||
    String(DEFAULT_PORT);

  const envTailscaleRaw = process.env.GITWEB_TAILSCALE_PORT?.trim();
  const envClientRaw = process.env.GITWEB_CLIENT_PORT?.trim();
  const parsedClientPort = envClientRaw ? Number.parseInt(envClientRaw, 10) : Number.NaN;

  const config: CliConfig = {
    portSpec: envPortSpec,
    tailscalePort: envTailscaleRaw ? parseTailscalePortValue(envTailscaleRaw) : DEFAULT_TAILSCALE_PORT,
    clientPort:
      Number.isInteger(parsedClientPort) && parsedClientPort > 0 && parsedClientPort <= 65535
        ? parsedClientPort
        : null,
    host: process.env.GITWEB_HOST || '0.0.0.0',
    noAuth: process.env.GITWEB_NO_AUTH === '1',
    repoPaths: [],
    workspaceRoot: process.env.GITWEB_WORKSPACE_ROOT?.trim() || undefined,
    allowPrivilegedPort: process.env.GITWEB_ALLOW_PRIVILEGED_PORT === '1',
    strictPort: process.env.GITWEB_STRICT_PORT === '1',
    ensureBuild: false,
    forceBuild: false,
    interactive: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const { flag, value, consumedNext } = splitFlagAndValue(argv, i);
    if (
      flag === '--port' ||
      flag === '-p' ||
      flag === '--server-port' ||
      flag === '--api-port' ||
      flag === '--ports'
    ) {
      if (!value) throw new Error(`Missing value for ${flag}`);
      parsePortSpec(value);
      config.portSpec = value;
      if (consumedNext) i += 1;
    } else if (flag === '--tailscale-port') {
      if (!value) throw new Error(`Missing value for ${flag}`);
      config.tailscalePort = parseTailscalePortValue(value);
      if (consumedNext) i += 1;
    } else if (flag === '--host' || flag === '-H') {
      if (!value) throw new Error(`Missing value for ${flag}`);
      config.host = value;
      if (consumedNext) i += 1;
    } else if (flag === '--repo' || flag === '-r') {
      if (!value) throw new Error(`Missing value for ${flag}`);
      config.repoPaths.push(value);
      if (consumedNext) i += 1;
    } else if (flag === '--workspace-root') {
      if (!value) throw new Error(`Missing value for ${flag}`);
      config.workspaceRoot = value;
      if (consumedNext) i += 1;
    } else if (flag === '--no-auth') {
      config.noAuth = true;
    } else if (flag === '--allow-privileged-port') {
      config.allowPrivilegedPort = true;
    } else if (flag === '--strict-port') {
      config.strictPort = true;
    } else if (flag === '--ensure-build') {
      config.ensureBuild = true;
    } else if (flag === '--build') {
      config.forceBuild = true;
    } else if (flag === '--interactive' || flag === '-i' || flag === '--pick' || flag === '--choose') {
      config.interactive = true;
    } else if (flag === '--help' || flag === '-h') {
      config.help = true;
    }
  }

  if (config.repoPaths.length === 0) {
    config.repoPaths.push(process.cwd());
  }

  return config;
}

function printServerHelp() {
  console.log(`GitDock Web Server

Usage:
  node src/server/index.ts [options]

Options:
  -p, --port <spec>          Server port, list (7745,8080), range (8000-8010), or "auto"
      --server-port <spec>   Alias for --port
      --tailscale-port <n>   Tailscale HTTPS serve port or "off" (default: 8443)
  -H, --host <ip>            Bind host interface (default: 0.0.0.0)
  -r, --repo <path>          Register a local Git repository (repeatable)
      --workspace-root <dir> Restrict folder browsing & repo registration inside <dir>
      --strict-port          Fail instead of auto-stepping if selected port(s) are busy
      --allow-privileged-port Allow ports < 1024 (including 80/443)
      --ensure-build         Build client bundle automatically if dist/client is missing
      --build                Rebuild client bundle before starting the server
      --no-auth              Disable LAN pairing token requirement
  -i, --interactive          Interactively probe & pick ports before starting
  -h, --help                 Show this help message
`);
}

function parseErrorPayload(err: unknown): { status: 400 | 404 | 500; message: string } {
  if (err instanceof GitCommandError) {
    return { status: 400, message: err.stderr.trim() || err.message };
  }
  if (err instanceof Error) {
    const msg = err.message;
    const status = msg.includes('not found') ? 404 : 400;
    return { status, message: msg };
  }
  return { status: 500, message: 'Unexpected server error' };
}

export interface CreateAppOptions {
  repoStore: RepoStore;
  auth: AuthManager;
  port: number;
  host: string;
  clientPort?: number | null;
  tailscalePort?: number | null;
  workspaceRoot?: string;
  distClientDir?: string;
  hasBuiltClient?: boolean;
}

export function createGitDockApp(options: CreateAppOptions): Hono {
  const {
    repoStore,
    auth,
    port,
    host,
    clientPort = null,
    tailscalePort = DEFAULT_TAILSCALE_PORT,
    workspaceRoot,
    distClientDir = '',
    hasBuiltClient = false,
  } = options;
  const app = new Hono();

  app.use('/api/*', auth.middleware);

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      port,
      clientPort,
      tailscalePort,
      authEnabled: auth.enabled,
      avoidsPrivilegedPorts: !PRIVILEGED_WEB_PORTS.has(port),
    });
  });

  app.get('/api/auth/session', (c) => {
    return c.json({ authenticated: true, authEnabled: auth.enabled });
  });

  app.post('/api/auth/pair', async (c) => {
    if (!auth.enabled) {
      return c.json({ ok: true, authEnabled: false });
    }
    const rate = auth.checkPairRateLimit(c);
    if (!rate.allowed) {
      c.header('Retry-After', String(rate.retryAfterSec ?? 60));
      return c.json({ ok: false, error: 'Too many pairing attempts. Please wait and try again.' }, 429);
    }
    const body = (await c.req.json().catch(() => ({}))) as { token?: string };
    const provided = (body.token ?? '').trim();
    if (!provided || provided !== auth.token) {
      auth.recordPairAttempt(c, false);
      return c.json({ ok: false, error: 'Invalid pairing token' }, 401);
    }
    auth.recordPairAttempt(c, true);
    setAuthCookie(c, auth.token);
    return c.json({ ok: true, authEnabled: true });
  });

  app.get('/api/network', async (c) => {
    const info = await buildNetworkInfo(port, host, auth.enabled, auth.token, {
      tailscalePort,
      clientPort,
    });
    return c.json(info);
  });

  app.get('/api/fs/browse', async (c) => {
    try {
      const requestedPath = c.req.query('path');
      const showHidden = c.req.query('hidden') === '1' || c.req.query('hidden') === 'true';
      const nearest = c.req.query('nearest') === '1' || c.req.query('nearest') === 'true';
      const data = await browseDirectories(requestedPath, { showHidden, nearest, workspaceRoot });
      return c.json(data);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos', (c) => {
    return c.json({ repos: repoStore.list() });
  });

  app.post('/api/repos', async (c) => {
    try {
      const body = (await c.req.json()) as { path?: string };
      if (!body.path || !body.path.trim()) {
        return c.json({ error: 'Repository path is required' }, 400);
      }
      const repo = await repoStore.addRepo(body.path.trim());
      return c.json({ repo }, 201);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.delete('/api/repos/:id', async (c) => {
    const removed = await repoStore.removeRepo(c.req.param('id'));
    if (!removed) {
      return c.json({ error: 'Repository not found' }, 404);
    }
    return c.json({ ok: true });
  });

  const resolveRepo = (id: string) => {
    const repo = repoStore.getById(id);
    if (!repo) throw new Error(`Repository "${id}" not found`);
    return repo;
  };

  app.get('/api/repos/:id/status', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const status = await getRepoStatus(repo);
      return c.json(status);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/tree', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const tree = await getRepoTree(repo);
      return c.json(tree);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/file', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const filePath = c.req.query('path') ?? '';
      if (!filePath) {
        return c.json({ error: 'Query parameter "path" is required' }, 400);
      }
      const file = await getRepoFileContent(repo.path, filePath);
      return c.json(file);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/diff', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const filePath = c.req.query('path') ?? '';
      const sectionRaw = c.req.query('section') ?? 'unstaged';
      const hintRaw = c.req.query('hint');
      const context = Number.parseInt(c.req.query('context') ?? '3', 10) || 3;
      const section =
        sectionRaw === 'staged' || sectionRaw === 'conflicted' ? sectionRaw : 'unstaged';
      const hint = hintRaw === 'untracked' ? 'untracked' : undefined;
      const base = c.req.query('base') === 'head' ? 'head' : 'section';
      const oldPath = c.req.query('oldPath') || undefined;

      if (!filePath) {
        return c.json({ error: 'Query parameter "path" is required' }, 400);
      }

      const diff = await getWorkingFileDiff(
        repo.path,
        filePath,
        section,
        context,
        hint,
        base,
        oldPath,
      );
      return c.json(diff);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/stage', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as { paths?: string[] };
      await stageFiles(repo.path, body.paths);
      const status = await getRepoStatus(repo);
      return c.json(status);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/unstage', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as { paths?: string[] };
      await unstageFiles(repo.path, body.paths);
      const status = await getRepoStatus(repo);
      return c.json(status);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/discard', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as {
        path?: string;
        paths?: unknown;
        includeUntracked?: boolean;
      };
      const rawPaths = Array.isArray(body.paths)
        ? body.paths
        : typeof body.path === 'string'
          ? [body.path]
          : [];
      const paths = rawPaths
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter(Boolean);
      if (rawPaths.length > 0 && paths.length === 0) {
        return c.json({ error: 'File path is required' }, 400);
      }
      const result = await discardChanges(repo.path, {
        paths: paths.length > 0 ? paths : undefined,
        includeUntracked: body.includeUntracked === true,
      });
      const status = await getRepoStatus(repo);
      return c.json({ status, ...result });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/commit', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json()) as {
        summary?: string;
        description?: string;
        paths?: unknown;
      };
      const paths = Array.isArray(body.paths)
        ? body.paths
            .filter((value): value is string => typeof value === 'string')
            .map((value) => value.trim())
            .filter(Boolean)
        : undefined;
      if (Array.isArray(body.paths) && (!paths || paths.length === 0)) {
        return c.json({ error: 'Select at least one changed file to commit.' }, 400);
      }
      const result = await createCommit(
        repo.path,
        body.summary ?? '',
        body.description ?? '',
        paths,
      );
      const status = await getRepoStatus(repo);
      return c.json({ ...result, status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/stashes', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const stashes = await listStashes(repo.path);
      return c.json({ stashes });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/stashes', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as {
        message?: unknown;
        includeUntracked?: unknown;
        keepIndex?: unknown;
        paths?: unknown;
      };
      const paths = Array.isArray(body.paths)
        ? body.paths
            .filter((value): value is string => typeof value === 'string')
            .map((value) => value.trim())
            .filter(Boolean)
        : undefined;
      const res = await createStash(repo.path, {
        message: typeof body.message === 'string' ? body.message : undefined,
        includeUntracked: body.includeUntracked === true,
        keepIndex: body.keepIndex === true,
        paths: paths && paths.length > 0 ? paths : undefined,
      });
      const [status, stashes] = await Promise.all([getRepoStatus(repo), listStashes(repo.path)]);
      return c.json({ status, stashes, output: res.output }, 201);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/stashes/:ref', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const detail = await getStashDetail(repo.path, c.req.param('ref'));
      return c.json(detail);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/stashes/:ref/diff', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const filePath = c.req.query('path') ?? '';
      const oldPath = c.req.query('oldPath') || undefined;
      const context = Number.parseInt(c.req.query('context') ?? '3', 10) || 3;
      if (!filePath) {
        return c.json({ error: 'Query parameter "path" is required' }, 400);
      }
      const diff = await getStashFileDiff(repo.path, c.req.param('ref'), filePath, context, oldPath);
      return c.json(diff);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/stashes/:ref/apply', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as { pop?: unknown };
      const res = await applyStash(repo.path, c.req.param('ref'), {
        pop: body.pop === true,
      });
      const [status, stashes] = await Promise.all([getRepoStatus(repo), listStashes(repo.path)]);
      return c.json({ status, stashes, output: res.output });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.delete('/api/repos/:id/stashes/:ref', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const res = await dropStash(repo.path, c.req.param('ref'));
      const [status, stashes] = await Promise.all([getRepoStatus(repo), listStashes(repo.path)]);
      return c.json({ status, stashes, output: res.output });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/commits', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query('limit') ?? '40', 10) || 40));
      const offset = Math.max(0, Number.parseInt(c.req.query('offset') ?? '0', 10) || 0);
      const history = await getCommitHistory(repo.path, limit, offset);
      return c.json(history);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/commits/:sha', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const detail = await getCommitDetail(repo.path, c.req.param('sha'));
      return c.json(detail);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/commits/:sha/diff', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const filePath = c.req.query('path') ?? '';
      const context = Number.parseInt(c.req.query('context') ?? '3', 10) || 3;
      if (!filePath) {
        return c.json({ error: 'Query parameter "path" is required' }, 400);
      }
      const diff = await getCommitFileDiff(repo.path, c.req.param('sha'), filePath, context);
      return c.json(diff);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/commits/:sha/uncommit-preview', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const preview = await getUncommitPreview(repo.path, c.req.param('sha'));
      return c.json(preview);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/commits/:sha/uncommit', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as {
        mode?: string;
        confirmPushed?: boolean;
      };
      const result = await uncommitCommit(repo.path, c.req.param('sha'), {
        mode: body.mode === 'mixed' ? 'mixed' : 'soft',
        confirmPushed: body.confirmPushed === true,
      });
      const status = await getRepoStatus(repo);
      return c.json({ status, ...result });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/remote/verify', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const verification = await verifyRemoteSync(repo.path);
      return c.json(verification);
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/remote/fetch', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const res = await fetchRemote(repo.path);
      const status = await getRepoStatus(repo);
      return c.json({ ...res, status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/remote/pull', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const res = await pullBranch(repo.path);
      const status = await getRepoStatus(repo);
      return c.json({ ...res, status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/remote/push', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as { setUpstream?: boolean };
      const res = await pushBranch(repo.path, Boolean(body.setUpstream));
      const status = await getRepoStatus(repo);
      return c.json({ ...res, status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/remotes', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const remotes = await listRemotes(repo.path);
      return c.json({ remotes });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/remotes', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as { name?: string; url?: string };
      await addRemote(repo.path, body.name ?? '', body.url ?? '');
      const remotes = await listRemotes(repo.path);
      const status = await getRepoStatus(repo);
      return c.json({ remotes, status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.patch('/api/repos/:id/remotes/:name', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as { url?: string };
      await setRemoteUrl(repo.path, c.req.param('name'), body.url ?? '');
      const remotes = await listRemotes(repo.path);
      const status = await getRepoStatus(repo);
      return c.json({ remotes, status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.delete('/api/repos/:id/remotes/:name', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      await removeRemote(repo.path, c.req.param('name'));
      const remotes = await listRemotes(repo.path);
      const status = await getRepoStatus(repo);
      return c.json({ remotes, status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.get('/api/repos/:id/branches', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const branches = await listBranches(repo.path);
      return c.json({ branches });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/branches/checkout', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json()) as { branch?: string; create?: boolean };
      await checkoutBranch(repo.path, body.branch ?? '', Boolean(body.create));
      const status = await getRepoStatus(repo);
      return c.json({ status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/branches/upstream', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as { branch?: string; upstream?: string };
      await setBranchUpstream(repo.path, body.branch ?? '', body.upstream ?? '');
      const status = await getRepoStatus(repo);
      return c.json({ status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.delete('/api/repos/:id/branches/upstream', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as { branch?: string };
      await unsetBranchUpstream(repo.path, body.branch ?? '');
      const status = await getRepoStatus(repo);
      return c.json({ status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/branches/track', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => ({}))) as { branch?: string; upstream?: string };
      await createTrackingBranch(repo.path, body.branch ?? '', body.upstream ?? '');
      const status = await getRepoStatus(repo);
      return c.json({ status });
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.delete('/api/repos/:id/branches/remote', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => null)) as { branch?: unknown } | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json(
          {
            error: 'Request body must be a JSON object with a branch string',
            code: 'REMOTE_BRANCH_INVALID',
          },
          400,
        );
      }
      if (typeof body.branch !== 'string' || !body.branch.trim()) {
        return c.json({ error: 'branch is required', code: 'REMOTE_BRANCH_INVALID' }, 400);
      }
      const res = await deleteRemoteBranch(repo.path, body.branch);
      const status = await getRepoStatus(repo);
      return c.json({ ...res, status });
    } catch (err) {
      if (err instanceof RemoteBranchInvalidError) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      if (err instanceof RemoteBranchNotFoundError) {
        return c.json({ error: err.message, code: err.code }, 404);
      }
      if (err instanceof RemoteBranchDeleteFailedError) {
        return c.json({ error: err.message, code: err.code }, 502);
      }
      if (err instanceof RemoteBranchDeleteError) {
        const status =
          err.code === 'REMOTE_BRANCH_NOT_FOUND'
            ? 404
            : err.code === 'REMOTE_BRANCH_INVALID'
              ? 400
              : 502;
        return c.json({ error: err.message, code: err.code }, status);
      }
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.delete('/api/repos/:id/branches', async (c) => {
    try {
      const repo = resolveRepo(c.req.param('id'));
      const body = (await c.req.json().catch(() => null)) as
        | { branch?: unknown; force?: unknown }
        | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ error: 'Request body must be a JSON object with a branch string' }, 400);
      }
      if (typeof body.branch !== 'string') {
        return c.json({ error: 'branch is required' }, 400);
      }
      if (body.force !== undefined && typeof body.force !== 'boolean') {
        return c.json({ error: 'force must be a boolean' }, 400);
      }
      await deleteBranch(repo.path, body.branch, body.force === true);
      const status = await getRepoStatus(repo);
      return c.json({ status });
    } catch (err) {
      if (err instanceof BranchNotMergedError) {
        return c.json({ error: err.message, code: err.code }, 409);
      }
      if (err instanceof BranchCurrentError) {
        return c.json({ error: err.message, code: err.code }, 409);
      }
      if (err instanceof BranchNotFoundError) {
        return c.json({ error: err.message, code: err.code }, 404);
      }
      if (err instanceof BranchInUseError) {
        return c.json({ error: err.message, code: err.code }, 409);
      }
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }
  });

  app.post('/api/repos/:id/terminal/exec', async (c) => {
    let repo;
    try {
      repo = resolveRepo(c.req.param('id'));
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }

    const body = (await c.req.json().catch(() => null)) as
      | { command?: unknown; cwd?: unknown }
      | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'Request body must be a JSON object with a command string' }, 400);
    }
    if (typeof body.command !== 'string') {
      return c.json({ error: 'command is required' }, 400);
    }
    if (body.cwd !== undefined && typeof body.cwd !== 'string') {
      return c.json({ error: 'cwd must be a string' }, 400);
    }

    let execution;
    try {
      execution = await prepareTerminalExecution({
        repoId: repo.id,
        repoPath: repo.path,
        command: body.command,
        cwd: body.cwd,
      });
    } catch (err) {
      if (err instanceof TerminalBusyError) {
        return c.json({ error: err.message, code: err.code }, 429);
      }
      if (err instanceof TerminalInputError) {
        return c.json({ error: err.message, code: err.code }, 400);
      }
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }

    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    c.header('Cache-Control', 'no-cache, no-transform');
    c.header('X-Accel-Buffering', 'no');

    return stream(c, async (s) => {
      const abort = new AbortController();
      const onRequestAbort = () => abort.abort();
      if (c.req.raw.signal.aborted) {
        abort.abort();
      } else {
        c.req.raw.signal.addEventListener('abort', onRequestAbort, { once: true });
      }
      s.onAbort(() => abort.abort());

      let chain: Promise<void> = Promise.resolve();
      const emit = (event: TerminalEvent) => {
        chain = chain
          .then(async () => {
            await s.write(`${JSON.stringify(event)}\n`);
          })
          .catch(() => {});
        return chain;
      };

      try {
        await execution.run(emit, abort.signal);
      } catch (err) {
        // Never throw once the NDJSON stream has started.
        const message = err instanceof Error ? err.message : 'Terminal command failed';
        await emit({ type: 'error', message });
      } finally {
        c.req.raw.signal.removeEventListener('abort', onRequestAbort);
        await chain.catch(() => {});
      }
    });
  });

  app.post('/api/repos/:id/terminal/kill', async (c) => {
    let repo;
    try {
      repo = resolveRepo(c.req.param('id'));
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }

    const body = (await c.req.json().catch(() => null)) as { runId?: unknown } | null;
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof body.runId !== 'string' ||
      !body.runId.trim()
    ) {
      return c.json({ error: 'runId is required' }, 400);
    }

    if (!killTerminalRun(repo.id, body.runId.trim())) {
      return c.json({ error: 'No active run with that id for this repository' }, 404);
    }
    return c.json({ ok: true });
  });

  // Live SSE watcher for instant mobile updates when code changes on desktop
  app.get('/api/repos/:id/events', async (c) => {
    let repo;
    try {
      repo = resolveRepo(c.req.param('id'));
    } catch (err) {
      const parsed = parseErrorPayload(err);
      return c.json({ error: parsed.message }, parsed.status);
    }

    return streamSSE(c, async (stream) => {
      let closed = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const watchers: fs.FSWatcher[] = [];

      const notifyChange = () => {
        if (closed) return;
        invalidateRepoCodeCache(repo.path);
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (closed) return;
          void stream.writeSSE({ event: 'repo-changed', data: String(Date.now()) }).catch(() => {});
        }, 500);
      };

      const shouldIgnoreWatchPath = (rawName: string | null): boolean => {
        if (!rawName) return false;
        const rel = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!rel) return true;
        if (
          rel === 'node_modules' ||
          rel.startsWith('node_modules/') ||
          rel.includes('/node_modules/') ||
          rel === 'dist' ||
          rel.startsWith('dist/') ||
          rel === '.vite' ||
          rel.startsWith('.vite/') ||
          rel === '.gitweb-repos.json' ||
          rel === '.gitweb-auth.json' ||
          rel.endsWith('.lock') ||
          rel.endsWith('.tmp') ||
          rel.endsWith('.swp') ||
          rel.endsWith('~')
        ) {
          return true;
        }
        if (rel === '.git' || rel.startsWith('.git/')) {
          const gitSub = rel === '.git' ? '' : rel.slice(5);
          if (!gitSub) return true;
          if (
            gitSub === 'HEAD' ||
            gitSub === 'index' ||
            gitSub === 'MERGE_HEAD' ||
            gitSub === 'REBASE_HEAD' ||
            gitSub === 'CHERRY_PICK_HEAD' ||
            gitSub.startsWith('refs/')
          ) {
            return false;
          }
          return true;
        }
        return false;
      };

      const safeWatch = (target: string, recursive: boolean) => {
        try {
          if (!fs.existsSync(target)) return;
          const watcher = fs.watch(target, { recursive }, (_eventType, filename) => {
            if (shouldIgnoreWatchPath(filename ? String(filename) : null)) {
              return;
            }
            notifyChange();
          });
          watchers.push(watcher);
        } catch {
          // Ignore OS watch limits gracefully
        }
      };

      safeWatch(repo.path, true);
      if (process.platform === 'linux') {
        safeWatch(path.join(repo.path, '.git', 'refs'), true);
      }

      const keepAlive = setInterval(() => {
        if (closed) return;
        void stream.writeSSE({ event: 'ping', data: 'ok' }).catch(() => {});
      }, 20_000);

      await stream.writeSSE({ event: 'connected', data: repo.id });

      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          closed = true;
          clearInterval(keepAlive);
          if (timer) clearTimeout(timer);
          for (const w of watchers) {
            try {
              w.close();
            } catch {
              // Ignore
            }
          }
          resolve();
        });
      });
    });
  });

  if (hasBuiltClient && distClientDir) {
    app.use('/*', serveStatic({ root: distClientDir }));
    app.get('*', async (c) => {
      const html = await fsPromises.readFile(path.join(distClientDir, 'index.html'), 'utf8');
      return c.html(html);
    });
  } else {
    app.get('/', (c) => {
      const devHintPort = clientPort ?? 5173;
      return c.html(`
        <html><body style="font-family:system-ui;background:#0d1117;color:#e6edf3;padding:2rem;">
          <h2>GitDock Web API is running on port ${port}</h2>
          <p>Run <code>npm run build</code> for standalone SPA mode, or use <code>npm run dev</code> (Vite UI on port ${devHintPort}).</p>
        </body></html>
      `);
    });
  }

  return app;
}

export async function startServer() {
  const cli = parseCliArgs(process.argv.slice(2));

  if (cli.help) {
    printServerHelp();
    process.exit(0);
  }

  let effectivePortSpec = cli.portSpec;
  let effectiveTailscalePort = cli.tailscalePort;

  if (cli.interactive) {
    const session = createPromptSession();
    try {
      console.log('\n==============================================================');
      console.log('  GitDock Web Server — Interactive Port Selector');
      console.log('==============================================================');
      const serverChoice = await promptServicePort(session, {
        title: 'Service: server (Backend API & Git Engine)',
        defaultSpec: cli.portSpec,
        suggestedPorts: [7745, 7746, 8000, 8080, 8888, 9000],
        host: cli.host,
        allowPrivileged: cli.allowPrivilegedPort,
        strict: cli.strictPort,
        allowOff: false,
      });
      effectivePortSpec = String(serverChoice.port ?? cli.portSpec);

      const tsChoice = await promptServicePort(session, {
        title: 'Companion: tailscale serve HTTPS port',
        defaultSpec: effectiveTailscalePort === null ? 'off' : String(effectiveTailscalePort),
        suggestedPorts: [8443, 8444, 9443],
        host: cli.host,
        allowPrivileged: cli.allowPrivilegedPort,
        strict: false,
        allowOff: true,
      });
      effectiveTailscalePort = tsChoice.port;
    } finally {
      session.close();
    }
  } else {
    const parsedSpec = parsePortSpec(effectivePortSpec);
    if (
      !cli.allowPrivilegedPort &&
      parsedSpec.mode === 'candidates' &&
      parsedSpec.candidates.every((p) => PRIVILEGED_WEB_PORTS.has(p))
    ) {
      console.warn(
        `[GitDock] Refusing privileged port "${effectivePortSpec}" to avoid colliding with local web services (80/443). Selecting safe port near ${DEFAULT_PORT}...`,
      );
      effectivePortSpec = String(DEFAULT_PORT);
    }
  }

  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const distClientDir = path.join(projectRoot, 'dist', 'client');
  const distIndexHtml = path.join(distClientDir, 'index.html');
  let hasBuiltClient = fs.existsSync(distIndexHtml);

  if (cli.forceBuild || (cli.ensureBuild && !hasBuiltClient)) {
    const viteBinPath = path.resolve(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js');
    if (!fs.existsSync(viteBinPath)) {
      throw new Error('Cannot auto-build client: Vite binary not found in node_modules. Run npm install.');
    }
    console.log(
      cli.forceBuild
        ? '[GitDock] Rebuilding production client bundle...'
        : '[GitDock] dist/client not found — building production client bundle...',
    );
    execFileSync(process.execPath, [viteBinPath, 'build'], {
      cwd: projectRoot,
      stdio: 'inherit',
    });
    hasBuiltClient = fs.existsSync(distIndexHtml);
  }

  const repoStore = new RepoStore(projectRoot, { workspaceRoot: cli.workspaceRoot });
  await repoStore.init(cli.repoPaths);

  const auth = await createAuthManager(projectRoot, {
    disabled: cli.noAuth,
    explicitToken: process.env.GITWEB_TOKEN,
    clientPort: cli.clientPort,
  });

  if (!auth.enabled && cli.host !== '127.0.0.1' && cli.host !== 'localhost' && cli.host !== '::1') {
    console.warn(
      `[GitDock][SECURITY] --no-auth is active while binding "${cli.host}". Any device able to reach this interface can browse folders and run Git operations without a token.`,
    );
  }

  const resolvedPort = await resolvePortSpec(effectivePortSpec, {
    host: cli.host,
    strict: cli.strictPort,
    allowPrivileged: cli.allowPrivilegedPort,
    fallbackPort: DEFAULT_PORT,
  });
  if (resolvedPort === null) {
    throw new Error('Server port cannot be disabled ("off") when starting the server directly.');
  }
  const port = resolvedPort;
  const app = createGitDockApp({
    repoStore,
    auth,
    port,
    host: cli.host,
    clientPort: cli.clientPort,
    tailscalePort: effectiveTailscalePort,
    workspaceRoot: cli.workspaceRoot,
    distClientDir,
    hasBuiltClient,
  });

  let server!: ReturnType<typeof serve>;
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      reject(err);
    };
    server = serve(
      {
        fetch: app.fetch,
        port,
        hostname: cli.host,
      },
      () => {
        server.off('error', onError);
        resolve();
      },
    );
    server.once('error', onError);
  });

  const network = await buildNetworkInfo(port, cli.host, auth.enabled, auth.token, {
    tailscalePort: effectiveTailscalePort,
    clientPort: cli.clientPort,
  });
  const qrText = await renderTerminalQr(network.pairingUrl);

  console.log('\n==============================================================');
  console.log('  GitDock Web — Mobile-First Git Diff & Sync Companion');
  console.log('==============================================================');
  console.log(`  API Server  : http://localhost:${port} (bind ${cli.host})`);
  if (cli.clientPort) {
    console.log(`  Vite Dev UI : ${network.localUrl} (proxies /api -> 127.0.0.1:${port})`);
  } else {
    console.log(`  PC Local    : ${network.localUrl}`);
  }
  for (const lan of network.lanUrls) {
    console.log(`  Phone LAN   : ${lan.url}  (${lan.label})`);
  }
  if (network.tailscale.installed) {
    if (network.tailscale.serveHttpsUrl) {
      console.log(`  Tailscale HTTPS: ${network.tailscale.serveHttpsUrl}`);
    }
    if (network.tailscale.tailscaleUrl) {
      console.log(`  Tailscale HTTP : ${network.tailscale.tailscaleUrl}`);
    }
    if (network.tailscale.serveCommand && effectiveTailscalePort !== null) {
      console.log(`  HTTPS (${effectiveTailscalePort}) : ${network.tailscale.serveCommand}`);
    }
  }
  console.log(
    `  Ports 80/443: ${network.avoidsPrivilegedPorts ? `Untouched (active port ${port})` : `Privileged port ${port} active`}`,
  );
  if (auth.enabled) {
    console.log(`  Pair URL    : ${network.pairingUrl}`);
  } else {
    console.log('  Pairing Auth: Disabled (--no-auth)');
  }
  console.log(`  Repos Loaded: ${repoStore.list().length}`);
  console.log('--------------------------------------------------------------');
  console.log('  Scan QR from your smartphone camera:');
  console.log(qrText);
  console.log('==============================================================\n');

  const shutdown = () => {
    killAllTerminalRuns();
    const forceTimer = setTimeout(() => process.exit(0), 2500);
    forceTimer.unref();
    if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return { server, port, app };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  startServer().catch((err) => {
    console.error('[GitDock] Fatal startup error:', err);
    process.exit(1);
  });
}
