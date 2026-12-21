// Copyright 2026 AIVory, Inc.
// SPDX-License-Identifier: Apache-2.0
// ImportIR -> slaide source (deck + master). Exact fidelity: every shape becomes
// an absolutely-anchored slot; runs keep size/color/weight/font via inline spans.
import { escapeHtml as esc } from '../util.js';
import { serializeMaster } from '../master-io.js';
import { isGoogleFont, normalizeFont } from './pptx.js';
import { isSafeSystemFont } from '../compiler/tokens.js';
import type { Master } from '../types.js';
import type { ImportIR, ImpShape, ImpPara, ImpRun, ImpBackground, ImpLayout } from './pptx.js';

/** Font files for brand fonts the web can load from an open-font CDN (see index.ts), keyed by
 *  lower-case family. */
export type FontFiles = Record<string, { src: string; weight: number; style?: string }[]>;

/** Accent sets of the stock Office themes: a deck that keeps one carries its brand elsewhere. */
const OFFICE_ACCENTS = [
  ['5B9BD5', 'ED7D31', 'A5A5A5', 'FFC000', '4472C4', '70AD47'], // Office 2013-2022
  ['4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47'], // Office 2016+
  ['4F81BD', 'C0504D', '9BBB59', '8064A2', '4BACC6', 'F79646'], // Office 2007-2010
  ['156082', 'E97132', '196B24', '0F9ED5', 'A02B93', '4EA72E'], // Office 2023+
];
function isOfficePalette(pal: Record<string, string>): boolean {
  const a = [1, 2, 3, 4, 5, 6].map((i) => (pal[`accent${i}`] ?? '').replace('#', '').toUpperCase());
  return OFFICE_ACCENTS.some((set) => set.every((c, i) => a[i] === c));
}

function fontSlug(family: string): string {
  return 'f_' + family.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

// Metric-aware generic fallback so a missing family degrades to the right shape.
const SERIF_RE = /serif|times|georgia|garamond|playfair|merriweather|lora|baskerville|bitter|crimson|roman|cambria|book antiqua/i;
const MONO_RE = /mono|consol|courier|code|menlo|inconsolata/i;
function fallbackStack(family: string): string {
  if (MONO_RE.test(family)) return 'ui-monospace, monospace';
  if (SERIF_RE.test(family)) return 'Georgia, serif';
  return 'system-ui, sans-serif';
}

function fontFamilyCss(family: string): string {
  const f = family.replace(/'/g, '');
  return `font-family:'${f}', ${fallbackStack(f)}`;
}

function runHtml(run: ImpRun): string {
  if (run.br) return '<br>';
  const st: string[] = [];
  let cls = '';
  if (run.font) st.push(fontFamilyCss(run.font));
  if (run.size) st.push(`font-size:${run.size}px`);
  if (run.gradient) {
    cls = 'sl-grad'; // .sl-grad supplies background-clip:text; inline image overrides the brand default
    st.push(`background-image:${run.gradient}`);
  } else if (run.color) st.push(`color:${run.color}`);
  // Numeric weight peeled from the family name ("…Extrabold" -> 800) takes precedence
  // over the plain bold flag so the right Google weight is selected.
  const weight = run.weight ?? (run.bold ? 700 : undefined);
  if (weight) st.push(`font-weight:${weight}`);
  if (run.italic) st.push('font-style:italic');
  const deco: string[] = [];
  if (run.underline) deco.push('underline');
  if (run.strike) deco.push('line-through');
  if (deco.length) st.push(`text-decoration:${deco.join(' ')}`);
  if (run.spacing) st.push(`letter-spacing:${run.spacing}px`);
  if (run.caps === 'all') st.push('text-transform:uppercase');
  else if (run.caps === 'small') st.push('font-variant:small-caps');
  if (run.baseline === 'sup') st.push('vertical-align:super;font-size:0.7em');
  else if (run.baseline === 'sub') st.push('vertical-align:sub;font-size:0.7em');
  const t = esc(run.text);
  if (!cls && !st.length) return t;
  return `<span${cls ? ` class="${cls}"` : ''}${st.length ? ` style="${st.join(';')}"` : ''}>${t}</span>`;
}

function paraHtml(p: ImpPara): string {
  return p.runs.map(runHtml).join('');
}

function tableMd(shape: ImpShape): string {
  const t = shape.table!;
  const cellText = (cell: { paras: ImpPara[] }) =>
    cell.paras.map((p) => p.runs.map((r) => (r.br ? ' ' : r.text)).join('')).join(' ').replace(/\|/g, '\\|').trim() || ' ';
  const lines: string[] = [];
  t.rows.forEach((row, ri) => {
    lines.push('| ' + row.map(cellText).join(' | ') + ' |');
    if (ri === 0) lines.push('| ' + row.map(() => '---').join(' | ') + ' |');
  });
  return lines.join('\n');
}

/** Reproduce an `a:srcRect` crop exactly, incl. asymmetric insets: the img is scaled up
 *  by 1/(1-l-r) x 1/(1-t-b) and shifted so the cropped sub-rect fills the box, clipped by
 *  the wrapping div. This is a superset of the common one-axis "crop to fill" case (which
 *  reduces to plain `object-fit:cover` positioning) so one formula covers both. */
function croppedImgHtml(shape: ImpShape): string {
  const { l, t, r, b } = shape.crop!;
  const vw = 1 - l - r;
  const vh = 1 - t - b;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  const style = [
    `position:absolute`,
    `left:${round((-l / vw) * 100)}%`,
    `top:${round((-t / vh) * 100)}%`,
    `width:${round(100 / vw)}%`,
    `height:${round(100 / vh)}%`,
    `max-width:none`,
    `max-height:none`,
    `object-fit:fill`,
  ].join(';');
  return (
    `<div style="position:relative;width:100%;height:100%;overflow:hidden">` +
    `<img class="sl-img" src="assets/${shape.src}" alt="" style="${style}" loading="lazy" decoding="async"></div>`
  );
}

function shapeContent(shape: ImpShape): string {
  if (shape.kind === 'svg' && shape.svg) return shape.svg;
  if (shape.kind === 'chart' && shape.chart) return '```echart\n' + JSON.stringify(shape.chart) + '\n```';
  if (shape.kind === 'image' && shape.crop) return croppedImgHtml(shape);
  // PowerPoint sizes a picture to its frame; without an explicit size a small bitmap would keep
  // its natural pixel size inside the slot.
  if (shape.kind === 'image' || (shape.kind === 'raster' && shape.src)) return `![](assets/${shape.src}){width=100% height=100%}`;
  if (shape.kind === 'table' && shape.table) return tableMd(shape);
  if (shape.kind === 'rect' || shape.kind === 'raster') return '<!--bg-->';
  const paras = shape.paras ?? [];
  let out = '';
  paras.forEach((p, i) => {
    const prefix = p.bullet ? (p.ordered ? '1. ' : '- ') : '';
    const indent = '  '.repeat(p.level ?? 0);
    const line = indent + prefix + paraHtml(p);
    if (i === 0) out = line;
    else if (p.bullet && paras[i - 1].bullet) out += '\n' + line; // contiguous list
    else out += '\n\n' + line;
  });
  return out || '<!--empty-->';
}

const ALIGN: Record<string, string> = { l: 'left', ctr: 'center', r: 'right', just: 'justify' };

// A PowerPoint speaker note is free text: it can hold a bare `---`, a `:: region ::` line or
// its own `???`. The deck is segmented on `---` BEFORE notes are pulled out of the body
// (parse.ts splitSegments -> parseBody), so an unescaped fence would invent a phantom slide
// and shift every later slide index. Escape those three shapes, and start a fresh `???`
// block after a blank line (a note chunk ends there; parse rejoins chunks with \n\n).
function notesBlock(notes: string | undefined): string {
  const text = (notes ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  const safe = text
    .split('\n')
    .map((l) => (/^\s*(---+\s*|::\s*[\w-]+\s*::\s*|\?\?\?.*)$/.test(l) ? '\\' + l.trimStart() : l));
  const blocks: string[] = [];
  let cur: string[] = [];
  for (const l of safe) {
    if (l.trim() === '') {
      if (cur.length) blocks.push(cur.join('\n'));
      cur = [];
    } else cur.push(l);
  }
  if (cur.length) blocks.push(cur.join('\n'));
  return blocks.length ? '\n\n' + blocks.map((b) => '??? ' + b).join('\n\n') : '';
}

function lum(hex: string): number {
  const m = hex.replace('#', '');
  if (m.length < 6) return 1;
  const r = parseInt(m.slice(0, 2), 16),
    g = parseInt(m.slice(2, 4), 16),
    b = parseInt(m.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function bgDef(bg: ImpBackground): { type: string; [k: string]: unknown } {
  if (bg.kind === 'solid') return { type: 'solid', color: bg.color };
  if (bg.kind === 'gradient') {
    const m = bg.gradient.match(/linear-gradient\(\s*([-\d.]+)deg\s*,\s*(.+)\)\s*$/);
    if (m) return { type: 'gradient', angle: Number(m[1]), stops: m[2].split(',').map((s) => s.trim()) };
    return { type: 'solid', color: '#111111' };
  }
  return { type: 'image', src: `assets/${bg.src}`, fit: 'cover' };
}

const PH_SKIP = new Set(['dt', 'ftr', 'sldNum', 'hdr']);
const xmlEsc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' };
/** Images above this stay out of a layout's design layer (it is inlined as a data: URI). */
const DESIGN_IMG_MAX = 2 * 1024 * 1024;

type Box = { x: number; y: number; w: number; h: number };
/** A logo placed into a layout's design layer. */
type LogoPlace = { src: string; box: Box };
/** The deck's footer line, drawn at a layout's footer placeholder. */
type FooterPlace = { text: string; box: Box; size?: number; color?: string; font?: string };

/** Field runs (slide number, date) carry the master's cached text ("‹Nr.›", an old date): never
 *  print them into a design layer that every new slide shares. */
const isDesignField = (r: ImpRun) => !!r.field && /^(slidenum|datetime)/.test(r.field);

/** A source layout's design layer (background + master/layout shapes: logo, rules, bands) as
 *  one SVG, used as the named layout's background so NEW slides carry the company look.
 *  Images are inlined: a CSS background SVG may not load external files. */
function designSvg(L: ImpLayout, ir: ImportIR, logo?: LogoPlace, footer?: FooterPlace): string | undefined {
  const { w: W, h: H } = ir.canvas;
  const els: string[] = [];
  const img = (src: string | undefined) => {
    const a = src ? ir.assets.find((x) => x.name === src) : undefined;
    if (!a || a.data.length > DESIGN_IMG_MAX) return undefined;
    const mime = MIME[a.name.split('.').pop()!.toLowerCase()];
    return mime ? `data:${mime};base64,${a.data.toString('base64')}` : undefined;
  };
  const bg = L.background;
  if (bg?.kind === 'solid') els.push(`<rect width="${W}" height="${H}" fill="${bg.color}"/>`);
  else if (bg?.kind === 'gradient') {
    const c = bg.gradient.match(/(#[0-9a-f]{3,8}|rgba?\([^)]*\))/i)?.[1];
    if (c) els.push(`<rect width="${W}" height="${H}" fill="${c}"/>`);
  } else if (bg?.kind === 'image') {
    const href = img(bg.src);
    if (href) els.push(`<image href="${href}" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice"/>`);
  }
  for (const d of L.decorations) {
    const rot = d.rotation ? ` transform="rotate(${Math.round(d.rotation)} ${d.x + d.w / 2} ${d.y + d.h / 2})"` : '';
    const op = d.opacity !== undefined && d.opacity < 1 ? ` opacity="${d.opacity}"` : '';
    const fill = d.fill && !/gradient\(/.test(d.fill) ? d.fill : d.fill?.match(/(#[0-9a-f]{3,8}|rgba?\([^)]*\))/i)?.[1];
    const strokeAttr = d.stroke ? ` stroke="${d.stroke.color}" stroke-width="${d.stroke.width}"` : '';
    if (d.kind === 'svg' && d.svg) {
      els.push(`<g${rot}${op}>` + d.svg.replace(/^<svg class="sl-geom" /, `<svg x="${d.x}" y="${d.y}" width="${d.w}" height="${d.h}" `).replace(/ style="[^"]*"/, '') + `</g>`);
    } else if (d.kind === 'image') {
      const href = img(d.src);
      if (href && d.crop) {
        // The visible window of a cropped picture: the full image scaled and shifted, clipped by
        // a nested viewport (as croppedImgHtml does for slides).
        const { l, t, r, b } = d.crop;
        const vw = Math.max(0.01, 1 - l - r), vh = Math.max(0.01, 1 - t - b);
        els.push(
          `<svg x="${d.x}" y="${d.y}" width="${d.w}" height="${d.h}"${op}><g${d.rotation ? ` transform="rotate(${Math.round(d.rotation)} ${d.w / 2} ${d.h / 2})"` : ''}>` +
            `<image href="${href}" x="${r1((-l / vw) * d.w)}" y="${r1((-t / vh) * d.h)}" width="${r1(d.w / vw)}" height="${r1(d.h / vh)}" preserveAspectRatio="none"/></g></svg>`,
        );
      } else if (href) els.push(`<image href="${href}" x="${d.x}" y="${d.y}" width="${d.w}" height="${d.h}" preserveAspectRatio="none"${rot}${op}/>`);
    } else if ((d.kind === 'rect' || d.kind === 'text') && (fill || d.stroke)) {
      if (d.ellipse) els.push(`<ellipse cx="${d.x + d.w / 2}" cy="${d.y + d.h / 2}" rx="${d.w / 2}" ry="${d.h / 2}" fill="${fill ?? 'none'}"${strokeAttr}${rot}${op}/>`);
      else els.push(`<rect x="${d.x}" y="${d.y}" width="${d.w}" height="${d.h}"${d.radius ? ` rx="${d.radius}"` : ''} fill="${fill ?? 'none'}"${strokeAttr}${rot}${op}/>`);
    }
    if (d.kind === 'text' && d.paras?.length) {
      const p0 = d.paras.find((p) => p.runs.some((r) => !isDesignField(r) && r.text.trim()));
      const runs = p0?.runs.filter((r) => !isDesignField(r)) ?? [];
      const r0 = runs.find((r) => r.text.trim());
      if (p0 && r0) {
        const text = runs.map((r) => (r.br ? ' ' : r.text)).join('');
        const size = r0.size ?? 12;
        const anchor = p0.align === 'ctr' ? 'middle' : p0.align === 'r' ? 'end' : 'start';
        const x = anchor === 'middle' ? d.x + d.w / 2 : anchor === 'end' ? d.x + d.w : d.x + (d.insets?.l ?? 7);
        const y = d.valign === 'center' ? d.y + d.h / 2 + size / 3 : d.valign === 'bottom' ? d.y + d.h - (d.insets?.b ?? 4) : d.y + (d.insets?.t ?? 4) + size;
        els.push(
          `<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}" fill="${r0.color ?? '#000'}"` +
          `${r0.font ? ` font-family="${xmlEsc(r0.font)}"` : ''}${r0.bold || (r0.weight ?? 0) >= 600 ? ' font-weight="700"' : ''}${rot}${op}>${xmlEsc(text)}</text>`,
        );
      }
    }
  }
  if (footer) {
    const b = footer.box;
    const size = footer.size ?? 10;
    const mid = Math.abs(b.x + b.w / 2 - W / 2) < W * 0.05;
    els.push(
      `<text x="${r1(mid ? b.x + b.w / 2 : b.x + 7)}" y="${r1(b.y + b.h / 2 + size / 3)}" font-size="${size}" text-anchor="${mid ? 'middle' : 'start'}" fill="${footer.color ?? '#666'}"` +
        `${footer.font ? ` font-family="${xmlEsc(footer.font)}"` : ''}>${xmlEsc(footer.text)}</text>`,
    );
  }
  if (logo) {
    const href = img(logo.src);
    const b = logo.box;
    if (href) els.push(`<image href="${href}" x="${r1(b.x)}" y="${r1(b.y)}" width="${r1(b.w)}" height="${r1(b.h)}" preserveAspectRatio="xMidYMid meet"/>`);
  }
  if (!els.length) return undefined;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${els.join('')}</svg>`;
}
const r1 = (n: number) => Math.round(n * 10) / 10;

/** What a source layout is for, read from its placeholders (corporate layouts are often named
 *  "Head Master" or "1_Theme_2", so the name says nothing). Keys follow Slaide's own themes. */
type Kind = 'cover' | 'title-content' | 'two-cols' | 'section' | 'title-image' | 'image' | 'image-grid' | 'title-only';
const KIND_LABEL: Record<Kind, string> = {
  cover: 'Title',
  'title-content': 'Title and content',
  'two-cols': 'Two columns',
  section: 'Section',
  'title-image': 'Title and picture',
  image: 'Picture',
  'image-grid': 'Pictures',
  'title-only': 'Title only',
};
/** Master order: the first layout is the default for a slide that names none. */
const KIND_ORDER: Kind[] = ['title-content', 'cover', 'two-cols', 'section', 'title-image', 'image', 'image-grid', 'title-only'];

interface ProtoSlot {
  name: string;
  type: 'title' | 'subtitle' | 'body' | 'image';
  box: Box;
  style: Record<string, string>;
}
interface Proto {
  kind: Kind;
  L: ImpLayout;
  slots: ProtoSlot[];
  /** The source layout shows a slide number (sldNum placeholder or a slide-number field). */
  numbered: boolean;
  logo?: LogoPlace;
  footer?: FooterPlace;
}

/** The footer line most slides carry in their footer placeholder (PowerPoint keeps the text on
 *  each slide, not on the layout), or undefined. */
function findFooter(ir: ImportIR): string | undefined {
  const tally = new Map<string, number>();
  for (const sl of ir.slides) {
    const t = sl.shapes.find((s) => s.ph === 'ftr')?.paras?.map((p) => p.runs.map((r) => r.text).join('')).join(' ').trim();
    if (t) tally.set(t, (tally.get(t) ?? 0) + 1);
  }
  const best = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= Math.max(1, ir.slides.length * 0.4) ? best[0] : undefined;
}

/** A number box on a layout: the sldNum placeholder, or a design text box with a slide-number field. */
function numberBox(L: ImpLayout): { box: Box; size?: number; color?: string } | undefined {
  for (const d of L.decorations) {
    const r = d.paras?.flatMap((p) => p.runs).find((x) => x.field?.startsWith('slidenum'));
    if (r) return { box: { x: d.x, y: d.y, w: d.w, h: d.h }, size: r.size, color: r.color };
  }
  const p = L.placeholders.find((x) => x.type === 'sldNum');
  return p ? { box: p.box, size: p.size, color: p.color } : undefined;
}

/** The company logo: a small, logo-shaped picture from the title layout, the cover or the last
 *  slide, preferring one that recurs. Undefined when the deck has none. */
function findLogo(ir: ImportIR): { src: string; box: Box; slide1: boolean } | undefined {
  const { w: W, h: H } = ir.canvas;
  const asset = (src: string) => ir.assets.find((a) => a.name === src);
  const fits = (s: ImpShape) => {
    if (s.kind !== 'image' || !s.src || s.crop) return false;
    const a = asset(s.src);
    if (!a || a.data.length > DESIGN_IMG_MAX || !MIME[s.src.split('.').pop()!.toLowerCase()]) return false;
    const area = (s.w * s.h) / (W * H);
    const aspect = s.w / Math.max(1, s.h);
    return area >= 0.001 && area <= 0.05 && aspect >= 0.4 && aspect <= 10;
  };
  const seen = new Map<string, { s: ImpShape; score: number; slide1: boolean }>();
  const add = (s: ImpShape, bonus: number, slide1 = false) => {
    if (!fits(s)) return;
    const cur = seen.get(s.src!);
    if (cur) cur.score += bonus;
    else seen.set(s.src!, { s, score: bonus + (/\.(png|svg)$/i.test(s.src!) ? 0.5 : 0) - ((s.w * s.h) / (W * H)) * 5, slide1 });
  };
  const first = ir.layouts?.find((L) => L.key === ir.slides[0]?.layout);
  for (const d of first?.decorations ?? []) add(d, 2);
  for (const s of ir.slides[0]?.shapes ?? []) add(s, 1.5, true);
  for (const s of ir.slides[ir.slides.length - 1]?.shapes ?? []) add(s, 1);
  for (const sl of ir.slides.slice(1, -1)) for (const s of sl.shapes) if (s.src && seen.has(s.src)) add(s, 0.5);
  const best = [...seen.values()].sort((a, b) => b.score - a.score)[0];
  return best ? { src: best.s.src!, box: { x: best.s.x, y: best.s.y, w: best.s.w, h: best.s.h }, slide1: best.slide1 } : undefined;
}

function sideBySide(a: Box, b: Box, W: number, H: number): boolean {
  return Math.abs(a.y - b.y) < H * 0.15 && (a.x + a.w <= b.x + W * 0.02 || b.x + b.w <= a.x + W * 0.02);
}

/** Reusable named layouts for NEW slides, one per source layout the deck uses, keyed by purpose
 *  (`cover`, `title-content`, `two-cols`, …) with semantic slots at the placeholder boxes and the
 *  design layer (plus the company logo) as background. A missing two-column layout is derived
 *  from the content layout. Imported slides keep their exact `slideN` layouts. */
function namedLayouts(
  ir: ImportIR,
  pct: (v: number, total: number) => string,
  fontRole: (family: string | undefined) => string | undefined,
): {
  layouts: Record<string, unknown>;
  backgrounds: Record<string, unknown>;
  files: { name: string; data: Buffer }[];
  names: string[];
  number?: { box: Box; size?: number; color?: string };
} {
  const { w: W, h: H } = ir.canvas;
  const protos: Proto[] = [];
  const firstKey = ir.slides[0]?.layout;
  for (const L of ir.layouts ?? []) {
    if (L.type === 'blank') continue; // nothing for an author to fill
    const ordered = L.placeholders
      .filter((p) => !PH_SKIP.has(p.type))
      .sort((a, b) => (a.box.y - b.box.y) || (a.box.x - b.box.x));
    // Custom title layouts often use untyped (body) placeholders only: promote the one with the
    // largest text to `title`, so an author still finds a title slot.
    const textPh = ordered.filter((p) => p.type !== 'pic');
    const promote = textPh.some((p) => p.type === 'title' || p.type === 'ctrTitle')
      ? undefined
      : [...textPh].sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
    const typed = ordered.map((p) => {
      let type: ProtoSlot['type'] = p === promote || p.type === 'title' || p.type === 'ctrTitle' ? 'title' : p.type === 'subTitle' ? 'subtitle' : p.type === 'pic' ? 'image' : 'body';
      // A one-line body box (e.g. the strap line under a heading) is a subtitle, not content.
      if (type === 'body' && p.box.h < H * 0.12) type = 'subtitle';
      return { p, type };
    });
    const big = (b: Box) => b.w * b.h >= W * H * 0.12;
    const title = typed.find((t) => t.type === 'title');
    const bodies = typed.filter((t) => t.type === 'body' && big(t.p.box));
    const imgs = typed.filter((t) => t.type === 'image');
    let kind: Kind | undefined;
    if (L.type === 'title' || L.placeholders.some((p) => p.type === 'ctrTitle')) kind = 'cover';
    else if (L.type === 'secHead') kind = 'section';
    else if (bodies.length >= 2 && sideBySide(bodies[0].p.box, bodies[1].p.box, W, H)) kind = 'two-cols';
    else if (imgs.length >= 3) kind = 'image-grid';
    else if (imgs.length) kind = title ? 'title-image' : 'image';
    else if (bodies.length) kind = 'title-content';
    else if (title) {
      const cy = (title.p.box.y + title.p.box.h / 2) / H;
      kind = cy > 0.28 ? (L.key === firstKey ? 'cover' : 'section') : 'title-only';
    }
    if (L.type === 'titleOnly' && kind === 'title-only') {
      // a real "Title Only" layout stays one
    } else if (kind === 'title-only' && L.masterBody) {
      // Many corporate layouts have no content placeholder (each slide drew free text boxes):
      // give authors the master's content area below the title.
      const top = Math.max(L.masterBody.y, ...typed.map((t) => t.p.box.y + t.p.box.h + 8));
      const bottom = L.masterBody.y + L.masterBody.h;
      if (bottom - top >= H * 0.25) {
        typed.push({ p: { type: 'body', idx: '', box: { x: L.masterBody.x, y: top, w: L.masterBody.w, h: bottom - top } }, type: 'body' });
        kind = 'title-content';
      }
    }
    if (!kind) continue;
    if (kind === 'section' && L.key === firstKey) kind = 'cover';
    const count: Record<string, number> = {};
    const twoCols = kind === 'two-cols' ? [...bodies].slice(0, 2).sort((a, b) => a.p.box.x - b.p.box.x) : [];
    let leadTaken = false;
    const slots: ProtoSlot[] = typed.map(({ p, type }) => {
      let name: string;
      const col = twoCols.findIndex((t) => t.p === p);
      if (col >= 0) name = col === 0 ? 'left' : 'right';
      // A short, large-type box next to another text box is a lead line (one short statement),
      // not a second body: a list poured into it runs over the box below.
      else if (!leadTaken && type === 'body' && typed.filter((t) => t.type === 'body').length > 1 && p.box.h < H * 0.22 && (p.size ?? 0) >= 24) {
        name = 'lead';
        leadTaken = true;
      }
      else {
        count[type] = (count[type] ?? 0) + 1;
        name = count[type] === 1 ? type : `${type}${count[type]}`;
      }
      const style: Record<string, string> = {};
      if (p.valign) style.valign = p.valign;
      if (type !== 'image') {
        // New slides need readable text: a tiny source caption (6-8 pt) grows to 12px here; the
        // slideN layouts keep the source size.
        if (p.size) style.size = `${Math.max(12, p.size)}px`;
        const role = fontRole(p.font);
        if (role) style.font = role;
        // A title slot renders as a heading (bold by default): keep a regular source title regular.
        if (p.weight) style.weight = String(p.weight);
        else if (type === 'title') style.weight = '400';
        if (p.color && /^#[0-9a-f]{6}$/i.test(p.color)) style.color = p.color;
        if (p.align && ALIGN[p.align] && p.align !== 'l') style.align = ALIGN[p.align];
      }
      return { name, type, box: { ...p.box }, style };
    });
    // A cover or section line under the title is its subtitle, whatever the placeholder type.
    if ((kind === 'cover' || kind === 'section') && !slots.some((x) => x.type === 'subtitle')) {
      const sub = slots.find((x) => x.type === 'body');
      if (sub) Object.assign(sub, { name: 'subtitle', type: 'subtitle' });
    }
    protos.push({ kind, L, slots, numbered: !!numberBox(L) });
  }

  // A company deck without a two-column layout still needs one: split the content area.
  const content = protos.find((p) => p.kind === 'title-content');
  if (content && !protos.some((p) => p.kind === 'two-cols')) {
    const body = content.slots.find((s) => s.name === 'body');
    if (body) {
      const gap = W * 0.04;
      const half = (body.box.w - gap) / 2;
      const slots = content.slots.flatMap((s) =>
        s !== body
          ? [{ ...s, box: { ...s.box }, style: { ...s.style } }]
          : [
              { ...s, name: 'left', box: { ...s.box, w: half }, style: { ...s.style } },
              { ...s, name: 'right', box: { ...s.box, x: s.box.x + half + gap, w: half }, style: { ...s.style } },
            ],
      );
      protos.push({ kind: 'two-cols', L: content.L, slots, numbered: content.numbered });
    }
  }
  // A deck whose first slide used a section-style layout still gets a cover.
  if (!protos.some((p) => p.kind === 'cover')) {
    const sec = protos.find((p) => p.kind === 'section');
    if (sec) protos.push({ ...sec, kind: 'cover', slots: sec.slots.map((s) => ({ ...s, box: { ...s.box }, style: { ...s.style } })) });
  }

  // The company logo on every layout that does not already carry it.
  const logo = findLogo(ir);
  if (logo) {
    const aspect = logo.box.w / Math.max(1, logo.box.h);
    for (const P of protos) {
      if (P.L.decorations.some((d) => d.kind === 'image' && d.src === logo.src)) continue;
      const opener = P.kind === 'cover' || P.kind === 'section';
      // A cover that already shows a small mark (often another cut of the logo) gets no second one.
      if (opener && P.L.decorations.some((d) => d.kind === 'image' && (d.w * d.h) / (W * H) < 0.05)) continue;
      if (P.kind === 'cover' && logo.slide1) {
        P.logo = { src: logo.src, box: { ...logo.box } };
        continue;
      }
      // Next to a title at the top; on a cover or section, in the top-right corner.
      const t = opener ? undefined : P.slots.find((s) => s.type === 'title' && s.box.y < H * 0.3);
      let h = t ? Math.min(Math.max(t.box.h * 0.55, H * 0.035), H * 0.07) : H * 0.05;
      let w = h * aspect;
      if (w > W * 0.16) {
        w = W * 0.16;
        h = w / aspect;
      }
      const right = t ? Math.min(t.box.x + t.box.w, W * 0.97) : W * 0.96;
      const box = { x: right - w, y: t ? t.box.y + (t.box.h - h) / 2 : H * 0.045, w, h };
      // Keep the title clear of the logo.
      if (t && box.x < t.box.x + t.box.w) t.box.w = Math.max(t.box.w * 0.4, box.x - 12 - t.box.x);
      P.logo = { src: logo.src, box };
    }
  }

  // The footer line on every layout with a footer placeholder (not on the cover).
  const footerText = findFooter(ir);
  if (footerText)
    for (const P of protos) {
      const f = P.L.placeholders.find((p) => p.type === 'ftr');
      if (f && P.kind !== 'cover') P.footer = { text: footerText, box: f.box, size: f.size, color: f.color, font: f.font };
    }

  // Emit in a stable, purpose-first order.
  protos.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  const layouts: Record<string, unknown> = {};
  const backgrounds: Record<string, unknown> = {};
  const files: { name: string; data: Buffer }[] = [];
  const names: string[] = [];
  const svgCache = new Map<string, string>();
  const seenKind: Record<string, number> = {};
  for (const P of protos) {
    seenKind[P.kind] = (seenKind[P.kind] ?? 0) + 1;
    const n = seenKind[P.kind];
    const name = n === 1 ? P.kind : `${P.kind}-${n}`;
    const slots: Record<string, unknown> = {};
    for (const s of P.slots) {
      slots[s.name] = { type: s.type, style: { anchor: `${pct(s.box.x, W)} ${pct(s.box.y, H)} ${pct(s.box.w, W)} ${pct(s.box.h, H)}`, ...s.style } };
    }
    const layout: Record<string, unknown> = { label: KIND_LABEL[P.kind] + (n > 1 ? ` ${n}` : ''), areas: ['main'], rows: '1fr', cols: '1fr', slots };
    if (!P.numbered && P.kind !== 'cover') layout.chrome = 'none';
    const svg = designSvg(P.L, ir, P.logo, P.footer);
    if (svg) {
      // Layouts that share a design (a derived two-column) share one file.
      let file = svgCache.get(svg);
      if (!file) {
        file = `layout-${name}.svg`;
        svgCache.set(svg, file);
        files.push({ name: file, data: Buffer.from(svg, 'utf8') });
        backgrounds[`layout-${name}`] = { type: 'image', src: `assets/${file}`, fit: 'stretch' };
      }
      layout.background = file.replace(/\.svg$/, '');
    }
    names.push(name);
    layouts[name] = layout;
  }
  const numbered = protos.map((p) => numberBox(p.L)).find(Boolean);
  return { layouts, backgrounds, files, names, number: numbered };
}

export function emit(ir: ImportIR, fontFiles: FontFiles = {}): { master: string; deck: string; files: { name: string; data: Buffer }[]; fontsToUpload: string[] } {
  const { canvas, theme } = ir;
  // High-precision anchors: 0.1% rounding = ~2px drift at 1920px. Keep 3 decimals.
  const pct = (v: number, total: number) => `${Math.round((v / total) * 100000) / 1000}%`;

  const layouts: Record<string, unknown> = {};
  const backgrounds: Record<string, unknown> = {};
  const deckParts: string[] = [];
  // family -> set of weights actually used (so Google imports exactly what's needed).
  const famWeights = new Map<string, Set<number>>();
  const addFam = (family: string | undefined, weight: number | undefined) => {
    if (!family) return;
    const set = famWeights.get(family) ?? new Set<number>();
    set.add(weight ?? 400);
    famWeights.set(family, set);
  };

  ir.slides.forEach((slide, si) => {
    const layoutName = `slide${si + 1}`;
    const slots: Record<string, unknown> = {};
    const regions: string[] = [];

    slide.shapes.forEach((shape, sj) => {
      const name = `s${sj}`;
      const anchor = `${pct(shape.x, canvas.w)} ${pct(shape.y, canvas.h)} ${pct(shape.w, canvas.w)} ${pct(shape.h, canvas.h)}`;
      const style: Record<string, string> = { anchor, valign: shape.valign ?? 'top' };
      if (shape.insets) style.pad = `${shape.insets.t}px ${shape.insets.r}px ${shape.insets.b}px ${shape.insets.l}px`;
      if (shape.rotation || (shape.kind === 'svg' && (shape.flipH || shape.flipV))) {
        const parts = shape.rotation ? [`rotate(${Math.round(shape.rotation)}deg)`] : [];
        if (shape.flipH) parts.push('scaleX(-1)');
        if (shape.flipV) parts.push('scaleY(-1)');
        style.rotate = parts.join(' ');
      }
      if (shape.opacity !== undefined && shape.opacity < 1) style.opacity = String(shape.opacity);
      if (shape.ellipse) style.radius = '50%';
      else if (shape.radius) style.radius = `${shape.radius}px`;
      if (shape.fill) style.bg = shape.fill;
      if (shape.stroke) style.border = `${shape.stroke.width}px solid ${shape.stroke.color}`;
      // The slot's own size = the smallest run size: line height, list and paragraph spacing
      // scale from the slot size (em), so 10px runs in a 20px slot spread out past the box. Lines
      // with larger runs still grow to fit them.
      if (shape.kind === 'text') {
        const sizes = (shape.paras ?? []).flatMap((p) => p.runs.filter((r) => r.size && r.text.trim()).map((r) => r.size!));
        if (sizes.length) style.size = `${Math.min(...sizes)}px`;
      }

      // collect fonts + the exact weights used by this shape's runs
      for (const p of shape.paras ?? []) for (const r of p.runs) addFam(r.font, r.weight ?? (r.bold ? 700 : undefined));

      let type = 'body';
      if (shape.kind === 'image' || (shape.kind === 'raster' && shape.src)) type = 'image';
      else if (shape.kind === 'text') {
        const a = shape.paras?.[0]?.align;
        if (a && ALIGN[a]) style.align = ALIGN[a];
        // PowerPoint single-spacing (~1.2) is tighter than the slaide CSS default (1.5).
        const lh = shape.paras?.[0]?.lineHeight ?? 1.2;
        style.leading = String(Math.round(lh * 100) / 100);
        type = shape.ph === 'title' || shape.ph === 'ctrTitle' ? 'title' : 'body';
        // A title slot renders as a heading (bold by default): a regular run says so.
        if (type === 'title') for (const p of shape.paras ?? []) for (const r of p.runs) if (r.weight === undefined && !r.bold) r.weight = 400;
      }
      slots[name] = { type, style };
      regions.push(`:: ${name} ::\n${shapeContent(shape)}`);
    });

    // label = the PowerPoint layout this slide used, so the .pptx export names it back.
    const srcName = ir.layouts?.find((L) => L.key === slide.layout)?.name;
    layouts[layoutName] = { ...(srcName ? { label: srcName } : {}), areas: ['main'], rows: '1fr', cols: '1fr', slots };

    // background
    let frontmatter = `layout: ${layoutName}`;
    if (slide.background) {
      const bgName = `bg${si + 1}`;
      backgrounds[bgName] = bgDef(slide.background);
      frontmatter += `\nbackground: ${bgName}`;
    }
    deckParts.push(`${frontmatter}\n---\n${regions.join('\n\n')}${notesBlock(slide.notes)}`);
  });

  // Dark-deck detection from slide backgrounds (and full-slide rects as fallback).
  const bgLums: number[] = [];
  for (const slide of ir.slides) {
    if (slide.background?.kind === 'solid') bgLums.push(lum(slide.background.color));
    for (const s of slide.shapes)
      if (s.kind === 'rect' && s.fill?.startsWith('#') && s.w >= canvas.w * 0.85 && s.h >= canvas.h * 0.85) bgLums.push(lum(s.fill));
  }
  const dark = bgLums.length > 0 && bgLums.reduce((a, b) => a + b, 0) / bgLums.length < 0.45;

  // Fonts: roles + one entry per distinct family so inline font-family resolves/imports.
  // Theme major/minor are weight-named in the source ("Open Sans Extrabold"); peel to the
  // real base family so the role tokens reference a font the web can actually serve.
  // The slide master's own text styles beat the theme font scheme: many corporate decks keep
  // the Office theme (Calibri) and set the brand font in the master.
  // Many decks keep the stock Office fonts in the theme and master and set the brand font and
  // colour on the runs: then the dominant run font / colour of the titles and the body text is
  // the brand.
  const inline = inlineBrand(ir);
  const isStock = (f: string) => STOCK_FONTS.has(normalizeFont(f).family.toLowerCase());
  const pick = (styled: string | undefined, themed: string, run: string | undefined) => {
    const f = styled ?? themed;
    return normalizeFont(run && isStock(f) && !isStock(run) ? run : f);
  };
  const major = pick(ir.brand?.headingFont, theme.fontMajor, inline.titleFont);
  const minor = pick(ir.brand?.bodyFont, theme.fontMinor, inline.bodyFont);
  addFam(major.family, major.weight ?? 700);
  addFam(minor.family, minor.weight ?? 400);
  const entry = (family: string, weights?: Set<number>) => fontEntry(family, weights, fontFiles[family.toLowerCase()]);
  const fonts: Record<string, unknown> = {
    display: entry(major.family, famWeights.get(major.family)),
    sans: entry(minor.family, famWeights.get(minor.family)),
    mono: { family: 'JetBrains Mono', provider: 'google', weights: [400] },
  };
  // A secondary family the web cannot load gets no role: its inline spans degrade the same way
  // without one, and a role would only fail strict validation.
  const loadable = (f: string) => isGoogleFont(f) || isSafeSystemFont(f) || !!fontFiles[f.toLowerCase()];
  const seen = new Set([major.family, minor.family]);
  for (const [fam, ws] of famWeights) {
    if (seen.has(fam)) continue;
    seen.add(fam);
    if (loadable(fam)) fonts[fontSlug(fam)] = entry(fam, ws);
  }

  // Named layouts from the source PowerPoint layouts (for new slides on this theme).
  const named = namedLayouts(ir, pct, (family) => {
    if (!family) return undefined;
    const f = normalizeFont(family).family;
    if (f === major.family) return 'display';
    if (f === minor.family) return 'sans';
    if (!loadable(f)) return undefined;
    fonts[fontSlug(f)] ??= entry(f, new Set([400, 700]));
    return fontSlug(f);
  });
  // Named layouts first: the first layout is the default for a new slide that names none.
  const allLayouts: Record<string, unknown> = { ...named.layouts, ...layouts };
  Object.assign(backgrounds, named.backgrounds);
  // Imported slides carry their own slide number (and logo) as shapes: no chrome on them.
  if (named.number) for (const k of Object.keys(layouts)) (layouts[k] as Record<string, unknown>).chrome = 'none';

  const pal: Record<string, string> = { ...theme.palette };
  // A stock Office palette is not the brand (the AI would pick Office blue): keep its neutrals only.
  const officePal = isOfficePalette(pal);
  if (officePal) for (const k of ['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']) delete pal[k];
  // Brand colours: master text-style colours + the dominant saturated shape fills.
  const b = ir.brand;
  (b?.accents ?? []).slice(0, 4).forEach((c, i) => (pal[`brand${i + 1}`] = c));
  const readable = (c: string | undefined) => !!c && /^#[0-9a-f]{6}$/i.test(c) && (dark ? lum(c) > 0.55 : lum(c) < 0.6);
  // The layouts' own title / body colour beats the master text style (decks often set it there).
  const slotColor = (type: string) => {
    const tally = new Map<string, number>();
    for (const l of Object.values(named.layouts) as { slots: Record<string, { type: string; style?: { color?: string } }> }[])
      for (const s of Object.values(l.slots)) if (s.type === type && s.style?.color) tally.set(s.style.color, (tally.get(s.style.color) ?? 0) + 1);
    return [...tally.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
  };
  // Headings are large: a lighter brand colour (Facet green) still reads.
  const readableHead = (c: string | undefined) => !!c && /^#[0-9a-f]{6}$/i.test(c) && (dark ? lum(c) > 0.5 : lum(c) < 0.72);
  const heading = [slotColor('title'), inline.titleColor, b?.heading].find(readableHead);
  const text = [slotColor('body'), inline.bodyColor, b?.text].find(readable);
  if (heading) pal.heading = heading;
  if (text) pal.text = text;
  // Body size of the master sets the type scale for new slides.
  // The body text size the slides really use (by characters) sets the type scale for new slides;
  // the master's level-1 size is often the untouched Office 28pt.
  const sizes: [number, number][] = [];
  for (const sl of ir.slides)
    for (const sh of sl.shapes)
      if (sh.kind === 'text' && sh.ph !== 'title' && sh.ph !== 'ctrTitle')
        for (const p of sh.paras ?? []) for (const r of p.runs) if (r.size && r.text.trim()) sizes.push([r.size, r.text.length]);
  sizes.sort((x, y) => x[0] - y[0]);
  const total = sizes.reduce((a, x) => a + x[1], 0);
  let acc = 0;
  const median = sizes.find((x) => (acc += x[1]) >= total / 2)?.[0];
  const base = Math.round(Math.min(24, Math.max(16, median ?? b?.bodySize ?? 24)));
  // Slide number of the source layouts, placed where the template puts it.
  const num = named.number;
  const chromeTokens: Record<string, string> = {};
  if (num) {
    const size = Math.round(num.size ?? 12);
    const cx = num.box.x + num.box.w / 2;
    const cy = num.box.y + num.box.h / 2;
    chromeTokens['--chrome-pad'] = pct(Math.max(0, canvas.w - cx - size * 0.35), canvas.w);
    chromeTokens['--chrome-bottom'] = pct(Math.max(0, canvas.h - cy - size * 0.65), canvas.h);
    chromeTokens['--chrome-foot-size'] = `${size}px`;
    if (num.color && /^#[0-9a-f]{6}$/i.test(num.color)) chromeTokens['--chrome-foot-color'] = num.color;
  }
  const ref = (k: string, fallback: string) => (pal[k] ? `{palette.${k}}` : fallback);
  const master: Record<string, unknown> = {
    schema: 'slaide/1',
    name: 'imported',
    description: 'Imported from PowerPoint/Keynote.',
    ...(named.names.length
      ? { prompt: `New slides: use the layouts ${named.names.join(', ')}; put text only into their slots; a lead slot takes one short line. The slideN layouts reproduce the imported slides: never use them for new slides.` }
      : {}),
    canvas: { aspect: aspectOf(canvas.w, canvas.h), width: canvas.w, height: canvas.h },
    fonts,
    typeScale: { base: `${base}px`, ratio: 1.2, steps: { h1: 4, h2: 3, h3: 2, h4: 1, body: 0, caption: -1 } },
    colors: {
      palette: pal,
      roles: {
        background: dark ? ref('dk1', '#0B1220') : ref('lt1', '#FFFFFF'),
        text: pal.text ? '{palette.text}' : dark ? ref('lt1', '#F8FAFC') : ref('dk1', '#111111'),
        heading: pal.heading ? '{palette.heading}' : dark ? ref('lt1', '#F8FAFC') : ref('dk1', '#111111'),
        accent: pal.brand1 && (officePal || !pal.accent1) ? '{palette.brand1}' : ref('accent1', '#3366FF'),
        muted: dark ? ref('lt2', '#AAB2C5') : ref('dk2', '#666666'),
      },
    },
    ...(Object.keys(backgrounds).length ? { backgrounds } : {}),
    ...(num ? { chrome: { footer: { right: '{{page}}' } }, tokens: chromeTokens } : {}),
    layouts: allLayouts,
  };

  // Canonical theme serialization (schema header + stable key order) — shared with the
  // editor's master write-back so imported and hand-edited masters emit identically.
  const masterYaml = serializeMaster(master as unknown as Master);
  const deck = `---\nmaster: ./master.slaide.yaml\ntitle: Imported deck\n---\n` + deckParts.join('\n\n---\n');
  // Brand fonts the web can't load (not Google, not a stock system font): the theme needs their
  // files uploaded (provider `file`) to render and embed them.
  const fontsToUpload = [...new Set([major.family, minor.family])].filter((f) => !loadable(f));
  return { master: masterYaml, deck, files: named.files, fontsToUpload };
}

/** Stock Office theme fonts: a deck that keeps them sets its brand font elsewhere. */
const STOCK_FONTS = new Set(['calibri', 'calibri light', 'aptos', 'aptos display', 'aptos narrow']);

/** The font and colour most of the title / body characters on the slides use, when one family or
 *  colour covers at least half of them. */
function inlineBrand(ir: ImportIR): { titleFont?: string; bodyFont?: string; titleColor?: string; bodyColor?: string } {
  const tallies = { tf: new Map<string, number>(), bf: new Map<string, number>(), tc: new Map<string, number>(), bc: new Map<string, number>() };
  const add = (m: Map<string, number>, k: string | undefined, n: number) => {
    if (k) m.set(k, (m.get(k) ?? 0) + n);
  };
  const totals = { t: 0, b: 0 };
  for (const sl of ir.slides)
    for (const sh of sl.shapes) {
      if (sh.kind !== 'text') continue;
      const title = sh.ph === 'title' || sh.ph === 'ctrTitle';
      for (const p of sh.paras ?? [])
        for (const r of p.runs) {
          const n = r.text.trim().length;
          if (!n || r.field) continue;
          if (title) totals.t += n;
          else totals.b += n;
          add(title ? tallies.tf : tallies.bf, r.font ? normalizeFont(r.font).family : undefined, n);
          add(title ? tallies.tc : tallies.bc, r.color && /^#[0-9a-f]{6}$/i.test(r.color) ? r.color.toUpperCase() : undefined, n);
        }
    }
  const top = (m: Map<string, number>, total: number) => {
    const best = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
    return best && total > 0 && best[1] / total >= 0.5 ? best[0] : undefined;
  };
  return { titleFont: top(tallies.tf, totals.t), bodyFont: top(tallies.bf, totals.b), titleColor: top(tallies.tc, totals.t), bodyColor: top(tallies.bc, totals.b) };
}

function fontEntry(family: string, weights?: Set<number>, files?: FontFiles[string]): Record<string, unknown> {
  if (files?.length && !isGoogleFont(family)) return { family, provider: 'file', files: files.map((f) => ({ ...f })) };
  if (!isGoogleFont(family)) return { family, provider: 'system' };
  const ws = new Set(weights ?? []);
  ws.add(400); // a regular weight is almost always needed (body text, fallbacks)
  return { family, provider: 'google', weights: [...ws].sort((a, b) => a - b) };
}

function aspectOf(w: number, h: number): string {
  const g = gcd(w, h);
  const a = w / g,
    b = h / g;
  // snap common ratios
  if (Math.abs(a / b - 16 / 9) < 0.02) return '16:9';
  if (Math.abs(a / b - 4 / 3) < 0.02) return '4:3';
  return `${a}:${b}`;
}
function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}
