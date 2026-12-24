import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runGit } from '../src/server/git/runner.ts';
import {
  createTrackingBranch,
  getCommitHistory,
  getRepoStatus,
  listBranches,
  setBranchUpstream,
  unsetBranchUpstream,
} from '../src/server/git/service.ts';
import type { RepoEntry } from '../src/shared/types.ts';

interface TrackingRepo {
  tmpBase: string;
  repoPath: string;
  barePath: string;
}

/**
 * Creates a throwaway bare "origin" plus a work repo that already pushed and
 * tracks its initial branch. Everything stays on disk: no network involved.
 */
async function makeTrackingRepo(prefix: string, initialBranch = 'main'): Promise<TrackingRepo> {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const barePath = path.join(tmpBase, 'origin.git');
  await fs.mkdir(barePath, { recursive: true });
  await runGit(barePath, ['init', '--bare', '--initial-branch=main']);

  const repoPath = path.join(tmpBase, 'repo');
  await fs.mkdir(repoPath, { recursive: true });
  await runGit(repoPath, ['init', `--initial-branch=${initialBranch}`]);
  await runGit(repoPath, ['config', 'user.name', 'GitDock Test']);
  await runGit(repoPath, ['config', 'user.email', 'gitdock@example.com']);
  await runGit(repoPath, ['remote', 'add', 'origin', barePath.replace(/\\/g, '/')]);
  await fs.writeFile(path.join(repoPath, 'README.md'), '# GitDock upstream test\n', 'utf8');
  await runGit(repoPath, ['add', 'README.md']);
  await runGit(repoPath, ['commit', '-m', 'initial commit']);
  await runGit(repoPath, ['push', '-u', 'origin', initialBranch]);

  return { tmpBase, repoPath, barePath };
}

function repoEntry(repoPath: string): RepoEntry {
  return {
    id: 'test-upstream-repo',
    name: 'repo',
    path: repoPath,
    addedAt: new Date().toISOString(),
  };
}

async function configValue(repoPath: string, key: string): Promise<string | null> {
  const res = await runGit(repoPath, ['config', '--get', key], {
    allowNonZeroExit: true,
    readOnly: true,
  });
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

async function upstreamShortName(repoPath: string, branch: string): Promise<string | null> {
  const res = await runGit(repoPath, ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], {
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

test('baseline: fresh clone-style repo tracks origin/main', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-baseline-');
  try {
    const branches = await listBranches(repoPath);
    const main = branches.find((branch) => branch.shortName === 'main' && !branch.isRemote);
    assert.ok(main, 'expected a local main branch');
    assert.equal(main.isCurrent, true);
    assert.equal(main.upstream, 'origin/main');

    const status = await getRepoStatus(repoEntry(repoPath));
    assert.equal(status.branch, 'main');
    assert.equal(status.upstream, 'origin/main');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('unsetBranchUpstream clears tracking config and status upstream', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-unset-');
  try {
    await unsetBranchUpstream(repoPath, 'main');

    const remoteConfig = await runGit(repoPath, ['config', '--get', 'branch.main.remote'], {
      allowNonZeroExit: true,
      readOnly: true,
    });
    assert.notEqual(remoteConfig.exitCode, 0);
    assert.equal(await configValue(repoPath, 'branch.main.merge'), null);

    const status = await getRepoStatus(repoEntry(repoPath));
    assert.equal(status.upstream, null);

    const branches = await listBranches(repoPath);
    const main = branches.find((branch) => branch.shortName === 'main' && !branch.isRemote);
    assert.ok(main);
    assert.equal(main.upstream, undefined);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('setBranchUpstream re-attaches an existing remote-tracking ref', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-set-');
  try {
    await unsetBranchUpstream(repoPath, 'main');
    assert.equal(await upstreamShortName(repoPath, 'main'), null);

    await setBranchUpstream(repoPath, 'main', 'origin/main');

    assert.equal(await upstreamShortName(repoPath, 'main'), 'origin/main');
    const status = await getRepoStatus(repoEntry(repoPath));
    assert.equal(status.upstream, 'origin/main');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('setBranchUpstream works for a non-current branch name containing a slash', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-feature-');
  try {
    await runGit(repoPath, ['branch', 'feature/x']);
    await setBranchUpstream(repoPath, 'feature/x', 'origin/main');

    assert.equal(await configValue(repoPath, 'branch.feature/x.remote'), 'origin');
    assert.equal(await configValue(repoPath, 'branch.feature/x.merge'), 'refs/heads/main');
    assert.equal(await currentBranch(repoPath), 'main');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('createTrackingBranch creates, checks out, and tracks the remote branch', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-track-');
  try {
    await createTrackingBranch(repoPath, 'release', 'origin/main');

    assert.equal(await currentBranch(repoPath), 'release');
    assert.equal(await upstreamShortName(repoPath, 'release'), 'origin/main');

    const status = await getRepoStatus(repoEntry(repoPath));
    assert.equal(status.branch, 'release');
    assert.equal(status.upstream, 'origin/main');

    const branches = await listBranches(repoPath);
    const release = branches.find((branch) => branch.shortName === 'release' && !branch.isRemote);
    assert.ok(release);
    assert.equal(release.isCurrent, true);
    assert.equal(release.upstream, 'origin/main');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('createTrackingBranch creates local main (not master) from origin/main', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-nomaster-', 'master');
  try {
    assert.equal(await currentBranch(repoPath), 'master');
    await runGit(repoPath, ['push', 'origin', 'master:main']);
    await runGit(repoPath, ['fetch', 'origin']);
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/main'), true);

    await createTrackingBranch(repoPath, 'main', 'origin/main');

    assert.equal(await currentBranch(repoPath), 'main');
    assert.equal(await refExists(repoPath, 'refs/heads/main'), true);
    assert.equal(await upstreamShortName(repoPath, 'main'), 'origin/main');
    assert.equal(await configValue(repoPath, 'branch.main.remote'), 'origin');
    assert.equal(await configValue(repoPath, 'branch.main.merge'), 'refs/heads/main');

    const status = await getRepoStatus(repoEntry(repoPath));
    assert.equal(status.branch, 'main');
    assert.equal(status.upstream, 'origin/main');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('upstream helpers reject unknown branches without touching config', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-missing-branch-');
  try {
    const beforeRemote = await configValue(repoPath, 'branch.main.remote');
    const beforeMerge = await configValue(repoPath, 'branch.main.merge');

    await assert.rejects(
      () => setBranchUpstream(repoPath, 'nope', 'origin/main'),
      /Branch not found|does not exist|no upstream/i,
    );
    await assert.rejects(
      () => unsetBranchUpstream(repoPath, 'nope'),
      /Branch not found|does not exist|no upstream/i,
    );

    assert.equal(await configValue(repoPath, 'branch.main.remote'), beforeRemote);
    assert.equal(await configValue(repoPath, 'branch.main.merge'), beforeMerge);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('setBranchUpstream rejects upstream refs that are not fetched remote-tracking branches', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-bad-ref-');
  try {
    const beforeRemote = await configValue(repoPath, 'branch.main.remote');
    const beforeMerge = await configValue(repoPath, 'branch.main.merge');

    const badUpstreams = ['', 'master', 'origin/nope', 'origin/-x', 'HEAD', 'refs/heads/main'];
    for (const bad of badUpstreams) {
      await assert.rejects(
        () => setBranchUpstream(repoPath, 'main', bad),
        /Upstream must be a remote-tracking branch|Remote branch not found|Invalid upstream branch/,
        `expected ${JSON.stringify(bad)} to be rejected`,
      );
    }

    assert.equal(await configValue(repoPath, 'branch.main.remote'), beforeRemote);
    assert.equal(await configValue(repoPath, 'branch.main.merge'), beforeMerge);
    assert.equal(await upstreamShortName(repoPath, 'main'), 'origin/main');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('createTrackingBranch rejects existing and invalid branch names', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-bad-branch-');
  try {
    await assert.rejects(
      () => createTrackingBranch(repoPath, 'main', 'origin/main'),
      /already exists/,
    );

    for (const bad of ['-x', 'a..b', 'a b']) {
      await assert.rejects(
        () => createTrackingBranch(repoPath, bad, 'origin/main'),
        /Invalid/,
        `expected ${JSON.stringify(bad)} to be rejected`,
      );
    }

    assert.equal(await currentBranch(repoPath), 'main');
    assert.equal(await refExists(repoPath, 'refs/heads/-x'), false);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('refs/remotes/origin/HEAD symref is hidden from branch list and remote refs', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-remote-head-');
  try {
    await runGit(repoPath, ['remote', 'set-head', 'origin', 'main']);
    assert.equal(await refExists(repoPath, 'refs/remotes/origin/HEAD'), true);

    const branches = await listBranches(repoPath);
    assert.equal(
      branches.some((branch) => branch.name === 'origin' || branch.shortName === 'origin'),
      false,
      'symref shortName should not appear as a branch named origin',
    );
    const remoteBranches = branches.filter((branch) => branch.isRemote);
    assert.equal(
      remoteBranches.some((branch) => branch.name.endsWith('/HEAD') || branch.shortName.endsWith('/HEAD')),
      false,
      'no remote branch should end with /HEAD',
    );
    assert.deepEqual(remoteBranches.map((branch) => branch.shortName), ['origin/main']);

    // Exercise allRemoteRefs in getCommitHistory (no upstream -> falls back to all remote refs)
    await unsetBranchUpstream(repoPath, 'main');
    const history = await getCommitHistory(repoPath);
    assert.equal(history.commits.length > 0, true);
    assert.equal(
      history.commits[0].pushedToRefs.includes('origin'),
      false,
      'symref shortName origin must not be treated as a remote ref',
    );
    assert.deepEqual(history.commits[0].pushedToRefs, ['origin/main']);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('unsetBranchUpstream rejects branches without an upstream', async () => {
  const { tmpBase, repoPath } = await makeTrackingRepo('gitdock-upstream-no-upstream-');
  try {
    await runGit(repoPath, ['branch', 'plain']);

    await assert.rejects(() => unsetBranchUpstream(repoPath, 'plain'), /has no upstream/);
    assert.equal(await configValue(repoPath, 'branch.plain.remote'), null);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});
