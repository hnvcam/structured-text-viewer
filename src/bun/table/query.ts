// Runs table queries (search, filters, sort) over whole files in the
// background and hands out the result a page at a time. The webview polls:
// each call returns what is ready within a moment, so no RPC request has to
// outlive a long scan.

import fs from 'fs';
import {
  compareText,
  filterTest,
  parseNumber,
  searchTest,
  type CellTest,
  type TableCell,
  type TableOptions,
  type TableQuery,
  type TableResult,
  type TableRow,
} from '../../shared/table';
import { CsvSource } from './csv';
import { ParquetSource } from './parquet';
import { breathe, type TableSource } from './source';

const MAX_OPEN = 4;
const WAIT_MS = 300;
const MAX_LIMIT = 10_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class RowList {
  data = new Uint32Array(1024);
  length = 0;
  push(v: number): void {
    if (this.length === this.data.length) {
      const next = new Uint32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
  view(): Uint32Array {
    return this.data.subarray(0, this.length);
  }
}

// Sort without blocking: sorted runs, then merged pairwise. Stable.
async function sortInSlices(items: Uint32Array, compare: (a: number, b: number) => number, cancelled: () => boolean): Promise<Uint32Array> {
  const RUN = 4096;
  const n = items.length;
  let from: Uint32Array = items;
  for (let i = 0; i < n; i += RUN) {
    from.set(Array.from(from.subarray(i, i + RUN)).sort(compare), i);
    await breathe();
    if (cancelled()) return from;
  }
  let to: Uint32Array = new Uint32Array(n);
  for (let size = RUN; size < n; size *= 2) {
    for (let lo = 0; lo < n; lo += size * 2) {
      const mid = Math.min(lo + size, n);
      const hi = Math.min(lo + size * 2, n);
      let a = lo;
      let b = mid;
      for (let k = lo; k < hi; k++) {
        to[k] = a < mid && (b >= hi || compare(from[a], from[b]) <= 0) ? from[a++] : from[b++];
        if ((k & 4095) === 0) {
          await breathe();
          if (cancelled()) return from;
        }
      }
    }
    [from, to] = [to, from];
  }
  return from;
}

// Sort keys of the matching rows: numbers sort before text, blanks go last in
// either direction.
class SortKeys {
  private numbers: number[] = [];
  // Set where the number alone doesn't decide: text, and integers too long
  // for a double.
  private texts: (string | undefined)[] = [];

  push(cell: TableCell): void {
    const value = cell?.trim() ?? '';
    const n = parseNumber(value);
    this.numbers.push(n);
    if (value !== '' && (Number.isNaN(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER)) {
      // Copy the text: a slice would keep its whole chunk of the file alive.
      this.texts[this.numbers.length - 1] = Buffer.from(value).toString();
    }
  }

  compare(desc: boolean): (a: number, b: number) => number {
    const { numbers, texts } = this;
    const sign = desc ? -1 : 1;
    return (a, b) => {
      const x = numbers[a];
      const y = numbers[b];
      const xNumber = x === x;
      const yNumber = y === y;
      if (xNumber && yNumber) {
        if (x !== y) return x < y ? -sign : sign;
        const s = texts[a];
        const t = texts[b];
        if (s === undefined || t === undefined || !/^[+-]?\d+$/.test(s) || !/^[+-]?\d+$/.test(t)) return 0;
        const p = BigInt(s);
        const q = BigInt(t);
        return p === q ? 0 : p < q ? -sign : sign;
      }
      const s = texts[a];
      const t = texts[b];
      const xBlank = !xNumber && s === undefined;
      const yBlank = !yNumber && t === undefined;
      if (xBlank || yBlank) return xBlank && yBlank ? 0 : xBlank ? 1 : -1;
      if (xNumber || yNumber) return xNumber ? -sign : sign;
      return sign * compareText(s!, t!);
    };
  }
}

class Job {
  // Matching rows in file order; null when every row matches (nothing to scan).
  private matches: RowList | null = null;
  private sorted: Uint32Array | null = null;
  private scanned = 0;
  private finished = false;
  private cancelled = false;
  private pages = new Map<number, Promise<TableRow[]>>();
  error: string | null = null;

  constructor(
    private readonly source: TableSource,
    private readonly query: TableQuery
  ) {
    const search = searchTest(query.search);
    const filters = query.filters.map((f) => ({ column: f.column, test: filterTest(f) }));
    if (!search && !filters.length && !query.sort) {
      this.finished = true;
      return;
    }
    this.matches = new RowList();
    this.run(this.matches, search, filters).catch((error) => {
      this.error = (error as Error).message;
    }).finally(() => {
      this.finished = true;
    });
  }

  cancel(): void {
    this.cancelled = true;
  }

  get done(): boolean {
    return this.finished && this.source.counted;
  }

  get total(): number {
    return this.matches ? this.matches.length : this.source.rowCount;
  }

  get progress(): number {
    if (this.done) return 1;
    const { rowCount, countProgress } = this.source;
    if (!this.matches) return countProgress;
    return rowCount ? countProgress * (this.scanned / rowCount) : 0;
  }

  private async run(matches: RowList, search: CellTest | null, filters: { column: number; test: CellTest }[]): Promise<void> {
    const { sort } = this.query;
    const keys = sort ? new SortKeys() : null;
    const isCancelled = () => this.cancelled;

    for await (const batch of this.source.batches(isCancelled)) {
      const { count } = batch;
      const keep = new Uint8Array(count).fill(1);
      let left = count;
      const blank = () => new Array<TableCell>(count).fill('');
      const cells = (c: number) => (c < batch.width ? batch.column(c) : Promise.resolve(blank()));

      for (const { column, test } of filters) {
        if (!left || this.cancelled) break;
        const values = await cells(column);
        for (let i = 0; i < count; i++) {
          if (keep[i] && !test(values[i])) {
            keep[i] = 0;
            left--;
          }
        }
        await breathe();
      }

      if (search && left) {
        const hit = new Uint8Array(count);
        let open = left; // rows still without a match
        for (let c = 0; c < batch.width && open && !this.cancelled; c++) {
          const values = await batch.column(c);
          for (let i = 0; i < count; i++) {
            if (keep[i] && !hit[i] && search(values[i])) {
              hit[i] = 1;
              open--;
            }
          }
          await breathe();
        }
        for (let i = 0; i < count; i++) keep[i] &= hit[i];
        left -= open;
      }
      if (this.cancelled) return;

      const sortValues = keys && left ? await cells(sort!.column) : null;
      for (let i = 0; i < count; i++) {
        if (!keep[i]) continue;
        matches.push(batch.start + i);
        if (sortValues) keys!.push(sortValues[i]);
      }
      this.scanned = batch.start + count;
    }
    if (this.source.failure) throw new Error(this.source.failure);

    if (keys && !this.cancelled) {
      // Sort positions within `matches`, then map them back to rows.
      const order = await sortInSlices(
        Uint32Array.from({ length: matches.length }, (_, i) => i),
        keys.compare(sort!.desc),
        isCancelled
      );
      if (!this.cancelled) this.sorted = order.map((i) => matches.data[i]);
    }
  }

  // Result rows that can be read right now, out of [offset, offset + limit).
  private available(offset: number, limit: number): number[] | Uint32Array {
    if (this.query.sort) return this.sorted ? this.sorted.slice(offset, offset + limit) : [];
    if (this.matches) return this.matches.view().slice(offset, offset + limit);
    const end = Math.min(this.source.rowCount, offset + limit);
    return Array.from({ length: Math.max(0, end - offset) }, (_, i) => offset + i);
  }

  async page(offset: number, limit: number): Promise<TableRow[]> {
    const deadline = performance.now() + WAIT_MS;
    while (limit > 0 && !this.done && !this.error && performance.now() < deadline) {
      if (this.available(offset, limit).length >= limit) break;
      await sleep(10);
    }
    if (limit <= 0) {
      if (!this.done) await sleep(WAIT_MS);
      return [];
    }
    // A read that outlasts this call is picked up by the next one.
    let read = this.pages.get(offset);
    if (!read) {
      const indices = this.available(offset, limit);
      if (!indices.length) return [];
      read = this.source.readRows(indices).then((rows) => rows.map((cells, i) => ({ index: indices[i], cells })));
      read.catch(() => {}); // reported to whoever awaits it
      this.pages.set(offset, read);
    }
    const rows = await Promise.race([read, sleep(Math.max(50, deadline - performance.now())).then(() => null)]);
    if (!rows) return [];
    this.pages.delete(offset);
    return rows.slice(0, limit);
  }
}

interface OpenTable {
  version: string;
  source: Promise<TableSource>;
  job: { key: string; job: Job } | null;
}

const tables = new Map<string, OpenTable>(); // least recently used first

function discard(key: string): void {
  const table = tables.get(key);
  if (!table) return;
  tables.delete(key);
  table.job?.job.cancel();
  table.source.then((s) => s.close(), () => {});
}

function openTable(filePath: string, options: TableOptions): OpenTable {
  const key = JSON.stringify([filePath, options.delimiter ?? null, options.header ?? null]);
  const { size, mtimeMs } = fs.statSync(filePath);
  const version = `${size}:${mtimeMs}`;
  let table = tables.get(key);
  if (table && table.version !== version) {
    discard(key);
    table = undefined;
  }
  if (!table) {
    const source: Promise<TableSource> = /\.parquet$/i.test(filePath)
      ? ParquetSource.open(filePath, size)
      : Promise.resolve().then(() => new CsvSource(filePath, size, options));
    source.catch(() => tables.delete(key)); // try again next time
    table = { version, source, job: null };
  }
  tables.delete(key);
  tables.set(key, table);
  for (const old of tables.keys()) {
    if (tables.size <= MAX_OPEN) break;
    discard(old);
  }
  return table;
}

export async function queryTable(params: {
  filePath: string;
  options: TableOptions;
  query: TableQuery;
  offset: number;
  limit: number;
}): Promise<TableResult> {
  const { filePath, options, query, offset } = params;
  const limit = Math.min(params.limit, MAX_LIMIT);
  const result: TableResult = {
    version: '', format: 'csv', delimiter: null, columns: [], rows: [], total: 0, tableRows: 0, progress: 1, done: true,
  };
  try {
    const table = openTable(filePath, options);
    result.version = table.version;
    const source = await table.source;
    result.format = source.format;
    result.delimiter = source.delimiter;
    result.columns = source.columns;

    const key = JSON.stringify(query);
    if (table.job?.key !== key) {
      table.job?.job.cancel();
      table.job = null;
      try {
        table.job = { key, job: new Job(source, query) };
      } catch (error) {
        return { ...result, tableRows: source.rowCount, queryError: (error as Error).message };
      }
    }
    const { job } = table.job;
    const rows = await job.page(offset, limit);
    if (source.failure || job.error) throw new Error(source.failure ?? job.error!);
    return { ...result, rows, total: job.total, tableRows: source.rowCount, progress: job.progress, done: job.done };
  } catch (error) {
    return { ...result, error: `Failed to read the file: ${(error as Error).message}` };
  }
}
