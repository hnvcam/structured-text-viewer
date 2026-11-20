// PII detection and masking over a file's source text.
//
// Follows the usual recognizer recipe (as in Microsoft Presidio): a pattern
// finds candidates, a validator (Luhn, IBAN mod-97, value ranges) drops false
// positives, and context (a JSON key, a "key: value" label or a Markdown table
// header) flags values no pattern could recognize, such as names.
//
// Every hit carries its exact source offsets and a masked replacement, so
// anonymizing is a plain splice of the source text.

export type PiiKind =
  | 'email'
  | 'phone'
  | 'card'
  | 'iban'
  | 'ssn'
  | 'ip'
  | 'secret'
  | 'name'
  | 'address'
  | 'dob'
  | 'id'
  | 'account';

export const PII_LABELS: Record<PiiKind, string> = {
  email: 'Email',
  phone: 'Phone',
  card: 'Card number',
  iban: 'IBAN',
  ssn: 'SSN',
  ip: 'IP address',
  secret: 'Secret',
  name: 'Name',
  address: 'Address',
  dob: 'Date of birth',
  id: 'ID number',
  account: 'Account number',
};

export interface PiiHit {
  // Source offsets (UTF-16) of the text the replacement goes in place of.
  start: number;
  end: number;
  kind: PiiKind;
  // The value as it reads (JSON escapes decoded), for display.
  value: string;
  // Text to look for in the rendered view (JSON strings: as the tree shows them).
  display: string;
  // Source text that replaces [start, end).
  replacement: string;
  // JSON only: path of the value node, as the JSON viewer names it.
  path?: string;
  // Index among earlier hits with the same display text (and path), used to
  // pair hits with their occurrences in the rendered view.
  occurrence: number;
}

export type PiiFormat = 'json' | 'text';

// ---------------------------------------------------------------------------
// Masking

const STARS = '***';

// Mask every letter/digit except the last `keep` of them; punctuation and
// spacing are kept so the value keeps its shape.
function maskKeepLast(value: string, keep?: number): string {
  const total = (value.match(/[\p{L}\p{N}]/gu) ?? []).length;
  const k = keep ?? Math.min(4, Math.floor(total / 4));
  let seen = 0;
  let out = '';
  for (const ch of value) {
    if (/[\p{L}\p{N}]/u.test(ch)) {
      seen++;
      out += seen > total - k ? ch : '*';
    } else {
      out += ch;
    }
  }
  return out;
}

function maskEmail(value: string): string {
  const at = value.lastIndexOf('@');
  if (at <= 0) return maskWords(value);
  return value[0] + STARS + value.slice(at);
}

// "John Smith" -> "J*** S***"; numbers are masked digit by digit.
function maskWords(value: string): string {
  return value.replace(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu, (w) =>
    /^\p{N}/u.test(w) ? w.replace(/[\p{L}\p{N}]/gu, '*') : w[0] + STARS
  );
}

function maskIp(value: string): string {
  const parts = value.split('.');
  return [parts[0], ...parts.slice(1).map(() => STARS)].join('.');
}

const PEM = /^(-----BEGIN [A-Z0-9 ]+-----)[\s\S]*?(-----END [A-Z0-9 ]+-----)$/;

function maskSecret(value: string): string {
  const pem = PEM.exec(value);
  if (pem) return `${pem[1]}${STARS}${pem[2]}`;
  return '********';
}

function maskIban(value: string): string {
  return value.slice(0, 2) + maskKeepLast(value.slice(2), 4);
}

export function maskValue(kind: PiiKind, value: string): string {
  switch (kind) {
    case 'email':
      return /@/.test(value) ? maskEmail(value) : maskWords(value);
    case 'card':
      return maskKeepLast(value, 4);
    case 'iban':
      return maskIban(value);
    case 'ip':
      return /^\d+(\.\d+){3}$/.test(value) ? maskIp(value) : maskKeepLast(value);
    case 'secret':
      return maskSecret(value);
    case 'name':
    case 'address':
      return maskWords(value);
    case 'dob':
      return value.replace(/[\p{L}\p{N}]/gu, '*');
    default:
      return maskKeepLast(value);
  }
}

// A value that is already masked (or is a placeholder) isn't reported again.
const PLACEHOLDERS = new Set(['n/a', 'na', 'none', 'null', 'nil', 'unknown', 'tbd', 'redacted', 'xxx', '-', '—', 'string']);

function isMaskedOrEmpty(value: string): boolean {
  const v = value.trim();
  if (v.length < 2) return true;
  if (v.includes('**')) return true;
  if (!/[\p{L}\p{N}]/u.test(v)) return true;
  return PLACEHOLDERS.has(v.toLowerCase());
}

// ---------------------------------------------------------------------------
// Pattern recognizers

interface Candidate {
  start: number;
  end: number;
  kind: PiiKind;
  // Higher wins when two candidates cover the same span.
  priority: number;
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

// Issuer prefixes: Visa, Mastercard, Amex, Discover, JCB, Diners, UnionPay.
const CARD_PREFIX = /^(?:4|5[1-5]|2(?:2[2-9]|[3-6]\d|7[01]|720)|3[47]|6011|64[4-9]|65|35|3(?:0[0-5]|[68])|62)/;

function isCard(text: string): boolean {
  const digits = text.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  return CARD_PREFIX.test(digits) && luhn(digits);
}

function isIban(text: string): boolean {
  const s = text.replace(/\s/g, '').toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

// Public addresses only: loopback, private, link-local, unspecified,
// broadcast and netmask-like values are infrastructure, not personal data.
function isPublicIpv4(text: string): boolean {
  const [a, b] = text.split('.').map(Number);
  if (a === 0 || a === 127 || a === 10 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}

// A calendar date (year-month-day or day-month-year) anywhere in the text:
// timestamps such as "2026-11-19 23:55" are digit groups too, but not phones.
const DATE_IN_TEXT =
  /(?:^|\D)(?:(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])[-/.](?:0?[1-9]|1[0-2])[-/.](?:19|20)\d{2})(?:\D|$)/;

function isPhone(text: string): boolean {
  if (DATE_IN_TEXT.test(text)) return false;
  const digits = text.replace(/\D/g, '');
  if (text.trimStart().startsWith('+')) return digits.length >= 8 && digits.length <= 15;
  if (digits.length < 9 || digits.length > 12) return false;
  // Unformatted digits only count with a national trunk prefix (0…).
  if (/^\d+$/.test(text)) return digits.startsWith('0') && digits.length >= 10 && digits.length <= 11;
  // Without a "+" or "(area)", a phone uses one kind of separator throughout
  // ("100-200 300-400" is two ranges, not a phone).
  if (!/[+()]/.test(text) && new Set(text.match(/[\s.-]/g) ?? []).size > 1) return false;
  // Formatted numbers need a phone-like grouping, not a date or a decimal.
  return /[\s().-]/.test(text) && !/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(text) && !/^\d+\.\d+$/.test(text);
}

const FILE_TLDS = /\.(?:png|jpe?g|gif|svg|webp|ico|bmp|js|mjs|cjs|ts|tsx|jsx|css|scss|md|json|html?|xml|txt|pdf|zip|gz)$/i;

interface Recognizer {
  kind: PiiKind;
  priority: number;
  re: RegExp;
  valid?: (text: string) => boolean;
}

const RECOGNIZERS: Recognizer[] = [
  {
    kind: 'secret',
    priority: 9,
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    kind: 'secret',
    priority: 9,
    re: /\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}|xox[abprs]-[A-Za-z0-9-]{10,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g,
  },
  {
    kind: 'email',
    priority: 8,
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
    valid: (t) => !FILE_TLDS.test(t) && !/^[._%+-]/.test(t),
  },
  { kind: 'iban', priority: 7, re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g, valid: isIban },
  { kind: 'card', priority: 7, re: /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g, valid: isCard },
  { kind: 'ssn', priority: 6, re: /(?<![\d-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\d-])/g },
  {
    kind: 'ip',
    priority: 5,
    re: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\.?\d)/g,
    valid: isPublicIpv4,
  },
  {
    kind: 'phone',
    priority: 4,
    // Not glued to a word, a decimal/dash group, or a time (":55").
    re: /(?<![\w+.:-])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{2,5}(?:[\s.-]?\d{2,5}){0,4}(?![\w:]|[.-]\d)/g,
    valid: isPhone,
  },
];

function patternCandidates(text: string, offset: number, out: Candidate[]): void {
  for (const r of RECOGNIZERS) {
    r.re.lastIndex = 0;
    for (let m = r.re.exec(text); m; m = r.re.exec(text)) {
      if (m[0].length === 0) {
        r.re.lastIndex++;
        continue;
      }
      const s = m[0].replace(/\s+$/, '');
      if (r.valid && !r.valid(s)) continue;
      if (isMaskedOrEmpty(s)) continue;
      out.push({ start: offset + m.index, end: offset + m.index + s.length, kind: r.kind, priority: r.priority });
    }
  }
}

// ---------------------------------------------------------------------------
// Context: field names that mark their value as PII

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const KEY_RULES: [PiiKind, RegExp][] = [
  ['secret', /(?:password|passwd|passphrase|secret|token|apikey|privatekey|secretkey|accesskey|credentials?)$|^(?:pwd|pass|authorization|auth|cookie|sessionid)$/],
  ['email', /e?mail(?:address)?$|^emails$/],
  ['phone', /phone(?:number)?s?$|mobile(?:number)?$|^(?:tel|telephone|fax|cell|cellphone|msisdn)$/],
  ['card', /^(?:cardnumber|creditcard|creditcardnumber|ccnumber|ccnum|pan|cvv|cvv2|cvc|securitycode|cardcvv)$/],
  ['iban', /^iban$/],
  ['account', /^(?:accountnumber|accountno|bankaccount|bankaccountnumber|routingnumber|sortcode|swift|bic)$/],
  ['ssn', /^(?:ssn|socialsecurity|socialsecuritynumber|sin)$/],
  ['id', /(?:nationalid|nationalidnumber|passport|passportnumber|passportno|driverlicense|driverslicense|driverlicensenumber|licensenumber|taxid|taxnumber|taxcode|idnumber|idcard|idcardnumber|citizenid|personalid|identitynumber|identitycard|healthinsurancenumber|medicalrecordnumber|cccd|cmnd)$|^(?:tin|nin|nric|mrn|vat|vatnumber)$/],
  ['dob', /^(?:dob|dateofbirth|birthdate|birthday|birthdt|bday)$/],
  ['ip', /^(?:ip|ipaddress|ipaddr|clientip|remoteip|remoteaddr|sourceip|userip|ipv4|ipv6)$/],
  ['name', /(?:firstname|lastname|fullname|surname|givenname|familyname|middlename|maidenname|customername|contactname|patientname|employeename|holdername|cardholder|cardholdername|personname|legalname|nickname)$/],
  ['address', /(?:streetaddress|homeaddress|mailingaddress|billingaddress|shippingaddress|postaladdress|residentialaddress|addressline[1-3]?)$|^(?:address|addr|street|streetname|line1|line2|line3|housenumber|apartment|zip|zipcode|postcode|postalcode)$/],
];

export function kindForKey(key: string | number | null | undefined): PiiKind | null {
  if (typeof key !== 'string') return null;
  const k = normalizeKey(key);
  if (!k) return null;
  for (const [kind, re] of KEY_RULES) if (re.test(k)) return kind;
  return null;
}

// ---------------------------------------------------------------------------
// Overlap resolution: longest wins, then priority (context hits, priority 1,
// only win where no pattern explains a span of the same length).

function resolve(cands: Candidate[]): Candidate[] {
  const sorted = [...cands].sort(
    (a, b) => b.end - b.start - (a.end - a.start) || b.priority - a.priority || a.start - b.start
  );
  const taken: Candidate[] = [];
  for (const c of sorted) {
    if (taken.some((t) => c.start < t.end && t.start < c.end)) continue;
    taken.push(c);
  }
  return taken.sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------------------
// JSON: a position-tracking tokenizer that yields every primitive value with
// its key and path (matching the JSON viewer's paths).

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function childPath(parent: string, key: string | number): string {
  if (typeof key === 'number') return `${parent}[${key}]`;
  return IDENTIFIER.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

interface JsonPrimitive {
  start: number; // token start (opening quote for strings)
  end: number; // token end (after closing quote)
  isString: boolean;
  key: string | null; // own key (objects) or the enclosing array's key
  path: string;
}

interface Frame {
  type: 'obj' | 'arr';
  path: string;
  key: string | null; // the container's own key in its parent
  curKey: string | null;
  expectKey: boolean;
  index: number;
}

function tokenizeJson(src: string, from: number, to: number): JsonPrimitive[] {
  const out: JsonPrimitive[] = [];
  const stack: Frame[] = [];
  let i = from;

  const slot = (): { path: string; key: string | null } => {
    const top = stack[stack.length - 1];
    if (!top) return { path: '$', key: null };
    if (top.type === 'obj') return { path: childPath(top.path, top.curKey ?? ''), key: top.curKey };
    return { path: childPath(top.path, top.index), key: top.key };
  };
  const valueDone = () => {
    const top = stack[stack.length - 1];
    if (!top) return;
    if (top.type === 'obj') top.expectKey = true;
    else top.index++;
  };

  while (i < to) {
    const c = src[i];
    if (c === '{' || c === '[') {
      const { path, key } = slot();
      stack.push({ type: c === '{' ? 'obj' : 'arr', path, key, curKey: null, expectKey: c === '{', index: 0 });
      i++;
    } else if (c === '}' || c === ']') {
      stack.pop();
      valueDone();
      i++;
    } else if (c === '"') {
      let j = i + 1;
      while (j < to && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      const end = Math.min(j + 1, to);
      const top = stack[stack.length - 1];
      if (top?.type === 'obj' && top.expectKey) {
        try {
          top.curKey = JSON.parse(src.slice(i, end)) as string;
        } catch {
          top.curKey = src.slice(i + 1, end - 1);
        }
        top.expectKey = false;
      } else {
        out.push({ start: i, end, isString: true, ...slot() });
        valueDone();
      }
      i = end;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i, Math.min(to, i + 64)));
      const len = m ? m[0].length : 1;
      out.push({ start: i, end: i + len, isString: false, ...slot() });
      valueDone();
      i += len;
    } else if (/[tfn]/.test(c)) {
      const m = /^(?:true|false|null)/.exec(src.slice(i, i + 5));
      if (m) {
        valueDone();
        i += m[0].length;
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  return out;
}

// Decode a JSON string body, keeping a map from decoded index to raw index.
function decodeJsonString(raw: string): { text: string; map: number[] } {
  let text = '';
  const map: number[] = [];
  for (let i = 0; i < raw.length; ) {
    map.push(i);
    if (raw[i] !== '\\') {
      text += raw[i];
      i++;
      continue;
    }
    const e = raw[i + 1];
    if (e === 'u') {
      text += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16) || 0);
      i += 6;
    } else {
      text += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[e] ?? e ?? '';
      i += 2;
    }
  }
  map.push(raw.length);
  return { text, map };
}

const escapeJson = (s: string) => JSON.stringify(s).slice(1, -1);

// JSONP: `callback(<json>);` with optional `/**/` and `typeof cb === 'function' &&` guard.
const JSONP =
  /^\s*(?:\/\*[\s\S]*?\*\/\s*)?(?:typeof\s+[\w$.]+\s*={2,3}\s*(['"])function\1\s*&&\s*)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[(?:\d+|'[^']*'|"[^"]*")\])*\s*\(([\s\S]*)\)\s*;?\s*$/d;

function jsonRange(src: string): [number, number] | null {
  try {
    JSON.parse(src.replace(/^﻿/, ''));
    return [0, src.length];
  } catch {
    const m = JSONP.exec(src.replace(/^﻿/, ''));
    if (!m?.indices?.[2]) return null;
    const shift = src.startsWith('﻿') ? 1 : 0;
    try {
      JSON.parse(m[2]);
    } catch {
      return null;
    }
    return [m.indices[2][0] + shift, m.indices[2][1] + shift];
  }
}

interface RawHit {
  start: number;
  end: number;
  kind: PiiKind;
  value: string;
  display: string;
  replacement: string;
  path?: string;
}

function detectJson(src: string, range: [number, number]): RawHit[] {
  const hits: RawHit[] = [];
  for (const p of tokenizeJson(src, range[0], range[1])) {
    const keyKind = kindForKey(p.key);
    if (!p.isString) {
      // Numbers are only PII by context; they become masked strings.
      if (!keyKind) continue;
      const raw = src.slice(p.start, p.end);
      if (raw.replace(/\D/g, '').length < 4) continue;
      const masked = maskValue(keyKind, raw);
      hits.push({ start: p.start, end: p.end, kind: keyKind, value: raw, display: raw, replacement: JSON.stringify(masked), path: p.path });
      continue;
    }

    const bodyStart = p.start + 1;
    const raw = src.slice(bodyStart, p.end - 1);
    const { text, map } = decodeJsonString(raw);
    const cands: Candidate[] = [];
    patternCandidates(text, 0, cands);
    if (keyKind && !isMaskedOrEmpty(text)) {
      cands.push({ start: 0, end: text.length, kind: keyKind, priority: 1 });
    }
    for (const c of resolve(cands)) {
      const value = text.slice(c.start, c.end);
      hits.push({
        start: bodyStart + map[c.start],
        end: bodyStart + map[c.end],
        kind: c.kind,
        value,
        display: escapeJson(value),
        replacement: escapeJson(maskValue(c.kind, value)),
        path: p.path,
      });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Text (Markdown, Mermaid, SVG, HTML): patterns, "label: value" pairs and
// Markdown table columns.

const LABEL_VALUE =
  /(?:^|[\s{(,;|>*_-])(["'`]?)([A-Za-z][A-Za-z0-9_ .-]{0,40}?)\1[ \t]*(?:\*\*|__)?[ \t]*[:=][ \t]*(?:\*\*|__)?[ \t]*(["'`]?)([^"'`\r\n|,;<>{}]+?)\3[ \t]*(?=$|[\r\n|,;<>}])/dgm;

function labelCandidates(text: string, out: Candidate[]): void {
  LABEL_VALUE.lastIndex = 0;
  for (let m = LABEL_VALUE.exec(text); m; m = LABEL_VALUE.exec(text)) {
    const kind = kindForKey(m[2].trim());
    const span = m.indices?.[4];
    if (!kind || !span) continue;
    let [s, e] = span;
    while (e > s && /\s/.test(text[e - 1])) e--;
    const v = text.slice(s, e);
    if (/^https?:/i.test(v) || isMaskedOrEmpty(v)) continue;
    out.push({ start: s, end: e, kind, priority: 1 });
  }
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;

// Cells of a table row with their offsets (unescaped `|` separates cells).
function tableCells(line: string, offset: number): { start: number; end: number; text: string }[] {
  const cells: { start: number; end: number; text: string }[] = [];
  let cellStart = 0;
  const push = (end: number) => {
    let s = cellStart;
    let e = end;
    while (s < e && /\s/.test(line[s])) s++;
    while (e > s && /\s/.test(line[e - 1])) e--;
    cells.push({ start: offset + s, end: offset + e, text: line.slice(s, e) });
  };
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') {
      i++;
    } else if (line[i] === '|') {
      push(i);
      cellStart = i + 1;
    }
  }
  push(line.length);
  // Leading/trailing pipes produce empty edge cells.
  if (/^\s*\|/.test(line)) cells.shift();
  if (/\|\s*$/.test(line)) cells.pop();
  return cells;
}

function tableCandidates(text: string, out: Candidate[]): void {
  const lines: { text: string; start: number }[] = [];
  for (let pos = 0; pos <= text.length; ) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl;
    lines.push({ text: text.slice(pos, end).replace(/\r$/, ''), start: pos });
    if (nl === -1) break;
    pos = nl + 1;
  }
  for (let i = 1; i < lines.length; i++) {
    if (!TABLE_SEPARATOR.test(lines[i].text) || !lines[i - 1].text.includes('|')) continue;
    const kinds = tableCells(lines[i - 1].text, 0).map((c) => kindForKey(c.text.replace(/[*_`]/g, '')));
    if (!kinds.some(Boolean)) continue;
    for (let r = i + 1; r < lines.length && lines[r].text.includes('|'); r++) {
      tableCells(lines[r].text, lines[r].start).forEach((cell, col) => {
        const kind = kinds[col];
        const v = cell.text.replace(/^[*_`]+|[*_`]+$/g, '');
        if (!kind || isMaskedOrEmpty(v)) return;
        const lead = cell.text.indexOf(v);
        out.push({ start: cell.start + lead, end: cell.start + lead + v.length, kind, priority: 1 });
      });
    }
  }
}

function detectText(src: string): RawHit[] {
  const cands: Candidate[] = [];
  patternCandidates(src, 0, cands);
  labelCandidates(src, cands);
  tableCandidates(src, cands);
  return resolve(cands).map((c) => {
    const value = src.slice(c.start, c.end);
    return { start: c.start, end: c.end, kind: c.kind, value, display: value, replacement: maskValue(c.kind, value) };
  });
}

// ---------------------------------------------------------------------------

export function detectPii(src: string, format: PiiFormat): PiiHit[] {
  const range = format === 'json' ? jsonRange(src) : null;
  const raw = range ? detectJson(src, range) : detectText(src);
  const seen = new Map<string, number>();
  return raw
    .filter((h) => h.replacement !== src.slice(h.start, h.end))
    .map((h) => {
      const group = `${h.path ?? ''}\u0000${h.display.toLowerCase()}`;
      const occurrence = seen.get(group) ?? 0;
      seen.set(group, occurrence + 1);
      return { ...h, occurrence };
    });
}

// Replace the given hits in `src` (they never overlap).
export function applyHits(src: string, hits: PiiHit[]): string {
  let out = src;
  for (const h of [...hits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, h.start) + h.replacement + out.slice(h.end);
  }
  return out;
}
