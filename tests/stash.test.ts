import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { serve, type ServerType } from '@hono/node-server';
import { DiffFile } from '@git-diff-view/file';
import { createAuthManager } from '../src/server/auth.ts';
import { parseDiffFilesOutputZ } from '../src/server/git/parsers.ts';
import { runGit } from '../src/server/git/runner.ts';
import {
  applyStash,
  assertStashRef,
  createCommit,
  createStash,
  dropStash,
  getCommitDetail,
  getRepoStatus,
  getStashDetail,
  getStashFileDiff,
  getWorkingFileDiff,
  listStashes,
} from '../src/server/git/service.ts';
import { createGitDockApp } from '../src/server/index.ts';
import { RepoStore } from '../src/server/repos/store.ts';
import type {
  DiffPayload,
  StashDetail,
  StashListResponse,
  StashMutationResponse,
} from '../src/shared/types.ts';

test('parseDiffFilesOutputZ handles normal, binary, spaced, and renamed files cleanly', () => {
  const numstatZ = [
    '3\t1\tsrc/app file.ts',
    '-\t-\tassets/logo.png',
    '0\t0\t',
    'src/old name.ts',
    'src/new name.ts',
    '',
  ].join('\0');
  const nameStatusZ = [
    'M',
    'src/app file.ts',
    'A',
    'assets/logo.png',
    'R100',
    'src/old name.ts',
    'src/new name.ts',
    '',
  ].join('\0');

  const files = parseDiffFilesOutputZ(numstatZ, nameStatusZ);
  assert.deepEqual(files, [
    {
      path: 'src/app file.ts',
      oldPath: undefined,
      status: 'modified',
      additions: 3,
      deletions: 1,
      isBinary: false,
    },
    {
      path: 'assets/logo.png',
      oldPath: undefined,
      status: 'added',
      additions: 0,
      deletions: 0,
      isBinary: true,
    },
    {
      path: 'src/new name.ts',
      oldPath: 'src/old name.ts',
      status: 'renamed',
      additions: 0,
      deletions: 0,
      isBinary: false,
    },
  ]);
});

test('assertStashRef allows canonical stash@{n} refs and rejects arbitrary refs or flags', () => {
  assert.equal(assertStashRef('stash@{0}'), 'stash@{0}');
  assert.equal(assertStashRef(' stash@{12} '), 'stash@{12}');
  for (const invalid of ['', 'HEAD', '--all', 'stash@{-1}', 'stash@{0}..HEAD', 'stash@{0}:a.ts']) {
    assert.throws(() => assertStashRef(invalid), /Invalid stash reference/);
  }
});

test('Stash lifecycle: create (-u / --keep-index), inspect tracked/untracked/renamed diffs, apply, pop, conflict, and drop', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-stash-'));
  const repoPath = path.join(tmpBase, 'repo');

  try {
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);

    // Unborn repository cannot stash before initial commit
    await fs.writeFile(path.join(repoPath, 'app.ts'), 'export const v = 1;\n', 'utf8');
    await assert.rejects(() => createStash(repoPath, { includeUntracked: true }), /at least one commit/);

    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'Initial commit']);

    // Clean repo rejects stash creation
    await assert.rejects(() => createStash(repoPath, { includeUntracked: true }), /No local changes/);

    // Untracked-only worktree without includeUntracked gives helpful message
    await fs.writeFile(path.join(repoPath, 'notes.md'), '# Notes\n', 'utf8');
    await assert.rejects(() => createStash(repoPath, { includeUntracked: false }), /Include untracked/);

    // Stash untracked + tracked + rename together with a message starting with '-'
    await fs.writeFile(path.join(repoPath, 'app.ts'), 'export const v = 2;\nexport const extra = true;\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'legacy.ts'), 'export const legacy = 1;\n', 'utf8');
    await runGit(repoPath, ['add', 'legacy.ts']);
    await runGit(repoPath, ['commit', '-m', 'Add legacy']);
    await runGit(repoPath, ['mv', 'legacy.ts', 'modern.ts']);

    await createStash(repoPath, {
      message: '-flag-safe custom stash',
      includeUntracked: true,
    });

    const repoEntry = {
      id: 'stash-repo',
      name: 'stash-repo',
      path: repoPath,
      addedAt: new Date().toISOString(),
    };
    let status = await getRepoStatus(repoEntry);
    assert.equal(status.staged.length, 0);
    assert.equal(status.unstaged.length, 0);

    let stashes = await listStashes(repoPath);
    assert.equal(stashes.length, 1);
    assert.equal(stashes[0].ref, 'stash@{0}');
    assert.equal(stashes[0].branch, 'main');
    assert.equal(stashes[0].message, '-flag-safe custom stash');

    const detail = await getStashDetail(repoPath, 'stash@{0}');
    assert.equal(detail.stash.sha, stashes[0].sha);
    assert.deepEqual(
      detail.files.map((file) => ({ path: file.path, status: file.status })).sort((a, b) => a.path.localeCompare(b.path)),
      [
        { path: 'app.ts', status: 'modified' },
        { path: 'modern.ts', status: 'renamed' },
        { path: 'notes.md', status: 'added' },
      ],
    );

    const [trackedDiff, renamedDiff, untrackedDiff] = await Promise.all([
      getStashFileDiff(repoPath, 'stash@{0}', 'app.ts', 3),
      getStashFileDiff(repoPath, 'stash@{0}', 'modern.ts', 3, 'legacy.ts'),
      getStashFileDiff(repoPath, 'stash@{0}', 'notes.md', 3),
    ]);

    assert.equal(trackedDiff.status, 'modified');
    assert.equal(trackedDiff.additions, 2);
    assert.equal(trackedDiff.deletions, 1);
    assert.ok(trackedDiff.oldContent?.includes('v = 1'));
    assert.ok(trackedDiff.newContent?.includes('v = 2'));

    assert.equal(renamedDiff.status, 'renamed');
    assert.equal(renamedDiff.oldPath, 'legacy.ts');
    assert.ok(renamedDiff.patch.includes('rename from legacy.ts'));

    assert.equal(untrackedDiff.status, 'untracked');
    assert.equal(untrackedDiff.additions, 1);
    assert.equal(untrackedDiff.oldContent, '');
    assert.equal(untrackedDiff.newContent, '# Notes\n');

    // Verify DiffFile parses both tracked and untracked stash diffs
    for (const payload of [trackedDiff, untrackedDiff]) {
      const df = DiffFile.createInstance({
        oldFile: { fileName: payload.oldPath ?? payload.path, fileLang: payload.lang, content: payload.oldContent ?? '' },
        newFile: { fileName: payload.path, fileLang: payload.lang, content: payload.newContent ?? '' },
        hunks: [payload.patch.replace(/\r\n/g, '\n')],
      });
      df.initTheme('dark');
      df.init();
      df.buildUnifiedDiffLines();
      assert.equal(df.additionLength, payload.additions);
    }

    await assert.rejects(() => getStashFileDiff(repoPath, 'stash@{0}', '../outside.txt'), /Invalid repository file path/);

    // Apply (keep stash)
    await applyStash(repoPath, 'stash@{0}', { pop: false });
    status = await getRepoStatus(repoEntry);
    assert.ok(status.unstaged.some((f) => f.path === 'app.ts'));
    assert.ok(status.unstaged.some((f) => f.path === 'notes.md'));
    assert.equal((await listStashes(repoPath)).length, 1);

    // Clean worktree, create a second stash with --keep-index, then test drop and pop
    await runGit(repoPath, ['reset', '--hard', 'HEAD']);
    await runGit(repoPath, ['clean', '-fd']);
    await fs.writeFile(path.join(repoPath, 'app.ts'), 'export const v = 99;\n', 'utf8');
    await runGit(repoPath, ['add', 'app.ts']);
    await fs.writeFile(path.join(repoPath, 'unstaged-only.ts'), 'export const u = 1;\n', 'utf8');

    await createStash(repoPath, {
      message: 'keep staged copy',
      includeUntracked: true,
      keepIndex: true,
    });
    status = await getRepoStatus(repoEntry);
    assert.deepEqual(status.staged.map((f) => f.path), ['app.ts']);
    assert.equal(status.unstaged.length, 0);

    stashes = await listStashes(repoPath);
    assert.equal(stashes.length, 2);

    // Drop newer stash@{0}
    await dropStash(repoPath, 'stash@{0}');
    stashes = await listStashes(repoPath);
    assert.equal(stashes.length, 1);
    assert.equal(stashes[0].message, '-flag-safe custom stash');

    // Conflicting pop preserves stash and reports error
    await assert.rejects(() => applyStash(repoPath, 'stash@{0}', { pop: true }));
    assert.equal((await listStashes(repoPath)).length, 1);

    // Reset worktree and pop cleanly
    await runGit(repoPath, ['reset', '--hard', 'HEAD']);
    await runGit(repoPath, ['clean', '-fd']);
    await applyStash(repoPath, 'stash@{0}', { pop: true });
    assert.equal((await listStashes(repoPath)).length, 0);
    assert.equal((await fs.readFile(path.join(repoPath, 'notes.md'), 'utf8')).replace(/\r\n/g, '\n'), '# Notes\n');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('Stash HTTP API endpoints list, create, inspect, apply/pop, and drop stashes safely', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-stash-http-'));
  const dataDir = path.join(tmpBase, 'data');
  const repoPath = path.join(tmpBase, 'repo');

  let server: ServerType | null = null;
  try {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);
    await fs.writeFile(path.join(repoPath, 'index.ts'), 'export const x = 1;\n', 'utf8');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'Initial commit']);

    await fs.writeFile(path.join(repoPath, 'index.ts'), 'export const x = 2;\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'draft.txt'), 'draft\n', 'utf8');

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

    const baseUrl = `http://127.0.0.1:${port}/api/repos/${encodeURIComponent(repo.id)}`;

    // 1. Initially empty
    const emptyList = (await (await fetch(`${baseUrl}/stashes`)).json()) as StashListResponse;
    assert.deepEqual(emptyList.stashes, []);

    // 2. Create stash via POST
    const createRes = await fetch(`${baseUrl}/stashes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'http stash test', includeUntracked: true }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as StashMutationResponse;
    assert.equal(created.stashes.length, 1);
    assert.equal(created.stashes[0].ref, 'stash@{0}');
    assert.equal(created.stashes[0].message, 'http stash test');
    assert.equal(created.status.unstaged.length, 0);

    // 3. Detail and file diff via encoded stash@{0}
    const encodedRef = encodeURIComponent('stash@{0}');
    const detail = (await (await fetch(`${baseUrl}/stashes/${encodedRef}`)).json()) as StashDetail;
    assert.equal(detail.files.length, 2);

    const diffRes = await fetch(
      `${baseUrl}/stashes/${encodedRef}/diff?path=${encodeURIComponent('draft.txt')}&context=3`,
    );
    assert.equal(diffRes.status, 200);
    const diff = (await diffRes.json()) as DiffPayload;
    assert.equal(diff.status, 'untracked');
    assert.equal(diff.additions, 1);

    // 4. Invalid ref -> 400; missing stash index -> 404
    const invalidRefRes = await fetch(`${baseUrl}/stashes/${encodeURIComponent('HEAD~1')}`);
    assert.equal(invalidRefRes.status, 400);
    const missingRefRes = await fetch(`${baseUrl}/stashes/${encodeURIComponent('stash@{99}')}`);
    assert.equal(missingRefRes.status, 404);

    // 5. Apply (keep) then drop
    const applyRes = await fetch(`${baseUrl}/stashes/${encodedRef}/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pop: false }),
    });
    assert.equal(applyRes.status, 200);
    const applied = (await applyRes.json()) as StashMutationResponse;
    assert.equal(applied.stashes.length, 1);
    assert.equal(applied.status.unstaged.length, 2);

    const dropRes = await fetch(`${baseUrl}/stashes/${encodedRef}`, {
      method: 'DELETE',
    });
    assert.equal(dropRes.status, 200);
    const dropped = (await dropRes.json()) as StashMutationResponse;
    assert.equal(dropped.stashes.length, 0);

    // 6. Selective commit via POST /api/repos/:id/commit ({ paths }) stages checked files only
    //    and leaves unchecked staged/unstaged files untouched in the working tree.
    await fs.writeFile(path.join(repoPath, 'skip.ts'), 'export const skip = 1;\n', 'utf8');
    await runGit(repoPath, ['add', 'skip.ts']);

    const emptyCommitRes = await fetch(`${baseUrl}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: 'chores: nothing selected', paths: [] }),
    });
    assert.equal(emptyCommitRes.status, 400);

    const selectiveRes = await fetch(`${baseUrl}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summary: 'features(ui): selective commit',
        description: 'Commit index.ts and draft.txt while skipping skip.ts',
        paths: ['index.ts', 'draft.txt'],
      }),
    });
    assert.equal(selectiveRes.status, 200);
    const selectiveBody = (await selectiveRes.json()) as {
      sha: string;
      status: { staged: unknown[]; unstaged: Array<{ path: string }> };
    };
    const commitDetail = await getCommitDetail(repoPath, selectiveBody.sha);
    assert.deepEqual(
      commitDetail.files.map((f) => f.path).sort(),
      ['draft.txt', 'index.ts'],
    );
    assert.equal(selectiveBody.status.staged.length, 0);
    assert.deepEqual(
      selectiveBody.status.unstaged.map((f) => f.path),
      ['skip.ts'],
    );
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('Selective commit & HEAD diff handle unborn repos and renamed files cleanly', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-selective-head-'));
  const repoPath = path.join(tmpBase, 'repo');

  try {
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '--initial-branch=main']);
    await runGit(repoPath, ['config', 'user.name', 'Test User']);
    await runGit(repoPath, ['config', 'user.email', 'test@example.com']);

    // Unborn repo: base='head' diff and selective initial commit work cleanly
    await fs.writeFile(
      path.join(repoPath, 'first.ts'),
      'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n',
      'utf8',
    );
    await fs.writeFile(path.join(repoPath, 'second.ts'), 'export const second = 2;\n', 'utf8');
    await runGit(repoPath, ['add', 'first.ts']);

    const unbornDiff = await getWorkingFileDiff(repoPath, 'first.ts', 'staged', 3, undefined, 'head');
    assert.equal(unbornDiff.status, 'added');
    assert.equal(unbornDiff.additions, 5);

    const firstCommit = await createCommit(repoPath, 'features: initial selective commit', '', ['first.ts']);
    const firstDetail = await getCommitDetail(repoPath, firstCommit.sha);
    assert.deepEqual(
      firstDetail.files.map((f) => f.path),
      ['first.ts'],
    );

    // High-similarity rename + edit preserves rename status and oldPath in HEAD diff & selective commit
    await runGit(repoPath, ['mv', 'first.ts', 'renamed.ts']);
    await fs.writeFile(
      path.join(repoPath, 'renamed.ts'),
      'export const a = 99;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n',
      'utf8',
    );
    const renameHeadDiff = await getWorkingFileDiff(
      repoPath,
      'renamed.ts',
      'unstaged',
      3,
      undefined,
      'head',
      'first.ts',
    );
    assert.equal(renameHeadDiff.status, 'renamed');
    assert.equal(renameHeadDiff.oldPath, 'first.ts');
    assert.ok(renameHeadDiff.oldContent?.includes('a = 1'));
    assert.ok(renameHeadDiff.newContent?.includes('a = 99'));

    const renameCommit = await createCommit(repoPath, 'improvement: rename first to renamed', '', [
      'renamed.ts',
    ]);
    const renameDetail = await getCommitDetail(repoPath, renameCommit.sha);
    assert.deepEqual(
      renameDetail.files.map((f) => ({ path: f.path, oldPath: f.oldPath, status: f.status })),
      [{ path: 'renamed.ts', oldPath: 'first.ts', status: 'renamed' }],
    );

    const statusAfterRename = await getRepoStatus({
      id: 'sel',
      name: 'sel',
      path: repoPath,
      addedAt: new Date().toISOString(),
    });
    assert.deepEqual(
      statusAfterRename.unstaged.map((f) => f.path),
      ['second.ts'],
    );

    // Low-similarity rename (1-line file completely rewritten) returns clean single-file patch (not deleted)
    await fs.writeFile(path.join(repoPath, 'tiny.ts'), 'export const tiny = 1;\n', 'utf8');
    await runGit(repoPath, ['add', 'tiny.ts']);
    await runGit(repoPath, ['commit', '-m', 'chores: add tiny']);
    await runGit(repoPath, ['mv', 'tiny.ts', 'tiny-new.ts']);
    await fs.writeFile(path.join(repoPath, 'tiny-new.ts'), 'export const rewritten = true;\n', 'utf8');

    const lowSimDiff = await getWorkingFileDiff(
      repoPath,
      'tiny-new.ts',
      'unstaged',
      3,
      undefined,
      'head',
      'tiny.ts',
    );
    assert.equal(lowSimDiff.status, 'added');
    assert.equal((lowSimDiff.patch.match(/^diff --git /gm) ?? []).length, 1);
    assert.ok(lowSimDiff.patch.includes('+++ b/tiny-new.ts'));
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});
