import { MarkdownViewer } from './MarkdownViewer';
import { MermaidViewer } from './MermaidViewer';
import { SvgViewer } from './SvgViewer';
import { HtmlViewer } from './HtmlViewer';
import { JsonViewer } from './JsonViewer';
import { TableViewer } from './TableViewer';
import { InitialSearchContext } from './SearchBar';
import type { FileType, Workspace } from '@/types';
import { FileText, AlertCircle, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface ViewerProps {
  filePath: string | null;
  fileType: FileType;
  content: string | null;
  // Size and modification time of the open file; tables reload when it changes.
  fileVersion: string | null;
  error: string | null;
  // Search to start the viewer with (file opened from search results).
  openSearch: Workspace['openSearch'];
  zoom: number;
  onZoomChange: (zoom: number) => void;
  tocOpen: boolean;
  onRefresh: () => void;
  refreshing: boolean;
  // Editing (PII anonymization): replace the content, then save or discard.
  onEdit: (content: string) => void;
  dirty: boolean;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
}

// Strip shown above the viewer while the open file has unsaved changes.
function UnsavedBar({ saving, onSave, onDiscard }: { saving: boolean; onSave: () => void; onDiscard: () => void }) {
  return (
    <div className="flex items-center gap-2 border-b bg-amber-50 px-4 py-1.5 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
      <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
      <span className="font-medium">Unsaved changes</span>
      <span className="text-xs opacity-75">Auto-refresh is paused for this file until you save or discard.</span>
      <div className="ml-auto flex items-center gap-1.5">
        <Button variant="outline" size="sm" className="h-7 px-2.5 text-xs" onClick={onDiscard} disabled={saving}>
          Discard
        </Button>
        <Button size="sm" className="h-7 gap-1.5 px-2.5 text-xs" onClick={onSave} disabled={saving} title="Save (Cmd+S / Ctrl+S)">
          <Save className="h-3.5 w-3.5" />
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </div>
  );
}

export function Viewer(props: ViewerProps) {
  const { dirty, saving, onSave, onDiscard } = props;
  return (
    <div className="flex h-full flex-col">
      {dirty && <UnsavedBar saving={saving} onSave={onSave} onDiscard={onDiscard} />}
      <div className="min-h-0 flex-1">
        <InitialSearchContext.Provider value={props.openSearch?.text ?? ''}>
          <ViewerBody {...props} />
        </InitialSearchContext.Provider>
      </div>
    </div>
  );
}

function ViewerBody({ filePath, fileType, content, fileVersion, error, openSearch, zoom, onZoomChange, tocOpen, onRefresh, refreshing, onEdit }: ViewerProps) {
  // A new key remounts the viewer: for another file, or a search to start with.
  const viewerKey = openSearch ? `${filePath}#${openSearch.id}` : filePath;

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center">
        <AlertCircle className="h-16 w-16 text-destructive" />
        <div>
          <h2 className="text-lg font-semibold">Error Loading File</h2>
          <p className="mt-2 text-muted-foreground">{error}</p>
        </div>
      </div>
    );
  }

  // Tables read their rows themselves, a page at a time.
  if (filePath && fileType === 'table') {
    return (
      <div key={viewerKey} className="h-full">
        {fileVersion !== null && (
          <TableViewer
            filePath={filePath}
            fileVersion={fileVersion}
            zoom={zoom}
            onZoomChange={onZoomChange}
            onRefresh={onRefresh}
            refreshing={refreshing}
          />
        )}
      </div>
    );
  }

  if (!filePath || !content) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 text-muted-foreground">
        <FileText className="h-24 w-24 opacity-20" />
        <div className="text-center">
          <h2 className="text-lg font-medium">No File Selected</h2>
          <p className="mt-1 text-sm">Select a Markdown, Mermaid, SVG, HTML, JSON, CSV, or Parquet file from the sidebar to view its content</p>
        </div>
      </div>
    );
  }

  if (fileType === 'mermaid') {
    return (
      <div key={viewerKey} className="h-full">
        <MermaidViewer content={content} onRefresh={onRefresh} refreshing={refreshing} onEdit={onEdit} />
      </div>
    );
  }

  if (fileType === 'svg') {
    return (
      <div key={viewerKey} className="h-full">
        <SvgViewer content={content} onRefresh={onRefresh} refreshing={refreshing} onEdit={onEdit} />
      </div>
    );
  }

  if (fileType === 'html') {
    return (
      <div key={viewerKey} className="h-full">
        <HtmlViewer content={content} onRefresh={onRefresh} refreshing={refreshing} onEdit={onEdit} />
      </div>
    );
  }

  if (fileType === 'json') {
    return (
      <div key={viewerKey} className="h-full">
        <JsonViewer
          content={content}
          zoom={zoom}
          onZoomChange={onZoomChange}
          onRefresh={onRefresh}
          refreshing={refreshing}
          onEdit={onEdit}
        />
      </div>
    );
  }

  return (
    <div key={viewerKey} className="h-full">
      <MarkdownViewer
        content={content}
        filePath={filePath}
        zoom={zoom}
        onZoomChange={onZoomChange}
        tocOpen={tocOpen}
        onRefresh={onRefresh}
        refreshing={refreshing}
        onEdit={onEdit}
      />
    </div>
  );
}
