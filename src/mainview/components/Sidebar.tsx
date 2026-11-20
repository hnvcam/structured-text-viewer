import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { FolderAction, TreeView } from './TreeView';
import { ChevronRight, FolderOpen, HardDrive, RefreshCw } from 'lucide-react';
import { FileTreeItem, ViewableFileType, Workspace } from '@/types';
import { cn } from '@/lib/utils';
import { baseName, isWithin, pathKey, samePath } from '@/lib/paths';
import { useMemo, useRef, useState } from 'react';

// Split a tab's tree into the visible tree (hidden folders removed) and the
// hidden folders themselves, each as a root labelled with its path relative to
// the tab's folder. A hidden folder not yet scanned (or since deleted) still
// gets a root, so it can always be unhidden.
function splitHidden(
  dirPath: string,
  tree: FileTreeItem[],
  hiddenFolders: string[]
): { visible: FileTreeItem[]; hidden: FileTreeItem[] } {
  const hiddenHere = hiddenFolders.filter((p) => isWithin(p, dirPath) && !samePath(p, dirPath));
  if (hiddenHere.length === 0) return { visible: tree, hidden: [] };
  const hiddenKeys = new Set(hiddenHere.map(pathKey));

  const found = new Map<string, FileTreeItem>();
  const strip = (items: FileTreeItem[]): FileTreeItem[] =>
    items.flatMap((item) => {
      const key = pathKey(item.path);
      const next = item.children && item.children.length > 0 ? { ...item, children: strip(item.children) } : item;
      if (hiddenKeys.has(key)) {
        found.set(key, next);
        return [];
      }
      return [next];
    });
  const visible = strip(tree);

  const base = dirPath.replace(/[\\/]+$/, '');
  const hidden = hiddenHere
    .map((p) => {
      const rel = p.slice(base.length).replace(/^[\\/]+/, '').replace(/\\/g, '/') || baseName(p);
      const node = found.get(pathKey(p)) ?? { id: p, name: baseName(p), type: 'folder' as const, path: p, children: [] };
      return { ...node, name: rel };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return { visible, hidden };
}

interface SidebarProps {
  isOpen: boolean;
  width: number;
  workspaces: Workspace[];
  activeDir: string | null;
  expandedState: Record<string, boolean>;
  hiddenFolders: string[];
  onHideFolder: (folderPath: string) => void;
  onUnhideFolder: (folderPath: string) => void;
  onBrowse: () => void;
  onRefresh: () => void;
  onSelectFile: (dirPath: string, path: string, type: ViewableFileType) => void;
  onResize: (width: number) => void;
  onExpandStateChange: (state: Record<string, boolean>) => void;
}

export function Sidebar({
  isOpen,
  width,
  workspaces,
  activeDir,
  expandedState,
  hiddenFolders,
  onHideFolder,
  onUnhideFolder,
  onBrowse,
  onRefresh,
  onSelectFile,
  onResize,
  onExpandStateChange,
}: SidebarProps) {
  // The hidden section starts collapsed every time the app opens.
  const [hiddenOpen, setHiddenOpen] = useState(false);

  // Recompute a tab's split only when its tree or the hidden list changes, so
  // unrelated updates (e.g. loading a file) don't hand the trees new data.
  const splitCache = useRef(new Map<string, { tree: FileTreeItem[]; hidden: string[]; result: ReturnType<typeof splitHidden> }>());
  const split = useMemo(() => {
    const next = new Map<string, { tree: FileTreeItem[]; hidden: string[]; result: ReturnType<typeof splitHidden> }>();
    for (const ws of workspaces) {
      const cached = splitCache.current.get(ws.dirPath);
      next.set(
        ws.dirPath,
        cached && cached.tree === ws.treeItems && cached.hidden === hiddenFolders
          ? cached
          : { tree: ws.treeItems, hidden: hiddenFolders, result: splitHidden(ws.dirPath, ws.treeItems, hiddenFolders) }
      );
    }
    splitCache.current = next;
    return new Map([...next].map(([dir, entry]) => [dir, entry.result]));
  }, [workspaces, hiddenFolders]);
  const activeHidden = (activeDir && split.get(activeDir)?.hidden) || [];

  const hideAction = useMemo<FolderAction>(() => ({ kind: 'hide', onAction: onHideFolder }), [onHideFolder]);
  const unhideAction = useMemo<FolderAction>(
    () => ({ kind: 'unhide', rootsOnly: true, onAction: onUnhideFolder }),
    [onUnhideFolder]
  );

  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const newWidth = Math.max(200, Math.min(500, startWidth + moveEvent.clientX - startX));
      onResize(newWidth);
    };

    const handleMouseUp = () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  };

  if (!isOpen) {
    return null;
  }

  const currentDirectory = activeDir;

  return (
    <div
      className="relative flex h-full flex-col border-r bg-card"
      style={{ width: `${width}px`, minWidth: `${width}px` }}
    >
      {/* Resize handle */}
      <div
        className="absolute right-0 top-0 h-full w-1 cursor-col-resize hover:bg-accent"
        onMouseDown={handleMouseDown}
      />

      {/* Sidebar header */}
      <div className="flex h-10 flex-shrink-0 items-center justify-between border-b px-3">
        <div
          className="flex-1 truncate text-xs text-muted-foreground"
          title={currentDirectory || undefined}
        >
          {currentDirectory || 'No directory selected'}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 flex-shrink-0"
          onClick={(e) => {
            e.stopPropagation();
            onRefresh();
          }}
          title="Refresh Directory"
          disabled={!currentDirectory}
        >
          <RefreshCw className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 flex-shrink-0"
          onClick={(e) => {
            e.stopPropagation();
            onBrowse();
          }}
          title="Open Folder in New Tab (Ctrl+O)"
        >
          <FolderOpen className="h-4 w-4" />
        </Button>
      </div>

      {/* Tree view */}
      <div className="flex-1 overflow-hidden flex flex-row">
        <ScrollArea className="flex-1 min-h-0 flex flex-row">
          {/* Every tab's tree stays mounted (inactive ones hidden) so expansion
              and scroll position survive switching tabs. */}
          {workspaces.map((ws) => {
            const visible = split.get(ws.dirPath)?.visible ?? ws.treeItems;
            return (
            <div key={ws.dirPath} className={cn(ws.dirPath === activeDir ? 'contents' : 'hidden')}>
              {visible.length > 0 ? (
                <TreeView
                  items={visible}
                  selectedFile={ws.selectedFile}
                  onSelectFile={(path, type) => onSelectFile(ws.dirPath, path, type)}
                  expandedState={expandedState}
                  onExpandStateChange={onExpandStateChange}
                  folderAction={hideAction}
                />
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground">
                  <HardDrive className="h-8 w-8 opacity-50" />
                  <p className="text-sm">No supported files found</p>
                </div>
              )}
            </div>
            );
          })}
          {!currentDirectory && (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground">
              <HardDrive className="h-8 w-8 opacity-50" />
              <p className="text-sm">Select a directory to browse</p>
              <Button
                variant="outline"
                size="sm"
                onClick={(e) => {
                  e.stopPropagation();
                  onBrowse();
                }}
              >
                Browse...
              </Button>
            </div>
          )}
        </ScrollArea>
      </div>

      {/* Hidden folders — collapsed by default */}
      {activeDir && activeHidden.length > 0 && (
        <div className={cn('flex flex-shrink-0 flex-col border-t', hiddenOpen && 'h-[40%] min-h-[140px]')}>
          <button
            type="button"
            className="flex h-8 flex-shrink-0 items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => setHiddenOpen((v) => !v)}
            title={hiddenOpen ? 'Collapse hidden folders' : 'Show hidden folders'}
          >
            <ChevronRight className={cn('h-3 w-3 transition-transform', hiddenOpen && 'rotate-90')} />
            <span>Hidden</span>
            <span className="ml-auto rounded bg-muted px-1.5 text-[10px] leading-4">{activeHidden.length}</span>
          </button>
          {hiddenOpen && (
            <div className="flex min-h-0 flex-1 flex-col border-t">
              {workspaces.map((ws) => {
                const hidden = split.get(ws.dirPath)?.hidden ?? [];
                if (ws.dirPath !== activeDir || hidden.length === 0) return null;
                return (
                  <TreeView
                    key={ws.dirPath}
                    items={hidden}
                    selectedFile={ws.selectedFile}
                    onSelectFile={(path, type) => onSelectFile(ws.dirPath, path, type)}
                    expandedState={expandedState}
                    onExpandStateChange={onExpandStateChange}
                    folderAction={unhideAction}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
