# CLAUDE.md — structured-text-viewer

> For all Electrobun API details, refer to `llms.txt` in the project root.

## Project
Desktop Markdown & Mermaid file explorer/viewer built with Electrobun (cross-platform: Windows, macOS, Linux).

**Stack**: Electrobun 1.15.1 · Bun · React 19 · TypeScript · TailwindCSS 3 · Vite · shadcn/ui

## Structure
```
src/
  bun/index.ts          — Main process: window, RPC handlers, fs ops, config store
  bun/table/            — CSV/Parquet engine: csv.ts, parquet.ts (hyparquet) sources; query.ts runs search/filters/sort over the whole file and pages the result
  bun/files.ts          — which files the app opens (viewableType), tree order, BSON → JSON text
  bun/fileSearch.ts     — text search across all files of a folder
  mainview/
    index.tsx           — Webview entry (React root, imports rpcClient + index.css)
    rpcClient.ts        — Electroview RPC singleton — import rpc from here
    App.tsx             — Root React component
    index.html          — HTML template (Vite entry: <script src="./index.tsx">)
    index.css           — Tailwind source (@tailwind directives, imported in index.tsx)
    components/         — TitleBar, Sidebar, TreeView, Viewer, MarkdownViewer, MermaidViewer, JsonViewer (.json/.jsonp; .bson decoded to Extended JSON in bun readFile), TableViewer (.csv/.tsv/.tab/.psv/.parquet, with TableSearch, TableFilters), FileSearchBox + SearchResults (search all files), StatusBar, PiiBar (PII review/anonymize), ConfirmDialog
    hooks/              — useTheme, useKeyboardShortcuts, useTableRows (polls queryTable, keeps the loaded rows), useFileSearch (polls searchFiles)
    lib/utils.ts        — cn() (clsx + tailwind-merge)
    lib/pii.ts          — PII detection (patterns + validators + key/label/table context, incl. key/value pairs nested in escaped JSON / Python-repr strings) and masking, on source text
    lib/piiLocate.ts    — maps PII hits (source offsets) to DOM Ranges per viewer (rendered / json / source)
    lib/textSearch.ts   — DOM text index + CSS Custom Highlight channels ('search', 'pii')
    types/index.ts      — FileTreeItem, FileStats, AppState
  shared/rpc.ts         — AppRPC type schema (shared bun ↔ webview)
  shared/fileSearch.ts  — types of the search across all files
  shared/table.ts       — table query/result types and the matching rules used on both sides
  types/three.d.ts      — Stub to suppress missing @types/three in electrobun
vite.config.ts          — Vite config (root: src/mainview, outDir: dist/)
electrobun.config.ts    — Electrobun build config (copies dist/ → views/)
tailwind.config.js      — Tailwind (content: src/mainview/**)
tsconfig.json           — TS config (@/* → src/mainview/*)
sample-piis/            — synthetic PII sample files + expected.json (what must / must not be detected)
scripts/check-pii-samples.ts — `bun run test:pii`: checks every sample against expected.json
scripts/check-search.ts — `bun run test:search`: search across all files, against a plain search of generated data
scripts/check-tables.ts — `bun run test:table`: CSV/Parquet reading and queries on generated data
```

## Build
```bash
bun run dev          # vite build + electrobun dev
bun run dev:hmr      # Vite HMR + electrobun dev concurrently
bun run build:win    # vite build + electrobun build --env=stable (produces installer)
bun run build:mac    # same, on macOS → build/stable-macos-arm64/*.app + artifacts/*.dmg (unsigned)
bun run typecheck    # tsc --noEmit
bun run test:pii     # PII detection regression check over sample-piis/
bun run test:table   # CSV/Parquet engine checks (--large adds timings on a ~700 MB file)
bun run test:search  # Search-all-files checks; `bun scripts/check-search.ts <folder> <text>` times one search
```

## PII
- Tables (CSV/Parquet) are deliberately not scanned for PII. Every other viewer runs `usePiiScan(content, format)` (PiiBar.tsx) on open/refresh/edit; the toolbar PII button turns red with the hit count when anything is found.
- When detection misses something (or flags a non-PII value), add a synthetic sample to `sample-piis/` and list the values under `pii` / `notPii` in `expected.json`, then make `bun run test:pii` pass. Never put real personal data in samples.

## Tables (CSV / Parquet)
- View-only. The webview never gets the whole file: it shows 100 rows (`TABLE_PAGE_SIZE`) and adds 100 per "Load more"; search, filters and sort run over the whole file in bun.
- `queryTable` is polled: each call returns what's ready within ~300 ms, and `done` says when the query has finished. Don't turn it into one long request (RPC times out).
- Queries share the thread that serves RPC: call `breathe()` in any long loop.
- `readFile` is not used for table files; `loadFile` in App.tsx only fetches stats, and new stats make TableViewer reload.
- In csv.ts the row index (bytes) and `parseRows` (text) must agree on where rows end; `test:table` fuzzes this.

## Search all files
- The title bar box searches the active folder on Enter and opens a results tab (`SearchTab`) after that folder's tab. While it's shown, `activeSearch` is its id and `activeDir` is still its folder. Results tabs aren't saved between runs.
- Covers the same files as the tree (`viewableType`, no dot folders), including the sidebar's hidden folders unless "Skip hidden folders" is ticked. Case-insensitive, on the file's source text; BSON as its JSON, Parquet cell by cell with rows shown as lines.
- `searchFiles` is polled like `queryTable`. The bun side keeps only match positions (at most `MAX_FILE_MATCHES` per file); `searchMatch` reads the lines around one match back from disk and refuses if the file changed.
- Opening a result sets `Workspace.openSearch`, which remounts the viewer with its own search field filled in (`InitialSearchContext`).
- The viewer and results tabs stay mounted while hidden so they keep their scroll position.

## After every change: rebuild AND install locally (required)
The user runs the installed app, not the dev build — a fix is not done until it's installed.
After any code change, always (without being asked):
1. `bun run typecheck`
2. Rebuild for the current platform (`bun run build:mac` on macOS, `bun run build:linux` on Linux; `bun run build:win` on Windows — no longer actively used)
3. Install it, replacing the old copy. On macOS:
```bash
osascript -e 'quit app "Structured Text Viewer"' 2>/dev/null; sleep 2
pkill -f "/Applications/Structured Text Viewer.app" 2>/dev/null
rm -rf "/Applications/Structured Text Viewer.app"
ditto "build/stable-macos-arm64/Structured Text Viewer.app" "/Applications/Structured Text Viewer.app"
xattr -dr com.apple.quarantine "/Applications/Structured Text Viewer.app" 2>/dev/null
open "/Applications/Structured Text Viewer.app"
```
   On Linux (not yet verified — confirm the bundle/launcher paths on the first install and update this block):
```bash
pkill -f "structured-text-viewer/bin/launcher" 2>/dev/null; sleep 1
BUNDLE=$(find build -maxdepth 2 -mindepth 2 -type d -path "build/stable-linux-*" | head -1)
rm -rf ~/.local/opt/structured-text-viewer && mkdir -p ~/.local/opt ~/.local/share/applications
cp -a "$BUNDLE" ~/.local/opt/structured-text-viewer
sed "s|__LAUNCHER__|$HOME/.local/opt/structured-text-viewer/bin/launcher|" src/StructuredTextViewer.desktop \
  > ~/.local/share/applications/StructuredTextViewer.desktop
update-desktop-database ~/.local/share/applications 2>/dev/null
nohup ~/.local/opt/structured-text-viewer/bin/launcher >/dev/null 2>&1 &
```
   On Windows (legacy), run the installer produced in `artifacts/`.
4. Confirm the installed copy is the new one (e.g. grep a new symbol in `Contents/Resources/app/bun/index.js`) and that it launches.

## Git: only `main`
This project has no branches. When asked to commit or push, commit directly on `main` and push `main` — never create a feature branch or a PR.

## Build flow
1. Vite builds `src/mainview/` → `dist/` (hashed assets)
2. Electrobun bundles `src/bun/index.ts` and copies `dist/` → `views/mainview/`
3. App loads `views://mainview/index.html` (or Vite dev server if running)

## Editing (PII anonymize)
- The app is view-only except for PII anonymization: `Workspace.content` is what's shown, `savedContent` what's on disk; they differ while there are unsaved edits (`isDirty`).
- Dirty files are never auto-refreshed or re-read on tab switch; opening another file / closing the tab / reloading asks first. Cmd/Ctrl+S saves when dirty (otherwise it focuses search).
- Use `useConfirmDialog()` for prompts — don't rely on `window.confirm` in the webview.

## Key conventions
- `@/*` alias → `src/mainview/*`
- CSS: import in `index.tsx`, not via HTML `<link>`
- RPC: always `import { rpc } from "./rpcClient"` in webview code
- Config stored at `%LOCALAPPDATA%/structured-text-viewer/config.json`
- Theme stored in `localStorage`

## RPC methods (webview → bun)
| Method | Params | Response |
|---|---|---|
| `selectDirectory` | `{}` | `string \| null` |
| `getRecentDirectories` | `{}` | `string[]` |
| `getLastDirectory` | `{}` | `string \| null` |
| `getWorkspaces` | `{}` | `{ directories, active }` — folders open as tabs |
| `setWorkspaces` | `{ directories, active }` | `void` |
| `readFile` | `{ filePath }` | `{ content, error? }` |
| `saveFile` | `{ filePath, baseContent, content, force? }` | `{ content?, conflict?: 'changed' \| 'missing', error? }` — refuses if disk ≠ `baseContent` unless `force`; .bson edits are diffed against the Extended JSON view and applied to the typed docs |
| `queryTable` | `{ filePath, options, query, offset, limit }` | `TableResult` — a page of a CSV/Parquet file; poll until `done` |
| `searchFiles` | `{ id, dirPath, text, skipFolders, offset, limit }` | `FileSearchResult` — matching files; a new `id` starts the search, poll until `done` |
| `searchMatch` | `{ id, file, match }` | `{ snippet?, error? }` — the lines around one match |
| `closeSearch` | `{ id }` | `void` |
| `getFileStats` | `{ filePath }` | `{ size, modified, error? }` |
| `scanDirectory` | `{ dirPath }` | `FileTreeItem[]` |
| `openExternal` | `{ url }` | `void` |
| `getExpandedState` | `{}` | `Record<string, boolean>` |
| `setExpandedState` | `{ state }` | `void` |
| `resolveImage` | `{ markdownPath, src }` | `{ dataUrl?, error? }` |
| `getHiddenFolders` | `{}` | `string[]` — folders moved to the sidebar's "Hidden" section |
| `setHiddenFolders` | `{ folders }` | `void` |
| `getFontSize` | `{}` | `number \| null` |
| `setFontSize` | `{ size }` | `void` |

## Gotchas

### Electrobun API
- Full API reference → **read `llms.txt`**
- Updater: use `Updater.localInfo.channel()` — `Updater.getLocalInfo()` does not exist
- WebView import: `"electrobun/view"` (not `"electrobun/browser"`)
- `win.icon` path must exist or build fails silently with "Bundle failed"
- `src/types/three.d.ts` stubs `declare module "three"` for electrobun's WebGPU code

### Build
- Use `electrobun build --env=stable` (or `--env=canary`) for production, NOT `--targets=win-x64`
  - `--targets=win-x64` is cross-compilation mode and silently skips the `copy` config
  - `--env=stable` builds for the current platform and correctly copies all assets
- Directory copy in `electrobun.config.ts` (`"dist/assets": "views/mainview/assets"`) only works with `--env=*`, not `--targets=*`

### Window / WebView
- `window.close()` in the webview does NOT close the native window — send an RPC message to the Bun side and call `win.close()` there instead
- `titleBarStyle: "hidden"` on Windows causes: blurry rendering, broken window resize, and missing maximize/minimize buttons. Use the default titlebar and put toolbar controls inside the app content instead.

### High DPI (Windows)
- Electrobun does not automatically call `SetProcessDpiAwareness` (tracked in issue #239)
- Fix: call via Bun FFI **before** creating any `BrowserWindow`:
```typescript
import { dlopen, FFIType } from "bun:ffi";
try {
  const { symbols: { SetProcessDpiAwarenessContext } } = dlopen("user32", {
    SetProcessDpiAwarenessContext: { args: [FFIType.i64], returns: FFIType.bool },
  });
  SetProcessDpiAwarenessContext(-4n); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
} catch {
  try {
    const { symbols: { SetProcessDpiAwareness } } = dlopen("shcore", {
      SetProcessDpiAwareness: { args: [FFIType.i32], returns: FFIType.i32 },
    });
    SetProcessDpiAwareness(2); // PROCESS_PER_MONITOR_DPI_AWARE
  } catch {}
}
```

### RPC — File Dialog Pattern
- `Utils.openFileDialog` is a blocking modal. While it's open, `NavigationCompleted` can fire, which reinitializes Electroview and **drops any pending RPC request responses**.
- **Never** use a request-response RPC call to open a file dialog. The `await rpc.request.selectDirectory()` pattern will silently fail.
- **Correct pattern**: fire-and-forget message → Bun opens dialog → Bun pushes result back as a webview message → webview handles it via a `CustomEvent`:
  1. Webview: `rpc.send.openDirectoryDialog({})` (no await)
  2. Bun handler: opens dialog, then calls `win.webview.rpc?.send.directorySelected({ dirPath })`
  3. Webview rpcClient: `directorySelected` handler dispatches `new CustomEvent("directorySelected", { detail: { dirPath } })`
  4. React: `window.addEventListener("directorySelected", handler)` in a `useEffect`
