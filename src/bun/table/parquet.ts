// Parquet files, read column by column: a query only decodes the columns it
// looks at, one row group at a time.

import fs from 'fs';
import zlib from 'zlib';
import {
  parquetMetadataAsync,
  parquetScan,
  parquetSchema,
  type AsyncBuffer,
  type Compressors,
  type FileMetaData,
  type ParquetParsers,
  type SchemaElement,
  type SchemaTree,
} from 'hyparquet';
import { compressors as jsCompressors } from 'hyparquet-compressors';
import type { TableCell, TableColumn, TableColumnType } from '../../shared/table';
import { breathe, type TableBatch, type TableSource } from './source';

// Native decompressors where the runtime has them (much faster than JS).
const compressors: Compressors = {
  ...jsCompressors,
  GZIP: (input) => zlib.gunzipSync(input),
  BROTLI: (input) => zlib.brotliDecompressSync(input),
  ...(typeof Bun.zstdDecompressSync === 'function' && {
    ZSTD: (input: Uint8Array) => Bun.zstdDecompressSync(input as Uint8Array<ArrayBuffer>),
  }),
};

function fileBuffer(filePath: string, size: number): AsyncBuffer {
  return {
    byteLength: size,
    async slice(start, end = size) {
      const from = start < 0 ? size + start : start;
      const out = new Uint8Array(Math.max(0, end - from));
      const file = await fs.promises.open(filePath, 'r');
      try {
        let got = 0;
        while (got < out.length) {
          const { bytesRead } = await file.read(out, got, out.length - got, from + got);
          if (bytesRead === 0) throw new Error('The file changed while it was being read');
          got += bytesRead;
        }
      } finally {
        await file.close();
      }
      return out.buffer;
    },
  };
}

// ---------------------------------------------------------------------------
// Values as text. Dates and times are written ISO-style in full precision, so
// they also sort and compare correctly as text.

const pad = (n: number | bigint, width: number) => String(n).padStart(width, '0');

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b < 0n ? q - 1n : q;
}

function formatDate(days: number): string {
  const date = new Date(days * 86_400_000);
  return Number.isNaN(date.getTime()) ? `${days} days` : date.toISOString().replace(/T.*/, '');
}

// `value` counts units of 10^-digits seconds since midnight.
function formatClock(value: bigint, digits: number): string {
  const unit = 10n ** BigInt(digits);
  const s = value / unit;
  const fraction = value % unit;
  const clock = `${pad(s / 3600n, 2)}:${pad((s / 60n) % 60n, 2)}:${pad(s % 60n, 2)}`;
  return fraction ? `${clock}.${pad(fraction, digits)}` : clock;
}

function formatTimestamp(raw: bigint | number, digits: number): string {
  const value = BigInt(raw);
  const day = 86_400n * 10n ** BigInt(digits);
  const days = floorDiv(value, day);
  return `${formatDate(Number(days))} ${formatClock(value - days * day, digits)}`;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

// Bytes without a declared text type: text if they read as text, else hex.
function formatBytes(bytes: Uint8Array): string {
  try {
    const text = utf8.decode(bytes);
    if (!/[\x00-\x08\x0e-\x1f]/.test(text)) return text;
  } catch {
    // not text
  }
  return `0x${Buffer.from(bytes).toString('hex')}`;
}

// Exact decimal text from the unscaled integer (doubles would round it).
function formatDecimal(raw: bigint | number | Uint8Array, scale: number): string {
  let value: bigint;
  if (raw instanceof Uint8Array) {
    value = raw.length ? BigInt.asIntN(raw.length * 8, BigInt(`0x${Buffer.from(raw).toString('hex')}`)) : 0n;
  } else {
    value = BigInt(raw);
  }
  if (scale <= 0) return String(value * 10n ** BigInt(-scale));
  const digits = pad(value < 0n ? -value : value, scale + 1);
  return `${value < 0n ? '-' : ''}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

// Shortest text that reads back as the same 32-bit float (0.1, not
// 0.10000000149011612).
function formatFloat32(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  for (let p = 6; p < 9; p++) {
    const n = Number(value.toPrecision(p));
    if (Math.fround(n) === value) return String(n);
  }
  return String(value);
}

function toPlain(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  if (value instanceof Uint8Array) return formatBytes(value);
  return value;
}

function formatValue(value: unknown): TableCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return String(value);
  if (value instanceof Uint8Array) return formatBytes(value);
  return JSON.stringify(value, toPlain);
}

const parsers: Partial<ParquetParsers> = {
  timestampFromMilliseconds: (v) => (v === undefined || v === null ? v : formatTimestamp(v, 3)),
  timestampFromMicroseconds: (v) => (v === undefined || v === null ? v : formatTimestamp(v, 6)),
  timestampFromNanoseconds: (v) => (v === undefined || v === null ? v : formatTimestamp(v, 9)),
  dateFromDays: (v) => (v === undefined || v === null ? v : formatDate(v)),
  jsonFromBytes: (v) => v && new TextDecoder().decode(v),
};

const TIME_DIGITS = { MILLIS: 3, MICROS: 6, NANOS: 9 } as const;

interface ColumnReader extends TableColumn {
  format: (value: unknown) => TableCell;
}

function describe(node: SchemaTree): ColumnReader {
  const { element: el } = node;
  const { name } = el;
  const column = (type: TableColumnType, detail: string, format: (v: never) => TableCell = formatValue): ColumnReader => ({
    name,
    type,
    detail,
    format: (v) => (v === null || v === undefined ? null : format(v as never)),
  });
  const logical = el.logical_type;
  const converted = el.converted_type;

  if (node.children.length > 0 || el.repetition_type === 'REPEATED') {
    const kind = logical?.type ?? converted ?? 'STRUCT';
    return column('json', kind.toLowerCase());
  }
  if (logical?.type === 'DECIMAL' || converted === 'DECIMAL') {
    const scale = el.scale ?? (logical?.type === 'DECIMAL' ? logical.scale : 0) ?? 0;
    const precision = el.precision ?? (logical?.type === 'DECIMAL' ? logical.precision : undefined);
    // Read the raw integers: hyparquet would convert them to doubles.
    delete el.logical_type;
    delete el.converted_type;
    return column('number', `decimal(${precision ?? '?'},${scale})`, (v) => formatDecimal(v, scale));
  }
  if (logical?.type === 'TIME' || converted === 'TIME_MILLIS' || converted === 'TIME_MICROS') {
    const digits = logical?.type === 'TIME' ? TIME_DIGITS[logical.unit] : converted === 'TIME_MILLIS' ? 3 : 6;
    return column('date', 'time', (v) => formatClock(BigInt(v), digits));
  }
  if (logical?.type === 'TIMESTAMP') return column('date', logical.isAdjustedToUTC ? 'timestamp (UTC)' : 'timestamp');
  if (converted === 'TIMESTAMP_MILLIS' || converted === 'TIMESTAMP_MICROS') return column('date', 'timestamp (UTC)');
  if (el.type === 'INT96') return column('date', 'timestamp (int96)');
  if (logical?.type === 'DATE' || converted === 'DATE') return column('date', 'date');
  if (logical?.type === 'JSON' || converted === 'JSON') return column('json', 'json');
  if (logical?.type === 'FLOAT16') return column('number', 'float16');

  switch (el.type) {
    case 'BOOLEAN':
      return column('boolean', 'boolean');
    case 'INT32':
    case 'INT64': {
      const unsigned = (logical?.type === 'INTEGER' && !logical.isSigned) || !!converted?.startsWith('UINT');
      const bits = logical?.type === 'INTEGER' ? logical.bitWidth : converted?.match(/\d+$/)?.[0] ?? el.type.slice(3);
      return column('number', `${unsigned ? 'u' : ''}int${bits}`);
    }
    case 'FLOAT':
      return column('number', 'float', formatFloat32);
    case 'DOUBLE':
      return column('number', 'double');
    default: {
      const text = logical?.type ?? converted;
      return column('text', text ? text.toLowerCase().replace('utf8', 'string') : 'binary');
    }
  }
}

export class ParquetSource implements TableSource {
  readonly format = 'parquet';
  readonly delimiter = null;
  readonly counted = true;
  readonly countProgress = 1;
  readonly failure = null;
  readonly rowCount: number;
  readonly columns: TableColumn[];

  private readonly groupStarts: number[] = []; // plus the total at the end

  private constructor(
    private readonly file: AsyncBuffer,
    private readonly metadata: FileMetaData,
    private readonly readers: ColumnReader[]
  ) {
    let start = 0;
    for (const group of metadata.row_groups) {
      this.groupStarts.push(start);
      start += Number(group.num_rows);
    }
    this.groupStarts.push(start);
    this.rowCount = start;
    this.columns = readers.map(({ name, type, detail }) => ({ name, type, detail }));
  }

  static async open(filePath: string, size: number): Promise<ParquetSource> {
    const file = fileBuffer(filePath, size);
    const metadata = await parquetMetadataAsync(file, { geoparquet: false });
    // Types hyparquet refuses to decode are shown as raw bytes instead.
    const unsupported = (el: SchemaElement) =>
      el.converted_type === 'INTERVAL' || el.converted_type === 'BSON' || el.logical_type?.type === 'BSON';
    for (const el of metadata.schema) {
      if (!unsupported(el)) continue;
      delete el.converted_type;
      delete el.logical_type;
    }
    return new ParquetSource(file, metadata, parquetSchema(metadata).children.map(describe));
  }

  close(): void {}

  // A fresh scan per use: it keeps the last range read of every column.
  private scan() {
    return parquetScan({
      file: this.file,
      metadata: this.metadata,
      compressors,
      parsers,
      utf8: false, // undeclared bytes are formatted by formatBytes
      geoparquet: false,
    });
  }

  async *batches(cancelled: () => boolean): AsyncGenerator<TableBatch> {
    for (let g = 0; g + 1 < this.groupStarts.length; g++) {
      if (cancelled()) return;
      const rowStart = this.groupStarts[g];
      const rowEnd = this.groupStarts[g + 1];
      if (rowEnd === rowStart) continue;
      yield {
        start: rowStart,
        count: rowEnd - rowStart,
        width: this.readers.length,
        column: async (c) => {
          const { name, format } = this.readers[c];
          const data = await (await this.scan()).readColumn({ column: name, rowStart, rowEnd });
          await breathe();
          const out = new Array<TableCell>(data.length);
          for (let i = 0; i < data.length; i++) out[i] = format(data[i]);
          await breathe();
          return out;
        },
      };
      await breathe();
    }
  }

  async readRows(indices: ArrayLike<number>): Promise<TableCell[][]> {
    const out: TableCell[][] = Array.from(indices, () => []);
    // Per row group, read the span covering the wanted rows of each column.
    const byGroup = new Map<number, number[]>();
    for (let i = 0; i < indices.length; i++) {
      const g = this.groupOf(indices[i]);
      const list = byGroup.get(g);
      if (list) list.push(i);
      else byGroup.set(g, [i]);
    }
    for (const positions of byGroup.values()) {
      let rowStart = Infinity;
      let rowEnd = 0;
      for (const p of positions) {
        rowStart = Math.min(rowStart, indices[p]);
        rowEnd = Math.max(rowEnd, indices[p] + 1);
      }
      for (const { name, format } of this.readers) {
        const data = await (await this.scan()).readColumn({ column: name, rowStart, rowEnd });
        for (const p of positions) out[p].push(format(data[indices[p] - rowStart]));
        await breathe();
      }
    }
    return out;
  }

  private groupOf(row: number): number {
    let lo = 0;
    let hi = this.groupStarts.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.groupStarts[mid] <= row) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}
