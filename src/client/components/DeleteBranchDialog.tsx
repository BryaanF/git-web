import { AlertTriangle, Trash2 } from 'lucide-react';
import type { BranchItem } from '../../shared/types.ts';

interface DeleteBranchDialogProps {
  branch: BranchItem;
  busy: boolean;
  error: string | null;
  forceRequired: boolean;
  onClose: () => void;
  onConfirm: () => void;
  onForceConfirm: () => void;
}

export function DeleteBranchDialog({
  branch,
  busy,
  error,
  forceRequired,
  onClose,
  onConfirm,
  onForceConfirm,
}: DeleteBranchDialogProps) {
  const unpushed = typeof branch.ahead === 'number' && branch.ahead > 0;
  const hasNoUpstream = !branch.upstream;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Delete local branch"
        className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-[#30363d] bg-[#161b22] p-5 shadow-2xl"
      >
        <div className="flex items-start gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/15 text-rose-300">
            <Trash2 className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold text-[#e6edf3]">Delete local branch?</h3>
            <p className="mt-0.5 break-all font-mono text-xs text-[#8b949e]">
              {branch.shortName}
            </p>
          </div>
        </div>

        <div className="mt-4 rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2">
          <div className="truncate text-xs text-[#8b949e]">
            <span className="font-mono text-[#6e7681]">{branch.lastCommitSha}</span> ·{' '}
            {branch.lastCommitSubject || 'No commits'}
          </div>
          {branch.lastCommitDate && (
            <div className="mt-0.5 text-[11px] text-[#6e7681]">{branch.lastCommitDate}</div>
          )}
        </div>

        <div className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
          <div className="flex items-start gap-1.5">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="space-y-1 leading-relaxed">
              {unpushed && <p>This branch has {branch.ahead} unpushed commits.</p>}
              {hasNoUpstream && (
                <p>This branch has no upstream — commits may exist only here.</p>
              )}
              <p>
                Deleting an unmerged branch can make its commits unreachable. This cannot be
                undone.
              </p>
            </div>
          </div>
        </div>

        {forceRequired && (
          <p className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs leading-relaxed text-amber-200">
            Not fully merged into the current branch. Force delete discards its unmerged commits.
          </p>
        )}

        {error && (
          <p className="mt-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200">
            {error}
          </p>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-xl border border-[#30363d] bg-[#21262d] px-4 py-2 text-xs font-medium text-[#e6edf3] disabled:opacity-45"
          >
            Cancel
          </button>
          {forceRequired ? (
            <button
              type="button"
              disabled={busy}
              onClick={onForceConfirm}
              className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busy ? 'Deleting...' : 'Force delete'}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={onConfirm}
              className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busy ? 'Deleting...' : 'Delete branch'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
