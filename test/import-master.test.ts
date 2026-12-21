// Copyright 2026 AIVory, Inc.
// SPDX-License-Identifier: Apache-2.0
// Company master from a PowerPoint import (emit level, synthetic IR, no customer file):
// purpose-keyed layouts, a derived two-column layout, the logo on every layout, the slide
// number without the master's "‹Nr.›" text, the footer line, the brand palette, and brand fonts
// from the open-font lookup.
import { describe, test, expect, afterEach, vi } from 'vitest';
import yaml from 'js-yaml';
import { emit } from '../src/import/emit.js';
import { lookupOpenFonts } from '../src/import/index.js';
import type { ImportIR, ImpShape } from '../src/import/pptx.js';
import type { Master } from '../src/types.js';

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const W = 960;
const H = 540;

function ir(over: Partial<ImportIR> = {}): ImportIR {
  const numBox: ImpShape = {
    kind: 'text', x: 900, y: 500, w: 40, h: 24, fill: '#D9D9D9',
    paras: [{ runs: [{ text: '‹Nr.›', field: 'slidenum', size: 12, color: '#333333' }] }],
  };
  const rule: ImpShape = { kind: 'rect', x: 40, y: 80, w: 880, h: 2, fill: '#C00000' };
  return {
    canvas: { w: W, h: H },
    theme: {
      // the stock Office 2013 palette: the brand lives in the shapes, not here
      palette: { dk1: '#000000', lt1: '#FFFFFF', dk2: '#44546A', lt2: '#E7E6E6', accent1: '#5B9BD5', accent2: '#ED7D31', accent3: '#A5A5A5', accent4: '#FFC000', accent5: '#4472C4', accent6: '#70AD47', hlink: '#0563C1', folHlink: '#954F72' },
      fontMajor: 'Calibri Light', fontMinor: 'Calibri', nonGoogleFonts: [],
    },
    slides: [
      { layout: 'L1', shapes: [{ kind: 'image', x: 380, y: 120, w: 200, h: 50, src: 'logo.png' }, { kind: 'text', x: 100, y: 200, w: 760, h: 80, ph: 'ctrTitle', paras: [{ runs: [{ text: 'Kick-off', size: 40 }] }] }] },
      { layout: 'L2', shapes: [{ kind: 'text', x: 60, y: 480, w: 300, h: 30, ph: 'ftr', paras: [{ runs: [{ text: 'ACME | Internal' }] }] }] },
      { layout: 'L2', shapes: [{ kind: 'text', x: 60, y: 480, w: 300, h: 30, ph: 'ftr', paras: [{ runs: [{ text: 'ACME | Internal' }] }] }] },
    ],
    layouts: [
      { key: 'L1', name: '1_Theme_2', type: 'title', placeholders: [{ type: 'ctrTitle', idx: '', box: { x: 100, y: 200, w: 760, h: 80 }, size: 40 }, { type: 'subTitle', idx: '1', box: { x: 100, y: 300, w: 760, h: 40 } }], decorations: [] },
      {
        key: 'L2', name: 'Head Master', type: 'cust',
        placeholders: [
          { type: 'title', idx: '', box: { x: 40, y: 30, w: 880, h: 44 }, size: 28, color: '#595959' },
          { type: 'ftr', idx: '11', box: { x: 60, y: 480, w: 300, h: 30 }, size: 10, color: '#777777' },
        ],
        masterBody: { x: 40, y: 110, w: 880, h: 360 },
        decorations: [rule, numBox],
      },
    ],
    brand: { accents: ['#C00000', '#3A9D8F'], heading: '#000000', text: '#000000' },
    assets: [{ name: 'logo.png', data: PNG, placed: true }],
    skippedAssets: [],
    warnings: [],
    ...over,
  } as ImportIR;
}

const load = (m: string) => yaml.load(m) as Master;

describe('import: company master for new slides', () => {
  const out = emit(ir());
  const m = load(out.master);
  const svg = (name: string) => {
    const bg = m.layouts[name].background!;
    const src = (m.backgrounds![bg] as { src: string }).src.replace('assets/', '');
    return out.files.find((f) => f.name === src)!.data.toString('utf8');
  };

  test('layouts are keyed by purpose; source names ("Head Master") do not leak', () => {
    const keys = Object.keys(m.layouts);
    expect(keys.slice(0, 3)).toEqual(['title-content', 'cover', 'two-cols']);
    // (imported slides keep their source layout name on `slideN`, for the .pptx round trip)
    const labels = Object.entries(m.layouts).filter(([k]) => !/^slide\d+$/.test(k)).map(([, l]) => l.label ?? '');
    expect(labels).not.toContain('Head Master');
    expect(labels).not.toContain('1_Theme_2');
    expect(m.prompt).toMatch(/never use them for new slides/);
  });

  test('slot text on named layouts is readable (12px or more)', () => {
    const tiny = ir();
    tiny.layouts[1].placeholders.push({ type: 'body', idx: '2', box: { x: 40, y: 76, w: 600, h: 16 }, size: 8 });
    const mm = load(emit(tiny).master);
    for (const l of Object.entries(mm.layouts).filter(([k]) => !/^slide\d+$/.test(k)).map(([, l]) => l))
      for (const sl of Object.values(l.slots)) if (sl.style?.size) expect(parseFloat(String(sl.style.size))).toBeGreaterThanOrEqual(12);
  });

  test('a two-column layout is derived from the content layout', () => {
    const tc = m.layouts['two-cols'];
    expect(Object.keys(tc.slots)).toEqual(expect.arrayContaining(['title', 'left', 'right']));
  });

  test('the company logo is on every named layout', () => {
    for (const k of ['title-content', 'cover', 'two-cols']) expect(svg(k)).toMatch(/<image href="data:image\/png;base64,/);
  });

  test('the design layer keeps the number box but not the master text "‹Nr.›"', () => {
    expect(svg('title-content')).not.toContain('‹Nr.›');
    expect(svg('title-content')).toContain('fill="#D9D9D9"');
    expect(m.chrome?.footer?.right).toBe('{{page}}');
    expect(m.tokens?.['--chrome-foot-size']).toBe('12px');
    expect(m.layouts.slide1.chrome).toBe('none'); // imported slides carry their own number
  });

  test('the footer line is drawn on content layouts, not on the cover', () => {
    expect(svg('title-content')).toContain('ACME | Internal');
    expect(svg('cover')).not.toContain('ACME | Internal');
  });

  test('a stock Office palette gives way to the brand colours', () => {
    expect(m.colors.palette.accent1).toBeUndefined();
    expect(m.colors.roles.accent).toBe('{palette.brand1}');
    expect(m.colors.palette.heading).toBe('#595959'); // the layouts' title colour
  });

  test('brand fonts from the open-font lookup load as files (no upload hint)', () => {
    const files = [{ src: 'https://cdn.example/clear-sans-400.ttf', weight: 400 }];
    const r = emit(ir({ theme: { ...ir().theme, fontMajor: 'Clear Sans', fontMinor: 'Clear Sans' } }), { 'clear sans': files });
    const f = load(r.master).fonts.display as { provider?: string; files?: unknown[] };
    expect(f.provider).toBe('file');
    expect(f.files).toEqual(files);
    expect(r.fontsToUpload).toEqual([]);
    expect(r.master).not.toContain('*ref_'); // no YAML aliases between roles
  });
});

describe('import: slot sizes', () => {
  test('an imported text box takes its smallest run size (list spacing scales from it)', () => {
    const base = ir();
    base.slides[1].shapes.push({ kind: 'text', x: 500, y: 200, w: 300, h: 200, paras: [{ runs: [{ text: 'Lead', size: 18 }] }, { runs: [{ text: 'Item one', size: 10 }] }] });
    const m = load(emit(base).master);
    const sizes = Object.values(m.layouts.slide2.slots).map((sl) => sl.style?.size);
    expect(sizes).toContain('10px');
  });

  test('a short large-type box next to the body is a lead slot', () => {
    const base = ir();
    base.layouts[1].placeholders.push(
      { type: 'body', idx: '1', box: { x: 40, y: 110, w: 300, h: 80 }, size: 28 },
      { type: 'body', idx: '2', box: { x: 40, y: 220, w: 300, h: 250 }, size: 16 },
    );
    const m = load(emit(base).master);
    const withLead = Object.entries(m.layouts).filter(([k, l]) => !/^slide\d+$/.test(k) && l.slots.lead);
    expect(withLead.length).toBeGreaterThan(0);
    expect(m.prompt).toMatch(/lead slot takes one short line/);
  });
});

describe('import: brand set inline on the runs', () => {
  test('a stock Office theme gives way to the dominant run font and colour', () => {
    const run = (text: string) => ({ text, font: 'Montserrat', color: '#1F3864', size: 18 });
    const base = ir();
    const slides = base.slides.map((sl, i) => ({
      ...sl,
      shapes: [
        ...sl.shapes,
        { kind: 'text' as const, x: 40, y: 30, w: 880, h: 44, ph: 'title', paras: [{ runs: [run(`Slide title number ${i}`)] }] },
        { kind: 'text' as const, x: 40, y: 120, w: 880, h: 200, paras: [{ runs: [run('Body text that carries the brand font on every slide')] }] },
      ],
    }));
    const m = load(emit({ ...base, slides, brand: { accents: [] } }).master);
    expect((m.fonts.display as { family: string }).family).toBe('Montserrat');
    expect((m.fonts.sans as { family: string }).family).toBe('Montserrat');
    expect(m.colors.palette.text).toBe('#1F3864');
  });
});

describe('lookupOpenFonts', () => {
  afterEach(() => vi.unstubAllGlobals());

  test('takes the TTF files of the used weights from the catalogue', async () => {
    const v = (w: number) => ({ normal: { latin: { url: { ttf: `https://cdn/x-${w}.ttf` } } }, italic: { latin: { url: { ttf: `https://cdn/x-${w}i.ttf` } } } });
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ family: 'Clear Sans', defSubset: 'latin', weights: [300, 400, 700], variants: { 300: v(300), 400: v(400), 700: v(700) } }) }));
    const r = await lookupOpenFonts([{ family: 'Clear Sans', weights: new Set([300]) }]);
    expect(r['clear sans'].map((f) => `${f.weight}${f.style ?? ''}`)).toEqual(['300', '400', '400italic', '700']);
  });

  test('a family the catalogue does not carry, or no network, gives nothing', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, json: async () => ({}) }));
    expect(await lookupOpenFonts([{ family: 'ADAM.CG PRO', weights: new Set([400]) }])).toEqual({});
    vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
    expect(await lookupOpenFonts([{ family: 'Clear Sans', weights: new Set([400]) }])).toEqual({});
  });
});
