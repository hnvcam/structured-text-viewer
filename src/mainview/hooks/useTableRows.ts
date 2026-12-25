import { useCallback, useEffect, useRef, useState } from 'react';
import { rpc } from '../rpcClient';
import { TABLE_PAGE_SIZE, type TableOptions, type TableQuery, type TableResult, type TableRow } from '../../shared/table';

export interface TableRows {
  // Result of the latest query (null until the first answer). `result.rows` is
  // only the last batch — use `rows`.
  result: TableResult | null;
  rows: TableRow[];
  // Still searching, or waiting for more rows.
  busy: boolean;
  // `rows` are from the previous query, shown until the new one answers.
  stale: boolean;
  hasMore: boolean;
  loadMore: () => void;
}

// Runs a query over a table file in the bun process and keeps the rows loaded
// so far, a page at a time. `fileVersion` changes when the file does.
export function useTableRows(filePath: string, fileVersion: string, options: TableOptions, query: TableQuery): TableRows {
  const [result, setResult] = useState<TableResult | null>(null);
  const [rows, setRows] = useState<TableRow[]>([]);
  const [busy, setBusy] = useState(true);
  // The query `rows` belong to.
  const [rowsKey, setRowsKey] = useState('');

  // The query being run: rows received, and how many are wanted.
  const runRef = useRef({ key: '', rows: [] as TableRow[], wanted: TABLE_PAGE_SIZE, active: false });
  const fetchRef = useRef<() => void>(() => {});

  const key = JSON.stringify([filePath, options, query]);
  useEffect(() => {
    let cancelled = false;
    const previous = runRef.current;
    // Same query on a changed file: reload as many rows as were loaded.
    const wanted = previous.key === key ? previous.wanted : TABLE_PAGE_SIZE;
    const run = { key, rows: [] as TableRow[], wanted, active: false };
    runRef.current = run;
    let version: string | null = null;

    const fetchRows = async () => {
      if (run.active) return;
      run.active = true;
      setBusy(true);
      try {
        for (;;) {
          let r: TableResult;
          try {
            r = await rpc.request.queryTable({ filePath, options, query, offset: run.rows.length, limit: run.wanted - run.rows.length });
          } catch (error) {
            if (!cancelled) {
              setResult((prev) => ({
                version: '', format: 'csv', delimiter: null, columns: [], rows: [], total: 0, tableRows: 0, progress: 1, done: true,
                ...prev,
                error: `Failed to read the file: ${(error as Error).message}`,
              }));
              setRowsKey(key);
            }
            return;
          }
          if (cancelled) return;
          if (version !== null && r.version !== version && !r.error) {
            // The file changed between two pages: start over.
            version = r.version;
            run.rows = [];
            continue;
          }
          version = r.version;
          if (r.rows.length) run.rows = [...run.rows, ...r.rows];
          const complete = !!r.error || !!r.queryError || (r.done && run.rows.length >= Math.min(run.wanted, r.total));
          setResult(r);
          // Keep the old rows on screen until there is something to show.
          if (run.rows.length || complete) {
            setRows(run.rows);
            setRowsKey(key);
          }
          if (complete) return;
        }
      } finally {
        run.active = false;
        if (!cancelled) setBusy(false);
      }
    };
    fetchRef.current = () => void fetchRows();
    void fetchRows();
    return () => {
      cancelled = true;
    };
    // options/query are covered by key
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, fileVersion]);

  const loadMore = useCallback(() => {
    const run = runRef.current;
    // Ignore repeated clicks while the last page is still loading.
    if (run.wanted > run.rows.length) return;
    run.wanted = run.rows.length + TABLE_PAGE_SIZE;
    fetchRef.current();
  }, []);

  const stale = rowsKey !== key;
  return { result, rows, busy, stale, hasMore: !!result && !stale && rows.length < result.total, loadMore };
}
