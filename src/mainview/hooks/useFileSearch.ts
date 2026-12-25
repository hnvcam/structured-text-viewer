import { useCallback, useEffect, useRef, useState } from 'react';
import { rpc } from '../rpcClient';
import { SEARCH_PAGE_SIZE, type FileSearchResult, type SearchHit } from '../../shared/fileSearch';

export interface FileSearch {
  // The bun side's id of the search `hits` came from.
  searchId: string;
  // Latest progress and totals; `result.hits` is only the last batch — use `hits`.
  result: FileSearchResult | null;
  hits: SearchHit[];
  showMore: () => void;
}

const EMPTY: Omit<FileSearch, 'showMore'> = { searchId: '', result: null, hits: [] };
let nextId = 0;

// Searches all files of a folder in the bun process and collects the matching
// files as they are found, a page at a time. Searches again when `run` changes.
export function useFileSearch(dirPath: string, text: string, skipFolders: string[], run: number): FileSearch {
  const [state, setState] = useState(EMPTY);
  const showMoreRef = useRef<() => void>(() => {});
  const skipKey = JSON.stringify(skipFolders);

  useEffect(() => {
    // Date.now(): ids must not repeat after the page reloads.
    const searchId = `${Date.now()}-${++nextId}`;
    let cancelled = false;
    let hits: SearchHit[] = [];
    let wanted = SEARCH_PAGE_SIZE;
    let polling = false;
    setState(EMPTY);

    const poll = async () => {
      if (polling) return;
      polling = true;
      try {
        for (;;) {
          const result = await rpc.request.searchFiles({
            id: searchId, dirPath, text, skipFolders, offset: hits.length, limit: wanted - hits.length,
          });
          if (cancelled) return;
          if (result.hits.length) hits = [...hits, ...result.hits];
          setState({ searchId, result, hits });
          if (result.error || (result.done && hits.length >= Math.min(wanted, result.hitCount))) return;
        }
      } catch (error) {
        if (cancelled) return;
        setState((prev) => ({
          ...prev,
          result: {
            hitCount: 0, matchCount: 0, capped: false, scanned: 0, fileCount: 0, failed: [],
            ...prev.result,
            hits: [], done: true, error: `The search failed: ${(error as Error).message}`,
          },
        }));
      } finally {
        polling = false;
      }
    };
    showMoreRef.current = () => {
      wanted = hits.length + SEARCH_PAGE_SIZE;
      void poll();
    };
    void poll();

    return () => {
      cancelled = true;
      rpc.request.closeSearch({ id: searchId }).catch(() => {});
    };
    // skipFolders is covered by skipKey
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirPath, text, skipKey, run]);

  const showMore = useCallback(() => showMoreRef.current(), []);
  return { ...state, showMore };
}
