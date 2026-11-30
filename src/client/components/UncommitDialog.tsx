import { AlertTriangle, Undo2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  UncommitMode,
  UncommitPreview,
  UncommitResponse,
} from '../../shared/types.ts';
import { api } from '../api.ts';

interface UncommitDialogProps {
  repoId: string;
  sha: string;
  onClose: () => void;
  onUncommitted: (result: UncommitResponse) => void;
}

/**
 * Shared confirmation dialog for moving one or more commits back out of local history.
 * Loads a read-only preview so the user always sees the affected commit count and
 * whether the commit already exists on a remote before rewriting anything.
 */
export function UncommitDialog({ repoId, sha, onClose, onUncommitted }: UncommitDialogProps) {
  const [preview, setPreview] = useState<UncommitPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<UncommitMode>('soft');
  const [acknowledgePushed, setAcknowledgePushed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPreview(null);
    setMode('soft');
    setAcknowledgePushed(false);

    api
      .getUncommitPreview(repoId, sha)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load commit details');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [repoId, sha]);

  const confirm = async () => {
    if (!preview?.canUncommit || busy) return;
    if (preview.isPushed && !acknowledgePushed) return;

    setBusy(true);
    setError(null);
    try {
      const res = await api.uncommitCommit(repoId, preview.sha, {
        mode,
        confirmPushed: acknowledgePushed,
      });
      onUncommitted(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Uncommit failed');
    } finally {
      setBusy(false);
    }
  };

  const canConfirm =
    Boolean(preview?.canUncommit) &&
    !busy &&
    (!preview?.isPushed || acknowledgePushed);

  const modeLabel = preview?.affectedCount === 1 ? 'commit' : 'commits';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Uncommit changes"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-[#30363d] bg-[#161b22] p-5 shadow-2xl">
        <div className="flex items-start gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/15 text-rose-300">
            <Undo2 className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold text-[#e6edf3]">Uncommit from history?</h3>
            <p className="mt-0.5 font-mono text-[11px] text-[#6e7681]">
              {loading ? sha.slice(0, 7) : preview?.shortSha}
              {preview?.isHead ? ' · latest commit' : ''}
            </p>
          </div>
        </div>

        {loading ? (
          <div className="mt-5 flex items-center gap-2 rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-3 text-xs text-[#8b949e]">
            <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
            Checking commit history...
          </div>
        ) : error && !preview ? (
          <p className="mt-4 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200">
            {error}
          </p>
        ) : preview ? (
          <div className="mt-4 space-y-3">
            <p className="rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2 text-sm text-[#e6edf3]">
              {preview.subject || '(no commit message)'}
            </p>

            {preview.canUncommit ? (
              <>
                <p className="text-xs leading-relaxed text-[#8b949e]">
                  This moves{' '}
                  <strong className="text-[#e6edf3]">
                    {preview.affectedCount} {modeLabel}
                  </strong>{' '}
                  back out of{' '}
                  <code className="text-sky-300">{preview.branch || 'HEAD'}</code>
                  {preview.affectedCount > 1
                    ? ` (${preview.shortSha} and newer commits).`
                    : ` (${preview.shortSha}).`}{' '}
                  No file content is lost — the changes return to your working tree.
                </p>

                <div className="space-y-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[#8b949e]">
                    Keep changes as
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setMode('soft')}
                      aria-pressed={mode === 'soft'}
                      className={`rounded-xl border px-2.5 py-2 text-left text-[11px] transition ${
                        mode === 'soft'
                          ? 'border-sky-500/60 bg-sky-500/10 text-sky-200'
                          : 'border-[#30363d] bg-[#0d1117] text-[#8b949e] hover:border-[#484f58]'
                      }`}
                    >
                      <span className="block font-semibold">Staged</span>
                      <span className="text-[10px] opacity-80">Fix &amp; commit again</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setMode('mixed')}
                      aria-pressed={mode === 'mixed'}
                      className={`rounded-xl border px-2.5 py-2 text-left text-[11px] transition ${
                        mode === 'mixed'
                          ? 'border-amber-500/60 bg-amber-500/10 text-amber-200'
                          : 'border-[#30363d] bg-[#0d1117] text-[#8b949e] hover:border-[#484f58]'
                      }`}
                    >
                      <span className="block font-semibold">Unstaged</span>
                      <span className="text-[10px] opacity-80">Review every file first</span>
                    </button>
                  </div>
                </div>

                {preview.isPushed && (
                  <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
                    <div className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <p className="leading-relaxed">
                        This commit is already on{' '}
                        <code className="break-all">{preview.pushedToRefs.join(', ') || 'a remote'}</code>.
                        Uncommit only rewrites local history; the remote still has it until you
                        force-push or push a replacement commit.
                      </p>
                    </div>
                    <label className="mt-2 flex items-start gap-2 text-[11px] text-amber-100">
                      <input
                        type="checkbox"
                        checked={acknowledgePushed}
                        onChange={(e) => setAcknowledgePushed(e.target.checked)}
                        className="mt-0.5 h-3.5 w-3.5 accent-amber-400"
                      />
                      I understand and want to uncommit locally anyway.
                    </label>
                  </div>
                )}
              </>
            ) : (
              <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
                {preview.reason ?? 'This commit cannot be uncommitted.'}
              </p>
            )}

            {error && (
              <p className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200">
                {error}
              </p>
            )}
          </div>
        ) : null}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-xl border border-[#30363d] bg-[#21262d] px-4 py-2 text-xs font-medium text-[#e6edf3] disabled:opacity-45"
          >
            Cancel
          </button>
          {preview?.canUncommit && (
            <button
              type="button"
              disabled={!canConfirm}
              onClick={() => void confirm()}
              className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busy
                ? 'Uncommitting...'
                : `Uncommit ${preview.affectedCount} ${modeLabel}`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
