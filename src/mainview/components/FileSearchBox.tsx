import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { baseName } from '@/lib/paths';
import { FOCUS_SEARCH_EVENT } from './SearchBar';

// Fired on window by the Cmd+Shift+F / Ctrl+Shift+F shortcut.
export const FOCUS_FILE_SEARCH_EVENT = 'focusFileSearch';

interface FileSearchBoxProps {
  activeDir: string | null;
  searchTabActive: boolean;
  onSearch: (text: string) => void;
}

// Title bar field: Enter searches every supported file of the active folder and
// shows the matches in a new tab.
export function FileSearchBox({ activeDir, searchTabActive, onSearch }: FileSearchBoxProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');

  useEffect(() => {
    const focus = () => {
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener(FOCUS_FILE_SEARCH_EVENT, focus);
    // A results tab has no search field of its own, so Cmd+F comes here too.
    if (searchTabActive) window.addEventListener(FOCUS_SEARCH_EVENT, focus);
    return () => {
      window.removeEventListener(FOCUS_FILE_SEARCH_EVENT, focus);
      window.removeEventListener(FOCUS_SEARCH_EVENT, focus);
    };
  }, [searchTabActive]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Enter that only confirms an input method's composition isn't a search.
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (text.trim()) onSearch(text);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setText('');
      inputRef.current?.blur();
    }
  };

  return (
    <div
      className={cn(
        'flex h-6 w-56 flex-shrink-0 items-center gap-1.5 rounded-md border bg-background px-2',
        'focus-within:ring-1 focus-within:ring-ring',
        !activeDir && 'opacity-50'
      )}
    >
      <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <input
        ref={inputRef}
        type="text"
        value={text}
        disabled={!activeDir}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="Search all files"
        aria-label="Search all files"
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
        title={activeDir ? `Search all files in ${baseName(activeDir)}: type and press Enter (Cmd+Shift+F / Ctrl+Shift+F)` : undefined}
      />
      {text && (
        <button
          type="button"
          onClick={() => {
            setText('');
            inputRef.current?.focus();
          }}
          className="shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
          title="Clear (Esc)"
          aria-label="Clear search text"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
