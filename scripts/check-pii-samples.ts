// Runs PII detection over every file in sample-piis/ and checks it against
// sample-piis/expected.json. Usage: bun run test:pii [file…]
import { readdirSync, readFileSync, existsSync } from 'fs';
import { join, extname } from 'path';
import { applyHits, detectPii, PII_LABELS, type PiiFormat } from '../src/mainview/lib/pii';

const DIR = join(import.meta.dir, '..', 'sample-piis');
const EXT_FORMAT: Record<string, PiiFormat> = {
  '.json': 'json', '.jsonp': 'json', '.md': 'text', '.mmd': 'text', '.svg': 'text', '.html': 'text', '.htm': 'text',
};

type Expect = { pii?: string[]; notPii?: string[] };
const expected: Record<string, Expect> = existsSync(join(DIR, 'expected.json'))
  ? JSON.parse(readFileSync(join(DIR, 'expected.json'), 'utf8'))
  : {};

const only = process.argv.slice(2);
const files = readdirSync(DIR)
  .filter((f) => f !== 'expected.json' && EXT_FORMAT[extname(f).toLowerCase()])
  .filter((f) => !only.length || only.includes(f))
  .sort();

let failed = 0;
for (const file of files) {
  const src = readFileSync(join(DIR, file), 'utf8');
  const format = EXT_FORMAT[extname(file).toLowerCase()];
  const hits = detectPii(src, format);
  const values = new Set(hits.map((h) => h.value));
  const problems: string[] = [];

  if (!hits.length) problems.push('no PII detected');
  const exp = expected[file] ?? {};
  for (const v of exp.pii ?? []) if (!values.has(v)) problems.push(`missed: ${JSON.stringify(v)}`);
  for (const v of exp.notPii ?? []) if (values.has(v)) problems.push(`false positive: ${JSON.stringify(v)}`);

  const masked = applyHits(src, hits);
  if (format === 'json' && extname(file) === '.json') {
    try {
      JSON.parse(masked);
    } catch (e) {
      problems.push(`invalid JSON after anonymize: ${(e as Error).message}`);
    }
  }
  const left = detectPii(masked, format);
  if (left.length) problems.push(`still detected after anonymize: ${left.map((h) => JSON.stringify(h.value)).join(', ')}`);

  const status = problems.length ? 'FAIL' : 'ok  ';
  console.log(`${status} ${file} — ${hits.length} hit(s)`);
  if (problems.length || process.env.VERBOSE) {
    for (const h of hits) console.log(`       ${PII_LABELS[h.kind].padEnd(14)} ${JSON.stringify(h.value)} → ${h.replacement}${h.path ? `  @ ${h.path}` : ''}`);
    for (const p of problems) console.log(`   !! ${p}`);
  }
  if (problems.length) failed++;
}

console.log(`\n${files.length - failed}/${files.length} samples passed`);
process.exit(failed ? 1 : 0);
