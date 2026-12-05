import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSourceLineMarks,
  buildSourceOverviewSegments,
  hasSourceLineMarks,
  type SourceLineMarkKind,
  type SourceLineMarks,
} from '../src/client/source-line-marks.ts';
import type { DiffPayload } from '../src/shared/types.ts';

function diffWithHunks(hunks: string[]): DiffPayload {
  return {
    path: 'demo.ts',
    patch: '',
    hunks,
    lang: 'typescript',
    isBinary: false,
    isTooLarge: false,
    lineCount: 10,
    additions: 0,
    deletions: 0,
    status: 'modified',
  };
}

test('buildSourceLineMarks classifies replacements as modified and tracks deletions', () => {
  const marks = buildSourceLineMarks(
    diffWithHunks([
      '@@ -2,3 +2,2 @@\n-two\n-three\n-four\n+two point five\n+three point five',
      '@@ -8,2 +7,0 @@\n-eight\n-nine',
    ]),
  );

  assert.equal(marks.lines.get(2), 'modified');
  assert.equal(marks.lines.get(3), 'modified');
  assert.equal(marks.modifiedCount, 2);
  assert.equal(marks.addedCount, 0);
  assert.deepEqual(marks.deletions.get(2), ['two', 'three', 'four']);
  assert.deepEqual(marks.deletions.get(8), ['eight', 'nine']);
  assert.equal(marks.deletedCount, 5);
  assert.equal(hasSourceLineMarks(marks), true);
});

test('buildSourceLineMarks marks pure insertions as added lines', () => {
  const marks = buildSourceLineMarks(
    diffWithHunks(['@@ -0,0 +1,2 @@\n+alpha\n+beta']),
  );

  assert.deepEqual(
    [...marks.lines.entries()],
    [
      [1, 'added'],
      [2, 'added'],
    ],
  );
  assert.equal(marks.addedCount, 2);
  assert.equal(marks.modifiedCount, 0);
  assert.equal(marks.deletions.size, 0);
});

test('buildSourceLineMarks anchors deletions at the start and end of the file', () => {
  const start = buildSourceLineMarks(
    diffWithHunks(['@@ -1,2 +0,0 @@\n-first\n-second']),
  );
  assert.deepEqual(start.deletions.get(1), ['first', 'second']);

  const end = buildSourceLineMarks(
    diffWithHunks(['@@ -9,2 +8,0 @@\n-ninth\n-tenth']),
  );
  assert.deepEqual(end.deletions.get(9), ['ninth', 'tenth']);
});

test('buildSourceLineMarks ignores no-newline markers in replacement groups', () => {
  const marks = buildSourceLineMarks(
    diffWithHunks([
      '@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file',
    ]),
  );

  assert.equal(marks.lines.get(1), 'modified');
  assert.deepEqual(marks.deletions.get(1), ['old']);
  assert.equal(hasSourceLineMarks(marks), true);
  assert.equal(hasSourceLineMarks(null), false);
});

test('buildSourceOverviewSegments merges adjacent changes and includes deletion ticks', () => {
  const marks: SourceLineMarks = {
    lines: new Map<number, SourceLineMarkKind>([
      [2, 'modified'],
      [3, 'modified'],
      [4, 'modified'],
      [8, 'added'],
      [9, 'added'],
      [12, 'modified'],
    ]),
    deletions: new Map([
      [2, ['old two']],
      [9, ['old nine']],
    ]),
    addedCount: 2,
    modifiedCount: 4,
    deletedCount: 2,
  };

  assert.deepEqual(buildSourceOverviewSegments(marks), [
    { kind: 'modified', start: 2, end: 4 },
    { kind: 'added', start: 8, end: 9 },
    { kind: 'modified', start: 12, end: 12 },
    { kind: 'deleted', start: 2, end: 2 },
    { kind: 'deleted', start: 9, end: 9 },
  ]);
});
