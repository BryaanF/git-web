import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseStatusPorcelainV2Z, parseUnifiedPatch } from '../src/server/git/parsers.ts';
import { runGit } from '../src/server/git/runner.ts';
import { readGitStatus } from '../src/server/git/status.ts';
import {
  assertSafeRepoPath,
  checkoutBranch,
  createCommit,
  discardChanges,
  getCommitDetail,
  getCommitFileDiff,
  getCommitHistory,
  getRepoFileContent,
  getRepoStatus,
  getRepoTree,
  getUncommitPreview,
  invalidateRepoCodeCache,
  getWorkingFileDiff,
  pushBranch,
  stageFiles,
  uncommitCommit,
  verifyRemoteSync,
} from '../src/server/git/service.ts';

test('parseStatusPorcelainV2Z separates staged, unstaged, untracked, and renamed files', () => {
  const sample = [
    '# branch.oid abcdef1234567890',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    '1 MM N... 100644 100644 100644 111111 222222 src/app.ts',
    '1 A. N... 000000 100644 100644 000000 333333 src/new.ts',
    '2 R. N... 100644 100644 100644 444444 444444 R100 src/renamed.ts\0src/old.ts',
    '? notes/todo.md',
    'u UU N... 100644 100644 100644 100644 555555 666666 777777 conflict.txt',
    '',
  ].join('\0');

  const parsed = parseStatusPorcelainV2Z(sample);
  assert.equal(parsed.branch, 'main');
  assert.equal(parsed.upstream, 'origin/main');
  assert.equal(parsed.ahead, 2);
  assert.equal(parsed.behind, 1);

  assert.equal(parsed.staged.length, 3);
  assert.equal(parsed.staged[0].path, 'src/app.ts');
  assert.equal(parsed.staged[2].oldPath, 'src/old.ts');

  assert.equal(parsed.unstaged.length, 2);
  assert.equal(parsed.unstaged[0].path, 'src/app.ts');
  assert.equal(parsed.unstaged[1].path, 'notes/todo.md');
  assert.equal(parsed.unstaged[1].isUntracked, true);

  assert.equal(parsed.conflicted.length, 1);
  assert.equal(parsed.conflicted[0].path, 'conflict.txt');
});

test('readGitStatus separates file-level worktree scanning from branch-only metadata', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-status-'));
  const repoPath = path.join(tmpBase, 'repo');

  try {
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await fs.mkdir(path.join(repoPath, 'new', 'nested'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'new', 'a.txt'), 'a\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'new', 'nested', 'b.txt'), 'b\n', 'utf8');

    const worktreeStatus = await readGitStatus(repoPath);
    assert.equal(worktreeStatus.branch, 'main');
    assert.deepEqual(
      worktreeStatus.unstaged.map((file) => file.path).sort(),
      ['new/a.txt', 'new/nested/b.txt'],
    );

    const branchStatus = await readGitStatus(repoPath, 'branch');
    assert.equal(branchStatus.branch, 'main');
    assert.deepEqual(branchStatus.unstaged, []);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('getRepoStatus expands new folders into individual untracked files', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-nested-'));
  const repoPath = path.join(tmpBase, 'repo');

  try {
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);

    await fs.mkdir(path.join(repoPath, 'src', 'nested'), { recursive: true });
    await fs.writeFile(
      path.join(repoPath, 'src', 'nested', 'tracked.ts'),
      'export const v = 1;\n',
      'utf8',
    );
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'Initial commit']);

    await fs.writeFile(
      path.join(repoPath, 'src', 'nested', 'tracked.ts'),
      'export const v = 2;\n',
      'utf8',
    );
    await fs.mkdir(path.join(repoPath, 'docs', 'new'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'docs', 'new', 'guide.md'), '# Guide\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'docs', 'new', 'todo.md'), '- item\n', 'utf8');

    const repo = {
      id: 'nested',
      name: 'nested',
      path: repoPath,
      addedAt: new Date().toISOString(),
    };
    const status = await getRepoStatus(repo);

    assert.deepEqual(
      status.unstaged.map((file) => file.path).sort(),
      ['docs/new/guide.md', 'docs/new/todo.md', 'src/nested/tracked.ts'],
    );
    assert.ok(status.unstaged.every((file) => !file.path.endsWith('/')));

    const trackedDiff = await getWorkingFileDiff(repoPath, 'src/nested/tracked.ts', 'unstaged');
    assert.equal(trackedDiff.additions, 1);
    assert.equal(trackedDiff.deletions, 1);

    const addedDiff = await getWorkingFileDiff(
      repoPath,
      'docs/new/guide.md',
      'unstaged',
      3,
      'untracked',
    );
    assert.equal(addedDiff.status, 'untracked');
    assert.equal(addedDiff.additions, 1);
    assert.ok(addedDiff.patch.includes('+# Guide'));

    const discarded = await discardChanges(repoPath, { paths: ['docs/new/guide.md'] });
    assert.deepEqual(discarded.untrackedDeleted, ['docs/new/guide.md']);

    const afterDiscard = await getRepoStatus(repo);
    assert.deepEqual(
      afterDiscard.unstaged.map((file) => file.path).sort(),
      ['docs/new/todo.md', 'src/nested/tracked.ts'],
    );
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('getRepoStatus attaches additions/deletions for tracked, staged, and untracked files', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-stats-'));
  const repoPath = path.join(tmpBase, 'repo');

  try {
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);
    await fs.writeFile(
      path.join(repoPath, 'tracked.ts'),
      'line one\nline two\nline three\n',
      'utf8',
    );
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'Initial commit']);

    // Tracked modified (unstaged): replace one line
    await fs.writeFile(
      path.join(repoPath, 'tracked.ts'),
      'line one\nline 2 changed\nline three\n',
      'utf8',
    );
    // Staged new file: 2 added lines
    await fs.writeFile(path.join(repoPath, 'staged.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    await runGit(repoPath, ['add', 'staged.ts']);
    // Untracked new file: 3 lines
    await fs.mkdir(path.join(repoPath, 'notes'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'notes', 'new.md'), '# Title\n- one\n- two\n', 'utf8');

    const repo = {
      id: 'stats',
      name: 'stats',
      path: repoPath,
      addedAt: new Date().toISOString(),
    };
    const status = await getRepoStatus(repo);

    const tracked = status.unstaged.find((f) => f.path === 'tracked.ts');
    assert.ok(tracked, 'Expected tracked.ts in unstaged');
    assert.equal(tracked.additions, 1);
    assert.equal(tracked.deletions, 1);

    const staged = status.staged.find((f) => f.path === 'staged.ts');
    assert.ok(staged, 'Expected staged.ts in staged');
    assert.equal(staged.additions, 2);
    assert.equal(staged.deletions, 0);

    const untracked = status.unstaged.find((f) => f.path === 'notes/new.md');
    assert.ok(untracked, 'Expected notes/new.md in unstaged');
    assert.equal(untracked.additions, 3);
    assert.equal(untracked.deletions, 0);

    // Unborn HEAD repository (no commits yet) stays safe and reports cached stats.
    const unbornPath = path.join(tmpBase, 'unborn');
    await fs.mkdir(unbornPath, { recursive: true });
    await runGit(unbornPath, ['init', '--initial-branch=main']);
    await fs.writeFile(path.join(unbornPath, 'first.txt'), 'alpha\nbeta\n', 'utf8');
    await runGit(unbornPath, ['add', 'first.txt']);
    const unbornStatus = await getRepoStatus({
      id: 'unborn',
      name: 'unborn',
      path: unbornPath,
      addedAt: new Date().toISOString(),
    });
    const unbornFile = unbornStatus.staged.find((f) => f.path === 'first.txt');
    assert.ok(unbornFile, 'Expected staged first.txt in unborn repo');
    assert.equal(unbornFile.additions, 2);
    assert.equal(unbornFile.deletions, 0);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('getRepoTree marks working-tree and last-commit files, and serves cached file content', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-code-'));
  const repoPath = path.join(tmpBase, 'repo');

  try {
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);
    await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'src', 'unchanged.ts'), 'export const stable = 1;\n');
    await fs.writeFile(path.join(repoPath, 'src', 'tracked.ts'), 'export const value = 1;\n');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'Base snapshot']);

    await fs.mkdir(path.join(repoPath, 'docs'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'docs', 'added-in-head.md'), '# Added in HEAD\n');
    await fs.writeFile(path.join(repoPath, 'src', 'tracked.ts'), 'export const value = 2;\n');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'HEAD changes']);

    await fs.writeFile(path.join(repoPath, 'src', 'tracked.ts'), 'export const value = 3;\n');
    await fs.mkdir(path.join(repoPath, 'docs', 'new'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'docs', 'new', 'untracked.md'), '# Fresh\n');

    const repo = {
      id: 'code',
      name: 'code',
      path: repoPath,
      addedAt: new Date().toISOString(),
    };
    const tree = await getRepoTree(repo);

    assert.equal(tree.branch, 'main');
    assert.equal(tree.lastCommit?.subject, 'HEAD changes');

    const byPath = new Map(tree.files.map((file) => [file.path, file]));
    assert.equal(tree.files.every((file) => !file.path.endsWith('/')), true);
    assert.deepEqual(byPath.get('src/unchanged.ts'), {
      path: 'src/unchanged.ts',
      status: 'unchanged',
    });
    assert.equal(byPath.get('src/tracked.ts')?.status, 'modified');
    assert.equal(byPath.get('src/tracked.ts')?.section, 'unstaged');
    assert.equal(byPath.get('src/tracked.ts')?.lastCommitStatus, 'modified');
    assert.equal(byPath.get('docs/added-in-head.md')?.status, 'unchanged');
    assert.equal(byPath.get('docs/added-in-head.md')?.lastCommitStatus, 'added');
    assert.equal(byPath.get('docs/new/untracked.md')?.status, 'untracked');
    assert.equal(byPath.get('docs/new/untracked.md')?.isUntracked, true);

    const unchangedFile = await getRepoFileContent(repoPath, 'src/unchanged.ts');
    assert.equal(unchangedFile.source, 'worktree');
    assert.ok(unchangedFile.content?.includes('export const stable = 1;'));
    const trackedFile = await getRepoFileContent(repoPath, 'src/tracked.ts');
    assert.ok(trackedFile.content?.includes('export const value = 3;'));
    const untrackedFile = await getRepoFileContent(repoPath, 'docs/new/untracked.md');
    assert.ok(untrackedFile.content?.includes('# Fresh'));
    await assert.rejects(() => getRepoFileContent(repoPath, '../outside.txt'), /Invalid repository file path/);

    await fs.rm(path.join(repoPath, 'src', 'unchanged.ts'));
    invalidateRepoCodeCache(repoPath);
    const deletedTree = await getRepoTree(repo);
    assert.equal(
      deletedTree.files.find((file) => file.path === 'src/unchanged.ts')?.status,
      'deleted',
    );
    const deletedContent = await getRepoFileContent(repoPath, 'src/unchanged.ts');
    assert.equal(deletedContent.source, 'index');
    assert.ok(deletedContent.content?.includes('export const stable = 1;'));

    // Deleted tracked folder: files stay in the tree as unstaged deletions, then staged ones.
    await fs.mkdir(path.join(repoPath, 'obsolete'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'obsolete', 'a.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(repoPath, 'obsolete', 'b.ts'), 'export const b = 2;\n');
    await runGit(repoPath, ['add', 'obsolete']);
    await runGit(repoPath, ['commit', '-m', 'Add obsolete folder']);

    await fs.rm(path.join(repoPath, 'obsolete'), { recursive: true, force: true });
    invalidateRepoCodeCache(repoPath);
    const unstagedDeletedTree = await getRepoTree(repo);
    for (const deletedPath of ['obsolete/a.ts', 'obsolete/b.ts']) {
      const entry = unstagedDeletedTree.files.find((file) => file.path === deletedPath);
      assert.equal(entry?.status, 'deleted', `Expected ${deletedPath} deleted after fs.rm`);
      assert.equal(entry?.section, 'unstaged', `Expected ${deletedPath} unstaged after fs.rm`);
    }

    await runGit(repoPath, ['rm', '-r', '--quiet', 'obsolete']);
    invalidateRepoCodeCache(repoPath);
    const stagedDeletedTree = await getRepoTree(repo);
    for (const deletedPath of ['obsolete/a.ts', 'obsolete/b.ts']) {
      const entry = stagedDeletedTree.files.find((file) => file.path === deletedPath);
      assert.equal(entry?.status, 'deleted', `Expected ${deletedPath} deleted after git rm`);
      assert.equal(entry?.section, 'staged', `Expected ${deletedPath} staged after git rm`);
    }
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('assertSafeRepoPath blocks parent traversal, control chars, and .git metadata access', () => {
  const root = path.resolve(os.tmpdir(), 'sample-repo');
  assert.throws(() => assertSafeRepoPath(root, '../secret.txt'));
  assert.throws(() => assertSafeRepoPath(root, '.git/config'));
  assert.throws(() => assertSafeRepoPath(root, 'src/index.ts\nHEAD:secret'));
  assert.throws(() => assertSafeRepoPath(root, 'src/index.ts\0bad'));
  const ok = assertSafeRepoPath(root, 'src/index.ts');
  assert.equal(ok, path.join(root, 'src', 'index.ts'));
  const doubleDotName = assertSafeRepoPath(root, 'src/v1..v2.ts');
  assert.equal(doubleDotName, path.join(root, 'src', 'v1..v2.ts'));
});

test('checkoutBranch rejects leading dash flags and control characters', async () => {
  const root = path.resolve(os.tmpdir(), 'sample-repo');
  await assert.rejects(() => checkoutBranch(root, '--orphan=hack', true), /Invalid branch name/);
  await assert.rejects(() => checkoutBranch(root, '-B main', false), /Invalid branch name/);
  await assert.rejects(() => checkoutBranch(root, 'feat\n--force', true), /Invalid branch name/);
  await assert.rejects(() => checkoutBranch(root, '   ', false), /Branch name is required/);
});

test('Git integration: unstaged, untracked, staged diffs & live pushed vs unpushed verification', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-test-'));
  const bareRemote = path.join(tmpBase, 'origin.git');
  const workRepo = path.join(tmpBase, 'work');

  try {
    await fs.mkdir(bareRemote, { recursive: true });
    await runGit(bareRemote, ['init', '--bare', '--initial-branch=main']);

    await fs.mkdir(workRepo, { recursive: true });
    await runGit(workRepo, ['init', '--initial-branch=main']);
    await runGit(workRepo, ['config', 'user.name', 'Test User']);
    await runGit(workRepo, ['config', 'user.email', 'test@example.com']);
    await runGit(workRepo, ['remote', 'add', 'origin', bareRemote]);

    // Commit 1 (pushed)
    await fs.writeFile(path.join(workRepo, 'app.ts'), 'export const v = 1;\n', 'utf8');
    await fs.writeFile(path.join(workRepo, 'staged.ts'), 'export const s = "a";\n', 'utf8');
    await runGit(workRepo, ['add', '-A']);
    await runGit(workRepo, ['commit', '-m', 'Initial commit']);
    await runGit(workRepo, ['push', '-u', 'origin', 'main']);

    // Commit 2 (local unpushed)
    await fs.writeFile(path.join(workRepo, 'app.ts'), 'export const v = 2;\n', 'utf8');
    await runGit(workRepo, ['add', 'app.ts']);
    await runGit(workRepo, ['commit', '-m', 'Local unpushed commit']);

    // Working tree: staged change, unstaged change, and untracked file
    await fs.writeFile(path.join(workRepo, 'staged.ts'), 'export const s = "b";\n', 'utf8');
    await stageFiles(workRepo, ['staged.ts']);
    await fs.writeFile(path.join(workRepo, 'app.ts'), 'export const v = 3;\n', 'utf8');
    await fs.writeFile(path.join(workRepo, 'untracked.ts'), 'export const fresh = true;\n', 'utf8');

    const status = await getRepoStatus({
      id: 'work',
      name: 'work',
      path: workRepo,
      addedAt: new Date().toISOString(),
    });
    assert.equal(status.ahead, 1);
    assert.equal(status.behind, 0);
    assert.deepEqual(
      status.staged.map((f) => f.path),
      ['staged.ts'],
    );
    assert.deepEqual(
      status.unstaged.map((f) => f.path).sort(),
      ['app.ts', 'untracked.ts'],
    );

    const stagedDiff = await getWorkingFileDiff(workRepo, 'staged.ts', 'staged');
    assert.equal(stagedDiff.additions, 1);
    assert.equal(stagedDiff.deletions, 1);
    assert.ok(stagedDiff.hunks.length > 0);

    const unstagedDiff = await getWorkingFileDiff(workRepo, 'app.ts', 'unstaged');
    assert.equal(unstagedDiff.additions, 1);
    assert.equal(unstagedDiff.deletions, 1);

    const untrackedDiff = await getWorkingFileDiff(workRepo, 'untracked.ts', 'unstaged');
    assert.equal(untrackedDiff.status, 'untracked');
    assert.equal(untrackedDiff.additions, 1);
    assert.ok(untrackedDiff.patch.includes('+export const fresh = true;'));

    // Check commit history push states before pushing commit 2
    const historyBefore = await getCommitHistory(workRepo, 20, 0);
    assert.equal(historyBefore.commits.length, 2);
    assert.equal(historyBefore.commits[0].subject, 'Local unpushed commit');
    assert.equal(historyBefore.commits[0].pushState, 'unpushed');
    assert.equal(historyBefore.commits[1].subject, 'Initial commit');
    assert.equal(historyBefore.commits[1].pushState, 'pushed');

    const verifyBefore = await verifyRemoteSync(workRepo);
    assert.equal(verifyBefore.ok, true);
    assert.equal(verifyBefore.verdict, 'ahead_unpushed');
    assert.equal(verifyBefore.aheadCount, 1);

    // Push commit 2 and verify both history and live remote agree
    await pushBranch(workRepo, false);
    const historyAfter = await getCommitHistory(workRepo, 20, 0);
    assert.equal(historyAfter.commits[0].pushState, 'pushed');
    assert.ok(historyAfter.commits[0].pushedToRefs.includes('origin/main'));

    const verifyAfter = await verifyRemoteSync(workRepo);
    assert.equal(verifyAfter.verdict, 'synced');
    assert.equal(verifyAfter.localHeadSha, verifyAfter.remoteLiveSha);

    const commitDetail = await getCommitDetail(workRepo, historyAfter.commits[0].sha);
    assert.equal(commitDetail.files[0].path, 'app.ts');
    const commitFileDiff = await getCommitFileDiff(workRepo, historyAfter.commits[0].sha, 'app.ts');
    assert.equal(commitFileDiff.additions, 1);
    assert.equal(commitFileDiff.deletions, 1);
    assert.equal(parseUnifiedPatch(commitFileDiff.patch).hunks.length, 1);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('Git integration: HEAD-based working diff includes staged and unstaged lines together', async () => {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-head-diff-'));
  try {
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);

    await fs.writeFile(path.join(repoPath, 'combined.ts'), 'one\ntwo\nthree\n', 'utf8');
    await runGit(repoPath, ['add', 'combined.ts']);
    await runGit(repoPath, ['commit', '-m', 'Initial commit']);

    // Stage a change, then edit the same file again without staging it.
    await fs.writeFile(path.join(repoPath, 'combined.ts'), 'one\nTWO\nthree\n', 'utf8');
    await runGit(repoPath, ['add', 'combined.ts']);
    await fs.writeFile(path.join(repoPath, 'combined.ts'), 'one\nTWO\nTHREE\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'fresh.ts'), 'brand new\n', 'utf8');

    const sectionDiff = await getWorkingFileDiff(repoPath, 'combined.ts', 'unstaged', 0);
    assert.equal(sectionDiff.additions, 1);
    assert.equal(sectionDiff.deletions, 1);

    const headDiff = await getWorkingFileDiff(
      repoPath,
      'combined.ts',
      'unstaged',
      0,
      undefined,
      'head',
    );
    assert.equal(headDiff.additions, 2);
    assert.equal(headDiff.deletions, 2);
    assert.ok(headDiff.oldContent?.includes('two'));
    assert.ok(headDiff.newContent?.includes('THREE'));

    const untrackedDiff = await getWorkingFileDiff(
      repoPath,
      'fresh.ts',
      'unstaged',
      0,
      'untracked',
      'head',
    );
    assert.equal(untrackedDiff.status, 'untracked');
    assert.equal(untrackedDiff.additions, 1);
  } finally {
    await fs.rm(repoPath, { recursive: true, force: true });
  }
});

test('Discard: restores tracked files, unstages staged edits, renames, and new-file opt-in', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-discard-'));
  const repoPath = path.join(tmpBase, 'repo');
  const repoEntry = {
    id: 'discard',
    name: 'discard',
    path: repoPath,
    addedAt: new Date().toISOString(),
  };
  const readText = async (relativePath: string) =>
    (await fs.readFile(path.join(repoPath, relativePath), 'utf8')).replace(/\r\n/g, '\n');

  try {
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);

    await fs.writeFile(path.join(repoPath, 'staged.txt'), 'base\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'unstaged.txt'), 'base\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'renamed.txt'), 'rename me\n', 'utf8');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'Initial commit']);

    await fs.writeFile(path.join(repoPath, 'unstaged.txt'), 'local edit\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'staged.txt'), 'staged edit\n', 'utf8');
    await stageFiles(repoPath, ['staged.txt']);
    await fs.writeFile(path.join(repoPath, 'new-staged.txt'), 'brand new\n', 'utf8');
    await stageFiles(repoPath, ['new-staged.txt']);
    await fs.writeFile(path.join(repoPath, 'untracked.txt'), 'untracked\n', 'utf8');
    await runGit(repoPath, ['mv', 'renamed.txt', 'renamed-new.txt']);

    // 1. Per-file discard restores only the requested tracked file.
    const single = await discardChanges(repoPath, { paths: ['unstaged.txt'] });
    assert.deepEqual(single.discarded, ['unstaged.txt']);
    assert.deepEqual(single.untrackedDeleted, []);
    assert.equal(await readText('unstaged.txt'), 'base\n');
    let status = await getRepoStatus(repoEntry);
    assert.deepEqual(
      status.staged.map((file) => file.path).sort(),
      ['new-staged.txt', 'renamed-new.txt', 'staged.txt'],
    );

    // 2. Per-file discard of a staged new file removes it from the index and disk.
    const newFile = await discardChanges(repoPath, { paths: ['new-staged.txt'] });
    assert.deepEqual(newFile.untrackedDeleted, ['new-staged.txt']);
    await assert.rejects(() => fs.access(path.join(repoPath, 'new-staged.txt')));
    status = await getRepoStatus(repoEntry);
    assert.ok(!status.staged.some((file) => file.path === 'new-staged.txt'));

    // 3. Per-file discard of a staged rename restores the original path and removes the new one.
    const rename = await discardChanges(repoPath, { paths: ['renamed-new.txt'] });
    assert.deepEqual(rename.discarded, ['renamed.txt']);
    assert.deepEqual(rename.untrackedDeleted, ['renamed-new.txt']);
    await assert.rejects(() => fs.access(path.join(repoPath, 'renamed-new.txt')));
    assert.equal(await readText('renamed.txt'), 'rename me\n');

    // 4. Bulk discard without the untracked opt-in restores tracked staged edits but keeps
    //    untracked and newly-added files untouched.
    await fs.writeFile(path.join(repoPath, 'new-staged2.txt'), 'another new file\n', 'utf8');
    await stageFiles(repoPath, ['new-staged2.txt']);
    const bulk = await discardChanges(repoPath);
    assert.deepEqual(bulk.discarded, ['staged.txt']);
    assert.deepEqual(bulk.untrackedDeleted, []);
    assert.equal(await readText('staged.txt'), 'base\n');
    status = await getRepoStatus(repoEntry);
    assert.deepEqual(status.staged.map((file) => file.path), ['new-staged2.txt']);
    assert.deepEqual(status.unstaged.map((file) => file.path), ['untracked.txt']);

    // 5. Bulk discard with the opt-in clears tracked and new/untracked worktree files.
    const full = await discardChanges(repoPath, { includeUntracked: true });
    assert.deepEqual(full.untrackedDeleted, ['new-staged2.txt', 'untracked.txt']);
    status = await getRepoStatus(repoEntry);
    assert.equal(status.staged.length, 0);
    assert.equal(status.unstaged.length, 0);
    assert.deepEqual(await discardChanges(repoPath), {
      discarded: [],
      untrackedDeleted: [],
      skippedConflicted: [],
    });

    await assert.rejects(
      () => discardChanges(repoPath, { paths: ['missing.txt'] }),
      /No uncommitted changes found/,
    );
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('Uncommit: previews safely and soft/mixed resets preserve working-tree content', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-uncommit-'));
  const repoPath = path.join(tmpBase, 'repo');
  const repoEntry = {
    id: 'uncommit',
    name: 'uncommit',
    path: repoPath,
    addedAt: new Date().toISOString(),
  };

  try {
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);

    await fs.writeFile(path.join(repoPath, 'app.txt'), 'v1\n', 'utf8');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'Initial commit']);
    const rootCommit = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

    await fs.writeFile(path.join(repoPath, 'app.txt'), 'v2\n', 'utf8');
    await runGit(repoPath, ['commit', '-am', 'features(app): second commit']);
    const secondCommit = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

    await fs.writeFile(path.join(repoPath, 'app.txt'), 'v3\n', 'utf8');
    await runGit(repoPath, ['commit', '-am', 'features(app): third commit']);
    const thirdCommit = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

    const rootPreview = await getUncommitPreview(repoPath, rootCommit);
    assert.equal(rootPreview.canUncommit, false);
    assert.match(rootPreview.reason ?? '', /initial commit/);

    const headPreview = await getUncommitPreview(repoPath, thirdCommit);
    assert.equal(headPreview.canUncommit, true);
    assert.equal(headPreview.isHead, true);
    assert.equal(headPreview.isPushed, false);
    assert.equal(headPreview.affectedCount, 1);
    assert.equal(headPreview.subject, 'features(app): third commit');

    const soft = await uncommitCommit(repoPath, thirdCommit, { mode: 'soft' });
    assert.equal(soft.mode, 'soft');
    assert.equal(soft.affectedCount, 1);
    assert.equal(soft.previousHeadSha, thirdCommit);
    assert.equal(soft.newHeadSha, secondCommit);
    assert.equal(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8'), 'v3\n');
    let status = await getRepoStatus(repoEntry);
    assert.deepEqual(status.staged.map((file) => file.path), ['app.txt']);
    assert.equal(status.unstaged.length, 0);
    assert.equal((await getCommitHistory(repoPath, 20, 0)).commits.length, 2);

    // Re-commit the staged fix, then add a newer commit so a middle uncommit affects both.
    const recommit = await createCommit(repoPath, 'features(app): fixed third commit', 'restore v3');
    await fs.writeFile(path.join(repoPath, 'app.txt'), 'v4\n', 'utf8');
    await runGit(repoPath, ['commit', '-am', 'features(app): fourth commit']);

    const middlePreview = await getUncommitPreview(repoPath, recommit.sha);
    assert.equal(middlePreview.isHead, false);
    assert.equal(middlePreview.affectedCount, 2);

    const mixed = await uncommitCommit(repoPath, recommit.sha, { mode: 'mixed' });
    assert.equal(mixed.mode, 'mixed');
    assert.equal(mixed.affectedCount, 2);
    assert.equal(await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8'), 'v4\n');
    status = await getRepoStatus(repoEntry);
    assert.equal(status.staged.length, 0);
    assert.deepEqual(status.unstaged.map((file) => file.path), ['app.txt']);
    assert.equal((await getCommitHistory(repoPath, 20, 0)).commits.length, 2);

    // Merge commits are rejected instead of rewriting merge history.
    await runGit(repoPath, ['checkout', '-b', 'feature']);
    await fs.writeFile(path.join(repoPath, 'feature.txt'), 'feature\n', 'utf8');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'features(feature): add feature file']);
    await runGit(repoPath, ['checkout', 'main']);
    await runGit(repoPath, ['merge', '--no-ff', 'feature', '-m', 'chores: merge feature branch']);
    const mergeSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
    const mergePreview = await getUncommitPreview(repoPath, mergeSha);
    assert.equal(mergePreview.isMerge, true);
    assert.equal(mergePreview.canUncommit, false);
    assert.match(mergePreview.reason ?? '', /Merge commits/);

    // Detached HEAD is rejected to avoid rewriting history outside a branch.
    await runGit(repoPath, ['checkout', '--detach']);
    const detachedPreview = await getUncommitPreview(repoPath, mergeSha);
    assert.equal(detachedPreview.isDetached, true);
    assert.equal(detachedPreview.canUncommit, false);
    assert.match(detachedPreview.reason ?? '', /Detached HEAD/);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('Uncommit: already-pushed commits require explicit confirmation and never touch the remote', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-uncommit-pushed-'));
  const bareRemote = path.join(tmpBase, 'origin.git');
  const repoPath = path.join(tmpBase, 'repo');

  try {
    await fs.mkdir(bareRemote, { recursive: true });
    await runGit(bareRemote, ['init', '--bare', '--initial-branch=main']);

    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);
    await runGit(repoPath, ['remote', 'add', 'origin', bareRemote]);

    await fs.writeFile(path.join(repoPath, 'app.txt'), 'base\n', 'utf8');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'Initial commit']);
    await runGit(repoPath, ['push', '-u', 'origin', 'main']);

    await fs.writeFile(path.join(repoPath, 'app.txt'), 'pushed change\n', 'utf8');
    await runGit(repoPath, ['commit', '-am', 'features(app): pushed change']);
    const pushedSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
    await runGit(repoPath, ['push']);

    const preview = await getUncommitPreview(repoPath, pushedSha);
    assert.equal(preview.isPushed, true);
    assert.ok(preview.pushedToRefs.includes('origin/main'));

    await assert.rejects(() => uncommitCommit(repoPath, pushedSha), /already pushed/);

    const confirmed = await uncommitCommit(repoPath, pushedSha, {
      mode: 'soft',
      confirmPushed: true,
    });
    assert.equal(confirmed.wasPushed, true);
    assert.equal(confirmed.affectedCount, 1);
    assert.equal(
      await fs.readFile(path.join(repoPath, 'app.txt'), 'utf8'),
      'pushed change\n',
    );

    const remoteHead = (await runGit(bareRemote, ['rev-parse', 'refs/heads/main'])).stdout.trim();
    assert.equal(remoteHead, pushedSha);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('SHA-256 repositories: 64-hex commit SHAs work across history, detail, diff, and uncommit preview', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-sha256-'));
  const repoPath = path.join(tmpBase, 'repo');
  const repoEntry = {
    id: 'sha256',
    name: 'sha256',
    path: repoPath,
    addedAt: new Date().toISOString(),
  };

  try {
    await fs.mkdir(repoPath, { recursive: true });
    const init = await runGit(
      repoPath,
      ['init', '--object-format=sha256', '--initial-branch=main'],
      { allowNonZeroExit: true },
    );
    if (init.exitCode !== 0) {
      t.skip('git does not support sha256 object format');
      return;
    }
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);

    await fs.writeFile(path.join(repoPath, 'note.txt'), 'sha256 body\n', 'utf8');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'sha256 init']);

    const fullSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
    assert.match(fullSha, /^[0-9a-f]{64}$/);

    const status = await getRepoStatus(repoEntry);
    assert.equal(status.headSha, fullSha);
    assert.equal(status.branch, 'main');

    const history = await getCommitHistory(repoPath, 10, 0);
    assert.equal(history.commits.length, 1);
    assert.equal(history.commits[0]!.sha, fullSha);
    assert.equal(history.commits[0]!.shortSha.length, 7);

    const detail = await getCommitDetail(repoPath, fullSha);
    assert.equal(detail.commit.sha, fullSha);
    assert.deepEqual(
      detail.files.map((file) => file.path),
      ['note.txt'],
    );

    const abbreviated = await getCommitDetail(repoPath, fullSha.slice(0, 12));
    assert.equal(abbreviated.commit.sha, fullSha);

    const diff = await getCommitFileDiff(repoPath, fullSha, 'note.txt');
    assert.ok(diff.patch.length > 0);
    assert.ok(diff.additions > 0);

    const preview = await getUncommitPreview(repoPath, fullSha);
    assert.equal(preview.sha, fullSha);
    assert.equal(preview.isRoot, true);

    for (const invalid of ['abc', `${fullSha}a`, 'z'.repeat(64)]) {
      await assert.rejects(() => getCommitDetail(repoPath, invalid), /Invalid commit SHA/);
      await assert.rejects(
        () => getCommitFileDiff(repoPath, invalid, 'note.txt'),
        /Invalid commit SHA/,
      );
    }
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});
