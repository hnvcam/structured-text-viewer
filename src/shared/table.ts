// Table files (CSV family, Parquet): types and matching rules shared by the bun
// side, which runs queries over the whole file, and the webview, which
// highlights the same matches in the rows it shows.

const TABLE_EXTENSION = /\.(?:csv|tsv|tab|psv|parquet)$/i;

export function isTablePath(filePath: string): boolean {
  return TABLE_EXTENSION.test(filePath);
}

// Rows shown at first, and added by each "load more".
export const TABLE_PAGE_SIZE = 100;

// A cell as displayed; null is a Parquet null (CSV only has empty strings).
export type TableCell = string | null;

export type TableColumnType = 'text' | 'number' | 'boolean' | 'date' | 'json';

export interface TableColumn {
  name: string;
  type: TableColumnType;
  // The file's own type (Parquet), e.g. "decimal(10,2)".
  detail?: string;
}

export interface TableRow {
  // Position in the file, 0-based, not counting the header row.
  index: number;
  cells: TableCell[];
}

export interface TableSearch {
  text: string;
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export const TABLE_FILTER_OPS = {
  contains: 'contains',
  notContains: 'does not contain',
  equals: 'equals',
  notEquals: 'does not equal',
  regex: 'matches regex',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  empty: 'is empty',
  notEmpty: 'is not empty',
} as const;

export type TableFilterOp = keyof typeof TABLE_FILTER_OPS;

export interface TableFilter {
  column: number;
  op: TableFilterOp;
  value: string;
}

export interface TableQuery {
  search: TableSearch | null;
  filters: TableFilter[]; // combined with AND
  sort: { column: number; desc: boolean } | null;
}

// How to read a CSV file; omitted fields are detected / defaulted.
export interface TableOptions {
  delimiter?: string;
  header?: boolean;
}

export interface TableResult {
  error?: string; // the file can't be read
  queryError?: string; // the query is invalid (e.g. a bad regex)
  // Changes when the file does; rows of different versions must not be mixed.
  version: string;
  format: 'csv' | 'parquet';
  delimiter: string | null;
  columns: TableColumn[];
  // Rows [offset, …) of the result; may be fewer than asked for (or none)
  // while the query is still running — ask again until `done`.
  rows: TableRow[];
  total: number; // rows in the result so far
  tableRows: number; // rows in the file counted so far
  progress: number; // 0..1
  done: boolean;
}

export function filterNeedsValue(op: TableFilterOp): boolean {
  return op !== 'empty' && op !== 'notEmpty';
}

const PLAIN_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const GROUPED_NUMBER = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;

// The number a cell holds ("12", "-1.5e3", "1,234.50"), or NaN.
export function parseNumber(value: TableCell): number {
  if (!value || value.length > 64) return NaN;
  const s = value.trim();
  const n = PLAIN_NUMBER.test(s) ? Number(s) : GROUPED_NUMBER.test(s) ? Number(s.replaceAll(',', '')) : NaN;
  return Number.isFinite(n) ? n : NaN;
}

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const compareText = COLLATOR.compare;

const WORD = '[\\p{L}\\p{N}_]';

function toRegExp(source: string, flags: string): RegExp {
  try {
    return new RegExp(source, `${flags}u`);
  } catch {
    // Unicode mode rejects some harmless escapes, such as "\-".
    return new RegExp(source, flags);
  }
}

// A global RegExp for the search, or null for an empty one. Throws a
// SyntaxError on an invalid regex.
export function searchRegExp(search: TableSearch | null): RegExp | null {
  if (!search?.text) return null;
  let source = search.regex ? search.text : search.text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  if (search.regex) new RegExp(source); // report errors against the user's own pattern
  if (search.wholeWord) source = `(?<!${WORD})(?:${source})(?!${WORD})`;
  return toRegExp(source, search.matchCase ? 'g' : 'gi');
}

export type CellTest = (value: TableCell) => boolean;

export function searchTest(search: TableSearch | null): CellTest | null {
  const re = searchRegExp(search);
  if (!re || !search) return null;
  if (!search.regex && !search.wholeWord && search.matchCase) {
    return (v) => v !== null && v.includes(search.text);
  }
  return (v) => {
    if (v === null) return false;
    re.lastIndex = 0;
    return re.test(v);
  };
}

export function filterTest({ op, value }: TableFilter): CellTest {
  const wanted = value.trim();
  const wantedLower = wanted.toLowerCase();
  const num = parseNumber(wanted);
  switch (op) {
    case 'empty':
      return (v) => v === null || v.trim() === '';
    case 'notEmpty':
      return (v) => v !== null && v.trim() !== '';
    case 'contains':
      return (v) => v !== null && v.toLowerCase().includes(wantedLower);
    case 'notContains':
      return (v) => v === null || !v.toLowerCase().includes(wantedLower);
    case 'equals':
    case 'notEquals': {
      // "1.0" equals 1, but only where doubles are exact, so long IDs that
      // round to the same number stay different.
      const numeric = Math.abs(num) <= Number.MAX_SAFE_INTEGER;
      const eq: CellTest = (v) =>
        v !== null && (v.trim().toLowerCase() === wantedLower || (numeric && parseNumber(v) === num));
      return op === 'equals' ? eq : (v) => !eq(v);
    }
    case 'regex': {
      const re = toRegExp(value, 'i');
      return (v) => v !== null && re.test(v);
    }
    default: {
      const cmp = (v: string): number =>
        Number.isNaN(num) ? compareText(v.trim(), wanted) : parseNumber(v) - num; // NaN fails every test
      const nonEmpty = (v: TableCell): v is string => v !== null && v.trim() !== '';
      if (op === 'gt') return (v) => nonEmpty(v) && cmp(v) > 0;
      if (op === 'gte') return (v) => nonEmpty(v) && cmp(v) >= 0;
      if (op === 'lt') return (v) => nonEmpty(v) && cmp(v) < 0;
      return (v) => nonEmpty(v) && cmp(v) <= 0;
    }
  }
}
