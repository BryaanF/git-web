import type { DiffPayload } from '../shared/types.ts';

export type SourceLineMarkKind = 'added' | 'modified';

export interface SourceLineMarks {
  /** New-file line numbers (1-based) mapped to their change kind. */
  lines: Map<number, SourceLineMarkKind>;
  /** New-file line number (before which the deletion happened) mapped to deleted source lines. */
  deletions: Map<number, string[]>;
  addedCount: number;
  modifiedCount: number;
  deletedCount: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Derives line-level markers from a unified diff for the "new" side so the
 * Code tab source viewer can highlight added/modified lines and show where
 * deleted lines used to be.
 */
export function buildSourceLineMarks(diff: DiffPayload): SourceLineMarks {
  const lines = new Map<number, SourceLineMarkKind>();
  const deletions = new Map<number, string[]>();
  let addedCount = 0;
  let modifiedCount = 0;
  let deletedCount = 0;

  for (const hunk of diff.hunks) {
    const hunkLines = hunk.split('\n');
    const header = HUNK_HEADER.exec(hunkLines[0] ?? '');
    if (!header) continue;

    const newStart = Number.parseInt(header[2], 10);
    let newLine = Number.isFinite(newStart) ? newStart : 1;
    let index = 1;

    while (index < hunkLines.length) {
      const line = hunkLines[index];

      if (line.startsWith(' ')) {
        newLine += 1;
        index += 1;
        continue;
      }
      if (!line.startsWith('+') && !line.startsWith('-')) {
        index += 1;
        continue;
      }

      const groupStart = newLine;
      const plusLines: number[] = [];
      const minusLines: string[] = [];

      // Consume one contiguous change group (removals followed by additions).
      while (index < hunkLines.length) {
        const current = hunkLines[index];
        if (current.startsWith('\\')) {
          index += 1;
          continue;
        }
        if (current.startsWith('-')) {
          minusLines.push(current.slice(1));
          index += 1;
          continue;
        }
        if (current.startsWith('+')) {
          plusLines.push(newLine);
          newLine += 1;
          index += 1;
          continue;
        }
        break;
      }

      if (minusLines.length > 0) {
        // A replacement deletes right before its first added line; a pure
        // deletion hunk points at the line before the removed block.
        const anchor = plusLines.length > 0 ? groupStart : groupStart + 1;
        const existing = deletions.get(anchor);
        deletions.set(anchor, existing ? [...existing, ...minusLines] : minusLines);
        deletedCount += minusLines.length;
      }

      const kind: SourceLineMarkKind = minusLines.length > 0 ? 'modified' : 'added';
      for (const lineNumber of plusLines) {
        lines.set(lineNumber, kind);
      }
      if (kind === 'added') {
        addedCount += plusLines.length;
      } else {
        modifiedCount += plusLines.length;
      }
    }
  }

  return { lines, deletions, addedCount, modifiedCount, deletedCount };
}

export function hasSourceLineMarks(marks: SourceLineMarks | null): marks is SourceLineMarks {
  return Boolean(
    marks && marks.addedCount + marks.modifiedCount + marks.deletedCount > 0,
  );
}

export interface SourceOverviewSegment {
  kind: SourceLineMarkKind | 'deleted';
  start: number;
  end: number;
}

/**
 * Groups adjacent changed lines into compact overview-ruler segments so large
 * files do not render one DOM node per changed line.
 */
export function buildSourceOverviewSegments(marks: SourceLineMarks): SourceOverviewSegment[] {
  const segments: SourceOverviewSegment[] = [];
  let current: SourceOverviewSegment | null = null;

  const sortedLines = [...marks.lines.entries()].sort((a, b) => a[0] - b[0]);
  for (const [line, kind] of sortedLines) {
    if (current && current.kind === kind && line === current.end + 1) {
      current.end = line;
      continue;
    }
    if (current) segments.push(current);
    current = { kind, start: line, end: line };
  }
  if (current) segments.push(current);

  for (const anchor of marks.deletions.keys()) {
    segments.push({ kind: 'deleted', start: anchor, end: anchor });
  }

  return segments;
}
