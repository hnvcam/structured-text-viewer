// In-document text search over a rendered DOM subtree.
//
// Matches are returned as DOM Ranges and highlighted with the CSS Custom
// Highlight API, so the React-owned DOM is never mutated (wrapping matches in
// <mark> elements would break React's reconciliation on the next re-render).

const BLOCK_SELECTOR =
  'p, li, h1, h2, h3, h4, h5, h6, pre, td, th, tr, blockquote, dt, dd, div, table, figure, foreignObject, text';

// Text that is never visible as-is: styles/scripts, and KaTeX's MathML copy
// (KaTeX renders an accessible MathML twin next to the visible HTML), and UI
// chrome a viewer marks with data-search-skip (labels, counts, buttons).
const SKIP_SELECTOR = 'script, style, noscript, .katex-mathml, [data-search-skip]';

interface TextSegment {
  node: Text;
  start: number; // offset of node's text within the concatenated string
}

// The visible text of a DOM subtree, concatenated, with a map back to the
// text nodes. Blocks are separated by '\n' so matches never cross them.
export interface TextIndex {
  text: string;
  lower: string;
  segments: TextSegment[];
}

export function buildTextIndex(root: HTMLElement): TextIndex {
  const segments: TextSegment[] = [];
  let text = '';
  let prevBlock: Element | null = null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });

  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    const block = node.parentElement?.closest(BLOCK_SELECTOR) ?? null;
    if (prevBlock && block !== prevBlock) text += '\n';
    prevBlock = block;
    segments.push({ node, start: text.length });
    text += node.nodeValue ?? '';
  }

  return { text, lower: text.toLowerCase(), segments };
}

// Every (case-insensitive) occurrence of `query` in an index, as Ranges.
// Matches may span inline formatting (e.g. "foo **bar**").
export function findInIndex(index: TextIndex, query: string): Range[] {
  const { text, lower: haystack, segments } = index;
  if (!query || !segments.length) return [];
  const needle = query.toLowerCase();
  const ranges: Range[] = [];

  // Map a string offset back to (text node, offset) by binary search over the
  // segment start offsets. For an end offset that falls exactly on a node
  // boundary, prefer the earlier node so the range doesn't spill into the next.
  const locate = (offset: number, isEnd: boolean): [Text, number] => {
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const s = segments[mid].start;
      if (isEnd ? s < offset : s <= offset) lo = mid;
      else hi = mid - 1;
    }
    return [segments[lo].node, offset - segments[lo].start];
  };

  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) {
    // Skip matches straddling the synthetic block separator.
    if (text.slice(i, i + needle.length).includes('\n') && !needle.includes('\n')) continue;

    const [startNode, startOffset] = locate(i, false);
    const [endNode, endOffset] = locate(i + needle.length, true);
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    ranges.push(range);
  }

  return ranges;
}

// Search `root` for `query` (case-insensitive) and return a Range per match.
export function findTextRanges(root: HTMLElement, query: string): Range[] {
  if (!query) return [];
  return findInIndex(buildTextIndex(root), query);
}

// Each channel (in-document search, PII review) has its own pair of named
// highlights, styled in index.css as ::highlight(<channel>-results) and
// ::highlight(<channel>-current).
export type HighlightChannel = 'search' | 'pii';

export function supportsHighlights(): boolean {
  return typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined';
}

// WebKit (macOS/Linux webviews) only repaints the ranges of the highlight that
// is currently registered: replacing or deleting a registry entry leaves the
// old highlight's pixels on screen until something else repaints them. So we
// register one pair of Highlight objects per channel for the page's lifetime
// and mutate them in place, and additionally force a repaint of the content.
const highlights = new Map<HighlightChannel, { all: Highlight; current: Highlight }>();

function getHighlights(channel: HighlightChannel): { all: Highlight; current: Highlight } | null {
  if (!supportsHighlights()) return null;
  let hl = highlights.get(channel);
  if (!hl) {
    const current = new Highlight();
    current.priority = channel === 'pii' ? 3 : 1; // paint the current match over the others
    const all = new Highlight();
    all.priority = channel === 'pii' ? 2 : 0;
    hl = { all, current };
    highlights.set(channel, hl);
  }
  if (CSS.highlights.get(`${channel}-results`) !== hl.all) CSS.highlights.set(`${channel}-results`, hl.all);
  if (CSS.highlights.get(`${channel}-current`) !== hl.current) CSS.highlights.set(`${channel}-current`, hl.current);
  return hl;
}

// Invalidate the painted pixels of `el` without touching layout: an opacity
// change repaints the element's whole layer, then is reverted next frame.
const repaintFrames = new WeakMap<HTMLElement, number>();
function forceRepaint(el: HTMLElement | null | undefined): void {
  if (!el) return;
  const pending = repaintFrames.get(el);
  if (pending !== undefined) cancelAnimationFrame(pending);
  el.style.opacity = '0.999';
  repaintFrames.set(
    el,
    requestAnimationFrame(() => {
      repaintFrames.delete(el);
      el.style.opacity = '';
    })
  );
}

// Fallback (no Highlight API): the current match is shown as the selection.
let fallbackSelection: Range | null = null;

function clearFallbackSelection(): void {
  const sel = window.getSelection();
  const fb = fallbackSelection;
  if (sel && fb && sel.rangeCount) {
    // Only drop the selection if it's still ours (the user may have selected
    // something else since). getRangeAt() can return a copy, so compare ends.
    try {
      const r = sel.getRangeAt(0);
      if (
        r.compareBoundaryPoints(Range.START_TO_START, fb) === 0 &&
        r.compareBoundaryPoints(Range.END_TO_END, fb) === 0
      ) {
        sel.removeAllRanges();
      }
    } catch {
      // Ranges in different documents/trees: not ours.
    }
  }
  fallbackSelection = null;
}

// Paint all matches inside `root`, with `current` emphasized.
export function paintHighlights(
  ranges: Range[],
  current: number,
  root?: HTMLElement | null,
  channel: HighlightChannel = 'search'
): void {
  paintRanges(channel, ranges, ranges[current] ?? null, root);
}

export function paintRanges(
  channel: HighlightChannel,
  ranges: Range[],
  cur: Range | null,
  root?: HTMLElement | null
): void {
  const hl = getHighlights(channel);
  if (hl) {
    hl.all.clear();
    hl.current.clear();
    for (const r of ranges) hl.all.add(r);
    if (cur) hl.current.add(cur);
    forceRepaint(root);
    return;
  }

  clearFallbackSelection();
  const sel = window.getSelection();
  if (sel && cur) {
    sel.removeAllRanges();
    sel.addRange(cur);
    fallbackSelection = cur;
  }
}

export function clearHighlights(root?: HTMLElement | null, channel: HighlightChannel = 'search'): void {
  paintRanges(channel, [], null, root);
}

// Bring `range` into view inside the scroll `container`: nested horizontally
// scrollable blocks (wide code blocks, tables) are scrolled first, then the
// container is scrolled so the match sits in the vertical middle.
export function scrollRangeIntoView(range: Range, container: HTMLElement): void {
  const margin = 24;
  let el: Element | null =
    range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;

  while (el && el !== container) {
    if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth) {
      const r = range.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      if (r.left < box.left + margin) el.scrollLeft -= box.left + margin - r.left;
      else if (r.right > box.right - margin) el.scrollLeft += r.right - (box.right - margin);
    }
    el = el.parentElement;
  }

  const r = range.getBoundingClientRect();
  const box = container.getBoundingClientRect();
  const top = container.scrollTop + (r.top - box.top) - container.clientHeight / 2 + r.height / 2;
  container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });

  if (r.left < box.left || r.right > box.right) {
    container.scrollLeft += r.left - box.left - margin;
  }
}
