# Glyph Forge

Build a **WOFF** or **WOFF2** webfont from SVG icons in your browser. Map each icon to a Unicode codepoint (for example an emoji), then download the font and a starter `@font-face` snippet.

**Nothing is uploaded.** SVGs are read with the [File API](https://developer.mozilla.org/en-US/docs/Web/API/File_API), fonts are built with [opentype.js](https://opentype.js.org/), and all work stays in the tab.

## Features

- Drag-and-drop or browse for `.svg` files
- Map glyphs with an emoji character or hex (`1F50D`, `U+1F50D`)
- Export **WOFF2** (Brotli) when the encoder loads, otherwise **WOFF** (zlib)
- Live preview and copy-paste CSS with `unicode-range`

## Run locally

This is a static site: `index.html`, `styles.css`, and `app.js`, plus scripts from CDNs.

### Option A — open the file

Double-click `index.html` or open it from the file manager. The app works for most features.

**Note:** Some browsers restrict **dynamic `import()`** (used to load the WOFF2/Brotli encoder) on `file://`. If WOFF2 fails to build, serve the folder over HTTP (Option B) or you will still get WOFF output.

### Option B — local HTTP server (recommended)

From this directory:

```bash
npx --yes serve .
```

Then open the URL shown (for example `http://localhost:3000`).

Other equivalents: `python -m http.server 8080`, VS Code “Live Server”, etc.

### GitHub Pages

Push this repo, enable **Pages** from the `main` branch (root). No build step required.

## Stack

| Piece | Role |
|--------|------|
| [opentype.js](https://github.com/opentypejs/opentype.js) | Build OTF/TTF outlines in memory |
| [pako](https://github.com/nodeca/pako) | DEFLATE for WOFF1 |
| [brotli-wasm](https://github.com/GoogleChromeLabs/brotli-wasm) | Brotli compression for WOFF2 (loaded at runtime from a CDN) |

UI fonts (optional, from Google Fonts): DotGothic16, Space Mono.

## Project layout

```
├── index.html    # Markup & CDN script tags
├── styles.css    # Layout and theme
├── app.js        # SVG parsing, font build, WOFF/WOFF2, UI
├── LICENSE       # MIT
└── README.md
```

## License

MIT — see [LICENSE](LICENSE).

## Contributing

Issues and pull requests are welcome. For larger changes, opening an issue first helps align on direction.
