export interface FileTreeItem {
  id: string;
  name: string;
  type: 'folder' | 'markdown' | 'mermaid' | 'svg' | 'html' | 'json' | 'table';
  path: string;
  children?: FileTreeItem[];
}

export interface FileStats {
  size: number;
  modified: string;
  path: string;
}

// A file type the viewer can open (every tree item type except folders).
export type ViewableFileType = Exclude<FileTreeItem['type'], 'folder'>;

export type FileType = ViewableFileType | null;

export interface AppState {
  currentDirectory: string | null;
  selectedFile: string | null;
  sidebarOpen: boolean;
  sidebarWidth: number;
  zoom: number;
  theme: 'light' | 'dark' | 'system';
  expandedFolders: Record<string, boolean>;
}

// A folder open as a tab, with its own tree and open file.
export interface Workspace {
  dirPath: string;
  treeItems: FileTreeItem[];
  selectedFile: string | null;
  fileType: FileType;
  // Content shown in the viewer; differs from savedContent while there are
  // unsaved edits (PII anonymization).
  content: string | null;
  // Content as last read from / written to disk.
  savedContent: string | null;
  error: string | null;
  stats: { size: number; modified: string } | null;
  // Set when the open file was opened from search results: its viewer starts
  // with this search.
  openSearch: { id: number; text: string } | null;
}

// A tab with the results of searching all files of an open folder.
export interface SearchTab {
  id: number;
  dirPath: string;
  text: string;
  // Increased to search again.
  run: number;
}

export function isDirty(ws: Pick<Workspace, 'content' | 'savedContent'> | null | undefined): boolean {
  return !!ws && ws.content !== null && ws.savedContent !== null && ws.content !== ws.savedContent;
}
