import type { TableCell, TableColumn } from '../../shared/table';

// A run of consecutive rows, read column by column so a query only touches the
// columns it needs.
export interface TableBatch {
  start: number;
  count: number;
  // Number of columns with data in this batch (ragged CSV rows can exceed the
  // header).
  width: number;
  column(index: number): Promise<TableCell[]>;
}

export interface TableSource {
  readonly format: 'csv' | 'parquet';
  readonly delimiter: string | null;
  readonly columns: TableColumn[];
  // Rows found so far; final once `counted`.
  readonly rowCount: number;
  readonly counted: boolean;
  // Fraction of the file read while counting rows.
  readonly countProgress: number;
  // Set if counting the rows failed.
  readonly failure: string | null;
  // Every row in order. Stops early once `cancelled()` is true.
  batches(cancelled: () => boolean): AsyncGenerator<TableBatch>;
  // The given rows (any order, all below rowCount).
  readRows(indices: ArrayLike<number>): Promise<TableCell[][]>;
  close(): void;
}

// Long work runs on the same thread as RPC: hand control back regularly.
const SLICE_MS = 12;
let sliceStart = performance.now();

export async function breathe(): Promise<void> {
  if (performance.now() - sliceStart < SLICE_MS) return;
  await new Promise((resolve) => setTimeout(resolve, 0));
  sliceStart = performance.now();
}
