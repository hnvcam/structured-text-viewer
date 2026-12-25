// Text search across every supported file of a folder: types shared by the bun
// side, which runs it, and the results tab.

import type { FileTreeItem } from './rpc';

// Files listed at first, and added by each "show more".
export const SEARCH_PAGE_SIZE = 100;
// Matches kept per file; a file with more is not read any further.
export const MAX_FILE_MATCHES = 10_000;

export interface SnippetLine {
  number: number; // line in the file, or row of a Parquet file; from 1
  text: string;
  // Long lines are shortened.
  cutStart: boolean;
  cutEnd: boolean;
}

// A match with the lines around it.
export interface SearchSnippet {
  lines: SnippetLine[];
  line: number; // index in `lines` of the match...
  start: number; // ...and where it is within that line's text
  end: number;
  column?: string; // Parquet: the column the match is in
}

export interface SearchHit {
  file: number; // for searchMatch
  path: string;
  relativePath: string;
  type: Exclude<FileTreeItem['type'], 'folder'>;
  count: number;
  capped: boolean; // there are more than `count` matches
  first: SearchSnippet;
}

export interface FileSearchResult {
  error?: string;
  // Matching files [offset, …) found so far; ask again until `done`.
  hits: SearchHit[];
  hitCount: number;
  matchCount: number;
  capped: boolean; // some file has more matches than were counted
  scanned: number;
  fileCount: number;
  failed: string[]; // files that couldn't be read
  done: boolean;
}
