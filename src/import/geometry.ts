// Copyright 2026 AIVory, Inc.
// SPDX-License-Identifier: Apache-2.0
// DrawingML geometry -> inline SVG, so shapes the importer used to leave as gaps (custom
// freeforms, preset arrows/chevrons, bent connectors) are drawn cross-platform without
// PowerPoint. Pure functions over plain data; the OOXML walking lives in pptx.ts.

/** One drawing command in path space (a:path w/h units). */
export type PathCmd =
  | { op: 'M' | 'L'; pts: [number, number] }
  | { op: 'C'; pts: [number, number, number, number, number, number] }
  | { op: 'Q'; pts: [number, number, number, number] }
  | { op: 'A'; wR: number; hR: number; stAng: number; swAng: number } // angles in degrees
  | { op: 'Z' };

export interface GeomPath {
  /** Path coordinate space; 0 = use the shape box. */
  w: number;
  h: number;
  fill: boolean;
  stroke: boolean;
  cmds: PathCmd[];
}

export interface SvgPaint {
  fill?: string; // css colour; gradients collapse to their first stop
  stroke?: { color: string; width: number };
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** A CSS gradient string can't be an SVG fill attribute: use its first colour stop. */
function svgColor(c: string | undefined): string | undefined {
  if (!c) return undefined;
  if (!/gradient\(/.test(c)) return c;
  const m = c.match(/(#[0-9a-f]{3,8}|rgba?\([^)]*\))/i);
  return m ? m[1] : undefined;
}

/** Path list in its own coordinate space -> SVG `d` strings scaled to a w x h px box. */
function pathD(p: GeomPath, boxW: number, boxH: number): string {
  const sx = p.w ? boxW / p.w : 1;
  const sy = p.h ? boxH / p.h : 1;
  let cx = 0;
  let cy = 0;
  let sx0 = 0;
  let sy0 = 0;
  const out: string[] = [];
  for (const c of p.cmds) {
    if (c.op === 'M' || c.op === 'L') {
      cx = c.pts[0];
      cy = c.pts[1];
      if (c.op === 'M') {
        sx0 = cx;
        sy0 = cy;
      }
      out.push(`${c.op}${r2(cx * sx)} ${r2(cy * sy)}`);
    } else if (c.op === 'C') {
      const [a, b, d, e, f, g] = c.pts;
      out.push(`C${r2(a * sx)} ${r2(b * sy)} ${r2(d * sx)} ${r2(e * sy)} ${r2(f * sx)} ${r2(g * sy)}`);
      cx = f;
      cy = g;
    } else if (c.op === 'Q') {
      const [a, b, d, e] = c.pts;
      out.push(`Q${r2(a * sx)} ${r2(b * sy)} ${r2(d * sx)} ${r2(e * sy)}`);
      cx = d;
      cy = e;
    } else if (c.op === 'A') {
      // DrawingML arcTo: the current point lies on the ellipse at stAng; sweep swAng.
      const st = (c.stAng * Math.PI) / 180;
      const en = ((c.stAng + c.swAng) * Math.PI) / 180;
      const ox = cx - c.wR * Math.cos(st);
      const oy = cy - c.hR * Math.sin(st);
      const arc = (toAng: number, sweepDeg: number) => {
        const ex = ox + c.wR * Math.cos(toAng);
        const ey = oy + c.hR * Math.sin(toAng);
        const large = Math.abs(sweepDeg) > 180 ? 1 : 0;
        const sweep = sweepDeg > 0 ? 1 : 0;
        out.push(`A${r2(c.wR * sx)} ${r2(c.hR * sy)} 0 ${large} ${sweep} ${r2(ex * sx)} ${r2(ey * sy)}`);
        cx = ex;
        cy = ey;
      };
      if (Math.abs(c.swAng) >= 359.99) {
        // A full ellipse can't be one SVG arc: split in two halves.
        arc(st + (Math.sign(c.swAng) * Math.PI), c.swAng / 2);
        arc(en, c.swAng / 2);
      } else arc(en, c.swAng);
    } else if (c.op === 'Z') {
      out.push('Z');
      cx = sx0;
      cy = sy0;
    }
  }
  return out.join('');
}

/** Paths -> one inline <svg> filling its slot box (single line: it sits inside markdown). */
export function svgFromPaths(paths: GeomPath[], boxW: number, boxH: number, paint: SvgPaint): string | undefined {
  const w = Math.max(1, boxW);
  const h = Math.max(1, boxH);
  const fill = svgColor(paint.fill);
  const els: string[] = [];
  for (const p of paths) {
    const d = pathD(p, w, h);
    if (!d) continue;
    const f = p.fill && fill ? fill : 'none';
    const s = p.stroke && paint.stroke ? ` stroke="${svgColor(paint.stroke.color)}" stroke-width="${r2(paint.stroke.width)}" vector-effect="non-scaling-stroke"` : '';
    if (f === 'none' && !s) continue;
    els.push(`<path d="${d}" fill="${f}"${s}/>`);
  }
  if (!els.length) return undefined;
  return (
    `<svg class="sl-geom" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r2(w)} ${r2(h)}" preserveAspectRatio="none" ` +
    `style="display:block;width:100%;height:100%;overflow:visible">${els.join('')}</svg>`
  );
}

// ---------------------------------------------------------------------------
// Preset geometry (a:prstGeom) — the common outline shapes in business decks.
// Adjust values follow ECMA-376 presetShapeDefinitions (defaults when avLst is empty).
// ---------------------------------------------------------------------------
type Pt = [number, number];
const poly = (pts: Pt[]): GeomPath => ({
  w: 0,
  h: 0,
  fill: true,
  stroke: true,
  cmds: [...pts.map((p, i) => ({ op: (i ? 'L' : 'M') as 'M' | 'L', pts: p })), { op: 'Z' as const }],
});

/** Preset names drawn as SVG. rect / roundRect / ellipse / flowChartTerminator stay CSS boxes. */
export function presetPaths(prst: string, w: number, h: number, adj: Record<string, number>): GeomPath[] | undefined {
  const ss = Math.min(w, h);
  const a = (k: string, d: number) => (adj[k] ?? d) / 100000;
  switch (prst) {
    case 'rightArrow':
    case 'leftArrow': {
      const dy = (h * a('adj1', 50000)) / 2;
      const dx = Math.min(w, ss * a('adj2', 50000));
      const y1 = h / 2 - dy, y2 = h / 2 + dy;
      const pts: Pt[] = [[0, y1], [w - dx, y1], [w - dx, 0], [w, h / 2], [w - dx, h], [w - dx, y2], [0, y2]];
      return [poly(prst === 'rightArrow' ? pts : pts.map(([x, y]) => [w - x, y] as Pt))];
    }
    case 'downArrow':
    case 'upArrow': {
      const dx = (w * a('adj1', 50000)) / 2;
      const dy = Math.min(h, ss * a('adj2', 50000));
      const x1 = w / 2 - dx, x2 = w / 2 + dx;
      const pts: Pt[] = [[x1, 0], [x2, 0], [x2, h - dy], [w, h - dy], [w / 2, h], [0, h - dy], [x1, h - dy]];
      return [poly(prst === 'downArrow' ? pts : pts.map(([x, y]) => [x, h - y] as Pt))];
    }
    case 'chevron': {
      const x = Math.min(w, ss * a('adj', 50000));
      return [poly([[0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h], [x, h / 2]])];
    }
    case 'homePlate': {
      const x = Math.min(w, ss * a('adj', 50000));
      return [poly([[0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h]])];
    }
    case 'triangle':
      return [poly([[w * a('adj', 50000), 0], [w, h], [0, h]])];
    case 'rtTriangle':
      return [poly([[0, 0], [w, h], [0, h]])];
    case 'diamond':
    case 'flowChartDecision':
      return [poly([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]])];
    case 'parallelogram':
    case 'flowChartInputOutput': {
      const x = prst === 'parallelogram' ? Math.min(w, ss * a('adj', 25000)) : w / 5;
      return [poly([[x, 0], [w, 0], [w - x, h], [0, h]])];
    }
    case 'trapezoid': {
      const x = Math.min(w / 2, ss * a('adj', 25000));
      return [poly([[0, h], [x, 0], [w - x, 0], [w, h]])];
    }
    case 'hexagon': {
      const x = Math.min(w / 2, ss * a('adj', 25000));
      return [poly([[x, 0], [w - x, 0], [w, h / 2], [w - x, h], [x, h], [0, h / 2]])];
    }
    case 'octagon': {
      const x = Math.min(ss / 2, ss * a('adj', 29289));
      return [poly([[x, 0], [w - x, 0], [w, x], [w, h - x], [w - x, h], [x, h], [0, h - x], [0, x]])];
    }
    case 'plus': {
      const x = Math.min(ss / 2, ss * a('adj', 25000));
      return [poly([[x, 0], [w - x, 0], [w - x, x], [w, x], [w, h - x], [w - x, h - x], [w - x, h], [x, h], [x, h - x], [0, h - x], [0, x], [x, x]])];
    }
    case 'flowChartOffpageConnector':
      return [poly([[0, 0], [w, 0], [w, h * 0.8], [w / 2, h], [0, h * 0.8]])];
    case 'flowChartPredefinedProcess':
    case 'flowChartProcess':
      return undefined; // a plain rectangle — the CSS box draws it
    case 'snip1Rect': {
      const x = Math.min(ss, ss * a('adj', 16667));
      return [poly([[0, 0], [w - x, 0], [w, x], [w, h], [0, h]])];
    }
    case 'arc': {
      // open elliptical arc inscribed in the box, clockwise from adj1 to adj2 (degrees*60000)
      const st = (adj.adj1 ?? 16200000) / 60000;
      const en = (adj.adj2 ?? 0) / 60000;
      const sw = (((en - st) % 360) + 360) % 360 || 360;
      const rx = w / 2, ry = h / 2;
      const p0: Pt = [rx + rx * Math.cos((st * Math.PI) / 180), ry + ry * Math.sin((st * Math.PI) / 180)];
      return [{ w: 0, h: 0, fill: false, stroke: true, cmds: [{ op: 'M', pts: p0 }, { op: 'A', wR: rx, hR: ry, stAng: st, swAng: sw }] }];
    }
    case 'pentagon': {
      // regular pentagon inscribed in the box
      return [poly([[w / 2, 0], [w, h * 0.382], [w * 0.809, h], [w * 0.191, h], [0, h * 0.382]])];
    }
    default:
      return undefined;
  }
}

/** Non-straight connectors (bent / curved) as an open stroked path across the box. */
export function connectorPaths(prst: string, w: number, h: number): GeomPath[] | undefined {
  const open = (cmds: PathCmd[]): GeomPath[] => [{ w: 0, h: 0, fill: false, stroke: true, cmds }];
  if (/^bentConnector/.test(prst)) {
    return open([{ op: 'M', pts: [0, 0] }, { op: 'L', pts: [w / 2, 0] }, { op: 'L', pts: [w / 2, h] }, { op: 'L', pts: [w, h] }]);
  }
  if (/^curvedConnector/.test(prst)) {
    return open([{ op: 'M', pts: [0, 0] }, { op: 'C', pts: [w / 2, 0, w / 2, h, w, h] }]);
  }
  return undefined;
}
