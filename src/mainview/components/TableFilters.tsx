import { useEffect, useRef } from 'react';
import { Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { filterNeedsValue, TABLE_FILTER_OPS, type TableColumn, type TableFilter, type TableFilterOp } from '../../shared/table';

export interface FilterDraft extends TableFilter {
  id: number;
}

// A condition still missing its value doesn't filter anything yet.
export function isComplete(f: TableFilter): boolean {
  return !filterNeedsValue(f.op) || f.value.trim() !== '';
}

interface TableFiltersProps {
  columns: TableColumn[];
  filters: FilterDraft[];
  onChange: (filters: FilterDraft[]) => void;
  onAdd: () => void;
}

const FIELD = 'h-7 rounded-md border bg-background px-1.5 text-xs outline-none focus:ring-1 focus:ring-ring';

// Filter conditions shown under the toolbar; rows must meet all of them.
export function TableFilters({ columns, filters, onChange, onAdd }: TableFiltersProps) {
  const update = (id: number, patch: Partial<TableFilter>) =>
    onChange(filters.map((f) => (f.id === id ? { ...f, ...patch } : f)));

  // Put the cursor in a newly added condition.
  const lastRef = useRef<HTMLInputElement>(null);
  const newest = filters[filters.length - 1]?.id;
  useEffect(() => lastRef.current?.focus(), [newest]);

  return (
    <div className="flex flex-wrap items-center gap-2 border-b bg-muted/20 px-4 py-1.5">
      {filters.map((f, i) => (
        <div key={f.id} className="flex items-center gap-1">
          {i > 0 && <span className="mr-1 text-xs text-muted-foreground">and</span>}
          <select
            aria-label="Column"
            className={`${FIELD} max-w-44`}
            value={f.column}
            onChange={(e) => update(f.id, { column: Number(e.target.value) })}
          >
            {columns.map((c, col) => (
              <option key={col} value={col}>
                {c.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Condition"
            className={FIELD}
            value={f.op}
            onChange={(e) => update(f.id, { op: e.target.value as TableFilterOp })}
          >
            {Object.entries(TABLE_FILTER_OPS).map(([op, label]) => (
              <option key={op} value={op}>
                {label}
              </option>
            ))}
          </select>
          {filterNeedsValue(f.op) && (
            <input
              ref={i === filters.length - 1 ? lastRef : undefined}
              aria-label="Value"
              className={`${FIELD} w-36`}
              value={f.value}
              onChange={(e) => update(f.id, { value: e.target.value })}
              placeholder={columns[f.column]?.type === 'date' ? '2024-01-31' : 'value'}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
            />
          )}
          <button
            type="button"
            onClick={() => onChange(filters.filter((x) => x.id !== f.id))}
            className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
            title="Remove this filter"
            aria-label="Remove this filter"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={onAdd}>
        <Plus className="h-3.5 w-3.5" />
        Add filter
      </Button>
      {filters.length > 1 && (
        <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => onChange([])}>
          Clear all
        </Button>
      )}
    </div>
  );
}
