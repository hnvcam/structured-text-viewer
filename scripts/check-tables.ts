// Checks reading and querying of table files (CSV family, Parquet) on
// generated data. Usage: bun run test:table [--large]
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { parseRows } from '../src/bun/table/csv';
import { queryTable } from '../src/bun/table/query';
import type { TableOptions, TableQuery, TableResult, TableRow } from '../src/shared/table';

const dir = mkdtempSync(join(tmpdir(), 'check-tables-'));
let failed = 0;
let checks = 0;

function same(what: string, actual: unknown, expected: unknown): void {
  checks++;
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a === e) return;
  failed++;
  console.log(`FAIL ${what}\n     expected ${e?.slice(0, 400)}\n     actual   ${a?.slice(0, 400)}`);
}

const file = (name: string, data: string | Uint8Array) => {
  const p = join(dir, name);
  writeFileSync(p, data);
  return p;
};

// Poll like the viewer does, until `limit` rows (or all) are in and it's done.
async function run(filePath: string, query: Partial<TableQuery> = {}, limit = 100, options: TableOptions = {}, start = 0): Promise<TableResult> {
  const rows: TableRow[] = [];
  for (;;) {
    const r = await queryTable({
      filePath, options, offset: start + rows.length, limit: limit - rows.length,
      query: { search: null, filters: [], sort: null, ...query },
    });
    rows.push(...r.rows);
    if (r.error || r.queryError || (r.done && rows.length >= Math.min(limit, Math.max(0, r.total - start)))) return { ...r, rows };
  }
}
const cells = (r: TableResult) => r.rows.map((x) => x.cells);
const col = (r: TableResult, c: number) => r.rows.map((x) => x.cells[c]);
const find = (text: string, o = {}) => ({ search: { text, matchCase: false, wholeWord: false, regex: false, ...o } });

async function checkCsv(): Promise<void> {
  same('quotes', parseRows('a,"b,""c""\nd",e\r\n"x"y,,"z\r"\r\n', ',', '\n', true), [['a', 'b,"c"\nd', 'e'], ['xy', '', 'z\r']]);
  same('last field empty', parseRows('a,', ',', '\n', true), [['a', '']]);

  // Random tables: row index and parser must agree on every boundary.
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const ALPHABET = ['a', 'é', '漢', '"', ',', '\n', '\r\n', ' ', '1', '😀'];
  for (let t = 0; t < 300; t++) {
    const table = Array.from({ length: 1 + rnd(30) }, () =>
      Array.from({ length: 3 }, () => Array.from({ length: rnd(6) }, () => ALPHABET[rnd(ALPHABET.length)]).join('')));
    const eol = rnd(2) ? '\n' : '\r\n';
    const text = table.map((r) => r.map((v) => (/["\n\r,]/.test(v) || rnd(2) ? `"${v.replaceAll('"', '""')}"` : v)).join(',')).join(eol) + (rnd(2) ? eol : '');
    same(`random table ${t}`, cells(await run(file(`r${t}.csv`, text), {}, 100, { header: false, delimiter: ',' })), table);
  }
  // Text that isn't valid CSV: index and parser must still agree.
  for (let t = 0; t < 300; t++) {
    const text = 'h\n' + Array.from({ length: 60 }, () => ALPHABET[rnd(ALPHABET.length)]).join('');
    const r = await run(file(`g${t}.csv`, text), {}, 1000, { delimiter: ',' });
    same(`garbage ${t}: row count`, r.rows.length, r.total);
    if ((text.split('"').length - 1) === 0) same(`garbage ${t}`, cells(r), parseRows(text, ',', '\n', true).slice(1));
  }

  same('unclosed quote affects one row', cells(await run(file('u.csv', 'a,b\n1,2\n"3,4\n5,6\n7,8'))), [['1', '2'], ['"3', '4'], ['5', '6'], ['7', '8']]);
  same('semicolons', cells(await run(file('s.csv', 'a;b\n1,5;x\n2,5;y\n'))), [['1,5', 'x'], ['2,5', 'y']]);
  same('tsv', cells(await run(file('t.tsv', 'a\tb\n1,2\tx\n'))), [['1,2', 'x']]);
  same('psv', cells(await run(file('t.psv', 'a|b\n1|x\n'))), [['1', 'x']]);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('tên\tb\nNguyễn\tx\n', 'utf16le')]);
  const u16 = await run(file('u16.csv', utf16));
  same('utf-16', [u16.columns[0].name, cells(u16)], ['tên', [['Nguyễn', 'x']]]);
  same('utf-8 bom', (await run(file('bom.csv', '\uFEFFa,b\n1,2\n'))).columns[0].name, 'a');
  same('latin-1', cells(await run(file('l1.csv', Buffer.from('a,b\ncaf\xe9,x\n', 'latin1')))), [['café', 'x']]);
  same('cr only', cells(await run(file('cr.csv', 'a,b\r1,2\r3,4\r'))), [['1', '2'], ['3', '4']]);
  same('ragged', cells(await run(file('rag.csv', 'a,b\n1\n1,2,3\n'))), [['1'], ['1', '2', '3']]);
  same('empty file', [(await run(file('e.csv', ''))).total, (await run(file('e.csv', ''))).error], [0, undefined]);
  same('header only', (await run(file('h.csv', 'a,b\n'))).total, 0);
  same('missing file', !!(await run(join(dir, 'none.csv'))).error, true);

  // Larger than one read chunk, with paging, search, filters and sort.
  const lines = ['id,name,qty,when'];
  for (let i = 1; i <= 250_000; i++) {
    lines.push(`${i},${i % 1000 === 0 ? '"Needle, ""big"""' : `item ${i}`},${i % 7 ? (i * 37) % 1000 : ''},2024-01-${String((i % 28) + 1).padStart(2, '0')}`);
  }
  const big = file('big.csv', lines.join('\n'));
  let r = await run(big);
  same('first page', [r.rows.length, r.total, r.rows[0].cells[0], r.rows[99].cells[0], r.columns.map((c) => c.type)],
    [100, 250_000, '1', '100', ['number', 'text', 'number', 'date']]);
  r = await run(big, {}, 100, {}, 249_950);
  same('last page', [r.rows.length, r.rows[49].cells[0]], [50, '250000']);
  r = await run(big, find('needle, "BIG"'));
  same('search', [r.total, col(r, 0).slice(0, 2), r.rows[0].index], [250, ['1000', '2000'], 999]);
  r = await run(big, find('needle, "BIG"'), 100, {}, 200);
  same('search, third page', [r.rows.length, r.rows[49].cells[0]], [50, '250000']);
  same('search, match case', (await run(big, find('needle', { matchCase: true }))).total, 0);
  same('search, whole word', (await run(big, find('item 25', { wholeWord: true }))).total, 1);
  same('search, regex', (await run(big, find('^item 2499\\d\\d$', { regex: true }))).total, 100);
  same('search, bad regex', !!(await run(big, find('(', { regex: true }))).queryError, true);
  r = await run(big, { filters: [{ column: 0, op: 'gt', value: '249,990' }, { column: 2, op: 'notEmpty', value: '' }], sort: { column: 0, desc: true } });
  same('filter and sort', [r.total, r.rows[0].cells[0]], [8, '250000']);
  r = await run(big, { sort: { column: 2, desc: false } });
  const qty = col(await run(big, { sort: { column: 2, desc: true } }, 250_000), 2);
  same('sort, blanks last', [r.rows[0].cells[2], qty[0], qty[249_999]], ['0', '999', '']);
  same('sort is stable', col(r, 0).map(Number).every((v, i, a) => !i || v > a[i - 1]), true);
  appendFileSync(big, '\n250001,new,1,2024-01-01');
  same('changed file', (await run(big)).total, 250_001);

  r = await run(file('ids.csv', 'id\n9007199254740993\n9007199254740992\n-5\nabc\n00012\n10\n\n'), { sort: { column: 0, desc: false } });
  same('sort long ids', col(r, 0), ['-5', '10', '00012', '9007199254740992', '9007199254740993', 'abc', '']);
  same('equals long id', (await run(join(dir, 'ids.csv'), { filters: [{ column: 0, op: 'equals', value: '9007199254740993' }] })).total, 1);
}

async function checkParquet(): Promise<void> {
  const n = 25_000;
  const range = <T,>(fn: (i: number) => T) => Array.from({ length: n }, (_, i) => fn(i));
  const buffer = parquetWriteBuffer({
    rowGroupSize: 10_000,
    columnData: [
      { name: 'id', data: range((i) => BigInt(i) + 9007199254740990n), type: 'INT64' },
      { name: 'name', data: range((i) => (i % 5000 === 0 ? null : `Người ${i}`)), type: 'STRING' },
      { name: 'price', data: range((i) => i / 4), type: 'DOUBLE' },
      { name: 'ok', data: range((i) => i % 2 === 0), type: 'BOOLEAN' },
      { name: 'at', data: range((i) => new Date(Date.UTC(2024, 0, 1) + i * 1500)), type: 'TIMESTAMP' },
      { name: 'tags', data: range((i) => ({ n: i, list: ['a', 'b'] })), type: 'JSON' },
    ],
  });
  const p = file('t.parquet', new Uint8Array(buffer));
  let r = await run(p);
  same('parquet rows', [r.rows.length, r.total, r.columns.map((c) => c.type)], [100, n, ['number', 'text', 'number', 'boolean', 'date', 'json']]);
  same('parquet cells', cells(r).slice(0, 2), [
    ['9007199254740990', null, '0', 'true', '2024-01-01 00:00:00', '{"n":0,"list":["a","b"]}'],
    ['9007199254740991', 'Người 1', '0.25', 'false', '2024-01-01 00:00:01.500', '{"n":1,"list":["a","b"]}'],
  ]);
  r = await run(p, {}, 100, {}, 9_950);
  same('parquet, across row groups', col(r, 1).filter((v, i) => v !== (i === 50 ? null : `Người ${9950 + i}`)), []);
  r = await run(p, find('NGƯỜI 2499'));
  same('parquet search', [r.total, r.rows[0].index], [11, 2499]);
  r = await run(p, { filters: [{ column: 1, op: 'empty', value: '' }], sort: { column: 0, desc: true } });
  same('parquet filter and sort', r.rows.map((x) => x.index), [20000, 15000, 10000, 5000, 0]);
  r = await run(p, { filters: [{ column: 4, op: 'gte', value: '2024-01-01 10:24' }] });
  same('parquet date filter', r.total, n - (10 * 3600 + 24 * 60) / 1.5);
  same('not a parquet file', !!(await run(file('bad.parquet', 'nope, not parquet at all'))).error, true);
}

// Timings on a ~700 MB file, and that other work isn't held up meanwhile.
async function checkLarge(): Promise<void> {
  const p = join(dir, 'large.csv');
  writeFileSync(p, 'id,name,email,amount,note\n');
  for (let b = 0; b < 70; b++) {
    let s = '';
    for (let i = 0; i < 100_000; i++) {
      const id = b * 100_000 + i;
      s += `${id},Person ${(id * 7919) % 7_000_003},user${id}@example.com,${(id * 37) % 100_000}.5,"note, with ""quotes"" and some more text ${id % 97}"\n`;
    }
    appendFileSync(p, s);
  }
  console.log(`large file: ${(statSync(p).size / 1e6).toFixed(0)} MB, 7,000,000 rows`);
  let worst = 0;
  let last = performance.now();
  const timer = setInterval(() => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; }, 1);
  const time = async (what: string, fn: () => Promise<unknown>) => {
    worst = 0;
    last = performance.now();
    const t = performance.now();
    const out = await fn();
    console.log(`  ${what.padEnd(34)} ${(performance.now() - t).toFixed(0).padStart(6)} ms, longest block ${worst.toFixed(0)} ms → ${out}`);
  };
  const query = { search: null, filters: [], sort: null };
  await time('first 100 rows', async () => (await queryTable({ filePath: p, options: {}, offset: 0, limit: 100, query })).rows.length);
  await time('count all rows', async () => (await run(p)).total);
  await time('search, rare', async () => (await run(p, find('user6999999@'))).total);
  await time('search, common (first page)', async () => (await queryTable({ filePath: p, options: {}, offset: 0, limit: 100, query: { ...query, ...find('person') } })).rows.length);
  await time('filter > ', async () => (await run(p, { filters: [{ column: 3, op: 'gt', value: '99990' }] })).total);
  await time('sort by number', async () => (await run(p, { sort: { column: 3, desc: true } })).rows[0].cells[3]);
  await time('sort by text', async () => (await run(p, { sort: { column: 1, desc: false } })).rows[0].cells[1]);
  clearInterval(timer);
  console.log(`  memory: ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
}

try {
  await checkCsv();
  await checkParquet();
  if (process.argv.includes('--large')) await checkLarge();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`${checks - failed}/${checks} checks passed`);
process.exit(failed ? 1 : 0);
