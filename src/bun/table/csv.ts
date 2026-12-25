// CSV / TSV / PSV files of any size. The file is never loaded whole: one pass
// records where each row starts, and rows are then read from disk as needed.

import fs from 'fs';
import path from 'path';
import { parseNumber, type TableCell, type TableColumn, type TableColumnType, type TableOptions } from '../../shared/table';
import { breathe, type TableBatch, type TableSource } from './source';

const CHUNK = 4 * 1024 * 1024;
const SAMPLE = 256 * 1024;
const BATCH_ROWS = 20_000;
const QUOTE = 0x22;
// Rows whose opening quote is never closed are read without quoting. After
// this many of them, quoting is ignored for the rest of the file.
const MAX_UNCLOSED = 10;

type Bytes = { size: number; read(start: number, end: number): Buffer };

export function fileBytes(filePath: string, size: number): Bytes {
  return {
    size,
    read(start, end) {
      const buf = Buffer.allocUnsafe(Math.max(0, Math.min(end, size) - start));
      const fd = fs.openSync(filePath, 'r');
      try {
        let got = 0;
        while (got < buf.length) {
          const n = fs.readSync(fd, buf, got, buf.length - got, start + got);
          if (n === 0) throw new Error('The file changed while it was being read');
          got += n;
        }
      } finally {
        fs.closeSync(fd);
      }
      return buf;
    },
  };
}

// Split text into rows of fields. `text` holds whole rows; a quote only opens a
// quoted field as the field's first character (matching indexRows below).
export function parseRows(text: string, delimiter: string, eol: string, quoting: boolean): string[][] {
  const rows: string[][] = [];
  if (!quoting || !text.includes('"')) {
    const lines = text.split(eol);
    if (lines[lines.length - 1] === '') lines.pop(); // text ends with a line break
    for (let line of lines) {
      if (eol === '\n' && line.endsWith('\r')) line = line.slice(0, -1);
      rows.push(line.split(delimiter));
    }
    return rows;
  }

  const len = text.length;
  let pos = 0;
  let nextDelim = -1;
  let nextEol = -1;
  let row: string[] = [];
  while (pos < len || row.length > 0) {
    let value = '';
    if (text[pos] === '"') {
      let close = pos + 1;
      for (;;) {
        close = text.indexOf('"', close);
        if (close === -1) close = len;
        else if (text[close + 1] === '"') {
          close += 2;
          continue;
        }
        break;
      }
      value = text.slice(pos + 1, close).replaceAll('""', '"');
      pos = Math.min(len, close + 1);
    }
    // The rest of the field, up to the next separator.
    if (nextDelim < pos) nextDelim = text.indexOf(delimiter, pos);
    if (nextDelim === -1) nextDelim = Infinity;
    if (nextEol < pos) nextEol = text.indexOf(eol, pos);
    if (nextEol === -1) nextEol = Infinity;
    const end = Math.min(nextDelim, nextEol, len);
    let rest = text.slice(pos, end);
    const rowEnds = end !== nextDelim;
    if (rowEnds && eol === '\n' && rest.endsWith('\r')) rest = rest.slice(0, -1);
    row.push(value + rest);
    pos = end + 1;
    if (rowEnds) {
      rows.push(row);
      row = [];
    }
  }
  return rows;
}

const EXTENSION_DELIMITER: Record<string, string> = { '.tsv': '\t', '.tab': '\t', '.psv': '|' };

// The separator that splits the sample's rows most consistently.
function detectDelimiter(filePath: string, sample: string, eol: string): string {
  const fixed = EXTENSION_DELIMITER[path.extname(filePath).toLowerCase()];
  if (fixed) return fixed;
  let best = ',';
  let bestScore = 0;
  for (const d of [',', ';', '\t', '|']) {
    const rows = parseRows(sample, d, eol, true).slice(0, 100);
    const counts = new Map<number, number>();
    for (const r of rows) if (r.length > 1) counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
    const score = Math.max(0, ...counts.values()) / Math.max(1, rows.length);
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function detectType(values: string[]): TableColumnType {
  const filled = values.map((v) => v.trim()).filter(Boolean);
  if (!filled.length) return 'text';
  if (filled.every((v) => /^(?:true|false)$/i.test(v))) return 'boolean';
  if (filled.every((v) => !Number.isNaN(parseNumber(v)))) return 'number';
  if (filled.every((v) => ISO_DATE.test(v))) return 'date';
  return 'text';
}

function isUtf8(sample: Buffer): boolean {
  try {
    // stream: the sample may end in the middle of a character.
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true });
    return true;
  } catch {
    return false;
  }
}

// Text encoding from a file's first bytes, and where its text starts (after a
// byte order mark).
export function detectEncoding(head: Buffer): { encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252'; origin: number } {
  if (head[0] === 0xff && head[1] === 0xfe) return { encoding: 'utf-16le', origin: 2 };
  if (head[0] === 0xfe && head[1] === 0xff) return { encoding: 'utf-16be', origin: 2 };
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return { encoding: 'utf-8', origin: 3 };
  return { encoding: isUtf8(head) ? 'utf-8' : 'windows-1252', origin: 0 };
}

// Growable list of byte offsets (beyond 2^32, hence doubles).
class Offsets {
  private data = new Float64Array(1024);
  length = 0;
  push(v: number): void {
    if (this.length === this.data.length) {
      const next = new Float64Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
  at(i: number): number {
    return this.data[i];
  }
}

export class CsvSource implements TableSource {
  readonly format = 'csv';
  readonly delimiter: string;
  readonly columns: TableColumn[];
  counted = false;
  failure: string | null = null;

  private readonly bytes: Bytes;
  private readonly decoder: TextDecoder;
  private readonly eol: string;
  private readonly origin: number; // after a byte order mark
  private readonly headerRows: number;
  // Start of every row found so far, header included; a row is only listed
  // once its end is known (`ends` = start of the row after the last one).
  private readonly starts = new Offsets();
  private ends = 0;
  private readonly unclosed = new Set<number>();
  private unquotedFrom = Infinity;
  private closed = false;

  constructor(filePath: string, size: number, options: TableOptions) {
    let bytes = fileBytes(filePath, size);
    const head = bytes.read(0, Math.min(size, SAMPLE));
    let { encoding, origin } = detectEncoding(head);
    if (encoding === 'utf-16le' || encoding === 'utf-16be') {
      // UTF-16 (Excel's "Unicode text"): convert once, in memory.
      const text = new TextDecoder(encoding).decode(bytes.read(0, size));
      const utf8 = Buffer.from(text, 'utf-8');
      bytes = { size: utf8.length, read: (start, end) => utf8.subarray(start, end) };
      encoding = 'utf-8';
      origin = 0;
    }
    this.bytes = bytes;
    this.origin = origin;
    this.decoder = new TextDecoder(encoding);

    const sampleBytes = bytes.read(origin, Math.min(bytes.size, origin + SAMPLE));
    this.eol = !sampleBytes.includes(0x0a) && sampleBytes.includes(0x0d) ? '\r' : '\n';
    let sample = this.decoder.decode(sampleBytes);
    if (bytes.size > origin + SAMPLE) {
      // Drop the row cut off by the end of the sample.
      const cut = sample.lastIndexOf(this.eol);
      if (cut !== -1) sample = sample.slice(0, cut + 1);
    }
    this.delimiter = options.delimiter || detectDelimiter(filePath, sample, this.eol);
    this.headerRows = options.header === false ? 0 : 1;

    const rows = parseRows(sample, this.delimiter, this.eol, true).slice(0, 1000 + this.headerRows);
    const header = this.headerRows ? rows.shift() ?? [] : [];
    const width = rows.reduce((n, r) => Math.max(n, r.length), header.length);
    this.columns = Array.from({ length: width }, (_, c) => ({
      name: header[c]?.trim() || `Column ${c + 1}`,
      type: detectType(rows.map((r) => r[c] ?? '')),
    }));

    this.ends = origin;
    this.index().then(
      () => { this.counted = true; },
      (error) => {
        this.failure = (error as Error).message;
        this.counted = true;
      }
    );
  }

  get rowCount(): number {
    return Math.max(0, this.starts.length - this.headerRows);
  }

  get countProgress(): number {
    const size = this.bytes.size - this.origin;
    return size > 0 ? (this.ends - this.origin) / size : 1;
  }

  close(): void {
    this.closed = true;
  }

  private addRow(end: number): void {
    this.starts.push(this.ends);
    this.ends = end;
  }

  // Find every row's start, honouring line breaks inside quoted fields.
  private async index(): Promise<void> {
    while (this.ends < this.bytes.size && !this.closed) {
      const quoting = this.unquotedFrom === Infinity;
      if (await this.indexRows(this.ends, quoting)) return;
      // The current row's quote is never closed: take that row literally.
      if (this.unclosed.size >= MAX_UNCLOSED) {
        this.unquotedFrom = this.starts.length;
        continue;
      }
      this.unclosed.add(this.starts.length);
      const eol = this.eol.charCodeAt(0);
      let end = this.bytes.size;
      for (let at = this.ends; at < this.bytes.size; at += CHUNK) {
        const nl = this.bytes.read(at, at + CHUNK).indexOf(eol);
        if (nl !== -1) {
          end = at + nl + 1;
          break;
        }
      }
      this.addRow(end);
    }
  }

  // Returns false if the file ends inside a quoted field.
  private async indexRows(from: number, quoting: boolean): Promise<boolean> {
    const eol = this.eol.charCodeAt(0);
    const delimiter = this.delimiter.charCodeAt(0);
    const FIELD_START = 0, UNQUOTED = 1, QUOTED = 2, QUOTE_IN_QUOTED = 3;
    let state = FIELD_START;

    for (let at = from; at < this.bytes.size; at += CHUNK) {
      if (this.closed) return true;
      const buf = this.bytes.read(at, at + CHUNK);
      const n = buf.length;
      if (!quoting || (state !== QUOTED && buf.indexOf(QUOTE) === -1)) {
        for (let i = buf.indexOf(eol); i !== -1; i = buf.indexOf(eol, i + 1)) this.addRow(at + i + 1);
        const last = buf[n - 1];
        state = last === eol || last === delimiter ? FIELD_START : UNQUOTED;
      } else {
        for (let i = 0; i < n; i++) {
          const b = buf[i];
          if (state === QUOTED) {
            i = buf.indexOf(QUOTE, i);
            if (i === -1) break;
            state = QUOTE_IN_QUOTED;
          } else if (b === eol) {
            this.addRow(at + i + 1);
            state = FIELD_START;
          } else if (b === delimiter) {
            state = FIELD_START;
          } else if (b === QUOTE && state !== UNQUOTED) {
            state = QUOTED; // opens a field, or an escaped quote inside one
          } else {
            state = UNQUOTED;
          }
        }
      }
      await breathe();
    }
    if (state === QUOTED) return false;
    if (this.ends < this.bytes.size) this.addRow(this.bytes.size); // no final line break
    return true;
  }

  private isLiteral(row: number): boolean {
    return row >= this.unquotedFrom || this.unclosed.has(row);
  }

  private endOf(row: number): number {
    return row + 1 < this.starts.length ? this.starts.at(row + 1) : this.ends;
  }

  // Parse file rows [from, to) (header included in the numbering).
  private parse(from: number, to: number): string[][] {
    const start = this.starts.at(from);
    const text = (row: number, end: number) =>
      this.decoder.decode(buf.subarray(this.starts.at(row) - start, end - start));
    const buf = this.bytes.read(start, this.endOf(to - 1));
    const out: string[][] = [];
    for (let a = from; a < to; ) {
      const literal = this.isLiteral(a);
      let b = a + 1;
      if (this.unclosed.size || this.unquotedFrom !== Infinity) {
        while (b < to && this.isLiteral(b) === literal) b++;
      } else {
        b = to;
      }
      for (const row of parseRows(text(a, this.endOf(b - 1)), this.delimiter, this.eol, !literal)) out.push(row);
      a = b;
    }
    return out;
  }

  async *batches(cancelled: () => boolean): AsyncGenerator<TableBatch> {
    let from = this.headerRows;
    for (;;) {
      while (from >= this.starts.length && !this.counted && !cancelled()) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      if (cancelled() || from >= this.starts.length) return;
      // As many rows as fit in a chunk, at least one.
      const limit = Math.min(this.starts.length, from + BATCH_ROWS);
      let to = from + 1;
      const stop = this.starts.at(from) + CHUNK;
      while (to < limit && this.endOf(to) <= stop) to++;
      const rows = this.parse(from, to);
      let width = 0;
      for (const r of rows) if (r.length > width) width = r.length;
      yield {
        start: from - this.headerRows,
        count: rows.length,
        width: Math.max(width, this.columns.length),
        column: async (c) => rows.map((r) => r[c] ?? ''),
      };
      from = to;
      await breathe();
    }
  }

  async readRows(indices: ArrayLike<number>): Promise<TableCell[][]> {
    const out: TableCell[][] = [];
    for (let i = 0; i < indices.length; ) {
      // Read runs of neighbouring rows in one go.
      let j = i + 1;
      while (j < indices.length && indices[j] === indices[j - 1] + 1) j++;
      for (const row of this.parse(indices[i] + this.headerRows, indices[j - 1] + 1 + this.headerRows)) out.push(row);
      i = j;
      await breathe();
    }
    return out;
  }
}
