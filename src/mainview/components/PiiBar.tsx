import { forwardRef, useCallback, useEffect, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, EyeOff, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { applyHits, detectPii, PII_LABELS, type PiiFormat, type PiiHit, type PiiKind } from '@/lib/pii';
import { locateHits, type PiiLocateMode } from '@/lib/piiLocate';
import { clearHighlights, paintRanges, scrollRangeIntoView } from '@/lib/textSearch';

export interface PiiScan {
  // Hits for the current content, or null while it's being scanned.
  hits: PiiHit[] | null;
  // Number of hits from the latest finished scan (kept while rescanning, so
  // the toolbar button doesn't flicker on refresh).
  count: number | null;
}

// Scans the file for PII whenever its content changes — on open, refresh and
// edits — outside the render so the file shows first.
export function usePiiScan(content: string, format: PiiFormat): PiiScan {
  const [scan, setScan] = useState<{ content: string; format: PiiFormat; hits: PiiHit[] } | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setScan({ content, format, hits: detectPii(content, format) }), 0);
    return () => clearTimeout(t);
  }, [content, format]);
  const fresh = scan && scan.content === content && scan.format === format;
  return { hits: fresh ? scan.hits : null, count: scan ? scan.hits.length : null };
}

// Toolbar button that opens/closes the PII review bar; red with the number of
// hits when the file contains personal data.
export function PiiToggleButton({ active, count, onClick }: { active: boolean; count: number | null; onClick: () => void }) {
  const found = !!count;
  return (
    <Button
      variant={found ? 'destructive' : active ? 'default' : 'outline'}
      size="sm"
      className={cn('h-8 gap-1.5 px-3 text-xs', found && active && 'ring-2 ring-red-400/60 ring-offset-1 ring-offset-background')}
      onClick={onClick}
      title={
        active
          ? 'Close PII review'
          : found
            ? `${count} personal data value${count === 1 ? '' : 's'} (PII) found — click to review`
            : count === 0
              ? 'No personal data (PII) found'
              : 'Find personal data (PII) in this file'
      }
    >
      {found ? <ShieldAlert className="h-3.5 w-3.5" /> : <ShieldCheck className="h-3.5 w-3.5" />}
      PII
      {found && <span className="tabular-nums">{count}</span>}
    </Button>
  );
}

// The file's source, verbatim, for viewers whose rendering can't be
// highlighted reliably (Mermaid, SVG, HTML). One text node, so PII offsets
// map straight onto it.
export const SourceView = forwardRef<HTMLDivElement, { content: string; contentRef: RefObject<HTMLPreElement | null> }>(
  function SourceView({ content, contentRef }, ref) {
    return (
      <div ref={ref} className="absolute inset-0 z-10 overflow-auto bg-card p-4">
        <pre ref={contentRef} className="whitespace-pre-wrap break-all font-mono text-[13px] leading-relaxed">
          {content}
        </pre>
      </div>
    );
  }
);

interface PiiBarProps {
  content: string;
  // From usePiiScan: null while the current content is being scanned.
  hits: PiiHit[] | null;
  mode: PiiLocateMode;
  // Element holding the displayed content, and the scroll container around it.
  contentRef: RefObject<HTMLElement | null>;
  scrollRef: RefObject<HTMLElement | null>;
  // Replace the file's content (marks it as having unsaved changes).
  onEdit: (content: string) => void;
  onClose: () => void;
  // JSON: open every collapsed node down to `path`. Must commit synchronously
  // (flushSync) so the row can be located right after.
  revealPath?: (path: string) => void;
  // Called whenever the bar scrolls the view.
  onNavigate?: () => void;
}

function summarize(hits: PiiHit[]): string {
  const counts = new Map<PiiKind, number>();
  for (const h of hits) counts.set(h.kind, (counts.get(h.kind) ?? 0) + 1);
  return [...counts].map(([k, n]) => `${n} × ${PII_LABELS[k]}`).join('\n');
}

// Review bar shown under a viewer's toolbar: highlights every PII hit, steps
// through them (F8 / Shift+F8) and masks one or all of them in the content.
const NO_HITS: PiiHit[] = [];

export function PiiBar({ content, hits: scanned, mode, contentRef, scrollRef, onEdit, onClose, revealPath, onNavigate }: PiiBarProps) {
  const scanning = scanned === null;
  const hits = scanned ?? NO_HITS;
  const [current, setCurrent] = useState(0);
  const [ranges, setRanges] = useState<(Range | null)[]>([]);
  // Set when the current hit should be brought into view (opening the bar,
  // stepping, or after an edit) rather than on DOM-mutation re-scans.
  const [scrollTick, setScrollTick] = useState(1);
  const cur = hits.length ? Math.min(current, hits.length - 1) : -1;
  const hit = cur >= 0 ? hits[cur] : null;

  const locate = useCallback(() => {
    const root = contentRef.current;
    const next = root ? locateHits(mode, root, hits) : [];
    setRanges(next);
    return next;
  }, [contentRef, mode, hits]);

  useEffect(() => {
    locate();
  }, [locate]);

  // The view keeps changing (JSON nodes expand, diagrams and images render):
  // re-locate on mutation, debounced.
  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new MutationObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(locate, 150);
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [contentRef, locate]);

  // Bring the current hit into view. Runs outside React's commit (timeout) so
  // revealPath may flushSync the expansion before the row is looked up.
  useEffect(() => {
    if (!scrollTick || cur < 0) return;
    const t = setTimeout(() => {
      const target = hits[cur];
      if (target?.path && revealPath) revealPath(target.path);
      const fresh = locate();
      const range = fresh[cur];
      const container = scrollRef.current;
      if (range && container) {
        onNavigate?.();
        scrollRangeIntoView(range, container);
      }
      setScrollTick(0);
    }, 0);
    return () => clearTimeout(t);
  }, [scrollTick, cur, hits, revealPath, locate, scrollRef, onNavigate]);

  useEffect(() => {
    const present = ranges.filter((r): r is Range => r !== null);
    paintRanges('pii', present, cur >= 0 ? ranges[cur] ?? null : null, contentRef.current);
  }, [ranges, cur, contentRef]);

  useEffect(() => {
    const root = contentRef.current;
    return () => clearHighlights(root, 'pii');
  }, [contentRef]);

  const step = useCallback(
    (delta: number) => {
      if (!hits.length) return;
      setCurrent((c) => (Math.min(c, hits.length - 1) + delta + hits.length) % hits.length);
      setScrollTick((t) => t + 1);
    },
    [hits.length]
  );

  const anonymize = (targets: PiiHit[]) => {
    if (!targets.length) return;
    // The current index then points at the next hit; bring it into view.
    setScrollTick((t) => t + 1);
    onEdit(applyHits(content, targets));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F8') {
        e.preventDefault();
        step(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [step]);

  const visible = cur >= 0 && ranges[cur] != null;

  return (
    <div className="flex min-h-10 flex-wrap items-center gap-2 border-b bg-red-50/70 px-4 py-1.5 text-sm dark:bg-red-950/30">
      {scanning ? (
        <span className="text-muted-foreground">Scanning for personal data…</span>
      ) : hits.length === 0 ? (
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          No personal data found
        </span>
      ) : (
        <>
          <span
            className="flex items-center gap-1.5 font-medium tabular-nums text-red-700 dark:text-red-300"
            title={summarize(hits)}
          >
            <ShieldAlert className="h-4 w-4" />
            {cur + 1} / {hits.length}
          </span>
          <Button variant="outline" size="icon" className="h-7 w-7" onClick={() => step(-1)} title="Previous (Shift+F8)">
            <ChevronUp className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="icon" className="h-7 w-7" onClick={() => step(1)} title="Next (F8)">
            <ChevronDown className="h-4 w-4" />
          </Button>

          {hit && (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="shrink-0 rounded bg-red-600/90 px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-white">
                {PII_LABELS[hit.kind]}
              </span>
              <span className="min-w-0 truncate font-mono text-xs" title={`${hit.value}\n→ ${hit.replacement}`}>
                <span className="text-foreground">{hit.value}</span>
                <span className="mx-1.5 text-muted-foreground">→</span>
                <span className="text-muted-foreground">{hit.replacement}</span>
              </span>
              {!visible && (
                <span
                  className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                  title="This occurrence is in the file's source but not shown in this view (e.g. a link target or a collapsed node)."
                >
                  <EyeOff className="h-3.5 w-3.5" />
                  not shown in view
                </span>
              )}
            </div>
          )}

          <div className="ml-auto flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => hit && anonymize([hit])}
              title="Mask this value in the file (unsaved until you save)"
            >
              Anonymize
            </Button>
            <Button
              variant="destructive"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => anonymize(hits)}
              title="Mask every value found (unsaved until you save)"
            >
              Anonymize all ({hits.length})
            </Button>
          </div>
        </>
      )}
      <button
        type="button"
        onClick={onClose}
        className={cn('rounded-sm p-0.5 text-muted-foreground hover:text-foreground', (scanning || hits.length === 0) && 'ml-auto')}
        title="Close PII review"
        aria-label="Close PII review"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
