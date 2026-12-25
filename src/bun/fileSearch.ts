// Finds a text in every supported file of a folder. Files are read a piece at a
// time, one after the other, in the order of the file tree. The webview polls
// searchFiles for the matching files and asks searchMatch for the lines around
// any one match, which are read back from disk.

import fs from 'fs';
import path from 'path';
import {
  MAX_FILE_MATCHES,
  type FileSearchResult,
  type SearchHit,
  type SearchSnippet,
  type SnippetLine,
} from '../shared/fileSearch';
import { searchRegExp } from '../shared/table';
import { bsonToJson, compareNames, isBsonPath, viewableType } from './files';
import { detectEncoding, fileBytes } from './table/csv';
import { ParquetSource } from './table/parquet';
import { breathe } from './table/source';

const PIECE = 1024 * 1024;
const SAMPLE = 256 * 1024;
const CONTEXT_LINES = 3;
const MAX_LINE = 400;
const BEFORE_MATCH = 120; // text kept before a match in a shortened line
const CELL_SEPARATOR = ' | ';
const WAIT_MS = 250;
const MAX_SEARCHES = 50;

// The lines of a snippet are cut out of `text` without copying whole lines,
// which can be as long as the file (minified JSON).
function cutLine(text: string, start: number, end: number, number: number, keep = start): { line: SnippetLine; from: number } {
  if (text[end - 1] === '\r' && end > start) end--;
  let from = end - start > MAX_LINE ? Math.max(start, keep - BEFORE_MATCH) : start;
  let to = Math.min(end, from + MAX_LINE);
  // Don't split a surrogate pair.
  if (from > start && /[\uDC00-\uDFFF]/.test(text[from])) from--;
  if (to < end && /[\uDC00-\uDFFF]/.test(text[to])) to++;
  return { line: { number, text: text.slice(from, to), cutStart: from > start, cutEnd: to < end }, from };
}

// One file's matches: positions only, so even a very common text stays small.
interface Matches {
  count: number;
  capped: boolean;
  snippet(match: number): Promise<SearchSnippet>;
}

type Pieces = (index: number) => string; // '' past the end

function filePieces(filePath: string, size: number): Pieces {
  const bytes = fileBytes(filePath, size);
  const { encoding, origin } = detectEncoding(bytes.read(0, SAMPLE));
  const decoder = new TextDecoder(encoding, { ignoreBOM: true });
  // Pieces end between characters, so where one starts is known once the piece
  // before it has been read (the search reads them in order).
  const starts = [origin];
  return (index) => {
    const start = starts[index];
    if (start === undefined || start >= size) return '';
    let buf = bytes.read(start, start + PIECE);
    if (start + buf.length < size) {
      let end = buf.length;
      if (encoding === 'utf-8') {
        // At most 3 bytes back; more means the text isn't valid UTF-8 anyway.
        let lead = end - 1;
        while (lead > end - 4 && (buf[lead] & 0xc0) === 0x80) lead--;
        const width = buf[lead] >= 0xf0 ? 4 : buf[lead] >= 0xe0 ? 3 : buf[lead] >= 0xc0 ? 2 : 1;
        if (lead + width > end) end = lead;
      } else if (encoding !== 'windows-1252') {
        end -= end % 2;
        const high = buf[encoding === 'utf-16le' ? end - 1 : end - 2];
        if (high >= 0xd8 && high < 0xdc) end -= 2;
      }
      buf = buf.subarray(0, end);
    }
    starts[index + 1] = start + buf.length;
    return decoder.decode(buf);
  };
}

function countLineBreaks(text: string, eol: string, end = text.length): number {
  let n = 0;
  for (let i = text.indexOf(eol); i !== -1 && i < end; i = text.indexOf(eol, i + 1)) n++;
  return n;
}

async function searchText(read: Pieces, re: RegExp, length: number, cancelled: () => boolean): Promise<Matches> {
  // Each match: its piece, and where it starts in it.
  const pieceOf: number[] = [];
  const at: number[] = [];
  const firstLine = [0]; // line breaks before each piece
  let eol = '\n';
  let capped = false;
  let tail = ''; // end of the previous piece, for matches that span two
  let previousLength = 0;

  for (let p = 0; !capped && !cancelled(); p++) {
    const text = read(p);
    if (!text) break;
    if (p === 0 && !text.includes('\n') && text.includes('\r')) eol = '\r';
    const hay = tail + text;
    let end = 0;
    re.lastIndex = 0;
    for (let m = re.exec(hay); m; m = re.exec(hay)) {
      if (at.length === MAX_FILE_MATCHES) {
        capped = true;
        break;
      }
      const start = m.index - tail.length;
      pieceOf.push(start < 0 ? p - 1 : p);
      at.push(start < 0 ? previousLength + start : start);
      end = m.index + m[0].length;
    }
    tail = hay.slice(Math.max(end, hay.length - (length - 1)));
    previousLength = text.length;
    firstLine[p + 1] = firstLine[p] + countLineBreaks(text, eol);
    await breathe();
  }

  return {
    count: at.length,
    capped,
    async snippet(match) {
      const p = pieceOf[match];
      const before = p > 0 ? read(p - 1) : '';
      const current = read(p); // sets where the next piece starts
      const text = before + current + read(p + 1);
      const start = before.length + at[match];
      re.lastIndex = start;
      const found = re.exec(text);
      if (!found || found.index !== start) throw new Error('The file changed since the search');

      const lineStart = text.lastIndexOf(eol, start) + 1;
      const lineEnd = (from: number) => {
        const i = text.indexOf(eol, from);
        return i === -1 ? text.length : i;
      };
      const number = firstLine[Math.max(0, p - 1)] + countLineBreaks(text, eol, lineStart) + 1;
      const lines: SnippetLine[] = [];
      let s = lineStart;
      while (lines.length < CONTEXT_LINES && s > 0) {
        const end = s - 1;
        s = end > 0 ? text.lastIndexOf(eol, end - 1) + 1 : 0;
        lines.unshift(cutLine(text, s, end, number - lines.length - 1).line);
      }
      const line = lines.length;
      const cut = cutLine(text, lineStart, lineEnd(start), number, start);
      lines.push(cut.line);
      for (let n = 1, e = lineEnd(start); n <= CONTEXT_LINES && e + 1 < text.length; n++) {
        const from = e + 1;
        e = lineEnd(from);
        lines.push(cutLine(text, from, e, number + n).line);
      }
      const from = start - cut.from;
      return { lines, line, start: from, end: Math.min(from + found[0].length, cut.line.text.length) };
    },
  };
}

// Parquet has no lines: its rows are shown as lines of cells.
async function searchParquet(filePath: string, size: number, re: RegExp, cancelled: () => boolean): Promise<Matches> {
  const source = await ParquetSource.open(filePath, size);
  const matches: { row: number; column: number; at: number }[] = [];
  let capped = false;
  for await (const batch of source.batches(cancelled)) {
    const found: typeof matches = [];
    for (let column = 0; column < batch.width && !cancelled(); column++) {
      const cells = await batch.column(column);
      const limit = found.length + MAX_FILE_MATCHES + 1 - matches.length;
      for (let i = 0; i < cells.length && found.length < limit; i++) {
        if ((i & 8191) === 0) await breathe();
        const cell = cells[i];
        if (cell === null) continue;
        re.lastIndex = 0;
        for (let m = re.exec(cell); m && found.length < limit; m = re.exec(cell)) {
          found.push({ row: batch.start + i, column, at: m.index });
        }
      }
    }
    found.sort((a, b) => a.row - b.row || a.column - b.column || a.at - b.at);
    for (const m of found) {
      if (matches.length === MAX_FILE_MATCHES) {
        capped = true;
        break;
      }
      matches.push(m);
    }
    if (capped) break;
  }

  return {
    count: matches.length,
    capped,
    async snippet(match) {
      const { row, column, at } = matches[match];
      const from = Math.max(0, row - CONTEXT_LINES);
      const to = Math.min(source.rowCount, row + CONTEXT_LINES + 1);
      const rows = await source.readRows(Array.from({ length: to - from }, (_, i) => from + i));
      let start = 0;
      let end = 0;
      const lines = rows.map((cells, i) => {
        const text = cells.map((c) => c ?? '').join(CELL_SEPARATOR).replace(/[\r\n]/g, ' ');
        if (from + i !== row) return cutLine(text, 0, text.length, from + i + 1).line;
        const cellStart = cells.slice(0, column).reduce((n, c) => n + (c?.length ?? 0) + CELL_SEPARATOR.length, 0);
        re.lastIndex = at;
        const length = re.exec(cells[column] ?? '')?.[0].length ?? 0;
        const cut = cutLine(text, 0, text.length, row + 1, cellStart + at);
        start = cellStart + at - cut.from;
        end = Math.min(start + length, cut.line.text.length);
        return cut.line;
      });
      return { lines, line: row - from, start, end, column: source.columns[column]?.name };
    },
  };
}

// Every supported file under `dir`, in tree order (folders first). Like the
// tree, folders starting with a dot are left out.
async function listFiles(dir: string, skip: Set<string>, cancelled: () => boolean): Promise<string[]> {
  const files: string[] = [];
  const visit = async (folder: string, isRoot: boolean) => {
    if (cancelled()) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true });
    } catch (error) {
      if (isRoot) throw error;
      return; // e.g. no permission: the tree shows such a folder as empty
    }
    entries.sort((a, b) => compareNames(a.name, b.name));
    for (const e of entries) {
      const full = path.join(folder, e.name);
      if (e.isDirectory() && !e.name.startsWith('.') && !skip.has(full.toLowerCase())) await visit(full, false);
    }
    for (const e of entries) {
      if (e.isFile() && viewableType(e.name)) files.push(path.join(folder, e.name));
    }
    await breathe();
  };
  await visit(dir, true);
  return files;
}

class FileSearch {
  private readonly hits: SearchHit[] = [];
  private readonly matches: { version: string; matches: Matches }[] = [];
  private readonly re: RegExp;
  private matchCount = 0;
  private capped = false;
  private scanned = 0;
  private fileCount = 0;
  private failed: string[] = [];
  private done = false;
  private cancelled = false;
  private error: string | undefined;

  constructor(private readonly dirPath: string, private readonly text: string, skipFolders: string[]) {
    this.re = searchRegExp({ text, matchCase: false, wholeWord: false, regex: false })!;
    this.run(new Set(skipFolders.map((p) => path.normalize(p).toLowerCase())))
      .catch((error) => { this.error = `Failed to search the folder: ${(error as Error).message}`; })
      .finally(() => { this.done = true; });
  }

  cancel(): void {
    this.cancelled = true;
  }

  private version(filePath: string): { size: number; version: string } {
    const { size, mtimeMs } = fs.statSync(filePath);
    return { size, version: `${size}:${mtimeMs}` };
  }

  private async run(skip: Set<string>): Promise<void> {
    const isCancelled = () => this.cancelled;
    const files = await listFiles(this.dirPath, skip, isCancelled);
    this.fileCount = files.length;
    for (const file of files) {
      if (this.cancelled) return;
      const relativePath = path.relative(this.dirPath, file).replaceAll('\\', '/');
      try {
        const { size, version } = this.version(file);
        if (size > 0) {
          const matches = await this.searchFile(file, size, isCancelled);
          if (this.cancelled) return;
          if (matches.count) {
            this.hits.push({
              file: this.matches.length,
              path: file,
              relativePath,
              type: viewableType(file)!,
              count: matches.count,
              capped: matches.capped,
              first: await matches.snippet(0),
            });
            this.matches.push({ version, matches });
            this.matchCount += matches.count;
            this.capped ||= matches.capped;
          }
        }
      } catch (error) {
        this.failed.push(`${relativePath}: ${(error as Error).message}`);
      }
      this.scanned++;
      await breathe();
    }
  }

  private async searchFile(file: string, size: number, cancelled: () => boolean): Promise<Matches> {
    if (/\.parquet$/i.test(file)) return searchParquet(file, size, this.re, cancelled);
    if (!isBsonPath(file)) return searchText(filePieces(file, size), this.re, this.text.length, cancelled);

    // BSON is searched as the viewer shows it. The decoded text isn't kept:
    // looking up a match decodes the file again.
    let text: string | null = null;
    const read: Pieces = (i) => {
      text ??= bsonToJson(file);
      return text.slice(i * PIECE, (i + 1) * PIECE);
    };
    const matches = await searchText(read, this.re, this.text.length, cancelled);
    return {
      ...matches,
      snippet: async (n) => {
        try {
          return await matches.snippet(n);
        } finally {
          text = null;
        }
      },
    };
  }

  async page(offset: number, limit: number): Promise<FileSearchResult> {
    const deadline = performance.now() + WAIT_MS;
    while (!this.done && performance.now() < deadline) {
      if (limit > 0 && this.hits.length >= offset + limit) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const { error, matchCount, capped, scanned, fileCount, failed, done } = this;
    return {
      error, matchCount, capped, scanned, fileCount, failed, done,
      hits: this.hits.slice(offset, offset + limit),
      hitCount: this.hits.length,
    };
  }

  async match(file: number, match: number): Promise<SearchSnippet> {
    const found = this.matches[file];
    if (!found || this.version(this.hits[file].path).version !== found.version) {
      throw new Error('The file changed since the search');
    }
    return found.matches.snippet(match);
  }
}

const searches = new Map<string, FileSearch>(); // oldest first

export function closeSearch(id: string): void {
  searches.get(id)?.cancel();
  searches.delete(id);
}

// Starts the search on the first call with a new `id`.
export async function searchFiles(params: {
  id: string;
  dirPath: string;
  text: string;
  skipFolders: string[];
  offset: number;
  limit: number;
}): Promise<FileSearchResult> {
  let search = searches.get(params.id);
  if (!search) {
    search = new FileSearch(params.dirPath, params.text, params.skipFolders);
    searches.set(params.id, search);
    for (const old of searches.keys()) {
      if (searches.size <= MAX_SEARCHES) break;
      closeSearch(old);
    }
  }
  return search.page(params.offset, params.limit);
}

export async function searchMatch(params: { id: string; file: number; match: number }): Promise<{ snippet?: SearchSnippet; error?: string }> {
  try {
    const search = searches.get(params.id);
    if (!search) throw new Error('This search is no longer available');
    return { snippet: await search.match(params.file, params.match) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}
