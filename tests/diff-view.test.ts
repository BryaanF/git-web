import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DiffFile } from '@git-diff-view/file';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer } from 'vite';
import { parseUnifiedPatch } from '../src/server/git/parsers.ts';
import { runGit } from '../src/server/git/runner.ts';
import { getRepoStatus, getWorkingFileDiff, stageFiles } from '../src/server/git/service.ts';
import type {
  BranchItem,
  CommitDetail,
  DiffPayload,
  RepoStatusSummary,
  RepoTreeFile,
} from '../src/shared/types.ts';

test('working diff loads modified, staged, and untracked files with valid unified headers for DiffFile', async () => {
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitdock-diff-'));
  try {
    await runGit(tmpRepo, ['init', '--initial-branch=main']);
    await runGit(tmpRepo, ['config', 'user.name', 'Test']);
    await runGit(tmpRepo, ['config', 'user.email', 'test@example.com']);

    await fs.writeFile(path.join(tmpRepo, 'demo.ts'), 'const a = 1;\nconst b = 2;\n', 'utf8');
    await fs.writeFile(path.join(tmpRepo, 'staged.ts'), 'export const x = "old";\n', 'utf8');
    await runGit(tmpRepo, ['add', '-A']);
    await runGit(tmpRepo, ['commit', '-m', 'init']);

    // Modify unstaged, modify+stage staged, and create untracked
    await fs.writeFile(path.join(tmpRepo, 'demo.ts'), 'const a = 1;\nconst b = 99;\nconst c = 3;\n', 'utf8');
    await fs.writeFile(path.join(tmpRepo, 'staged.ts'), 'export const x = "new";\n', 'utf8');
    await stageFiles(tmpRepo, ['staged.ts']);
    await fs.writeFile(path.join(tmpRepo, 'fresh.ts'), 'export const fresh = 1;\n', 'utf8');

    const status = await getRepoStatus({
      id: 'demo',
      name: 'demo',
      path: tmpRepo,
      addedAt: new Date().toISOString(),
    });
    assert.equal(status.staged.length, 1);
    assert.equal(status.unstaged.length, 2);

    const [unstagedDiff, stagedDiff, untrackedDiff] = await Promise.all([
      getWorkingFileDiff(tmpRepo, 'demo.ts', 'unstaged', 3),
      getWorkingFileDiff(tmpRepo, 'staged.ts', 'staged', 3),
      getWorkingFileDiff(tmpRepo, 'fresh.ts', 'unstaged', 3, 'untracked'),
    ]);

    assert.equal(unstagedDiff.additions, 2);
    assert.equal(unstagedDiff.deletions, 1);
    assert.equal(stagedDiff.additions, 1);
    assert.equal(stagedDiff.deletions, 1);
    assert.equal(untrackedDiff.status, 'untracked');
    assert.equal(untrackedDiff.additions, 1);

    // Verify @git-diff-view/file parses real additions/deletions from the patch
    for (const payload of [unstagedDiff, stagedDiff, untrackedDiff]) {
      const df = DiffFile.createInstance({
        oldFile: {
          fileName: payload.oldPath ?? payload.path,
          fileLang: payload.lang,
          content: payload.oldContent ?? '',
        },
        newFile: {
          fileName: payload.path,
          fileLang: payload.lang,
          content: payload.newContent ?? '',
        },
        hunks: [payload.patch.replace(/\r\n/g, '\n')],
      });
      df.initTheme('dark');
      df.init();
      df.buildUnifiedDiffLines();
      assert.equal(df.additionLength, payload.additions);
      assert.equal(df.deletionLength, payload.deletions);
      assert.ok(df.unifiedLineLength > 0);
    }
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }
});

test('ChangesTab shows clean empty state with no diff loading spinner when no changed files exist', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { ChangesTab } = (await viteServer.ssrLoadModule('/src/client/components/ChangesTab.tsx')) as typeof import('../src/client/components/ChangesTab.tsx');
    const cleanStatus: RepoStatusSummary = {
      repo: { id: 'clean', name: 'clean', path: '/tmp/clean', addedAt: '2026-01-01T00:00:00.000Z' },
      branch: 'main',
      headSha: '1234567890abcdef',
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      isDetached: false,
      hasRemote: true,
      remoteName: 'origin',
      unstaged: [],
      staged: [],
      conflicted: [],
      lastRefreshedAt: '2026-01-01T00:00:00.000Z',
    };

    const html = renderToStaticMarkup(
      React.createElement(ChangesTab, {
        repoId: 'clean',
        status: cleanStatus,
        refreshTick: 0,
        onStatusUpdated: () => {},
        onCommitted: () => {},
      }),
    );

    assert.ok(html.includes('Working tree clean'));
    assert.ok(html.includes('Stashed Changes (0)'));
    assert.ok(html.includes('Stashed (0)'));
    assert.ok(html.includes('No changed files'));
    assert.equal(html.includes('Loading diff...'), false);
    assert.equal(html.includes('animate-spin'), false);
  } finally {
    await viteServer.close();
  }
});

test('ChangesTab unifies staged/unstaged into Changes with checkboxes, collapsible sections, and localStorage persistence', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  const previousWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { localStorage: mockStorage },
  });

  try {
    const {
      CHANGES_COLLAPSED_STORAGE_KEY,
      ChangesTab,
      buildUnifiedWorkingChanges,
      readStoredCollapsedSections,
      writeStoredCollapsedSections,
    } = (await viteServer.ssrLoadModule(
      '/src/client/components/ChangesTab.tsx',
    )) as typeof import('../src/client/components/ChangesTab.tsx');

    const workingStatus: RepoStatusSummary = {
      repo: { id: 'work', name: 'work', path: '/tmp/work', addedAt: '2026-01-01T00:00:00.000Z' },
      branch: 'main',
      headSha: '1234567890abcdef',
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      isDetached: false,
      hasRemote: true,
      remoteName: 'origin',
      staged: [
        { path: 'src/both.ts', status: 'modified', section: 'staged', additions: 3, deletions: 1 },
        {
          path: 'src/renamed.ts',
          oldPath: 'src/old.ts',
          status: 'renamed',
          section: 'staged',
          additions: 1,
          deletions: 1,
        },
      ],
      unstaged: [
        { path: 'src/both.ts', status: 'modified', section: 'unstaged', additions: 3, deletions: 1 },
        {
          path: 'src/fresh.ts',
          status: 'untracked',
          section: 'unstaged',
          isUntracked: true,
          additions: 2,
          deletions: 0,
        },
      ],
      conflicted: [],
      lastRefreshedAt: '2026-01-01T00:00:00.000Z',
    };

    // Partially-staged files (`MM`) merge into a single row and preserve rename metadata.
    const unified = buildUnifiedWorkingChanges(workingStatus);
    assert.deepEqual(
      unified.map((u) => ({ path: u.path, status: u.status, oldPath: u.oldPath, isUntracked: u.isUntracked })),
      [
        { path: 'src/both.ts', status: 'modified', oldPath: undefined, isUntracked: false },
        { path: 'src/fresh.ts', status: 'untracked', oldPath: undefined, isUntracked: true },
        { path: 'src/renamed.ts', status: 'renamed', oldPath: 'src/old.ts', isUntracked: false },
      ],
    );

    const renderChanges = () =>
      renderToStaticMarkup(
        React.createElement(ChangesTab, {
          repoId: 'work',
          status: workingStatus,
          refreshTick: 0,
          onStatusUpdated: () => {},
          onCommitted: () => {},
        }),
      );

    // Default: both Changes and Stashed Changes expanded, all unified files checked by default
    assert.deepEqual(readStoredCollapsedSections(), {
      changes: false,
      stashed: false,
    });
    const expandedHtml = renderChanges();
    assert.ok(expandedHtml.includes('aria-controls="changes-section-changes"'));
    assert.ok(expandedHtml.includes('aria-controls="changes-section-stashed"'));
    assert.ok(expandedHtml.includes('title="Collapse Changes"'));
    assert.ok(expandedHtml.includes('title="Collapse Stashed Changes"'));
    assert.ok(expandedHtml.includes('Changes (3)'));
    assert.ok(expandedHtml.includes('3/3 selected'));
    // Aggregate line totals (+3-1, +2-0, +1-1) render as separate emerald/rose spans.
    assert.ok(
      expandedHtml.includes('<span class="text-emerald-400">+6</span>'),
      'Expected aggregate additions in Changes header',
    );
    assert.ok(
      expandedHtml.includes('<span class="text-rose-400">-2</span>'),
      'Expected aggregate deletions in Changes header',
    );
    assert.ok(expandedHtml.includes('Include src/both.ts in commit'));
    assert.ok(expandedHtml.includes('Include src/fresh.ts in commit'));
    assert.ok(expandedHtml.includes('Include src/renamed.ts in commit'));
    assert.ok(expandedHtml.includes('Commit Changes (3)'));
    assert.equal(expandedHtml.includes('Staged Changes'), false);
    assert.equal(expandedHtml.includes('Unstaged Changes'), false);
    assert.ok(expandedHtml.includes('No stashed changes yet.'));

    // Persist changes collapsed -> simulated page refresh keeps Changes collapsed and Stashed expanded
    writeStoredCollapsedSections({ changes: true, stashed: false });
    assert.deepEqual(readStoredCollapsedSections(), { changes: true, stashed: false });
    const changesCollapsedHtml = renderChanges();
    assert.ok(changesCollapsedHtml.includes('title="Expand Changes"'));
    assert.ok(changesCollapsedHtml.includes('title="Collapse Stashed Changes"'));
    assert.equal(changesCollapsedHtml.includes('Include src/both.ts in commit'), false);
    assert.ok(changesCollapsedHtml.includes('No stashed changes yet.'));

    // Persist stashed collapsed -> simulated page refresh keeps Stashed collapsed and Changes expanded
    writeStoredCollapsedSections({ changes: false, stashed: true });
    assert.deepEqual(readStoredCollapsedSections(), { changes: false, stashed: true });
    const stashedCollapsedHtml = renderChanges();
    assert.ok(stashedCollapsedHtml.includes('title="Collapse Changes"'));
    assert.ok(stashedCollapsedHtml.includes('title="Expand Stashed Changes"'));
    assert.ok(stashedCollapsedHtml.includes('Include src/both.ts in commit'));
    assert.equal(stashedCollapsedHtml.includes('No stashed changes yet.'), false);

    // Persist both collapsed -> commit composer remains visible
    writeStoredCollapsedSections({ changes: true, stashed: true });
    const allCollapsedHtml = renderChanges();
    assert.ok(allCollapsedHtml.includes('title="Expand Changes"'));
    assert.ok(allCollapsedHtml.includes('title="Expand Stashed Changes"'));
    assert.equal(allCollapsedHtml.includes('Include src/both.ts in commit'), false);
    assert.equal(allCollapsedHtml.includes('No stashed changes yet.'), false);
    assert.ok(allCollapsedHtml.includes('Commit Changes (3)'));

    // Legacy / corrupt / partial / non-object JSON safely falls back
    store.set(
      CHANGES_COLLAPSED_STORAGE_KEY,
      JSON.stringify({ staged: true, unstaged: false, stashed: true }),
    );
    assert.deepEqual(readStoredCollapsedSections(), { changes: false, stashed: true });
    store.set(CHANGES_COLLAPSED_STORAGE_KEY, '{bad-json');
    assert.deepEqual(readStoredCollapsedSections(), { changes: false, stashed: false });
    store.set(CHANGES_COLLAPSED_STORAGE_KEY, 'null');
    assert.deepEqual(readStoredCollapsedSections(), { changes: false, stashed: false });
    store.set(CHANGES_COLLAPSED_STORAGE_KEY, JSON.stringify({ changes: 'yes', stashed: true }));
    assert.deepEqual(readStoredCollapsedSections(), { changes: false, stashed: true });

    // Storage access errors never throw
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem: () => {
            throw new Error('blocked');
          },
          setItem: () => {
            throw new Error('quota');
          },
        },
      },
    });
    assert.deepEqual(readStoredCollapsedSections(), { changes: false, stashed: false });
    assert.doesNotThrow(() =>
      writeStoredCollapsedSections({ changes: true, stashed: true }),
    );
  } finally {
    if (previousWindowDescriptor) {
      Object.defineProperty(globalThis, 'window', previousWindowDescriptor);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    await viteServer.close();
  }
});

test('FileStatusBadge presents untracked new files as Added with an explanatory title', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { FileStatusBadge } = (await viteServer.ssrLoadModule(
      '/src/client/components/StatusBadge.tsx',
    )) as typeof import('../src/client/components/StatusBadge.tsx');

    const untrackedHtml = renderToStaticMarkup(
      React.createElement(FileStatusBadge, { status: 'untracked', showLabel: true }),
    );
    assert.ok(untrackedHtml.includes('Added'));
    assert.equal(untrackedHtml.includes('Untracked'), false);
    assert.ok(untrackedHtml.includes('New file (untracked until staged)'));

    const addedHtml = renderToStaticMarkup(
      React.createElement(FileStatusBadge, { status: 'added', showLabel: true }),
    );
    assert.ok(addedHtml.includes('Added'));
  } finally {
    await viteServer.close();
  }
});

test('CodeTab renders repository search, filters, and file-preview shell', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { CodeTab } = (await viteServer.ssrLoadModule(
      '/src/client/components/CodeTab.tsx',
    )) as typeof import('../src/client/components/CodeTab.tsx');
    const status: RepoStatusSummary = {
      repo: { id: 'code', name: 'code', path: '/tmp/code', addedAt: '2026-01-01T00:00:00.000Z' },
      branch: 'main',
      headSha: '1234567890abcdef',
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      isDetached: false,
      hasRemote: true,
      remoteName: 'origin',
      unstaged: [],
      staged: [],
      conflicted: [],
      lastRefreshedAt: '2026-01-01T00:00:00.000Z',
    };

    const html = renderToStaticMarkup(
      React.createElement(CodeTab, { repoId: 'code', status, refreshTick: 0 }),
    );
    assert.ok(html.includes('Explorer'));
    assert.ok(html.includes('Search files...'));
    assert.ok(html.includes('All (0)'));
    assert.ok(html.includes('Modified (0)'));
    assert.ok(html.includes('Added (0)'));
    assert.ok(html.includes('Deleted (0)'));
    assert.equal(html.includes('Changed'), false, 'Expected legacy Changed filter label removed');
    assert.equal(html.includes('Changed & Added'), false);
    const allPos = html.indexOf('All (0)');
    const modifiedPos = html.indexOf('Modified (0)');
    const addedPos = html.indexOf('Added (0)');
    const deletedPos = html.indexOf('Deleted (0)');
    assert.ok(
      allPos >= 0 && modifiedPos > allPos && addedPos > modifiedPos && deletedPos > addedPos,
      'Expected filter chips in order All, Modified, Added, Deleted',
    );
    assert.ok(html.includes('Scanning repository files...'));
    assert.ok(html.includes('Select a file to inspect its source'));
  } finally {
    await viteServer.close();
  }
});

test('CodeExplorer renders a collapsed folder tree and marks only changed files', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { CodeExplorer } = (await viteServer.ssrLoadModule(
      '/src/client/components/CodeExplorer.tsx',
    )) as typeof import('../src/client/components/CodeExplorer.tsx');

    const files: RepoTreeFile[] = [
      { path: 'src/App.tsx', status: 'modified' },
      { path: 'src/NewFile.tsx', status: 'untracked', isUntracked: true },
      { path: 'README.md', status: 'unchanged' },
    ];

    const treeHtml = renderToStaticMarkup(
      React.createElement(CodeExplorer, {
        files,
        selectedPath: null,
        searchQuery: '',
        onSelect: () => {},
      }),
    );
    assert.ok(treeHtml.includes('>src<'));
    assert.ok(treeHtml.includes('title="1 modified, 1 added inside"'));
    assert.equal(treeHtml.includes('changed'), false);
    const amberDotPos = treeHtml.indexOf('bg-amber-400/75');
    const emeraldDotPos = treeHtml.indexOf('bg-emerald-400/75');
    assert.ok(
      amberDotPos >= 0 && emeraldDotPos > amberDotPos,
      'Expected folder dots in order modified (amber), added (emerald), deleted (rose)',
    );
    assert.ok(treeHtml.includes('README.md'));
    assert.equal(treeHtml.includes('title="src/App.tsx"'), false);

    const modifiedSearchHtml = renderToStaticMarkup(
      React.createElement(CodeExplorer, {
        files,
        selectedPath: 'src/App.tsx',
        searchQuery: 'App',
        onSelect: () => {},
      }),
    );
    assert.ok(modifiedSearchHtml.includes('App.tsx'));
    assert.ok(modifiedSearchHtml.includes('>M</span>'));
    assert.equal(modifiedSearchHtml.includes('README.md'), false);

    const addedSearchHtml = renderToStaticMarkup(
      React.createElement(CodeExplorer, {
        files,
        selectedPath: null,
        searchQuery: 'NewFile',
        onSelect: () => {},
      }),
    );
    assert.ok(addedSearchHtml.includes('NewFile.tsx'));
    assert.ok(addedSearchHtml.includes('>A</span>'));

    const unchangedSearchHtml = renderToStaticMarkup(
      React.createElement(CodeExplorer, {
        files,
        selectedPath: null,
        searchQuery: 'README',
        onSelect: () => {},
      }),
    );
    assert.ok(unchangedSearchHtml.includes('README.md'));
    assert.equal(unchangedSearchHtml.includes('>M</span>'), false);
    assert.equal(unchangedSearchHtml.includes('>A</span>'), false);
  } finally {
    await viteServer.close();
  }
});

test('CodeExplorer tracks deleted folders with rose cue and deleted counts', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { CodeExplorer } = (await viteServer.ssrLoadModule(
      '/src/client/components/CodeExplorer.tsx',
    )) as typeof import('../src/client/components/CodeExplorer.tsx');

    const render = (files: RepoTreeFile[], searchQuery = '') =>
      renderToStaticMarkup(
        React.createElement(CodeExplorer, {
          files,
          selectedPath: null,
          searchQuery,
          onSelect: () => {},
        }),
      );

    // Deleted-only folder: rose name + rose icon, "N deleted inside", no letter badge.
    const deletedOnlyHtml = render([
      { path: 'old/a.ts', status: 'deleted' },
      { path: 'old/b.ts', status: 'deleted' },
    ]);
    assert.ok(deletedOnlyHtml.includes('title="2 deleted inside"'));
    assert.ok(deletedOnlyHtml.includes('truncate text-rose-300">old</span>'));
    assert.ok(deletedOnlyHtml.includes('text-rose-400/80'));
    assert.ok(deletedOnlyHtml.includes('bg-rose-400/75'));
    assert.ok(deletedOnlyHtml.includes('tabular-nums">2</span>'));
    assert.equal(deletedOnlyHtml.includes('>D</span>'), false);
    assert.equal(deletedOnlyHtml.includes('changed'), false);

    // Nested deleted folders: top-level ancestor is deleted-styled because every
    // descendant file is deleted (inner `gone/deep` row is only rendered when expanded).
    const nestedHtml = render([{ path: 'gone/deep/c.ts', status: 'deleted' }]);
    assert.ok(nestedHtml.includes('truncate text-rose-300">gone</span>'));
    assert.ok(nestedHtml.includes('title="1 deleted inside"'));
    assert.equal(nestedHtml.includes('>D</span>'), false);

    // Mixed folder: summary lists modified then deleted, rose dot present, name/icon stay default.
    const mixedHtml = render([
      { path: 'src/App.tsx', status: 'modified' },
      { path: 'src/Old.tsx', status: 'deleted' },
    ]);
    assert.ok(mixedHtml.includes('title="1 modified, 1 deleted inside"'));
    assert.equal(mixedHtml.includes('changed'), false);
    assert.ok(mixedHtml.includes('bg-amber-400/75'));
    assert.ok(mixedHtml.includes('bg-rose-400/75'));
    assert.ok(mixedHtml.includes('truncate">src</span>'));
    assert.equal(mixedHtml.includes('truncate text-rose-300">src</span>'), false);
    assert.equal(mixedHtml.includes('text-rose-400/80'), false);
    assert.equal(mixedHtml.includes('>D</span>'), false);

    // Folder with all three kinds lists modified, added, deleted in that order with dots in the same order.
    const allKindsHtml = render([
      { path: 'all/App.tsx', status: 'modified' },
      { path: 'all/New.tsx', status: 'untracked', isUntracked: true },
      { path: 'all/Old.tsx', status: 'deleted' },
    ]);
    assert.ok(allKindsHtml.includes('title="1 modified, 1 added, 1 deleted inside"'));
    assert.equal(allKindsHtml.includes('changed'), false);
    const allAmber = allKindsHtml.indexOf('bg-amber-400/75');
    const allEmerald = allKindsHtml.indexOf('bg-emerald-400/75');
    const allRose = allKindsHtml.indexOf('bg-rose-400/75');
    assert.ok(allAmber >= 0 && allEmerald > allAmber && allRose > allEmerald);
    assert.ok(allKindsHtml.includes('tabular-nums">3</span>'));

    // Deleted + unchanged file in the same folder: rose dot/count, but not a deleted folder.
    const keepHtml = render([
      { path: 'keep/a.ts', status: 'deleted' },
      { path: 'keep/b.ts', status: 'unchanged' },
    ]);
    assert.ok(keepHtml.includes('title="1 deleted inside"'));
    assert.ok(keepHtml.includes('bg-rose-400/75'));
    assert.ok(keepHtml.includes('truncate">keep</span>'));
    assert.equal(keepHtml.includes('truncate text-rose-300">keep</span>'), false);
    assert.equal(keepHtml.includes('text-rose-400/80'), false);

    // Search still shows the deleted file's D badge.
    const searchHtml = render(
      [
        { path: 'old/a.ts', status: 'deleted' },
        { path: 'old/b.ts', status: 'deleted' },
      ],
      'a.ts',
    );
    assert.ok(searchHtml.includes('>D</span>'));
    assert.ok(searchHtml.includes('old/a.ts'));
  } finally {
    await viteServer.close();
  }
});

test('HistoryTab CommitDetailPanel renders changed files and code diff side by side with separate scroll panes on desktop', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { CommitDetailPanel } = (await viteServer.ssrLoadModule('/src/client/components/HistoryTab.tsx')) as typeof import('../src/client/components/HistoryTab.tsx');

    const patch = [
      'diff --git a/src/middle.ts b/src/middle.ts',
      '--- a/src/middle.ts',
      '+++ b/src/middle.ts',
      '@@ -1,2 +1,2 @@',
      '-export const middle = 1;',
      '+export const middle = 2;',
      ' export const keep = true;',
      '',
    ].join('\n');
    const parsed = parseUnifiedPatch(patch);
    const diffPayload: DiffPayload = {
      path: 'src/middle.ts',
      patch,
      hunks: parsed.hunks,
      oldContent: 'export const middle = 1;\nexport const keep = true;\n',
      newContent: 'export const middle = 2;\nexport const keep = true;\n',
      lang: 'typescript',
      isBinary: false,
      isTooLarge: false,
      lineCount: parsed.lineCount,
      additions: parsed.additions,
      deletions: parsed.deletions,
      status: 'modified',
    };

    const commitDetail: CommitDetail = {
      commit: {
        sha: '122311abcdef0000',
        shortSha: '122311a',
        subject: 'features(ui): test side-by-side diff layout',
        body: '',
        authorName: 'Tester',
        authorEmail: 'test@example.com',
        authoredAt: '2026-11-27T10:00:00.000Z',
        relativeDate: '1m ago',
        parents: ['0000000000000000'],
        refs: ['HEAD -> main'],
        pushState: 'pushed',
        pushedToRefs: ['origin/main'],
      },
      files: [
        { path: 'src/first.ts', status: 'modified', additions: 2, deletions: 1, isBinary: false },
        { path: 'src/middle.ts', status: 'modified', additions: 1, deletions: 1, isBinary: false },
        { path: 'src/last.ts', status: 'added', additions: 10, deletions: 0, isBinary: false },
      ],
    };

    const baseProps = {
      selectedCommitSha: commitDetail.commit.sha,
      commitDetail,
      detailLoading: false,
      selectedFilePath: 'src/middle.ts',
      diff: diffPayload,
      diffLoading: false,
      diffError: null,
      contextLines: 3,
      onBackToCommits: () => {},
      onSelectFile: () => {},
      onCollapseFile: () => {},
      onStepFile: () => {},
      onChangeContextLines: () => {},
    };

    const desktopHtml = renderToStaticMarkup(
      React.createElement(CommitDetailPanel, {
        ...baseProps,
        isDesktop: true,
      }),
    );

    const firstPos = desktopHtml.indexOf('title="src/first.ts"');
    const middlePos = desktopHtml.indexOf('title="src/middle.ts"');
    const lastPos = desktopHtml.indexOf('title="src/last.ts"');
    const diffMarkerPos = desktopHtml.indexOf('Commit 122311a');
    const diffLinePos = desktopHtml.indexOf('data-operator="+"');

    assert.ok(desktopHtml.includes('3 changed files'), 'Expected GitHub Desktop changed files count header');
    assert.ok(desktopHtml.includes('+13') && desktopHtml.includes('-2'), 'Expected aggregate commit diff totals');
    const filesHeaderStart = desktopHtml.indexOf('3 changed files');
    const filesHeaderEnd = desktopHtml.indexOf('title="src/first.ts"');
    const filesHeaderHtml = desktopHtml.slice(filesHeaderStart, filesHeaderEnd);
    assert.ok(
      filesHeaderHtml.includes('<span class="text-emerald-400">+13</span>') &&
        filesHeaderHtml.includes('<span class="text-rose-400">-2</span>'),
      'Expected aggregate commit diff totals beside changed files count in file list header',
    );
    assert.ok(firstPos >= 0 && middlePos > firstPos && lastPos > middlePos, 'Expected all changed files listed contiguously');
    assert.ok(diffMarkerPos > lastPos, 'Expected side-by-side code diff pane separate from and after the changed files list');
    assert.ok(diffLinePos > diffMarkerPos, 'Expected rendered diff hunks inside the diff pane');
    assert.ok(desktopHtml.includes('lg:overflow-y-auto'), 'Expected independent scroll panes for file list and code diff');
    assert.ok(desktopHtml.includes('aria-label="Diff settings"'), 'Expected collapsible diff settings toggle button');
    assert.equal(desktopHtml.includes('aria-expanded="false"'), true, 'Expected diff settings collapsed by default');
    assert.equal(desktopHtml.includes('>Wrap ON<'), false, 'Expected viewer settings controls hidden until toggled');
    assert.equal(desktopHtml.includes('aria-label="Collapse diff"'), false);
    assert.equal(desktopHtml.includes('aria-label="Back to files"'), false);

    const { MobileDiffViewer } = (await viteServer.ssrLoadModule('/src/client/components/MobileDiffViewer.tsx')) as typeof import('../src/client/components/MobileDiffViewer.tsx');
    const expandedSettingsHtml = renderToStaticMarkup(
      React.createElement(MobileDiffViewer, {
        diff: diffPayload,
        loading: false,
        error: null,
        contextLines: 3,
        onChangeContextLines: () => {},
        defaultSettingsOpen: true,
      }),
    );
    assert.ok(expandedSettingsHtml.includes('Wrap ON'), 'Expected Wrap toggle visible when diff settings expanded');
    assert.ok(expandedSettingsHtml.includes('Ctx: 3'), 'Expected Context selector visible when diff settings expanded');
    assert.ok(expandedSettingsHtml.includes('Raw'), 'Expected Raw toggle visible when diff settings expanded');

    const commitWithBody: CommitDetail = {
      ...commitDetail,
      commit: {
        ...commitDetail.commit,
        body: 'Detailed body explaining what changed and why.',
      },
    };

    const collapsedDescHtml = renderToStaticMarkup(
      React.createElement(CommitDetailPanel, {
        ...baseProps,
        commitDetail: commitWithBody,
        isDesktop: true,
      }),
    );
    assert.ok(collapsedDescHtml.includes('>Description<'), 'Expected Description toggle button when collapsed by default');
    assert.equal(
      collapsedDescHtml.includes('Detailed body explaining what changed and why.'),
      false,
      'Expected commit description body hidden by default on desktop',
    );

    const expandedDescHtml = renderToStaticMarkup(
      React.createElement(CommitDetailPanel, {
        ...baseProps,
        commitDetail: commitWithBody,
        isDesktop: true,
        descriptionExpanded: true,
      }),
    );
    assert.ok(expandedDescHtml.includes('>Hide description<'), 'Expected Hide description label when expanded');
    assert.ok(
      expandedDescHtml.includes('Detailed body explaining what changed and why.'),
      'Expected commit description body visible when expanded',
    );

    const noBodyHtml = renderToStaticMarkup(
      React.createElement(CommitDetailPanel, {
        ...baseProps,
        isDesktop: true,
      }),
    );
    assert.equal(noBodyHtml.includes('Description'), false, 'Expected no description toggle when commit body is empty');

    const mobileFilesHtml = renderToStaticMarkup(
      React.createElement(CommitDetailPanel, {
        ...baseProps,
        commitDetail: commitWithBody,
        selectedFilePath: null,
        diff: null,
        isDesktop: false,
      }),
    );
    assert.ok(mobileFilesHtml.includes('>Description<'), 'Expected mobile description collapsed behind toggle by default');
    assert.equal(
      mobileFilesHtml.includes('Detailed body explaining what changed and why.'),
      false,
      'Expected mobile description hidden until expanded',
    );

    const mobileDiffHtml = renderToStaticMarkup(
      React.createElement(CommitDetailPanel, {
        ...baseProps,
        isDesktop: false,
      }),
    );

    assert.ok(mobileDiffHtml.includes('aria-label="Back to files"'), 'Expected mobile drilldown back button');
    assert.ok(mobileDiffHtml.includes('hidden lg:flex'), 'Expected mobile file list hidden during file diff drilldown');
  } finally {
    await viteServer.close();
  }
});

test('BranchSwitcher renders local branches only, marks the current branch, and hides when closed', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viteServer = await createViteServer({
    root: projectRoot,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { BranchSwitcher } = (await viteServer.ssrLoadModule(
      '/src/client/components/BranchSwitcher.tsx',
    )) as typeof import('../src/client/components/BranchSwitcher.tsx');

    const branches: BranchItem[] = [
      {
        name: 'main',
        shortName: 'main',
        isCurrent: true,
        isRemote: false,
        ahead: 2,
        behind: 1,
        lastCommitSha: 'abc1234',
        lastCommitSubject: 'chore: init',
        lastCommitDate: '1m ago',
      },
      {
        name: 'feature/x',
        shortName: 'feature/x',
        isCurrent: false,
        isRemote: false,
        ahead: 0,
        behind: 0,
        lastCommitSha: 'def5678',
        lastCommitSubject: 'features: work',
        lastCommitDate: '2m ago',
      },
      {
        name: 'origin/main',
        shortName: 'origin/main',
        isCurrent: false,
        isRemote: true,
        lastCommitSha: 'abc1234',
        lastCommitSubject: 'chore: init',
        lastCommitDate: '1m ago',
      },
    ];

    const closedHtml = renderToStaticMarkup(
      React.createElement(BranchSwitcher, {
        open: false,
        branches,
        loading: false,
        onRefresh: () => {},
        onCheckout: async () => {},
        onClose: () => {},
      }),
    );
    assert.equal(closedHtml, '', 'Expected no markup while the switcher is closed');

    const openHtml = renderToStaticMarkup(
      React.createElement(BranchSwitcher, {
        open: true,
        branches,
        loading: false,
        onRefresh: () => {},
        onCheckout: async () => {},
        onClose: () => {},
      }),
    );
    assert.ok(openHtml.includes('role="dialog"'));
    assert.ok(openHtml.includes('Switch Branch'));
    assert.ok(openHtml.includes('Find branch...'));
    assert.ok(openHtml.includes('feature/x'));
    assert.ok(openHtml.includes('Current'));
    assert.equal(openHtml.includes('origin/main'), false, 'Expected remote branches to be hidden');
    assert.ok(openHtml.includes('aria-label="Refresh branches"'));
  } finally {
    await viteServer.close();
  }
});
