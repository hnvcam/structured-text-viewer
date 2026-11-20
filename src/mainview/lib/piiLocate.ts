// Map PII hits (source offsets) to DOM Ranges in a viewer, for highlighting.
//
// - 'source':   the content is shown verbatim in one text node (SourceView),
//               so offsets map 1:1.
// - 'rendered': rendered Markdown. The k-th hit with a given text is paired
//               with the k-th occurrence of that text on screen. Text that
//               isn't rendered (link targets, comments) gets no range.
// - 'json':     the JSON tree. Each hit is looked up inside its value's row
//               (data-json-path); rows of collapsed nodes aren't in the DOM.

import type { PiiHit } from './pii';
import { buildTextIndex, findInIndex } from './textSearch';

export type PiiLocateMode = 'source' | 'rendered' | 'json';

function firstTextNode(root: Node): Text | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  return walker.nextNode() as Text | null;
}

function locateSource(root: HTMLElement, hits: PiiHit[]): (Range | null)[] {
  const node = firstTextNode(root);
  const len = node?.length ?? 0;
  return hits.map((h) => {
    if (!node || h.end > len) return null;
    const r = document.createRange();
    r.setStart(node, h.start);
    r.setEnd(node, h.end);
    return r;
  });
}

function locateRendered(root: HTMLElement, hits: PiiHit[]): (Range | null)[] {
  const index = buildTextIndex(root);
  const cache = new Map<string, Range[]>();
  return hits.map((h) => {
    const needle = h.display.toLowerCase();
    let ranges = cache.get(needle);
    if (!ranges) {
      ranges = findInIndex(index, needle);
      cache.set(needle, ranges);
    }
    return ranges[h.occurrence] ?? null;
  });
}

function locateJson(root: HTMLElement, hits: PiiHit[]): (Range | null)[] {
  return hits.map((h) => {
    if (!h.path) return null;
    const row = root.querySelector(`[data-json-path="${CSS.escape(h.path)}"]`);
    const value = row?.querySelector<HTMLElement>('[data-json-value]');
    if (!value) return null;
    const found = findInIndex(buildTextIndex(value), h.display)[h.occurrence];
    if (found) return found;
    // Numbers can be displayed differently from their source (1.0 -> 1).
    const r = document.createRange();
    r.selectNodeContents(value);
    return r;
  });
}

export function locateHits(mode: PiiLocateMode, root: HTMLElement, hits: PiiHit[]): (Range | null)[] {
  if (!hits.length) return [];
  if (mode === 'source') return locateSource(root, hits);
  if (mode === 'json') return locateJson(root, hits);
  return locateRendered(root, hits);
}
