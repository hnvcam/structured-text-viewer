// Cell selection in the table viewer: positions are (loaded row, column).
import { parseNumber, type TableCell, type TableRow } from '../../shared/table';

export interface CellPos {
  row: number;
  col: number;
}

export interface Selection {
  anchor: CellPos;
  focus: CellPos;
}

export interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export function selectionRect({ anchor, focus }: Selection): Rect {
  return {
    top: Math.min(anchor.row, focus.row),
    bottom: Math.max(anchor.row, focus.row),
    left: Math.min(anchor.col, focus.col),
    right: Math.max(anchor.col, focus.col),
  };
}

function* cellsIn(rows: TableRow[], rect: Rect): Generator<TableCell> {
  for (let r = rect.top; r <= Math.min(rect.bottom, rows.length - 1); r++) {
    for (let c = rect.left; c <= rect.right; c++) yield rows[r].cells[c] ?? '';
  }
}

// Tab-separated, as spreadsheets paste it; values are quoted only when needed.
export function selectionText(rows: TableRow[], rect: Rect): string {
  if (rect.top === rect.bottom && rect.left === rect.right) return rows[rect.top]?.cells[rect.left] ?? '';
  const lines: string[] = [];
  for (let r = rect.top; r <= Math.min(rect.bottom, rows.length - 1); r++) {
    const line: string[] = [];
    for (let c = rect.left; c <= rect.right; c++) {
      const v = rows[r].cells[c] ?? '';
      line.push(/[\t\r\n"]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
    }
    lines.push(line.join('\t'));
  }
  return lines.join('\n');
}

export interface SelectionStats {
  cells: number;
  numbers: number;
  sum: number;
}

export function selectionStats(rows: TableRow[], rect: Rect): SelectionStats {
  const stats = { cells: 0, numbers: 0, sum: 0 };
  for (const v of cellsIn(rows, rect)) {
    stats.cells++;
    const n = parseNumber(v);
    if (Number.isNaN(n)) continue;
    stats.numbers++;
    stats.sum += n;
  }
  // Drop floating-point noise (0.1 + 0.2).
  stats.sum = Number(stats.sum.toPrecision(15));
  return stats;
}
