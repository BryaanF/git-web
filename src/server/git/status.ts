import type { ParsedGitStatus } from './parsers.ts';
import { parseStatusPorcelainV2Z } from './parsers.ts';
import { runGit } from './runner.ts';

/**
 * `--untracked-files=all` is mandatory for the Changes UI. Git's default
 * `normal` mode collapses a new directory into a single `? dir/` entry, which
 * cannot be diffed or discarded per file and makes the file count differ from
 * GitHub Desktop.
 */
const WORKTREE_STATUS_ARGS = [
  'status',
  '--porcelain=v2',
  '--branch',
  '--untracked-files=all',
  '-z',
] as const;

/**
 * Branch/upstream/ahead/behind metadata only. Skipping untracked enumeration
 * keeps commit-detail and remote-verification reads cheap on large worktrees.
 */
const BRANCH_STATUS_ARGS = [
  'status',
  '--porcelain=v2',
  '--branch',
  '--untracked-files=no',
  '-z',
] as const;

export type GitStatusScope = 'worktree' | 'branch';

/**
 * Single entry point for reading `git status`. Keeping the flags here prevents
 * callers from accidentally reintroducing Git's directory-collapsing default.
 */
export async function readGitStatus(
  repoPath: string,
  scope: GitStatusScope = 'worktree',
): Promise<ParsedGitStatus> {
  const args = scope === 'worktree' ? WORKTREE_STATUS_ARGS : BRANCH_STATUS_ARGS;
  const result = await runGit(repoPath, [...args], { readOnly: true });
  return parseStatusPorcelainV2Z(result.stdout);
}
