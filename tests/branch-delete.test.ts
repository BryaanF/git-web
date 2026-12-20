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
  BranchCurrentError,
  BranchNotFoundError,
  BranchNotMergedError,
  deleteBranch,
  listBranches,
} from '../src/server/git/service.ts';
import { createGitDockApp } from '../src/server/index.ts';
import { RepoStore } from '../src/server/repos/store.ts';
import type { BranchItem, RepoStatusSummary } from '../src/shared/types.ts';

interface TestRepo {
  tmpBase: string;
  repoPath: string;
  barePath: string;
}

async function makeRepo(prefix: string): Promise<TestRepo> {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const barePath = path.join(tmpBase, 'origin.git');
  await fs.mkdir(barePath, { recursive: true });
  await runGit(barePath, ['init', '--bare', '--initial-branch=main']);

  const repoPath = path.join(tmpBase, 'repo');
  await fs.mkdir(repoPath, { recursive: true });
  await runGit(repoPath, ['init', '--initial-branch=main']);
  await runGit(repoPath, ['config', 'user.name', 'GitDock Test']);
  await runGit(repoPath, ['config', 'user.email', 'gitdock@example.com']);
  await runGit(repoPath, ['remote', 'add', 'origin', barePath.replace(/\\/g, '/')]);
  await fs.writeFile(path.join(repoPath, 'README.md'), '# GitDock branch delete test\n', 'utf8');
  await runGit(repoPath, ['add', 'README.md']);
  await runGit(repoPath, ['commit', '-m', 'initial commit']);
  await runGit(repoPath, ['push', '-u', 'origin', 'main']);

  return { tmpBase, repoPath, barePath };
}

async function configValue(repoPath: string, key: string): Promise<string | null> {
  const res = await runGit(repoPath, ['config', '--get', key], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

async function currentBranch(repoPath: string): Promise<string> {
  const res = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], { readOnly: true });
  return res.stdout.trim();
}

async function refExists(repoPath: string, ref: string): Promise<boolean> {
  const res = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', ref], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  return res.exitCode === 0;
}

async function remoteRefsSnapshot(repoPath: string): Promise<string> {
  const res = await runGit(repoPath, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes'], {
    readOnly: true,
  });
  return res.stdout.trim();
}

async function createUnmergedBranch(repoPath: string, name: string): Promise<void> {
  await runGit(repoPath, ['checkout', '-b', name]);
  await fs.writeFile(path.join(repoPath, `${name.replace(/\//g, '-')}.txt`), `work on ${name}\n`, 'utf8');
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', `commit on ${name}`]);
  await runGit(repoPath, ['checkout', 'main']);
}

test('deleteBranch safely deletes a merged local branch without touching the current branch', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-branch-delete-merged-');
  try {
    await runGit(repoPath, ['branch', 'merged']);
    assert.equal(await refExists(repoPath, 'refs/heads/merged'), true);

    await deleteBranch(repoPath, 'merged');

    assert.equal(await refExists(repoPath, 'refs/heads/merged'), false);
    assert.equal(await currentBranch(repoPath), 'main');
    const branches = await listBranches(repoPath);
    assert.equal(
      branches.some((b) => !b.isRemote && b.shortName === 'merged'),
      false,
    );
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteBranch rejects the current branch even with force', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-branch-delete-current-');
  try {
    await assert.rejects(
      () => deleteBranch(repoPath, 'main'),
      (err: unknown) => err instanceof BranchCurrentError && err.code === 'BRANCH_IS_CURRENT',
    );
    await assert.rejects(
      () => deleteBranch(repoPath, 'main', true),
      (err: unknown) => err instanceof BranchCurrentError && err.code === 'BRANCH_IS_CURRENT',
    );
    assert.equal(await refExists(repoPath, 'refs/heads/main'), true);
    assert.equal(await currentBranch(repoPath), 'main');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteBranch rejects invalid branch names without modifying refs', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-branch-delete-invalid-');
  try {
    const before = await remoteRefsSnapshot(repoPath);
    for (const name of ['', '-x', 'a..b', 'a b']) {
      await assert.rejects(
        () => deleteBranch(repoPath, name),
        (err: unknown) => err instanceof Error,
        `expected invalid name to reject: ${JSON.stringify(name)}`,
      );
    }
    assert.equal(await refExists(repoPath, 'refs/heads/main'), true);
    assert.equal(await remoteRefsSnapshot(repoPath), before);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteBranch safe delete refuses an unmerged branch and keeps its ref', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-branch-delete-unmerged-');
  try {
    await createUnmergedBranch(repoPath, 'unmerged');
    const beforeRemotes = await remoteRefsSnapshot(repoPath);

    await assert.rejects(
      () => deleteBranch(repoPath, 'unmerged', false),
      (err: unknown) => err instanceof BranchNotMergedError && err.code === 'BRANCH_NOT_MERGED',
    );

    assert.equal(await refExists(repoPath, 'refs/heads/unmerged'), true);
    assert.equal(await remoteRefsSnapshot(repoPath), beforeRemotes);

    await deleteBranch(repoPath, 'unmerged', true);
    assert.equal(await refExists(repoPath, 'refs/heads/unmerged'), false);
    assert.equal(await currentBranch(repoPath), 'main');
    assert.equal(await remoteRefsSnapshot(repoPath), beforeRemotes);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteBranch reports a missing branch as BranchNotFoundError', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-branch-delete-missing-');
  try {
    await assert.rejects(
      () => deleteBranch(repoPath, 'does-not-exist'),
      (err: unknown) => err instanceof BranchNotFoundError && err.code === 'BRANCH_NOT_FOUND',
    );
    assert.equal(await refExists(repoPath, 'refs/heads/main'), true);
    assert.equal(await refExists(repoPath, 'refs/heads/does-not-exist'), false);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleteBranch deletes merged branch names containing a slash', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-branch-delete-slash-');
  try {
    await runGit(repoPath, ['branch', 'feature/x']);
    await deleteBranch(repoPath, 'feature/x');
    assert.equal(await refExists(repoPath, 'refs/heads/feature/x'), false);
    assert.equal(await currentBranch(repoPath), 'main');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('deleting a local branch keeps remote-tracking refs and clears branch config', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-branch-delete-upstream-');
  try {
    await runGit(repoPath, ['branch', 'tracked']);
    await runGit(repoPath, ['push', '-u', 'origin', 'tracked']);
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/tracked'), true);
    assert.equal(await configValue(repoPath, 'branch.tracked.remote'), 'origin');
    const beforeRemotes = await remoteRefsSnapshot(repoPath);

    await deleteBranch(repoPath, 'tracked');

    assert.equal(await refExists(repoPath, 'refs/heads/tracked'), false);
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/tracked'), true);
    assert.equal(await configValue(repoPath, 'branch.tracked.remote'), null);
    assert.equal(await configValue(repoPath, 'branch.tracked.merge'), null);
    assert.equal(await remoteRefsSnapshot(repoPath), beforeRemotes);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('DELETE /api/repos/:id/branches handles safe/force delete and typed errors', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-branch-delete-http-');
  const dataDir = path.join(tmpBase, 'data');
  let server: ServerType | null = null;

  try {
    await fs.mkdir(dataDir, { recursive: true });
    await runGit(repoPath, ['branch', 'merged']);
    await createUnmergedBranch(repoPath, 'unmerged');
    await runGit(repoPath, ['checkout', 'main']);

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

    const url = `http://127.0.0.1:${port}/api/repos/${encodeURIComponent(repo.id)}/branches`;
    const del = (payload: unknown) =>
      fetch(url, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

    // Safe delete of merged branch
    const mergedRes = await del({ branch: 'merged' });
    assert.equal(mergedRes.status, 200);
    const mergedBody = (await mergedRes.json()) as { status: RepoStatusSummary };
    assert.equal(mergedBody.status.branch, 'main');
    assert.equal(await refExists(repoPath, 'refs/heads/merged'), false);

    // Current branch -> 409 BRANCH_IS_CURRENT (even with force)
    for (const force of [undefined, true]) {
      const currentRes = await del(force === undefined ? { branch: 'main' } : { branch: 'main', force });
      assert.equal(currentRes.status, 409);
      const body = (await currentRes.json()) as { error: string; code?: string };
      assert.equal(body.code, 'BRANCH_IS_CURRENT');
      assert.ok(body.error.length > 0);
    }
    assert.equal(await refExists(repoPath, 'refs/heads/main'), true);

    // Unmerged without force -> 409 BRANCH_NOT_MERGED, ref stays
    const unmergedRes = await del({ branch: 'unmerged' });
    assert.equal(unmergedRes.status, 409);
    const unmergedBody = (await unmergedRes.json()) as { error: string; code?: string };
    assert.equal(unmergedBody.code, 'BRANCH_NOT_MERGED');
    assert.equal(await refExists(repoPath, 'refs/heads/unmerged'), true);

    // Force delete -> 200
    const forceRes = await del({ branch: 'unmerged', force: true });
    assert.equal(forceRes.status, 200);
    assert.equal(await refExists(repoPath, 'refs/heads/unmerged'), false);

    // Missing branch -> 404 BRANCH_NOT_FOUND
    const missingRes = await del({ branch: 'nope' });
    assert.equal(missingRes.status, 404);
    const missingBody = (await missingRes.json()) as { error: string; code?: string };
    assert.equal(missingBody.code, 'BRANCH_NOT_FOUND');

    // Invalid name -> 400
    const invalidRes = await del({ branch: 'a..b' });
    assert.equal(invalidRes.status, 400);
    const emptyRes = await del({ branch: '' });
    assert.equal(emptyRes.status, 400);

    // Type validation -> 400
    const badForceRes = await del({ branch: 'anything', force: 'true' });
    assert.equal(badForceRes.status, 400);
    const badBranchRes = await del({ branch: 123 });
    assert.equal(badBranchRes.status, 400);
    const emptyBodyRes = await del({});
    assert.equal(emptyBodyRes.status, 400);
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('BranchesTab renders a delete control only for local non-current branches', async () => {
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

    const html = renderToStaticMarkup(
      React.createElement(BranchesTab, {
        repoId: 'repo-1',
        branches,
        loading: false,
        onRefresh: () => {},
        onCheckout: async () => {},
        onStatusUpdated: () => {},
      }),
    );

    assert.ok(html.includes('aria-label="Delete branch feature/x"'));
    assert.equal(html.includes('aria-label="Delete branch main"'), false);
    assert.equal(html.includes('aria-label="Delete branch origin/main"'), false);
  } finally {
    await viteServer.close();
  }
});

test('DeleteBranchDialog renders branch details and only offers Force delete when forceRequired', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { DeleteBranchDialog } = (await viteServer.ssrLoadModule(
      '/src/client/components/DeleteBranchDialog.tsx',
    )) as typeof import('../src/client/components/DeleteBranchDialog.tsx');
    const branch: BranchItem = {
      name: 'refs/heads/feature/x',
      shortName: 'feature/x',
      isCurrent: false,
      isRemote: false,
      ahead: 2,
      lastCommitSha: 'def5678',
      lastCommitSubject: 'feature work',
      lastCommitDate: '1 hour ago',
    };
    const baseProps = {
      branch,
      busy: false,
      error: null,
      onClose: () => {},
      onConfirm: () => {},
      onForceConfirm: () => {},
    };

    const safeHtml = renderToStaticMarkup(
      React.createElement(DeleteBranchDialog, { ...baseProps, forceRequired: false }),
    );
    assert.ok(safeHtml.includes('role="dialog"'));
    assert.ok(safeHtml.includes('aria-modal="true"'));
    assert.ok(safeHtml.includes('feature/x'));
    assert.ok(safeHtml.includes('feature work'));
    assert.ok(safeHtml.includes('2 unpushed commits'));
    assert.ok(safeHtml.includes('no upstream'));
    assert.ok(safeHtml.includes('Delete branch'));
    assert.equal(safeHtml.includes('Force delete'), false);

    const forceHtml = renderToStaticMarkup(
      React.createElement(DeleteBranchDialog, { ...baseProps, forceRequired: true }),
    );
    assert.ok(forceHtml.includes('Not fully merged'));
    assert.ok(forceHtml.includes('Force delete'));
    assert.equal(forceHtml.includes('>Delete branch<'), false);
  } finally {
    await viteServer.close();
  }
});
