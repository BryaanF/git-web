import { Check, GitBranch, Link2, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { BranchItem, RemoteInfo, RepoStatusSummary } from '../../shared/types.ts';
import { ApiRequestError, api } from '../api.ts';
import { DeleteBranchDialog } from './DeleteBranchDialog.tsx';
import { DeleteRemoteBranchDialog } from './DeleteRemoteBranchDialog.tsx';

interface BranchesTabProps {
  repoId: string;
  branches: BranchItem[];
  loading: boolean;
  onRefresh: () => void;
  onCheckout: (branch: string, create: boolean) => Promise<void>;
  onStatusUpdated: (status: RepoStatusSummary) => void;
  initialFilter?: 'local' | 'remote';
}

export function BranchesTab({
  repoId,
  branches,
  loading,
  onRefresh,
  onCheckout,
  onStatusUpdated,
  initialFilter = 'local',
}: BranchesTabProps) {
  const [newBranch, setNewBranch] = useState('');
  const [busyBranch, setBusyBranch] = useState<string | null>(null);
  const [filter, setFilter] = useState<'local' | 'remote'>(initialFilter);
  const [error, setError] = useState<string | null>(null);

  const [remotes, setRemotes] = useState<RemoteInfo[]>([]);
  const [remotesLoading, setRemotesLoading] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [newRemoteName, setNewRemoteName] = useState('origin');
  const [newRemoteUrl, setNewRemoteUrl] = useState('');
  const [editingName, setEditingName] = useState<string | null>(null);
  const [editingUrl, setEditingUrl] = useState('');
  const [busyRemote, setBusyRemote] = useState<'add' | string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const [upstreamEditingBranch, setUpstreamEditingBranch] = useState<string | null>(null);
  const [upstreamSelection, setUpstreamSelection] = useState('');
  const [busyUpstream, setBusyUpstream] = useState<string | null>(null);
  const [upstreamError, setUpstreamError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<BranchItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteForceRequired, setDeleteForceRequired] = useState(false);
  const [remoteDeleteTarget, setRemoteDeleteTarget] = useState<BranchItem | null>(null);
  const [remoteDeleteBusy, setRemoteDeleteBusy] = useState(false);
  const [remoteDeleteError, setRemoteDeleteError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const filtered = branches.filter((b) => (filter === 'remote' ? b.isRemote : !b.isRemote));
  const localBranches = branches.filter((b) => !b.isRemote);
  const remoteBranches = branches.filter((b) => b.isRemote);
  const remoteBranchNames = remoteBranches.map((b) => b.shortName);
  const sortedRemoteBranchNames = [...remoteBranchNames].sort((a, b) => a.localeCompare(b));
  const localMain = localBranches.find((b) => b.shortName === 'main');
  const remoteMainBranches = remoteBranches.filter((b) => /^[^/]+\/main$/.test(b.shortName));
  const preferredRemoteMain =
    remoteMainBranches.find((b) => b.shortName === 'origin/main') ?? remoteMainBranches[0];

  const pickDefaultUpstream = (branchName: string): string => {
    const same =
      remoteBranchNames.find((n) => n === `origin/${branchName}`) ??
      remoteBranchNames.find((n) => n.endsWith(`/${branchName}`));
    if (same) return same;
    const originMain = remoteBranchNames.find((n) => n === 'origin/main');
    if (originMain) return originMain;
    return remoteBranchNames.find((n) => !n.endsWith('/master')) ?? remoteBranchNames[0] ?? '';
  };

  useEffect(() => {
    let cancelled = false;
    setRemotesLoading(true);
    setRemotes([]);
    setRemoteError(null);
    setEditingName(null);
    setEditingUrl('');
    setConfirmRemove(null);
    setUpstreamEditingBranch(null);
    setUpstreamSelection('');
    setUpstreamError(null);
    setBusyUpstream(null);
    setDeleteTarget(null);
    setDeleteBusy(false);
    setDeleteError(null);
    setDeleteForceRequired(false);
    setRemoteDeleteTarget(null);
    setRemoteDeleteBusy(false);
    setRemoteDeleteError(null);
    setNotice(null);
    api
      .listRemotes(repoId)
      .then((res) => {
        if (!cancelled) setRemotes(res.remotes);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setRemoteError(err instanceof Error ? err.message : 'Failed to load remotes');
        }
      })
      .finally(() => {
        if (!cancelled) setRemotesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoId]);

  const handleCheckout = async (shortName: string, create = false) => {
    setBusyBranch(shortName);
    setError(null);
    setNotice(null);
    try {
      await onCheckout(shortName, create);
      if (create) setNewBranch('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout failed');
    } finally {
      setBusyBranch(null);
    }
  };

  const handleAddRemote = async (e: FormEvent) => {
    e.preventDefault();
    const name = newRemoteName.trim();
    const url = newRemoteUrl.trim();
    if (!name || !url || busyRemote !== null) return;
    setBusyRemote('add');
    setRemoteError(null);
    try {
      const res = await api.addRemote(repoId, name, url);
      setRemotes(res.remotes);
      onStatusUpdated(res.status);
      setNewRemoteUrl('');
      onRefresh();
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : 'Failed to add remote');
    } finally {
      setBusyRemote(null);
    }
  };

  const handleSaveRemoteUrl = async (name: string) => {
    const url = editingUrl.trim();
    if (!url || busyRemote !== null) return;
    setBusyRemote(name);
    setRemoteError(null);
    try {
      const res = await api.setRemoteUrl(repoId, name, url);
      setRemotes(res.remotes);
      onStatusUpdated(res.status);
      setEditingName(null);
      setEditingUrl('');
      onRefresh();
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : 'Failed to update remote URL');
    } finally {
      setBusyRemote(null);
    }
  };

  const handleRemoveRemote = async (name: string) => {
    if (busyRemote !== null) return;
    setBusyRemote(name);
    setRemoteError(null);
    try {
      const res = await api.removeRemote(repoId, name);
      setRemotes(res.remotes);
      onStatusUpdated(res.status);
      setConfirmRemove(null);
      if (editingName === name) {
        setEditingName(null);
        setEditingUrl('');
      }
      onRefresh();
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : 'Failed to remove remote');
    } finally {
      setBusyRemote(null);
    }
  };

  const resetUpstreamEditor = () => {
    setUpstreamEditingBranch(null);
    setUpstreamSelection('');
  };

  const handleSetUpstream = async (branchName: string, upstreamOverride?: string) => {
    const upstream = upstreamOverride ?? upstreamSelection;
    if (!upstream || busyUpstream !== null) return;
    setBusyUpstream(branchName);
    setUpstreamError(null);
    setNotice(null);
    try {
      const res = await api.setBranchUpstream(repoId, branchName, upstream);
      onStatusUpdated(res.status);
      resetUpstreamEditor();
      onRefresh();
    } catch (err) {
      setUpstreamError(err instanceof Error ? err.message : 'Failed to set upstream');
    } finally {
      setBusyUpstream(null);
    }
  };

  const handleUnsetUpstream = async (branchName: string) => {
    if (busyUpstream !== null) return;
    setBusyUpstream(branchName);
    setUpstreamError(null);
    setNotice(null);
    try {
      const res = await api.unsetBranchUpstream(repoId, branchName);
      onStatusUpdated(res.status);
      if (upstreamEditingBranch === branchName) resetUpstreamEditor();
      onRefresh();
    } catch (err) {
      setUpstreamError(err instanceof Error ? err.message : 'Failed to unset upstream');
    } finally {
      setBusyUpstream(null);
    }
  };

  const handleCreateMain = async (upstream: string) => {
    if (!upstream || busyUpstream !== null) return;
    setBusyUpstream('__create-main__');
    setUpstreamError(null);
    try {
      const res = await api.trackBranch(repoId, 'main', upstream);
      onStatusUpdated(res.status);
      onRefresh();
    } catch (err) {
      setUpstreamError(err instanceof Error ? err.message : 'Failed to create main branch');
    } finally {
      setBusyUpstream(null);
    }
  };

  const handleDeleteBranch = async (branch: BranchItem, force: boolean) => {
    if (deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    setNotice(null);
    try {
      const res = await api.deleteBranch(repoId, branch.shortName, force);
      setDeleteTarget(null);
      setDeleteForceRequired(false);
      setNotice(`Deleted branch ${branch.shortName}`);
      onStatusUpdated(res.status);
      onRefresh();
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'BRANCH_NOT_MERGED') {
        setDeleteForceRequired(true);
      } else {
        setDeleteError(err instanceof Error ? err.message : 'Failed to delete branch');
      }
    } finally {
      setDeleteBusy(false);
    }
  };

  const closeDeleteDialog = () => {
    if (deleteBusy) return;
    setDeleteTarget(null);
    setDeleteError(null);
    setDeleteForceRequired(false);
  };

  const handleDeleteRemoteBranch = async (branch: BranchItem) => {
    if (remoteDeleteBusy) return;
    setRemoteDeleteBusy(true);
    setRemoteDeleteError(null);
    setNotice(null);
    try {
      const res = await api.deleteRemoteBranch(repoId, branch.shortName);
      setRemoteDeleteTarget(null);
      setNotice(`Deleted remote branch ${branch.shortName}`);
      onStatusUpdated(res.status);
      onRefresh();
    } catch (err) {
      setRemoteDeleteError(
        err instanceof Error ? err.message : 'Failed to delete remote branch',
      );
    } finally {
      setRemoteDeleteBusy(false);
    }
  };

  const closeRemoteDeleteDialog = () => {
    if (remoteDeleteBusy) return;
    setRemoteDeleteTarget(null);
    setRemoteDeleteError(null);
  };

  const branchActionsBusy =
    busyBranch !== null || busyUpstream !== null || busyRemote !== null || deleteBusy;

  const remoteControlsDisabled = busyRemote !== null;

  return (
    <div className="space-y-4 pb-24">
      {preferredRemoteMain && !localMain && (
        <div className="rounded-2xl border border-sky-500/40 bg-sky-500/5 p-4">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[#e6edf3]">
            <GitBranch className="h-4 w-4 shrink-0 text-sky-400" />
            Create main branch
          </h3>
          <p className="mt-1.5 text-xs leading-relaxed text-[#8b949e]">
            Local <code className="font-mono text-[#e6edf3]">main</code> doesn&apos;t exist. Create
            it from{' '}
            <span className="break-all font-mono text-sky-300">
              {preferredRemoteMain.shortName}
            </span>{' '}
            and track it. <code className="font-mono text-[#e6edf3]">main</code> is used by default
            — not <code className="font-mono text-[#e6edf3]">master</code>.
          </p>
          <button
            type="button"
            disabled={busyUpstream !== null}
            onClick={() => void handleCreateMain(preferredRemoteMain.shortName)}
            className="mt-3 inline-flex min-h-9 max-w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {busyUpstream === '__create-main__'
                ? 'Creating main...'
                : `Create main → ${preferredRemoteMain.shortName}`}
            </span>
          </button>
        </div>
      )}

      {preferredRemoteMain && localMain && !localMain.upstream && (
        <div className="rounded-2xl border border-sky-500/40 bg-sky-500/5 p-4">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[#e6edf3]">
            <Link2 className="h-4 w-4 shrink-0 text-sky-400" />
            Set main upstream
          </h3>
          <p className="mt-1.5 text-xs leading-relaxed text-[#8b949e]">
            Local <code className="font-mono text-[#e6edf3]">main</code> has no upstream. Track{' '}
            <span className="break-all font-mono text-sky-300">
              {preferredRemoteMain.shortName}
            </span>
            .
          </p>
          <button
            type="button"
            disabled={busyUpstream !== null}
            onClick={() => void handleSetUpstream('main', preferredRemoteMain.shortName)}
            className="mt-3 inline-flex min-h-9 max-w-full items-center justify-center gap-1.5 rounded-xl bg-sky-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
          >
            <Link2 className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {busyUpstream === 'main'
                ? 'Setting upstream...'
                : `Set upstream → ${preferredRemoteMain.shortName}`}
            </span>
          </button>
        </div>
      )}

      <div className="rounded-2xl border border-[#30363d] bg-[#161b22] p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[#e6edf3]">
            <Link2 className="h-4 w-4 text-sky-400" />
            Upstream Remotes
          </h3>
          {remotesLoading && <RefreshCw className="h-3.5 w-3.5 animate-spin text-[#8b949e]" />}
        </div>

        {remotes.length === 0 && !remotesLoading ? (
          <div className="rounded-xl border border-dashed border-[#30363d] bg-[#0d1117] p-3.5 text-xs text-[#8b949e]">
            No remote configured. Add your upstream repository URL to enable fetch, pull, push, and
            live verification.
          </div>
        ) : (
          <div className="space-y-2">
            {remotes.map((remote) => (
              <div
                key={remote.name}
                className="rounded-xl border border-[#30363d] bg-[#0d1117] p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-sm font-semibold text-[#e6edf3]">
                      {remote.name}
                    </div>
                    {editingName === remote.name ? (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <input
                          type="text"
                          value={editingUrl}
                          onChange={(e) => setEditingUrl(e.target.value)}
                          placeholder="https://github.com/user/repo.git"
                          className="min-w-0 flex-1 rounded-xl border border-[#30363d] bg-[#161b22] px-3 py-2 font-mono text-xs text-[#e6edf3] placeholder-[#484f58] focus:border-sky-500 focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={!editingUrl.trim() || remoteControlsDisabled}
                          onClick={() => void handleSaveRemoteUrl(remote.name)}
                          className="inline-flex min-h-9 items-center gap-1 rounded-xl bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                        >
                          <Check className="h-3.5 w-3.5" />
                          {busyRemote === remote.name ? 'Saving...' : 'Save'}
                        </button>
                        <button
                          type="button"
                          disabled={remoteControlsDisabled}
                          onClick={() => {
                            setEditingName(null);
                            setEditingUrl('');
                          }}
                          className="inline-flex min-h-9 items-center gap-1 rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs text-[#e6edf3] hover:bg-[#30363d] disabled:opacity-50"
                        >
                          <X className="h-3.5 w-3.5" />
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <>
                        <div
                          className="mt-0.5 truncate font-mono text-xs text-[#8b949e]"
                          title={remote.fetchUrl}
                        >
                          {remote.fetchUrl}
                        </div>
                        {remote.pushUrl !== remote.fetchUrl && (
                          <div
                            className="mt-0.5 truncate font-mono text-[11px] text-[#6e7681]"
                            title={remote.pushUrl}
                          >
                            push: {remote.pushUrl}
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {editingName === remote.name ? null : confirmRemove === remote.name ? (
                      <>
                        <button
                          type="button"
                          disabled={remoteControlsDisabled}
                          onClick={() => void handleRemoveRemote(remote.name)}
                          className="inline-flex min-h-9 items-center gap-1 rounded-xl border border-rose-500/40 bg-rose-500/15 px-2.5 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {busyRemote === remote.name ? 'Removing...' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          disabled={remoteControlsDisabled}
                          onClick={() => setConfirmRemove(null)}
                          className="inline-flex min-h-9 items-center rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs text-[#e6edf3] hover:bg-[#30363d] disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={remoteControlsDisabled}
                          onClick={() => {
                            setEditingName(remote.name);
                            setEditingUrl(remote.fetchUrl);
                            setConfirmRemove(null);
                          }}
                          className="inline-flex min-h-9 items-center gap-1 rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs text-[#e6edf3] hover:bg-[#30363d] disabled:opacity-50"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={remoteControlsDisabled}
                          onClick={() => {
                            setConfirmRemove(remote.name);
                            setEditingName(null);
                          }}
                          className="inline-flex min-h-9 items-center gap-1 rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs text-[#e6edf3] hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Remove
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <form onSubmit={(e) => void handleAddRemote(e)} className="mt-3 space-y-2">
          <div className="flex gap-2">
            <input
              type="text"
              value={newRemoteName}
              onChange={(e) => setNewRemoteName(e.target.value)}
              placeholder="origin"
              className="w-28 shrink-0 rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2 font-mono text-sm text-[#e6edf3] placeholder-[#484f58] focus:border-sky-500 focus:outline-none"
            />
            <input
              type="text"
              value={newRemoteUrl}
              onChange={(e) => setNewRemoteUrl(e.target.value)}
              placeholder="https://github.com/user/repo.git"
              className="min-w-0 flex-1 rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2 font-mono text-xs text-[#e6edf3] placeholder-[#484f58] focus:border-sky-500 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={!newRemoteName.trim() || !newRemoteUrl.trim() || remoteControlsDisabled}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            {busyRemote === 'add' ? 'Adding...' : 'Add Remote'}
          </button>
        </form>

        {remoteError && <p className="mt-2 text-xs text-rose-400">{remoteError}</p>}

        <p className="mt-2 text-[11px] leading-relaxed text-[#6e7681]">
          After adding a remote, push from History to set the current branch&apos;s upstream
          (`-u`).
        </p>
      </div>

      <div className="rounded-2xl border border-[#30363d] bg-[#161b22] p-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-[#e6edf3]">Create &amp; Switch Branch</h3>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs text-[#e6edf3] hover:bg-[#30363d] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (newBranch.trim()) void handleCheckout(newBranch.trim(), true);
          }}
          className="flex gap-2"
        >
          <input
            type="text"
            value={newBranch}
            onChange={(e) => setNewBranch(e.target.value)}
            placeholder="feature/new-branch"
            className="min-w-0 flex-1 rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2 text-sm text-[#e6edf3] placeholder-[#484f58] focus:border-sky-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!newBranch.trim() || busyBranch !== null}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            Create
          </button>
        </form>

        {error && <p className="mt-2 text-xs text-rose-400">{error}</p>}
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setFilter('local')}
          className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
            filter === 'local'
              ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
              : 'bg-[#161b22] text-[#8b949e] hover:text-[#e6edf3]'
          }`}
        >
          Local ({branches.filter((b) => !b.isRemote).length})
        </button>
        <button
          type="button"
          onClick={() => setFilter('remote')}
          className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
            filter === 'remote'
              ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
              : 'bg-[#161b22] text-[#8b949e] hover:text-[#e6edf3]'
          }`}
        >
          Remote Tracking ({branches.filter((b) => b.isRemote).length})
        </button>
      </div>

      {remoteBranchNames.length === 0 && (
        <div className="rounded-xl border border-dashed border-[#30363d] bg-[#0d1117] p-3 text-xs leading-relaxed text-[#8b949e]">
          No remote-tracking branches yet. Fetch from History to enable upstream selection.
        </div>
      )}

      {upstreamError && <p className="text-xs text-rose-400">{upstreamError}</p>}
      {notice && (
        <p role="status" className="text-xs text-emerald-400">
          {notice}
        </p>
      )}

      <div className="space-y-2">
        {filtered.map((branch) => (
          <div
            key={branch.name}
            className={`rounded-xl border ${
              branch.isCurrent
                ? 'border-emerald-500/40 bg-emerald-500/5'
                : 'border-[#30363d] bg-[#161b22]'
            }`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3 p-3.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <GitBranch
                    className={`h-4 w-4 shrink-0 ${
                      branch.isCurrent ? 'text-emerald-400' : 'text-[#8b949e]'
                    }`}
                  />
                  <span className="truncate font-mono text-sm font-semibold text-[#e6edf3]">
                    {branch.shortName}
                  </span>
                  {branch.isCurrent && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                      <Check className="h-3 w-3" /> Current
                    </span>
                  )}
                  {typeof branch.ahead === 'number' && branch.ahead > 0 && (
                    <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                      ↑ {branch.ahead} unpushed
                    </span>
                  )}
                  {typeof branch.behind === 'number' && branch.behind > 0 && (
                    <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-300">
                      ↓ {branch.behind} behind
                    </span>
                  )}
                </div>
                <div className="mt-1 truncate text-xs text-[#8b949e]">
                  <span className="font-mono text-[#6e7681]">{branch.lastCommitSha}</span> ·{' '}
                  {branch.lastCommitSubject || 'No commits'} · {branch.lastCommitDate}
                </div>
                {!branch.isRemote && (
                  <div className="mt-1.5">
                    {branch.upstream ? (
                      <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-300">
                        <Link2 className="h-3 w-3 shrink-0" />
                        <span className="truncate">Tracking {branch.upstream}</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                        No upstream
                      </span>
                    )}
                  </div>
                )}
              </div>

              {branch.isRemote && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={branchActionsBusy || remoteDeleteBusy}
                    aria-label={`Delete remote branch ${branch.shortName}`}
                    title="Delete remote branch"
                    onClick={() => {
                      setRemoteDeleteError(null);
                      setNotice(null);
                      setRemoteDeleteTarget(branch);
                    }}
                    className="inline-flex min-h-9 items-center gap-1 whitespace-nowrap rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs font-medium text-[#e6edf3] hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5 shrink-0" />
                    Delete
                  </button>
                </div>
              )}

              {!branch.isRemote && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busyUpstream !== null || remoteBranchNames.length === 0}
                    title={
                      remoteBranchNames.length === 0
                        ? 'No remote-tracking branches. Fetch from History first.'
                        : undefined
                    }
                    onClick={() => {
                      setUpstreamError(null);
                      if (upstreamEditingBranch === branch.shortName) {
                        resetUpstreamEditor();
                        return;
                      }
                      setUpstreamSelection(pickDefaultUpstream(branch.shortName));
                      setUpstreamEditingBranch(branch.shortName);
                    }}
                    className="inline-flex min-h-9 items-center gap-1 whitespace-nowrap rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs font-medium text-[#e6edf3] hover:bg-[#30363d] disabled:opacity-50"
                  >
                    <Link2 className="h-3.5 w-3.5 shrink-0" />
                    {busyUpstream === branch.shortName
                      ? 'Saving...'
                      : branch.upstream
                        ? 'Change'
                        : 'Set Upstream'}
                  </button>
                  {branch.upstream && (
                    <button
                      type="button"
                      disabled={busyUpstream !== null}
                      onClick={() => void handleUnsetUpstream(branch.shortName)}
                      className="inline-flex min-h-9 items-center gap-1 whitespace-nowrap rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs font-medium text-[#e6edf3] hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5 shrink-0" />
                      {busyUpstream === branch.shortName ? 'Removing...' : 'Unset'}
                    </button>
                  )}
                  {!branch.isCurrent && (
                    <button
                      type="button"
                      disabled={busyBranch !== null}
                      onClick={() => void handleCheckout(branch.shortName, false)}
                      className="inline-flex min-h-9 items-center whitespace-nowrap rounded-xl border border-[#30363d] bg-[#21262d] px-3 py-2 text-xs font-medium text-[#e6edf3] hover:bg-[#30363d] disabled:opacity-50"
                    >
                      {busyBranch === branch.shortName ? 'Switching...' : 'Checkout'}
                    </button>
                  )}
                  {!branch.isCurrent && (
                    <button
                      type="button"
                      disabled={branchActionsBusy}
                      aria-label={`Delete branch ${branch.shortName}`}
                      title="Delete local branch"
                      onClick={() => {
                        if (upstreamEditingBranch === branch.shortName) resetUpstreamEditor();
                        setDeleteError(null);
                        setDeleteForceRequired(false);
                        setNotice(null);
                        setDeleteTarget(branch);
                      }}
                      className="inline-flex min-h-9 items-center gap-1 whitespace-nowrap rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs font-medium text-[#e6edf3] hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5 shrink-0" />
                      Delete
                    </button>
                  )}
                </div>
              )}
            </div>

            {!branch.isRemote && upstreamEditingBranch === branch.shortName && (
              <div className="border-t border-[#30363d] p-3.5">
                <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-[#8b949e]">
                  Remote tracking branch
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={upstreamSelection}
                    onChange={(e) => setUpstreamSelection(e.target.value)}
                    aria-label={`Upstream for ${branch.shortName}`}
                    className="min-h-9 min-w-0 flex-1 rounded-xl border border-[#30363d] bg-[#0d1117] px-3 py-2 font-mono text-xs text-[#e6edf3] focus:border-sky-500 focus:outline-none"
                  >
                    {sortedRemoteBranchNames.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={!upstreamSelection || busyUpstream !== null}
                    onClick={() => void handleSetUpstream(branch.shortName)}
                    className="inline-flex min-h-9 items-center gap-1 rounded-xl bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5 shrink-0" />
                    {busyUpstream === branch.shortName ? 'Saving...' : 'Save'}
                  </button>
                  <button
                    type="button"
                    disabled={busyUpstream !== null}
                    onClick={resetUpstreamEditor}
                    className="inline-flex min-h-9 items-center gap-1 rounded-xl border border-[#30363d] bg-[#21262d] px-2.5 py-1.5 text-xs text-[#e6edf3] hover:bg-[#30363d] disabled:opacity-50"
                  >
                    <X className="h-3.5 w-3.5 shrink-0" />
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {deleteTarget && (
        <DeleteBranchDialog
          branch={deleteTarget}
          busy={deleteBusy}
          error={deleteError}
          forceRequired={deleteForceRequired}
          onClose={closeDeleteDialog}
          onConfirm={() => void handleDeleteBranch(deleteTarget, false)}
          onForceConfirm={() => void handleDeleteBranch(deleteTarget, true)}
        />
      )}

      {remoteDeleteTarget && (
        <DeleteRemoteBranchDialog
          branch={remoteDeleteTarget}
          busy={remoteDeleteBusy}
          error={remoteDeleteError}
          onClose={closeRemoteDeleteDialog}
          onConfirm={() => void handleDeleteRemoteBranch(remoteDeleteTarget)}
        />
      )}
    </div>
  );
}
