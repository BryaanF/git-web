import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { FileChangeStatus, RepoTreeFile } from '../../shared/types.ts';

const SEARCH_RESULT_LIMIT = 300;
const CHILD_RENDER_LIMIT = 400;
const ROOT_EXPLORER_KEY = '\0root';

const STATUS_MARK: Record<FileChangeStatus, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'A',
  conflicted: 'U',
  typechange: 'T',
};

const STATUS_TEXT_CLASS: Record<FileChangeStatus, string> = {
  modified: 'text-amber-300',
  added: 'text-emerald-300',
  untracked: 'text-emerald-300',
  deleted: 'text-rose-300',
  renamed: 'text-sky-300',
  copied: 'text-sky-300',
  conflicted: 'text-red-300',
  typechange: 'text-zinc-300',
};

const STATUS_MARK_CLASS: Record<FileChangeStatus, string> = {
  modified: 'text-amber-300',
  added: 'text-emerald-300',
  untracked: 'text-emerald-300',
  deleted: 'text-rose-300',
  renamed: 'text-sky-300',
  copied: 'text-sky-300',
  conflicted: 'text-red-300',
  typechange: 'text-zinc-300',
};

interface TreeNode {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  children: TreeNode[];
  modifiedCount: number;
  addedCount: number;
  deletedCount: number;
  fileCount: number;
  file?: RepoTreeFile;
}

function isAddedStatus(status: RepoTreeFile['status']): boolean {
  return status === 'added' || status === 'untracked' || status === 'copied';
}

function aggregateChangeCounts(node: TreeNode): void {
  if (node.kind === 'file') {
    const status = node.file?.status ?? 'unchanged';
    node.fileCount = 1;
    node.deletedCount = status === 'deleted' ? 1 : 0;
    node.modifiedCount =
      status !== 'unchanged' && status !== 'deleted' && !isAddedStatus(status) ? 1 : 0;
    node.addedCount = isAddedStatus(status) ? 1 : 0;
    return;
  }

  let modifiedCount = 0;
  let addedCount = 0;
  let deletedCount = 0;
  let fileCount = 0;
  for (const child of node.children) {
    aggregateChangeCounts(child);
    modifiedCount += child.modifiedCount;
    addedCount += child.addedCount;
    deletedCount += child.deletedCount;
    fileCount += child.fileCount;
  }
  node.modifiedCount = modifiedCount;
  node.addedCount = addedCount;
  node.deletedCount = deletedCount;
  node.fileCount = fileCount;
}

function sortNodes(nodes: TreeNode[]): void {
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
  });
  for (const node of nodes) {
    if (node.children.length > 0) sortNodes(node.children);
  }
}

function buildTree(files: RepoTreeFile[]): TreeNode[] {
  const root: TreeNode = {
    name: '',
    path: '',
    kind: 'dir',
    children: [],
    modifiedCount: 0,
    addedCount: 0,
    deletedCount: 0,
    fileCount: 0,
  };
  const directories = new Map<string, TreeNode>();

  for (const file of files) {
    const parts = file.path.split('/');
    let parent = root;
    let currentPath = '';

    for (let index = 0; index < parts.length - 1; index += 1) {
      currentPath = currentPath ? `${currentPath}/${parts[index]}` : parts[index];
      let directory = directories.get(currentPath);
      if (!directory) {
        directory = {
          name: parts[index],
          path: currentPath,
          kind: 'dir',
          children: [],
          modifiedCount: 0,
          addedCount: 0,
          deletedCount: 0,
          fileCount: 0,
        };
        directories.set(currentPath, directory);
        parent.children.push(directory);
      }
      parent = directory;
    }

    parent.children.push({
      name: parts[parts.length - 1],
      path: file.path,
      kind: 'file',
      children: [],
      modifiedCount: 0,
      addedCount: 0,
      deletedCount: 0,
      fileCount: 0,
      file,
    });
  }

  aggregateChangeCounts(root);
  sortNodes(root.children);
  return root.children;
}

function ancestorsOf(filePath: string): string[] {
  const parts = filePath.split('/');
  const ancestors: string[] = [];
  let current = '';
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = current ? `${current}/${parts[index]}` : parts[index];
    ancestors.push(current);
  }
  return ancestors;
}

function fileIcon(filePath: string) {
  if (/\.(?:[cm]?[jt]sx?|php|py|rb|go|rs|java|cs|cpp|c|h|css|scss|html|vue|svelte|json|ya?ml|xml|sql|sh|bash|ps1)$/i.test(filePath)) {
    return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-400/80" />;
  }
  return <FileText className="h-3.5 w-3.5 shrink-0 text-[#8b949e]" />;
}

function FileStatusMark({ status }: { status: FileChangeStatus | 'unchanged' }) {
  if (status === 'unchanged') return null;
  return (
    <span
      title={status === 'untracked' ? 'New file (untracked until staged)' : status}
      className={`ml-auto shrink-0 font-mono text-[10px] font-semibold ${STATUS_MARK_CLASS[status]}`}
    >
      {STATUS_MARK[status]}
    </span>
  );
}

function FolderChangeMark({
  modifiedCount,
  addedCount,
  deletedCount,
}: {
  modifiedCount: number;
  addedCount: number;
  deletedCount: number;
}) {
  const total = modifiedCount + addedCount + deletedCount;
  if (total === 0) return null;

  const details = [
    modifiedCount > 0 ? `${modifiedCount} modified` : '',
    addedCount > 0 ? `${addedCount} added` : '',
    deletedCount > 0 ? `${deletedCount} deleted` : '',
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <span
      title={`${details} inside`}
      className="ml-auto flex shrink-0 items-center gap-0.5 pl-2 text-[#8b949e]"
    >
      {modifiedCount > 0 && <span className="h-1.5 w-1.5 rounded-full bg-amber-400/75" />}
      {addedCount > 0 && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400/75" />}
      {deletedCount > 0 && <span className="h-1.5 w-1.5 rounded-full bg-rose-400/75" />}
      <span className="font-mono text-[9px] tabular-nums">{total}</span>
    </span>
  );
}

interface CodeExplorerProps {
  files: RepoTreeFile[];
  selectedPath: string | null;
  searchQuery: string;
  onSelect: (path: string) => void;
}

export function CodeExplorer({ files, selectedPath, searchQuery, onSelect }: CodeExplorerProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [childLimits, setChildLimits] = useState<Map<string, number>>(() => new Map());

  const treeNodes = useMemo(() => buildTree(files), [files]);

  const searchResults = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return [];
    return files.filter((file) => file.path.toLowerCase().includes(needle));
  }, [files, searchQuery]);

  const hasSearch = searchQuery.trim().length > 0;

  useEffect(() => {
    if (!selectedPath || hasSearch) return;
    const ancestors = ancestorsOf(selectedPath);
    if (ancestors.length === 0) return;
    setExpanded((current) => {
      if (ancestors.every((ancestor) => current.has(ancestor))) return current;
      const next = new Set(current);
      for (const ancestor of ancestors) next.add(ancestor);
      return next;
    });
  }, [selectedPath, hasSearch]);

  const toggleDirectory = (path: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };

  const renderChildren = (children: TreeNode[], depth: number, parentPath: string) => {
    const limit = childLimits.get(parentPath) ?? CHILD_RENDER_LIMIT;
    const visible = children.slice(0, limit);
    const remaining = children.length - visible.length;
    return (
      <>
        {visible.map((child) => renderNode(child, depth))}
        {remaining > 0 && (
          <button
            type="button"
            onClick={() =>
              setChildLimits((current) => {
                const next = new Map(current);
                next.set(parentPath, limit + CHILD_RENDER_LIMIT);
                return next;
              })
            }
            className="flex h-[22px] w-full items-center text-left text-[11px] text-sky-400 hover:bg-[#2a2d2e]"
            style={{ paddingLeft: 8 + depth * 12 }}
          >
            Show {Math.min(CHILD_RENDER_LIMIT, remaining)} more...
          </button>
        )}
      </>
    );
  };

  const renderNode = (node: TreeNode, depth: number) => {
    const paddingLeft = 8 + depth * 12;

    if (node.kind === 'dir') {
      const isExpanded = expanded.has(node.path);
      const isDeletedFolder = node.deletedCount > 0 && node.deletedCount === node.fileCount;
      return (
        <div key={node.path}>
          <button
            type="button"
            onClick={() => toggleDirectory(node.path)}
            className="group flex h-[22px] w-full items-center gap-1 pr-2 text-left text-[12px] text-[#cccccc] hover:bg-[#2a2d2e]"
            style={{ paddingLeft }}
            aria-expanded={isExpanded}
          >
            {isExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#8b949e]" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#8b949e]" />
            )}
            {isExpanded ? (
              <FolderOpen
                className={`h-3.5 w-3.5 shrink-0 ${
                  isDeletedFolder ? 'text-rose-400/80' : 'text-[#dcb67a]'
                }`}
              />
            ) : (
              <Folder
                className={`h-3.5 w-3.5 shrink-0 ${
                  isDeletedFolder ? 'text-rose-400/80' : 'text-[#dcb67a]'
                }`}
              />
            )}
            <span className={`truncate${isDeletedFolder ? ' text-rose-300' : ''}`}>
              {node.name}
            </span>
            <FolderChangeMark
              modifiedCount={node.modifiedCount}
              deletedCount={node.deletedCount}
              addedCount={node.addedCount}
            />
          </button>
          {isExpanded && renderChildren(node.children, depth + 1, node.path)}
        </div>
      );
    }

    const file = node.file;
    if (!file) return null;
    const selected = node.path === selectedPath;
    const statusClass =
      file.status === 'unchanged' ? 'text-[#cccccc]' : STATUS_TEXT_CLASS[file.status];

    return (
      <button
        key={node.path}
        type="button"
        onClick={() => onSelect(node.path)}
        className={`flex h-[22px] w-full items-center gap-1 pr-2 text-left text-[12px] ${
          selected ? 'bg-[#094771] text-white' : `hover:bg-[#2a2d2e] ${statusClass}`
        }`}
        style={{ paddingLeft }}
        title={file.path}
      >
        {fileIcon(file.path)}
        <span className="truncate">{node.name}</span>
        <FileStatusMark status={file.status} />
      </button>
    );
  };

  if (hasSearch) {
    const visibleResults = searchResults.slice(0, SEARCH_RESULT_LIMIT);
    return (
      <div className="py-1">
        {searchResults.length === 0 ? (
          <p className="px-3 py-3 text-[11px] text-[#8b949e]">No files match this search.</p>
        ) : (
          <>
            {visibleResults.map((file) => {
              const slash = file.path.lastIndexOf('/');
              const name = slash >= 0 ? file.path.slice(slash + 1) : file.path;
              const parent = slash >= 0 ? file.path.slice(0, slash) : 'repository root';
              const selected = file.path === selectedPath;
              const statusClass =
                file.status === 'unchanged' ? 'text-[#cccccc]' : STATUS_TEXT_CLASS[file.status];
              return (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => onSelect(file.path)}
                  className={`flex w-full items-start gap-1.5 px-3 py-1.5 text-left hover:bg-[#2a2d2e] ${
                    selected ? 'bg-[#094771]' : ''
                  }`}
                  title={file.path}
                >
                  {fileIcon(file.path)}
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-[12px] ${selected ? 'text-white' : statusClass}`}>
                      {name}
                    </span>
                    <span className="block truncate text-[10px] text-[#7d8590]">{parent}</span>
                  </span>
                  <FileStatusMark status={file.status} />
                </button>
              );
            })}
            {searchResults.length > SEARCH_RESULT_LIMIT && (
              <p className="px-3 py-2 text-[10px] text-[#8b949e]">
                Showing {SEARCH_RESULT_LIMIT} of {searchResults.length} matches. Refine the search
                to narrow the list.
              </p>
            )}
          </>
        )}
      </div>
    );
  }

  if (treeNodes.length === 0) {
    return <p className="px-3 py-3 text-[11px] text-[#8b949e]">No files match this filter.</p>;
  }

  return <div className="py-1">{renderChildren(treeNodes, 0, ROOT_EXPLORER_KEY)}</div>;
}
