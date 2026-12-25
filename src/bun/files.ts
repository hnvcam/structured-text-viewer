// Which files the app opens, and how their content is read — shared by the RPC
// handlers and the file search.

import fs from "fs";
import path from "path";
import { BSON, EJSON, Long } from "bson";
import type { FileTreeItem } from "../shared/rpc";
import { isTablePath } from "../shared/table";

type ViewableType = Exclude<FileTreeItem["type"], "folder">;

const TYPES: Record<string, ViewableType> = {
  ".md": "markdown",
  ".mmd": "mermaid",
  ".svg": "svg",
  ".html": "html",
  ".htm": "html",
  ".json": "json",
  ".jsonp": "json",
  ".bson": "json",
};

// The viewer a file opens in, or null if the app can't show it.
export function viewableType(fileName: string): ViewableType | null {
  if (isTablePath(fileName)) return "table";
  return TYPES[path.extname(fileName).toLowerCase()] ?? null;
}

const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// File tree order: case-insensitive, "file2" before "file10".
export function compareNames(a: string, b: string): number {
  return NAME_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export function isBsonPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".bson");
}

// Decode a .bson file to (relaxed) MongoDB Extended JSON text for the JSON
// viewer. A file may hold several concatenated documents (mongodump output),
// each prefixed by its int32 little-endian length; those become an array.
// Relaxed Extended JSON writes every int64 as a plain number, which silently
// rounds values beyond 2^53. Keep those exact as canonical {"$numberLong": "…"}.
function preserveUnsafeLongs(value: unknown): unknown {
  if (value instanceof Long) {
    const safe = value.lessThanOrEqual(Number.MAX_SAFE_INTEGER) && value.greaterThanOrEqual(Number.MIN_SAFE_INTEGER);
    return safe ? value : { $numberLong: value.toString() };
  }
  if (Array.isArray(value)) return value.map(preserveUnsafeLongs);
  // Recurse into plain documents only; other BSON types serialize themselves.
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = preserveUnsafeLongs(v);
    return out;
  }
  return value;
}

export function bsonToJson(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  const docs: unknown[] = [];
  let offset = 0;
  while (offset < buf.length) {
    if (buf.length - offset < 5) throw new Error(`Truncated BSON document at byte ${offset}`);
    const size = buf.readInt32LE(offset);
    if (size < 5 || offset + size > buf.length) {
      throw new Error(`Invalid BSON document length ${size} at byte ${offset}`);
    }
    docs.push(preserveUnsafeLongs(BSON.deserialize(buf.subarray(offset, offset + size), { promoteLongs: false })));
    offset += size;
  }
  if (docs.length === 0) throw new Error("Empty BSON file");
  return EJSON.stringify(docs.length === 1 ? docs[0] : docs, undefined, 2, { relaxed: true });
}
