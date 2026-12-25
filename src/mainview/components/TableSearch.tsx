import { useContext, useEffect, useRef, useState } from 'react';
import { CaseSensitive, ChevronDown, ChevronUp, Regex, Search, WholeWord, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { TableSearch as Search_ } from '../../shared/table';
import { FOCUS_SEARCH_EVENT, InitialSearchContext } from './SearchBar';

interface TableSearchProps {
  onChange: (search: Search_ | null) => void;
  // Matching cells among the loaded rows, and the current one (-1: none yet).
  matches: number;
  current: number;
  // Rows found in the whole file, or null while there's no search result.
  foundRows: number | null;
  error: string | null;
  onStep: (delta: 1 | -1) => void;
}

const TOGGLES = [
  { key: 'matchCase', icon: CaseSensitive, title: 'Match case' },
  { key: 'wholeWord', icon: WholeWord, title: 'Match whole word' },
  { key: 'regex', icon: Regex, title: 'Use regular expression' },
] as const;

// Toolbar search field for tables: searches the whole file (in the bun
// process); the table then lists the matching rows.
export function TableSearch({ onChange, matches, current, foundRows, error, onStep }: TableSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(useContext(InitialSearchContext));
  const [flags, setFlags] = useState({ matchCase: false, wholeWord: false, regex: false });

  useEffect(() => {
    const t = setTimeout(() => onChange(text ? { text, ...flags } : null), text ? 250 : 0);
    return () => clearTimeout(t);
  }, [text, flags, onChange]);

  useEffect(() => {
    const focus = () => {
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener(FOCUS_SEARCH_EVENT, focus);
    return () => window.removeEventListener(FOCUS_SEARCH_EVENT, focus);
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onStep(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setText('');
      inputRef.current?.blur();
    }
  };

  const failed = !!text && (!!error || foundRows === 0);

  return (
    <div className="ml-auto flex items-center gap-1">
      <div
        className={cn(
          'flex h-8 items-center gap-1 rounded-md border bg-background px-2',
          'focus-within:ring-1 focus-within:ring-ring',
          failed && 'border-destructive/60'
        )}
      >
        <Search className="mr-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <input
          ref={inputRef}
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search all rows"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          className="w-44 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          title="Search the whole file (Cmd+F / Ctrl+F)"
        />
        {text && (
          <>
            {error ? (
              <span className="max-w-48 truncate text-xs text-destructive" title={error}>
                {error}
              </span>
            ) : (
              foundRows !== null && (
                <span
                  className="shrink-0 text-xs tabular-nums text-muted-foreground"
                  title={`Match ${current + 1} of ${matches} in the rows loaded so far`}
                >
                  {current + 1}/{matches}
                </span>
              )
            )}
            <button
              type="button"
              onClick={() => setText('')}
              className="shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
              title="Clear (Esc)"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </>
        )}
        {TOGGLES.map(({ key, icon: Icon, title }) => (
          <button
            key={key}
            type="button"
            title={title}
            aria-label={title}
            aria-pressed={flags[key]}
            onClick={() => setFlags((f) => ({ ...f, [key]: !f[key] }))}
            className={cn(
              'shrink-0 rounded-sm p-0.5 hover:text-foreground',
              flags[key] ? 'bg-primary text-primary-foreground hover:text-primary-foreground' : 'text-muted-foreground'
            )}
          >
            <Icon className="h-4 w-4" />
          </button>
        ))}
      </div>
      <Button variant="outline" size="icon" className="h-8 w-8" onClick={() => onStep(-1)} disabled={!matches} title="Previous Match (Shift+Enter)">
        <ChevronUp className="h-4 w-4" />
      </Button>
      <Button variant="outline" size="icon" className="h-8 w-8" onClick={() => onStep(1)} disabled={!matches} title="Next Match (Enter)">
        <ChevronDown className="h-4 w-4" />
      </Button>
    </div>
  );
}
