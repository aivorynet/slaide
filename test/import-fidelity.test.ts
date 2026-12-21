// PPTX fidelity matrix — one test per element and direction, so the test output IS the
// fidelity list. A test that documents a KNOWN gap is marked `test.fails` (it stays in the
// list, prints as an expected failure, and turns red the day the gap is fixed — then drop
// the `.fails`).
//
//   import      PPTX  -> Slaide  (parsePptx + emit, the path /v1/import runs)
//   export      Slaide -> PPTX   (exportPptx, gated on Playwright)
//   round trip  PPTX -> Slaide -> PPTX, and Slaide -> PPTX -> Slaide (gated on Playwright)
//
// The fixture is a small SYNTHETIC company deck built here (no customer file in this public
// repo). It reproduces the shapes real corporate decks use and the importer got wrong:
//   - an Office-default theme (Calibri, accent1 #5B9BD5) with the brand set in the slide
//     master's text styles and inline instead (very common),
//   - a notes-master theme that sorts FIRST in the zip,
//   - a logo picture and a header rule on the slide master,
//   - named layouts (Title Slide, Title and Content, Two Content, Logo Wall),
//   - a "pill" (flowChartTerminator) whose colour comes from its GROUP (<a:grpFill/>),
//   - a freeform icon (custGeom), a right-arrow preset and a straight connector,
//   - a picture placeholder with no own xfrm (inherits its box from the layout).
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import JSZip from 'jszip';
import yaml from 'js-yaml';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDeck } from '../src/import/index.js';
import { parseDeck } from '../src/parser/parse.js';
import { compile } from '../src/compiler/compile.js';
import type { Master, DeckIR } from '../src/types.js';

// ---------------------------------------------------------------------------
// Synthetic fixture
// ---------------------------------------------------------------------------
const NS =
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (list: Array<[string, string, string]>) =>
  XML + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`).join('') +
  `</Relationships>`;

// 1 unit = 9525 EMU; the fixture canvas is 1280x720 units (the importer's design space is
// points: 12700 EMU = 1px, so it imports as 960x540 — anchors below are percentages).
const E = (px: number) => Math.round(px * 9525);
const xfrm = (x: number, y: number, w: number, h: number) =>
  `<a:xfrm><a:off x="${E(x)}" y="${E(y)}"/><a:ext cx="${E(w)}" cy="${E(h)}"/></a:xfrm>`;
const GRP_NV = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`;

const theme = (name: string, major: string, minor: string, accent1: string) =>
  XML + `<a:theme ${NS} name="${name}"><a:themeElements><a:clrScheme name="${name}">` +
  `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="${accent1}"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="4472C4"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>` +
  `</a:clrScheme><a:fontScheme name="${name}"><a:majorFont><a:latin typeface="${major}"/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="${minor}"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`;

const ph = (id: number, name: string, type: string | null, idx: string | null, box?: [number, number, number, number], text?: string) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr><p:ph${type ? ` type="${type}"` : ''}${idx ? ` idx="${idx}"` : ''}/></p:nvPr></p:nvSpPr>` +
  `<p:spPr>${box ? xfrm(...box) : ''}</p:spPr>` +
  (text !== undefined ? `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${text}</a:t></a:r></a:p></p:txBody>` : '') +
  `</p:sp>`;
const picPh = (id: number, idx: string, box: [number, number, number, number]) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Picture Placeholder ${idx}"/><p:cNvSpPr/><p:nvPr><p:ph type="pic" idx="${idx}"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(...box)}</p:spPr></p:sp>`;

const BRAND_FONT = 'Brand Sans';
const BRAND_RED = 'C00000';
const BRAND_GREEN = '00A050';
const BRAND_NAVY = '1A2B3C';
const BODY_GREY = '595959';
const PILL_ORANGE = 'D2691E'; // used ONLY by the pill group, so a match can't come from elsewhere
const CONNECTOR_TEAL = '138085'; // used ONLY by the connector

// Slide master: Office-default theme, brand lives in txStyles; logo (top right) + red header rule.
const MASTER =
  XML + `<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="F7F7F7"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${GRP_NV}` +
  ph(2, 'Title Placeholder 1', 'title', null, [60, 40, 1160, 90]) +
  ph(3, 'Text Placeholder 2', 'body', '1', [60, 160, 1160, 480]) +
  `<p:pic><p:nvPicPr><p:cNvPr id="4" name="Logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/></p:blipFill>` +
  `<p:spPr>${xfrm(1100, 20, 140, 50)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="5" name="Header Rule"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(60, 136, 1160, 4)}` +
  `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${BRAND_RED}"/></a:solidFill></p:spPr></p:sp>` +
  `</p:spTree></p:cSld>` +
  `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
  `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId11"/></p:sldLayoutIdLst>` +
  `<p:txStyles>` +
  `<p:titleStyle><a:lvl1pPr><a:defRPr sz="3600" b="1"><a:solidFill><a:srgbClr val="${BRAND_NAVY}"/></a:solidFill><a:latin typeface="${BRAND_FONT}"/></a:defRPr></a:lvl1pPr></p:titleStyle>` +
  `<p:bodyStyle><a:lvl1pPr><a:defRPr sz="2000"><a:solidFill><a:srgbClr val="${BODY_GREY}"/></a:solidFill><a:latin typeface="${BRAND_FONT}"/></a:defRPr></a:lvl1pPr></p:bodyStyle>` +
  `<p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle>` +
  `</p:txStyles></p:sldMaster>`;

const layout = (name: string, body: string) =>
  XML + `<p:sldLayout ${NS}><p:cSld name="${name}"><p:spTree>${GRP_NV}${body}</p:spTree></p:cSld>` +
  `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;

const LAYOUTS: Record<number, string> = {
  1: layout('Title Slide', ph(2, 'Title 1', 'ctrTitle', null, [140, 230, 1000, 140]) + ph(3, 'Subtitle 2', 'subTitle', '1', [140, 390, 1000, 70])),
  2: layout('Title and Content', ph(2, 'Title 1', 'title', null) + ph(3, 'Content 2', 'body', '1')),
  3: layout('Two Content', ph(2, 'Title 1', 'title', null) + ph(3, 'Left 2', 'body', '1', [60, 160, 560, 480]) + ph(4, 'Right 3', 'body', '2', [660, 160, 560, 480])),
  4: layout('Logo Wall', ph(2, 'Title 1', 'title', null) + picPh(3, '10', [100, 200, 300, 150]) + picPh(4, '11', [440, 200, 300, 150])),
};

const sld = (body: string) => XML + `<p:sld ${NS}><p:cSld><p:spTree>${GRP_NV}${body}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
const run = (t: string, rPr = '<a:rPr lang="en-US"/>') => `<a:r>${rPr}<a:t>${t}</a:t></a:r>`;

// Slide 2 content shapes
const PILL_GROUP =
  `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="20" name="Pill Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
  `<p:grpSpPr>${xfrm(800, 200, 380, 100).replace('</a:xfrm>', `<a:chOff x="${E(800)}" y="${E(200)}"/><a:chExt cx="${E(380)}" cy="${E(100)}"/></a:xfrm>`)}` +
  `<a:solidFill><a:srgbClr val="${PILL_ORANGE}"/></a:solidFill></p:grpSpPr>` +
  // the pill: theme style says accent1 (Office blue) — the GROUP fill must win
  `<p:sp><p:nvSpPr><p:cNvPr id="21" name="Pill"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(800, 200, 380, 100)}` +
  `<a:prstGeom prst="flowChartTerminator"><a:avLst/></a:prstGeom><a:grpFill/><a:ln><a:noFill/></a:ln></p:spPr>` +
  `<p:style><a:lnRef idx="2"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>` +
  `<a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></p:style></p:sp>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="22" name="Pill Label"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(840, 225, 300, 50)}` +
  `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:grpFill/></p:spPr>` +
  `<p:txBody><a:bodyPr/><a:lstStyle/><a:p>${run('Project Alpha', '<a:rPr lang="en-US" sz="1600"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr>')}</a:p></p:txBody></p:sp>` +
  `</p:grpSp>`;
const ICON =
  `<p:sp><p:nvSpPr><p:cNvPr id="30" name="Freeform Icon"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(800, 340, 80, 80)}` +
  `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst>` +
  `<a:path w="100" h="100"><a:moveTo><a:pt x="50" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="100"/></a:lnTo>` +
  `<a:lnTo><a:pt x="0" y="100"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom>` +
  `<a:solidFill><a:srgbClr val="${BRAND_GREEN}"/></a:solidFill></p:spPr></p:sp>`;
const ARROW =
  `<p:sp><p:nvSpPr><p:cNvPr id="31" name="Right Arrow"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(900, 340, 160, 80)}` +
  `<a:prstGeom prst="rightArrow"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${BRAND_NAVY}"/></a:solidFill></p:spPr></p:sp>`;
const CONNECTOR =
  `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="32" name="Connector"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm(800, 450, 380, 0)}` +
  `<a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="19050"><a:solidFill><a:srgbClr val="${CONNECTOR_TEAL}"/></a:solidFill></a:ln></p:spPr></p:cxnSp>`;
// A diagram-like group (custGeom child) — the importer used to emit ONE raster gap for it.
const DIAGRAM_GROUP =
  `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="40" name="Diagram"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
  `<p:grpSpPr>${xfrm(660, 300, 200, 100).replace('</a:xfrm>', `<a:chOff x="0" y="0"/><a:chExt cx="${E(200)}" cy="${E(100)}"/></a:xfrm>`)}</p:grpSpPr>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="41" name="Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(0, 0, 90, 100)}` +
  `<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${BRAND_NAVY}"/></a:solidFill></p:spPr></p:sp>` +
  `<p:sp><p:nvSpPr><p:cNvPr id="42" name="Chevron Path"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(110, 0, 90, 100)}` +
  `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst>` +
  `<a:path w="90" h="100"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="60" y="0"/></a:lnTo><a:lnTo><a:pt x="90" y="50"/></a:lnTo>` +
  `<a:lnTo><a:pt x="60" y="100"/></a:lnTo><a:lnTo><a:pt x="0" y="100"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom>` +
  `<a:solidFill><a:srgbClr val="${BRAND_RED}"/></a:solidFill></p:spPr></p:sp></p:grpSp>`;

// SmartArt: a diagram frame; PowerPoint stores the drawn shapes in ppt/diagrams/drawingN.xml.
const SMARTART_PURPLE = '7B2CBF';
const SMARTART_FRAME =
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Diagram 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
  `<p:xfrm><a:off x="${E(700)}" y="${E(500)}"/><a:ext cx="${E(400)}" cy="${E(150)}"/></p:xfrm>` +
  `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">` +
  `<dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rId20" r:lo="rId21" r:qs="rId22" r:cs="rId23"/>` +
  `</a:graphicData></a:graphic></p:graphicFrame>`;
const DSP = 'xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const dspChevron = (x: number, label: string) =>
  `<dsp:sp modelId="{${label}}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr>` +
  `<dsp:spPr><a:xfrm><a:off x="${E(x)}" y="0"/><a:ext cx="${E(180)}" cy="${E(150)}"/></a:xfrm><a:prstGeom prst="chevron"><a:avLst/></a:prstGeom>` +
  `<a:solidFill><a:srgbClr val="${SMARTART_PURPLE}"/></a:solidFill></dsp:spPr>` +
  `<dsp:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US"/><a:t>${label}</a:t></a:r></a:p></dsp:txBody>` +
  `<dsp:txXfrm><a:off x="${E(x + 40)}" y="0"/><a:ext cx="${E(100)}" cy="${E(150)}"/></dsp:txXfrm></dsp:sp>`;
const SMARTART_DATA = XML + `<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" ${DSP}><dgm:ptLst/>` +
  `<dgm:extLst><a:ext uri="http://schemas.microsoft.com/office/drawing/2008/diagram"><dsp:dataModelExt relId="rId24" minVer="http://schemas.openxmlformats.org/drawingml/2006/diagram"/></a:ext></dgm:extLst></dgm:dataModel>`;
const SMARTART_DRAWING = XML + `<dsp:drawing ${DSP}><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>` +
  dspChevron(0, 'Plan') + dspChevron(220, 'Build') + `</dsp:spTree></dsp:drawing>`;

// A native column chart (2 series), with the data PowerPoint caches in the chart part.
const CHART_FRAME =
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="8" name="Chart 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
  `<p:xfrm><a:off x="${E(800)}" y="${E(380)}"/><a:ext cx="${E(400)}" cy="${E(260)}"/></p:xfrm>` +
  `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">` +
  `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId30"/></a:graphicData></a:graphic></p:graphicFrame>`;
const chartSer = (i: number, name: string, color: string, vals: number[]) =>
  `<c:ser><c:idx val="${i}"/><c:order val="${i}"/><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${name}</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
  `<c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></c:spPr>` +
  `<c:cat><c:strRef><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt></c:strCache></c:strRef></c:cat>` +
  `<c:val><c:numRef><c:numCache><c:ptCount val="2"/>${vals.map((v, k) => `<c:pt idx="${k}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:val></c:ser>`;
const CHART_XML = XML + `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart>` +
  `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>Revenue</a:t></a:r></a:p></c:rich></c:tx></c:title>` +
  `<c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>` +
  chartSer(0, '2025', BRAND_NAVY, [10, 12.5]) + chartSer(1, '2026', BRAND_GREEN, [11, 15]) +
  `</c:barChart></c:plotArea></c:chart></c:chartSpace>`;

const SLIDES: Array<{ layout: number; body: string; notes?: string; media?: Array<[string, string]> }> = [
  { layout: 1, body: ph(2, 'Title 1', 'ctrTitle', null, undefined, 'Acme Quarterly Review') + ph(3, 'Subtitle 2', 'subTitle', '1', undefined, 'Sales team, Q3') },
  {
    layout: 2,
    body:
      ph(2, 'Title 1', 'title', null, undefined, 'Our Services') +
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(60, 160, 700, 300)}</p:spPr>` +
      `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr marL="285750" indent="-285750"><a:buChar char="•"/></a:pPr>${run('Consulting')}</a:p>` +
      `<a:p><a:pPr marL="285750" indent="-285750"><a:buChar char="•"/></a:pPr>${run('Delivery')}</a:p></p:txBody></p:sp>` +
      PILL_GROUP + ICON + ARROW + CONNECTOR + DIAGRAM_GROUP,
    notes: 'Mention the new pricing.',
  },
  {
    layout: 4,
    // picture placeholders WITHOUT their own xfrm: geometry comes from the layout (pic#10/#11)
    body:
      ph(2, 'Title 1', 'title', null, undefined, 'Clients') +
      `<p:pic><p:nvPicPr><p:cNvPr id="3" name="Client A"/><p:cNvPicPr/><p:nvPr><p:ph type="pic" idx="10"/></p:nvPr></p:nvPicPr>` +
      `<p:blipFill><a:blip r:embed="rId3"/></p:blipFill><p:spPr/></p:pic>` +
      `<p:pic><p:nvPicPr><p:cNvPr id="4" name="Client B"/><p:cNvPicPr/><p:nvPr><p:ph type="pic" idx="11"/></p:nvPr></p:nvPicPr>` +
      // cropped: only the middle half of the picture shows (a:srcRect)
      `<p:blipFill><a:blip r:embed="rId4"/><a:srcRect l="25000" r="25000"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr/></p:pic>` +
      CHART_FRAME,
    media: [['rId3', 'clientA.png'], ['rId4', 'clientB.png'], ['rId30', 'CHART']],
  },
  {
    layout: 3,
    body:
      ph(2, 'Title 1', 'title', null, undefined, 'Before and After') + ph(3, 'Left 2', 'body', '1', undefined, 'Old way') +
      // a price split over number-like runs, as PowerPoint writes it after editing
      `<p:sp><p:nvSpPr><p:cNvPr id="4" name="Right 3"/><p:cNvSpPr/><p:nvPr><p:ph idx="2"/></p:nvPr></p:nvSpPr><p:spPr/>` +
      `<p:txBody><a:bodyPr/><a:lstStyle/><a:p>${run('2')}${run('0')}${run('.000')}${run(' € / 007')}</a:p></p:txBody></p:sp>` +
      SMARTART_FRAME,
    media: [['rId20', 'SMARTART_DATA'], ['rId24', 'SMARTART_DRAWING']],
  },
];

// Small solid PNGs (valid images so the renderer/exporter can load them).
const PNG = (rgb: [number, number, number]) => {
  // Tiny valid PNG built by hand: IHDR RGB + IDAT (zlib stored block) + IEND.
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const N = 16; // 16x16 solid colour
  const ihdr = Buffer.from([0, 0, 0, N, 0, 0, 0, N, 8, 2, 0, 0, 0]);
  const raw = Buffer.concat(Array.from({ length: N }, () => Buffer.from([0, ...Array.from({ length: N }, () => rgb).flat()])));
  const adler = (() => {
    let a = 1, b = 0;
    for (const x of raw) { a = (a + x) % 65521; b = (b + a) % 65521; }
    const o = Buffer.alloc(4);
    o.writeUInt32BE(((b << 16) | a) >>> 0);
    return o;
  })();
  const len = Buffer.alloc(4);
  len.writeUInt16LE(raw.length, 0);
  len.writeUInt16LE(~raw.length & 0xffff, 2);
  const zlib = Buffer.concat([Buffer.from([0x78, 0x01, 0x01]), len, raw, adler]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib), chunk('IEND', Buffer.alloc(0))]);
};

async function buildFixturePptx(): Promise<Buffer> {
  const zip = new JSZip();
  // Notes-master theme FIRST in zip order (as PowerPoint often writes it): it must not be
  // mistaken for the deck theme.
  zip.file('ppt/theme/theme3.xml', theme('Notes Theme', 'Notes Serif', 'Notes Serif', '123456'));
  zip.file('ppt/theme/theme1.xml', theme('Office Theme', 'Calibri Light', 'Calibri', '5B9BD5'));
  zip.file('ppt/presentation.xml',
    XML + `<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    `<p:sldIdLst>${SLIDES.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${10 + i}"/>`).join('')}</p:sldIdLst>` +
    `<p:sldSz cx="${E(1280)}" cy="${E(720)}"/><p:notesSz cx="6858000" cy="9144000"/>` +
    // the brand font is embedded, as PowerPoint does it (an MTX-compressed EOT subset)
    `<p:embeddedFontLst><p:embeddedFont><p:font typeface="${BRAND_FONT}"/><p:regular r:id="rId40"/></p:embeddedFont></p:embeddedFontLst></p:presentation>`);
  zip.file('ppt/_rels/presentation.xml.rels', rels([
    ['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'],
    ...SLIDES.map((_, i) => [`rId${10 + i}`, 'slide', `slides/slide${i + 1}.xml`] as [string, string, string]),
    ['rId30', 'theme', 'theme/theme1.xml'],
    ['rId40', 'font', 'fonts/font1.fntdata'],
  ]));
  zip.file('ppt/fonts/font1.fntdata', Buffer.from('EOT-subset-placeholder'));
  zip.file('ppt/slideMasters/slideMaster1.xml', MASTER);
  zip.file('ppt/slideMasters/_rels/slideMaster1.xml.rels', rels([
    ['rId1', 'theme', '../theme/theme1.xml'],
    ['rId2', 'image', '../media/logo.png'],
    ...Object.keys(LAYOUTS).map((n) => [`rId1${n}`, 'slideLayout', `../slideLayouts/slideLayout${n}.xml`] as [string, string, string]),
  ]));
  for (const [n, xml] of Object.entries(LAYOUTS)) {
    zip.file(`ppt/slideLayouts/slideLayout${n}.xml`, xml);
    zip.file(`ppt/slideLayouts/_rels/slideLayout${n}.xml.rels`, rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]));
  }
  SLIDES.forEach((s, i) => {
    zip.file(`ppt/slides/slide${i + 1}.xml`, sld(s.body));
    const list: Array<[string, string, string]> = [['rId1', 'slideLayout', `../slideLayouts/slideLayout${s.layout}.xml`]];
    for (const [id, file] of s.media ?? []) {
      if (file === 'SMARTART_DATA') list.push([id, 'diagramData', '../diagrams/data1.xml']);
      else if (file === 'SMARTART_DRAWING') list.push([id, 'diagramDrawing', '../diagrams/drawing1.xml']);
      else if (file === 'CHART') list.push([id, 'chart', '../charts/chart1.xml']);
      else list.push([id, 'image', `../media/${file}`]);
    }
    if (s.notes) list.push(['rId9', 'notesSlide', `../notesSlides/notesSlide${i + 1}.xml`]);
    zip.file(`ppt/slides/_rels/slide${i + 1}.xml.rels`, rels(list));
    if (s.notes)
      zip.file(`ppt/notesSlides/notesSlide${i + 1}.xml`,
        XML + `<p:notes ${NS}><p:cSld><p:spTree>${GRP_NV}` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>` +
        `<p:txBody><a:bodyPr/><a:lstStyle/><a:p>${run(s.notes)}</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`);
  });
  zip.file('ppt/charts/chart1.xml', CHART_XML);
  zip.file('ppt/diagrams/data1.xml', SMARTART_DATA);
  zip.file('ppt/diagrams/drawing1.xml', SMARTART_DRAWING);
  zip.file('ppt/media/logo.png', PNG([0xc0, 0, 0]));
  zip.file('ppt/media/clientA.png', PNG([0, 0x80, 0]));
  zip.file('ppt/media/clientB.png', PNG([0, 0, 0x80]));
  return zip.generateAsync({ type: 'nodebuffer' });
}

// ---------------------------------------------------------------------------
// Shared import (one import for all element tests)
// ---------------------------------------------------------------------------
let work: string;
let pptxPath: string;
let deckSrc: string;
let master: Master;
let ir: DeckIR;
let report: string;
let warnings: string[];
let fontsToUpload: { family: string; embedded: boolean }[];
const slideHtml = (i: number) => ir.slides[i].regions.map((r) => r.html).join('\n');
const layoutsOf = () => Object.keys(master.layouts ?? {});
/** True when some slot anchor matches a fixture box (x,y,w,h in fixture units) within 0.3% —
 *  the importer rounds to whole design-space px, i.e. up to 0.5px off. */
const hasAnchor = (box: [number, number, number, number], layouts: unknown = master.layouts) => {
  const want = [box[0] / 12.8, box[1] / 7.2, box[2] / 12.8, box[3] / 7.2];
  return [...JSON.stringify(layouts).matchAll(/"anchor":"([\d.]+)% ([\d.]+)% ([\d.]+)% ([\d.]+)%"/g)].some((m) =>
    want.every((v, i) => Math.abs(Number(m[i + 1]) - v) < 0.3),
  );
};
/** The slot (in any slideN layout) anchored at a fixture box. */
const slotAt = (box: [number, number, number, number]): { type: string; style?: Record<string, string> } | undefined => {
  for (const [name, L] of Object.entries(master.layouts ?? {})) {
    if (!/^slide\d+$/.test(name)) continue;
    for (const slot of Object.values(L.slots)) if (hasAnchor(box, { slot })) return slot;
  }
  return undefined;
};
const norm = (c: string | undefined) => (c ?? '').toUpperCase().replace('#', '');
const paletteHas = (hex: string) => Object.values(master.colors?.palette ?? {}).some((v) => norm(String(v)) === hex);
const roleValue = (role: string): string => {
  const raw = String(master.colors?.roles?.[role] ?? '');
  const m = raw.match(/^\{palette\.(\w+)\}$/);
  return norm(m ? String(master.colors?.palette?.[m[1]]) : raw);
};

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'slaide-fidelity-'));
  pptxPath = join(work, 'acme.pptx');
  writeFileSync(pptxPath, await buildFixturePptx());
  // Exactly what the hosted /v1/import route runs.
  const res = await importDeck(pptxPath, join(work, 'imp'), { fidelity: 'reconstruct' });
  deckSrc = readFileSync(res.deckPath, 'utf8');
  master = yaml.load(readFileSync(res.masterPath, 'utf8')) as Master;
  ir = compile(parseDeck(deckSrc), master);
  report = res.report;
  warnings = res.warnings;
  fontsToUpload = res.fontsToUpload;
});
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. IMPORT  (PPTX -> Slaide)
// ---------------------------------------------------------------------------
describe('import: PPTX -> Slaide', () => {
  test('shapes: count in = count out (one slot per drawn source shape, design layer included)', () => {
    // slide 1: logo, rule, title, subtitle | slide 2: logo, rule, title, body, pill, label, icon,
    // arrow, connector, diagram box, diagram chevron | slide 3: logo, rule, title, 2 client logos |
    // slide 4: logo, rule, title, left, right + SmartArt 2 x (chevron outline + its label)
    const counts = [1, 2, 3, 4].map((n) => Object.keys(master.layouts?.[`slide${n}`]?.slots ?? {}).length);
    expect(counts).toEqual([4, 11, 6, 9]);
  });

  test('shapes: every source shape is drawn — no gaps (raster unavailable)', () => {
    expect(report).not.toMatch(/left as gaps/);
    expect(warnings.join('\n')).not.toMatch(/left as a gap/);
  });

  test('shapes: SmartArt is drawn from its stored drawing (shapes + text), not a gap', () => {
    const h = slideHtml(3);
    expect(h).toMatch(/<svg[^>]*>[\s\S]*fill="#7B2CBF"/i); // SMARTART_PURPLE
    expect(h.replace(/<[^>]+>/g, ' ')).toMatch(/Plan[\s\S]*Build/);
    expect(hasAnchor([700, 500, 180, 150])).toBe(true);
    expect(hasAnchor([920, 500, 180, 150])).toBe(true);
    expect(hasAnchor([740, 500, 100, 150])).toBe(true); // label in its own text rectangle (dsp:txXfrm)
  });

  test('charts: a native chart becomes an editable chart with its data, series colours and title', () => {
    const m = deckSrc.match(/```echart\n(.+)\n```/);
    expect(m).not.toBeNull();
    const opt = JSON.parse(m![1]);
    expect(opt.title.text).toBe('Revenue');
    expect(opt.xAxis.data).toEqual(['Q1', 'Q2']);
    expect(opt.series.map((x: any) => [x.type, x.name, x.data])).toEqual([['bar', '2025', [10, 12.5]], ['bar', '2026', [11, 15]]]);
    expect(norm(opt.series[0].itemStyle.color)).toBe(BRAND_NAVY);
    expect(ir.warnings.map((w) => w.code)).not.toContain('bad-chart');
    expect(hasAnchor([800, 380, 400, 260])).toBe(true);
  });

  test('shapes: freeform icon (custGeom) drawn as a vector path in its colour', () => {
    const h = slideHtml(1);
    expect(h).toMatch(/<svg[^>]*>[\s\S]*<path[^>]*fill="#00A050"/i);
  });

  test('shapes: preset arrow keeps its outline (not a plain rectangle)', () => {
    const h = slideHtml(1);
    // an arrow drawn as a path/polygon in navy
    expect(h).toMatch(/<svg[^>]*>[\s\S]*<(path|polygon)[^>]*fill="#1A2B3C"/i);
  });

  test('shapes: pill (flowChartTerminator) keeps its fully rounded ends', () => {
    // pill is 380x100 units = 285x75 px: radius must be half the height
    expect(slotAt([800, 200, 380, 100])?.style?.radius).toBe('38px');
  });

  test('shapes: straight connector drawn as a line in its colour', () => {
    // a 1.5px line is centred on its path: compare against the 2-unit band around y=450
    const line = slotAt([800, 449, 380, 2]);
    expect(norm(line?.style?.bg)).toBe(CONNECTOR_TEAL);
  });

  test('fills: group fill (<a:grpFill/>) wins over the theme style colour', () => {
    // the pill takes the group's orange — not its theme style colour (Office accent1 #5B9BD5)
    expect(norm(slotAt([800, 200, 380, 100])?.style?.bg)).toBe(PILL_ORANGE);
    expect(JSON.stringify(master.layouts)).not.toMatch(/#5B9BD5/i);
  });

  test('colours: palette comes from the slide master’s theme, not the first theme in the zip', () => {
    expect(paletteHas('123456')).toBe(false); // the notes-master theme
  });

  test('colours: brand colours become master roles (accent / heading / text)', () => {
    expect(roleValue('accent')).toBe(BRAND_RED);
    expect(roleValue('heading')).toBe(BRAND_NAVY);
    expect(roleValue('text')).toBe(BODY_GREY);
  });

  test('fonts: master display/body fonts are the brand font from the slide master, not the theme default', () => {
    expect((master.fonts as any)?.display?.family).toBe(BRAND_FONT);
    expect((master.fonts as any)?.sans?.family).toBe(BRAND_FONT);
  });

  test('fonts: a brand font the web cannot load is reported for upload (embedded subset detected)', () => {
    expect(fontsToUpload).toEqual([{ family: BRAND_FONT, embedded: true }]);
    expect(report).toContain(`Brand font "${BRAND_FONT}"`);
  });

  test('fonts: inline run fonts are kept on imported slides', () => {
    expect(slideHtml(0)).toContain(BRAND_FONT);
  });

  test('images: master logo placed on every slide at its position', () => {
    for (let i = 0; i < ir.slides.length; i++) expect(slideHtml(i)).toContain('logo.png');
    expect(hasAnchor([1100, 20, 140, 50])).toBe(true);
  });

  test('images: picture placeholder without its own xfrm is placed at the layout box', () => {
    const h = slideHtml(2);
    expect(h).toContain('clientA.png');
    expect(h).toContain('clientB.png');
    expect(hasAnchor([100, 200, 300, 150])).toBe(true);
    expect(hasAnchor([440, 200, 300, 150])).toBe(true);
  });

  test('images: a picture is sized to its frame, not its natural pixel size', () => {
    expect(deckSrc).toContain('![](assets/clientA.png){width=100% height=100%}');
    expect(slideHtml(2)).toMatch(/<img[^>]*clientA\.png[^>]*style="[^"]*width:\s*100%/);
  });

  test('layouts: the PowerPoint layouts are kept as named layouts, keyed by purpose', () => {
    const names = layoutsOf();
    expect(names).toEqual(expect.arrayContaining(['cover', 'title-content', 'two-cols']));
    expect(names.indexOf('title-content')).toBe(0); // the default for a slide that names no layout
  });

  test('layouts: named layouts map placeholders to semantic slots (title / subtitle / body / image)', () => {
    const tc = master.layouts?.['title-content'];
    expect(tc && Object.values(tc.slots).map((s) => s.type)).toEqual(expect.arrayContaining(['title', 'body']));
    const ts = master.layouts?.cover;
    expect(ts && Object.values(ts.slots).map((s) => s.type)).toEqual(expect.arrayContaining(['title', 'subtitle']));
    expect(Object.keys(master.layouts?.['two-cols']?.slots ?? {})).toEqual(expect.arrayContaining(['title', 'left', 'right']));
  });

  test('text: content, size and position of a title survive', () => {
    const h = slideHtml(0);
    expect(h).toContain('Acme Quarterly Review');
    expect(h).toMatch(/font-size:36px/); // 36pt (1pt = 1px in the import design space)
    expect(hasAnchor([140, 230, 1000, 140])).toBe(true);
  });

  test('text: number-like runs keep their exact characters ("20.000 € / 007")', () => {
    expect(slideHtml(3).replace(/<[^>]+>/g, '')).toContain('20.000 € / 007');
  });

  test('text: bullets and speaker notes survive', () => {
    expect(deckSrc).toMatch(/- .*Consulting/);
    expect(deckSrc).toContain('??? Mention the new pricing.');
  });

  test('backgrounds: slide-master background colour is applied', () => {
    expect(JSON.stringify(master.backgrounds ?? {})).toMatch(/#F7F7F7/i);
  });

  test('decoration: slide-master header rule is drawn on the slides', () => {
    expect(hasAnchor([60, 136, 1160, 4])).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. NEW DECK on the imported theme (deterministic: no LLM — what an author/agent gets)
// ---------------------------------------------------------------------------
describe('new deck on the imported theme', () => {
  const NEW_DECK = `---\ntitle: Q3 update\n---\nlayout: title-content\n---\n:: title ::\nQ3 update\n\n:: body ::\n- Pipeline up 20%\n`;
  let out: DeckIR;
  beforeAll(() => {
    out = compile(parseDeck(NEW_DECK), master);
  });

  test('new deck: brand fonts in the tokens', () => {
    expect(Object.values(out.tokens).join(' ')).toContain(BRAND_FONT);
  });

  test('new deck: brand accent and heading colours in the tokens', () => {
    expect(norm(out.tokens['--color-accent'])).toBe(BRAND_RED);
    expect(norm(out.tokens['--color-heading'])).toBe(BRAND_NAVY);
  });

  test('new deck: a named layout is used (no unknown-layout fallback)', () => {
    expect(out.warnings.map((w) => w.message).join('\n')).not.toMatch(/layout/i);
  });

  // The layout's design layer (master background + logo + rules) is the named layout's background.
  const designLayer = () => {
    const bg = out.slides[0].background as { type?: string; src?: string } | null;
    expect(bg?.type).toBe('image');
    return readFileSync(join(work, 'imp', String(bg!.src)), 'utf8');
  };

  test('new deck: the company logo appears', () => {
    expect(designLayer()).toMatch(/<image href="data:image\/png;base64,[^"]+" x="[\d.]+" y="[\d.]+"/);
  });

  test('new deck: the master decoration (header rule) and background colour appear', () => {
    const svg = designLayer();
    expect(svg).toMatch(/fill="#C00000"/i);
    expect(svg).toMatch(/fill="#F7F7F7"/i);
  });

  test('new deck: text lands in the layout title box (not an old slide position)', () => {
    // title-content inherits the MASTER title box (60,40,1160,90)
    expect(hasAnchor([60, 40, 1160, 90], { tc: master.layouts?.['title-content']?.slots.title })).toBe(true);
    expect(out.slides[0].regions.some((r) => r.name === 'title' && r.html.includes('Q3 update'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2b. UPLOADED BRAND FONT (provider: file) — what the theme gets after the font upload
// ---------------------------------------------------------------------------
const TTF_DIR = fileURLToPath(new URL('../../node_modules/pdfjs-dist/standard_fonts/', import.meta.url));
const hasTtf = existsSync(join(TTF_DIR, 'LiberationSans-Regular.ttf'));
const UPLOADED = 'Liberation Sans';
function withUploadedFont(m: Master): Master {
  const face = {
    family: UPLOADED,
    provider: 'file' as const,
    files: [
      { src: 'assets/LiberationSans-Regular.ttf', weight: 400 },
      { src: 'assets/LiberationSans-Bold.ttf', weight: 700 },
    ],
  };
  return { ...m, fonts: { ...(m.fonts ?? {}), display: face, sans: face } };
}

describe.skipIf(!hasTtf)('uploaded brand font', () => {
  let out: DeckIR;
  beforeAll(() => {
    for (const f of ['LiberationSans-Regular.ttf', 'LiberationSans-Bold.ttf']) copyFileSync(join(TTF_DIR, f), join(work, 'imp', 'assets', f));
    out = compile(parseDeck(`---
title: Q3
---
layout: title-content
---
:: title ::
Q3 update
`), withUploadedFont(master));
  });

  test('uploaded font: rendered through @font-face (regular + bold)', () => {
    expect(out.fontCss).toContain(`font-family:"${UPLOADED}";src:url("assets/LiberationSans-Regular.ttf") format("truetype");font-weight:400`);
    expect(out.fontCss).toContain('LiberationSans-Bold.ttf');
  });

  test('uploaded font: no "non-embeddable font" warning for TTF files', () => {
    expect(out.warnings.map((w) => w.code)).not.toContain('non-embeddable-font');
  });
});

// ---------------------------------------------------------------------------
// 3. EXPORT (Slaide -> PPTX) and ROUND TRIPS — need Playwright (Chromium) to measure.
// ---------------------------------------------------------------------------
const hasPlaywright = await (async () => {
  try {
    const pw = await import('playwright');
    const b = await pw.chromium.launch();
    await b.close();
    return true;
  } catch {
    return false;
  }
})();

async function slideXmls(pptx: string): Promise<{ zip: JSZip; slides: string[]; notes: string[] }> {
  const zip = await JSZip.loadAsync(readFileSync(pptx));
  const pres = await zip.file('ppt/presentation.xml')!.async('string');
  const relsXml = await zip.file('ppt/_rels/presentation.xml.rels')!.async('string');
  const relMap: Record<string, string> = {};
  for (const m of relsXml.matchAll(/Id="([^"]+)"[^>]*Target="([^"]+)"/g)) relMap[m[1]] = m[2];
  const slides: string[] = [];
  for (const m of pres.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g)) slides.push(await zip.file('ppt/' + relMap[m[1]].replace(/^\//, '').replace(/^ppt\//, ''))!.async('string'));
  const notes: string[] = [];
  for (const f of Object.keys(zip.files).filter((f) => /ppt\/notesSlides\/notesSlide\d+\.xml$/.test(f))) notes.push(await zip.file(f)!.async('string'));
  return { zip, slides, notes };
}

// A small native Slaide deck with each element, for the export direction.
const NATIVE_MASTER = `schema: slaide/1
name: native
canvas: { aspect: '16:9', width: 1280, height: 720 }
fonts:
  display: { family: Inter, provider: google, weights: [400, 700] }
  sans: { family: Inter, provider: google, weights: [400] }
colors:
  palette: { brand: '#C00000', ink: '#1A2B3C', paper: '#FFFFFF' }
  roles: { background: '{palette.paper}', text: '{palette.ink}', heading: '{palette.ink}', accent: '{palette.brand}', muted: '#595959' }
layouts:
  content:
    areas: [title, body]
    rows: auto 1fr
    cols: 1fr
    slots:
      title: { type: title }
      body: { type: body }
`;
const NATIVE_DECK = `---\nmaster: ./master.slaide.yaml\ntitle: Native\n---\nlayout: content\n---\n:: title ::\nNative Title\n\n:: body ::\n- First point\n- <span style="color:#C00000">Red word</span>\n\n![](assets/pic.png)\n\n??? Native speaker note\n`;

describe.skipIf(!hasPlaywright)('export: Slaide -> PPTX', () => {
  let x: Awaited<ReturnType<typeof slideXmls>>;
  beforeAll(async () => {
    const dir = join(work, 'native');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'master.slaide.yaml'), NATIVE_MASTER);
    writeFileSync(join(dir, 'deck.slaide'), NATIVE_DECK);
    writeFileSync(join(dir, 'assets', 'pic.png'), PNG([0, 0x80, 0]));
    const { exportPptx } = await import('../src/export-pptx/pptx.js');
    await exportPptx(join(dir, 'deck.slaide'), { out: join(dir, 'out.pptx'), embedFonts: false });
    x = await slideXmls(join(dir, 'out.pptx'));
  }, 120000);

  test('export: text content is editable text', () => {
    expect(x.slides[0]).toContain('Native Title');
    expect(x.slides[0]).toContain('First point');
  });
  test('export: colours (heading ink, inline red run)', () => {
    expect(x.slides[0]).toContain('1A2B3C');
    expect(x.slides[0]).toContain('C00000');
  });
  test('export: fonts', () => {
    expect(x.slides[0]).toMatch(/typeface="Inter/);
  });
  test('export: images', () => {
    expect(Object.keys(x.zip.files).some((f) => /ppt\/media\//.test(f))).toBe(true);
  });
  test('export: theme carries the brand (accent colour + fonts), not the Office theme', async () => {
    const theme = await x.zip.file('ppt/theme/theme1.xml')!.async('string');
    expect(theme).toMatch(/<a:accent1><a:srgbClr val="C00000"\/><\/a:accent1>/);
    expect(theme).toMatch(/<a:majorFont>\s*<a:latin typeface="Inter"/);
    expect(theme).not.toMatch(/typeface="Calibri/);
  });
  test('export: speaker notes', () => {
    expect(x.notes.join('')).toContain('Native speaker note');
  });
  test('export: master/layouts become PowerPoint layouts (named)', async () => {
    const layoutNames: string[] = [];
    for (const f of Object.keys(x.zip.files).filter((f) => /slideLayouts\/slideLayout\d+\.xml$/.test(f)))
      layoutNames.push(((await x.zip.file(f)!.async('string')).match(/<p:cSld name="([^"]*)"/) ?? [])[1] ?? '');
    expect(layoutNames).toContain('content');
  });
});

describe.skipIf(!hasPlaywright)('round trip: PPTX -> Slaide -> PPTX', () => {
  let x: Awaited<ReturnType<typeof slideXmls>>;
  beforeAll(async () => {
    const { exportPptx } = await import('../src/export-pptx/pptx.js');
    await exportPptx(join(work, 'imp', 'deck.slaide'), { out: join(work, 'rt.pptx'), embedFonts: false });
    x = await slideXmls(join(work, 'rt.pptx'));
  }, 120000);

  test('round trip: text content', () => {
    expect(x.slides[0]).toContain('Acme Quarterly Review');
  });
  test('round trip: brand font name kept', () => {
    expect(x.slides.join('')).toContain(BRAND_FONT);
  });
  test('round trip: group-filled pill keeps its colour', () => {
    expect(x.slides[1]).toContain(PILL_ORANGE);
  });
  test('round trip: logo image kept (same bytes)', async () => {
    const logo = PNG([0xc0, 0, 0]);
    let same = false;
    for (const f of Object.keys(x.zip.files).filter((f) => /ppt\/media\/./.test(f)))
      if (Buffer.compare(await x.zip.file(f)!.async('nodebuffer'), logo) === 0) same = true;
    expect(same).toBe(true);
  });
  test('round trip: theme carries the imported brand (fonts + accent)', async () => {
    const theme = await x.zip.file('ppt/theme/theme1.xml')!.async('string');
    expect(theme).toMatch(/<a:majorFont>\s*<a:latin typeface="Brand Sans"/);
    expect(theme).toMatch(new RegExp(`<a:accent1><a:srgbClr val="${BRAND_RED}"/></a:accent1>`));
  });
  test('round trip: a cropped picture stays cropped (a:srcRect), not the whole image', () => {
    const m = x.slides[2].match(/<a:srcRect l="(\d+)" r="(\d+)"/);
    expect(m).not.toBeNull();
    expect(Math.abs(Number(m![1]) - 25000)).toBeLessThan(1500);
    expect(Math.abs(Number(m![2]) - 25000)).toBeLessThan(1500);
  });
  test('round trip: speaker notes', () => {
    expect(x.notes.join('')).toContain('Mention the new pricing.');
  });
  test('round trip: original layout names come back', async () => {
    const names: string[] = [];
    for (const f of Object.keys(x.zip.files).filter((f) => /slideLayouts\/slideLayout\d+\.xml$/.test(f)))
      names.push(((await x.zip.file(f)!.async('string')).match(/<p:cSld name="([^"]*)"/) ?? [])[1] ?? '');
    expect(names).toEqual(expect.arrayContaining(['Title Slide', 'Title and Content']));
  });
});

describe.skipIf(!hasPlaywright || !hasTtf)('export: uploaded brand font', () => {
  test('export: an uploaded TTF brand font is embedded in the .pptx', async () => {
    const dir = join(work, 'imp');
    writeFileSync(join(dir, 'font-master.slaide.yaml'), yaml.dump(withUploadedFont(master)));
    writeFileSync(join(dir, 'font-deck.slaide'), `---
master: ./font-master.slaide.yaml
title: Q3
---
layout: title-content
---
:: title ::
Q3 update

:: body ::
- **Pipeline** up
`);
    for (const f of ['LiberationSans-Regular.ttf', 'LiberationSans-Bold.ttf']) copyFileSync(join(TTF_DIR, f), join(dir, 'assets', f));
    const { exportPptx } = await import('../src/export-pptx/pptx.js');
    await exportPptx(join(dir, 'font-deck.slaide'), { out: join(work, 'font.pptx') });
    const zip = await JSZip.loadAsync(readFileSync(join(work, 'font.pptx')));
    const pres = await zip.file('ppt/presentation.xml')!.async('string');
    expect(pres).toMatch(new RegExp(`<p:embeddedFont><p:font typeface="${UPLOADED}"`));
    expect(Object.keys(zip.files).some((f) => /^ppt\/fonts\/./.test(f))).toBe(true);
  }, 120000);
});

describe.skipIf(!hasPlaywright)('round trip: Slaide -> PPTX -> Slaide', () => {
  let src: string;
  let m: Master;
  beforeAll(async () => {
    const dir = join(work, 'native');
    const outPptx = join(dir, 'out.pptx');
    if (!existsSync(outPptx)) {
      const { exportPptx } = await import('../src/export-pptx/pptx.js');
      await exportPptx(join(dir, 'deck.slaide'), { out: outPptx, embedFonts: false });
    }
    const res = await importDeck(outPptx, join(work, 'native-rt'), { fidelity: 'reconstruct' });
    src = readFileSync(res.deckPath, 'utf8');
    m = yaml.load(readFileSync(res.masterPath, 'utf8')) as Master;
  }, 120000);

  test('round trip back: text content', () => {
    expect(src).toContain('Native Title');
    expect(src).toContain('First point');
  });
  test('round trip back: inline colour', () => {
    expect(src).toMatch(/#C00000/i);
  });
  test('round trip back: speaker notes', () => {
    expect(src).toContain('Native speaker note');
  });
  test('round trip back: the original master (fonts + accent) comes back', () => {
    expect((m.fonts as any)?.display?.family).toBe('Inter');
    const acc = String(m.colors?.roles?.accent ?? '');
    const k = acc.match(/\{palette\.(\w+)\}/)?.[1];
    expect(norm(k ? String(m.colors?.palette?.[k]) : acc)).toBe('C00000');
  });
});
