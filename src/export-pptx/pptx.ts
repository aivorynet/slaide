// Copyright 2026 AIVory, Inc.
// SPDX-License-Identifier: Apache-2.0
// @slaide/export-pptx — slaide deck -> editable PowerPoint (.pptx).
//
// Strategy: render the deck's web HTML in headless Chromium, then MEASURE the laid-out
// result (each region's real box + per-run computed styles, images, and backgrounds) and
// rebuild it as native PPTX shapes via pptxgenjs. Measuring the rendered DOM means this
// works for ANY deck — grid layouts and absolute `anchor:` slots alike — and round-trips
// an imported deck back to PowerPoint with its geometry intact. The result is fully
// editable in PowerPoint (real text boxes, runs, pictures), not a flat raster.
import { renderDeckHtml } from '../index.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { injectAnim, type SlideAnim } from './inject-anim.js';
import { gradFillXml } from './gradient.js';

export interface PptxOptions {
  out: string;
  /** inject slide transitions (default true). */
  transitions?: boolean;
  /** inject per-paragraph build/entrance animations (default true). */
  builds?: boolean;
  /** embed the deck's web fonts into the file so it renders without them installed (default true). */
  embedFonts?: boolean;
}

// One styled run of text inside a region.
interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: string; // RRGGBB
  sizePt?: number;
  spacePt?: number; // letter-spacing (tracking), points
  font?: string;
  breakLine?: boolean;
  bullet?: boolean;
  /** px from the block's left edge to this list item's text — becomes the bullet's marL/indent */
  bulletIndent?: number;
  /** px of CSS margin above this paragraph — becomes <a:spcBef>, so list items keep their gaps */
  spaceBefore?: number;
  b?: string | null; // data-build group of the paragraph this run belongs to (null = no build)
}
// A filled / bordered rectangle: a card, pill, full-slide colour panel, or free-layer box.
interface ShapeBox {
  x: number; y: number; w: number; h: number; // px, canvas-relative
  fill?: string; // RRGGBB
  fillAlpha?: number; // 0..1
  /** computed CSS gradient painted on the box — becomes a real <a:gradFill> (see gradient.ts) */
  grad?: string;
  borderColor?: string;
  borderAlpha?: number; // 0..1
  borderWidth?: number; // px
  radius?: number; // px
}
// One measured text block (a paragraph / heading / list / inline-only container). Emitting
// one PPTX text box per block — each at its own measured box — reproduces the HTML's padding,
// per-paragraph gaps, vertical distribution and alignment, which a single per-region box loses.
interface TextBox {
  x: number; y: number; w: number; h: number; // px, canvas-relative
  align: string;
  lineSpacing?: number; // multiple of font size (e.g. 1.2) — sanity guard only
  /** the CSS line box in px — exported as an exact <a:spcPts> line height */
  lhPx?: number;
  /** the browser fits this block on one line — PowerPoint must not be allowed to wrap it */
  oneLine?: boolean;
  /** widest line the browser actually drew — can exceed `w` when a long word overflows */
  textW?: number;
  /** CSS writing-mode is vertical — becomes <a:bodyPr vert="…"> so the run reads top-to-bottom */
  vert?: 'vert' | 'vert270';
  runs: Run[];
}
interface RegionItem {
  _k: 'shape' | 'img' | 'shot' | 'text';
  _o: number;
  x: number; y: number; w: number; h: number;
  // shape fields
  fill?: string; fillAlpha?: number; grad?: string;
  borderColor?: string; borderAlpha?: number; borderWidth?: number; radius?: number;
  // img fields
  src?: string; fit?: string; cap?: string; data?: string; shot?: boolean; fx?: boolean;
  natW?: number; natH?: number; // intrinsic pixel size — drives the object-fit crop
  clip?: { x: number; y: number; w: number; h: number }; // visible window of a cropped picture
  // text fields
  align?: string; lineSpacing?: number; lhPx?: number; oneLine?: boolean; textW?: number; vert?: 'vert' | 'vert270'; runs?: Run[];
}
interface RegionBox {
  items: RegionItem[];
}
interface SlideData {
  // 'raster': anything but a flat opaque colour (image, gradient, translucent wash, or several
  // of those stacked) — Node screenshots the active slide's bg layers (content hidden) into
  // `data` so the PPTX background matches the render exactly. Handing the source image to
  // pptxgenjs instead would drop whatever is layered under it, and an SVG background would be
  // written as a .png part that PowerPoint cannot display at all.
  bg: { type: 'color'; color: string } | { type: 'raster'; data?: string } | null;
  regions: RegionBox[];
  transition: string; // slide transition name from the IR (e.g. fade, slide-left, morph)
  transitionMs?: number; // per-slide --transition-ms override, if any
}

// Runs in the page context (returned by page.evaluate). Kept as a stringified function so it
// ships to the browser; documents the DOM->structure extraction in one place.
//
// Text is measured at BLOCK granularity: one text box per leaf block (paragraph / heading /
// list / inline-only container), each at its own getBoundingClientRect. Copying the rendered
// position of every block reproduces card padding, per-paragraph gaps, vertical distribution
// and per-block alignment — a single per-region text box loses all of these (text flush to the
// card edges, paragraphs crammed under one uniform line spacing).
const EXTRACT = String.raw`
(function(){
  function rgbToHex(s){
    var m = (s||'').match(/[\d.]+/g);
    if(!m) return null;
    if(m.length>=4 && parseFloat(m[3])===0) return null; // fully transparent
    var r=+m[0],g=+m[1],b=+m[2];
    return ((1<<24)+(r<<16)+(g<<8)+b).toString(16).slice(1).toUpperCase();
  }
  function firstGradientColor(bgImg){
    if(!bgImg) return null;
    var hex = bgImg.match(/#([0-9a-fA-F]{6})/);
    if(hex) return hex[1].toUpperCase();
    var rgb = bgImg.match(/rgba?\([^)]+\)/);
    return rgb ? rgbToHex(rgb[0]) : null;
  }
  var curRegionFill = null; // a gradient-text region's stop colour (set while walking its runs)
  function runColor(cs){
    // gradient text fill renders the glyph colour transparent; recover the gradient's first
    // stop so the run isn't exported as invisible/black. A slot-level gradient (fill: <grad>
    // -> --region-fill, clipped to the text) lives on the REGION, not the run, so fall back to
    // the region's gradient stop before defaulting to black.
    var fill = cs.webkitTextFillColor || cs.color;
    var hex = rgbToHex(fill);
    if(hex) return hex;
    return firstGradientColor(cs.backgroundImage) || curRegionFill || '000000';
  }
  var BLOCK = {p:1,li:1,div:1,ul:1,ol:1,h1:1,h2:1,h3:1,h4:1,h5:1,h6:1,blockquote:1,tr:1,table:1,section:1,figure:1,pre:1};
  var TERMINAL = {p:1,h1:1,h2:1,h3:1,h4:1,h5:1,h6:1,blockquote:1,pre:1}; // always one text unit
  var WHOLE = {ul:1,ol:1,table:1}; // kept whole so bullets / rows stay in one box
  // Elements whose text content is markup, not copy — never walked into runs.
  var NOTEXT = {style:1,script:1,defs:1,title:1,desc:1,metadata:1,template:1,head:1};
  // Anything captured as a picture: images, charts, and any inline <svg> (a chart fence, an
  // svg fence, or the chrome logo mark). Their internal <text> must never be walked into
  // text runs, and their box is emitted as an image instead.
  var SHOT_SEL = '.sl-chart, .sl-svg, svg';
  function isShot(el){
    var t = el.tagName.toLowerCase();
    if(t==='svg') return true;
    return !!(el.classList && (el.classList.contains('sl-chart')||el.classList.contains('sl-svg')));
  }
  function skip(el){
    var t = el.tagName.toLowerCase();
    if(t==='img' || NOTEXT[t]===1) return true;
    return isShot(el);
  }
  function alphaOf(s){ var m=(s||'').match(/[\d.]+/g); return (m && m.length>=4) ? parseFloat(m[3]) : 1; }
  function transformCase(t, tt){
    if(tt==='uppercase') return t.toUpperCase();
    if(tt==='lowercase') return t.toLowerCase();
    if(tt==='capitalize') return t.replace(/(^|\s)(\S)/g, function(_m,sp,c){ return sp + c.toUpperCase(); });
    return t;
  }
  // True when the rendered pixels differ from the source bytes: a CSS filter, blend mode or
  // opacity anywhere up to the slide repaints the element (the brand logo is an SVG flipped
  // to a white silhouette with 'filter:brightness(0) invert(1)'), so the raw src is wrong.
  function repainted(el, root){
    for(var n=el; n && n!==root; n=n.parentElement){
      var cs = getComputedStyle(n);
      if(cs.filter && cs.filter!=='none') return true;
      if(cs.mixBlendMode && cs.mixBlendMode!=='normal') return true;
      if(parseFloat(cs.opacity) < 1) return true;
    }
    return false;
  }
  function extract(slideEl){
    var sRect = slideEl.getBoundingClientRect();
    function box(el){ var r = el.getBoundingClientRect(); return { x: r.left - sRect.left, y: r.top - sRect.top, w: r.width, h: r.height }; }
    var capId = 0; // per-slide marker id; selectors are scoped to .sl-active so reuse is safe
    var _curDomIdx = null; // set per-region for DOM-order z-fidelity

    // Background: a flat opaque colour maps to a native PPTX background colour; ANYTHING else
    // (image, gradient, translucent wash over the slide colour) is rasterised in Node from the
    // bg layers, which is the only way 'cover'/'position'/'dim' and stacked layers survive.
    var bg = null;
    var bgl = slideEl.querySelector('.sl-layer-bg');
    var probes = bgl ? [bgl, slideEl] : [slideEl];
    for(var i=0;i<probes.length && !bg;i++){
      var cs = getComputedStyle(probes[i]);
      if(cs.backgroundImage && cs.backgroundImage !== 'none'){ bg = { type:'raster' }; break; }
      var c = rgbToHex(cs.backgroundColor);
      if(!c) continue; // fully transparent — keep probing the layer underneath
      if(alphaOf(cs.backgroundColor) >= 1) bg = { type:'color', color: c };
      else { bg = { type:'raster' }; break; }
    }

    // walk a subtree into styled runs. curBuild = the data-build group inherited from the
    // nearest ancestor (null = appears with the slide); it rides on each run so paragraph
    // builds can be reconstructed.
    function walk(node, curBuild, runs){
      node.childNodes.forEach(function(ch){
        if(ch.nodeType===3){
          var t = ch.textContent;
          if(!t) return;
          if(!t.trim()){
            // collapse inter-run whitespace to a single joining space, so two adjacent inline
            // spans ("88 %" + "Beteiligung") don't concatenate into "88 %Beteiligung".
            var prev = runs[runs.length-1];
            if(prev && !prev.breakLine && !/\s$/.test(prev.text)) prev.text += ' ';
            return;
          }
          var cs = getComputedStyle(ch.parentElement);
          runs.push({
            // text-transform is presentational, so the DOM text node still holds the authored
            // casing — an eyebrow set to uppercase in the master would otherwise export in
            // sentence case.
            text: transformCase(t.replace(/\s+/g,' '), cs.textTransform),
            bold: parseInt(cs.fontWeight,10) >= 600 || undefined,
            italic: cs.fontStyle==='italic' || undefined,
            underline: (cs.textDecorationLine||'').indexOf('underline')>=0 || undefined,
            color: runColor(cs),
            sizePt: Math.round(parseFloat(cs.fontSize)*0.75*10)/10,
            font: (cs.fontFamily||'').split(',')[0].replace(/["']/g,'').trim(),
            // tracking: PowerPoint has no em-relative letter-spacing, so a display heading set
            // at -0.01em would measure wider there and wrap a word the browser fits.
            spacePt: Math.round(parseFloat(cs.letterSpacing||'0')*0.75*100)/100 || undefined,
            b: curBuild
          });
        } else if(ch.nodeType===1){
          var tag = ch.tagName.toLowerCase();
          if(tag==='img') return;
          // charts / inline svg are captured as images — never walk their internal <text>.
          // NB an svg carries non-rendered text of its own (<style> class rules, <defs>
          // gradient ids, <title>) which must never reach a text run.
          if(isShot(ch)) return;
          if(NOTEXT[tag]===1) return;
          if(tag==='br'){ if(runs.length) runs[runs.length-1].breakLine=true; return; }
          var bAttr = ch.getAttribute ? ch.getAttribute('data-build') : null;
          var childBuild = (bAttr!=null) ? bAttr : curBuild;
          var block = BLOCK[tag]===1;
          if(block && runs.length && !runs[runs.length-1].breakLine) runs[runs.length-1].breakLine=true;
          var first = runs.length;
          walk(ch, childBuild, runs);
          if(tag==='li' && runs[first]){
            runs[first].bullet=true;
            // where the browser starts this item's TEXT (the list's own padding, not the marker).
            // PowerPoint's bullet is a hanging indent, so this becomes marL/indent — without it
            // pptxgenjs's 0.375in default sets both the text's left edge and its wrap width.
            var lcs = getComputedStyle(ch);
            runs[first].bulletLeft = box(ch).x + (parseFloat(lcs.paddingLeft)||0) + (parseFloat(lcs.borderLeftWidth)||0);
          }
          if(block && runs.length && !runs[runs.length-1].breakLine) runs[runs.length-1].breakLine=true;
        }
      });
    }
    // The lines the browser actually drew, slide-relative and sorted top-down. Client rects come
    // one per inline fragment, so fragments are banded into lines by their vertical position —
    // a fixed key would split one line in two wherever an inline span has its own font size.
    // Drives the wrap width (a line can be wider than the element's box: a word too long to fit
    // overflows in CSS, where PowerPoint would break it mid-word, "Verbesserungsvorschlä / ge")
    // AND the block's tight vertical extent (see unitFromEl).
    function lineRects(el, lhPx){
      // TEXT nodes only: a range over the element also reports the rect of every block box it
      // contains, and a 2-line <li>'s own 36px box would then read as one 36px-tall "line".
      var arr = [], stack = [el];
      while(stack.length){
        var n = stack.pop();
        for(var i=n.childNodes.length-1;i>=0;i--){
          var ch = n.childNodes[i];
          if(ch.nodeType===3){
            if(!ch.textContent || !ch.textContent.trim()) continue;
            var r = document.createRange();
            r.selectNodeContents(ch);
            var rs = r.getClientRects();
            for(var j=0;j<rs.length;j++) if(rs[j].width) arr.push(rs[j]);
          } else if(ch.nodeType===1){
            var tg = ch.tagName.toLowerCase();
            if(tg==='img' || NOTEXT[tg]===1 || isShot(ch)) continue;
            stack.push(ch);
          }
        }
      }
      arr.sort(function(a,b){ return a.top - b.top; });
      var band = Math.max(2, (lhPx||12) * 0.5), lines = [];
      for(var g=0;g<arr.length;g++){
        var q = arr[g], cur = lines[lines.length-1];
        if(cur && q.top < cur.t + band){
          if(q.left < cur.l) cur.l = q.left;
          if(q.right > cur.r) cur.r = q.right;
          if(q.bottom > cur.b) cur.b = q.bottom;
        } else lines.push({ t:q.top, b:q.bottom, l:q.left, r:q.right });
      }
      for(var k=0;k<lines.length;k++){
        lines[k].t -= sRect.top; lines[k].b -= sRect.top;
        lines[k].l -= sRect.left; lines[k].r -= sRect.left;
      }
      return lines;
    }
    // Half the CSS leading: the gap between the font's em box and the line box, above and below.
    // Zero when the line height is 'normal' (no px value to lean on), NEGATIVE where the leading
    // is tighter than the font (a display title at leading 1.05) — the em box then sticks out.
    function halfLead(lhBox, r){ return lhBox ? (lhBox - (r.b - r.t)) / 2 : 0; }
    // vertical-rl / vertical-lr both rotate Latin glyphs 90° clockwise (= OOXML 'vert');
    // only sideways-lr turns them the other way (= 'vert270').
    function vertOf(cs){
      var wm = cs.writingMode || cs.webkitWritingMode || '';
      if(wm === 'sideways-lr') return 'vert270';
      if(wm.indexOf('vertical-') === 0 || wm === 'sideways-rl' || wm === 'tb-rl') return 'vert';
      return undefined;
    }
    // measure one element as a text box (null if it holds no text)
    function unitFromEl(el, curBuild){
      // writing-mode usually rides on the inline <span> a photo credit is wrapped in, not on the
      // block we measure. Measure that span instead, so the box and the run both describe the
      // rotated text — otherwise PowerPoint wraps it horizontally inside a tall, narrow column.
      var vert = vertOf(getComputedStyle(el));
      if(!vert){
        var txt = (el.textContent||'').trim();
        var kids = el.querySelectorAll('*');
        for(var vi=0; vi<kids.length; vi++){
          var kv = vertOf(getComputedStyle(kids[vi]));
          if(kv && txt && (kids[vi].textContent||'').trim() === txt){ el = kids[vi]; vert = kv; break; }
        }
      }
      var runs = [];
      walk(el, curBuild, runs);
      if(runs.length) runs[runs.length-1].breakLine = false; // no trailing empty paragraph
      if(!runs.length) return null;
      var cs = getComputedStyle(el);
      var b = box(el);
      var lh = parseFloat(cs.lineHeight), fs = parseFloat(cs.fontSize);
      var ls = (isFinite(lh) && isFinite(fs) && fs>0) ? Math.round(lh/fs*100)/100 : undefined;
      var lhPx = isFinite(lh) ? lh : (isFinite(fs) ? fs*1.2 : 0);
      // A line-height of 'normal' has no px value to lean on: the em box IS the line box there.
      var lhBox = isFinite(lh) ? lh : 0;
      var lines = vert ? [] : lineRects(el, lhPx);
      var padY = (parseFloat(cs.paddingTop)||0) + (parseFloat(cs.paddingBottom)||0) +
                 (parseFloat(cs.borderTopWidth)||0) + (parseFloat(cs.borderBottomWidth)||0);
      // A block the browser fits on one line (a shrink-to-fit footer band, a headline sized to
      // its column) must never be allowed to wrap: PowerPoint measures a hair wider and would
      // break it — "Mitarbeiterbefragu / ng".
      var oneLine = lines.length ? lines.length === 1 : (lhPx>0 && (b.h - padY) < lhPx*1.6);
      var maxW = 0;
      for(var lni=0; lni<lines.length; lni++){ if(lines[lni].r - lines[lni].l > maxW) maxW = lines[lni].r - lines[lni].l; }
      // The exported box is the TEXT's box, not the element's: PowerPoint gets zero insets, so
      // any padding/border left in the box widens the wrap width (a bullet the browser breaks
      // over two lines came back as one) and any spare height below the text pushed the whole
      // block down, because a fixed-height slot centred its shorter content (anchor="ctr").
      var bl = (parseFloat(cs.borderLeftWidth)||0) + (parseFloat(cs.paddingLeft)||0);
      var br = (parseFloat(cs.borderRightWidth)||0) + (parseFloat(cs.paddingRight)||0);
      var bulleted = false;
      for(var bi=0; bi<runs.length; bi++) if(runs[bi].bullet) bulleted = true;
      var bx = b.x, bw = b.w;
      // A list keeps its border box: its padding is the marker gutter, which rides along as the
      // bullet's own hanging indent (marL) — stripping it as well would indent the text twice.
      if(!bulleted && !vert && (bl || br)){ bx = b.x + bl; bw = Math.max(1, b.w - bl - br); }
      for(var bj=0; bj<runs.length; bj++){
        if(runs[bj].bulletLeft !== undefined){
          runs[bj].bulletIndent = Math.max(0, Math.round((runs[bj].bulletLeft - bx) * 10) / 10) || undefined;
          delete runs[bj].bulletLeft;
        }
      }
      // A list is ONE PowerPoint box and PowerPoint stacks its paragraphs at the exact line
      // height, so the CSS margin between items has to come back as <a:spcBef> — without it
      // every item after the first creeps up, and the last one by a whole margin.
      if(!vert && lhPx>0){
        var lis = el.querySelectorAll('li');
        if(lis.length){
          var bulletRuns = [];
          for(var ri=0; ri<runs.length; ri++) if(runs[ri].bullet) bulletRuns.push(runs[ri]);
          var flow = null;
          for(var ii=0; ii<lis.length && ii<bulletRuns.length; ii++){
            var ll = lineRects(lis[ii], lhPx);
            if(!ll.length) continue;
            var lTop = ll[0].t - halfLead(lhBox, ll[0]);
            if(flow !== null && lTop - flow > 0.5) bulletRuns[ii].spaceBefore = Math.round((lTop - flow)*10)/10;
            flow = lTop + ll.length * lhPx;
          }
        }
      }
      var by = b.y, bh = b.h;
      if(lines.length){
        // The line BOX, not the glyph box: a client rect is the font's own em box, so add the
        // leading back on at the top and the bottom to land on the line box the browser drew.
        var hlT = halfLead(lhBox, lines[0]);
        var last = lines[lines.length-1];
        var hlB = halfLead(lhBox, last);
        by = lines[0].t - hlT;
        bh = Math.max(lhPx || 0, (last.b + hlB) - by);
      }
      // The CSS line box in px. PowerPoint's percentage line spacing is a multiple of the FONT's
      // own line height (~1.15em), not of the em, so a leading of 1.55 rendered ~15% too tall and
      // every block overflowed its box. Exported as exact points instead (see lnSpc below).
      var lhCss = isFinite(lh) ? lh : undefined;
      var unit ={ x:bx, y:by, w:bw, h:bh, align: cs.textAlign, lineSpacing: ls, lhPx: lhCss,
        oneLine: (vert ? false : oneLine) || undefined, textW: vert ? 0 : maxW, vert: vert, runs: runs };
      if(_curDomIdx) unit._o = _curDomIdx.get(el) || 0;
      return unit;
    }
    function hasBlockChild(el){
      for(var i=0;i<el.children.length;i++){
        var c = el.children[i];
        if(skip(c)) continue;
        if(BLOCK[c.tagName.toLowerCase()]===1) return true;
      }
      return false;
    }
    // Descend through wrapper / flex / build containers to the leaf text blocks; lists and
    // tables are kept whole. Each leaf is measured at its own box, so padding and per-paragraph
    // gaps come for free from the real rendered layout.
    function collectUnits(el, curBuild, out){
      if(!hasBlockChild(el)){
        var u = unitFromEl(el, curBuild);
        if(u) out.push(u);
        return;
      }
      for(var i=0;i<el.children.length;i++){
        var ch = el.children[i];
        if(skip(ch)) continue;
        var tag = ch.tagName.toLowerCase();
        var bAttr = ch.getAttribute ? ch.getAttribute('data-build') : null;
        var childBuild = (bAttr!=null) ? bAttr : curBuild;
        if(WHOLE[tag]===1 || TERMINAL[tag]===1){
          var u = unitFromEl(ch, childBuild);
          if(u) out.push(u);
        } else if(hasBlockChild(ch)){
          collectUnits(ch, childBuild, out);
        } else {
          var u2 = unitFromEl(ch, childBuild);
          if(u2) out.push(u2);
        }
      }
    }

    // One region -> its boxes, pictures and text blocks. Also used for the chrome overlay,
    // which is a sibling layer, not a .sl-region — walking only .sl-region dropped the running
    // header/footer and the logo from every exported slide.
    function regionData(region){
      var rcs = getComputedStyle(region);
      var rbox = box(region);
      // DOM-order map: every descendant gets an index so shapes/images/text interleave correctly
      // in PPTX (later-added shape = on top). Without this, type-bucketing hard-codes
      // shape < image < svg < text regardless of actual paint order.
      var allDesc = region.querySelectorAll('*');
      _curDomIdx = new Map();
      for(var di=0;di<allDesc.length;di++) _curDomIdx.set(allDesc[di], di);
      var items = [];
      // a region with background-clip:text paints a gradient onto its TEXT, not a box.
      var clipText = (rcs.webkitBackgroundClip==='text' || rcs.backgroundClip==='text');
      var isGrad = !clipText && rcs.backgroundImage && rcs.backgroundImage.indexOf('gradient')>=0;
      var gradImg = (rcs.backgroundImage && rcs.backgroundImage.indexOf('gradient')>=0) ? firstGradientColor(rcs.backgroundImage) : null;
      curRegionFill = clipText ? gradImg : null;
      // region box fill / border / radius (cards, pills, colour panels, dark backgrounds).
      // A gradient rides along as 'grad' and becomes a real <a:gradFill>; 'fill' stays the
      // first stop so the shape still has a sane colour if the gradient can't be mapped.
      var fill = rgbToHex(rcs.backgroundColor);
      var fillAlpha = fill ? alphaOf(rcs.backgroundColor) : 1;
      if(!fill && isGrad){ fill = gradImg; fillAlpha = 1; }
      var bw = parseFloat(rcs.borderTopWidth) || 0;
      var borderColor = bw>0 ? rgbToHex(rcs.borderTopColor) : null;
      var borderAlpha = borderColor ? alphaOf(rcs.borderTopColor) : 1;
      var radius = parseFloat(rcs.borderTopLeftRadius) || 0;
      if(fill || borderColor){
        items.push({ _k:'shape', _o:-1, x:rbox.x, y:rbox.y, w:rbox.w, h:rbox.h,
          fill: fill || undefined, fillAlpha: fillAlpha,
          grad: isGrad ? rcs.backgroundImage : undefined,
          borderColor: borderColor || undefined, borderAlpha: borderAlpha,
          borderWidth: bw || undefined, radius: radius || undefined });
      }
      // free-layer placed boxes (.sl-shape) carry their own fill / border / radius
      region.querySelectorAll('.sl-shape').forEach(function(sh){
        var scs = getComputedStyle(sh);
        var sclip = (scs.webkitBackgroundClip==='text' || scs.backgroundClip==='text');
        var sIsGrad = !sclip && scs.backgroundImage && scs.backgroundImage.indexOf('gradient')>=0;
        var sgrad = (scs.backgroundImage && scs.backgroundImage.indexOf('gradient')>=0) ? firstGradientColor(scs.backgroundImage) : null;
        var sfill = rgbToHex(scs.backgroundColor);
        if(!sfill && sIsGrad) sfill = sgrad;
        var sbw = parseFloat(scs.borderTopWidth) || 0;
        var sbc = sbw>0 ? rgbToHex(scs.borderTopColor) : null;
        if(!sfill && !sbc) return;
        var sb = box(sh);
        items.push({ _k:'shape', _o: _curDomIdx.get(sh) || 0, x:sb.x, y:sb.y, w:sb.w, h:sb.h,
          fill: sfill || undefined, fillAlpha: sfill ? alphaOf(scs.backgroundColor) : 1,
          grad: sIsGrad ? scs.backgroundImage : undefined,
          borderColor: sbc || undefined, borderAlpha: sbc ? alphaOf(scs.borderTopColor) : 1,
          borderWidth: sbw || undefined, radius: (parseFloat(scs.borderTopLeftRadius)||0) || undefined });
      });
      // images (image slots + any placed images) — record object-fit (drives pptxgenjs sizing)
      // and tag each with a data-sl-cap marker so Node can element-screenshot the rendered <img>
      // (while its slide is active) if fetching the src fails or CSS repaints it.
      region.querySelectorAll('img').forEach(function(im){
        if(im.closest(SHOT_SEL)) return;
        var ib = box(im);
        if(ib.w>1 && ib.h>1 && im.src){
          var icap = String(capId++);
          im.setAttribute('data-sl-cap', icap);
          // A cropped picture (importer a:srcRect) is an oversized <img> inside an overflow:hidden
          // wrapper: record the visible window so PowerPoint gets a real crop, not the whole image.
          var iclip = null;
          for (var anc = im.parentElement; anc && anc !== region.parentElement; anc = anc.parentElement) {
            var acs = getComputedStyle(anc);
            if (acs.overflowX !== 'visible' || acs.overflowY !== 'visible') {
              var ab = box(anc);
              var cx0 = Math.max(ab.x, ib.x), cy0 = Math.max(ab.y, ib.y);
              var cx1 = Math.min(ab.x + ab.w, ib.x + ib.w), cy1 = Math.min(ab.y + ab.h, ib.y + ib.h);
              if (cx1 > cx0 && cy1 > cy0 && (cx1 - cx0 < ib.w - 1 || cy1 - cy0 < ib.h - 1)) iclip = { x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0 };
              break;
            }
          }
          items.push({ _k:'img', _o: _curDomIdx.get(im) || 0, x:ib.x, y:ib.y, w:ib.w, h:ib.h, src: im.src, clip: iclip || undefined,
            // intrinsic size: without it 'cover'/'contain' have no aspect to crop against and
            // PowerPoint just stretches the bitmap into the box.
            natW: im.naturalWidth || undefined, natH: im.naturalHeight || undefined,
            fit: getComputedStyle(im).objectFit || undefined, cap: icap,
            fx: (repainted(im, slideEl) || /^data:image\/svg|\.svg(\?|$)/i.test(im.src)) || undefined });
        }
      });
      // charts (mermaid/echarts) + inline svg → tag each for an element screenshot in Node
      region.querySelectorAll(SHOT_SEL).forEach(function(cel){
        if(cel.parentElement && cel.parentElement.closest(SHOT_SEL)) return; // skip nested
        var cb = box(cel);
        if(cb.w<2 || cb.h<2) return;
        var cap = String(capId++);
        cel.setAttribute('data-sl-cap', cap);
        items.push({ _k:'shot', _o: _curDomIdx.get(cel) || 0, x:cb.x, y:cb.y, w:cb.w, h:cb.h, cap:cap });
      });
      // text, measured at block granularity
      var textBoxes = [];
      collectUnits(region, null, textBoxes);
      for(var ti=0;ti<textBoxes.length;ti++){ textBoxes[ti]._k='text'; }
      items = items.concat(textBoxes);
      curRegionFill = null;
      _curDomIdx = null;
      items.sort(function(a,b){ return a._o - b._o; });
      if(!items.length) return null;
      return { items: items };
    }

    var regions = [];
    // .sl-region (content grid + the free layer) then the chrome overlay — DOM order = paint
    // order, and chrome sits on top of both.
    slideEl.querySelectorAll('.sl-region, .sl-layer-chrome').forEach(function(region){
      var d = regionData(region);
      if(d) regions.push(d);
    });
    return { bg: bg, regions: regions };
  }
  return extract;
})()
`;

async function loadPlaywright(): Promise<typeof import('playwright')> {
  try {
    return await import('playwright');
  } catch {
    throw new Error('PPTX export needs Playwright. Install it:\n  npm install playwright\n  npx playwright install chromium');
  }
}

function mapAlign(a: string): 'left' | 'center' | 'right' | 'justify' {
  if (a === 'center') return 'center';
  if (a === 'right' || a === 'end') return 'right';
  if (a === 'justify') return 'justify';
  return 'left';
}

// The canvas is a design space in CSS px, not a paper size: masters ship 1280x720, 1920x1080 and
// 720x405 for the same 16:9 slide. Dividing by a fixed 96 dpi turned each of those into a
// different PowerPoint page (13.33in, 20in, 7.5in wide) and moved every reported point size with
// it — a 720-wide deck exported its 22.5px title at 16.9pt on a half-size slide.
// Both standard PowerPoint pages are 7.5in tall (13.333x7.5 widescreen, 10x7.5 for 4:3), so pin
// the height and derive the dpi. 1280x720 still resolves to exactly 96, so nothing else moves.
const SLIDE_H_IN = 7.5;
const pxPerInch = (canvasH: number) => (canvasH > 0 ? canvasH / SLIDE_H_IN : 96);

// ---- capture styling -------------------------------------------------------------------------
// While element-shooting a chart / inline svg / repainted image, every painted ground behind it
// has to go: the shot is composited over the PPTX slide background, so a baked-in copy of the
// old background would double up (and mismatch, once PowerPoint stretches the background part).
const SHOT_CSS =
  'html,body,.sl-viewport,.sl-stage,.sl-slide{background:transparent !important}' +
  '.sl-slide .sl-layer-bg{visibility:hidden !important}';
// While shooting the slide background, hide everything that sits on top of it.
const BG_SHOT_CSS =
  '.sl-slide.sl-active .sl-layer-content,.sl-slide.sl-active .sl-layer-chrome,' +
  '.sl-slide.sl-active .sl-layer-free{visibility:hidden !important}';

function addStyle(page: import('playwright').Page, id: string, css: string): Promise<void> {
  return page.evaluate(
    ([sid, text]) => {
      const st = document.createElement('style');
      st.id = sid;
      st.textContent = text;
      document.head.appendChild(st);
    },
    [id, css],
  );
}

function removeStyle(page: import('playwright').Page, id: string): Promise<void> {
  return page.evaluate((sid) => document.getElementById(sid)?.remove(), id) as Promise<void>;
}

// ---- remote image resolution (fetch-first, screenshot fallback) -----------------------------
// Hosted decks reference http(s) image URLs (org asset store, Unsplash, ...). pptxgenjs needs
// bytes, so fetch each src once per process (module-level cache — repeated exports and repeated
// uses of one asset pay one fetch) and fall back to an element screenshot of the rendered <img>
// when the fetch fails (auth-walled CDN, dead URL). Never fails the export.
const IMG_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const IMG_FETCH_TIMEOUT_MS = 30_000;
const IMG_FETCH_MAX_BYTES = 20 * 1024 * 1024;
const imgFetchCache = new Map<string, Promise<{ data: string } | null>>();

function sniffImageMime(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  const head = buf.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<?xml')) return 'image/svg+xml';
  return null;
}

function fetchImageData(src: string): Promise<{ data: string } | null> {
  let p = imgFetchCache.get(src);
  if (!p) {
    p = (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), IMG_FETCH_TIMEOUT_MS);
      try {
        const r = await fetch(src, { headers: { 'User-Agent': IMG_UA }, signal: ctrl.signal });
        if (!r.ok) return null;
        const buf = Buffer.from(await r.arrayBuffer());
        if (!buf.length || buf.length > IMG_FETCH_MAX_BYTES) return null;
        const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
        const mime = ct.startsWith('image/') ? ct : sniffImageMime(buf);
        if (!mime) return null; // not an image payload — let the screenshot fallback handle it
        return { data: `data:${mime};base64,${buf.toString('base64')}` };
      } catch {
        return null;
      } finally {
        clearTimeout(t);
      }
    })();
    imgFetchCache.set(src, p);
  }
  return p;
}

export async function exportPptx(
  deckPath: string,
  opts: PptxOptions,
  injected?: import('playwright').Browser,
): Promise<string> {
  const source = readFileSync(deckPath, 'utf8');
  const { html, ir, masterDir } = renderDeckHtml(source, dirname(resolve(deckPath)), { mode: 'web', inline: true });
  const W = ir.canvas.width;
  const H = ir.canvas.height;

  const { chromium } = await loadPlaywright();
  const browser = injected ?? (await chromium.launch());
  let slidesData: SlideData[];
  let page: import('playwright').Page | undefined;
  try {
    // 2x pixels: every screenshot (chart, inline svg, filtered image, raster background) is
    // placed at its CSS-px box, so the extra density is pure sharpness at 100% zoom and on a
    // 4K screen. getBoundingClientRect stays in CSS px, so measurement is unaffected.
    page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 2 });
    // Pin the stage at 1:1 (no fit-scaling) so getBoundingClientRect is in canvas px.
    const doc = html.replace(
      '</head>',
      // `.sl-present-toggle` is position:fixed, so it screenshots into the top-right corner of
      // every captured slide — the same list `shoot --hide` suppresses, kept in step with it.
      '<style>.sl-stage{transform:none !important;}.sl-counter,.sl-progress,.sl-notes,.sl-help,' +
        '.sl-present-toggle{display:none !important;}</style></head>',
    );
    await page.setContent(doc, { waitUntil: 'networkidle' });
    await page.evaluate(() => (document as any).fonts?.ready);
    // Render charts (lazy) and wait until they settle before measuring the DOM. Gated on the
    // chart-lib signal + 3-arg waitForFunction form — see render-png/shoot.ts's shootHtml.
    if (doc.includes('id="sl-mermaid-lib"') || doc.includes('id="sl-echart-lib"')) {
      await page.evaluate(() => (window as any).__slaideCharts?.renderAll());
      await page
        .waitForFunction(() => (window as any).__slaideChartsReady === true, undefined, { timeout: 8000 })
        .catch(() => {});
    }
    await page.waitForTimeout(300);
    slidesData = [];
    for (let i = 0; i < ir.slides.length; i++) {
      await page.evaluate((n) => (window as any).slaide.show(n), i);
      await page.waitForTimeout(80);
      const data = (await page.evaluate(
        ([extractSrc]) => {
          const extract = eval(extractSrc as string);
          const slide = document.querySelector('.sl-slide.sl-active') || document.querySelectorAll('.sl-slide')[0];
          return extract(slide);
        },
        [EXTRACT],
      )) as SlideData;
      // Element shots (charts, inline svg, repainted images) go in front of the PPTX slide
      // background, so they must be cut out with real transparency. `omitBackground` only
      // clears the browser's default backdrop — the stage and the slide paint their own — so
      // strip those first, otherwise every shot ships a baked-in slice of the old background.
      await addStyle(page, 'sl-pptx-shot', SHOT_CSS);
      for (const region of data.regions) {
        for (const shot of region.items.filter((i: any) => i._k === 'shot')) {
          const handle = await page.$(`.sl-slide.sl-active [data-sl-cap="${shot.cap}"]`);
          if (!handle) continue;
          const png = await handle.screenshot({ omitBackground: true });
          shot.data = 'data:image/png;base64,' + Buffer.from(png).toString('base64');
        }
      }
      // Resolve each image to bytes while its slide is still active: data: srcs pass through,
      // http(s) srcs are fetched (module-level cache), and an image the page repaints (`fx`)
      // or a failed fetch falls back to an element screenshot of the rendered <img>.
      for (const region of data.regions) {
        for (const im of region.items.filter((i) => i._k === 'img')) {
          if (!im.fx) {
            if (im.src!.startsWith('data:')) continue;
            if (/^https?:/i.test(im.src!)) {
              const fetched = await fetchImageData(im.src!);
              if (fetched) { im.data = fetched.data; continue; }
            }
          }
          if (!im.cap) continue;
          const handle = await page.$(`.sl-slide.sl-active [data-sl-cap="${im.cap}"]`);
          if (!handle) continue;
          try {
            const png = await handle.screenshot({ omitBackground: true });
            im.data = 'data:image/png;base64,' + Buffer.from(png).toString('base64');
            im.shot = true; // already cropped to its rendered box — emit without sizing
          } catch { /* image dropped from the export rather than failing it */ }
        }
      }
      await removeStyle(page, 'sl-pptx-shot');
      // Raster backgrounds (image, gradient, translucent wash): hide the content layers,
      // screenshot the active slide (bg layers only), restore. JPEG q90 — backgrounds are
      // opaque and large. `path` only tells pptxgenjs the extension to file the part under;
      // without it the JPEG lands in a .png part and strict readers reject it.
      if (data.bg?.type === 'raster') {
        await addStyle(page, 'sl-pptx-bg-shot', BG_SHOT_CSS);
        try {
          const slideEl = await page.$('.sl-slide.sl-active');
          if (slideEl) {
            const jpg = await slideEl.screenshot({ type: 'jpeg', quality: 90 });
            data.bg.data = 'data:image/jpeg;base64,' + Buffer.from(jpg).toString('base64');
          }
        } catch { /* background falls back to none rather than failing the export */ }
        await removeStyle(page, 'sl-pptx-bg-shot');
      }
      data.transition = ir.slides[i].transition;
      const tms = ir.slides[i].vars['--transition-ms'];
      data.transitionMs = tms ? parseInt(tms, 10) : undefined;
      slidesData.push(data);
    }
  } finally {
    await page?.close().catch(() => {}); // pooled browser: see render-png/shoot.ts shootHtml
    if (!injected) await browser.close();
  }

  let mod: any;
  try {
    mod = await import('pptxgenjs');
  } catch {
    throw new Error('PPTX export needs pptxgenjs (an optional dependency). Install it:\n  npm install pptxgenjs');
  }
  const PptxGen = mod.default ?? mod;
  const pptx = new PptxGen();
  const PX_PER_IN = pxPerInch(H);
  // Font sizes were measured in the browser as px*0.75 (= px at 96 dpi); re-base them on the
  // deck's real dpi so a point in the file is a point on the page.
  const PT_SCALE = 96 / PX_PER_IN;
  const ptOf = (px: number) => Math.round((px * 72) / PX_PER_IN * 10) / 10;
  pptx.defineLayout({ name: 'slaide', width: W / PX_PER_IN, height: H / PX_PER_IN });
  pptx.layout = 'slaide';
  if (ir.meta.title) pptx.title = ir.meta.title;
  if (ir.meta.author) pptx.author = ir.meta.author;

  const stripData = (s: string) => s.replace(/^data:/, '');

  const inch = (px: number) => px / PX_PER_IN;

  // Gradient fills spliced in after pptxgenjs has written the file: shape name -> gradFill XML,
  // one map per slide (see injectAnim).
  const slideFills: Record<string, string>[] = [];

  // One PowerPoint slide layout per Slaide layout the deck uses, named after its label (an
  // imported deck's original layout name) or key — instead of pptxgenjs's single DEFAULT.
  const masterOf = (i: number) => ir.slides[i]?.layoutLabel ?? ir.slides[i]?.layout ?? 'Slide';
  for (const name of new Set(slidesData.map((_, i) => masterOf(i)))) pptx.defineSlideMaster({ title: name });

  for (const [si, data] of slidesData.entries()) {
    const slide = pptx.addSlide({ masterName: masterOf(si) });
    const fills: Record<string, string> = {};
    slideFills.push(fills);
    // Speaker notes round-trip: pptxgenjs writes ppt/notesSlides/* plus its notesMaster and
    // content-types itself. Without this an imported note survives into the deck and dies on
    // the way back out to PowerPoint.
    const notes = ir.slides[si]?.notes;
    if (notes) slide.addNotes(notes);
    if (data.bg?.type === 'color') slide.background = { color: data.bg.color };
    else if (data.bg?.type === 'raster' && data.bg.data) slide.background = { path: 'bg.jpg', data: stripData(data.bg.data) };

    // Items are walked in DOM order (sorted by _o in regionData) so shapes/images/text stack
    // correctly — later items render on top, matching the browser's paint order.
    const transp = (a?: number) => (a !== undefined && a < 1 ? Math.round((1 - a) * 100) : undefined);
    for (const r of data.regions) {
      for (const item of r.items) {
        if (item._k === 'shape') {
          const s = item;
          const shapeOpts: any = {
            x: inch(s.x), y: inch(s.y), w: inch(s.w), h: inch(s.h),
            fill: s.fill ? { color: s.fill, transparency: transp(s.fillAlpha) } : { type: 'none' },
          };
          if (s.borderColor) shapeOpts.line = { color: s.borderColor, transparency: transp(s.borderAlpha), width: Math.max(0.5, ptOf(s.borderWidth ?? 1)) };
          if (s.radius) shapeOpts.rectRadius = inch(Math.min(s.radius, s.w / 2, s.h / 2));
          const grad = s.grad ? gradFillXml(s.grad, s.w, s.h) : null;
          if (grad) {
            shapeOpts.objectName = `slgrad${Object.keys(fills).length}`;
            fills[shapeOpts.objectName] = grad;
          }
          slide.addShape(s.radius ? ('roundRect' as any) : ('rect' as any), shapeOpts);
        } else if (item._k === 'img') {
          const im = item;
          const payload = im.data ?? (im.src?.startsWith('data:') ? im.src : null);
          if (!payload) continue;
          const imgOpts: any = { data: stripData(payload), x: inch(im.x), y: inch(im.y), w: inch(im.w), h: inch(im.h) };
          // pptxgenjs derives the <a:srcRect> crop from the top-level w/h (= the SOURCE aspect)
          // against sizing.w/h (= the box). Passing the box size for both made imgRatio ===
          // boxRatio, so the crop was always 0% and every 'cover' image came out stretched.
          const natRatio = im.natW && im.natH ? im.natH / im.natW : 0;
          if (!im.shot && im.clip) {
            // Cropped: place the visible window, crop the full-size image to it (a:srcRect).
            imgOpts.x = inch(im.clip.x);
            imgOpts.y = inch(im.clip.y);
            imgOpts.sizing = { type: 'crop', x: inch(im.clip.x - im.x), y: inch(im.clip.y - im.y), w: inch(im.clip.w), h: inch(im.clip.h) };
          } else if (!im.shot && natRatio > 0 && (im.fit === 'cover' || im.fit === 'contain')) {
            if (im.fit === 'cover') {
              imgOpts.h = inch(im.w) * natRatio; // any size with the source aspect; sizing wins on output
              imgOpts.sizing = { type: 'cover', w: inch(im.w), h: inch(im.h) };
            } else {
              // 'contain' letterboxes: place the fitted rect directly rather than lean on
              // pptxgenjs, whose contain path emits a negative srcRect that PowerPoint ignores.
              const scale = Math.min(im.w / im.natW!, im.h / im.natH!);
              const fw = im.natW! * scale, fh = im.natH! * scale;
              imgOpts.x = inch(im.x + (im.w - fw) / 2);
              imgOpts.y = inch(im.y + (im.h - fh) / 2);
              imgOpts.w = inch(fw);
              imgOpts.h = inch(fh);
            }
          }
          slide.addImage(imgOpts);
        } else if (item._k === 'shot') {
          if (item.data) slide.addImage({ data: stripData(item.data), x: inch(item.x), y: inch(item.y), w: inch(item.w), h: inch(item.h) });
        } else if (item._k === 'text') {
          const tb = item;
          const runs = tb.runs!.map((run: any) => ({
            text: run.text,
            options: {
              bold: run.bold,
              italic: run.italic,
              underline: run.underline ? { style: 'sng' as const } : undefined,
              color: run.color,
              fontSize: run.sizePt === undefined ? undefined : Math.round(run.sizePt * PT_SCALE * 10) / 10,
              charSpacing: run.spacePt === undefined ? undefined : Math.round(run.spacePt * PT_SCALE * 100) / 100,
              fontFace: run.font,
              breakLine: run.breakLine,
              // The browser's own marker gutter, as PowerPoint's hanging indent. Left to
              // pptxgenjs it is a flat 0.375in, which both shifts the text and eats the wrap
              // width, so a list wrapped in different places than the render.
              // (a falsy `indent` would fall back to pptxgenjs's default, so never pass 0)
              bullet: run.bullet ? { indent: Math.max(0.01, ptOf(run.bulletIndent ?? 0)) } : undefined,
              paraSpaceBefore: run.spaceBefore ? ptOf(run.spaceBefore) : undefined,
            },
          }));
          // Vertical text runs down the box height, so the horizontal wrap slack below is on the
          // wrong axis — give it the height instead and let the single line overflow rather than
          // start a second column.
          // The box is the CSS content box, so its width IS the browser's wrap width — widening
          // it "for safety" is what let PowerPoint fit a bullet the render broke over two lines.
          // Two boxes still need slack:
          //  * one that hugs its own text (a shrink-to-fit chrome band, a heading sized to its
          //    column) wraps on the pixel, and PowerPoint measures a hair wider — 2% cushion;
          //  * one whose text overflows it (a word too long for the column, which CSS lets stick
          //    out and PowerPoint would break mid-word) — widen to the line.
          const al = mapAlign(tb.align || 'left');
          const hugs = (tb.textW ?? 0) >= tb.w - 0.5 && al !== 'justify';
          const slack = tb.vert || tb.oneLine ? 0 : hugs ? Math.max(tb.w, tb.textW ?? 0) * 1.02 - tb.w : 0;
          // Line height as exact points (<a:spcPts>), never as a percentage. PowerPoint measures
          // a percentage against the FONT's own line height (~1.15em), not against the em, so a
          // CSS leading of 1.55 rendered ~15% too tall: each block outgrew its measured box and
          // ran into the block below it. Vertical text stacks its lines across the box width, so
          // a height taken from the horizontal line box means nothing there — leave it to
          // PowerPoint. `line-height: normal` (no px value) likewise keeps the natural height.
          const lnSpacePt =
            !tb.vert && tb.lhPx && tb.lineSpacing && tb.lineSpacing > 0.5 && tb.lineSpacing < 3
              ? ptOf(tb.lhPx)
              : undefined;
          const lead = al === 'right' ? slack : al === 'center' ? slack / 2 : 0;
          slide.addText(runs as any, {
            x: inch(tb.x - lead), y: inch(tb.y), w: inch(tb.w + slack), h: inch(tb.h),
            align: al,
            // Top, never middle: the box is the measured TEXT box, so its top IS where the
            // browser drew the first line. anchor="ctr" only agrees while the box hugs its
            // content — inside a fixed-height slot it pushed every shorter block downwards.
            valign: 'top',
            margin: 0,
            autoFit: false,
            vert: tb.vert,
            wrap: !tb.oneLine && !tb.vert,
            lineSpacing: lnSpacePt,
            paraSpaceBefore: 0,
            paraSpaceAfter: 0,
          });
        }
      }
    }
  }

  // pptxgenjs cannot emit transitions or build animations, so write to a buffer and splice the
  // missing OOXML in with one zip pass (see inject-anim.ts). Each kind is opt-out via PptxOptions.
  let buf = (await pptx.write({ outputType: 'nodebuffer' })) as Buffer;
  const anims: SlideAnim[] = slidesData.map((d, i) => ({
    transition: opts.transitions === false ? undefined : { name: d.transition, durationMs: d.transitionMs ?? ir.transitions.duration },
    // One build spec per text box, in add order (= document order of text-bearing <p:sp>),
    // so inject-anim's textSpids() line up 1:1.
    builds: opts.builds === false ? undefined : d.regions.flatMap((r) => r.items.filter((i: any) => i._k === 'text').map((tb: any) => ({ pBuilds: paragraphBuilds(tb.runs) }))),
    fills: slideFills[i],
  }));
  buf = await injectAnim(buf, anims, { safe: false });
  // Brand theme (colours + fonts) instead of the Office theme pptxgenjs writes.
  {
    const { injectTheme, themeFromIr } = await import('./theme.js');
    buf = await injectTheme(buf, themeFromIr(ir, ir.meta.title ?? 'Slaide'));
  }
  // Embed the deck's web fonts (best-effort) so the file renders on machines that lack them.
  if (opts.embedFonts !== false && (ir.fontImports.length || ir.fontFiles?.length)) {
    const { embedFonts } = await import('./embed-fonts.js');
    buf = await embedFonts(buf, ir.fontImports, readFontFiles(ir, [dirname(resolve(deckPath)), masterDir]));
  }
  writeFileSync(opts.out, buf);
  return opts.out;
}

// Split a region's runs into paragraphs (pptxgenjs starts a new paragraph after each run whose
// breakLine is set) and flag the ones that carry a build, so they can reveal on click.
function paragraphBuilds(runs: Run[]): boolean[] {
  const flags: boolean[] = [];
  let cur = false;
  for (const r of runs) {
    if (r.b != null) cur = true;
    if (r.breakLine) {
      flags.push(cur);
      cur = false;
    }
  }
  flags.push(cur); // trailing paragraph (EXTRACT clears the last run's breakLine)
  return flags;
}

/** Read the theme's `file`-provider faces (TTF/OTF) for embedding; a file that can't be read
 *  is skipped (the export still succeeds, PowerPoint substitutes that face). */
function readFontFiles(ir: import('../types.js').DeckIR, dirs: string[]): import('./embed-fonts.js').FileFace[] {
  const out: import('./embed-fonts.js').FileFace[] = [];
  for (const f of ir.fontFiles ?? []) {
    if (!/\.(ttf|otf)(\?|$)/i.test(f.src) || /^[a-z]+:/i.test(f.src)) continue;
    const abs = dirs.map((d) => resolve(d, f.src.replace(/^\.\//, ''))).find((p) => existsSync(p));
    if (!abs) {
      console.warn(`[pptx-fonts] font file not found: ${f.src}`);
      continue;
    }
    out.push({ family: f.family, weight: f.weight, italic: f.italic, data: readFileSync(abs) });
  }
  return out;
}
