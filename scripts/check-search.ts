// Checks the search across all files of a folder on generated data, against a
// plain search of the same text. Usage: bun run test:search [folder text]
// (with a folder and a text: runs that search and prints its timing instead).
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { BSON } from 'bson';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { closeSearch, searchFiles, searchMatch } from '../src/bun/fileSearch';
import { MAX_FILE_MATCHES, type FileSearchResult, type SearchHit, type SearchSnippet } from '../src/shared/fileSearch';

let checks = 0;
let failed = 0;
function same(what: string, actual: unknown, expected: unknown): void {
  checks++;
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a === e) return;
  failed++;
  console.log(`FAIL ${what}\n     expected ${e?.slice(0, 400)}\n     actual   ${a?.slice(0, 400)}`);
}

let ids = 0;
async function search(dirPath: string, text: string, skipFolders: string[] = [], pageSize = 100): Promise<FileSearchResult & { id: string }> {
  const id = String(++ids);
  const hits: SearchHit[] = [];
  for (;;) {
    const r = await searchFiles({ id, dirPath, text, skipFolders, offset: hits.length, limit: pageSize });
    hits.push(...r.hits);
    if (r.error || (r.done && hits.length >= r.hitCount)) return { ...r, hits, id };
  }
}

async function snippet(id: string, file: number, match: number): Promise<SearchSnippet> {
  const r = await searchMatch({ id, file, match });
  if (!r.snippet) throw new Error(r.error);
  return r.snippet;
}

const marked = (s: SearchSnippet) => s.lines[s.line].text.slice(s.start, s.end);

// Every match of `text` in one file's content, with its line and neighbours.
function expected(content: string, text: string, eol = '\n') {
  const lines = content.split(eol);
  if (lines[lines.length - 1] === '') lines.pop();
  const clean = lines.map((l) => l.replace(/\r$/, ''));
  const out: { line: number; from: number; around: string[]; column: number }[] = [];
  clean.forEach((l, i) => {
    const lower = l.toLowerCase();
    for (let at = lower.indexOf(text.toLowerCase()); at !== -1; at = lower.indexOf(text.toLowerCase(), at + text.length)) {
      const from = Math.max(0, i - 3);
      out.push({ line: i + 1, from: from + 1, around: clean.slice(from, i + 4), column: at });
    }
  });
  return out;
}

async function checkFile(what: string, dir: string, content: string, text: string, eol = '\n', sample = Infinity): Promise<void> {
  const want = expected(content, text, eol);
  const r = await search(dir, text);
  same(`${what}: matches`, [r.matchCount, r.failed], [want.length, []]);
  if (r.matchCount !== want.length) return;
  const step = Math.max(1, Math.floor(want.length / sample));
  for (let n = 0; n < want.length; n += step) {
    const s = await snippet(r.id, 0, n);
    const w = want[n];
    same(`${what}: match ${n}`, [marked(s).toLowerCase(), s.lines[s.line].number, s.lines[0].number], [text.toLowerCase(), w.line, w.from]);
    same(`${what}: lines of match ${n}`, s.lines.map((l) => l.text), w.around.map((l, i) => (l.length <= 400 ? l : s.lines[i].text)));
    const line = s.lines[s.line];
    if (!line.cutStart) same(`${what}: position of match ${n}`, s.start, w.column);
    if (n === 0) same(`${what}: first`, r.hits[0].first, s);
  }
  closeSearch(r.id);
}

async function check(root: string): Promise<void> {
  const folder = (files: Record<string, string | Uint8Array>) => {
    const dir = mkdtempSync(join(root, 'd-'));
    for (const [name, data] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), data);
    }
    return dir;
  };

  // Which files, and in which order.
  const dir = folder({
    'b.md': 'Needle', 'a10.json': '"needle"', 'a2.html': 'x NEEDLE needle', 'sub/deep/c.csv': 'h\nneedle\n', 'sub/x.mmd': 'needle',
    'hid/d.svg': 'needle', '.git/e.md': 'needle', 'f.txt': 'needle', 'none.md': 'nothing', 'empty.md': '', 'broken.bson': 'needle',
  });
  const r = await search(dir, 'needle', [], 2);
  same('files', r.hits.map((h) => [h.relativePath, h.type, h.count]), [
    ['hid/d.svg', 'svg', 1], ['sub/deep/c.csv', 'table', 1], ['sub/x.mmd', 'mermaid', 1], ['a2.html', 'html', 2], ['a10.json', 'json', 1], ['b.md', 'markdown', 1],
  ]);
  same('totals', [r.hitCount, r.matchCount, r.scanned, r.fileCount, r.failed.length], [6, 7, 9, 9, 1]);
  same('skipped folder', (await search(dir, 'needle', [join(dir, 'HID')])).hits.length, 5);
  same('special characters', (await search(dir, 'x n.*')).hitCount, 0);
  same('missing folder', !!(await search(join(dir, 'nope'), 'x')).error, true);
  appendFileSync(join(dir, 'a2.html'), 'more');
  same('changed file', !!(await searchMatch({ id: r.id, file: 3, match: 1 })).error, true);
  closeSearch(r.id);
  same('closed search', !!(await searchMatch({ id: r.id, file: 3, match: 1 })).error, true);

  // Small files, line by line.
  for (const [name, content, eol] of [
    ['start and end', 'needle\nb\nc\nd\ne\nneedle', '\n'],
    ['blank lines', '\n\nneedle\n\n\n\n\nneedle needle\n', '\n'],
    ['CRLF', 'a\r\nb needle\r\n\r\nneedle\r\nx\r\n', '\n'],
    ['CR', 'a\rb needle\rc\rneedle\r', '\r'],
  ] as const) await checkFile(name, folder({ 'a.md': content }), content, 'needle', eol);
  await checkFile('repeating text', folder({ 'a.md': 'aaaaa' }), 'aaaaa', 'aa');
  const vietnamese = 'Hà Nội\nĐÀ NẴNG và đà nẵng\n';
  await checkFile('accents', folder({ 'a.md': vietnamese }), vietnamese, 'đà nẵng');

  // Files of several 1 MB pieces, in every encoding, with matches everywhere —
  // including across the places where pieces meet.
  let seed = 11;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const random = (words: string[], length: number, eol: string) => {
    let s = '';
    while (s.length < length) s += words[rnd(words.length)] + (rnd(9) ? ' ' : eol);
    return s;
  };
  const wide = random(['漢字', 'é', '😀😀', 'ascii', 'Đường', 'x'], 1_500_000, '\n');
  const latin = random(['né', 'ascii', 'x', 'façade'], 2_300_000, '\r\n');
  const withNeedles = (s: string, needle: string) => s.replace(/ /g, (c) => (rnd(1500) ? c : ` ${needle} `));
  const a = withNeedles(wide, 'tìm😀thấy');
  await checkFile('UTF-8', folder({ 'a.md': a }), a, 'tìm😀thấy', '\n', 40);
  await checkFile('UTF-8 BOM', folder({ 'a.json': `\ufeff${a}` }), a, 'tìm😀thấy', '\n', 5);
  await checkFile('UTF-16', folder({ 'a.csv': Buffer.from(`\ufeff${a}`, 'utf16le') }), a, 'tìm😀thấy', '\n', 20);
  const l = withNeedles(latin, 'café crème');
  await checkFile('Latin-1', folder({ 'a.csv': Buffer.from(l, 'latin1') }), l, 'café crème', '\n', 20);

  // A match at every offset around the end of a piece.
  for (let shift = -12; shift <= 3; shift++) {
    for (const [fill, needle] of [['a', 'needle'], ['é', 'nộ😀i']] as const) {
      const size = Buffer.byteLength(fill);
      const content = `${fill.repeat(Math.floor((1024 * 1024 + shift) / size))}${needle}\nend ${needle}\n`;
      await checkFile(`piece end ${shift} ${needle}`, folder({ 'a.md': content }), content, needle);
    }
  }

  // One line as long as the file.
  const longLine = `${'x'.repeat(2_500_000)}needle${'y'.repeat(1_000_000)}`;
  const long = await search(folder({ 'a.json': longLine }), 'needle');
  const cut = long.hits[0].first;
  same('long line', [cut.lines.length, cut.lines[0].text.length, marked(cut), cut.lines[0].cutStart, cut.lines[0].cutEnd], [1, 400, 'needle', true, true]);

  // Very common text.
  const many = await search(folder({ 'a.md': 'needle\n'.repeat(MAX_FILE_MATCHES + 5), 'b.md': 'needle\n'.repeat(MAX_FILE_MATCHES) }), 'needle');
  same('many matches', many.hits.map((h) => [h.count, h.capped]), [[MAX_FILE_MATCHES, true], [MAX_FILE_MATCHES, false]]);
  same('last of many', (await snippet(many.id, 1, MAX_FILE_MATCHES - 1)).lines.map((x) => x.number), [9997, 9998, 9999, 10000]);

  // BSON is searched as its JSON.
  const bson = await search(folder({ 'a.bson': Buffer.concat([BSON.serialize({ name: 'Needle', n: 1 }), BSON.serialize({ name: 'other needle' })]) }), 'needle');
  same('BSON', [bson.hits[0].count, bson.hits[0].type], [2, 'json']);
  const second = await snippet(bson.id, 0, 1);
  same('BSON match', [second.lines[second.line].text, second.lines[second.line].number], ['    "name": "other needle"', 7]);

  // Parquet: rows instead of lines.
  const rows = Array.from({ length: 5000 }, (_, i) => i);
  const parquet = await search(folder({
    'a.parquet': new Uint8Array(parquetWriteBuffer({
      rowGroupSize: 1000,
      columnData: [
        { name: 'id', data: rows, type: 'INT32' },
        { name: 'text', data: rows.map((i) => (i === 1000 ? 'a needle\nand Needle' : i === 4999 ? 'needle' : `row ${i}`)), type: 'STRING' },
        { name: 'other', data: rows.map((i) => (i === 1000 ? 'needle' : null)), type: 'STRING' },
      ],
    })),
  }), 'needle');
  same('Parquet', parquet.hits.map((h) => h.count), [4]);
  const found = await Promise.all([0, 1, 2, 3].map((n) => snippet(parquet.id, 0, n)));
  same('Parquet matches', found.map((s) => [marked(s), s.start, s.column, s.lines[s.line].number]), [
    ['needle', 9, 'text', 1001], ['Needle', 20, 'text', 1001], ['needle', 29, 'other', 1001], ['needle', 7, 'text', 5000],
  ]);
  same('Parquet rows', found[0].lines.map((x) => x.text), [
    '997 | row 997 | ', '998 | row 998 | ', '999 | row 999 | ', '1000 | a needle and Needle | needle', '1001 | row 1001 | ', '1002 | row 1002 | ', '1003 | row 1003 | ',
  ]);
}

async function measure(dir: string, text: string): Promise<void> {
  let worst = 0;
  let last = performance.now();
  setInterval(() => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; }, 1);
  const start = performance.now();
  const r = await search(dir, text);
  console.log(`${r.matchCount}${r.capped ? '+' : ''} matches in ${r.hitCount} of ${r.fileCount} files, ${r.failed.length} unreadable`);
  console.log(`${(performance.now() - start).toFixed(0)} ms, longest block ${worst.toFixed(0)} ms, memory ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
  process.exit(r.error ? 1 : 0);
}

const [, , folderArg, textArg] = process.argv;
if (folderArg && textArg) await measure(folderArg, textArg);
const root = mkdtempSync(join(tmpdir(), 'check-search-'));
try {
  await check(root);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`${checks - failed}/${checks} checks passed`);
process.exit(failed ? 1 : 0);
