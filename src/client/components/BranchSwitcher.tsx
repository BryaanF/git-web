import { Check, GitBranch, RefreshCw, Search, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { BranchItem } from '../../shared/types.ts';

interface BranchSwitcherProps {
  open: boolean;
  branches: BranchItem[];
  loading: boolean;
  onRefresh: () => void;
  onCheckout: (branch: string) => Promise<void>;
  onClose: () => void;
}

export function BranchSwitcher({
  open,
  branches,
  loading,
  onRefresh,
  onCheckout,
  onClose,
}: BranchSwitcherProps) {
  const [filter, setFilter] = useState('');
  const [busyBranch, setBusyBranch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Reset transient state each time the modal is (re)opened.
  useEffect(() => {
    if (open) {
      setFilter('');
      setError(null);
      setBusyBranch(null);
    }
  }, [open]);

  // Escape closes the modal while it is open.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const localBranches = branches.filter((branch) => !branch.isRemote);
  const query = filter.trim().toLowerCase();
  const filtered = query
    ? localBranches.filter((branch) => branch.shortName.toLowerCase().includes(query))
    : localBranches;

  const handleCheckout = async (shortName: string) => {
    setBusyBranch(shortName);
    setError(null);
    try {
      await onCheckout(shortName);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout failed');
    } finally {
      setBusyBranch(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Switch Branch"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 sm:items-center sm:p-4"
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col rounded-t-2xl border border-[#30363d] bg-[#161b22] shadow-2xl sm:rounded-2xl">
        <div className="flex items-center justify-between gap-2 p-5 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
              <GitBranch className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-[#e6edf3]">Switch Branch</h2>
              <p className="text-xs text-[#8b949e]">Checkout a local branch</p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs text-[#e6edf3] hover:bg-[#30363d] disabled:opacity-50"
              title="Refresh branches"
              aria-label="Refresh branches"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-2 text-[#8b949e] hover:bg-[#30363d]/50 hover:text-white"
              aria-label="Close"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="px-5 pb-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#8b949e]" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Find branch..."
              className="w-full rounded-xl border border-[#30363d] bg-[#0d1117] py-2 pl-9 pr-3 text-sm text-[#e6edf3] placeholder-[#484f58] focus:border-sky-500 focus:outline-none"
            />
          </div>
          {error && (
            <div className="mt-2 whitespace-pre-wrap break-words rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}
        </div>

        <div className="max-h-[60dvh] overflow-y-auto px-5 pb-5">
          {localBranches.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#30363d] p-6 text-center text-sm text-[#8b949e]">
              {loading ? 'Loading branches...' : 'No local branches'}
            </div>
          ) : filtered.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#30363d] p-6 text-center text-sm text-[#8b949e]">
              No branches match &ldquo;{filter.trim()}&rdquo;
            </div>
          ) : (
            <div className="space-y-2">
              {filtered.map((branch) => {
                const isBusy = busyBranch === branch.shortName;
                return (
                  <button
                    key={branch.name}
                    type="button"
                    disabled={branch.isCurrent || busyBranch !== null || loading}
                    onClick={() => {
                      if (branch.isCurrent) return;
                      void handleCheckout(branch.shortName);
                    }}
                    className={`w-full rounded-xl border px-3.5 py-3 text-left transition ${
                      branch.isCurrent
                        ? 'border-emerald-500/40 bg-emerald-500/5'
                        : 'border-[#30363d] bg-[#0d1117] hover:border-[#484f58] disabled:opacity-60'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <GitBranch
                        className={`h-4 w-4 shrink-0 ${
                          branch.isCurrent ? 'text-emerald-400' : 'text-[#8b949e]'
                        }`}
                      />
                      <span className="min-w-0 truncate font-mono text-sm font-semibold text-[#e6edf3]">
                        {branch.shortName}
                      </span>
                      {branch.isCurrent && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                          <Check className="h-3 w-3" /> Current
                        </span>
                      )}
                      {typeof branch.ahead === 'number' && branch.ahead > 0 && (
                        <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                          ↑ {branch.ahead}
                        </span>
                      )}
                      {typeof branch.behind === 'number' && branch.behind > 0 && (
                        <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-300">
                          ↓ {branch.behind}
                        </span>
                      )}
                      {isBusy && (
                        <span className="ml-auto text-[11px] font-medium text-sky-300">
                          Switching...
                        </span>
                      )}
                    </div>
                    <div className="mt-1 truncate text-xs text-[#8b949e]">
                      <span className="font-mono text-[#6e7681]">{branch.lastCommitSha}</span> ·{' '}
                      {branch.lastCommitSubject || 'No commits'} · {branch.lastCommitDate}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
