// Copyright 2026 AIVory, Inc.
// SPDX-License-Identifier: Apache-2.0
// Write the deck's brand into the exported PPTX theme (ppt/theme/theme1.xml): colour scheme
// from the master's roles/palette and font scheme from its display/body fonts. pptxgenjs always
// writes the Office theme (Calibri, Office palette), so without this a re-import or PowerPoint's
// own "new slide" falls back to the Office look.
import JSZip from 'jszip';
import type { DeckIR } from '../types.js';

export interface PptxTheme {
  name: string;
  /** Scheme slot -> RRGGBB (no #). Missing slots keep pptxgenjs's Office values. */
  colors: Partial<Record<'dk1' | 'lt1' | 'dk2' | 'lt2' | 'accent1' | 'accent2' | 'accent3' | 'accent4' | 'accent5' | 'accent6', string>>;
  major?: string;
  minor?: string;
}

/** #rgb / #rrggbb / rgb(a)() -> RRGGBB, else undefined (gradients, var(), names). */
export function hex6(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const s = v.trim();
  let m = s.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
  if (m) return m[1].toUpperCase();
  m = s.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  if (m) return (m[1] + m[1] + m[2] + m[2] + m[3] + m[3]).toUpperCase();
  m = s.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i);
  if (m) return [m[1], m[2], m[3]].map((n) => Math.min(255, Number(n)).toString(16).padStart(2, '0')).join('').toUpperCase();
  return undefined;
}

/** First family of a CSS font stack ("'Brand Sans', system-ui" -> "Brand Sans"). */
function firstFamily(stack: string | undefined): string | undefined {
  const f = stack?.split(',')[0]?.trim().replace(/^['"]|['"]$/g, '');
  return f && !/^(system-ui|sans-serif|serif|monospace|ui-monospace)$/i.test(f) ? f : undefined;
}

const saturated = (h: string) => {
  const r = parseInt(h.slice(0, 2), 16) / 255, g = parseInt(h.slice(2, 4), 16) / 255, b = parseInt(h.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  const s = max === min ? 0 : (max - min) / (1 - Math.abs(2 * l - 1));
  return s >= 0.3 && l > 0.1 && l < 0.9;
};

/** The deck's theme from its compiled tokens. */
export function themeFromIr(ir: DeckIR, name: string): PptxTheme {
  const t = ir.tokens;
  const colors: PptxTheme['colors'] = {};
  const text = hex6(t['--color-text']);
  const bg = hex6(t['--color-background']);
  if (text) colors.dk1 = text;
  if (bg) colors.lt1 = bg;
  const heading = hex6(t['--color-heading']);
  if (heading) colors.dk2 = heading;
  const accent = hex6(t['--color-accent']);
  if (accent) colors.accent1 = accent;
  // Further accents: the other saturated palette colours, in palette order.
  const extra = Object.entries(t)
    .filter(([k]) => k.startsWith('--palette-'))
    .map(([, v]) => hex6(v))
    .filter((h): h is string => !!h && saturated(h) && h !== accent);
  const slots = ['accent2', 'accent3', 'accent4', 'accent5', 'accent6'] as const;
  [...new Set(extra)].slice(0, slots.length).forEach((h, i) => (colors[slots[i]] = h));
  return { name, colors, major: firstFamily(t['--font-display']), minor: firstFamily(t['--font-sans']) };
}

const xmlAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Rewrite every ppt/theme/themeN.xml that a slide master uses with the deck theme. */
export async function injectTheme(buf: Buffer, theme: PptxTheme): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buf);
  const masters = Object.keys(zip.files).filter((f) => /^ppt\/slideMasters\/_rels\/slideMaster\d+\.xml\.rels$/.test(f));
  const themes = new Set<string>();
  for (const r of masters) {
    const xml = await zip.file(r)!.async('string');
    for (const m of xml.matchAll(/Target="\.\.\/theme\/(theme\d+\.xml)"/g)) themes.add('ppt/theme/' + m[1]);
  }
  if (!themes.size && zip.file('ppt/theme/theme1.xml')) themes.add('ppt/theme/theme1.xml');
  for (const p of themes) {
    let xml = await zip.file(p)!.async('string');
    xml = xml.replace(/(<a:theme\b[^>]*\bname=")[^"]*"/, `$1${xmlAttr(theme.name)}"`);
    xml = xml.replace(/(<a:clrScheme\b[^>]*\bname=")[^"]*"/, `$1${xmlAttr(theme.name)}"`);
    for (const [slot, hex] of Object.entries(theme.colors)) {
      if (!hex) continue;
      xml = xml.replace(new RegExp(`<a:${slot}>[\\s\\S]*?</a:${slot}>`), `<a:${slot}><a:srgbClr val="${hex}"/></a:${slot}>`);
    }
    if (theme.major) xml = xml.replace(/(<a:majorFont>\s*<a:latin typeface=")[^"]*"/, `$1${xmlAttr(theme.major)}"`);
    if (theme.minor) xml = xml.replace(/(<a:minorFont>\s*<a:latin typeface=")[^"]*"/, `$1${xmlAttr(theme.minor)}"`);
    zip.file(p, xml);
  }
  return (await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })) as Buffer;
}
