import { AlertTriangle, Trash2 } from 'lucide-react';
import type { BranchItem } from '../../shared/types.ts';

interface DeleteRemoteBranchDialogProps {
  branch: BranchItem;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

export function DeleteRemoteBranchDialog({
  branch,
  busy,
  error,
  onClose,
  onConfirm,
}: DeleteRemoteBranchDialogProps) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Delete remote branch"
        className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-[#30363d] bg-[#161b22] p-5 shadow-2xl"
      >
        <div className="flex items-start gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/15 text-rose-300">
            <Trash2 className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold text-[#e6edf3]">Delete remote branch?</h3>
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

        <div className="mt-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200">
          <div className="flex items-start gap-1.5">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="space-y-1 leading-relaxed">
              <p>
                This deletes the branch on the shared remote server for everyone who uses it. This
                cannot be undone.
              </p>
              <p>
                Local branches are not deleted, but any local branch tracking this remote branch
                will have a stale upstream.
              </p>
            </div>
          </div>
        </div>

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
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {busy ? 'Deleting...' : 'Delete remote branch'}
          </button>
        </div>
      </div>
    </div>
  );
}
