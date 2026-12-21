// Copyright 2026 AIVory, Inc.
// SPDX-License-Identifier: Apache-2.0
// PPTX (OOXML) -> ImportIR. Direct zip+XML parse with EMU->px, theme/scheme-color
// + clrMap + autofit resolution, recursive shape-tree traversal (groups/connectors/
// tables), placeholder inheritance (slide -> layout -> master), per-run font/color/
// gradient/decoration capture, a:br/a:fld, and slide/layout/master backgrounds.
//
// Two parsers are used: a flat parser (attribute access) for theme/master/layout/rels,
// and a preserveOrder parser for slide shape trees so paint order (z-index) and the
// interleaving of runs / line-breaks / fields are preserved exactly.
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import { readFileSync } from 'node:fs';
import { todayFormatted } from '../compiler/chrome.js';
import { svgFromPaths, presetPaths, connectorPaths, type GeomPath, type PathCmd } from './geometry.js';

const EMU_PER_PX = 12700; // PowerPoint points map 1:1 to px in this design space
const px = (emu: number) => Math.round(emu / EMU_PER_PX);

// parseTagValue:false — text stays text. With number coercion a run ".000" became 0 and "007"
// became 7, so "2"+"0"+".000" (a split "20.000") imported as "200".
const flat = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: false, trimValues: false, parseTagValue: false });
const ordered = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', preserveOrder: true, trimValues: false, parseTagValue: false });

function arr<T>(v: T | T[] | undefined): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

// ---------------------------------------------------------------------------
// Mini-DOM over preserveOrder nodes. A node is `{ 'tag': [children], ':@': {attrs} }`
// or a text node `{ '#text': '...' }`.
// ---------------------------------------------------------------------------
type ONode = Record<string, any>;
function tagOf(n: ONode): string {
  for (const k of Object.keys(n)) if (k !== ':@') return k;
  return '';
}
function kids(n: ONode | undefined): ONode[] {
  if (!n) return [];
  const t = tagOf(n);
  return Array.isArray(n[t]) ? n[t] : [];
}
function oattr(n: ONode | undefined, a: string): string | undefined {
  const v = n?.[':@']?.['@_' + a];
  return v === undefined ? undefined : String(v);
}
function ochild(n: ONode | undefined, tag: string): ONode | undefined {
  return kids(n).find((c) => tagOf(c) === tag);
}
function ochildren(n: ONode | undefined, tag: string): ONode[] {
  return kids(n).filter((c) => tagOf(c) === tag);
}
/** First descendant (depth-first) with the given tag. */
function odeep(n: ONode | undefined, tag: string): ONode | undefined {
  for (const c of kids(n)) {
    if (tagOf(c) === tag) return c;
    const d = odeep(c, tag);
    if (d) return d;
  }
  return undefined;
}
function otext(n: ONode | undefined): string {
  let s = '';
  for (const c of kids(n)) {
    if ('#text' in c) s += c['#text'];
    else s += otext(c);
  }
  return s;
}

// ---------------------------------------------------------------------------
// IR
// ---------------------------------------------------------------------------
export interface ImpRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  size?: number; // effective px
  color?: string; // #rrggbb
  gradient?: string; // css gradient (text fill)
  font?: string; // family (base, weight-suffix stripped — see normalizeFont)
  weight?: number; // numeric weight peeled from a weight-named family ("Open Sans Extrabold" -> 800)
  spacing?: number; // letter-spacing px
  caps?: 'all' | 'small';
  baseline?: 'sup' | 'sub';
  href?: string;
  br?: boolean; // a hard line break inside the paragraph
  /** Set on an `a:fld` run: the field type, lower-case ("slidenum", "datetime1", …). A layout's
   *  design layer drops these (their cached master text is "‹Nr.›" or an old date). */
  field?: string;
}
export interface ImpPara {
  runs: ImpRun[];
  bullet?: boolean;
  bulletChar?: string;
  ordered?: boolean;
  level?: number;
  align?: string;
  lineHeight?: number; // multiplier, e.g. 0.94
  spaceBefore?: number; // px
  spaceAfter?: number; // px
}
export interface ImpTableCell {
  paras: ImpPara[];
  fill?: string;
}
export interface ImpTable {
  rows: ImpTableCell[][];
  widths: number[];
  heights: number[];
}
export interface ImpShape {
  kind: 'text' | 'image' | 'rect' | 'raster' | 'table' | 'svg' | 'chart';
  x: number;
  y: number;
  w: number;
  h: number;
  ph?: string;
  name?: string; // cNvPr name (for COM raster matching)
  id?: string; // cNvPr id
  paras?: ImpPara[];
  src?: string; // asset filename (image / rasterized)
  /** a:srcRect crop insets, as fractions (0..1) of the SOURCE image, one edge each.
   *  Only set when at least one inset is non-zero. */
  crop?: { l: number; t: number; r: number; b: number };
  fill?: string; // rect background (css color or gradient)
  stroke?: { color: string; width: number };
  valign?: 'top' | 'center' | 'bottom';
  insets?: { l: number; t: number; r: number; b: number };
  rotation?: number; // degrees
  flipH?: boolean;
  flipV?: boolean;
  opacity?: number; // 0..1
  radius?: number; // rounded-rect corner px
  ellipse?: boolean; // preset geometry is an ellipse/circle (border-radius 50%)
  table?: ImpTable;
  /** kind:'svg' — the shape outline drawn as inline SVG (custom/preset geometry, connectors). */
  svg?: string;
  /** kind:'chart' — an ECharts option rebuilt from the chart part's cached data. */
  chart?: Record<string, unknown>;
  /** Present on kind:'raster' shapes that still need a PNG exported via PowerPoint COM. */
  rasterReq?: { name?: string; id?: string; reason: string };
}
export type ImpBackground =
  | { kind: 'solid'; color: string }
  | { kind: 'gradient'; gradient: string }
  | { kind: 'image'; src: string };
export interface ImpSlide {
  shapes: ImpShape[];
  notes?: string;
  background?: ImpBackground;
  /** Key of the source slideLayout this slide uses (see ImportIR.layouts). */
  layout?: string;
}
/** A source PowerPoint layout the deck uses: its name, placeholder boxes and design layer. */
export interface ImpLayout {
  key: string; // layout part path
  name: string; // p:cSld name ("Title and Content")
  placeholders: {
    type: string;
    idx: string;
    box: { x: number; y: number; w: number; h: number };
    valign?: 'top' | 'center' | 'bottom';
    size?: number;
    font?: string;
    weight?: number;
    color?: string;
    align?: string;
  }[];
  /** The slide master's body placeholder box — the template's standard content area. */
  masterBody?: { x: number; y: number; w: number; h: number };
  /** The slide master's title placeholder box. */
  masterTitle?: { x: number; y: number; w: number; h: number };
  /** `p:sldLayout@type` (title, obj, twoObj, secHead, titleOnly, picTx, blank, cust, …). */
  type?: string;
  background?: ImpBackground;
  /** Master + layout design shapes (logo, rules, …) — the same list painted behind each slide. */
  decorations: ImpShape[];
}
/** Brand read from the slide master's own text styles (many corporate decks keep the Office
 *  theme and set fonts/colours there) plus the dominant saturated shape colours. */
export interface ImpBrand {
  headingFont?: string;
  bodyFont?: string;
  heading?: string;
  text?: string;
  /** Master title / body (level 1) text size, px. */
  titleSize?: number;
  bodySize?: number;
  /** Saturated fill colours by frequency, most used first (hex). */
  accents: string[];
}
export interface ImportIR {
  canvas: { w: number; h: number };
  theme: { palette: Record<string, string>; fontMajor: string; fontMinor: string; nonGoogleFonts: string[] };
  slides: ImpSlide[];
  /** Source layouts in first-use order (only those a slide uses). */
  layouts?: ImpLayout[];
  /** Typefaces the PPTX embeds (p:embeddedFontLst) — usually MTX-compressed subsets. */
  embeddedFonts?: string[];
  brand?: ImpBrand;
  /** Every media file under ppt/media/*, not just the ones a shape placed. `placed: false`
   *  means the file was never individually rendered — it lived only inside a dropped subtree
   *  (see `reason`) or wasn't referenced by any slide/layout/master at all ("orphaned"). Only
   *  media within the unplaced size budget lands here — see `skippedAssets` for the rest. */
  assets: { name: string; data: Buffer; placed: boolean; reason?: string }[];
  /** Unplaced media dropped entirely because it exceeded SLAIDE_IMPORT_UNPLACED_MAX_MB (per-file)
   *  or SLAIDE_IMPORT_UNPLACED_TOTAL_MB (running total) — no bytes kept, never written to disk or
   *  base64-inlined by a caller. Placed media is never size-filtered. */
  skippedAssets: { name: string; reason: string; bytes: number }[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Affine transform for nested group child-coordinate spaces.
//   rootX = ax + localX*bx ; rootW = localW*bx  (and likewise Y)
// ---------------------------------------------------------------------------
interface Xform {
  ax: number;
  bx: number;
  ay: number;
  by: number;
  rot: number;
  flipH: boolean;
  flipV: boolean;
  /** The enclosing group's fill, for children that say <a:grpFill/>. */
  grpFill?: string;
}
const IDENTITY: Xform = { ax: 0, bx: 1, ay: 0, by: 1, rot: 0, flipH: false, flipV: false };

// ---------------------------------------------------------------------------
// Color resolution (works on the mini-DOM). `scheme` = theme clrScheme resolved to
// hex; `clrMap` remaps logical names (bg1/tx1/...) to scheme slots per the master.
// ---------------------------------------------------------------------------
function sysToHex(last: string | undefined, name: string | undefined): string {
  if (last) return '#' + last;
  return name === 'window' ? '#FFFFFF' : '#000000';
}

function resolveScheme(clrSchemeNode: ONode | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of kids(clrSchemeNode)) {
    const key = tagOf(c).replace(/^a:/, '');
    const srgb = ochild(c, 'a:srgbClr');
    const sys = ochild(c, 'a:sysClr');
    if (srgb) out[key] = '#' + oattr(srgb, 'val');
    else if (sys) out[key] = sysToHex(oattr(sys, 'lastClr'), oattr(sys, 'val'));
  }
  return out;
}

function clamp(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}
function hexToRgb(hex: string): [number, number, number] {
  const m = hex.replace('#', '');
  return [parseInt(m.slice(0, 2), 16), parseInt(m.slice(2, 4), 16), parseInt(m.slice(4, 6), 16)];
}
function rgbToHex(r: number, g: number, b: number): string {
  return '#' + [r, g, b].map((v) => clamp(v).toString(16).padStart(2, '0')).join('').toUpperCase();
}

// --- HSL conversions (lumMod/lumOff/satMod/hueMod operate in HSL, like PowerPoint) ---
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  const d = max - min;
  if (d !== 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0));
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}
function hue2rgb(p: number, q: number, t: number): number {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3) * 255, hue2rgb(p, q, h) * 255, hue2rgb(p, q, h - 1 / 3) * 255];
}

/** Apply OOXML color modifiers (children of a color node) in document order.
 *  shade/tint act in sRGB; lumMod/lumOff/satMod/hueMod act in HSL — matching how
 *  PowerPoint derives the tinted/shaded variants used throughout theme palettes. */
function applyMods(hex: string, colorNode: ONode): string {
  let [r, g, b] = hexToRgb(hex);
  for (const child of kids(colorNode)) {
    const tag = tagOf(child);
    const v = oattr(child, 'val');
    if (v === undefined) continue;
    const f = Number(v) / 100000;
    switch (tag) {
      case 'a:shade':
        r *= f; g *= f; b *= f;
        break;
      case 'a:tint':
        r = r * f + 255 * (1 - f); g = g * f + 255 * (1 - f); b = b * f + 255 * (1 - f);
        break;
      case 'a:lumMod': {
        const [h, s, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb(h, s, Math.min(1, l * f));
        break;
      }
      case 'a:lumOff': {
        const [h, s, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb(h, s, Math.min(1, Math.max(0, l + f)));
        break;
      }
      case 'a:satMod': {
        const [h, s, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb(h, Math.min(1, s * f), l);
        break;
      }
      case 'a:hueMod': {
        const [h, s, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb((h * f) % 1, s, l);
        break;
      }
    }
  }
  return rgbToHex(r, g, b);
}

interface ColorCtx {
  scheme: Record<string, string>;
  clrMap: Record<string, string>;
}

/** Apply an a:alpha child (1/1000 %) -> rgba() string; otherwise return the hex. */
function applyAlpha(hex: string, colorNode: ONode): string {
  const a = ochild(colorNode, 'a:alpha');
  if (!a) return hex;
  const alpha = Math.round((Number(oattr(a, 'val')) / 100000) * 1000) / 1000;
  if (alpha >= 1) return hex;
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** Resolve a node that *holds* a color child (a:srgbClr | a:schemeClr). May be rgba(). */
function colorFrom(holder: ONode | undefined, ctx: ColorCtx): string | undefined {
  const srgb = ochild(holder, 'a:srgbClr');
  if (srgb) return applyAlpha(applyMods('#' + oattr(srgb, 'val'), srgb), srgb);
  const sc = ochild(holder, 'a:schemeClr');
  if (sc) {
    const val = oattr(sc, 'val')!;
    const mapped = ctx.clrMap[val] ?? val;
    const base = ctx.scheme[mapped] ?? ctx.scheme[val];
    if (base) return applyAlpha(applyMods(base, sc), sc);
  }
  return undefined;
}

/** Solid fill color of a parent node that may contain a:solidFill. */
function solidFill(parent: ONode | undefined, ctx: ColorCtx): string | undefined {
  return colorFrom(ochild(parent, 'a:solidFill'), ctx);
}

/** Returns {color} for solid fills or {gradient} for gradient fills. */
function fillInfo(parent: ONode | undefined, ctx: ColorCtx): { color?: string; gradient?: string } {
  const solid = solidFill(parent, ctx);
  if (solid) return { color: solid };
  const g = ochild(parent, 'a:gradFill');
  if (g) {
    const stops = ochildren(ochild(g, 'a:gsLst'), 'a:gs');
    const cols = stops.map((s) => colorFrom(s, ctx)).filter(Boolean) as string[];
    const lin = ochild(g, 'a:lin');
    const ang = lin ? Math.round(Number(oattr(lin, 'ang')) / 60000) : 135;
    if (cols.length >= 2) return { gradient: `linear-gradient(${ang}deg, ${cols.join(', ')})` };
    if (cols.length === 1) return { color: cols[0] };
  }
  return {};
}

/** Border/outline of a shape (a:ln) -> {color, width px}, or undefined if none. */
function strokeOf(spPr: ONode | undefined, ctx: ColorCtx): { color: string; width: number } | undefined {
  const ln = ochild(spPr, 'a:ln');
  if (!ln || ochild(ln, 'a:noFill')) return undefined;
  const color = colorFrom(ochild(ln, 'a:solidFill'), ctx);
  if (!color) return undefined;
  const w = oattr(ln, 'w');
  return { color, width: w ? Math.max(1, px(Number(w))) : 1 };
}

// ---------------------------------------------------------------------------
// Inheritance: placeholder + text-style defaults from layout/master.
// We extract resolved *values* (not nodes) so they are representation-agnostic.
// ---------------------------------------------------------------------------
interface RunDefaults {
  size?: number; // px
  font?: string; // base family (weight suffix peeled)
  weight?: number; // numeric weight peeled from the family name
  color?: string;
  gradient?: string;
  bold?: boolean;
  italic?: boolean;
  /** The paragraph level has a bullet (buChar / buAutoNum) unless the paragraph turns it off. */
  bullet?: boolean;
  /** Paragraph alignment of the level (a:lvlNpPr@algn: l, ctr, r, just). */
  align?: string;
}
/** Bullet on/off from a paragraph-level style node (a:lvlNpPr), undefined when it says nothing. */
function bulletOf(lvl: ONode | undefined): boolean | undefined {
  if (!lvl) return undefined;
  if (ochild(lvl, 'a:buNone')) return false;
  if (ochild(lvl, 'a:buChar') || ochild(lvl, 'a:buAutoNum')) return true;
  return undefined;
}
interface PhInfo {
  box?: { x: number; y: number; w: number; h: number };
  run?: RunDefaults;
  valign?: 'top' | 'center' | 'bottom';
}
interface Inherit {
  /** placeholder lookup by `${type}#${idx}` and by type. */
  ph: Record<string, PhInfo>;
  /** master txStyles by role -> level -> defaults. */
  txStyles: { title: RunDefaults[]; body: RunDefaults[]; other: RunDefaults[] };
  background?: ImpBackground;
  /** Non-placeholder design shapes from master + layout, painted behind slide content. */
  decorations: ImpShape[];
}

function fontFromLatin(latin: ONode | undefined, major: string, minor: string): string | undefined {
  const tf = oattr(latin, 'typeface');
  if (!tf) return undefined;
  if (tf === '+mj-lt') return major;
  if (tf === '+mn-lt') return minor;
  return tf;
}

function runDefaultsFromRPr(rPr: ONode | undefined, ctx: ColorCtx, major: string, minor: string): RunDefaults {
  if (!rPr) return {};
  const fi = fillInfo(rPr, ctx);
  const szRaw = oattr(rPr, 'sz');
  const rawFont = fontFromLatin(ochild(rPr, 'a:latin'), major, minor);
  const nf = rawFont ? normalizeFont(rawFont) : undefined;
  return {
    size: szRaw ? Number(szRaw) / 100 : undefined,
    font: nf?.family,
    weight: nf?.weight,
    color: fi.color,
    gradient: fi.gradient,
    bold: oattr(rPr, 'b') === '1' || undefined,
    italic: oattr(rPr, 'i') === '1' || nf?.italic || undefined,
  };
}

function anchorToValign(a: string | undefined): 'top' | 'center' | 'bottom' | undefined {
  if (a === 'ctr') return 'center';
  if (a === 'b') return 'bottom';
  if (a === 't') return 'top';
  return undefined;
}

function boxFromXfrm(xf: ONode | undefined): { x: number; y: number; w: number; h: number } | undefined {
  const off = ochild(xf, 'a:off');
  const ext = ochild(xf, 'a:ext');
  if (!off || !ext) return undefined;
  return {
    x: px(Number(oattr(off, 'x'))),
    y: px(Number(oattr(off, 'y'))),
    w: px(Number(oattr(ext, 'cx'))),
    h: px(Number(oattr(ext, 'cy'))),
  };
}

/** Field-wise merge of run defaults: defined fields in `b` (the higher-priority
 *  source, e.g. the layout) win, but `b`'s undefined fields keep `a`'s value. */
function mergeRunDefaults(a: RunDefaults | undefined, b: RunDefaults | undefined): RunDefaults | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: RunDefaults = { ...a };
  for (const k of Object.keys(b) as (keyof RunDefaults)[]) if (b[k] !== undefined) (out as any)[k] = b[k];
  return out;
}

function mergePhInfo(a: PhInfo | undefined, b: PhInfo): PhInfo {
  if (!a) return b;
  return { box: b.box ?? a.box, valign: b.valign ?? a.valign, run: mergeRunDefaults(a.run, b.run) };
}

/** Parse a slideLayout or slideMaster spTree for placeholder geometry + run defaults.
 *  Call master first, then layout — layout placeholders OVERRIDE the master per field
 *  (e.g. a dark layout recolours the title to bg1/white over the master's dark default). */
function indexPlaceholders(spTree: ONode | undefined, ctx: ColorCtx, major: string, minor: string, into: Record<string, PhInfo>) {
  for (const sp of ochildren(spTree, 'p:sp')) {
    const ph = odeep(ochild(sp, 'p:nvSpPr'), 'p:ph');
    if (!ph) continue;
    const type = oattr(ph, 'type') ?? 'body';
    const idx = oattr(ph, 'idx') ?? '';
    const spPr = ochild(sp, 'p:spPr');
    const box = boxFromXfrm(ochild(spPr, 'a:xfrm'));
    const bodyPr = odeep(ochild(sp, 'p:txBody'), 'a:bodyPr');
    const lvl1 = odeep(ochild(sp, 'p:txBody'), 'a:lvl1pPr');
    const defRPr = lvl1 ? ochild(lvl1, 'a:defRPr') : undefined;
    const bu = bulletOf(lvl1);
    const algn = oattr(lvl1, 'algn');
    let run = defRPr ? runDefaultsFromRPr(defRPr, ctx, major, minor) : undefined;
    if (bu !== undefined) run = { ...(run ?? {}), bullet: bu };
    if (algn) run = { ...(run ?? {}), align: algn };
    const info: PhInfo = {
      box,
      valign: anchorToValign(oattr(bodyPr, 'anchor')),
      run,
    };
    const keyFull = `${type}#${idx}`;
    // A layout placeholder without its own geometry (footer, slide number, date in most stock
    // themes, which use other idx values than the master) inherits the master's box by type.
    into[keyFull] = mergePhInfo(into[keyFull] ?? into[type], info);
    if (idx === '' || !into[type]) into[type] = mergePhInfo(into[type], info); // by-type fallback
  }
}

function txStylesFrom(masterRoot: ONode | undefined, ctx: ColorCtx, major: string, minor: string): Inherit['txStyles'] {
  const ts = odeep(masterRoot, 'p:txStyles');
  const role = (tag: string): RunDefaults[] => {
    const styleNode = ochild(ts, tag);
    const out: RunDefaults[] = [];
    for (let i = 1; i <= 9; i++) {
      const lvl = ochild(styleNode, `a:lvl${i}pPr`);
      const defRPr = lvl ? ochild(lvl, 'a:defRPr') : undefined;
      out[i - 1] = defRPr ? runDefaultsFromRPr(defRPr, ctx, major, minor) : {};
      const bu = bulletOf(lvl);
      if (bu !== undefined) out[i - 1].bullet = bu;
      const algn = oattr(lvl, 'algn');
      if (algn) out[i - 1].align = algn;
    }
    return out;
  };
  return { title: role('p:titleStyle'), body: role('p:bodyStyle'), other: role('p:otherStyle') };
}

function bgFrom(node: ONode | undefined, ctx: ColorCtx, mediaResolve: (embed: string | undefined) => string | undefined): ImpBackground | undefined {
  const bg = ochild(node, 'p:bg');
  if (!bg) return undefined;
  const bgPr = ochild(bg, 'p:bgPr');
  if (bgPr) {
    const fi = fillInfo(bgPr, ctx);
    if (fi.gradient) return { kind: 'gradient', gradient: fi.gradient };
    if (fi.color) return { kind: 'solid', color: fi.color };
    const blip = odeep(bgPr, 'a:blip');
    const src = mediaResolve(oattr(blip, 'r:embed'));
    if (src) return { kind: 'image', src };
  }
  // bgRef (scheme fill index) — approximate with the mapped scheme color.
  const bgRef = ochild(bg, 'p:bgRef');
  if (bgRef) {
    const col = colorFrom(bgRef, ctx);
    if (col) return { kind: 'solid', color: col };
  }
  return undefined;
}

// Merge consecutive runs whose every style-bearing field is identical. PowerPoint
// frequently splits a single styled phrase into many runs (spell-check spans, edit
// history); rendering each as its own inline box breaks cross-run kerning/ligatures,
// so the text width drifts from the original. Merging restores one flow box.
const RUN_STYLE_KEYS: (keyof ImpRun)[] = [
  'bold', 'italic', 'underline', 'strike', 'size', 'color', 'gradient', 'font', 'weight', 'spacing', 'caps', 'baseline', 'href',
];
function sameStyle(a: ImpRun, b: ImpRun): boolean {
  if (a.br || b.br) return false;
  return RUN_STYLE_KEYS.every((k) => a[k] === b[k]);
}
function mergeRuns(runs: ImpRun[]): void {
  for (let i = runs.length - 1; i > 0; i--) {
    if (!runs[i - 1].field && !runs[i].field && sameStyle(runs[i - 1], runs[i])) {
      runs[i - 1].text += runs[i].text;
      runs.splice(i, 1);
    }
  }
}

// ---------------------------------------------------------------------------
// Text body -> paragraphs (ordered: runs, breaks, fields interleaved).
// ---------------------------------------------------------------------------
function parseTxBody(
  txBody: ONode | undefined,
  ctx: ColorCtx,
  major: string,
  minor: string,
  def: RunDefaults | undefined,
  nonGoogle: Set<string>,
  fieldText: (type: string | undefined, cached: string) => string,
): ImpPara[] {
  if (!txBody) return [];
  const bodyPr = ochild(txBody, 'a:bodyPr');
  const na = ochild(bodyPr, 'a:normAutofit');
  const scale = na ? (Number(oattr(na, 'fontScale')) || 100000) / 100000 : 1;
  const paras: ImpPara[] = [];

  for (const p of ochildren(txBody, 'a:p')) {
    const pPr = ochild(p, 'a:pPr');
    const buChar = ochild(pPr, 'a:buChar');
    const buAuto = ochild(pPr, 'a:buAutoNum');
    const buNone = ochild(pPr, 'a:buNone');
    const lnSpcPct = odeep(ochild(pPr, 'a:lnSpc'), 'a:spcPct');
    const spcBef = odeep(ochild(pPr, 'a:spcBef'), 'a:spcPts');
    const spcAft = odeep(ochild(pPr, 'a:spcAft'), 'a:spcPts');
    const runs: ImpRun[] = [];

    for (const node of kids(p)) {
      const t = tagOf(node);
      if (t === 'a:br') {
        runs.push({ text: '', br: true });
        continue;
      }
      if (t !== 'a:r' && t !== 'a:fld') continue;
      const rPr = ochild(node, 'a:rPr');
      let text: string;
      let field: string | undefined;
      if (t === 'a:fld') {
        field = (oattr(node, 'type') ?? 'field').toLowerCase();
        text = fieldText(oattr(node, 'type'), otext(ochild(node, 'a:t')));
      } else {
        text = otext(ochild(node, 'a:t'));
      }
      if (text === '') continue;
      const fi = fillInfo(rPr, ctx);
      const szRaw = oattr(rPr, 'sz');
      const latinFont = fontFromLatin(ochild(rPr, 'a:latin'), major, minor);
      const nf = latinFont ? normalizeFont(latinFont) : undefined;
      const font = nf?.family ?? def?.font;
      const weight = nf ? nf.weight : def?.weight;
      if (font && !isGoogleFont(font)) nonGoogle.add(font);
      const spc = oattr(rPr, 'spc');
      const cap = oattr(rPr, 'cap');
      const baseline = Number(oattr(rPr, 'baseline') || 0);
      const href = ochild(rPr, 'a:hlinkClick') ? 'href' : undefined; // presence flag (target resolution omitted)
      const sizePx = szRaw ? Number(szRaw) / 100 : def?.size;
      runs.push({
        text,
        bold: oattr(rPr, 'b') === '1' || (szRaw ? undefined : def?.bold),
        italic: oattr(rPr, 'i') === '1' || nf?.italic || (szRaw ? undefined : def?.italic),
        underline: oattr(rPr, 'u') !== undefined && oattr(rPr, 'u') !== 'none',
        strike: oattr(rPr, 'strike') !== undefined && oattr(rPr, 'strike') !== 'noStrike',
        size: sizePx !== undefined ? Math.round(sizePx * scale * 10) / 10 : undefined,
        color: fi.color ?? def?.color,
        gradient: fi.gradient ?? def?.gradient,
        font,
        weight,
        spacing: spc ? Math.round((Number(spc) / 100) * 10) / 10 : undefined,
        caps: cap === 'all' ? 'all' : cap === 'small' ? 'small' : undefined,
        baseline: baseline > 0 ? 'sup' : baseline < 0 ? 'sub' : undefined,
        href,
        ...(field ? { field } : {}),
      });
    }
    if (!runs.length) continue;
    mergeRuns(runs);
    paras.push({
      runs,
      // Own bullet, else the inherited one (master body style / placeholder list style).
      bullet: buNone ? false : !!(buChar || buAuto) || !!def?.bullet,
      bulletChar: buChar ? oattr(buChar, 'char') : undefined,
      ordered: !!buAuto,
      level: Number(oattr(pPr, 'lvl')) || 0,
      align: oattr(pPr, 'algn') ?? def?.align,
      lineHeight: lnSpcPct ? Number(oattr(lnSpcPct, 'val')) / 100000 : undefined,
      spaceBefore: spcBef ? Math.round(Number(oattr(spcBef, 'val')) / 100) : undefined,
      spaceAfter: spcAft ? Math.round(Number(oattr(spcAft, 'val')) / 100) : undefined,
    });
  }
  return paras;
}

// Heuristic: which families Google Fonts can serve. Anything else -> system provider.
const GOOGLE_FONTS = new Set(
  [
    'Inter', 'Roboto', 'Open Sans', 'Lato', 'Montserrat', 'Poppins', 'Raleway', 'Nunito', 'Nunito Sans',
    'Work Sans', 'Source Sans Pro', 'Source Sans 3', 'Source Serif 4', 'Merriweather', 'Playfair Display',
    'Oswald', 'Rubik', 'Mulish', 'Manrope', 'DM Sans', 'DM Serif Display', 'Space Grotesk', 'Karla',
    'Fira Sans', 'Fira Code', 'JetBrains Mono', 'IBM Plex Sans', 'IBM Plex Mono', 'IBM Plex Serif',
    'Quicksand', 'Josefin Sans', 'Barlow', 'Cabin', 'PT Sans', 'PT Serif', 'Noto Sans', 'Noto Serif',
    'Archivo', 'Libre Franklin', 'Libre Baskerville', 'Bitter', 'Crimson Text', 'EB Garamond', 'Lora',
    'Hind', 'Titillium Web', 'Heebo', 'Assistant', 'Exo 2', 'Teko', 'Anton', 'Bebas Neue',
  ].map((f) => f.toLowerCase()),
);
function isGoogleFont(family: string): boolean {
  return GOOGLE_FONTS.has(family.trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Font-family normalization. PowerPoint stores weight/style variants as part of
// the family name ("Open Sans Extrabold", "Lato Black", "Open Sans Light"). The
// web has no such families — the browser falls back to system-ui and every glyph
// gets the wrong width, which is the single biggest source of text drift. Peel the
// trailing weight/style words to a real base family + a numeric weight so the
// actual web font loads and renders at the intended weight.
// ---------------------------------------------------------------------------
const WEIGHT_SUFFIX =
  /[\s-]+(thin|hairline|extra[\s-]?light|ultra[\s-]?light|semi[\s-]?light|light|regular|normal|book|medium|semi[\s-]?bold|demi[\s-]?bold|extra[\s-]?bold|ultra[\s-]?bold|bold|extra[\s-]?black|ultra[\s-]?black|black|heavy)$/i;
const WEIGHT_MAP: Record<string, number> = {
  thin: 100, hairline: 100, extralight: 200, ultralight: 200, semilight: 350, light: 300,
  regular: 400, normal: 400, book: 400, medium: 500, semibold: 600, demibold: 600,
  bold: 700, extrabold: 800, ultrabold: 800, black: 900, heavy: 900, extrablack: 950, ultrablack: 950,
};
export interface NormFont {
  family: string;
  weight?: number;
  italic?: boolean;
}
const normCache = new Map<string, NormFont>();
export function normalizeFont(raw: string): NormFont {
  const key = raw.trim();
  const hit = normCache.get(key);
  if (hit) return hit;
  let family = key;
  let weight: number | undefined;
  let italic: boolean | undefined;
  // Don't decompose a name the web already serves verbatim (e.g. "Archivo Black",
  // "DM Serif Display", "Bebas Neue") — those are real, distinct families.
  if (!isGoogleFont(family)) {
    // Peel a trailing italic/oblique word, then any number of weight words.
    const it = family.match(/[\s-]+(italic|oblique)$/i);
    if (it) { italic = true; family = family.slice(0, it.index).trim(); }
    let m: RegExpMatchArray | null;
    while ((m = family.match(WEIGHT_SUFFIX))) {
      const word = m[1].toLowerCase().replace(/[\s-]/g, '');
      weight = WEIGHT_MAP[word] ?? weight;
      family = family.slice(0, m.index).trim();
      if (!family) { family = key; break; } // never strip to nothing
    }
  }
  const out: NormFont = { family: family || key, weight, italic };
  normCache.set(key, out);
  return out;
}

// ---------------------------------------------------------------------------
// Geometry helpers operating under a transform context.
// ---------------------------------------------------------------------------
function composedBox(off: ONode, ext: ONode, T: Xform): { x: number; y: number; w: number; h: number } {
  const ox = Number(oattr(off, 'x'));
  const oy = Number(oattr(off, 'y'));
  const ex = Number(oattr(ext, 'cx'));
  const ey = Number(oattr(ext, 'cy'));
  const f = (emu: number) => Math.round((emu / EMU_PER_PX) * 10) / 10; // 0.1px precision
  return {
    x: f(T.ax + ox * T.bx),
    y: f(T.ay + oy * T.by),
    w: f(ex * T.bx),
    h: f(ey * T.by),
  };
}

/** Composed box from an a:xfrm node, or undefined if it lacks off/ext. */
function composedBoxOf(xf: ONode | undefined, T: Xform): { x: number; y: number; w: number; h: number } | undefined {
  const off = ochild(xf, 'a:off');
  const ext = ochild(xf, 'a:ext');
  if (!off || !ext) return undefined;
  return composedBox(off, ext, T);
}

function composeGroup(T: Xform, grpXfrm: ONode): Xform {
  const off = ochild(grpXfrm, 'a:off')!;
  const ext = ochild(grpXfrm, 'a:ext')!;
  const chOff = ochild(grpXfrm, 'a:chOff') ?? off;
  const chExt = ochild(grpXfrm, 'a:chExt') ?? ext;
  const offX = Number(oattr(off, 'x'));
  const offY = Number(oattr(off, 'y'));
  const sx = Number(oattr(ext, 'cx')) / (Number(oattr(chExt, 'cx')) || 1);
  const sy = Number(oattr(ext, 'cy')) / (Number(oattr(chExt, 'cy')) || 1);
  const aPrimeX = offX - Number(oattr(chOff, 'x')) * sx;
  const aPrimeY = offY - Number(oattr(chOff, 'y')) * sy;
  const rotDeg = Number(oattr(grpXfrm, 'rot') || 0) / 60000;
  return {
    ax: T.ax + aPrimeX * T.bx,
    bx: sx * T.bx,
    ay: T.ay + aPrimeY * T.by,
    by: sy * T.by,
    rot: T.rot + rotDeg,
    flipH: T.flipH !== (oattr(grpXfrm, 'flipH') === '1'),
    flipV: T.flipV !== (oattr(grpXfrm, 'flipV') === '1'),
  };
}

// ---------------------------------------------------------------------------
// Recursive shape-tree traversal — paint order preserved.
// ---------------------------------------------------------------------------
interface WalkCtx {
  color: ColorCtx;
  major: string;
  minor: string;
  inherit: Inherit;
  resolveMedia: (embed: string | undefined) => string | undefined;
  /** Resolve an r:embed/r:id to its raw ppt/media/* zip path — no "used" side effect (unlike
   *  resolveMedia). Lets a dropped subtree (rasterized group/graphicFrame/custom shape) attribute
   *  the media it contains to a reason without marking it individually placed. */
  mediaPathFor: (embed: string | undefined) => string | undefined;
  /** Record why a media file could not be individually placed (best-effort; first reason wins). */
  markUnplaced: (mediaPath: string, reason: string) => void;
  nonGoogle: Set<string>;
  fieldText: (type: string | undefined, cached: string) => string;
  warnings: string[];
  /** When walking a layout/master, skip placeholder shapes (the slide fills those). */
  skipPlaceholders?: boolean;
  /** No rasterizer will run (reconstruct): draw custom geometry / connectors as SVG and walk
   *  into complex groups instead of emitting raster requests that would end up as gaps. */
  vector?: boolean;
  /** SmartArt: the pre-drawn shape tree PowerPoint stores with each diagram (ppt/diagrams/
   *  drawingN.xml), keyed by the frame's r:dm id, with `dsp:` tags renamed to `p:`. */
  diagrams?: Record<string, ONode>;
  /** Native charts: the parsed chart part (ppt/charts/chartN.xml) by the frame's r:id. */
  charts?: Record<string, ONode>;
}

/** Cached values of a c:cat / c:val / c:tx reference (strCache or numCache), by point index. */
function cacheValues(ref: ONode | undefined): string[] {
  const cache = odeep(ref, 'c:strCache') ?? odeep(ref, 'c:numCache') ?? odeep(ref, 'c:multiLvlStrCache');
  const out: string[] = [];
  for (const pt of ochildren(cache, 'c:pt')) out[Number(oattr(pt, 'idx')) || 0] = otext(ochild(pt, 'c:v'));
  if (!out.length) for (const v of oall(ref, 'c:v')) out.push(otext(v)); // c:tx with a literal c:v
  return Array.from(out, (v) => v ?? '');
}

/** A native PowerPoint chart (bar/column/line/area/pie/doughnut/scatter) -> ECharts option from
 *  the data PowerPoint caches in the chart part; undefined for chart types we don't map. */
function chartOption(chartRoot: ONode, cctx: ColorCtx): Record<string, unknown> | undefined {
  const plot = odeep(chartRoot, 'c:plotArea');
  if (!plot) return undefined;
  const title = otext(odeep(odeep(chartRoot, 'c:title'), 'c:rich')).trim() || undefined;
  const series: Record<string, unknown>[] = [];
  let cats: string[] = [];
  let horizontal = false;
  let pie = false;
  const num = (v: string) => (v === '' || isNaN(Number(v)) ? null : Number(v));
  for (const group of kids(plot)) {
    const t = tagOf(group);
    const kind = ({ 'c:barChart': 'bar', 'c:bar3DChart': 'bar', 'c:lineChart': 'line', 'c:line3DChart': 'line', 'c:areaChart': 'area',
      'c:pieChart': 'pie', 'c:pie3DChart': 'pie', 'c:doughnutChart': 'doughnut', 'c:scatterChart': 'scatter' } as Record<string, string>)[t];
    if (!kind) continue;
    if (kind === 'bar' && oattr(ochild(group, 'c:barDir'), 'val') === 'bar') horizontal = true;
    const grouping = oattr(ochild(group, 'c:grouping'), 'val');
    const stacked = grouping === 'stacked' || grouping === 'percentStacked';
    for (const ser of ochildren(group, 'c:ser')) {
      const name = cacheValues(ochild(ser, 'c:tx'))[0] || undefined;
      const color = solidFill(ochild(ser, 'c:spPr'), cctx) ?? colorFrom(ochild(ochild(ochild(ser, 'c:spPr'), 'a:ln'), 'a:solidFill'), cctx);
      if (kind === 'scatter') {
        const xs = cacheValues(ochild(ser, 'c:xVal')).map(num);
        const ys = cacheValues(ochild(ser, 'c:yVal')).map(num);
        series.push({ type: 'scatter', name, data: ys.map((y, i) => [xs[i], y]), ...(color ? { itemStyle: { color } } : {}) });
        continue;
      }
      const c = cacheValues(ochild(ser, 'c:cat'));
      if (c.length > cats.length) cats = c;
      const vals = cacheValues(ochild(ser, 'c:val')).map(num);
      if (kind === 'pie' || kind === 'doughnut') {
        pie = true;
        // per-point colours (c:dPt) — a pie slice is coloured one by one
        const ptColor: Record<number, string> = {};
        for (const dpt of ochildren(ser, 'c:dPt')) {
          const col = solidFill(ochild(dpt, 'c:spPr'), cctx);
          if (col) ptColor[Number(oattr(ochild(dpt, 'c:idx'), 'val')) || 0] = col;
        }
        series.push({
          type: 'pie', name, ...(kind === 'doughnut' ? { radius: ['45%', '70%'] } : {}),
          data: vals.map((v, i) => ({ name: c[i] ?? String(i + 1), value: v, ...(ptColor[i] ? { itemStyle: { color: ptColor[i] } } : {}) })),
        });
        continue;
      }
      series.push({
        type: kind === 'area' ? 'line' : kind, name, data: vals,
        ...(kind === 'area' ? { areaStyle: {} } : {}),
        ...(stacked ? { stack: 'total' } : {}),
        ...(color ? { itemStyle: { color }, ...(kind !== 'bar' ? { lineStyle: { color } } : {}) } : {}),
      });
    }
  }
  if (!series.length) return undefined;
  const opt: Record<string, unknown> = {};
  if (title) opt.title = { text: title };
  if (series.length > 1 || pie) opt.legend = {};
  if (!pie) {
    const scatter = series.every((x) => x.type === 'scatter');
    const catAxis = { type: 'category', data: cats };
    const valAxis = { type: 'value' };
    opt.xAxis = scatter ? valAxis : horizontal ? valAxis : catAxis;
    opt.yAxis = scatter ? valAxis : horizontal ? catAxis : valAxis;
  }
  opt.series = series;
  return opt;
}

/** Every descendant node with this tag (document order). */
function oall(n: ONode | undefined, tag: string, out: ONode[] = []): ONode[] {
  for (const c of kids(n)) {
    if (tagOf(c) === tag) out.push(c);
    oall(c, tag, out);
  }
  return out;
}

/** Rename `dsp:` (diagram drawing) tags to their `p:` twins so the slide walker reads them. */
function dspToP(n: ONode): ONode {
  const t = tagOf(n);
  const nt = t.startsWith('dsp:') ? 'p:' + t.slice(4) : t;
  const out: ONode = { [nt]: Array.isArray(n[t]) ? (n[t] as ONode[]).map(dspToP) : n[t] };
  if (n[':@']) out[':@'] = n[':@'];
  return out;
}

/** Recursively collect every r:embed / r:id referenced anywhere in a subtree — used to attribute
 *  media inside a dropped subtree (rasterized group/graphicFrame/custom shape) to a reason, even
 *  though the subtree isn't walked shape-by-shape. */
function collectEmbedIds(node: ONode, out: Set<string>): void {
  const embed = oattr(node, 'r:embed');
  if (embed) out.add(embed);
  const link = oattr(node, 'r:link');
  if (link) out.add(link);
  for (const c of kids(node)) collectEmbedIds(c, out);
}

/** Tag every media file referenced inside a dropped subtree with `reason` (e.g. a complex group
 *  about to be emitted as a single raster shape) so the asset manifest can explain why it wasn't
 *  individually placed. */
function markGroupMedia(node: ONode, ctx: WalkCtx, reason: string): void {
  const embeds = new Set<string>();
  collectEmbedIds(node, embeds);
  for (const embed of embeds) {
    const mediaPath = ctx.mediaPathFor(embed);
    if (mediaPath) ctx.markUnplaced(mediaPath, reason);
  }
}

/** Human-readable phrase for an unplaced-media reason token — used in the per-file warning. */
function reasonLabel(reason: string): string {
  return (
    {
      'complex-group': 'inside complex group',
      'rotated-group': 'inside rotated group',
      'graphic-frame': 'inside chart/SmartArt/embedded object',
      'custom-geometry': 'inside custom-geometry shape',
      connector: 'inside connector shape',
      'shape-skipped': 'shape had no resolvable geometry',
      'missing-rel': 'relationship target could not be resolved',
      orphaned: 'not referenced by any slide',
    }[reason] ?? reason
  );
}

function insetsOf(bodyPr: ONode | undefined): { l: number; t: number; r: number; b: number } | undefined {
  if (!bodyPr) return undefined;
  const has = ['lIns', 'tIns', 'rIns', 'bIns'].some((a) => oattr(bodyPr, a) !== undefined);
  if (!has) return undefined;
  const v = (a: string, d: number) => (oattr(bodyPr, a) !== undefined ? px(Number(oattr(bodyPr, a))) : d);
  return { l: v('lIns', 7), t: v('tIns', 4), r: v('rIns', 7), b: v('bIns', 4) };
}

function rolePh(ph: string | undefined): 'title' | 'body' | 'other' {
  if (ph === 'title' || ph === 'ctrTitle') return 'title';
  if (ph === 'body' || ph === 'subTitle') return 'body';
  return 'other';
}

function walkTree(node: ONode, T: Xform, ctx: WalkCtx, out: ImpShape[]) {
  for (const ch of kids(node)) {
    const t = tagOf(ch);
    if (t === 'p:sp') handleSp(ch, T, ctx, out);
    else if (t === 'p:pic') handlePic(ch, T, ctx, out);
    else if (t === 'p:cxnSp') handleCxn(ch, T, ctx, out);
    else if (t === 'p:graphicFrame') handleGraphicFrame(ch, T, ctx, out);
    else if (t === 'p:grpSp') handleGroup(ch, T, ctx, out);
  }
}

function cNvName(nv: ONode | undefined): { name?: string; id?: string } {
  const cNvPr = odeep(nv, 'p:cNvPr');
  return { name: oattr(cNvPr, 'name'), id: oattr(cNvPr, 'id') };
}

/** Collect every `${type}#${idx}` placeholder key actually present as a shape (sp/pic/
 *  graphicFrame/cxnSp, recursing into groups) in this spTree — used to tell an unfilled
 *  layout/master placeholder (e.g. an empty picture drop zone) from one the slide fills. */
function collectPhKeys(node: ONode | undefined, into: Set<string>): void {
  for (const c of kids(node)) {
    const t = tagOf(c);
    const nvTag =
      t === 'p:pic' ? 'p:nvPicPr' : t === 'p:graphicFrame' ? 'p:nvGraphicFramePr' : t === 'p:cxnSp' ? 'p:nvCxnSpPr' : t === 'p:sp' ? 'p:nvSpPr' : undefined;
    if (nvTag) {
      const ph = odeep(ochild(c, nvTag), 'p:ph');
      if (ph) into.add(`${oattr(ph, 'type') ?? 'body'}#${oattr(ph, 'idx') ?? ''}`);
    }
    if (t === 'p:grpSp') collectPhKeys(c, into);
  }
}

function handleSp(sp: ONode, T: Xform, ctx: WalkCtx, out: ImpShape[]) {
  const nv = ochild(sp, 'p:nvSpPr');
  const ph = odeep(nv, 'p:ph');
  const phType = ph ? oattr(ph, 'type') ?? 'body' : undefined;
  const phIdx = ph ? oattr(ph, 'idx') ?? '' : undefined;
  if (ctx.skipPlaceholders && ph) return; // layout/master placeholders are filled by the slide
  const { name, id } = cNvName(nv);
  const spPr = ochild(sp, 'p:spPr');
  const xf = ochild(spPr, 'a:xfrm');

  // Geometry: explicit, else inherited from placeholder.
  let box = composedBoxOf(xf, T);
  const inh = phType ? ctx.inherit.ph[`${phType}#${phIdx}`] ?? ctx.inherit.ph[phType] : undefined;
  if (!box && inh?.box) box = inh.box;
  if (!box) {
    // Last resort: skip but warn (truly geometry-less, e.g. an off-slide placeholder). This
    // shape IS referenced by the slide — attribute any media inside it accurately instead of
    // letting it fall through to the default "orphaned" reason once dropped.
    markGroupMedia(sp, ctx, 'shape-skipped');
    const probe = parseTxBody(ochild(sp, 'p:txBody'), ctx.color, ctx.major, ctx.minor, undefined, ctx.nonGoogle, ctx.fieldText);
    if (probe.length) ctx.warnings.push(`Skipped a ${phType ?? 'text'} shape with no resolvable geometry.`);
    return;
  }

  const rot = (xf ? Number(oattr(xf, 'rot') || 0) / 60000 : 0) + T.rot;
  const flipH = (oattr(xf, 'flipH') === '1') !== T.flipH;
  const flipV = (oattr(xf, 'flipV') === '1') !== T.flipV;

  // Custom geometry: SVG when no rasterizer will run (and the path is parseable), else raster.
  const prst = oattr(ochild(spPr, 'a:prstGeom'), 'prst');
  const custGeom = ochild(spPr, 'a:custGeom');
  const custPaths = custGeom && ctx.vector ? custGeomPaths(custGeom, ochild(xf, 'a:ext')) : undefined;
  if (custGeom && !custPaths) {
    markGroupMedia(sp, ctx, 'custom-geometry');
    out.push({ kind: 'raster', ...box, rotation: rot || undefined, name, id, rasterReq: { name, id, reason: 'custom-geometry' } });
    return;
  }

  // Run defaults, lowest→highest priority: master txStyles < inherited placeholder
  // (layout over master) < the shape's own lstStyle defRPr. mergeRunDefaults keeps a
  // lower layer's value where the higher layer leaves a field undefined (so e.g. a
  // placeholder that only recolours doesn't wipe the inherited size).
  const role = rolePh(phType);
  let def: RunDefaults = mergeRunDefaults(ctx.inherit.txStyles[role]?.[0], inh?.run) ?? {};
  // The shape's own list style: level 1 (a:lvl1pPr), not the a:defPPr that often comes first
  // and carries only a language tag; its alignment and bullet count too.
  const lst = ochild(ochild(sp, 'p:txBody'), 'a:lstStyle');
  const lvl1 = ochild(lst, 'a:lvl1pPr');
  const lstDefRPr = ochild(lvl1, 'a:defRPr') ?? odeep(lst, 'a:defRPr');
  if (lstDefRPr) def = mergeRunDefaults(def, runDefaultsFromRPr(lstDefRPr, ctx.color, ctx.major, ctx.minor)) ?? def;
  const lstAlign = oattr(lvl1, 'algn');
  const lstBullet = bulletOf(lvl1);
  if (lstAlign || lstBullet !== undefined) def = { ...def, ...(lstAlign ? { align: lstAlign } : {}), ...(lstBullet !== undefined ? { bullet: lstBullet } : {}) };
  const paras = parseTxBody(ochild(sp, 'p:txBody'), ctx.color, ctx.major, ctx.minor, def, ctx.nonGoogle, ctx.fieldText);
  const bodyPr = odeep(ochild(sp, 'p:txBody'), 'a:bodyPr');
  const valign = anchorToValign(oattr(bodyPr, 'anchor')) ?? inh?.valign;
  const fi = fillInfo(spPr, ctx.color);
  let fillColor = fi.gradient ?? fi.color;
  let stroke = strokeOf(spPr, ctx.color);
  // <a:grpFill/>: the shape takes its enclosing group's fill (and NOT its theme style colour).
  const grpFill = ochild(spPr, 'a:grpFill') !== undefined;
  if (!fillColor && grpFill) fillColor = T.grpFill;

  // Fall back to the shape's theme style references (p:style/fillRef,lnRef) when the
  // shape has no direct fill/line — idx "0" means none. Many template shapes (cards,
  // pills) are coloured this way; without it they reconstruct as empty boxes.
  const styleNode = ochild(sp, 'p:style');
  if (!fillColor && !grpFill && styleNode && !ochild(spPr, 'a:noFill')) {
    const fillRef = ochild(styleNode, 'a:fillRef');
    if (fillRef && oattr(fillRef, 'idx') && oattr(fillRef, 'idx') !== '0') fillColor = colorFrom(fillRef, ctx.color);
  }
  if (!stroke && styleNode && !ochild(ochild(spPr, 'a:ln'), 'a:noFill')) {
    const lnRef = ochild(styleNode, 'a:lnRef');
    if (lnRef && oattr(lnRef, 'idx') && oattr(lnRef, 'idx') !== '0') {
      const lc = colorFrom(lnRef, ctx.color);
      if (lc) stroke = { color: lc, width: 1 };
    }
  }
  const ellipse = prst === 'ellipse' || prst === 'flowChartConnector';
  const adj = presetAdjust(spPr);
  const radius =
    prst === 'roundRect' ? Math.round(Math.min(box.w, box.h) * Math.min(0.5, (adj.adj ?? 16667) / 100000))
    : prst === 'flowChartTerminator' ? Math.round(Math.min(box.w, box.h) / 2)
    : undefined;

  // Outline shapes CSS can't draw (freeforms, arrows, chevrons, …) -> inline SVG behind any text.
  const paths = custPaths ?? (prst ? presetPaths(prst, box.w, box.h, adj) : undefined);
  if (paths && (fillColor || stroke)) {
    const svg = svgFromPaths(paths, box.w, box.h, { fill: fillColor, stroke });
    if (svg) {
      out.push({ kind: 'svg', ...box, name, id, svg, rotation: rot || undefined, flipH: flipH || undefined, flipV: flipV || undefined });
      fillColor = undefined;
      stroke = undefined;
    }
  }

  // SmartArt drawings place the text in its own rectangle (dsp:txXfrm, renamed p:txXfrm).
  const txBox = composedBoxOf(ochild(sp, 'p:txXfrm'), T);
  if (paras.length && txBox && (fillColor || stroke)) {
    out.push({ kind: 'rect', ...box, name, id, fill: fillColor, stroke, rotation: rot || undefined, radius, ellipse: ellipse || undefined });
    fillColor = undefined;
    stroke = undefined;
  }
  if (paras.length) {
    out.push({
      kind: 'text',
      ...(txBox ?? box),
      ph: phType,
      name,
      id,
      paras,
      valign,
      insets: insetsOf(bodyPr),
      rotation: rot || undefined,
      flipH: flipH || undefined,
      flipV: flipV || undefined,
      // A text box can also carry a fill (e.g. a chip/pill behind the text).
      fill: fillColor,
      stroke,
      radius,
      ellipse: ellipse || undefined,
    });
  } else if (fillColor || stroke) {
    out.push({ kind: 'rect', ...box, name, id, fill: fillColor, stroke, rotation: rot || undefined, radius, ellipse: ellipse || undefined });
  }
  // else: an unfilled, textless shape — nothing to render.
}

/** a:avLst guide values (`<a:gd name="adj" fmla="val 30000"/>`) by name. */
function presetAdjust(spPr: ONode | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const gd of ochildren(ochild(ochild(spPr, 'a:prstGeom'), 'a:avLst'), 'a:gd')) {
    const m = (oattr(gd, 'fmla') ?? '').match(/^val\s+(-?\d+)/);
    const n = oattr(gd, 'name');
    if (m && n) out[n] = Number(m[1]);
  }
  return out;
}

/** Outline width of a:ln in px (DrawingML default 0.75pt = 1px). */
function lineWidth(spPr: ONode | undefined): number {
  const w = oattr(ochild(spPr, 'a:ln'), 'w');
  return w ? Math.max(1, Math.round(px(Number(w)) * 10) / 10) : 1;
}

/** a:custGeom -> path list, or undefined when a point uses a guide formula we can't evaluate
 *  (then the caller falls back to a raster request). Literal coordinates and `val N` guides
 *  cover what PowerPoint writes for freeforms and imported vector icons. */
function custGeomPaths(custGeom: ONode, ext: ONode | undefined): GeomPath[] | undefined {
  const guides: Record<string, number> = {};
  for (const gd of [...ochildren(ochild(custGeom, 'a:avLst'), 'a:gd'), ...ochildren(ochild(custGeom, 'a:gdLst'), 'a:gd')]) {
    const m = (oattr(gd, 'fmla') ?? '').match(/^val\s+(-?[\d.]+)$/);
    const n = oattr(gd, 'name');
    if (m && n) guides[n] = Number(m[1]);
  }
  let bad = false;
  const num = (v: string | undefined): number => {
    if (v === undefined) return 0;
    if (/^-?[\d.]+$/.test(v)) return Number(v);
    if (v in guides) return guides[v];
    bad = true;
    return 0;
  };
  const pt = (n: ONode | undefined): [number, number] => [num(oattr(n, 'x')), num(oattr(n, 'y'))];
  const paths: GeomPath[] = [];
  for (const path of ochildren(ochild(custGeom, 'a:pathLst'), 'a:path')) {
    const cmds: PathCmd[] = [];
    for (const c of kids(path)) {
      const t = tagOf(c);
      const pts = ochildren(c, 'a:pt');
      if (t === 'a:moveTo') cmds.push({ op: 'M', pts: pt(pts[0]) });
      else if (t === 'a:lnTo') cmds.push({ op: 'L', pts: pt(pts[0]) });
      else if (t === 'a:cubicBezTo' && pts.length === 3) cmds.push({ op: 'C', pts: [...pt(pts[0]), ...pt(pts[1]), ...pt(pts[2])] });
      else if (t === 'a:quadBezTo' && pts.length === 2) cmds.push({ op: 'Q', pts: [...pt(pts[0]), ...pt(pts[1])] });
      else if (t === 'a:arcTo')
        cmds.push({ op: 'A', wR: num(oattr(c, 'wR')), hR: num(oattr(c, 'hR')), stAng: num(oattr(c, 'stAng')) / 60000, swAng: num(oattr(c, 'swAng')) / 60000 });
      else if (t === 'a:close') cmds.push({ op: 'Z' });
    }
    if (!cmds.length) continue;
    paths.push({
      // No w/h: coordinates are in the shape's own EMU extent.
      w: num(oattr(path, 'w')) || Number(oattr(ext, 'cx')) || 0,
      h: num(oattr(path, 'h')) || Number(oattr(ext, 'cy')) || 0,
      fill: oattr(path, 'fill') !== 'none',
      stroke: oattr(path, 'stroke') !== '0' && oattr(path, 'stroke') !== 'false',
      cmds,
    });
  }
  return bad || !paths.length ? undefined : paths;
}

/** a:srcRect l/t/r/b -> fractions (0..1) of the source image, or undefined when the
 *  element is absent or all four insets are zero (no crop -> byte-identical import). */
function cropFromBlipFill(blipFill: ONode | undefined): { l: number; t: number; r: number; b: number } | undefined {
  const rect = ochild(blipFill, 'a:srcRect');
  if (!rect) return undefined;
  const l = Number(oattr(rect, 'l') ?? 0) / 100000;
  const t = Number(oattr(rect, 't') ?? 0) / 100000;
  const r = Number(oattr(rect, 'r') ?? 0) / 100000;
  const b = Number(oattr(rect, 'b') ?? 0) / 100000;
  if (!l && !t && !r && !b) return undefined;
  // Degenerate/invalid insets (visible extent <= 0) can't be reproduced by scaling — skip
  // the crop rather than emit a garbage transform; the image imports uncropped instead.
  if (1 - l - r <= 0 || 1 - t - b <= 0) return undefined;
  return { l, t, r, b };
}

function handlePic(pic: ONode, T: Xform, ctx: WalkCtx, out: ImpShape[]) {
  const spPr = ochild(pic, 'p:spPr');
  const xf = ochild(spPr, 'a:xfrm');
  let box = composedBoxOf(xf, T);
  // A picture placeholder (<p:ph type="pic"/>) usually carries no xfrm: its box is the
  // layout's (or master's) placeholder box, exactly as for p:sp placeholders.
  const ph = odeep(ochild(pic, 'p:nvPicPr'), 'p:ph');
  if (ph && ctx.skipPlaceholders) return;
  if (!box && ph) {
    const t = oattr(ph, 'type') ?? 'body';
    const k = `${t}#${oattr(ph, 'idx') ?? ''}`;
    box = (ctx.inherit.ph[k] ?? ctx.inherit.ph[`body#${oattr(ph, 'idx') ?? ''}`] ?? ctx.inherit.ph[t])?.box;
  }
  const blipFill = ochild(pic, 'p:blipFill');
  const blip = odeep(blipFill, 'a:blip');
  const embed = oattr(blip, 'r:embed');
  if (!box) {
    // No resolvable geometry, but this picture IS referenced by the slide — mark accurately
    // rather than letting the dropped media default to "orphaned".
    if (embed) markGroupMedia(pic, ctx, 'shape-skipped');
    return;
  }
  const src = ctx.resolveMedia(embed);
  if (!src) {
    // r:embed is present but the relationship target could not be resolved.
    if (embed) {
      const mediaPath = ctx.mediaPathFor(embed);
      if (mediaPath) ctx.markUnplaced(mediaPath, 'missing-rel');
    }
    return;
  }
  const { name, id } = cNvName(ochild(pic, 'p:nvPicPr'));
  const rot = (xf ? Number(oattr(xf, 'rot') || 0) / 60000 : 0) + T.rot;
  const crop = cropFromBlipFill(blipFill);
  out.push({ kind: 'image', ...box, src, name, id, rotation: rot || undefined, crop });
}

function handleCxn(cxn: ONode, T: Xform, ctx: WalkCtx, out: ImpShape[]) {
  // Connector: render a straight one as a thin rotated rect; otherwise rasterize.
  const spPr = ochild(cxn, 'p:spPr');
  const xf = ochild(spPr, 'a:xfrm');
  const box = composedBoxOf(xf, T);
  if (!box) return;
  const { name, id } = cNvName(ochild(cxn, 'p:nvCxnSpPr'));
  const prst = oattr(ochild(spPr, 'a:prstGeom'), 'prst');
  const lnColor = colorFrom(ochild(ochild(spPr, 'a:ln'), 'a:solidFill'), ctx.color);
  if (prst === 'straightConnector1' || prst === 'line') {
    // Thin rect spanning the bounding box diagonal is overkill; for axis-aligned
    // straight connectors the bbox is the line. Good enough for most diagrams.
    const lw = lineWidth(spPr);
    if (box.w > lw * 2 && box.h > lw * 2) {
      // A diagonal line: draw it, not its bounding box (the flip picks the diagonal).
      const fh = (oattr(xf, 'flipH') === '1') !== T.flipH;
      const fv = (oattr(xf, 'flipV') === '1') !== T.flipV;
      const w = Math.round(box.w * 100) / 100, h = Math.round(box.h * 100) / 100;
      const svg =
        `<svg class="sl-geom" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" ` +
        `style="display:block;width:100%;height:100%;overflow:visible"><path d="M${fh ? w : 0} ${fv ? h : 0}L${fh ? 0 : w} ${fv ? 0 : h}" fill="none" ` +
        `stroke="${lnColor ?? '#888'}" stroke-width="${Math.round(lw * 100) / 100}" vector-effect="non-scaling-stroke"/></svg>`;
      out.push({ kind: 'svg', ...box, name, id, svg, rotation: T.rot || undefined });
      return;
    }
    const line = { ...box, w: Math.max(box.w, lw), h: Math.max(box.h, lw) };
    if (box.h < lw) line.y = box.y - lw / 2;
    if (box.w < lw) line.x = box.x - lw / 2;
    out.push({ kind: 'rect', ...line, name, id, fill: lnColor ?? '#888', rotation: T.rot || undefined });
  } else {
    const paths = ctx.vector && prst ? connectorPaths(prst, box.w, box.h) : undefined;
    const svg = paths && svgFromPaths(paths, box.w, box.h, { stroke: { color: lnColor ?? '#888', width: lineWidth(spPr) } });
    if (svg) {
      const xf2 = ochild(spPr, 'a:xfrm');
      out.push({
        kind: 'svg', ...box, name, id, svg,
        rotation: (xf2 ? Number(oattr(xf2, 'rot') || 0) / 60000 : 0) + T.rot || undefined,
        flipH: ((oattr(xf2, 'flipH') === '1') !== T.flipH) || undefined,
        flipV: ((oattr(xf2, 'flipV') === '1') !== T.flipV) || undefined,
      });
      return;
    }
    markGroupMedia(cxn, ctx, 'connector');
    out.push({ kind: 'raster', ...box, name, id, rasterReq: { name, id, reason: 'connector' } });
  }
}

function handleGraphicFrame(gf: ONode, T: Xform, ctx: WalkCtx, out: ImpShape[]) {
  const xfrm = odeep(gf, 'p:xfrm') ?? odeep(gf, 'a:xfrm');
  const box = composedBoxOf(xfrm, T);
  const { name, id } = cNvName(ochild(gf, 'p:nvGraphicFramePr'));
  const tbl = odeep(gf, 'a:tbl');
  if (tbl && box) {
    const table = parseTable(tbl, ctx);
    if (table) {
      out.push({ kind: 'table', ...box, name, id, table });
      return;
    }
  }
  // SmartArt: walk PowerPoint's own pre-drawn shapes (coordinates relative to the frame).
  const dm = oattr(odeep(gf, 'dgm:relIds'), 'r:dm');
  const drawing = dm ? ctx.diagrams?.[dm] : undefined;
  if (drawing && box) {
    const off = ochild(xfrm, 'a:off');
    const tx = Number(oattr(off, 'x')) || 0, ty = Number(oattr(off, 'y')) || 0;
    walkTree(drawing, { ...T, ax: T.ax + tx * T.bx, ay: T.ay + ty * T.by }, ctx, out);
    return;
  }
  // Native chart: rebuild it as an editable chart from the data PowerPoint caches.
  const chartRid = oattr(odeep(gf, 'c:chart'), 'r:id');
  const chartRoot = chartRid ? ctx.charts?.[chartRid] : undefined;
  const option = chartRoot && box ? chartOption(chartRoot, ctx.color) : undefined;
  if (option && box) {
    out.push({ kind: 'chart', ...box, name, id, chart: option });
    return;
  }
  // Charts, SmartArt (dgm), OLE -> rasterize. Any media referenced inside (chart background
  // fills, SmartArt picture nodes, an OLE object's preview image) never gets an individual
  // shape, so attribute it to the frame instead of leaving it unaccounted-for.
  if (box) {
    markGroupMedia(gf, ctx, 'graphic-frame');
    out.push({ kind: 'raster', ...box, name, id, rasterReq: { name, id, reason: 'graphic-frame' } });
  }
}

function parseTable(tbl: ONode, ctx: WalkCtx): ImpTable | undefined {
  const grid = ochild(tbl, 'a:tblGrid');
  const widths = ochildren(grid, 'a:gridCol').map((c) => px(Number(oattr(c, 'w'))));
  const rows: ImpTableCell[][] = [];
  const heights: number[] = [];
  for (const tr of ochildren(tbl, 'a:tr')) {
    heights.push(px(Number(oattr(tr, 'h'))));
    const cells: ImpTableCell[] = [];
    for (const tc of ochildren(tr, 'a:tc')) {
      const paras = parseTxBody(ochild(tc, 'a:txBody'), ctx.color, ctx.major, ctx.minor, undefined, ctx.nonGoogle, ctx.fieldText);
      const fill = solidFill(ochild(tc, 'a:tcPr'), ctx.color);
      cells.push({ paras, fill });
    }
    rows.push(cells);
  }
  if (!rows.length) return undefined;
  return { rows, widths, heights };
}

/** A group is "complex" when reconstructing its children individually would drift —
 *  connectors (curved diagram links), custom geometry, embedded objects, or many
 *  pieces. Such groups are rasterized as a single image (pixel-perfect, anchored). */
function groupIsComplex(grp: ONode): boolean {
  let connectors = 0,
    custom = 0,
    shapes = 0,
    frames = 0;
  const visit = (n: ONode) => {
    for (const c of kids(n)) {
      const t = tagOf(c);
      if (t === 'p:cxnSp') connectors++;
      else if (t === 'p:graphicFrame') frames++;
      else if (t === 'p:sp') {
        shapes++;
        if (ochild(ochild(c, 'p:spPr'), 'a:custGeom')) custom++;
      } else if (t === 'p:grpSp') visit(c);
    }
  };
  visit(grp);
  return connectors >= 2 || custom >= 1 || frames >= 1 || shapes >= 10;
}

function handleGroup(grp: ONode, T: Xform, ctx: WalkCtx, out: ImpShape[]) {
  const grpSpPr = ochild(grp, 'p:grpSpPr');
  const xf = ochild(grpSpPr, 'a:xfrm');
  if (!xf) {
    walkTree(grp, T, ctx, out);
    return;
  }
  const childT = composeGroup(T, xf);
  const own = fillInfo(grpSpPr, ctx.color);
  childT.grpFill = own.gradient ?? own.color ?? T.grpFill;
  const box = composedBoxOf(xf, T);
  const rotDeg = Number(oattr(xf, 'rot') || 0) / 60000;
  if (box && ctx.vector && (rotDeg !== 0 || groupIsComplex(grp))) {
    // No rasterizer: walk the children (they are drawn one by one, freeforms as SVG). A rotated
    // group turns its children about the GROUP centre, so rotate each child's centre to match.
    const kidsOut: ImpShape[] = [];
    walkTree(grp, { ...childT, rot: T.rot, flipH: T.flipH, flipV: T.flipV }, ctx, kidsOut);
    const gcx = box.x + box.w / 2, gcy = box.y + box.h / 2;
    // group flip: mirror each child about the group centre (PowerPoint flips before rotating)
    const gFlipH = oattr(xf, 'flipH') === '1', gFlipV = oattr(xf, 'flipV') === '1';
    for (const s of kidsOut) {
      if (gFlipH) {
        s.x = Math.round((2 * gcx - s.x - s.w) * 10) / 10;
        s.flipH = !s.flipH || undefined;
        if (s.rotation) s.rotation = -s.rotation;
      }
      if (gFlipV) {
        s.y = Math.round((2 * gcy - s.y - s.h) * 10) / 10;
        s.flipV = !s.flipV || undefined;
        if (s.rotation) s.rotation = -s.rotation;
      }
    }
    if (rotDeg) {
      const rad = (rotDeg * Math.PI) / 180, cos = Math.cos(rad), sin = Math.sin(rad);
      for (const s of kidsOut) {
        const cx = s.x + s.w / 2 - gcx, cy = s.y + s.h / 2 - gcy;
        s.x = Math.round((gcx + cx * cos - cy * sin - s.w / 2) * 10) / 10;
        s.y = Math.round((gcy + cx * sin + cy * cos - s.h / 2) * 10) / 10;
        s.rotation = (s.rotation ?? 0) + rotDeg;
      }
    }
    out.push(...kidsOut);
    return;
  }
  // Rotated OR diagram-like groups -> rasterize the whole group as one image
  // (recursing would shatter a curved mind-map into dozens of mismatched pieces).
  if (box && (rotDeg !== 0 || groupIsComplex(grp))) {
    const { name, id } = cNvName(ochild(grp, 'p:nvGrpSpPr'));
    const reason = rotDeg ? 'rotated-group' : 'complex-group';
    markGroupMedia(grp, ctx, reason);
    out.push({
      kind: 'raster',
      ...box,
      name,
      id,
      rotation: rotDeg || undefined,
      rasterReq: { name, id, reason },
    });
    return;
  }
  walkTree(grp, childT, ctx, out);
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------
export async function parsePptx(path: string, opts: { placeholders?: boolean; vector?: boolean } = {}): Promise<ImportIR> {
  const warnings: string[] = [];
  const zip = await JSZip.loadAsync(readFileSync(path));
  const readStr = async (p: string): Promise<string | null> => {
    const f = zip.file(p);
    return f ? f.async('string') : null;
  };
  const parseOrdered = async (p: string): Promise<ONode | undefined> => {
    const s = await readStr(p);
    return s ? { 'p:_root': ordered.parse(s) } : undefined;
  };

  // canvas
  const presFlat = flat.parse((await readStr('ppt/presentation.xml')) ?? '');
  const sldSz = presFlat?.['p:presentation']?.['p:sldSz'];
  const canvas = { w: px(Number(sldSz?.['@_cx'])) || 1280, h: px(Number(sldSz?.['@_cy'])) || 720 };

  // Deck theme = the FIRST slide master's own theme. Zip order is arbitrary: picking the first
  // themeN.xml can pick the notes/handout master's theme (seen on real decks).
  const presRelsEarly = flat.parse((await readStr('ppt/_rels/presentation.xml.rels')) ?? '');
  const presRelMap: Record<string, string> = {};
  for (const rel of arr(presRelsEarly?.['Relationships']?.['Relationship'])) presRelMap[rel['@_Id']] = rel['@_Target'];
  const firstMasterRid = arr(presFlat?.['p:presentation']?.['p:sldMasterIdLst']?.['p:sldMasterId'])[0]?.['@_r:id'];
  const firstMasterPath = firstMasterRid && presRelMap[firstMasterRid] ? 'ppt/' + presRelMap[firstMasterRid].replace(/^\.\.\//, '').replace(/^\/?ppt\//, '').replace(/^\//, '') : undefined;
  let themeFile: string | undefined;
  if (firstMasterPath) {
    const mrels = flat.parse((await readStr(firstMasterPath.replace(/([^/]+)\.xml$/, '_rels/$1.xml.rels'))) ?? '');
    const t = arr(mrels?.['Relationships']?.['Relationship']).map((r: any) => String(r['@_Target'])).find((t: string) => /theme\d+\.xml$/.test(t));
    if (t && zip.file('ppt/' + t.replace(/^\.\.\//, ''))) themeFile = 'ppt/' + t.replace(/^\.\.\//, '');
  }
  themeFile ??= zip.file('ppt/theme/theme1.xml') ? 'ppt/theme/theme1.xml' : Object.keys(zip.files).find((f) => /ppt\/theme\/theme\d+\.xml$/.test(f));
  const themeRoot = themeFile ? { 'p:_root': ordered.parse((await readStr(themeFile)) ?? '') } : undefined;
  const themeEl = odeep(themeRoot, 'a:themeElements');
  const scheme = resolveScheme(ochild(themeEl, 'a:clrScheme'));
  const fontScheme = ochild(themeEl, 'a:fontScheme');
  const fontMajor = oattr(odeep(ochild(fontScheme, 'a:majorFont'), 'a:latin'), 'typeface') ?? 'Inter';
  const fontMinor = oattr(odeep(ochild(fontScheme, 'a:minorFont'), 'a:latin'), 'typeface') ?? 'Inter';

  // Per-master theme scheme resolver (cached). A PPTX may carry one theme PER slideMaster
  // (e.g. a dark cover/section master + a light content master). Scheme colours must resolve
  // against the master's OWN theme — resolving every slide against theme1 paints dark slides
  // in the light theme's palette (teal cover -> lt2 grey, white title -> dk1 black).
  const themeSchemeCache: Record<string, Record<string, string>> = {};
  const schemeFromTheme = async (themePath: string): Promise<Record<string, string> | undefined> => {
    if (themeSchemeCache[themePath]) return themeSchemeCache[themePath];
    const raw = await readStr(themePath);
    if (!raw) return undefined;
    const cs = ochild(odeep({ 'p:_root': ordered.parse(raw) }, 'a:themeElements'), 'a:clrScheme');
    if (!cs) return undefined;
    return (themeSchemeCache[themePath] = resolveScheme(cs));
  };

  // slide order via presentation rels
  const presRels = flat.parse((await readStr('ppt/_rels/presentation.xml.rels')) ?? '');
  const relMap: Record<string, string> = {};
  for (const rel of arr(presRels?.['Relationships']?.['Relationship'])) relMap[rel['@_Id']] = rel['@_Target'];
  const slidePaths: string[] = [];
  for (const sldId of arr(presFlat?.['p:presentation']?.['p:sldIdLst']?.['p:sldId'])) {
    const target = relMap[sldId['@_r:id']];
    if (target) slidePaths.push('ppt/' + target.replace(/^\.\.\//, '').replace(/^\//, ''));
  }
  if (!slidePaths.length) {
    Object.keys(zip.files)
      .filter((f) => /ppt\/slides\/slide\d+\.xml$/.test(f))
      .sort((a, b) => parseInt(a.match(/\d+/)![0]) - parseInt(b.match(/\d+/)![0]))
      .forEach((f) => slidePaths.push(f));
  }

  // media catalog
  const mediaName: Record<string, string> = {};
  for (const f of Object.keys(zip.files)) {
    if (/ppt\/media\//.test(f) && !zip.files[f].dir) mediaName[f] = f.split('/').pop()!;
  }
  const usedMedia = new Set<string>();
  // Best-effort reason a media file was never individually placed (first reason wins).
  // Anything left unset at the end but also never in usedMedia is "orphaned".
  const mediaReason: Record<string, string> = {};
  const markUnplaced = (mediaPath: string, reason: string) => {
    if (!mediaReason[mediaPath]) mediaReason[mediaPath] = reason;
  };

  // relationship resolver for a given part's .rels
  const relsFor = async (partPath: string): Promise<Record<string, string>> => {
    const relsPath = partPath.replace(/([^/]+)\.xml$/, '_rels/$1.xml.rels');
    const xml = flat.parse((await readStr(relsPath)) ?? '');
    const map: Record<string, string> = {};
    for (const rel of arr(xml?.['Relationships']?.['Relationship'])) map[rel['@_Id']] = rel['@_Target'];
    return map;
  };

  /** Resolve an r:embed/r:id against a given part's rels map to its raw ppt/media/* zip path
   *  (pure lookup, no "used" side effect). */
  const mkMediaPathFor = (rels: Record<string, string>) => (embed: string | undefined): string | undefined => {
    if (!embed) return undefined;
    const target = rels[embed];
    if (!target) return undefined;
    const mediaPath = 'ppt/' + target.replace(/^\.\.\//, '');
    return mediaName[mediaPath] ? mediaPath : undefined;
  };

  // cache layout/master inheritance per layout part
  const inheritCache: Record<string, Inherit> = {};
  const colorCtx: ColorCtx = { scheme, clrMap: {} };

  const today = todayFormatted();
  const fieldText = (type: string | undefined, cached: string): string => {
    if (!type) return cached;
    if (/^slidenum/i.test(type)) return cached || ''; // resolved per-slide below
    if (/^datetime/i.test(type)) return cached || today;
    return cached;
  };

  const slides: ImpSlide[] = [];
  const usedLayouts: ImpLayout[] = [];
  let brandTx: Inherit['txStyles'] | undefined;
  const deckNonGoogle = new Set<string>();
  let slideNo = 0;

  for (const sp of slidePaths) {
    slideNo++;
    const slideRels = await relsFor(sp);
    const slideMediaPathFor = mkMediaPathFor(slideRels);
    const resolveMedia = (embed: string | undefined): string | undefined => {
      const mediaPath = slideMediaPathFor(embed);
      if (!mediaPath) return undefined;
      usedMedia.add(mediaPath);
      return mediaName[mediaPath];
    };

    // resolve layout + master for this slide, and build inheritance once per layout
    const layoutTarget = Object.entries(slideRels).find(([, t]) => /slideLayout\d+\.xml$/.test(t))?.[1];
    const layoutPath = layoutTarget ? 'ppt/slides/' + layoutTarget : undefined;
    const layoutNorm = layoutPath ? layoutPath.replace(/ppt\/slides\/\.\.\//, 'ppt/') : undefined;
    let inherit: Inherit = inheritCache['__none__'] ?? { ph: {}, txStyles: { title: [], body: [], other: [] }, decorations: [] };
    let masterColorMap: Record<string, string> = {};
    let slideScheme = scheme;

    if (layoutNorm) {
      if (!inheritCache[layoutNorm]) {
        const layoutRoot = await parseOrdered(layoutNorm);
        const layoutRels = await relsFor(layoutNorm);
        const masterTarget = Object.entries(layoutRels).find(([, t]) => /slideMaster\d+\.xml$/.test(t))?.[1];
        const masterNorm = masterTarget ? 'ppt/slideMasters/' + masterTarget.replace(/^\.\.\/slideMasters\//, '') : undefined;
        const masterRoot = masterNorm ? await parseOrdered(masterNorm) : undefined;
        const masterRels = masterNorm ? await relsFor(masterNorm) : {};

        // Resolve THIS master's own theme (its .rels points at one themeN.xml); fall back to
        // the deck's first theme when absent. This is what makes dark masters keep their colours.
        const themeTarget = Object.entries(masterRels).find(([, t]) => /theme\d+\.xml$/.test(t))?.[1];
        const masterScheme = (themeTarget ? await schemeFromTheme('ppt/' + themeTarget.replace(/^\.\.\//, '')) : undefined) ?? scheme;

        // clrMap from master, then honour the layout's colour-map OVERRIDE. A dark-mode
        // layout carries <a:overrideClrMapping bg1="dk1" tx1="lt1" bg2="dk2" .../> which
        // REPLACES the master map — without it a dark slide resolves bg2->lt2 (light) and
        // its white (tx1->lt1) text -> dk1 (black), collapsing the slide.
        const cm = odeep(masterRoot, 'p:clrMap');
        if (cm) for (const [k, v] of Object.entries(cm[':@'] ?? {})) masterColorMap[k.replace(/^@_/, '')] = String(v);
        const layoutOvr = odeep(layoutRoot, 'a:overrideClrMapping');
        if (layoutOvr) {
          masterColorMap = {};
          for (const [k, v] of Object.entries(layoutOvr[':@'] ?? {})) masterColorMap[k.replace(/^@_/, '')] = String(v);
        }
        const ictx: ColorCtx = { scheme: masterScheme, clrMap: masterColorMap };

        const ph: Record<string, PhInfo> = {};
        indexPlaceholders(odeep(masterRoot, 'p:spTree'), ictx, fontMajor, fontMinor, ph);
        indexPlaceholders(odeep(layoutRoot, 'p:spTree'), ictx, fontMajor, fontMinor, ph); // layout overrides master
        const txStyles = txStylesFrom(masterRoot, ictx, fontMajor, fontMinor);
        const masterBg = bgFrom(odeep(masterRoot, 'p:cSld'), ictx, () => undefined);
        const layoutBg = bgFrom(odeep(layoutRoot, 'p:cSld'), ictx, () => undefined);

        // Design shapes from master + layout (non-placeholder) painted behind slide content.
        const mkResolve = (rels: Record<string, string>) => {
          const pathFor = mkMediaPathFor(rels);
          return (embed: string | undefined) => {
            const mediaPath = pathFor(embed);
            if (!mediaPath) return undefined;
            usedMedia.add(mediaPath);
            return mediaName[mediaPath];
          };
        };
        const decoCtx = (rels: Record<string, string>): WalkCtx => ({
          color: ictx, major: fontMajor, minor: fontMinor,
          inherit: { ph, txStyles, decorations: [] },
          resolveMedia: mkResolve(rels), mediaPathFor: mkMediaPathFor(rels), markUnplaced,
          nonGoogle: new Set(), fieldText, warnings, skipPlaceholders: true, vector: opts.vector,
        });
        const decorations: ImpShape[] = [];
        const showMaster = oattr(odeep(layoutRoot, 'p:sldLayout'), 'showMasterSp');
        if (masterRoot && showMaster !== '0') walkTree(odeep(masterRoot, 'p:spTree')!, IDENTITY, decoCtx(masterRels), decorations);
        const lTree = odeep(layoutRoot, 'p:spTree');
        if (lTree) walkTree(lTree, IDENTITY, decoCtx(layoutRels), decorations);

        inheritCache[layoutNorm] = { ph, txStyles, background: layoutBg ?? masterBg, decorations };
        if (!brandTx) brandTx = txStyles;
        // The layout as a reusable template: its name + own placeholder boxes (master boxes
        // fill in where the layout leaves geometry out).
        const placeholders: ImpLayout['placeholders'] = [];
        for (const n of [...ochildren(odeep(layoutRoot, 'p:spTree'), 'p:sp'), ...ochildren(odeep(layoutRoot, 'p:spTree'), 'p:pic')]) {
          const p = odeep(ochild(n, 'p:nvSpPr') ?? ochild(n, 'p:nvPicPr'), 'p:ph');
          if (!p) continue;
          const type = oattr(p, 'type') ?? 'body';
          const idx = oattr(p, 'idx') ?? '';
          const info = ph[`${type}#${idx}`] ?? ph[type];
          if (!info?.box) continue;
          // run look: placeholder's own defaults over the master text style for its role
          const run = mergeRunDefaults(txStyles[rolePh(type)]?.[0], info.run) ?? {};
          placeholders.push({
            type, idx, box: info.box, valign: info.valign, size: run.size, font: run.font,
            weight: run.weight ?? (run.bold ? 700 : undefined), color: run.color, align: run.align,
          });
        }
        const masterPh: Record<string, PhInfo> = {};
        indexPlaceholders(odeep(masterRoot, 'p:spTree'), ictx, fontMajor, fontMinor, masterPh);
        usedLayouts.push({
          key: layoutNorm,
          name: oattr(odeep(layoutRoot, 'p:cSld'), 'name') ?? '',
          placeholders,
          masterBody: masterPh['body']?.box,
          masterTitle: masterPh['title']?.box,
          type: oattr(odeep(layoutRoot, 'p:sldLayout'), 'type'),
          background: layoutBg ?? masterBg,
          decorations,
        });
        (inheritCache[layoutNorm] as any).__clrMap = masterColorMap;
        (inheritCache[layoutNorm] as any).__scheme = masterScheme;
      }
      inherit = inheritCache[layoutNorm];
      masterColorMap = (inherit as any).__clrMap ?? {};
      slideScheme = (inherit as any).__scheme ?? scheme;
    }
    colorCtx.clrMap = masterColorMap;
    colorCtx.scheme = slideScheme;

    const slideRoot = await parseOrdered(sp);
    // A slide's own colour-map override (rare) wins over the layout/master map for that slide.
    const slideOvr = odeep(slideRoot, 'a:overrideClrMapping');
    if (slideOvr) {
      const m: Record<string, string> = {};
      for (const [k, v] of Object.entries(slideOvr[':@'] ?? {})) m[k.replace(/^@_/, '')] = String(v);
      colorCtx.clrMap = m;
    }
    const cSld = odeep(slideRoot, 'p:cSld');
    const spTree = odeep(cSld, 'p:spTree');
    if (!spTree) continue;

    // SmartArt drawings: frame r:dm -> data part -> dsp:dataModelExt relId -> drawing part.
    const diagrams: Record<string, ONode> = {};
    for (const gf of oall(spTree, 'p:graphicFrame')) {
      const dmId = oattr(odeep(gf, 'dgm:relIds'), 'r:dm');
      const dataTarget = dmId ? slideRels[dmId] : undefined;
      if (!dmId || !dataTarget) continue;
      const dataRoot = await parseOrdered('ppt/' + dataTarget.replace(/^\.\.\//, ''));
      const drawRel = oattr(odeep(dataRoot, 'dsp:dataModelExt'), 'relId');
      const drawTarget = drawRel ? slideRels[drawRel] : undefined;
      const drawRoot = drawTarget ? await parseOrdered('ppt/' + drawTarget.replace(/^\.\.\//, '')) : undefined;
      const tree = odeep(drawRoot, 'dsp:spTree');
      if (tree) diagrams[dmId] = dspToP(tree);
    }

    const charts: Record<string, ONode> = {};
    for (const gf of oall(spTree, 'p:graphicFrame')) {
      const rid = oattr(odeep(gf, 'c:chart'), 'r:id');
      const target = rid ? slideRels[rid] : undefined;
      if (!rid || !target) continue;
      const root = await parseOrdered('ppt/' + target.replace(/^\.\.\//, ''));
      if (root) charts[rid] = root;
    }

    const nonGoogle = new Set<string>();
    const slideFieldText = (type: string | undefined, cached: string): string => {
      if (type && /^slidenum/i.test(type)) return cached || String(slideNo);
      return fieldText(type, cached);
    };
    const walk: WalkCtx = {
      color: colorCtx,
      major: fontMajor,
      minor: fontMinor,
      inherit,
      resolveMedia,
      mediaPathFor: slideMediaPathFor,
      markUnplaced,
      nonGoogle,
      fieldText: slideFieldText,
      warnings,
      vector: opts.vector,
      diagrams,
      charts,
    };
    // Layout/master design shapes paint behind the slide's own content.
    // A slide-number field in a master/layout text box shows the master's cached text ("‹Nr.›");
    // PowerPoint paints the slide's own number there.
    const shapes: ImpShape[] = inherit.decorations.map((d) => withSlideNumber(d, slideNo));
    walkTree(spTree, IDENTITY, walk, shapes);

    // Empty picture placeholders: a layout/master can carry `<p:ph type="pic"/>` with no
    // picture in it (PowerPoint's click-to-add box). Decorations skip ALL placeholders
    // (the slide is expected to fill them), so one this slide never fills would otherwise
    // vanish entirely — and a corporate template imports with no image drop zones at all.
    // Emit a routed hint region for each unfilled one; a slot with no content is dropped by
    // the compiler, so this must carry visible text.
    //
    // OPT-IN, because it is a deliberate divergence: PowerPoint paints an unfilled
    // placeholder in its editor but NOT in a slideshow or a PDF, so a plain deck import
    // would gain text the original never shows. Worth it when the input is a template you
    // intend to author against, wrong when it is a finished deck.
    if (opts.placeholders) {
      const filledPh = new Set<string>();
      collectPhKeys(spTree, filledPh);
      for (const [key, info] of Object.entries(inherit.ph)) {
        if (!key.startsWith('pic#') || filledPh.has(key)) continue;
        if (!info.box) {
          warnings.push('Skipped an empty picture placeholder with no resolvable geometry.');
          continue;
        }
        shapes.push({
          kind: 'text',
          ...info.box,
          ph: 'pic',
          valign: 'center',
          paras: [{ runs: [{ text: 'Picture placeholder' }], align: 'ctr' }],
        });
      }
    }

    // background: slide > layout > master
    const slideBg = bgFrom(cSld, colorCtx, resolveMedia) ?? inherit.background;

    // notes
    let notes: string | undefined;
    const notesTarget = Object.entries(slideRels).find(([, t]) => /notesSlide\d+\.xml$/.test(t))?.[1];
    if (notesTarget) {
      const notesPath = 'ppt/notesSlides/' + notesTarget.replace(/^\.\.\/notesSlides\//, '');
      const notesRoot = await parseOrdered(notesPath);
      const body = odeep(notesRoot, 'p:notes');
      const ntext = body
        ? ochildren(odeep(body, 'p:spTree'), 'p:sp')
            .map((s) => parseTxBody(ochild(s, 'p:txBody'), colorCtx, fontMajor, fontMinor, undefined, nonGoogle, slideFieldText))
            .flat()
            .map((p) => p.runs.map((r) => (r.br ? '\n' : r.text)).join(''))
            .filter((l) => l.trim() && !/^\d+$/.test(l.trim()))
            .join('\n')
        : '';
      if (ntext.trim()) notes = ntext.trim();
    }

    for (const f of nonGoogle) deckNonGoogle.add(f);
    slides.push({ shapes, notes, background: slideBg, layout: layoutNorm });
  }

  // assets: EVERY media file under ppt/media/*, not only what a shape placed. Anything not
  // individually rendered is still kept (never silently dropped) and tagged with why, so the
  // caller can surface it as "imported but not placed" rather than losing it outright — EXCEPT
  // an unplaced file that blows the size budget: base64-inlining every orphaned multi-MB media
  // file is what balloons /v1/import by hundreds of MB, so oversized unplaced media is dropped
  // into `skippedAssets` instead (no bytes kept). Placed media is never size-filtered.
  const unplacedMaxBytes = (Number(process.env.SLAIDE_IMPORT_UNPLACED_MAX_MB) || 15) * 1024 * 1024;
  const unplacedTotalBytes = (Number(process.env.SLAIDE_IMPORT_UNPLACED_TOTAL_MB) || 60) * 1024 * 1024;
  const assets: { name: string; data: Buffer; placed: boolean; reason?: string }[] = [];
  const skippedAssets: { name: string; reason: string; bytes: number }[] = [];
  let unplacedBytes = 0;
  for (const [mpath, fname] of Object.entries(mediaName)) {
    const data = await zip.files[mpath].async('nodebuffer');
    const placed = usedMedia.has(mpath);
    if (placed) {
      assets.push({ name: fname, data, placed: true });
      continue;
    }
    const reason = mediaReason[mpath] ?? 'orphaned';
    if (data.length > unplacedMaxBytes || unplacedBytes + data.length > unplacedTotalBytes) {
      warnings.push(`skipped (too large): ${fname} (${(data.length / (1024 * 1024)).toFixed(1)} MB, unplaced/${reasonLabel(reason)})`);
      skippedAssets.push({ name: fname, reason: 'too-large', bytes: data.length });
      continue;
    }
    unplacedBytes += data.length;
    warnings.push(`imported but not placed: ${fname} (${reasonLabel(reason)})`);
    assets.push({ name: fname, data, placed: false, reason });
  }

  const palette: Record<string, string> = { ...scheme };

  // Brand accents: saturated solid fills by how often they're used (slides + design layer once).
  const counts = new Map<string, number>();
  const tally = (c: string | undefined) => {
    if (!c || !/^#[0-9a-f]{6}$/i.test(c) || !saturated(c)) return;
    const k = c.toUpperCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  };
  const svgFill = (svg: string | undefined) => svg?.match(/fill="(#[0-9a-fA-F]{6})"/)?.[1];
  for (const sl of slides) for (const sh of sl.shapes) tally(sh.kind === 'svg' ? svgFill(sh.svg) : sh.fill);
  const accents = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  const brand: ImpBrand = {
    headingFont: brandTx?.title[0]?.font,
    bodyFont: brandTx?.body[0]?.font,
    heading: brandTx?.title[0]?.color,
    text: brandTx?.body[0]?.color,
    titleSize: brandTx?.title[0]?.size,
    bodySize: brandTx?.body[0]?.size,
    accents,
  };

  return {
    canvas,
    theme: { palette, fontMajor, fontMinor, nonGoogleFonts: [...deckNonGoogle] },
    slides,
    layouts: usedLayouts,
    embeddedFonts: arr(presFlat?.['p:presentation']?.['p:embeddedFontLst']?.['p:embeddedFont'])
      .map((e: any) => String(e?.['p:font']?.['@_typeface'] ?? ''))
      .filter(Boolean),
    brand,
    assets,
    skippedAssets,
    warnings,
  };
}

/** Copy a design shape for one slide, with every slide-number field set to that slide's number. */
function withSlideNumber(d: ImpShape, slideNo: number): ImpShape {
  const hasNum = d.paras?.some((p) => p.runs.some((r) => r.field?.startsWith('slidenum')));
  if (!hasNum) return { ...d };
  return {
    ...d,
    paras: d.paras!.map((p) => ({
      ...p,
      runs: p.runs.map((r) => (r.field?.startsWith('slidenum') ? { ...r, text: String(slideNo) } : r)),
    })),
  };
}

/** A brand-like colour: clearly saturated and neither near-white nor near-black. */
function saturated(hex: string): boolean {
  const [r, g, b] = hexToRgb(hex);
  const [, s, l] = rgbToHsl(r, g, b);
  return s >= 0.35 && l >= 0.12 && l <= 0.88;
}

export { isGoogleFont, mergeRuns };
