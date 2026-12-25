import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, ChevronDown, ChevronUp, Loader2, RefreshCw, SearchX } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useFileSearch } from '@/hooks/useFileSearch';
import { baseName, isWithin, samePath } from '@/lib/paths';
import { cn } from '@/lib/utils';
import type { SearchTab, ViewableFileType } from '@/types';
import { rpc } from '../rpcClient';
import { SEARCH_PAGE_SIZE, type SearchHit, type SearchSnippet } from '../../shared/fileSearch';
import { searchRegExp } from '../../shared/table';
import { FileIcon } from './TreeView';

const SKIP_HIDDEN_KEY = 'searchSkipsHiddenFolders';

const count = (n: number, one: string, many = `${one}s`, atLeast = false) =>
  `${n.toLocaleString()}${atLeast ? '+' : ''} ${n === 1 ? one : many}`;

// `text` with every match marked; the one at `current` stands out.
function markMatches(text: string, re: RegExp, current: { start: number; end: number } | null): ReactNode {
  const out: ReactNode[] = [];
  let from = 0;
  const mark = (start: number, end: number, isCurrent: boolean) => {
    if (start > from) out.push(text.slice(from, start));
    out.push(
      <mark
        key={start}
        data-current={isCurrent || undefined}
        className={cn('rounded-sm', isCurrent ? 'bg-orange-500 text-white' : 'bg-yellow-400/45 text-inherit')}
      >
        {text.slice(start, end)}
      </mark>
    );
    from = end;
  };
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const [start, end] = [m.index, m.index + m[0].length];
    mark(start, end, start === current?.start);
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

function Snippet({ snippet, re }: { snippet: SearchSnippet; re: RegExp }) {
  const digits = String(snippet.lines[snippet.lines.length - 1].number).length;

  // Long lines: scroll sideways only if the match would be out of sight.
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const match = el?.querySelector('[data-current]');
    if (!el || !match) return;
    el.scrollLeft = 0;
    const box = el.getBoundingClientRect();
    const { left, right } = match.getBoundingClientRect();
    if (right > box.right - 24) el.scrollLeft = left - box.left - box.width / 3;
  }, [snippet]);

  return (
    <div ref={scrollRef} className="overflow-x-auto py-1 font-mono leading-relaxed">
      <div className="w-max min-w-full">
        {snippet.lines.map((line, i) => (
          <div key={line.number} className={cn('flex whitespace-pre pr-3', i === snippet.line && 'bg-accent/60')}>
            <span
              className="sticky left-0 mr-3 shrink-0 select-none border-r bg-card px-2 text-right text-muted-foreground"
              style={{ minWidth: `calc(${digits}ch + 1rem + 1px)` }}
            >
              {line.number}
            </span>
            <span>
              {line.cutStart && <span className="text-muted-foreground">…</span>}
              {markMatches(line.text, re, i === snippet.line ? snippet : null)}
              {line.cutEnd && <span className="text-muted-foreground">…</span>}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

interface ResultItemProps {
  searchId: string;
  hit: SearchHit;
  re: RegExp;
  onOpen: (path: string, type: ViewableFileType) => void;
}

// One file: its path, and the lines around one of its matches.
const ResultItem = memo(function ResultItem({ searchId, hit, re, onOpen }: ResultItemProps) {
  const [index, setIndex] = useState(0);
  const [snippet, setSnippet] = useState(hit.first);
  const [error, setError] = useState<string | null>(null);
  // The match last asked for: answers to earlier clicks are dropped.
  const wanted = useRef(0);

  const step = async (delta: 1 | -1) => {
    const next = (wanted.current + delta + hit.count) % hit.count;
    wanted.current = next;
    setIndex(next);
    let result: { snippet?: SearchSnippet; error?: string };
    try {
      result = await rpc.request.searchMatch({ id: searchId, file: hit.file, match: next });
    } catch (e) {
      result = { error: (e as Error).message };
    }
    if (wanted.current !== next) return;
    if (result.snippet) setSnippet(result.snippet);
    setError(result.error ?? null);
  };

  return (
    <section className="overflow-hidden rounded-md border bg-card" aria-label={hit.relativePath}>
      <header className="flex h-8 items-center gap-2 border-b bg-muted/50 pl-2.5 pr-1">
        <FileIcon type={hit.type} className="h-4 w-4 shrink-0" />
        <button
          type="button"
          onClick={() => onOpen(hit.path, hit.type)}
          className="min-w-0 truncate text-left text-sm font-medium hover:underline"
          title={`Open ${hit.path}`}
        >
          {hit.relativePath}
        </button>
        {snippet.column !== undefined && (
          <span className="max-w-48 shrink-0 truncate text-xs text-muted-foreground" title={`Column ${snippet.column}`}>
            {snippet.column}
          </span>
        )}
        {hit.count > 1 && (
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <span className="mr-1 text-xs tabular-nums text-muted-foreground">
              {(index + 1).toLocaleString()} / {hit.count.toLocaleString()}
              {hit.capped && '+'}
            </span>
            <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => void step(-1)} title="Previous match" aria-label="Previous match">
              <ChevronUp className="h-4 w-4" />
            </Button>
            <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => void step(1)} title="Next match" aria-label="Next match">
              <ChevronDown className="h-4 w-4" />
            </Button>
          </div>
        )}
      </header>
      {error ? (
        <p className="px-3 py-2 text-xs text-destructive">{error}. Search again to update the results.</p>
      ) : (
        <Snippet snippet={snippet} re={re} />
      )}
    </section>
  );
});

interface SearchResultsProps {
  tab: SearchTab;
  hiddenFolders: string[];
  zoom: number;
  onOpenFile: (path: string, type: ViewableFileType) => void;
}

export function SearchResults({ tab, hiddenFolders, zoom, onOpenFile }: SearchResultsProps) {
  const { dirPath, text } = tab;
  const [skipHidden, setSkipHidden] = useState(() => localStorage.getItem(SKIP_HIDDEN_KEY) === 'true');
  const [again, setAgain] = useState(0);
  const hiddenHere = useMemo(
    () => hiddenFolders.filter((p) => isWithin(p, dirPath) && !samePath(p, dirPath)),
    [hiddenFolders, dirPath]
  );
  const { searchId, result, hits, showMore } = useFileSearch(dirPath, text, skipHidden ? hiddenHere : [], tab.run + again);
  const re = useMemo(() => searchRegExp({ text, matchCase: false, wholeWord: false, regex: false })!, [text]);

  // Items are memoized; keep their click handler the same between renders.
  const openRef = useRef(onOpenFile);
  openRef.current = onOpenFile;
  const [open] = useState(() => (path: string, type: ViewableFileType) => openRef.current(path, type));

  const done = !!result?.done;
  const more = result ? result.hitCount - hits.length : 0;

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-1 text-sm">
        <span className="min-w-0 max-w-full truncate">
          Results for <span className="font-semibold">“{text}”</span> in {baseName(dirPath)}
        </span>
        <span className="flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground" role="status">
          {!done && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {result && (
            <>
              {count(result.matchCount, 'match', 'matches', result.capped)} in {count(result.hitCount, 'file')} ·{' '}
              {done
                ? `${count(result.fileCount, 'file')} searched`
                : `searching ${result.scanned.toLocaleString()} of ${count(result.fileCount, 'file')}…`}
            </>
          )}
        </span>
        {!!result?.failed.length && (
          <span className="flex items-center gap-1 text-xs text-destructive" title={result.failed.join('\n')}>
            <AlertCircle className="h-3.5 w-3.5" />
            {count(result.failed.length, 'file')} couldn’t be read
          </span>
        )}
        <div className="ml-auto flex items-center gap-3">
          {hiddenHere.length > 0 && (
            <label className="flex cursor-pointer select-none items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={skipHidden}
                onChange={(e) => {
                  setSkipHidden(e.target.checked);
                  localStorage.setItem(SKIP_HIDDEN_KEY, String(e.target.checked));
                }}
              />
              Skip hidden folders
            </label>
          )}
          <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setAgain((n) => n + 1)} title="Search again (F5)" aria-label="Search again">
            <RefreshCw className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {result?.error ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <AlertCircle className="h-12 w-12 text-destructive" />
            <p className="text-sm text-muted-foreground">{result.error}</p>
          </div>
        ) : done && hits.length === 0 && more === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center text-muted-foreground">
            <SearchX className="h-12 w-12 opacity-30" />
            <p className="text-sm">No file contains “{text}”</p>
          </div>
        ) : (
          <div className="flex flex-col gap-3" style={{ fontSize: `${zoom * 0.8}px` }}>
            {hits.map((hit) => (
              <ResultItem key={`${searchId}:${hit.file}`} searchId={searchId} hit={hit} re={re} onOpen={open} />
            ))}
            {more > 0 && (
              <Button variant="outline" size="sm" className="self-center" onClick={showMore}>
                Show {Math.min(more, SEARCH_PAGE_SIZE).toLocaleString()} more files ({count(more, 'file')} left)
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
