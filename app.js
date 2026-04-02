/**
 * =============================================================================
 * GLYPH FORGE — app.js (browser-only icon font builder)
 * =============================================================================
 *
 * WHAT THIS APP DOES (read this first)
 * ------------------------------------
 * 1. You drop SVG files. We read each file as text and parse the <svg>.
 * 2. We turn every drawable shape into SVG <path> "d" strings (outline data).
 * 3. You type an emoji OR a Unicode codepoint (hex). That picks which character
 *    slot in the font this icon will replace (e.g. 🔍 → U+1F50D).
 * 4. We use **opentype.js** to build a real OpenType font in memory (glyphs,
 *    metrics, cmap table so the OS/browser maps codepoints → outlines).
 * 5. We wrap that binary font as **WOFF** (zlib/deflate via **pako**) or
 *    **WOFF2** (Brotli via **brotli-wasm**, loaded from a CDN) for smaller files.
 * 6. Nothing is uploaded to a server — FileReader + ArrayBuffers only.
 *
 * KEY IDEAS FOR LEARNERS
 * ----------------------
 * • **Unicode codepoint**: A number (often written U+1F50D) that identifies one
 *   character. Fonts map codepoints → glyph outlines.
 * • **Units per em (UPM)**: Font coordinates live in abstract "font units".
 *   We scale each SVG's viewBox into a square of 1000 units (see svgToGlyphPath).
 * • **SVG vs font coordinates**: SVG usually has Y going **down**; OpenType has Y
 *   going **up**, so we flip with ty(y).
 * • **Stroke icons** (Lucide, Feather): Often `fill="none"` + `stroke`. TrueType
 *   glyphs are **filled regions**. We approximate strokes by expanding them to
 *   outlines (flatten curves → offset polyline → closed path).
 * • **WOFF / WOFF2**: Containers around the same sfnt tables as .otf/.ttf, with
 *   compression. Browsers load them with @font-face.
 *
 * EXTERNAL LIBRARIES (loaded from index.html)
 * -------------------------------------------
 * • opentype.js — build Glyph / Font objects and emit OTF bytes.
 * • pako — DEFLATE; used for WOFF1 table compression.
 * • brotli-wasm — loaded dynamically (ensureBrotli) for WOFF2.
 *
 * FILE MAP (sections below match the // ─── headers)
 * --------------------------------------------------
 * State & escaping helpers → File upload → parseSVG → path tokenizer →
 * arc → stroke expansion → svgToGlyphPath → UI render → WOFF builders →
 * build button handler.
 *
 * =============================================================================
 */
(function () {
  'use strict';

  // ─────────────────────────────────────────────────────────────────────────────
  // STATE
  // ─────────────────────────────────────────────────────────────────────────────
  // Each glyph is one uploaded SVG the user is mapping to a Unicode slot:
  //   id          — stable id for DOM / removal
  //   name        — filename (without .svg), used as glyph name in the font
  //   svgText     — raw file string (for preview + re-parse if needed)
  //   svgParsed   — { viewBox, paths[], svgText } where paths are SVG path "d" strings
  //   emoji       — raw input (for display); codepoint is the resolved number or null
  //   codepoint   — Unicode scalar value (e.g. 0x1F50D), or null until valid input
  // ─────────────────────────────────────────────────────────────────────────────
  let glyphs = [];
  let glyphIdCounter = 0;

  // ─────────────────────────────────────────────────────────────────────────────
  // STRING HELPERS (security + CSS / download safety)
  // ─────────────────────────────────────────────────────────────────────────────
  // When we inject user-controlled text into innerHTML or attributes, we must
  // escape so `<script>` etc. cannot run. Font names also need escaping when
  // embedded in CSS strings.

  /** Turn plain text into HTML-safe text (for text nodes / innerHTML text). */
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** Escape for HTML attribute values wrapped in double quotes. */
  function escapeAttr(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;');
  }

  /**
   * Escape text that will sit inside a CSS double-quoted string (e.g. font-family).
   * Backslashes and quotes must be prefixed so the stylesheet parses correctly.
   */
  function escapeCssString(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  /** Sanitize a filename for download: remove weird characters, cap length. */
  function safeDownloadBasename(name) {
    const t = String(name).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 180);
    return t || 'font';
  }

  /**
   * Preview-only SVG cleanup. The font uses parsed path geometry, not this HTML.
   * We still remove <script>, event handlers, and foreignObject so the thumbnail
   * cannot execute code if a user drops a malicious SVG.
   */
  function sanitizeSvgForPreview(svgText) {
    try {
      const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
      const svg = doc.querySelector('svg');
      if (!svg) return svgText;
      svg.querySelectorAll('script, foreignObject').forEach((el) => el.remove());
      svg.querySelectorAll('*').forEach((el) => {
        el.getAttributeNames()
          .filter((n) => n.toLowerCase().startsWith('on'))
          .forEach((n) => el.removeAttribute(n));
      });
      return svg.outerHTML;
    } catch {
      return svgText;
    }
  }

  // Cache main DOM nodes once (this script runs after DOM is parsed thanks to defer).
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const grid = document.getElementById('glyphsGrid');
  const buildBtn = document.getElementById('buildBtn');
  const buildStatus = document.getElementById('buildStatus');
  const cssOutput = document.getElementById('cssOutput');
  const cssCode = document.getElementById('cssCode');
  const counter = document.getElementById('counter');
  const emptyState = document.getElementById('emptyState');

  // ─────────────────────────────────────────────────────────────────────────────
  // FILE UPLOAD (drag / drop + hidden <input type="file">)
  // ─────────────────────────────────────────────────────────────────────────────
  // Browsers fire dragover continuously; we must preventDefault() on dragover + drop
  // or the browser will navigate away / not expose file data. Keyboard users can
  // focus the dropzone and press Enter/Space to trigger the file picker.

  dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', e => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    handleFiles(e.dataTransfer.files);
  });
  fileInput.addEventListener('change', (e) => handleFiles(e.target.files));

  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });

  /** Read each dropped/selected file as UTF-8 text, then add as a glyph row. */
  function handleFiles(files) {
    Array.from(files).forEach(f => {
      if (!f.name.endsWith('.svg')) return;
      const reader = new FileReader();
      reader.onload = () => addGlyph(f.name.replace('.svg', ''), reader.result);
      reader.readAsText(f);
    });
  }

  /** Parse SVG → push glyph state → re-render the grid. */
  function addGlyph(name, svgText) {
    const parsed = parseSVG(svgText);
    if (!parsed) { console.warn('Could not parse SVG:', name); return; }
    const g = {
      id: ++glyphIdCounter,
      name,
      svgText,
      svgParsed: parsed,
      emoji: '',
      codepoint: null
    };
    glyphs.push(g);
    renderAll();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // SVG → FLAT PATH STRINGS
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * parseSVG — turn arbitrary SVG markup into something the font builder can eat.
   *
   * Why so much code? Icon packs use <path>, but also <circle>, <rect>, <line>,
   * etc. opentype.js wants path commands, so we normalize everything to `d` strings.
   *
   * ViewBox: defines the coordinate system. If missing, we fall back to width/height
   * or a default 24×24 — same idea as in a design tool's "artboard".
   *
   * Stroke-based icons: Many UI sets draw with strokes (outline only). Fonts need
   * **filled** areas. We detect `fill="none"` + stroke on the root <svg> and run
   * expandStroke() to convert strokes to closed outlines (see that section).
   */
  function parseSVG(svgText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgText, 'image/svg+xml');
    const svg = doc.querySelector('svg');
    if (!svg) return null;

    let vb = svg.getAttribute('viewBox');
    let viewBox;
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/).map(Number);
      viewBox = { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
    } else {
      const w = parseFloat(svg.getAttribute('width')) || 24;
      const h = parseFloat(svg.getAttribute('height')) || 24;
      viewBox = { minX: 0, minY: 0, width: w, height: h };
    }

    // Collect drawable geometry as path `d` strings. opentype.js does not parse SVG XML;
    // we only feed it path commands.
    const paths = [];

    // Native <path d="..."> — already in the right format.
    svg.querySelectorAll('path').forEach(p => {
      const d = p.getAttribute('d');
      if (d) paths.push(d);
    });

    // Circles → path
    svg.querySelectorAll('circle').forEach(c => {
      const cx = parseFloat(c.getAttribute('cx')) || 0;
      const cy = parseFloat(c.getAttribute('cy')) || 0;
      const r = parseFloat(c.getAttribute('r')) || 0;
      if (r > 0) {
        paths.push(`M${cx-r},${cy} A${r},${r},0,1,0,${cx+r},${cy} A${r},${r},0,1,0,${cx-r},${cy}Z`);
      }
    });

    // Rects → path
    svg.querySelectorAll('rect').forEach(el => {
      const x = parseFloat(el.getAttribute('x')) || 0;
      const y = parseFloat(el.getAttribute('y')) || 0;
      const w = parseFloat(el.getAttribute('width')) || 0;
      const h = parseFloat(el.getAttribute('height')) || 0;
      const rx = parseFloat(el.getAttribute('rx')) || 0;
      const ry = parseFloat(el.getAttribute('ry')) || rx;
      if (w > 0 && h > 0) {
        if (rx > 0 || ry > 0) {
          const r = Math.min(rx, w/2), ry2 = Math.min(ry, h/2);
          paths.push(`M${x+r},${y} L${x+w-r},${y} A${r},${ry2},0,0,1,${x+w},${y+ry2} L${x+w},${y+h-ry2} A${r},${ry2},0,0,1,${x+w-r},${y+h} L${x+r},${y+h} A${r},${ry2},0,0,1,${x},${y+h-ry2} L${x},${y+ry2} A${r},${ry2},0,0,1,${x+r},${y}Z`);
        } else {
          paths.push(`M${x},${y} L${x+w},${y} L${x+w},${y+h} L${x},${y+h}Z`);
        }
      }
    });

    // Polygons → path
    svg.querySelectorAll('polygon').forEach(el => {
      const pts = el.getAttribute('points');
      if (pts) {
        const nums = pts.trim().split(/[\s,]+/).map(Number);
        let d = '';
        for (let i = 0; i < nums.length; i += 2) {
          d += (i === 0 ? 'M' : 'L') + nums[i] + ',' + nums[i+1];
        }
        d += 'Z';
        paths.push(d);
      }
    });

    // Polylines → path (no close)
    svg.querySelectorAll('polyline').forEach(el => {
      const pts = el.getAttribute('points');
      if (pts) {
        const nums = pts.trim().split(/[\s,]+/).map(Number);
        let d = '';
        for (let i = 0; i < nums.length; i += 2) {
          d += (i === 0 ? 'M' : 'L') + nums[i] + ',' + nums[i+1];
        }
        paths.push(d);
      }
    });

    // Lines → path
    svg.querySelectorAll('line').forEach(el => {
      const x1 = parseFloat(el.getAttribute('x1')) || 0;
      const y1 = parseFloat(el.getAttribute('y1')) || 0;
      const x2 = parseFloat(el.getAttribute('x2')) || 0;
      const y2 = parseFloat(el.getAttribute('y2')) || 0;
      paths.push(`M${x1},${y1} L${x2},${y2}`);
    });

    // Ellipses → path
    svg.querySelectorAll('ellipse').forEach(el => {
      const cx = parseFloat(el.getAttribute('cx')) || 0;
      const cy = parseFloat(el.getAttribute('cy')) || 0;
      const rx = parseFloat(el.getAttribute('rx')) || 0;
      const ry = parseFloat(el.getAttribute('ry')) || 0;
      if (rx > 0 && ry > 0) {
        paths.push(`M${cx-rx},${cy} A${rx},${ry},0,1,0,${cx+rx},${cy} A${rx},${ry},0,1,0,${cx-rx},${cy}Z`);
      }
    });

    if (paths.length === 0) return null;

    // Stroke-only icons: draw with outlines, not fills. We convert strokes to fills
    // so the glyph has actual area to rasterize. Heuristic: root fill none + stroke set.
    const rootFill = svg.getAttribute('fill') || '';
    const rootStroke = svg.getAttribute('stroke') || '';
    const isStrokeBased = (rootFill === 'none' && rootStroke && rootStroke !== 'none');

    if (isStrokeBased) {
      const sw = parseFloat(svg.getAttribute('stroke-width')) || 2;
      const lc = svg.getAttribute('stroke-linecap') || 'butt';
      const expanded = [];
      for (const d of paths) {
        const ex = expandStroke(d, sw, lc);
        if (ex) expanded.push(ex);
      }
      if (expanded.length > 0) {
        return { viewBox, paths: expanded, svgText };
      }
    }

    return { viewBox, paths, svgText };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // SVG PATH "d" ATTRIBUTE — TOKENIZE & PARSE
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * A path `d` is a mini-language: letters (M, L, C, Z, …) followed by numbers.
   * tokenizePath splits it into commands vs numeric tokens. parsePathCommands then
   * groups numbers with each command (including repeated implicit coordinates after M).
   *
   * Spec reference: SVG path data — https://www.w3.org/TR/SVG/paths.html
   */
  function tokenizePath(d) {
    const tokens = [];
    const re = /([MmLlHhVvCcSsQqTtAaZz])|([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/g;
    let m;
    while ((m = re.exec(d)) !== null) {
      if (m[1]) tokens.push({ type: 'cmd', value: m[1] });
      else tokens.push({ type: 'num', value: parseFloat(m[2]) });
    }
    return tokens;
  }

  /**
   * Convert tokenized path data into a flat list of { cmd, args }.
   * Uppercase commands = absolute coordinates; lowercase = relative to current point.
   */
  function parsePathCommands(d) {
    const tokens = tokenizePath(d);
    const cmds = [];
    let i = 0;

    function nums(count) {
      const arr = [];
      for (let j = 0; j < count && i < tokens.length; j++) {
        if (tokens[i].type === 'num') arr.push(tokens[i++].value);
        else break;
      }
      return arr;
    }

    while (i < tokens.length) {
      if (tokens[i].type !== 'cmd') { i++; continue; }
      const cmd = tokens[i++].value;

      switch(cmd) {
        case 'M': case 'm': {
          let args = nums(2);
          while (args.length >= 2) {
            cmds.push({ cmd, args: args.splice(0, 2) });
          }
          break;
        }
        case 'L': case 'l': case 'T': case 't': {
          let args = nums(2);
          while (args.length >= 2) {
            cmds.push({ cmd, args: args.splice(0, 2) });
          }
          break;
        }
        case 'H': case 'h': case 'V': case 'v': {
          let args = nums(1);
          while (args.length >= 1) {
            cmds.push({ cmd, args: args.splice(0, 1) });
          }
          break;
        }
        case 'C': case 'c': {
          let args = nums(6);
          while (args.length >= 6) {
            cmds.push({ cmd, args: args.splice(0, 6) });
          }
          break;
        }
        case 'S': case 's': case 'Q': case 'q': {
          let args = nums(4);
          while (args.length >= 4) {
            cmds.push({ cmd, args: args.splice(0, 4) });
          }
          break;
        }
        case 'A': case 'a': {
          let args = nums(7);
          while (args.length >= 7) {
            cmds.push({ cmd, args: args.splice(0, 7) });
          }
          break;
        }
        case 'Z': case 'z':
          cmds.push({ cmd, args: [] });
          break;
      }
    }
    return cmds;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // ELLIPTICAL ARC (SVG "A" command) → CUBIC BEZIER SEGMENTS
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * SVG arcs are defined by radii + rotation + two flags + end point. opentype.js
   * path API uses cubic Bézier curves, not arcs. This function implements the
   * standard conversion: find center parameterization, split the arc into ≤90°
   * pieces, and approximate each with a cubic (same math as SVG spec).
   *
   * Returns an array of pseudo-commands: ['L', x, y] for degenerate lines, or
   * ['C', c1x, c1y, c2x, c2y, ex, ey] for cubics.
   */
  function arcToCubic(x1, y1, rx, ry, angle, largeArc, sweep, x2, y2) {
    if (rx === 0 || ry === 0) return [['L', x2, y2]];

    const phi = angle * Math.PI / 180;
    const cosPhi = Math.cos(phi), sinPhi = Math.sin(phi);
    const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
    const x1p = cosPhi * dx + sinPhi * dy;
    const y1p = -sinPhi * dx + cosPhi * dy;

    let rxSq = rx * rx, rySq = ry * ry;
    const x1pSq = x1p * x1p, y1pSq = y1p * y1p;

    let lambda = x1pSq / rxSq + y1pSq / rySq;
    if (lambda > 1) {
      const s = Math.sqrt(lambda);
      rx *= s; ry *= s;
      rxSq = rx * rx; rySq = ry * ry;
    }

    let sq = (rxSq * rySq - rxSq * y1pSq - rySq * x1pSq) / (rxSq * y1pSq + rySq * x1pSq);
    if (sq < 0) sq = 0;
    let coef = Math.sqrt(sq) * (largeArc === sweep ? -1 : 1);
    const cxp = coef * rx * y1p / ry;
    const cyp = coef * -ry * x1p / rx;

    const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
    const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

    function vecAngle(ux, uy, vx, vy) {
      const dot = ux * vx + uy * vy;
      const len = Math.sqrt((ux*ux + uy*uy) * (vx*vx + vy*vy));
      let a = Math.acos(Math.max(-1, Math.min(1, dot / len)));
      if (ux * vy - uy * vx < 0) a = -a;
      return a;
    }

    let theta1 = vecAngle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    let dTheta = vecAngle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);

    if (!sweep && dTheta > 0) dTheta -= 2 * Math.PI;
    if (sweep && dTheta < 0) dTheta += 2 * Math.PI;

    const segments = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
    const delta = dTheta / segments;
    const t = (4 / 3) * Math.tan(delta / 4);
    const curves = [];

    for (let i = 0; i < segments; i++) {
      const a1 = theta1 + i * delta;
      const a2 = theta1 + (i + 1) * delta;
      const cos1 = Math.cos(a1), sin1 = Math.sin(a1);
      const cos2 = Math.cos(a2), sin2 = Math.sin(a2);

      const ep1x = rx * cos1, ep1y = ry * sin1;
      const ep2x = rx * cos2, ep2y = ry * sin2;

      const cp1x = ep1x - t * rx * sin1;
      const cp1y = ep1y + t * ry * cos1;
      const cp2x = ep2x + t * rx * sin2;
      const cp2y = ep2y - t * ry * cos2;

      function rot(px, py) {
        return [cosPhi * px - sinPhi * py + cx, sinPhi * px + cosPhi * py + cy];
      }

      const [c1x, c1y] = rot(cp1x, cp1y);
      const [c2x, c2y] = rot(cp2x, cp2y);
      const [ex, ey] = rot(ep2x, ep2y);

      curves.push(['C', c1x, c1y, c2x, c2y, ex, ey]);
    }
    return curves;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // STROKE → FILL (approximate vector stroke as a filled outline)
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * TrueType/OpenType glyphs are filled regions. A 2px "stroke" in SVG is not
   * stored as stroke — we simulate it by:
   *
   *   1) flattenToSubPaths — walk path commands, convert curves to many points
   *      (adaptive subdivision until flat enough).
   *   2) outlineSubPath — for each polyline, offset left/right by half stroke
   *      width, join corners (miter), add caps at open ends (round/square).
   *   3) expandStroke — concatenate outlines for each sub-path.
   *
   * This is a simplified raster-free approach; very complex joins may differ
   * slightly from a full SVG renderer.
   */

  /**
   * Walk one path `d` string and emit sub-paths: { points: [{x,y},...], closed }.
   * Curves are subdivided into polylines so offset math stays simple.
   */
  function flattenToSubPaths(pathD) {
    const cmds = parsePathCommands(pathD);
    const subPaths = [];
    let pts = [];
    let curX = 0, curY = 0, startX = 0, startY = 0;
    let lastCpX = 0, lastCpY = 0, lastCmd = '', isClosed = false;

    function flush() {
      if (pts.length >= 2) subPaths.push({ points: pts.slice(), closed: isClosed });
      pts = []; isClosed = false;
    }

    /** Recursive subdivision of a cubic Bézier until the segment is nearly flat. */
    function flatCubic(x0, y0, x1, y1, x2, y2, x3, y3, dep) {
      if (dep > 10) { pts.push({x:x3,y:y3}); return; }
      const ex = x3-x0, ey = y3-y0;
      const d = Math.abs((x1-x3)*ey-(y1-y3)*ex) + Math.abs((x2-x3)*ey-(y2-y3)*ex);
      if (d*d < 0.25*(ex*ex+ey*ey)) { pts.push({x:x3,y:y3}); return; }
      const a=(x0+x1)/2, b=(y0+y1)/2, c=(x1+x2)/2, dd=(y1+y2)/2;
      const e=(x2+x3)/2, f=(y2+y3)/2, g=(a+c)/2, h=(b+dd)/2;
      const ii=(c+e)/2, j=(dd+f)/2, k=(g+ii)/2, l=(h+j)/2;
      flatCubic(x0,y0,a,b,g,h,k,l,dep+1);
      flatCubic(k,l,ii,j,e,f,x3,y3,dep+1);
    }

    /** Same idea for quadratic Bézier curves (Q/T commands). */
    function flatQuad(x0, y0, x1, y1, x2, y2, dep) {
      if (dep > 10) { pts.push({x:x2,y:y2}); return; }
      const ex = x2-x0, ey = y2-y0;
      const d = Math.abs((x1-x2)*ey-(y1-y2)*ex);
      if (d*d < 0.25*(ex*ex+ey*ey)) { pts.push({x:x2,y:y2}); return; }
      const mx1=(x0+x1)/2, my1=(y0+y1)/2, mx2=(x1+x2)/2, my2=(y1+y2)/2;
      const mx=(mx1+mx2)/2, my=(my1+my2)/2;
      flatQuad(x0,y0,mx1,my1,mx,my,dep+1);
      flatQuad(mx,my,mx2,my2,x2,y2,dep+1);
    }

    for (const {cmd, args} of cmds) {
      const C = cmd.toUpperCase(), isRel = cmd === cmd.toLowerCase();
      let ax, ay;
      switch(C) {
        case 'M':
          flush();
          ax = isRel ? curX+args[0] : args[0];
          ay = isRel ? curY+args[1] : args[1];
          pts.push({x:ax,y:ay});
          curX = startX = ax; curY = startY = ay;
          break;
        case 'L':
          ax = isRel ? curX+args[0] : args[0];
          ay = isRel ? curY+args[1] : args[1];
          pts.push({x:ax,y:ay}); curX=ax; curY=ay;
          break;
        case 'H':
          ax = isRel ? curX+args[0] : args[0];
          pts.push({x:ax,y:curY}); curX=ax;
          break;
        case 'V':
          ay = isRel ? curY+args[0] : args[0];
          pts.push({x:curX,y:ay}); curY=ay;
          break;
        case 'C': {
          const [x1,y1,x2,y2,x,y] = isRel
            ? [curX+args[0],curY+args[1],curX+args[2],curY+args[3],curX+args[4],curY+args[5]]
            : args;
          flatCubic(curX,curY,x1,y1,x2,y2,x,y,0);
          lastCpX=x2; lastCpY=y2; curX=x; curY=y; break;
        }
        case 'S': {
          let cx1=curX, cy1=curY;
          if ('CcSs'.includes(lastCmd)) { cx1=2*curX-lastCpX; cy1=2*curY-lastCpY; }
          const [x2,y2,x,y] = isRel
            ? [curX+args[0],curY+args[1],curX+args[2],curY+args[3]] : args;
          flatCubic(curX,curY,cx1,cy1,x2,y2,x,y,0);
          lastCpX=x2; lastCpY=y2; curX=x; curY=y; break;
        }
        case 'Q': {
          const [x1,y1,x,y] = isRel
            ? [curX+args[0],curY+args[1],curX+args[2],curY+args[3]] : args;
          flatQuad(curX,curY,x1,y1,x,y,0);
          lastCpX=x1; lastCpY=y1; curX=x; curY=y; break;
        }
        case 'T': {
          let cx1=curX, cy1=curY;
          if ('QqTt'.includes(lastCmd)) { cx1=2*curX-lastCpX; cy1=2*curY-lastCpY; }
          ax = isRel ? curX+args[0] : args[0];
          ay = isRel ? curY+args[1] : args[1];
          flatQuad(curX,curY,cx1,cy1,ax,ay,0);
          lastCpX=cx1; lastCpY=cy1; curX=ax; curY=ay; break;
        }
        case 'A': {
          const [rx,ry,angle,la,sw] = args;
          ax = isRel ? curX+args[5] : args[5];
          ay = isRel ? curY+args[6] : args[6];
          const curves = arcToCubic(curX,curY,rx,ry,angle,la?1:0,sw?1:0,ax,ay);
          let px=curX, py=curY;
          for (const cc of curves) {
            if (cc[0]==='L') { pts.push({x:cc[1],y:cc[2]}); px=cc[1]; py=cc[2]; }
            else { flatCubic(px,py,cc[1],cc[2],cc[3],cc[4],cc[5],cc[6],0); px=cc[5]; py=cc[6]; }
          }
          curX=ax; curY=ay; break;
        }
        case 'Z':
          isClosed = true; curX=startX; curY=startY; flush(); break;
      }
      lastCmd = cmd;
    }
    flush();
    return subPaths;
  }

  /**
   * Given a centerline polyline and half the stroke width, build a closed path
   * that outlines the "tube" around the line:
   *   - Walk left offset points, then right offset points (or caps).
   *   - `closed` means treat as a polygon (e.g. filled shape); otherwise draw
   *     end caps (round caps use tiny circular arcs).
   */
  function outlineSubPath(points, halfW, closed, linecap) {
    // Remove near-duplicate points
    const pts = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const dx = points[i].x - pts[pts.length-1].x;
      const dy = points[i].y - pts[pts.length-1].y;
      if (dx*dx + dy*dy > 0.0001) pts.push(points[i]);
    }
    if (closed && pts.length > 2) {
      const dx = pts[0].x - pts[pts.length-1].x;
      const dy = pts[0].y - pts[pts.length-1].y;
      if (dx*dx + dy*dy < 0.0001) pts.pop();
    }
    const n = pts.length;
    if (n < 2) return '';

    // Segment normals
    const segCount = closed ? n : n - 1;
    const norms = [];
    for (let i = 0; i < segCount; i++) {
      const j = (i + 1) % n;
      const dx = pts[j].x - pts[i].x, dy = pts[j].y - pts[i].y;
      const len = Math.sqrt(dx*dx + dy*dy);
      norms.push(len > 0.001 ? { x: -dy/len, y: dx/len } : { x: 0, y: 0 });
    }

    // Offset at each vertex using miter join
    const left = [], right = [];
    for (let i = 0; i < n; i++) {
      const before = closed ? norms[(i-1+segCount)%segCount] : (i > 0 ? norms[i-1] : null);
      const after  = closed ? norms[i % segCount] : (i < n-1 ? norms[i] : null);
      let nx, ny;

      if (before && after) {
        nx = before.x + after.x; ny = before.y + after.y;
        const len = Math.sqrt(nx*nx + ny*ny);
        if (len > 0.001) {
          nx /= len; ny /= len;
          const dot = nx * before.x + ny * before.y;
          const sc = dot > 0.15 ? halfW / dot : halfW / 0.15;
          nx *= sc; ny *= sc;
        } else { nx = before.x * halfW; ny = before.y * halfW; }
      } else if (after) { nx = after.x * halfW; ny = after.y * halfW; }
      else { nx = before.x * halfW; ny = before.y * halfW; }

      left.push({ x: pts[i].x + nx, y: pts[i].y + ny });
      right.push({ x: pts[i].x - nx, y: pts[i].y - ny });
    }

    // Build outline path
    let d = `M${left[0].x},${left[0].y}`;
    for (let i = 1; i < n; i++) d += `L${left[i].x},${left[i].y}`;

    if (closed) {
      d += 'Z';
      d += `M${right[n-1].x},${right[n-1].y}`;
      for (let i = n-2; i >= 0; i--) d += `L${right[i].x},${right[i].y}`;
      d += 'Z';
    } else {
      // End cap
      if (linecap === 'round') {
        d += `A${halfW},${halfW},0,0,1,${right[n-1].x},${right[n-1].y}`;
      } else if (linecap === 'square') {
        const sn = norms[norms.length-1];
        const dirX = sn.y, dirY = -sn.x;
        d += `L${left[n-1].x+dirX*halfW},${left[n-1].y+dirY*halfW}`;
        d += `L${right[n-1].x+dirX*halfW},${right[n-1].y+dirY*halfW}`;
      }
      d += `L${right[n-1].x},${right[n-1].y}`;
      for (let i = n-2; i >= 0; i--) d += `L${right[i].x},${right[i].y}`;
      // Start cap
      if (linecap === 'round') {
        d += `A${halfW},${halfW},0,0,1,${left[0].x},${left[0].y}`;
      } else if (linecap === 'square') {
        const sn = norms[0];
        const dirX = -sn.y, dirY = sn.x;
        d += `L${right[0].x+dirX*halfW},${right[0].y+dirY*halfW}`;
        d += `L${left[0].x+dirX*halfW},${left[0].y+dirY*halfW}`;
      }
      d += 'Z';
    }
    return d;
  }

  /** Full stroke expansion: flatten sub-paths, outline each, concatenate `d` strings. */
  function expandStroke(pathD, strokeWidth, linecap) {
    const halfW = strokeWidth / 2;
    const subs = flattenToSubPaths(pathD);
    let out = '';
    for (const sp of subs) {
      out += outlineSubPath(sp.points, halfW, sp.closed, linecap);
    }
    return out;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // PARSED SVG PATHS → opentype.Path (font coordinates)
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * Scale the SVG viewBox into a UPM×UPM square (minus a small margin), then
   * emit moveTo / lineTo / curveTo / close into an opentype.Path instance.
   *
   * **Y-axis flip**: SVG y grows downward; font Y grows upward. We map with
   *   ty(y) = unitsPerEm - (scaledY)
   *
   * This must stay in sync with parsePathCommands / arcToCubic logic above.
   */
  function svgToGlyphPath(svgParsed, unitsPerEm) {
    const vb = svgParsed.viewBox;
    const maxDim = Math.max(vb.width, vb.height);
    const margin = unitsPerEm * 0.05;
    const scale = (unitsPerEm - margin * 2) / maxDim;
    const offsetX = (unitsPerEm - vb.width * scale) / 2 - vb.minX * scale;
    const offsetY = (unitsPerEm - vb.height * scale) / 2 - vb.minY * scale;

    function tx(x) { return x * scale + offsetX; }
    function ty(y) { return unitsPerEm - (y * scale + offsetY); }

    const path = new opentype.Path();
    let curX = 0, curY = 0, startX = 0, startY = 0;
    let lastCpX = 0, lastCpY = 0, lastCmd = '';

    for (const d of svgParsed.paths) {
      const cmds = parsePathCommands(d);

      for (const { cmd, args } of cmds) {
        const isRel = cmd === cmd.toLowerCase();
        const C = cmd.toUpperCase();

        let ax, ay;
        switch(C) {
          case 'M':
            ax = isRel ? curX + args[0] : args[0];
            ay = isRel ? curY + args[1] : args[1];
            path.moveTo(tx(ax), ty(ay));
            curX = startX = ax; curY = startY = ay;
            break;
          case 'L':
            ax = isRel ? curX + args[0] : args[0];
            ay = isRel ? curY + args[1] : args[1];
            path.lineTo(tx(ax), ty(ay));
            curX = ax; curY = ay;
            break;
          case 'H':
            ax = isRel ? curX + args[0] : args[0];
            path.lineTo(tx(ax), ty(curY));
            curX = ax;
            break;
          case 'V':
            ay = isRel ? curY + args[0] : args[0];
            path.lineTo(tx(curX), ty(ay));
            curY = ay;
            break;
          case 'C': {
            const [x1, y1, x2, y2, x, y] = isRel
              ? [curX+args[0], curY+args[1], curX+args[2], curY+args[3], curX+args[4], curY+args[5]]
              : args;
            path.curveTo(tx(x1), ty(y1), tx(x2), ty(y2), tx(x), ty(y));
            lastCpX = x2; lastCpY = y2;
            curX = x; curY = y;
            break;
          }
          case 'S': {
            let cx1 = curX, cy1 = curY;
            if ('CcSs'.includes(lastCmd)) {
              cx1 = 2 * curX - lastCpX;
              cy1 = 2 * curY - lastCpY;
            }
            const [x2, y2, x, y] = isRel
              ? [curX+args[0], curY+args[1], curX+args[2], curY+args[3]]
              : args;
            path.curveTo(tx(cx1), ty(cy1), tx(x2), ty(y2), tx(x), ty(y));
            lastCpX = x2; lastCpY = y2;
            curX = x; curY = y;
            break;
          }
          case 'Q': {
            const [x1, y1, x, y] = isRel
              ? [curX+args[0], curY+args[1], curX+args[2], curY+args[3]]
              : args;
            path.quadraticCurveTo(tx(x1), ty(y1), tx(x), ty(y));
            lastCpX = x1; lastCpY = y1;
            curX = x; curY = y;
            break;
          }
          case 'T': {
            let cx1 = curX, cy1 = curY;
            if ('QqTt'.includes(lastCmd)) {
              cx1 = 2 * curX - lastCpX;
              cy1 = 2 * curY - lastCpY;
            }
            ax = isRel ? curX + args[0] : args[0];
            ay = isRel ? curY + args[1] : args[1];
            path.quadraticCurveTo(tx(cx1), ty(cy1), tx(ax), ty(ay));
            lastCpX = cx1; lastCpY = cy1;
            curX = ax; curY = ay;
            break;
          }
          case 'A': {
            const [rx, ry, angle, largeArcRaw, sweepRaw] = args;
            const largeArc = largeArcRaw ? 1 : 0;
            const sweep = sweepRaw ? 1 : 0;
            ax = isRel ? curX + args[5] : args[5];
            ay = isRel ? curY + args[6] : args[6];
            const curves = arcToCubic(curX, curY, rx, ry, angle, largeArc, sweep, ax, ay);
            for (const c of curves) {
              if (c[0] === 'L') {
                path.lineTo(tx(c[1]), ty(c[2]));
              } else {
                path.curveTo(tx(c[1]), ty(c[2]), tx(c[3]), ty(c[4]), tx(c[5]), ty(c[6]));
              }
            }
            curX = ax; curY = ay;
            break;
          }
          case 'Z':
            path.close();
            curX = startX; curY = startY;
            break;
        }
        lastCmd = cmd;
      }
    }
    return path;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // USER INPUT → UNICODE CODEPOINT
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * Accepts:
   *   • Hex: "1F50D", "U+1F50D", "0x1F50D"
   *   • One emoji character (we take the first codepoint, not full grapheme cluster)
   * ASCII letters alone are rejected (codepoint ≤ 127) so random letters don't
   * map to control characters in the font.
   */
  function parseEmojiInput(val) {
    val = val.trim();
    if (!val) return null;

    // Hex codepoint like "1F50D" or "U+1F50D"
    const hexMatch = val.match(/^(?:U\+|0x)?([0-9A-Fa-f]{4,6})$/);
    if (hexMatch) return parseInt(hexMatch[1], 16);

    // Actual emoji character — use first codepoint
    const cp = val.codePointAt(0);
    if (cp > 127) return cp;

    return null;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // UI: GLYPH GRID (cards + live codepoint display)
  // ─────────────────────────────────────────────────────────────────────────────
  /** Rebuild the list of glyph cards from `glyphs` (called after add/remove). */
  function renderAll() {
    grid.innerHTML = '';
    counter.style.display = glyphs.length ? 'flex' : 'none';
    emptyState.style.display = glyphs.length ? 'none' : 'block';

    let mapped = 0;
    glyphs.forEach(g => {
      if (g.codepoint) mapped++;

      const card = document.createElement('div');
      card.className = 'glyph-card' + (g.codepoint ? ' mapped' : '');

      const previewSvg = sanitizeSvgForPreview(g.svgText);
      const safeName = escapeHtml(g.name);

      card.innerHTML = `
        <button type="button" class="glyph-remove" data-id="${g.id}" aria-label="Remove ${safeName}">&times;</button>
        <div class="glyph-preview" style="color: var(--text)">
          ${previewSvg}
        </div>
        <div class="glyph-name" title="${safeName}">${safeName}</div>
        <div class="glyph-input-row">
          <input class="glyph-emoji-input" data-id="${g.id}" type="text"
            placeholder="emoji or hex"
            autocomplete="off"
            value="${escapeAttr(g.emoji)}">
        </div>
        <div class="glyph-codepoint">
          ${g.codepoint ? 'U+<span>' + g.codepoint.toString(16).toUpperCase().padStart(4, '0') + '</span>' : '&nbsp;'}
        </div>
      `;
      grid.appendChild(card);

      // Style SVG in preview
      const svgEl = card.querySelector('.glyph-preview svg');
      if (svgEl) {
        svgEl.style.width = '60%';
        svgEl.style.height = '60%';
        svgEl.removeAttribute('width');
        svgEl.removeAttribute('height');
      }
    });

    document.getElementById('totalCount').textContent = glyphs.length;
    document.getElementById('mappedCount').textContent = mapped;
    buildBtn.disabled = mapped === 0;
  }

  // Event delegation: inputs and remove buttons are recreated every render, so we
  // listen on the stable parent `#glyphsGrid` instead of rebinding N handlers.

  grid.addEventListener('input', e => {
    if (e.target.classList.contains('glyph-emoji-input')) {
      const id = parseInt(e.target.dataset.id, 10);
      const g = glyphs.find(x => x.id === id);
      if (g) {
        g.emoji = e.target.value;
        g.codepoint = parseEmojiInput(e.target.value);
        // Instant feedback: green border + U+XXXX without re-rendering the whole grid.
        const card = e.target.closest('.glyph-card');
        card.classList.toggle('mapped', !!g.codepoint);
        card.querySelector('.glyph-codepoint').innerHTML = g.codepoint
          ? 'U+<span>' + g.codepoint.toString(16).toUpperCase().padStart(4, '0') + '</span>'
          : '&nbsp;';
        // Update counter
        const mapped = glyphs.filter(x => x.codepoint).length;
        document.getElementById('mappedCount').textContent = mapped;
        buildBtn.disabled = mapped === 0;
      }
    }
  });

  grid.addEventListener('click', e => {
    const btn = e.target.closest('.glyph-remove');
    if (btn) {
      const id = parseInt(btn.dataset.id, 10);
      glyphs = glyphs.filter(x => x.id !== id);
      renderAll();
    }
  });

  const downloadLink = document.getElementById('downloadLink');
  const fontPreview = document.getElementById('fontPreview');
  const previewGrid = document.getElementById('previewGrid');
  let previewStyleEl = null;

  // ─────────────────────────────────────────────────────────────────────────────
  // WOFF 1.0 — WRAP OTF/SFNT WITH ZLIB-COMPRESSED TABLES
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * An OpenType file is a "sfnt": a header + directory of named tables (glyf, cmap,
   * head, …). WOFF duplicates that structure but zlib-compresses each table body
   * when smaller (pako.deflate). Magic number 0x774F4646 = 'wOFF'.
   *
   * Spec: https://www.w3.org/TR/WOFF/
   */
  function otfToWoff(otfBuf) {
    const dv = new DataView(otfBuf);
    const flavor = dv.getUint32(0);
    const numTables = dv.getUint16(4);
    const tables = [];
    for (let i = 0; i < numTables; i++) {
      const o = 12 + i * 16;
      tables.push({ tag: dv.getUint32(o), checksum: dv.getUint32(o+4),
                     offset: dv.getUint32(o+8), length: dv.getUint32(o+12) });
    }
    const comp = tables.map(t => {
      const raw = new Uint8Array(otfBuf, t.offset, t.length);
      const def = pako.deflate(raw);
      return def.length < raw.length ? def : raw;
    });
    const hdrSz = 44, dirSz = numTables * 20;
    let off = hdrSz + dirSz;
    const offs = [];
    for (let i = 0; i < numTables; i++) {
      offs.push(off); off += comp[i].length; off = (off+3) & ~3;
    }
    let sfntSz = 12 + numTables * 16;
    for (const t of tables) sfntSz += (t.length+3) & ~3;
    const buf = new ArrayBuffer(off);
    const wv = new DataView(buf), wb = new Uint8Array(buf);
    wv.setUint32(0, 0x774F4646); wv.setUint32(4, flavor); wv.setUint32(8, off);
    wv.setUint16(12, numTables); wv.setUint16(14, 0); wv.setUint32(16, sfntSz);
    wv.setUint16(20, 1); wv.setUint16(22, 0);
    for (let i = 0; i < numTables; i++) {
      const d = 44 + i * 20;
      wv.setUint32(d, tables[i].tag); wv.setUint32(d+4, offs[i]);
      wv.setUint32(d+8, comp[i].length); wv.setUint32(d+12, tables[i].length);
      wv.setUint32(d+16, tables[i].checksum);
    }
    for (let i = 0; i < numTables; i++) wb.set(comp[i], offs[i]);
    return buf;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // WOFF2 — BROTLI-COMPRESSED BUNDLE (TABLE DIRECTORY + PAYLOAD)
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * WOFF2 packs all sfnt tables in one Brotli stream with a compact directory
   * (tag order, base128 lengths). We use the official table tag order list so
   * each table gets the right flag bits; unknown tags get raw 4-byte tag bytes.
   *
   * glyf/loca get a special transform flag in the directory (implementation
   * follows common WOFF2 encoder behavior for simple repacking).
   *
   * Spec: https://www.w3.org/TR/WOFF2/
   */
  const WOFF2_TAGS = ['cmap','head','hhea','hmtx','maxp','name','OS/2','post',
    'cvt ','fpgm','glyf','loca','prep','CFF ','VORG','EBDT','EBLC','gasp',
    'hdmx','kern','LTSH','PCLT','VDMX','vhea','vmtx','BASE','GDEF','GPOS',
    'GSUB','EBSC','JSTF','MATH','CBDT','CBLC','COLR','CPAL','SVG ','sbix',
    'acnt','avar','bdat','bloc','bsln','cvar','fdsc','feat','fmtx','fvar',
    'gvar','hsty','just','lcar','mort','morx','opbd','prop','trak','Zapf',
    'Silf','Glat','Gloc','Feat','Sill'];

  /** 32-bit big-endian tag as 4 ASCII characters (e.g. 0x676C7966 → 'glyf'). */
  function tagStr(n) { return String.fromCharCode((n>>24)&0xFF,(n>>16)&0xFF,(n>>8)&0xFF,n&0xFF); }

  /** Unsigned integer as WOFF2 variable-length base-128 bytes (7 bits per byte, MSB = more). */
  function base128(v) {
    if (v === 0) return [0];
    const p = []; let x = v;
    do { p.unshift(x & 0x7F); x >>>= 7; } while (x > 0);
    for (let i = 0; i < p.length - 1; i++) p[i] |= 0x80;
    return p;
  }

  /** Build WOFF2 bytes from raw OTF ArrayBuffer; `brotli` compresses Uint8Array → bytes. */
  function otfToWoff2(otfBuf, brotli) {
    const dv = new DataView(otfBuf);
    const flavor = dv.getUint32(0);
    const numTables = dv.getUint16(4);
    const tables = [];
    for (let i = 0; i < numTables; i++) {
      const o = 12 + i * 16;
      tables.push({ tag: dv.getUint32(o), ts: tagStr(dv.getUint32(o)),
                     offset: dv.getUint32(o+8), length: dv.getUint32(o+12) });
    }
    tables.sort((a,b) => a.tag - b.tag);

    const dir = [];
    const raw = [];
    let totalOrig = 0;
    for (const t of tables) {
      const idx = WOFF2_TAGS.indexOf(t.ts);
      const isGlyfLoca = t.ts === 'glyf' || t.ts === 'loca';
      // No transform: glyf/loca use version 3, others use 0
      const flags = (idx >= 0 ? idx : 63) | (isGlyfLoca ? (3 << 6) : 0);
      dir.push(flags);
      if (idx < 0 || idx >= 63) dir.push((t.tag>>24)&0xFF,(t.tag>>16)&0xFF,(t.tag>>8)&0xFF,t.tag&0xFF);
      dir.push(...base128(t.length));
      raw.push(new Uint8Array(otfBuf, t.offset, t.length));
      totalOrig += t.length;
    }

    // Concatenate all table data
    const concat = new Uint8Array(totalOrig);
    let p = 0;
    for (const r of raw) { concat.set(r, p); p += r.length; }

    // Brotli compress
    const compressed = brotli(concat);

    // totalSfntSize
    let sfntSz = 12 + numTables * 16;
    for (const t of tables) sfntSz += (t.length+3) & ~3;

    const dirArr = new Uint8Array(dir);
    const total = 48 + dirArr.length + compressed.length;
    const buf = new ArrayBuffer(total);
    const wv = new DataView(buf), wb = new Uint8Array(buf);

    wv.setUint32(0, 0x774F3246); wv.setUint32(4, flavor); wv.setUint32(8, total);
    wv.setUint16(12, numTables); wv.setUint16(14, 0); wv.setUint32(16, sfntSz);
    wv.setUint32(20, compressed.length);
    wv.setUint16(24, 1); wv.setUint16(26, 0);
    // meta + priv fields (bytes 28-47) stay 0

    wb.set(dirArr, 48);
    wb.set(compressed instanceof Uint8Array ? compressed : new Uint8Array(compressed), 48 + dirArr.length);
    return buf;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // BROTLI LOADER (dynamic import — keeps initial page load smaller)
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * WOFF2 needs Brotli compression. We lazy-load brotli-wasm from CDNs (fallback
   * URLs if one is blocked). If loading fails (offline, file:// CORS quirks),
   * ensureBrotli() resolves false and the build falls back to WOFF1 + pako.
   *
   * We start loading on DOM ready so the encoder is often ready before "Build".
   */
  let brotliFn = null;
  let brotliLoadPromise = null;

  async function ensureBrotli() {
    if (brotliFn) return true;
    if (!brotliLoadPromise) {
      brotliLoadPromise = (async () => {
        const srcs = [
          'https://cdn.jsdelivr.net/npm/brotli-wasm@3.0.0/pkg.bundled/brotli_wasm.js',
          'https://unpkg.com/brotli-wasm@3.0.0/pkg.bundled/brotli_wasm.js',
          'https://esm.sh/brotli-wasm@3.0.0',
        ];
        for (const src of srcs) {
          try {
            const mod = await import(src);
            if (typeof mod.default === 'function') await mod.default();
            const compress = typeof mod.compress === 'function' ? mod.compress : null;
            if (compress) {
              brotliFn = compress;
              return;
            }
          } catch {
            // Import failed (network, CORS, or wrong export shape) — try next URL.
          }
        }
      })();
    }
    await brotliLoadPromise;
    return !!brotliFn;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      ensureBrotli();
    });
  } else {
    ensureBrotli();
  }

  /** Binary font → base64 for data: URLs (download link + inline @font-face). */
  function arrayBufToBase64(ab) {
    const bytes = new Uint8Array(ab);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // BUILD FONT (opentype.js → OTF → WOFF2/WOFF → UI: download, preview, CSS snippet)
  // ─────────────────────────────────────────────────────────────────────────────
  /**
   * Steps:
   * 1. Validate: at least one mapped glyph; no duplicate Unicode codepoints.
   * 2. ensureBrotli() so we prefer WOFF2 when possible.
   * 3. Create a mandatory .notdef glyph (index 0) — required by many consumers.
   * 4. For each mapped SVG, svgToGlyphPath → opentype.Glyph with unicode set.
   * 5. opentype.Font → toArrayBuffer() gives OTF bytes.
   *    (We silence console.log during that call because the library logs a lot.)
   * 6. otfToWoff2 or otfToWoff → webfont bytes; offer as download via data URL.
   * 7. Preview uses OTF in @font-face (some browsers are picky with WOFF data URLs).
   * 8. Show a copy-paste CSS example with unicode-range so the font only applies
   *    to the emoji codepoints you replaced.
   */
  buildBtn.addEventListener('click', async () => {
    buildStatus.className = 'build-status';
    buildStatus.style.display = 'none';
    downloadLink.style.display = 'none';
    cssOutput.classList.remove('visible');
    fontPreview.classList.remove('visible');

    const fontName = document.getElementById('fontName').value.trim() || 'CustomIcons';
    const unitsPerEm = 1000;
    const mapped = glyphs.filter(g => g.codepoint);

    if (mapped.length === 0) {
      showError('No glyphs mapped to codepoints.');
      return;
    }

    const cpSet = new Set();
    for (const g of mapped) {
      if (cpSet.has(g.codepoint)) {
        showError(`Duplicate codepoint U+${g.codepoint.toString(16).toUpperCase()} — each emoji must be unique.`);
        return;
      }
      cpSet.add(g.codepoint);
    }

    buildBtn.disabled = true;
    buildStatus.className = 'build-status loading';
    buildStatus.textContent = 'Loading WOFF2 encoder…';
    buildStatus.style.display = 'block';
    const haveBrotli = await ensureBrotli();
    buildStatus.className = 'build-status';
    buildStatus.style.display = 'none';

    try {
      // Required glyph slot 0: "missing character" box. Real text uses mapped glyphs.
      const notdefPath = new opentype.Path();
      notdefPath.moveTo(100, 0); notdefPath.lineTo(100, 700);
      notdefPath.lineTo(500, 700); notdefPath.lineTo(500, 0); notdefPath.close();
      const notdefGlyph = new opentype.Glyph({
        name: '.notdef', unicode: 0, advanceWidth: 650, path: notdefPath });

      const glyphObjs = [notdefGlyph];
      for (const g of mapped) {
        const glyphPath = svgToGlyphPath(g.svgParsed, unitsPerEm);
        glyphObjs.push(new opentype.Glyph({
          name: g.name || 'glyph_' + g.codepoint.toString(16),
          unicode: g.codepoint, advanceWidth: unitsPerEm, path: glyphPath }));
      }

      const font = new opentype.Font({
        familyName: fontName, styleName: 'Regular', unitsPerEm,
        ascender: unitsPerEm * 0.8, descender: -unitsPerEm * 0.2,
        glyphs: glyphObjs });

      // opentype.js logs font table details to console; mute during export only.
      const _log = console.log; console.log = () => {};
      const otfBuf = font.toArrayBuffer();
      console.log = _log;

      // Prefer WOFF2 (smaller); on failure or missing Brotli, use WOFF (zlib).
      let webfontBuf, ext, mime, formatStr;
      if (haveBrotli && brotliFn) {
        try {
          webfontBuf = otfToWoff2(otfBuf, brotliFn);
          ext = 'woff2'; mime = 'font/woff2'; formatStr = 'woff2';
        } catch (e) {
          webfontBuf = otfToWoff(otfBuf);
          ext = 'woff'; mime = 'font/woff'; formatStr = 'woff';
        }
      } else {
        webfontBuf = otfToWoff(otfBuf);
        ext = 'woff'; mime = 'font/woff'; formatStr = 'woff';
      }

      const base64 = arrayBufToBase64(webfontBuf);
      const dataUrl = `data:${mime};base64,` + base64;

      // Browser downloads the blob when the user clicks the link (same-origin not required for data:).
      downloadLink.href = dataUrl;
      downloadLink.download = `${safeDownloadBasename(fontName)}.${ext}`;
      downloadLink.textContent = `⬇ Download .${ext}`;
      downloadLink.style.display = 'inline-block';

      // Inject a <style> with @font-face pointing at OTF data URL + unicode-range.
      const otfBase64 = arrayBufToBase64(otfBuf);
      const otfDataUrl = 'data:font/otf;base64,' + otfBase64;
      if (previewStyleEl) previewStyleEl.remove();
      previewStyleEl = document.createElement('style');
      const ranges = mapped.map(g => 'U+' + g.codepoint.toString(16).toUpperCase().padStart(4, '0')).join(', ');
      const previewFamily = escapeCssString(fontName + '_preview');
      previewStyleEl.textContent =
        '@font-face {\n' +
        `  font-family: "${previewFamily}";\n` +
        `  src: url("${otfDataUrl}") format("opentype");\n` +
        `  unicode-range: ${ranges};\n` +
        '}\n';
      document.head.appendChild(previewStyleEl);

      // One preview cell per mapped glyph: render the Unicode char with the new font.
      previewGrid.replaceChildren();
      const previewFamilyCss = '"' + escapeCssString(fontName + '_preview') + '", sans-serif';
      for (const g of mapped) {
        const cp = g.codepoint;
        const char = String.fromCodePoint(cp);
        const hex = cp.toString(16).toUpperCase().padStart(4, '0');
        const cell = document.createElement('div');
        cell.className = 'preview-cell';
        const charDiv = document.createElement('div');
        charDiv.className = 'preview-char';
        charDiv.style.fontFamily = previewFamilyCss;
        charDiv.textContent = char;
        const labelHex = document.createElement('div');
        labelHex.className = 'preview-label';
        labelHex.textContent = 'U+' + hex;
        const labelName = document.createElement('div');
        labelName.className = 'preview-label';
        labelName.textContent = g.name;
        cell.append(charDiv, labelHex, labelName);
        previewGrid.appendChild(cell);
      }
      fontPreview.classList.add('visible');

      // Tell the user file size and format; note WOFF fallback when Brotli never loaded.
      const sizeKB = (webfontBuf.byteLength / 1024).toFixed(1);
      const woff2Note =
        ext === 'woff' && !haveBrotli
          ? ' — WOFF only (WOFF2 encoder did not load; use a local http server if you opened the file from disk).'
          : '';
      buildStatus.className = 'build-status success';
      buildStatus.textContent = `Built ${fontName}.${ext} — ${mapped.length} glyph${mapped.length > 1 ? 's' : ''} — ${sizeKB} KB${woff2Note}`;
      buildStatus.style.display = 'block';

      // Example @font-face for dropping the downloaded file into /font/ on a site.
      const cssFam = escapeCssString(fontName);
      const cssPath = escapeCssString(safeDownloadBasename(fontName) + '.' + ext);
      const css = `@font-face {\n  font-family: "${cssFam}";\n  font-style: normal;\n  font-weight: 400;\n  font-display: swap;\n  src: url("/font/${cssPath}") format("${formatStr}");\n  unicode-range: ${ranges};\n}\n\n/* Add to your font stack */\n$font-family-sans-serif: "${cssFam}", -apple-system, BlinkMacSystemFont, ...;`;
      cssCode.textContent = css;
      cssOutput.classList.add('visible');

    } catch (err) {
      showError('Font build failed: ' + err.message);
      console.error(err);
    } finally {
      buildBtn.disabled = mapped.length === 0;
    }
  });

  function showError(msg) {
    buildStatus.className = 'build-status error';
    buildStatus.textContent = msg;
    buildStatus.style.display = 'block';
  }

  // First paint: empty grid + counters (no glyphs until user uploads).
  renderAll();
})();