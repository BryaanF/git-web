import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import type { CommitPushState, CommitSummary } from '../src/shared/types.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const historyTabPath = path.join(repoRoot, 'src/client/components/HistoryTab.tsx');
const appPath = path.join(repoRoot, 'src/client/App.tsx');

interface CommitCategorySection {
  key: 'unpushed' | 'pushed';
  label: string;
  commits: CommitSummary[];
}

type GroupCommitsByCategory = (commits: CommitSummary[]) => CommitCategorySection[];

// HistoryTab.tsx is a .tsx module that Node's type stripping cannot import directly,
// so transpile it in-memory with the project's TypeScript dependency and stub UI imports
// to reach the pure grouping helper export.
function loadHistoryTabModule(): Record<string, unknown> {
  const source = readFileSync(historyTabPath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: 'HistoryTab.tsx',
  });

  const jsxRuntime = { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') };
  const passThrough = new Proxy(
    {},
    { get: () => () => null },
  );
  const requireStub = (id: string): unknown => {
    if (id === 'react') return {};
    if (id === 'react/jsx-runtime') return jsxRuntime;
    if (id === 'lucide-react') return passThrough;
    return passThrough;
  };

  const moduleRef: { exports: Record<string, unknown> } = { exports: {} };
  const loader = new Function('require', 'module', 'exports', outputText) as (
    requireFn: (id: string) => unknown,
    moduleObj: { exports: Record<string, unknown> },
    exportsObj: Record<string, unknown>,
  ) => void;
  loader(requireStub, moduleRef, moduleRef.exports);
  return moduleRef.exports;
}

const groupCommitsByCategory = loadHistoryTabModule().groupCommitsByCategory as GroupCommitsByCategory;

function makeCommit(pushState: CommitPushState, id: string): CommitSummary {
  return {
    sha: id.padEnd(40, '0'),
    shortSha: id,
    subject: `Commit ${id}`,
    body: '',
    authorName: 'Test Author',
    authorEmail: 'test@example.com',
    authoredAt: '2026-01-01T00:00:00.000Z',
    relativeDate: '1 day ago',
    parents: [],
    refs: [],
    pushState,
    pushedToRefs: pushState === 'pushed' ? ['origin/main'] : [],
  };
}

test('groupCommitsByCategory is exported as a function', () => {
  assert.equal(typeof groupCommitsByCategory, 'function');
});

test('groupCommitsByCategory returns no sections for an empty list', () => {
  assert.deepEqual(groupCommitsByCategory([]), []);
});

test('groupCommitsByCategory omits empty sections', () => {
  const onlyUnpushed = [makeCommit('unpushed', 'u1'), makeCommit('unpushed', 'u2')];
  const unpushedSections = groupCommitsByCategory(onlyUnpushed);
  assert.deepEqual(
    unpushedSections.map((s) => [s.key, s.label, s.commits.map((c) => c.shortSha)]),
    [['unpushed', 'Unpushed (Local Committed)', ['u1', 'u2']]],
  );

  const onlyPushed = [makeCommit('pushed', 'p1'), makeCommit('remote_only', 'r1')];
  const pushedSections = groupCommitsByCategory(onlyPushed);
  assert.deepEqual(
    pushedSections.map((s) => [s.key, s.label, s.commits.map((c) => c.shortSha)]),
    [['pushed', 'Pushed', ['p1', 'r1']]],
  );
});

test('groupCommitsByCategory orders Unpushed (Local Committed) before Pushed and groups remote_only with Pushed', () => {
  const input = [
    makeCommit('pushed', 'p1'),
    makeCommit('unpushed', 'u1'),
    makeCommit('remote_only', 'r1'),
    makeCommit('pushed', 'p2'),
    makeCommit('unpushed', 'u2'),
  ];

  const sections = groupCommitsByCategory(input);

  assert.deepEqual(
    sections.map((s) => s.key),
    ['unpushed', 'pushed'],
  );
  assert.deepEqual(
    sections.map((s) => s.label),
    ['Unpushed (Local Committed)', 'Pushed'],
  );
  assert.deepEqual(
    sections[0].commits.map((c) => c.shortSha),
    ['u1', 'u2'],
  );
  assert.deepEqual(
    sections[1].commits.map((c) => c.shortSha),
    ['p1', 'r1', 'p2'],
  );
});

test('groupCommitsByCategory preserves input order within each group and does not mutate input', () => {
  const input = [
    makeCommit('pushed', 'p3'),
    makeCommit('unpushed', 'u2'),
    makeCommit('remote_only', 'r2'),
    makeCommit('unpushed', 'u1'),
    makeCommit('pushed', 'p1'),
  ];
  const originalOrder = input.map((c) => c.shortSha);
  const snapshot = structuredClone(input);

  const sections = groupCommitsByCategory(input);

  assert.deepEqual(input.map((c) => c.shortSha), originalOrder);
  assert.deepEqual(input, snapshot);
  assert.notEqual(sections[0].commits, input);
  assert.notEqual(sections[1].commits, input);

  const flattened = sections.flatMap((s) => s.commits.map((c) => c.shortSha));
  assert.deepEqual([...flattened].sort(), [...originalOrder].sort());
  assert.equal(flattened.length, input.length);
  assert.deepEqual(
    flattened,
    ['u2', 'u1', 'p3', 'r2', 'p1'],
  );
});

test('groupCommitsByCategory filters by active chip via grouped non-empty sections', () => {
  const commits = [
    makeCommit('pushed', 'p1'),
    makeCommit('unpushed', 'u1'),
    makeCommit('remote_only', 'r1'),
  ];

  // Active "unpushed" chip only carries unpushed commits -> only one section.
  const unpushedOnly = groupCommitsByCategory(
    commits.filter((c) => c.pushState === 'unpushed'),
  );
  assert.deepEqual(
    unpushedOnly.map((s) => [s.label, s.commits.map((c) => c.shortSha)]),
    [['Unpushed (Local Committed)', ['u1']]],
  );

  // Active "pushed" chip only carries pushed commits -> only one section.
  const pushedOnly = groupCommitsByCategory(commits.filter((c) => c.pushState === 'pushed'));
  assert.deepEqual(
    pushedOnly.map((s) => [s.label, s.commits.map((c) => c.shortSha)]),
    [['Pushed', ['p1']]],
  );
});

test('HistoryTab renders section headings from grouped commits and selects first displayed commit', () => {
  const source = readFileSync(historyTabPath, 'utf8');
  assert.match(source, /groupCommitsByCategory\(filteredCommits\)/);
  assert.match(source, /\{section\.label\} \(\{section\.commits\.length\}\)/);
  assert.match(source, /displayedCommits\[0\]\.sha/);
  assert.match(source, /Load older commits/);
  assert.match(source, /No commits matching this filter\./);
  assert.match(source, /Unpushed \(Local Committed\)/);
});

test('desktop nav label is History and keeps ahead badging', () => {
  const source = readFileSync(appPath, 'utf8');
  assert.doesNotMatch(source, /History &amp; Pushed/);
  assert.match(source, /<History className="h-3\.5 w-3\.5" \/>\s*History\s/);
  assert.match(source, /↑\{status\.ahead\}/);
});
