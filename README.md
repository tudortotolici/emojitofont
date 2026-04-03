# Glyph Forge

Build a **WOFF** or **WOFF2** webfont from SVG icons in your browser. Map each icon to a Unicode codepoint (for example an emoji), then download the font and a starter `@font-face` snippet.

**Nothing is uploaded.** SVGs are read with the [File API](https://developer.mozilla.org/en-US/docs/Web/API/File_API), fonts are built with [opentype.js](https://opentype.js.org/), and all work stays in the tab.

## Features

- Drag-and-drop or browse for `.svg` files
- Map glyphs with an emoji character or hex (`1F50D`, `U+1F50D`)
- Export **WOFF2** (Brotli) when the encoder loads, otherwise **WOFF** (zlib)
- Live preview and copy-paste CSS with `unicode-range`

## Stack

| Piece | Role |
|--------|------|
| [opentype.js](https://github.com/opentypejs/opentype.js) | Build OTF/TTF outlines in memory |
| [pako](https://github.com/nodeca/pako) | DEFLATE for WOFF1 |
| [brotli-wasm](https://github.com/GoogleChromeLabs/brotli-wasm) | Brotli compression for WOFF2 (loaded at runtime from a CDN) |

## License

MIT — see [LICENSE](LICENSE).

## Contributing

Issues and pull requests are welcome. For larger changes, opening an issue first helps align on direction.
