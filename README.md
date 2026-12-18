# md-editor — a dependency-free Markdown editor (Web Component)

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Dependencies](https://img.shields.io/badge/dependencies-none-brightgreen.svg)

A single-file Markdown editor: tabs, live preview, a built-in linter, autosave to
`localStorage`, and file open/save. Runs inside Shadow DOM, so its styles never
conflict with the host page.

**The distribution is two files**: [`markdown-editor.html`](markdown-editor.html) (the editor
page) and `md-editor.js` (the component). Styles are embedded in the component's
Shadow DOM — no separate CSS file is needed.

[Русская версия](README.ru.md)

| Desktop | Mobile (⇄ toggles editor/preview) |
|---|---|
| ![Desktop](docs/screenshot-desktop.png) | ![Mobile](docs/screenshot-mobile.png) |

## Quick start

**Live demo: [bkisonka.github.io/mdreader](https://bkisonka.github.io/mdreader/)** — hosted on GitHub Pages.

Or open [`markdown-editor.html`](markdown-editor.html) locally in a browser — that is the
ready-to-use editor page. Or embed the component into your own page.

Host your page on GitHub Pages / any static hosting and the demo is live — no build step.

### Script + API

```html
<div id="editor" style="height: 80vh"></div>

<script src="md-editor.js"></script>
<script>
  const ed = MdEditor.mount(document.getElementById('editor'));
</script>
```

The host element needs a height (`height` / `min-height`), otherwise the editor collapses.

### Custom element

```html
<md-editor data-md-text="# Hello!" style="height: 340px"></md-editor>
<script src="md-editor.js"></script>
```

### Declarative, without your own JS

```html
<div data-md-script="md-editor.js" data-md-file="note.md" style="height: 400px"></div>
<script src="md-editor.js"></script>
```

After mounting, the host element receives an **`md-ready`** event (`e.detail.editor` is the
instance):

```js
el.addEventListener('md-ready', (e) => { const ed = e.detail.editor; });
```

### Container attributes

| Attribute | Description |
|---|---|
| `data-md-script` | Path to `md-editor.js` — marks "editor goes here" (for a `div`; not needed for `<md-editor>`) |
| `data-md-text` | Inline text of the initial document |
| `data-md-dir` | Text direction: `"ltr"` or `"rtl"` (when absent — detected from the text's first letter) |
| `data-md-file` | URL of a document to load |
| `data-md-storage="off"` | Disable `localStorage` persistence |
| `data-md-key` | Custom storage key |
| `data-md-lang` | Interface language: `"en"` or `"ru"` (the default) |
| `value` | Initial text when `data-md-text` is absent |

## API

### `MdEditor.mount(el, options?)` → instance

| Option | Type | Default | Description |
|---|---|---|---|
| `value` | `string` | `''` | Initial text of the active tab |
| `file` | `File / Blob / string` | — | Load a file (`File`/`Blob`, e.g. from `<input type=file>`) or a document by URL (string) right away |
| `storage` | `boolean` | `true` | Persist tabs/state to `localStorage` |
| `storageKey` | `string` | `'md-editor-tabs-v3'` | `localStorage` key; **set a unique one** when placing several editors on one page |
| `dir` | `string` | auto | Document direction: `'ltr'` or `'rtl'`; by default detected from the text's first letter |
| `lang` | `string` | `'ru'` | Interface language: `'ru'` or `'en'`; an explicit option overrides the stored choice |

### Instance methods

| Method | Description |
|---|---|
| `getValue()` | Text of the active tab |
| `setValue(md)` | Replace the text of the active tab (emits `change`) |
| `on(event, fn)` / `off(event, fn)` | Subscribe / unsubscribe |
| `toggleView()` | Toggle the read-only preview mode |
| `toggleDir()` | Toggle the text direction of the active document (left-to-right ↔ right-to-left) |
| `toggleLang()` | Toggle the interface language (Ru ↔ En) |
| `toggleMath()` | Toggle LaTeX formulas: rendered ↔ source |
| `toggleDiagrams()` | Toggle mermaid diagrams: rendered ↔ source |
| `saveFileAs()` | Save the active tab to a file (picker dialog or download) |
| `clearTab()` | Clear the active tab (with a confirmation) |
| `destroy()` | Remove the editor and its DOM, clean up listeners |

### Events

| Event | Payload | When |
|---|---|---|
| `change` | `string` | Active tab text changed |
| `save` | `{ name, text }` | User pressed "Save" (override to upload to a server, for example) |
| `file-load` | `{ name, text }` | A file was loaded ("Open" button or `options.file`) |
| `view` | `boolean` | Entered/left the view mode |
| `lang` | `string` | Interface language changed (`'ru'`/`'en'`) |

Example:

```js
const ed = MdEditor.mount(el, { storageKey: 'my-app-md' });

ed.on('change', (text) => console.log('draft:', text.length));
ed.on('save', ({ name, text }) => uploadToServer(name, text));
ed.on('file-load', ({ name }) => trackRecent(name));

// later
const md = ed.getValue();
ed.destroy();
```

## UI features

- **Menu:** Open (`.md/.markdown/.txt`), Save as… (download), Clear tab, View mode.
- **Interface language:** a color-highlighted button on the right of the menu shows the
  language it switches to ("En" in the Russian UI, "Ru" in the English one) and changes
  every label, tooltip, confirmation, status and linter message; the choice is remembered.
  The default is Russian; set it with the `lang` option or the `data-md-lang` attribute.
  The distribution page also switches its header counter and brand caption.
- **Tabs:** several documents at once; state survives page reloads (`localStorage`).
  Every tab has a close button — closing the last one clears it after a confirmation.
- **Pane splitter:** the thin line between the source and the preview is draggable
  (or move it with ←/→, ⇧ for a bigger step); double-click resets the ratio, and the
  position is remembered.
- **Formatting toolbar:** H1/H2, bold, italic, quote, list, code block, link, table — selection-aware.
- **Linter:** highlights Markdown problems with safe auto-fixes: excess trailing whitespace,
  odd number of backticks, missing space after `#`, unsafe links (`javascript:`), unclosed
  code fence, table rows with mismatched column counts (no autofix for the last one).
- **Mermaid diagrams on canvas:** a `mermaid` fence is drawn as a real picture on a canvas,
  by an own layout engine (a port of the md2ansi engine): flowchart/graph (shapes by their
  brackets, subgraph frames, cycle edges in side lanes, edge chains in shared layers),
  state diagrams, sequence diagrams (with activations, notes and loop/alt frames), ER and
  class diagrams (inheritance, composition, members in blocks), mindmaps, git graphs,
  pie, timeline, journey, gantt (own calendar math), ZenUML and info. The layout is as
  roomy as the reference: monospace font, 2U vertical scale, and the gap between layers
  grows to fit edge-label lines. What fails to parse is printed as the source —
  never an error. The "⧉ Диаграммы" button switches between the picture and
  the source; the choice is remembered.
- **LaTeX formulas as SVG:** inline `$…$`, display `$$…$$`, `\(…\)`, `\[…\]` and the
  `math` fence are drawn as vector SVG right in the preview — fractions with a real rule,
  roots with a drawn radical and its index under the bar, stretchable brackets sized to
  their content (`\left…\right` and environment delimiters), `cases`/`substack` with
  TeX-style left-aligned columns, matrices with environment delimiters, `\sum`/`\lim`
  with limits above and below, accents, 360+ symbol commands. Delimiter rules follow
  Pandoc (`mathWith`): `$5 and $10` stays plain text, the formula in the same paragraph
  still renders. A blank line inside a `$$` block splits it into separate formulas;
  an unclosed block interrupted by a paragraph does not swallow the following text.
  An unparseable formula falls back to its source, never an error. The "∑ Формулы"
  menu button switches between rendered formulas and the LaTeX source; the choice is
  remembered. The linter reports unpaired `$` (with the reason: a space before the
  closer or a digit after it) and unclosed math blocks; autofix appends the closer.
- **Syntax highlighting:** code blocks with a recognized language get keywords, strings,
  comments and numbers colored: rust, javascript/typescript, python, shell, go, c/c++, json;
  an unrecognized info string falls back to a generic mode (`//` and `#` comments, quotes,
  numbers). A block without a language is not highlighted at all — guessing the language
  from the content means guessing wrong. The scanner is hand-written (a port of the md2ansi
  highlighter): no dependencies, and the state of block comments carries across lines.
- **Line breaks per CommonMark:** a newline inside a paragraph is a soft break (renders as
  a space, not a line split); a hard break is two trailing spaces or a backslash at the end
  of a line. The linter's autofix never touches exactly two trailing spaces and normalizes
  the excess.
- **Live preview:** rendered next to the editor as a card; on narrow screens the toolbar becomes
  a horizontal strip and the floating ⇄ button toggles editor/preview.
- **Synchronized scrolling:** the editor and the preview scroll together. The parser tags each
  block with its source line; scrolling either pane aligns the other by those anchors, with
  linear interpolation between neighboring blocks. Soft-wrapped lines do not desync it: the
  editor-side position is computed from the real vertical bounds of every source line,
  wrapping included, rather than from the text-row height. Editor at the top or the bottom of
  the document puts the preview at the same edge. Sync is off in view mode and on the stacked
  narrow-screen layout (there is only one visible pane).
- **Text direction (RTL):** the "Direction" button switches the document between left-to-right
  and right-to-left — the editor pane and the whole preview follow, tables and lists mirror
  themselves. The direction of a new document and of an opened file is detected from its first
  letter; the chosen direction applies to the entire preview, while mixed-script fragments
  inside a line are handled by the Unicode bidirectional algorithm. In RTL mode the editor
  displays markup characters as bidirectional isolates per UTS #55 (unicode-bidi: isolate on
  a decorated layer), so neutral markup symbols do not scramble into the text; the document
  content itself is never altered. The choice is saved with the document and can be set when
  embedding via the `dir` option or the `data-md-dir` attribute. Latin and Cyrillic text are
  unaffected.
- **No global hotkeys** — everything is reachable through buttons. Tabs and the splitter are
  keyboard-accessible: Tab, Enter/Space on a tab, ←/→ on a focused splitter.

## Security

The preview is produced by a built-in Markdown parser and passed through
`sanitizeHTMLSafe()` — a DOM-whitelist sanitizer (no regex hacks):

- only safe tags are allowed (`p`, `h1–h6`, `a`, `img`, `code`, `pre`, lists, tables, etc.);
- only harmless attributes survive (`href`, `src`, `alt`, `title`, …);
- **all inline handlers (`onclick`, `onerror`, …) are stripped**;
- links and images are scheme-checked: relative URLs without a scheme are valid
  (CommonMark: `[text](note.md)` is a link), any scheme passes except a denied list
  (`javascript:`, `vbscript:`, `data:`, `file:` and a few others); neutralization covers
  control-character tricks (`java\tscript:`) and entity obfuscation (`java&#115;cript:`);
- `<script>`, `<iframe>` and similar are removed entirely.

Raw HTML inside Markdown either passes the whitelist or is rendered as escaped text.

## Memory footprint

Measured on the live demo page in a Chromium-based browser: an empty editor and a typical
10 KB document occupy **5–7 MB** of page memory, and the counter returns to its baseline after
a document is deleted — nothing accumulates. Details and the full methodology are in the
[test report](docs/memory-report.md) (in Russian).

## Development

```bash
npm install
npm test
```

Smoke tests run on jsdom: parser, sanitizer, linter, tabs/persistence, events,
auto-initialization, and the distribution page itself. They include the official
CommonMark 0.31.2 example suite (`test/commonmark-spec.json`, 652 examples): the parser
passes 573 of 573 outside the documented exclusions — `npm run spec:fetch` refreshes
the suite from spec.txt.

## Limitations

- The parser conforms to CommonMark [0.31.2](https://spec.commonmark.org/0.31.2/)
  (verified by the spec suite in the tests) plus GFM tables and strikethrough: ATX and setext
  headings, emphasis (delimiter-flanking rules, including intraword `_`), backslash escapes,
  entities (full numeric set, a curated named set), code spans, code blocks (fenced and
  indented), quotes with lazy continuation, lists with multi-paragraph items, links (inline
  with titles, multi-line reference definitions, shortcut), autolinks, soft and hard line
  breaks, tab expansion to tab stops. The only deliberate spec deviation: raw HTML is
  escaped as text (see "Security"); footnotes and task lists are not supported.
- `localStorage` is unavailable in some private modes; tab autosave silently disables and the
  editor keeps working.
- Files larger than 10 MB open with a warning: reading and parsing that much text may occupy
  the tab for a while.
- Quote and list nesting is capped at 50 levels — anything deeper renders as flat text; this
  protects the tab from exceptions and hangs on pathological markup.

## Parser CLI

The terminal viewer/filter **md2ansi** (Markdown → ANSI, Rust) — a faithful
port of this parser, 573/573 on CommonMark 0.31.2 — lives in its own
`md2ansi` repository (history preserved via `git subtree split`).

## License

[MIT](LICENSE) © Vitaliy Bondar
