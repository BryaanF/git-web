import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serve, type ServerType } from '@hono/node-server';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer } from 'vite';
import { createAuthManager } from '../src/server/auth.ts';
import { runGit } from '../src/server/git/runner.ts';
import {
  deleteRemoteBranch,
  RemoteBranchDeleteFailedError,
  RemoteBranchInvalidError,
  RemoteBranchNotFoundError,
} from '../src/server/git/service.ts';
import { createGitDockApp } from '../src/server/index.ts';
import { RepoStore } from '../src/server/repos/store.ts';
import type { BranchItem, RepoStatusSummary } from '../src/shared/types.ts';

interface TestRepo {
  tmpBase: string;
  repoPath: string;
  originPath: string;
  backupPath: string;
}

function toGitPath(target: string): string {
  return target.replace(/\\/g, '/');
}

async function makeRepo(prefix: string): Promise<TestRepo> {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const originPath = path.join(tmpBase, 'origin.git');
  const backupPath = path.join(tmpBase, 'backup.git');
  await fs.mkdir(originPath, { recursive: true });
  await fs.mkdir(backupPath, { recursive: true });
  await runGit(originPath, ['init', '--bare', '--initial-branch=main']);
  await runGit(backupPath, ['init', '--bare', '--initial-branch=main']);

  const repoPath = path.join(tmpBase, 'repo');
  await fs.mkdir(repoPath, { recursive: true });
  await runGit(repoPath, ['init', '--initial-branch=main']);
  await runGit(repoPath, ['config', 'user.name', 'GitDock Remote Delete Test']);
  await runGit(repoPath, ['config', 'user.email', 'gitdock@example.com']);
  await runGit(repoPath, ['remote', 'add', 'origin', toGitPath(originPath)]);
  await runGit(repoPath, ['remote', 'add', 'backup', toGitPath(backupPath)]);
  await fs.writeFile(path.join(repoPath, 'README.md'), '# GitDock remote branch delete test\n', 'utf8');
  await runGit(repoPath, ['add', 'README.md']);
  await runGit(repoPath, ['commit', '-m', 'initial commit']);
  await runGit(repoPath, ['push', '-u', 'origin', 'main']);
  await runGit(repoPath, ['push', 'backup', 'main']);

  return { tmpBase, repoPath, originPath, backupPath };
}

async function currentBranch(repoPath: string): Promise<string> {
  const res = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], { readOnly: true });
  return res.stdout.trim();
}

async function createPushedBranch(
  repoPath: string,
  name: string,
  remote = 'origin',
  track = true,
): Promise<void> {
  const previous = await currentBranch(repoPath);
  await runGit(repoPath, ['checkout', '-b', name]);
  await fs.writeFile(
    path.join(repoPath, `${name.replace(/\//g, '-')}.txt`),
    `work on ${name}\n`,
    'utf8',
  );
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', `commit on ${name}`]);
  if (track) {
    await runGit(repoPath, ['push', '-u', remote, name]);
  } else {
    await runGit(repoPath, ['push', remote, name]);
  }
  await runGit(repoPath, ['checkout', previous]);
}

async function refExists(repoPath: string, ref: string): Promise<boolean> {
  const res = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', ref], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  return res.exitCode === 0;
}

async function configValue(repoPath: string, key: string): Promise<string | null> {
  const res = await runGit(repoPath, ['config', '--get', key], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

async function remoteRefsSnapshot(repoPath: string): Promise<string> {
  const res = await runGit(
    repoPath,
    ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes'],
    { readOnly: true },
  );
  return res.stdout.trim();
}

async function writeHook(barePath: string, script: string): Promise<void> {
  const hooksDir = path.join(barePath, 'hooks');
  await fs.mkdir(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, 'pre-receive');
  await fs.writeFile(hookPath, script, 'utf8');
  await fs.chmod(hookPath, 0o755);
}

const CREDENTIAL_REJECT_HOOK = `#!/bin/sh
payload=$(cat)
case "$payload" in
  *refs/heads/locked*)
    echo "fatal: unable to access 'https://user:secret@example.com/repo.git': blocked by hook" >&2
    exit 1
    ;;
esac
exit 0
`;

test('deleteRemoteBranch deletes only the remote ref and tracking ref, keeping local branch and config', async () => {
  const { tmpBase, repoPath, originPath, backupPath } = await makeRepo('gitdock-remote-delete-ok-');
  try {
    await createPushedBranch(repoPath, 'feature/x');
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/feature/x'), true);
    assert.equal(await refExists(repoPath, 'refs/heads/feature/x'), true);
    assert.equal(await configValue(repoPath, 'branch.feature/x.remote'), 'origin');
    assert.equal(await configValue(repoPath, 'branch.feature/x.merge'), 'refs/heads/feature/x');

    const res = await deleteRemoteBranch(repoPath, 'origin/feature/x');
    assert.equal(typeof res.output, 'string');
    assert.ok(res.output.length > 0);

    assert.equal(await refExists(originPath, 'refs/heads/feature/x'), false);
    assert.equal(await refExists(originPath, 'refs/heads/main'), true);
    assert.equal(await refExists(backupPath, 'refs/heads/main'), true);
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/feature/x'), false);
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/main'), true);
    assert.equal(await refExists(repoPath, 'refs/remotes/backup/main'), true);
    assert.equal(await refExists(repoPath, 'refs/heads/feature/x'), true);
    assert.equal(await configValue(repoPath, 'branch.feature/x.remote'), 'origin');
    assert.equal(await configValue(repoPath, 'branch.feature/x.merge'), 'refs/heads/feature/x');
    assert.equal(await currentBranch(repoPath), 'main');

    await assert.rejects(
      () => deleteRemoteBranch(repoPath, 'feature/x'),
      (err: unknown) => err instanceof RemoteBranchInvalidError && err.code === 'REMOTE_BRANCH_INVALID',
    );
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteRemoteBranch rejects invalid names without touching refs or pushing', async () => {
  const { tmpBase, repoPath, originPath } = await makeRepo('gitdock-remote-delete-invalid-');
  try {
    await createPushedBranch(repoPath, 'keep');
    const beforeLocal = await remoteRefsSnapshot(repoPath);

    const invalidNames = [
      '',
      '   ',
      '-x',
      'a..b',
      'a b',
      'refs/heads/foo',
      'origin',
      'origin/',
      'origin/HEAD',
      'origin/foo/HEAD',
      'origin/refs/heads/foo',
      'origin/-x',
      'origin/a..b',
      'origin/a b',
      'origin/@{-1}',
      'nope/main',
    ];
    for (const name of invalidNames) {
      await assert.rejects(
        () => deleteRemoteBranch(repoPath, name),
        (err: unknown) => err instanceof RemoteBranchInvalidError && err.code === 'REMOTE_BRANCH_INVALID',
        `expected invalid remote branch to reject: ${JSON.stringify(name)}`,
      );
    }

    assert.equal(await refExists(originPath, 'refs/heads/keep'), true);
    assert.equal(await remoteRefsSnapshot(repoPath), beforeLocal);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteRemoteBranch rejects a slash remote candidate without falling back to a shorter remote', async () => {
  const { tmpBase, repoPath, originPath } = await makeRepo('gitdock-remote-delete-slash-');
  try {
    await runGit(repoPath, ['remote', 'add', 'team', toGitPath(originPath)]);
    await runGit(repoPath, ['remote', 'add', 'team/origin', toGitPath(originPath)]);
    await runGit(repoPath, ['push', 'team', 'HEAD:refs/heads/origin/foo']);
    await runGit(repoPath, ['fetch', 'team']);
    assert.equal(await refExists(repoPath, 'refs/remotes/team/origin/foo'), true);
    const before = await remoteRefsSnapshot(repoPath);

    await assert.rejects(
      () => deleteRemoteBranch(repoPath, 'team/origin/foo'),
      (err: unknown) => err instanceof RemoteBranchInvalidError && err.code === 'REMOTE_BRANCH_INVALID',
    );

    assert.equal(await refExists(originPath, 'refs/heads/origin/foo'), true);
    assert.equal(await remoteRefsSnapshot(repoPath), before);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteRemoteBranch reports a missing tracking ref and a remote-ref-missing push as NOT_FOUND', async () => {
  const { tmpBase, repoPath, originPath } = await makeRepo('gitdock-remote-delete-missing-');
  try {
    await assert.rejects(
      () => deleteRemoteBranch(repoPath, 'origin/does-not-exist'),
      (err: unknown) => err instanceof RemoteBranchNotFoundError && err.code === 'REMOTE_BRANCH_NOT_FOUND',
    );

    // Local tracking ref exists but the remote ref was already removed directly.
    await createPushedBranch(repoPath, 'ghost');
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/ghost'), true);
    await runGit(originPath, ['update-ref', '-d', 'refs/heads/ghost']);

    await assert.rejects(
      () => deleteRemoteBranch(repoPath, 'origin/ghost'),
      (err: unknown) => err instanceof RemoteBranchNotFoundError && err.code === 'REMOTE_BRANCH_NOT_FOUND',
    );
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/ghost'), true);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteRemoteBranch maps a rejected push to FAILED and redacts credential URLs', async () => {
  const { tmpBase, repoPath, originPath } = await makeRepo('gitdock-remote-delete-reject-');
  try {
    await createPushedBranch(repoPath, 'locked');
    await writeHook(originPath, CREDENTIAL_REJECT_HOOK);

    await assert.rejects(
      () => deleteRemoteBranch(repoPath, 'origin/locked'),
      (err: unknown) => {
        if (!(err instanceof RemoteBranchDeleteFailedError) || err.code !== 'REMOTE_DELETE_FAILED') {
          return false;
        }
        assert.equal(err.message.includes('secret'), false);
        assert.ok(err.message.includes('https://***@example.com/repo.git'));
        return true;
      },
    );

    assert.equal(await refExists(originPath, 'refs/heads/locked'), true);
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/locked'), true);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteRemoteBranch caps redacted output at 2000 UTF-16 code units', async () => {
  const { tmpBase, repoPath, originPath } = await makeRepo('gitdock-remote-delete-cap-');
  try {
    await createPushedBranch(repoPath, 'long');
    const longLine = `fatal: unable to access 'https://user:secret@example.com/repo.git': ${'x'.repeat(2500)}`;
    await writeHook(originPath, `#!/bin/sh\necho "${longLine}" >&2\nexit 1\n`);

    await assert.rejects(
      () => deleteRemoteBranch(repoPath, 'origin/long'),
      (err: unknown) => {
        if (!(err instanceof RemoteBranchDeleteFailedError) || err.code !== 'REMOTE_DELETE_FAILED') {
          return false;
        }
        assert.ok(err.message.length <= 2000, `message length ${err.message.length} exceeded 2000`);
        assert.equal(err.message.includes('secret'), false);
        assert.ok(err.message.includes('https://***@example.com/repo.git'));
        assert.ok(err.message.endsWith('…'));
        return true;
      },
    );
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteRemoteBranch redacts credentials from a failing push URL', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-remote-delete-creds-');
  try {
    await createPushedBranch(repoPath, 'cred');
    await runGit(repoPath, [
      'config',
      'remote.origin.pushurl',
      'http://user:secret@127.0.0.1:1/repo.git',
    ]);

    await assert.rejects(
      () => deleteRemoteBranch(repoPath, 'origin/cred'),
      (err: unknown) => {
        if (!(err instanceof RemoteBranchDeleteFailedError) || err.code !== 'REMOTE_DELETE_FAILED') {
          return false;
        }
        assert.equal(err.message.includes('secret'), false);
        return true;
      },
    );
    assert.equal(await refExists(repoPath, 'refs/heads/cred'), true);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('DELETE /api/repos/:id/branches/remote handles success, validation, missing, and failed push', async () => {
  const { tmpBase, repoPath, originPath } = await makeRepo('gitdock-remote-delete-http-');
  const dataDir = path.join(tmpBase, 'data');
  let server: ServerType | null = null;

  try {
    await fs.mkdir(dataDir, { recursive: true });
    await createPushedBranch(repoPath, 'gone');
    await createPushedBranch(repoPath, 'locked');
    await writeHook(originPath, CREDENTIAL_REJECT_HOOK);

    const repoStore = new RepoStore(dataDir);
    await repoStore.init([repoPath]);
    const repo = repoStore.list()[0];
    assert.ok(repo);

    const auth = await createAuthManager(dataDir, { disabled: true });
    const app = createGitDockApp({
      repoStore,
      auth,
      port: 0,
      host: '127.0.0.1',
    });

    const port = await new Promise<number>((resolve, reject) => {
      const created = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
        resolve(info.port);
      });
      created.once('error', reject);
      server = created;
    });

    const url = `http://127.0.0.1:${port}/api/repos/${encodeURIComponent(repo.id)}/branches/remote`;
    const del = (payload: unknown) =>
      fetch(url, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

    // Success -> 200 { status, output }
    const okRes = await del({ branch: 'origin/gone' });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { status: RepoStatusSummary; output: string };
    assert.equal(okBody.status.branch, 'main');
    assert.equal(typeof okBody.output, 'string');
    assert.ok(okBody.output.length > 0);
    assert.equal(await refExists(originPath, 'refs/heads/gone'), false);

    // Missing tracking ref -> 404 REMOTE_BRANCH_NOT_FOUND
    const missingRes = await del({ branch: 'origin/missing' });
    assert.equal(missingRes.status, 404);
    const missingBody = (await missingRes.json()) as { error: string; code?: string };
    assert.equal(missingBody.code, 'REMOTE_BRANCH_NOT_FOUND');
    assert.ok(missingBody.error.length > 0);

    // Body/type/name validation -> 400 REMOTE_BRANCH_INVALID
    for (const payload of [
      {},
      { branch: 123 },
      [] as unknown[],
      { branch: '' },
      { branch: 'a..b' },
      { branch: 'refs/heads/foo' },
      { branch: 'origin/HEAD' },
    ]) {
      const invalidRes = await del(payload);
      assert.equal(invalidRes.status, 400, `payload: ${JSON.stringify(payload)}`);
      const invalidBody = (await invalidRes.json()) as { error: string; code?: string };
      assert.equal(invalidBody.code, 'REMOTE_BRANCH_INVALID');
    }

    // Rejected push -> 502 REMOTE_DELETE_FAILED with redacted error
    const failedRes = await del({ branch: 'origin/locked' });
    assert.equal(failedRes.status, 502);
    const failedBody = (await failedRes.json()) as { error: string; code?: string };
    assert.equal(failedBody.code, 'REMOTE_DELETE_FAILED');
    assert.equal(failedBody.error.includes('secret'), false);
    assert.ok(failedBody.error.includes('https://***@example.com/repo.git'));
    assert.equal(await refExists(originPath, 'refs/heads/locked'), true);
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('BranchesTab renders remote delete control only on remote-tracking rows', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { BranchesTab } = (await viteServer.ssrLoadModule(
      '/src/client/components/BranchesTab.tsx',
    )) as typeof import('../src/client/components/BranchesTab.tsx');
    const branches: BranchItem[] = [
      {
        name: 'refs/heads/main',
        shortName: 'main',
        isCurrent: true,
        isRemote: false,
        upstream: 'origin/main',
        lastCommitSha: 'abc1234',
        lastCommitSubject: 'init',
        lastCommitDate: '2 hours ago',
      },
      {
        name: 'refs/heads/feature/x',
        shortName: 'feature/x',
        isCurrent: false,
        isRemote: false,
        ahead: 2,
        lastCommitSha: 'def5678',
        lastCommitSubject: 'feature work',
        lastCommitDate: '1 hour ago',
      },
      {
        name: 'refs/remotes/origin/main',
        shortName: 'origin/main',
        isCurrent: false,
        isRemote: true,
        lastCommitSha: 'abc1234',
        lastCommitSubject: 'init',
        lastCommitDate: '2 hours ago',
      },
    ];
    const baseProps = {
      repoId: 'repo-1',
      branches,
      loading: false,
      onRefresh: () => {},
      onCheckout: async () => {},
      onStatusUpdated: () => {},
    };

    const localHtml = renderToStaticMarkup(React.createElement(BranchesTab, baseProps));
    assert.ok(localHtml.includes('aria-label="Delete branch feature/x"'));
    assert.equal(localHtml.includes('aria-label="Delete remote branch'), false);

    const remoteHtml = renderToStaticMarkup(
      React.createElement(BranchesTab, { ...baseProps, initialFilter: 'remote' }),
    );
    assert.ok(remoteHtml.includes('aria-label="Delete remote branch origin/main"'));
    assert.equal(remoteHtml.includes('aria-label="Delete branch '), false);
    assert.equal(remoteHtml.includes('aria-label="Delete remote branch main"'), false);
  } finally {
    await viteServer.close();
  }
});

test('DeleteRemoteBranchDialog renders destructive warnings without a force option', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { DeleteRemoteBranchDialog } = (await viteServer.ssrLoadModule(
      '/src/client/components/DeleteRemoteBranchDialog.tsx',
    )) as typeof import('../src/client/components/DeleteRemoteBranchDialog.tsx');
    const branch: BranchItem = {
      name: 'refs/remotes/origin/feature/x',
      shortName: 'origin/feature/x',
      isCurrent: false,
      isRemote: true,
      lastCommitSha: 'def5678',
      lastCommitSubject: 'feature work',
      lastCommitDate: '1 hour ago',
    };
    const html = renderToStaticMarkup(
      React.createElement(DeleteRemoteBranchDialog, {
        branch,
        busy: false,
        error: null,
        onClose: () => {},
        onConfirm: () => {},
      }),
    );

    assert.ok(html.includes('role="dialog"'));
    assert.ok(html.includes('aria-modal="true"'));
    assert.ok(html.includes('aria-label="Delete remote branch"'));
    assert.ok(html.includes('origin/feature/x'));
    assert.ok(html.includes('feature work'));
    assert.ok(html.includes('shared remote server'));
    assert.ok(html.includes('cannot be undone'));
    assert.ok(html.includes('Local branches are not deleted'));
    assert.ok(html.includes('Cancel'));
    assert.ok(html.includes('>Delete remote branch<'));
    assert.equal(html.includes('Force delete'), false);
  } finally {
    await viteServer.close();
  }
});
