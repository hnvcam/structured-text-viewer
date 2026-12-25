import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Copy,
  Filter,
  Loader2,
  RotateCcw,
  Table2,
  WrapText,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { copyText } from '@/lib/clipboard';
import { selectionRect, selectionStats, selectionText, type Selection } from '@/lib/tableSelection';
import { useTableRows } from '@/hooks/useTableRows';
import {
  searchRegExp,
  searchTest,
  TABLE_PAGE_SIZE,
  type TableCell,
  type TableColumn,
  type TableColumnType,
  type TableOptions,
  type TableQuery,
  type TableRow,
  type TableSearch as TableSearchQuery,
} from '../../shared/table';
import { RefreshFileButton } from './RefreshFileButton';
import { TableFilters, isComplete, type FilterDraft } from './TableFilters';
import { TableSearch } from './TableSearch';

interface TableViewerProps {
  filePath: string;
  // Changes when the file on disk does.
  fileVersion: string;
  zoom: number;
  onZoomChange: (zoom: number) => void;
  onRefresh: () => void;
  refreshing: boolean;
}

const MIN_WIDTH = 5; // column widths, in characters
const MAX_AUTO_WIDTH = 48;
const MAX_CELL_CHARS = 400; // drawn per cell while not wrapping

const TYPE_CLASS: Record<TableColumnType, string> = {
  text: '',
  number: 'text-amber-700 dark:text-amber-400',
  boolean: 'text-purple-600 dark:text-purple-400',
  date: 'text-sky-700 dark:text-sky-300',
  json: 'text-emerald-700 dark:text-emerald-400',
};

const DELIMITERS = [
  { value: ',', label: 'Comma ,' },
  { value: ';', label: 'Semicolon ;' },
  { value: '\t', label: 'Tab' },
  { value: '|', label: 'Pipe |' },
];

const count = (n: number) => n.toLocaleString();
const cellVar = (col: number): CSSProperties => ({ width: `var(--c${col})` });

// Width a text takes in a monospace font; East Asian characters and emoji
// take two columns.
function textWidth(text: string): number {
  let w = 0;
  for (const ch of text.slice(0, 200)) w += ch.codePointAt(0)! >= 0x1100 ? 2 : 1;
  return w;
}

function autoWidth(name: string, col: number, rows: TableRow[]): number {
  let w = textWidth(name) + 5; // sort arrow and menu button
  for (const row of rows.slice(0, TABLE_PAGE_SIZE)) {
    const v = row.cells[col];
    if (v) for (const line of v.split('\n', 5)) w = Math.max(w, textWidth(line) + 1);
    if (w >= MAX_AUTO_WIDTH) return MAX_AUTO_WIDTH;
  }
  return Math.max(MIN_WIDTH, w);
}

// A cell's text with search matches marked. On a single line, a match far into
// a long text is brought forward so it's visible.
function CellText({ value, search, wrap }: { value: TableCell; search: RegExp | null; wrap: boolean }) {
  if (value === null) return <span className="italic text-muted-foreground/60">null</span>;
  const ranges: [number, number][] = [];
  if (search) {
    for (const m of value.matchAll(search)) {
      if (m[0]) ranges.push([m.index, m.index + m[0].length]);
      if (ranges.length >= 200) break;
    }
  }
  let from = 0;
  let to = value.length;
  if (!wrap) {
    if (ranges.length && ranges[0][1] > MIN_WIDTH * 4) from = Math.max(0, ranges[0][0] - 10);
    to = Math.min(to, from + MAX_CELL_CHARS);
  }
  const show = (a: number, b: number) => {
    const s = value.slice(a, b);
    return wrap ? s : s.replace(/\r?\n/g, '⏎');
  };
  const parts: React.ReactNode[] = [];
  if (from > 0) parts.push('…');
  let at = from;
  for (const [a, b] of ranges) {
    if (a >= to) break;
    parts.push(
      show(at, a),
      <mark key={a} className="rounded-sm bg-yellow-400/50 text-inherit group-data-[current]/cell:bg-orange-500 group-data-[current]/cell:text-white">
        {show(a, Math.min(b, to))}
      </mark>
    );
    at = Math.min(b, to);
  }
  parts.push(show(at, to));
  if (to < value.length) parts.push('…');
  return <>{parts}</>;
}

interface RowProps {
  row: TableRow;
  pos: number;
  width: number; // number of columns
  types: TableColumnType[];
  search: RegExp | null;
  wrap: boolean;
  // Selected columns [left, right], or -1.
  left: number;
  right: number;
  focus: number;
  // Column of the current search match, or -1.
  match: number;
}

const Row = memo(function Row({ row, pos, width, types, search, wrap, left, right, focus, match }: RowProps) {
  const cells: React.ReactNode[] = [];
  for (let c = 0; c < width; c++) {
    // Missing trailing fields of a ragged CSV row are shown blank.
    const value = row.cells[c] === undefined ? '' : row.cells[c];
    const type = types[c] ?? 'text';
    cells.push(
      <div
        key={c}
        role="gridcell"
        data-r={pos}
        data-c={c}
        data-current={c === match || undefined}
        aria-selected={c >= left && c <= right}
        title={value && value.length > 30 ? value.slice(0, 2000) : undefined}
        style={cellVar(c)}
        className={cn(
          'group/cell shrink-0 border-b border-r px-[0.5em] py-[0.2em]',
          wrap ? 'whitespace-pre-wrap break-words' : 'overflow-hidden text-ellipsis whitespace-pre',
          TYPE_CLASS[type],
          type === 'number' && 'text-right tabular-nums',
          c >= left && c <= right && 'bg-blue-500/15',
          c === focus && 'outline outline-2 -outline-offset-2 outline-blue-500'
        )}
      >
        <CellText value={value} search={search} wrap={wrap} />
      </div>
    );
  }
  return (
    <div role="row" className="table-row-block flex hover:bg-accent/40">
      <div
        role="rowheader"
        data-r={pos}
        className="sticky left-0 z-[1] shrink-0 cursor-default border-b border-r bg-muted px-[0.5em] py-[0.2em] text-right tabular-nums text-muted-foreground"
        style={{ width: 'var(--row-number)' }}
      >
        {row.index + 1}
      </div>
      {cells}
    </div>
  );
});

interface HeaderCellProps {
  column: TableColumn;
  col: number;
  sorted: 'asc' | 'desc' | null;
  onSort: (col: number, order: 'asc' | 'desc' | null) => void;
  onFilter: (col: number) => void;
  onSelect: (col: number) => void;
  onResize: (col: number, e: React.PointerEvent) => void;
  onAutoSize: (col: number) => void;
}

const HeaderCell = memo(function HeaderCell({ column, col, sorted, onSort, onFilter, onSelect, onResize, onAutoSize }: HeaderCellProps) {
  // The menu is only mounted while open: tables can have very many columns.
  const [menu, setMenu] = useState(false);
  // The open menu holds on to the focus; actions that move it have to wait.
  const afterClose = (action: () => void) => setTimeout(action, 0);
  const button = (
    <button
      type="button"
      tabIndex={-1}
      onClick={() => setMenu(true)}
      className={cn('shrink-0 rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground', !menu && 'opacity-0 group-hover/head:opacity-100')}
      title="Column options"
      aria-label={`Options for column ${column.name}`}
    >
      <ChevronDown className="h-[1.1em] w-[1.1em]" />
    </button>
  );
  return (
    <div
      role="columnheader"
      aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none'}
      style={cellVar(col)}
      className="group/head relative flex shrink-0 items-center gap-[0.25em] border-b border-r px-[0.5em] py-[0.3em]"
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu(true);
      }}
    >
      <button
        type="button"
        tabIndex={-1}
        onClick={() => onSort(col, sorted === null ? 'asc' : sorted === 'asc' ? 'desc' : null)}
        className="flex min-w-0 flex-1 items-center gap-[0.25em] text-left font-semibold"
        title={`${column.name}\n${column.detail ?? column.type}\n\nClick to sort`}
      >
        <span className="truncate">{column.name}</span>
        {sorted === 'asc' && <ArrowUp className="h-[1em] w-[1em] shrink-0 text-blue-500" />}
        {sorted === 'desc' && <ArrowDown className="h-[1em] w-[1em] shrink-0 text-blue-500" />}
      </button>
      {menu ? (
        <DropdownMenu open onOpenChange={setMenu}>
          <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={(e) => e.preventDefault()}>
            <DropdownMenuItem onSelect={() => onSort(col, 'asc')}>Sort ascending</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onSort(col, 'desc')}>Sort descending</DropdownMenuItem>
            {sorted && <DropdownMenuItem onSelect={() => onSort(col, null)}>Original order</DropdownMenuItem>}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => afterClose(() => onFilter(col))}>Filter this column…</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => afterClose(() => onSelect(col))}>Select column (loaded rows)</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void copyText(column.name)}>Copy column name</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        button
      )}
      <div
        onPointerDown={(e) => onResize(col, e)}
        onDoubleClick={() => onAutoSize(col)}
        className="absolute -right-[3px] top-0 z-[1] h-full w-[6px] cursor-col-resize touch-none hover:bg-blue-500/50"
        title="Drag to resize, double-click to reset"
      />
    </div>
  );
});

export function TableViewer({ filePath, fileVersion, zoom, onZoomChange, onRefresh, refreshing }: TableViewerProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const [options, setOptions] = useState<TableOptions>({});
  const [search, setSearch] = useState<TableSearchQuery | null>(null);
  const [filters, setFilters] = useState<FilterDraft[]>([]);
  const [activeFilters, setActiveFilters] = useState<FilterDraft[]>([]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [sort, setSort] = useState<TableQuery['sort']>(null);
  const [wrap, setWrap] = useState(false);

  // Typing in a filter re-queries once it pauses.
  useEffect(() => {
    const t = setTimeout(() => setActiveFilters(filters.filter(isComplete)), 250);
    return () => clearTimeout(t);
  }, [filters]);

  const query = useMemo<TableQuery>(
    () => ({ search, filters: activeFilters.map(({ column, op, value }) => ({ column, op, value })), sort }),
    [search, activeFilters, sort]
  );
  const { result, rows, busy, stale, hasMore, loadMore } = useTableRows(filePath, fileVersion, options, query);

  // ---- Search matches in the loaded rows

  const { searchRe, searchError } = useMemo(() => {
    try {
      return { searchRe: searchRegExp(search), searchError: null };
    } catch (e) {
      return { searchRe: null, searchError: (e as Error).message };
    }
  }, [search]);

  const matches = useMemo(() => {
    const out: { row: number; col: number }[] = [];
    const test = searchRe && searchTest(search);
    if (test) rows.forEach((r, row) => r.cells.forEach((v, col) => test(v) && out.push({ row, col })));
    return out;
  }, [rows, search, searchRe]);

  const [matchIndex, setMatchIndex] = useState(0);
  const current = matches.length ? Math.min(matchIndex, matches.length - 1) : -1;

  const scrollToCell = useCallback((row: number, col: number) => {
    gridRef.current?.querySelector(`[data-r="${row}"][data-c="${col}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, []);

  // Stepping past the last match loads the next page and continues there.
  const pendingStep = useRef(false);
  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (!matches.length) return;
      const next = current + delta;
      if (next >= matches.length && hasMore) {
        pendingStep.current = true;
        loadMore();
        return;
      }
      const index = (next + matches.length) % matches.length;
      setMatchIndex(index);
      scrollToCell(matches[index].row, matches[index].col);
    },
    [matches, current, hasMore, loadMore, scrollToCell]
  );
  const matchCount = useRef(0);
  useEffect(() => {
    const before = matchCount.current;
    matchCount.current = matches.length;
    if (!pendingStep.current || matches.length <= before) return;
    pendingStep.current = false;
    setMatchIndex(before);
    scrollToCell(matches[before].row, matches[before].col);
  }, [matches, scrollToCell]);

  // ---- Columns

  const columns = useMemo<TableColumn[]>(() => {
    const known = result?.columns ?? [];
    const width = rows.reduce((n, r) => Math.max(n, r.cells.length), known.length);
    return Array.from({ length: width }, (_, c) => known[c] ?? { name: `Column ${c + 1}`, type: 'text' });
  }, [result?.columns, rows]);
  // Same list as long as nothing changed, so rows don't re-render on every poll.
  const columnsKey = JSON.stringify(columns);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableColumns = useMemo(() => columns, [columnsKey]);
  const types = useMemo(() => stableColumns.map((c) => c.type), [stableColumns]);

  // Automatic widths come from the first rows shown and then stay put, so
  // columns don't jump while paging, sorting or searching.
  const [manualWidths, setManualWidths] = useState<Record<number, number>>({});
  const autoWidths = useRef<{ key: string; widths: number[] }>({ key: '', widths: [] });
  if (autoWidths.current.key !== columnsKey && (rows.length > 0 || !autoWidths.current.key) && !stale) {
    autoWidths.current = {
      key: rows.length > 0 ? columnsKey : '',
      widths: stableColumns.map((c, i) => autoWidth(c.name, i, rows)),
    };
  }
  const widthOf = (c: number) => manualWidths[c] ?? autoWidths.current.widths[c] ?? 12;
  const rowNumberWidth = String(rows.reduce((n, r) => Math.max(n, r.index + 1), 0)).length;
  // Widths are CSS variables: resizing a column doesn't re-render any row.
  const gridStyle: Record<string, string> = { fontSize: `${zoom * 0.85}px`, '--row-number': `calc(${Math.max(3, rowNumberWidth)}ch + 1em + 1px)` };
  let total = 0;
  stableColumns.forEach((_, c) => {
    total += widthOf(c);
    gridStyle[`--c${c}`] = `calc(${widthOf(c)}ch + 1em + 1px)`;
  });
  gridStyle['--table'] = `calc(${total}ch + ${stableColumns.length}em + ${stableColumns.length}px + var(--row-number))`;

  const handleResize = useCallback((col: number, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    const cell = handle.parentElement!;
    const startX = e.clientX;
    const startPx = cell.getBoundingClientRect().width;
    const em = parseFloat(getComputedStyle(cell).fontSize);
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;width:100ch';
    cell.appendChild(probe);
    const ch = probe.getBoundingClientRect().width / 100;
    probe.remove();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('col-resizing');
    const move = (ev: PointerEvent) => {
      const width = (startPx + ev.clientX - startX - em - 1) / ch;
      setManualWidths((w) => ({ ...w, [col]: Math.max(MIN_WIDTH - 2, Math.round(width * 10) / 10) }));
    };
    const end = () => {
      document.body.classList.remove('col-resizing');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }, []);

  const handleAutoSize = useCallback((col: number) => {
    setManualWidths(({ [col]: _, ...rest }) => rest);
  }, []);

  const handleSort = useCallback((column: number, order: 'asc' | 'desc' | null) => {
    setSort(order && { column, desc: order === 'desc' });
  }, []);

  const filterId = useRef(0);
  const addFilter = useCallback((column = 0) => {
    setFiltersOpen(true);
    setFilters((f) => [...f, { id: ++filterId.current, column, op: 'contains', value: '' }]);
  }, []);
  const changeFilters = (next: FilterDraft[]) => {
    setFilters(next);
    if (!next.length) setFiltersOpen(false);
  };

  // Columns mean something else once the file is split differently.
  const changeOptions = (patch: TableOptions) => {
    setOptions((o) => ({ ...o, ...patch }));
    if ('delimiter' in patch) {
      setSort(null);
      setFilters([]);
      setActiveFilters([]);
      setFiltersOpen(false);
    }
    setManualWidths({});
  };

  // ---- Selection

  const [selection, setSelection] = useState<Selection | null>(null);
  const rect = selection && rows.length ? selectionRect(selection) : null;
  const dragging = useRef<'cell' | 'row' | null>(null);
  const lastCol = Math.max(0, stableColumns.length - 1);

  // A new result: back to the top, with nothing selected.
  const queryKey = JSON.stringify([query, options]);
  const shownKey = useRef(queryKey);
  useEffect(() => {
    if (stale || shownKey.current === queryKey) return;
    shownKey.current = queryKey;
    pendingStep.current = false;
    setSelection(null);
    setMatchIndex(0);
    if (gridRef.current) gridRef.current.scrollTop = 0;
    if (matches.length) scrollToCell(matches[0].row, matches[0].col);
  }, [stale, queryKey, matches, scrollToCell]);

  // The file may have shrunk since.
  useEffect(() => {
    setSelection((s) => (s && Math.max(s.anchor.row, s.focus.row) >= rows.length ? null : s));
  }, [rows.length]);

  useEffect(() => {
    const stop = () => { dragging.current = null; };
    window.addEventListener('mouseup', stop);
    return () => window.removeEventListener('mouseup', stop);
  }, []);

  const cellAt = (target: EventTarget): { row: number; col: number | null } | null => {
    const el = (target as Element).closest?.<HTMLElement>('[data-r]');
    if (!el) return null;
    return { row: Number(el.dataset.r), col: el.dataset.c === undefined ? null : Number(el.dataset.c) };
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    const at = cellAt(e.target);
    if (!at || e.button !== 0) return;
    dragging.current = at.col === null ? 'row' : 'cell';
    const focus = { row: at.row, col: at.col ?? lastCol };
    const anchor = { row: at.row, col: at.col ?? 0 };
    setSelection((s) => (e.shiftKey && s ? { anchor: at.col === null ? { ...s.anchor, col: 0 } : s.anchor, focus } : { anchor, focus }));
  };

  const handleMouseOver = (e: React.MouseEvent) => {
    if (!dragging.current) return;
    const at = cellAt(e.target);
    if (!at) return;
    const mode = dragging.current;
    setSelection((s) => s && { ...s, focus: { row: at.row, col: mode === 'row' ? lastCol : at.col ?? s.focus.col } });
  };

  const selectColumn = useCallback((col: number) => {
    setSelection({ anchor: { row: 0, col }, focus: { row: rows.length - 1, col } });
    gridRef.current?.focus();
  }, [rows.length]);

  const selectAll = () => {
    if (rows.length) setSelection({ anchor: { row: 0, col: 0 }, focus: { row: rows.length - 1, col: lastCol } });
  };

  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(t);
  }, [copied]);
  const copySelection = async () => {
    if (rect && (await copyText(selectionText(rows, rect)))) setCopied(true);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return; // a button or menu inside the grid
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      selectAll();
      return;
    }
    if (mod && e.key.toLowerCase() === 'c') {
      if (!rect) return;
      e.preventDefault();
      void copySelection();
      return;
    }
    if (e.key === 'Escape') {
      setSelection(null);
      return;
    }
    const step = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    if (!step || !rows.length) return;
    e.preventDefault();
    const from = selection?.focus ?? { row: 0, col: 0 };
    const [dr, dc] = selection ? step : [0, 0];
    const jump = mod ? Infinity : 1;
    const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
    const focus = {
      row: dr ? clamp(from.row + dr * jump, rows.length - 1) : from.row,
      col: dc ? clamp(from.col + dc * jump, lastCol) : from.col,
    };
    setSelection({ anchor: e.shiftKey && selection ? selection.anchor : focus, focus });
    scrollToCell(focus.row, focus.col);
  };

  // Native copy (e.g. from the Edit menu) while cells are selected.
  const handleCopy = (e: React.ClipboardEvent) => {
    if (!rect) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', selectionText(rows, rect));
    setCopied(true);
  };

  const stats = useMemo(
    () => (selection && rows.length ? selectionStats(rows, selectionRect(selection)) : null),
    [selection, rows]
  );

  const handleWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      onZoomChange(Math.max(10, Math.min(32, zoom + (e.deltaY > 0 ? -1 : 1))));
    }
  };

  // ---- Rendering

  const narrowed = !!search || activeFilters.length > 0;
  const working = !!result && !result.done;
  const more = result ? Math.min(TABLE_PAGE_SIZE, result.total - rows.length) : 0;
  const waitingForMore = hasMore && busy && !stale && rows.length % TABLE_PAGE_SIZE === 0;
  const loadMoreButton = hasMore && (
    <Button variant="outline" size="sm" className="h-7 px-2.5 text-xs" onClick={loadMore}>
      Load {count(more)} more
    </Button>
  );
  const isCsv = result?.format === 'csv';
  const filterCount = activeFilters.length;

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b bg-muted/30 px-4 py-2">
        <Button variant="outline" size="icon" className="h-8 w-8" onClick={() => onZoomChange(Math.max(10, zoom - 1))} title="Zoom Out (Ctrl+-)">
          <ZoomOut className="h-4 w-4" />
        </Button>
        <span className="w-12 text-center text-sm">{zoom}px</span>
        <Button variant="outline" size="icon" className="h-8 w-8" onClick={() => onZoomChange(Math.min(32, zoom + 1))} title="Zoom In (Ctrl++)">
          <ZoomIn className="h-4 w-4" />
        </Button>
        <Button variant="outline" size="icon" className="h-8 w-8" onClick={() => onZoomChange(16)} title="Reset Zoom (Ctrl+0)">
          <RotateCcw className="h-4 w-4" />
        </Button>

        <div className="mx-1 h-4 w-px bg-border" />

        <RefreshFileButton onRefresh={onRefresh} refreshing={refreshing} />
        <Button
          variant={wrap ? 'default' : 'outline'}
          size="icon"
          className="h-8 w-8"
          onClick={() => setWrap((w) => !w)}
          title={wrap ? 'Show each row on one line' : 'Wrap long text'}
          aria-pressed={wrap}
        >
          <WrapText className="h-4 w-4" />
        </Button>
        <Button
          variant={filterCount ? 'default' : 'outline'}
          size="sm"
          className="h-8 gap-1.5 px-3 text-xs"
          onClick={() => {
            if (!filters.length) addFilter();
            else setFiltersOpen((o) => !o);
          }}
          disabled={!stableColumns.length}
          title={filtersOpen ? 'Hide filters' : 'Filter rows'}
        >
          <Filter className="h-3.5 w-3.5" />
          Filter
          {filterCount > 0 && <span className="tabular-nums">{filterCount}</span>}
        </Button>

        {isCsv && (
          <>
            <Button
              variant={options.header === false ? 'outline' : 'default'}
              size="sm"
              className="h-8 px-3 text-xs"
              onClick={() => changeOptions({ header: options.header === false })}
              title={options.header === false ? 'Use the first row as column names' : 'Treat the first row as data'}
              aria-pressed={options.header !== false}
            >
              Header row
            </Button>
            <select
              aria-label="Separator"
              title="Separator between fields"
              className="h-8 rounded-md border bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
              value={result.delimiter ?? ','}
              onChange={(e) => changeOptions({ delimiter: e.target.value })}
            >
              {DELIMITERS.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
          </>
        )}

        <TableSearch
          onChange={setSearch}
          matches={matches.length}
          current={current}
          foundRows={result && !stale ? result.total : null}
          error={searchError}
          onStep={stepMatch}
        />
      </div>

      {filtersOpen && filters.length > 0 && (
        <TableFilters columns={stableColumns} filters={filters} onChange={changeFilters} onAdd={() => addFilter()} />
      )}

      {result?.error ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <AlertCircle className="h-12 w-12 text-destructive" />
          <p className="text-sm text-muted-foreground">{result.error}</p>
        </div>
      ) : !result ? (
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          <Loader2 className="h-6 w-6 animate-spin" />
        </div>
      ) : (
        <div
          ref={gridRef}
          role="grid"
          aria-rowcount={result.total}
          tabIndex={0}
          className={cn('table-grid min-h-0 flex-1 select-none overflow-auto font-mono leading-normal outline-none', stale && 'opacity-50')}
          style={gridStyle as CSSProperties}
          onMouseDown={handleMouseDown}
          onMouseOver={handleMouseOver}
          onKeyDown={handleKeyDown}
          onCopy={handleCopy}
          onWheel={handleWheel}
        >
          {stableColumns.length > 0 && (
            <div role="row" className="sticky top-0 z-10 flex bg-muted" style={{ width: 'var(--table)' }}>
              <button
                type="button"
                tabIndex={-1}
                onClick={() => {
                  selectAll();
                  gridRef.current?.focus();
                }}
                className="sticky left-0 z-[2] flex shrink-0 items-center justify-center border-b border-r bg-muted text-muted-foreground hover:text-foreground"
                style={{ width: 'var(--row-number)' }}
                title="Select all loaded rows"
                aria-label="Select all loaded rows"
              >
                <Table2 className="h-[1em] w-[1em]" />
              </button>
              {stableColumns.map((column, c) => (
                <HeaderCell
                  key={c}
                  column={column}
                  col={c}
                  sorted={sort?.column === c ? (sort.desc ? 'desc' : 'asc') : null}
                  onSort={handleSort}
                  onFilter={addFilter}
                  onSelect={selectColumn}
                  onResize={handleResize}
                  onAutoSize={handleAutoSize}
                />
              ))}
            </div>
          )}
          {rows.map((row, pos) => {
            const selected = !!rect && pos >= rect.top && pos <= rect.bottom;
            return (
              <Row
                key={row.index}
                row={row}
                pos={pos}
                width={stableColumns.length}
                types={types}
                search={searchRe}
                wrap={wrap}
                left={selected ? rect.left : -1}
                right={selected ? rect.right : -1}
                focus={selection?.focus.row === pos ? selection.focus.col : -1}
                match={current >= 0 && matches[current].row === pos ? matches[current].col : -1}
              />
            );
          })}
          <div className="sticky left-0 flex w-fit items-center gap-2 p-3 font-sans text-sm text-muted-foreground">
            {result.queryError ? (
              <span className="text-destructive">{result.queryError}</span>
            ) : rows.length === 0 ? (
              busy ? 'Searching…' : narrowed ? 'No rows match.' : 'This file has no rows.'
            ) : (
              loadMoreButton
            )}
          </div>
        </div>
      )}

      {result && !result.error && (
        <div className="flex h-9 shrink-0 items-center gap-3 border-t bg-muted/30 px-4 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {count(rows.length)} of {count(result.total)}
            {working && '+'} {narrowed ? 'matching ' : ''}
            {result.total === 1 ? 'row' : 'rows'}
            {narrowed && ` (${count(result.tableRows)}${working ? '+' : ''} in file)`}
          </span>
          {loadMoreButton}
          {(working || waitingForMore) && (
            <span className="flex items-center gap-1.5 tabular-nums">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {working && `${narrowed ? 'Searching' : sort ? 'Sorting' : 'Counting rows'}… ${Math.floor(result.progress * 100)}%`}
            </span>
          )}
          {stats && rect && (
            <div className="ml-auto flex items-center gap-3 tabular-nums">
              {stats.numbers > 0 && stats.cells > 1 && (
                <>
                  <span>Sum: {stats.sum.toLocaleString(undefined, { maximumFractionDigits: 10 })}</span>
                  <span>Average: {(stats.sum / stats.numbers).toLocaleString(undefined, { maximumFractionDigits: 6 })}</span>
                  <span>Count: {count(stats.numbers)}</span>
                </>
              )}
              <span>
                {count(rect.bottom - rect.top + 1)} × {count(rect.right - rect.left + 1)} selected
              </span>
              <button type="button" onClick={() => void copySelection()} className="flex items-center gap-1 hover:text-foreground" title="Copy selection (Cmd+C / Ctrl+C)">
                <Copy className="h-3.5 w-3.5" />
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
