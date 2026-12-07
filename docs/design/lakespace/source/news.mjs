// LakeStudio News: a daily business newspaper written by Astro from verified checks.
// Newspaper feel comes from scale contrast, column rules and hairlines, not from a second typeface.
import { F, T, R, I, U, V, set, C, OV, cmd, ref, hex, VAR, TY, TSTYLE } from './lib.mjs';
import * as K from './kit.mjs';
export const LIST = [];

const { row, col, spacer, btn, iconBtn, floating } = K;
const PAPER = 'Toko Nusantara Daily';
const DATE = 'Monday, 30 November 2026';

// ---------------- type ----------------
/** Display text for headlines and reading text. News is the one place that uses sizes above Title/Document. */
/** The Display or Reading style a requested size snaps to. */
export function newsStyle(size, weight) {
  if (weight === 'Regular') return size >= 16 ? 'Reading/Lead' : 'Reading';
  return size >= 32 ? 'Display/Large' : size >= 26 ? 'Display' : size >= 19 ? 'Display/Small' : 'Reading/Medium';
}
function D(parent, text, size0, o = {}) {
  const style = newsStyle(size0, o.weight);
  const [size, lh, fs, , ls] = TY[style];
  const tok = o.c || 'text/primary';
  const props = { fontFamily: 'Geist', fontStyle: fs, fontSize: size, lineHeight: lh, letterSpacing: ls, fills: [hex(tok)] };
  if (o.W) props.sizingH = o.W;
  if (o.align) props.textAlign = o.align;
  const p = { type: 'text', text: String(text), name: o.name || 'Display', parent: ref(parent), props, select: false };
  if (o.w) p.width = o.w;
  if (o.x !== undefined) { p.x = o.x; p.y = o.y; props.absolute = true; }
  const as = cmd('node.create', p);
  if (TSTYLE[style]) cmd('style.apply', { ids: [ref(as)], style: ref(TSTYLE[style]) });
  if (VAR[tok]) cmd('variable.bind', { ids: [ref(as)], field: 'fill', variable: ref(VAR[tok]) });
  if (o.tnum) cmd('node.set', { ids: [ref(as)], props: { features: { tnum: true } } });
  return as;
}
const hair = (p, c = 'border/default') => R(p, { w: 10, h: 1, W: 'fill', fill: c, name: 'Hairline' });
const vrule = (p, h = 10) => R(p, { w: 1, h, H: 'fill', fill: 'border/default', name: 'Column rule' });
function doubleRule(p) { const f = F(p, { name: 'Double rule', w: 100, h: 4, W: 'fill', dir: 'v', g: 2 }); R(f, { w: 10, h: 1, W: 'fill', fill: 'ink' }); R(f, { w: 10, h: 1, W: 'fill', fill: 'ink' }); return f; }

/** Reading text built word by word so a single number or phrase can carry a mark. Marks: [[text|num]], [[text|hover]], [[text|sel]]. */
function prose(parent, text, o = {}) {
  const size = o.size || 15, w = o.w || 680;
  const box = F(parent, { name: o.name || 'Paragraph', w, h: 20, H: 'hug', dir: 'h', wrap: true, g: Math.round(size * 0.27) });
  cmd('node.set', { ids: [ref(box)], props: { counterAxisSpacing: 0 } });
  const parts = text.split(/(\[\[[^\]]+\]\])/).filter(Boolean);
  for (const part of parts) {
    const m = part.match(/^\[\[(.+)\|(\w+)\]\]$/);
    if (m) {
      const [, t, kind] = m;
      if (kind === 'sel') { for (const wd of t.split(' ')) { const h = F(box, { name: 'Selected', w: 10, h: 10, W: 'hug', H: 'hug', dir: 'h', p: [0, 2], fill: '#CFE0F7' }); D(h, wd, size, { weight: 'Regular', c: o.c || 'text/primary' }); } continue; }
      const f = F(box, { name: 'Live number', w: 10, h: 10, W: 'hug', H: 'hug', dir: 'v', g: 0, p: kind === 'hover' ? [0, 2] : 0, r: 3, fill: kind === 'hover' ? 'accent/lake-subtle' : null });
      D(f, t, size, { weight: 'Medium', c: 'text/primary', tnum: true });
      R(f, { w: Math.round(t.length * size * 0.56), h: 1, x: kind === 'hover' ? 2 : 0, y: Math.round(size * 1.5) - 2, absolute: true, fill: kind === 'hover' ? 'accent/lake' : 'text/disabled', dashes: [2, 2], name: 'Dotted underline' });
      continue;
    }
    for (const wd of part.trim().split(/\s+/).filter(Boolean)) D(box, wd, size, { weight: 'Regular', c: o.c || 'text/primary' });
  }
  return box;
}

// ---------------- small charts ----------------
function pts(data, W, Hh, max, min = 0) { return data.map((v, i) => [(i * W) / (data.length - 1), Hh - ((v - min) / (max - min)) * Hh]); }
function pathOf(p) { return p.map((q, i) => `${i ? 'L' : 'M'}${q[0].toFixed(1)} ${q[1].toFixed(1)}`).join(''); }
function spark(parent, data, o = {}) {
  const W = o.w || 72, Hh = o.h || 20; const f = F(parent, { name: 'Sparkline', w: W, h: Hh });
  const max = Math.max(...data), min = Math.min(...data);
  const p = pts(data, W - 3, Hh - 4, max, min).map(([x, y]) => [x, y + 2]);
  V(f, pathOf(p), { stroke: o.c || 'text/muted', sw: 1.25, name: 'Line' });
  const last = p[p.length - 1]; R(f, { type: 'ellipse', w: 5, h: 5, x: last[0] - 2.5, y: last[1] - 2.5, fill: o.c || 'text/muted', absolute: true, name: 'Now' });
  return f;
}
function miniBars(parent, data, o = {}) {
  const W = o.w || 96, Hh = o.h || 32; const f = F(parent, { name: 'Mini bars', w: W, h: Hh });
  const max = Math.max(...data), slot = W / data.length;
  data.forEach((v, i) => { const h = Math.max(2, (v / max) * Hh); R(f, { w: slot - 2, h, x: i * slot, y: Hh - h, r: 1, fill: i === data.length - 1 ? (o.c || 'accent/lake') : 'chart/7', absolute: true, name: 'Bar' }); });
  return f;
}
const SBY = [5.4, 5.7, 5.5, 5.9, 5.6, 5.3, 5.8, 5.6, 5.5, 5.9, 5.7, 5.4, 5.6, 5.8, 5.5, 5.7, 5.6, 6.4, 7.9, 9.1, 9.8, 10.6, 11.2, 11.0, 11.9, 12.4, 12.1, 11.6, 12.0, 11.8];
const OTH = [5.2, 5.4, 5.1, 5.3, 5.5, 5.2, 5.3, 5.1, 5.4, 5.2, 5.0, 5.3, 5.2, 5.4, 5.1, 5.3, 5.2, 5.3, 5.4, 5.2, 5.1, 5.3, 5.2, 5.4, 5.1, 5.2, 5.3, 5.2, 5.1, 5.2];

/** Hero chart: refund rate, Surabaya against other cities, with the courier switch marked. hover: index of the reading line. */
function heroChart(parent, o = {}) {
  const W = o.w || 760, Hh = o.h || 176, max = 14, L = 34;
  const f = F(parent, { name: 'Hero chart', w: W + L, h: Hh + 22 });
  for (const v of [0, 4, 8, 12]) {
    const y = Hh - (v / max) * Hh;
    R(f, { w: W, h: 1, x: L, y, fill: v === 0 ? 'border/strong' : 'border/subtle', absolute: true, name: 'Grid' });
    T(f, v + '%', 'Caption', { c: 'text/muted', x: 0, y: y - 7, absolute: true });
  }
  const pS = pts(SBY, W, Hh, max).map(([x, y]) => [x + L, y]), pO = pts(OTH, W, Hh, max).map(([x, y]) => [x + L, y]);
  V(f, `M${pS[0][0]} ${Hh}` + pS.map((q) => `L${q[0].toFixed(1)} ${q[1].toFixed(1)}`).join('') + `L${pS[pS.length - 1][0]} ${Hh}Z`, { fill: '#1A66CC14', stroke: null, sw: 0, name: 'Area' });
  V(f, pathOf(pO), { stroke: '#A1A1AA', sw: 1.5, name: 'Other cities' });
  V(f, pathOf(pS), { stroke: 'accent/lake', sw: 2, name: 'Surabaya' });
  const ax = pS[17][0];
  R(f, { w: 1, h: Hh, x: ax, y: 0, fill: 'text/disabled', dashes: [3, 3], absolute: true, name: 'Courier switch' });
  const an = F(f, { name: 'Annotation', w: 10, h: 10, W: 'hug', H: 'hug', x: ax - 196, y: 4, absolute: true, dir: 'v', g: 0, ai: 'max' });
  T(an, 'Courier switch, 18 Nov', 'Caption/Medium', { c: 'text/primary' }); T(an, 'JNE Express takes Surabaya', 'Caption', { c: 'text/muted' });
  T(f, '1 Nov', 'Caption', { c: 'text/muted', x: L, y: Hh + 6, absolute: true });
  T(f, '15 Nov', 'Caption', { c: 'text/muted', x: L + W * 14 / 29 - 14, y: Hh + 6, absolute: true });
  T(f, '30 Nov', 'Caption', { c: 'text/muted', x: L + W - 34, y: Hh + 6, absolute: true });
  if (o.hover !== undefined) {
    const i = o.hover, x = pS[i][0];
    R(f, { w: 1, h: Hh, x, y: 0, fill: 'ink', absolute: true, name: 'Reading line' });
    for (const [p, c] of [[pO, '#A1A1AA'], [pS, 'accent/lake']]) R(f, { type: 'ellipse', w: 9, h: 9, x: p[i][0] - 4.5, y: p[i][1] - 4.5, fill: c, stroke: 'bg/surface', sw: 2, absolute: true, name: 'Point' });
    const tip = floating(f, { name: 'Chart tooltip', w: 196, x: x - 208, y: pS[i][1] + 8, p: [8, 10], g: 4, r: 10 });
    T(tip, 'Thursday 26 November', 'Caption/Medium');
    for (const [c, l, v] of [['accent/lake', 'Surabaya', '12.4%'], ['#A1A1AA', 'Other cities', '5.2%']]) {
      const r = row(tip, { g: 6, ai: 'center' }); R(r, { w: 8, h: 2, r: 1, fill: c }); T(r, l, 'Caption', { c: 'text/secondary', W: 'fill' }); T(r, v, 'Caption/Medium', { tnum: true });
    }
    hair(tip, 'border/subtle'); T(tip, '318 refunds of 2,565 orders', 'Caption', { c: 'text/muted' });
  }
  return f;
}

// ---------------- shared page parts ----------------
function topActions(o = {}) {
  return (bar) => {
    const g = row(bar, { W: 'hug', g: 2, ai: 'center' });
    iconBtn(g, 'chevron-left', 'Ghost', 'sm');
    const ed = F(g, { name: 'Edition picker', w: 10, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 7, fill: o.picker ? 'bg/surface' : null, stroke: o.picker ? 'border/strong' : null });
    I(ed, 'calendar', 'text/muted', 13); T(ed, 'Today · Edition 214', 'Caption', { c: 'text/primary' }); I(ed, 'chevron-down', 'text/muted', 11);
    iconBtn(g, 'chevron-right', 'Ghost', 'sm');
    iconBtn(bar, 'refresh-cw', 'Ghost', 'sm');
    const ma = F(bar, { name: 'Monitor alerts', w: 10, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 8], r: 7, stroke: 'border/default', fill: o.alerts ? 'bg/muted' : 'bg/surface' });
    I(ma, 'bell-ring', 'text/secondary', 13); T(ma, 'Monitor alerts', 'Caption', { c: 'text/primary' });
    const n = F(ma, { name: 'Count', w: 10, h: 16, W: 'hug', dir: 'h', ai: 'center', p: [0, 5], r: 8, fill: 'status/danger' }); T(n, '4', 'Caption/Medium', { c: 'text/inverse', tnum: true });
  };
}
function newsScreen(name, o = {}) {
  return K.studioScreen(name, { nav: 'news', crumbs: o.crumbs || ['News'], actions: topActions(o), right: o.right, rightW: o.rightW });
}
function masthead(c) {
  const m = F(c, { name: 'Masthead', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [16, 32, 0, 32] });
  const top = row(m, { ai: 'center', g: 8 });
  T(top, DATE, 'Caption', { c: 'text/secondary' }); spacer(top);
  T(top, 'Edition 214 · Written by Astro from 41 checks at 06:00', 'Caption', { c: 'text/muted' });
  D(m, PAPER, 34, { W: 'fill', align: 'center', name: 'Paper name', ls: -1 });
  doubleRule(m);
  return m;
}
const CONDITIONS = [
  ['Revenue yesterday', 'Rp 4.82 B', '+6.1%', 'status/success', [3.9, 4.1, 4.0, 4.3, 4.2, 4.5, 4.4, 4.6, 4.82]],
  ['Orders', '38,412', '+3.4%', 'status/success', [34, 35, 36, 35, 37, 36, 37, 38, 38.4]],
  ['Refund rate', '6.1%', '+0.9 pts', 'status/danger', [5.2, 5.2, 5.3, 5.5, 5.6, 5.8, 5.9, 6.0, 6.1]],
  ['Stock-outs', '112 SKUs', '−18 since Friday', 'status/success', [150, 144, 141, 136, 130, 128, 121, 116, 112]],
];
/** "Business conditions": four live numbers, read like a weather strip. */
function conditions(c, o = {}) {
  const s = F(c, { name: 'Business conditions', w: 100, h: 54, W: 'fill', dir: 'h', ai: 'center', p: [0, 32], g: 0 });
  CONDITIONS.forEach(([l, v, d, tone, data], i) => {
    if (i) R(s, { w: 1, h: 32, fill: 'border/default', name: 'Column rule' });
    const updated = o.updated && l === 'Refund rate';
    const cell = F(s, { name: l, w: 100, h: 54, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, i < 3 ? 18 : 0, 0, i ? 18 : 0] });
    const t = col(cell, { g: 1, W: 'fill' });
    T(t, l, 'Caption', { c: 'text/muted' });
    const vr = row(t, { g: 6, ai: 'center' });
    const vb = F(vr, { name: 'Value', w: 10, h: 10, W: 'hug', H: 'hug', dir: 'h', p: updated ? [0, 4] : 0, r: 4, fill: updated ? 'accent/lake-subtle' : null, stroke: updated ? 'accent/lake' : null });
    D(vb, v, 17, { tnum: true });
    T(vr, d, 'Caption', { c: tone });
    spark(cell, data, { c: tone === 'status/danger' ? 'status/danger' : 'text/muted' });
  });
  return s;
}
const DESKS = [['All desks', 12], ['Sales', 3], ['Operations', 2], ['Customers', 3], ['Finance', 2], ['Supply', 2]];
function deskBar(c, o = {}) {
  const d = F(c, { name: 'Desks', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 4, p: [0, 32], stroke: 'border/default', strokeSides: [1, 0, 1, 0] });
  DESKS.forEach(([l, n], i) => {
    const on = i === (o.active || 0);
    const b = F(d, { name: l, w: 10, h: 24, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 10], r: 12, fill: on ? 'ink' : null });
    T(b, l, on ? 'Caption/Medium' : 'Caption', { c: on ? 'text/inverse' : 'text/secondary' }); T(b, String(n), 'Caption', { c: on ? '#FFFFFFB3' : 'text/muted', tnum: true });
  });
  spacer(d);
  const cm = row(d, { W: 'hug', g: 6, ai: 'center' });
  R(cm, { type: 'ellipse', w: 6, h: 6, fill: 'status/danger' }); T(cm, '3 critical', 'Caption', { c: 'text/secondary' });
  T(cm, '/', 'Caption', { c: 'text/disabled' });
  R(cm, { type: 'ellipse', w: 6, h: 6, fill: 'status/warning' }); T(cm, '9 material', 'Caption', { c: 'text/secondary' });
  return d;
}
function kicker(p, tone, label, desk, when) {
  const r = row(p, { g: 8, ai: 'center' });
  U(r, 'Badge', { Tone: tone, Label: label });
  T(r, desk, 'Caption/Medium', { c: 'text/secondary' }); T(r, '·', 'Caption', { c: 'text/disabled' }); T(r, when, 'Caption', { c: 'text/muted' });
  return r;
}
function byline(p) {
  const r = row(p, { W: 'hug', g: 6, ai: 'center' });
  const a = F(r, { name: 'Astro mark', w: 18, h: 18, r: 9, fill: 'accent/lake-subtle', dir: 'h', ai: 'center', jc: 'center' }); I(a, 'sparkle', 'accent/lake', 11);
  T(r, 'Written by Astro', 'Caption/Medium', { c: 'text/primary' });
  T(r, '·', 'Caption', { c: 'text/disabled' });
  I(r, 'badge-check', 'status/success', 13); T(r, 'verified against 3 queries', 'Caption', { c: 'text/secondary' });
  T(r, '·', 'Caption', { c: 'text/disabled' }); T(r, 'Updated 06:00', 'Caption', { c: 'text/muted' });
  return r;
}
function chips(p, items, active) {
  const r = row(p, { W: 'hug', g: 2, ai: 'center' });
  items.forEach((t, i) => { const b = F(r, { name: t, w: 10, h: 22, W: 'hug', dir: 'h', ai: 'center', p: [0, 8], r: 6, fill: i === active ? 'bg/muted' : null }); T(b, t, i === active ? 'Caption/Medium' : 'Caption', { c: i === active ? 'text/primary' : 'text/muted' }); });
  return r;
}
function chartLegend(p) {
  const r = row(p, { W: 'hug', g: 14, ai: 'center' });
  for (const [l, c] of [['Surabaya', 'accent/lake'], ['Other cities', '#A1A1AA']]) { const it = row(r, { W: 'hug', g: 6, ai: 'center' }); R(it, { w: 12, h: 2, r: 1, fill: c }); T(it, l, 'Caption', { c: 'text/secondary' }); }
  return r;
}
const BRIEF = [
  ['Sales', 'Material', 'Jakarta baskets grew for a third week', 'Average basket Rp 286K, up 4.2%. Home goods led.', '+4.2%', 'status/success'],
  ['Customers', 'Material', 'Gold members return fewer items', '41% fewer returns than other members this month.', '−41%', 'status/success'],
  ['Supply', 'Critical', 'Two suppliers missed the Thursday slot', 'PT Sinar Jaya and CV Makmur, 61 SKUs at risk in Bandung.', '61 SKUs', 'status/danger'],
  ['Finance', 'Material', 'Card fees rose with the new acquirer', 'Rp 182 M in November, 12% above plan.', '+12%', 'status/warning'],
  ['Operations', 'Material', 'Same-day delivery back above 90%', 'Jakarta reached 92.4% after the second hub opened.', '92.4%', 'status/success'],
];
function inBrief(p, n = 5) {
  const c = col(p, { w: 300, g: 0 });
  const h = row(c, { ai: 'center', g: 6, p: [0, 0, 8, 0] }); T(h, 'In brief', 'Title/Section'); spacer(h); T(h, '9 stories', 'Caption', { c: 'text/muted' });
  R(c, { w: 10, h: 2, W: 'fill', fill: 'ink', name: 'Heavy rule' });
  BRIEF.slice(0, n).forEach(([desk, tag, head, line, num, tone], i) => {
    const it = col(c, { g: 4, p: [11, 0, 11, 0] });
    const k = row(it, { g: 6, ai: 'center' }); T(k, desk, 'Caption/Medium', { c: 'text/secondary' }); if (tag === 'Critical') { R(k, { type: 'ellipse', w: 6, h: 6, fill: 'status/danger' }); T(k, 'Critical', 'Caption', { c: 'status/danger' }); } spacer(k); T(k, num, 'Caption/Medium', { c: tone, tnum: true });
    D(it, head, 14, { w: 300, name: 'Headline' });
    T(it, line, 'Caption', { c: 'text/muted', w: 300 });
    if (i < n - 1) hair(c, 'border/subtle');
  });
  return c;
}
function ticker(c) {
  const t = F(c, { name: 'Ticker', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 18, p: [0, 32], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 0, 0], clipC: true });
  const l = row(t, { W: 'hug', g: 6, ai: 'center' }); R(l, { type: 'ellipse', w: 6, h: 6, fill: 'status/danger' }); T(l, 'Live', 'Caption/Medium');
  for (const [txt, v, tone, ic] of [['Bandung stock-outs', '41 SKUs', 'status/danger', 'arrow-up'], ['Gold churn', '1.9%', 'status/success', 'arrow-down'], ['Jakarta basket', 'Rp 286K', 'status/success', 'arrow-up'], ['Card fees', 'Rp 182 M', 'status/warning', 'arrow-up'], ['Surabaya refunds', '11.8%', 'status/danger', 'arrow-up'], ['Same-day delivery', '92.4%', 'status/success', 'arrow-up']]) {
    const it = row(t, { W: 'hug', g: 5, ai: 'center' }); T(it, txt, 'Caption', { c: 'text/secondary' }); I(it, ic, tone, 11); T(it, v, 'Caption/Medium', { c: tone, tnum: true });
  }
  return t;
}

// ---------------- N1 Front page ----------------
function frontPage(name, o = {}) {
  const r = newsScreen(name, o);
  const c = r.content;
  masthead(c); conditions(c, o); deskBar(c);
  const main = F(c, { name: 'Front page', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', g: 24, p: [16, 32, 0, 32], clipC: true });
  const lead = col(main, { W: 'fill', g: 9, name: 'Lead story' });
  kicker(lead, 'Danger', 'Critical', 'Operations desk', '2 h ago');
  D(lead, 'Refunds in Surabaya doubled after the courier switch', 30, { w: 779, name: 'Headline' });
  D(lead, 'Since JNE Express took over Surabaya deliveries on 18 November, 11.8% of orders there came back as refunds, against 5.6% the month before. Damaged parcels explain most of the rise.', 15, { weight: 'Regular', w: 740, c: 'text/secondary', name: 'Deck' });
  byline(lead);
  const ch = col(lead, { g: 8, p: [6, 0, 0, 0] });
  const chh = row(ch, { ai: 'center', g: 10 }); T(chh, 'Refund rate by delivery city', 'Caption/Medium'); chartLegend(chh); spacer(chh); chips(chh, ['7 d', '30 d', '90 d'], 1);
  heroChart(ch, { w: 744, h: 196, hover: o.hover });
  const cols = row(lead, { g: 24, p: [4, 0, 0, 0] });
  const c1 = col(cols, { g: 4 }); T(c1, 'What happened', 'Caption/Medium', { c: 'text/secondary' });
  T(c1, '2,914 Surabaya orders were refunded in the 12 days after the switch. 71% were marked "arrived damaged", a reason that was 22% before.', 'Body/Prose', { w: 370 });
  const c2 = col(cols, { g: 4 }); T(c2, 'What to check', 'Caption/Medium', { c: 'text/secondary' });
  T(c2, 'Whether damage is limited to fragile categories, and if Malang, on the same courier since Friday, starts to follow.', 'Body/Prose', { w: 370 });
  vrule(main);
  inBrief(main);
  ticker(c);
  return r;
}
export function n1() { frontPage('N1 News · Front page, reading the lead chart', { hover: 25 }); }

// ---------------- N2 Mid page ----------------
function slimMasthead(c, progress, desk = 1) {
  const m = F(c, { name: 'Condensed masthead', w: 100, h: 46, W: 'fill', dir: 'h', ai: 'center', g: 14, p: [0, 32], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  D(m, PAPER, 17); T(m, DATE, 'Caption', { c: 'text/muted' }); spacer(m);
  DESKS.forEach(([l], i) => T(m, l, i === desk ? 'Caption/Medium' : 'Caption', { c: i === desk ? 'text/primary' : 'text/muted' }));
  const pr = F(c, { name: 'Reading progress', w: 100, h: 2, W: 'fill', dir: 'h' }); R(pr, { w: Math.round(1192 * progress), h: 2, fill: 'accent/lake', name: 'Read' });
}
function deskHead(p, name, note, link) {
  const h = col(p, { g: 6 });
  const r = row(h, { ai: 'max', g: 10 }); D(r, name, 20); T(r, note, 'Caption', { c: 'text/muted' }); spacer(r);
  if (link) { const a = row(r, { W: 'hug', g: 4, ai: 'center' }); T(a, link, 'Caption', { c: 'text/secondary' }); I(a, 'chevron-right', 'text/muted', 12); }
  R(h, { w: 10, h: 2, W: 'fill', fill: 'ink', name: 'Heavy rule' });
  return h;
}
function javaMap(p) {
  const W = 340, Hh = 150; const f = F(p, { name: 'City map', w: W, h: Hh, r: 8, fill: 'bg/subtle', clipC: true });
  V(f, 'M14 58L52 46L96 50L140 58L188 62L232 66L276 72L300 84L278 94L230 92L180 88L130 84L82 80L40 76L16 68Z', { fill: '#E4E4E8', stroke: null, sw: 0, name: 'Java' });
  V(f, 'M312 86L326 82L334 90L322 96Z', { fill: '#E4E4E8', stroke: null, sw: 0, name: 'Bali' });
  const cities = [['Jakarta', 44, 56, 10], ['Bandung', 72, 72, 8], ['Semarang', 150, 64, 7], ['Yogyakarta', 160, 82, 6], ['Surabaya', 250, 72, 20, 'status/danger'], ['Malang', 254, 90, 10, 'status/warning'], ['Denpasar', 324, 90, 5]];
  for (const [n, x, y, s, c] of cities) R(f, { type: 'ellipse', w: s, h: s, x: x - s / 2, y: y - s / 2, fill: c || '#A1A1AA', absolute: true, opacity: c ? 0.9 : 1, name: n });
  for (const [n, x, y, st, tc] of [['Jakarta', 22, 32, 'Caption', 'text/secondary'], ['Bandung', 56, 82, 'Caption', 'text/secondary'], ['Surabaya', 222, 44, 'Caption/Medium', 'status/danger'], ['Malang', 266, 96, 'Caption', 'status/warning']]) T(f, n, st, { c: tc, x, y, absolute: true });
  const lg = F(f, { name: 'Legend', w: 10, h: 10, W: 'hug', H: 'hug', x: 10, y: 126, absolute: true, dir: 'h', g: 6, ai: 'center' });
  R(lg, { type: 'ellipse', w: 6, h: 6, fill: '#A1A1AA' }); T(lg, 'Dot size = refunds', 'Caption', { c: 'text/muted' });
  F(lg, { name: 'gap', w: 4, h: 4 }); R(lg, { type: 'ellipse', w: 6, h: 6, fill: 'status/danger' }); T(lg, 'Above baseline', 'Caption', { c: 'text/muted' });
  return f;
}
export function n2() {
  const r = newsScreen('N2 News · Mid page, desks in columns', { crumbs: ['News', 'Sales'] });
  const c = r.content; slimMasthead(c, 0.38);
  const b = F(c, { name: 'Page', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 16, p: [18, 32, 0, 32], clipC: true });
  deskHead(b, 'Sales', '3 stories · 1 critical', 'All Sales stories');
  const g = F(b, { name: 'Three columns', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', g: 22 });
  // column 1: small multiples story
  const c1 = col(g, { w: 340, g: 10 });
  kicker(c1, 'Warning', 'Material', 'Sales', '06:00');
  D(c1, 'Jakarta baskets grew for a third week', 22, { w: 340 });
  T(c1, 'The average basket reached Rp 286K. Home goods did most of the work, with beauty flat and groceries a little lower.', 'Body/Prose', { w: 340 });
  const sm = F(c1, { name: 'Small multiples', w: 340, h: 40, H: 'hug', dir: 'h', g: 14 });
  for (const [l, v, d, data, tone] of [['Home', 'Rp 412K', '+9.8%', [3, 3.2, 3.4, 3.3, 3.6, 3.9, 4.1, 4.12], 'status/success'], ['Beauty', 'Rp 198K', '+0.4%', [2, 1.9, 2, 2, 1.95, 2, 1.98, 1.98], 'status/neutral'], ['Grocery', 'Rp 241K', '−1.2%', [2.5, 2.5, 2.48, 2.46, 2.45, 2.44, 2.43, 2.41], 'status/danger']]) {
    const m = col(sm, { g: 3, w: 104 }); T(m, l, 'Caption', { c: 'text/muted' }); D(m, v, 14, { tnum: true }); miniBars(m, data, { w: 100, h: 30, c: tone === 'status/success' ? 'accent/lake' : 'text/disabled' }); T(m, d + ' w/w', 'Caption', { c: tone });
  }
  T(c1, 'Weekly average basket, last 8 weeks. The last bar is this week.', 'Caption', { c: 'text/muted', w: 340 });
  hair(c1, 'border/subtle');
  kicker(c1, 'Warning', 'Material', 'Finance', '06:00');
  D(c1, 'Card fees rose with the new acquirer', 17, { w: 340 });
  const ff = row(c1, { g: 12, ai: 'center' }); T(ff, 'Rp 182 M in November, 12% above plan. The fee per transaction moved from 1.9% to 2.1%.', 'Body/Prose', { w: 250 }); spark(ff, [150, 152, 155, 158, 162, 170, 176, 182], { w: 76, h: 28, c: 'status/warning' });
  vrule(g);
  // column 2: map story + pull quote
  const c2 = col(g, { w: 340, g: 10 });
  kicker(c2, 'Danger', 'Critical', 'Operations', '2 h ago');
  D(c2, 'Where the refunds moved', 22, { w: 340 });
  javaMap(c2);
  T(c2, 'Surabaya holds 64% of the extra refunds. Malang, on the same courier since Friday, is the city to watch.', 'Body/Prose', { w: 340 });
  const q = F(c2, { name: 'Pull quote', w: 340, h: 40, H: 'hug', dir: 'h', g: 14, p: [12, 0, 0, 0] });
  R(q, { w: 3, h: 10, H: 'fill', fill: 'accent/lake', name: 'Rule' });
  const qc = col(q, { g: 8, W: 'fill' }); D(qc, 'Gold members returned 41% fewer items than everyone else this month.', 20, { w: 316 });
  T(qc, 'Customers desk · from the customer_360 semantic view', 'Caption', { c: 'text/muted' });
  vrule(g);
  // column 3: by the numbers
  const c3 = col(g, { W: 'fill', g: 0 });
  const bn = F(c3, { name: 'By the numbers', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 0, p: [12, 14, 4, 14], fill: 'bg/subtle', r: 10 });
  T(bn, 'By the numbers', 'Title/Section'); F(bn, { name: 'gap', w: 4, h: 4 });
  const BN = [['Rp 4.82 B', 'revenue on Sunday, the best Sunday since Lebaran', 'text/primary'], ['2,914', 'refunds in Surabaya since the courier switch', 'status/danger'], ['92.4%', 'Jakarta orders delivered the same day', 'status/success'], ['61', 'SKUs at risk after two missed supplier slots', 'status/warning']];
  BN.forEach(([v, l, tone], i) => {
    const it = col(bn, { g: 1, p: [8, 0, 8, 0] }); D(it, v, 22, { c: tone, tnum: true }); T(it, l, 'Caption', { c: 'text/secondary', w: 300 });
    if (i < BN.length - 1) hair(bn, 'border/default');
  });
  F(c3, { name: 'gap', w: 4, h: 16 });
  kicker(c3, 'Danger', 'Critical', 'Supply', '05:40');
  F(c3, { name: 'gap', w: 4, h: 6 });
  D(c3, 'Two suppliers missed the Thursday slot', 17, { w: 268 });
  F(c3, { name: 'gap', w: 4, h: 6 });
  T(c3, 'PT Sinar Jaya and CV Makmur, 61 SKUs at risk in Bandung by Wednesday.', 'Body/Prose', { w: 268 });
  F(b, { name: 'gap', w: 4, h: 6 });
  deskHead(b, 'Customers', '3 stories', 'All Customers stories');
  const cr = F(b, { name: 'Customers stories', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 22 });
  [['Gold members return fewer items', '41% fewer returns than other members this month.', '−41%', 'status/success', [9, 8.6, 8.1, 7.2, 6.4, 5.9, 5.3]],
   ['New members buy again sooner', 'Second order after 19 days, was 26 days in October.', '19 days', 'status/success', [26, 25, 24, 22, 21, 20, 19]],
   ['Complaints about late parcels fell', '312 this week, the lowest since the second hub opened.', '312', 'status/success', [520, 480, 430, 400, 360, 330, 312]]].forEach(([t, l, v, tone, data], i) => {
    if (i) vrule(cr);
    const s1 = F(cr, { name: t, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 12, ai: 'min' });
    const tc = col(s1, { g: 4, W: 'fill' }); D(tc, t, 15, { w: 230 }); T(tc, l, 'Caption', { c: 'text/muted', w: 230 });
    const nc = col(s1, { g: 4, W: 'hug', ai: 'max' }); D(nc, v, 15, { c: tone, tnum: true }); spark(nc, data, { w: 64, h: 22, c: 'text/muted' });
  });
}

// ---------------- N3 Reading a story ----------------
const SECTIONS = ['What happened', 'Why it matters', 'Where it moved', 'Against the same weekday', 'What to check', 'Business rules', 'How this story was verified', 'Related signals and findings'];
function scrubChart(p) {
  const W = 640, Hh = 84; const f = F(p, { name: 'Scrubbable chart', w: W, h: Hh + 40 });
  const data = [212, 198, 230, 205, 220, 214, 226, 209, 221, 233, 210, 218, 224, 215, 228, 219, 221, 268, 331, 372, 401, 433, 452, 447, 481, 503, 489, 470, 486, 478];
  const max = 540, slot = W / data.length;
  data.forEach((v, i) => { const h = (v / max) * Hh; const inSel = i >= 17; R(f, { w: slot - 3, h, x: i * slot, y: Hh - h, r: 2, fill: inSel ? 'accent/lake' : 'chart/7', absolute: true, name: 'Day' }); });
  R(f, { w: W, h: 1, x: 0, y: Hh, fill: 'border/strong', absolute: true });
  const bx = 17 * slot - 2, bw = 13 * slot;
  R(f, { w: bw, h: Hh + 6, x: bx, y: -3, fill: '#1A66CC0F', stroke: 'accent/lake', sw: 1, r: 4, absolute: true, name: 'Selected range' });
  for (const x of [bx - 3, bx + bw - 4]) F(f, { name: 'Handle', w: 7, h: 22, x, y: Hh / 2 - 11, r: 3, fill: 'bg/surface', stroke: 'accent/lake', sw: 1.5, absolute: true });
  T(f, '1 Nov', 'Caption', { c: 'text/muted', x: 0, y: Hh + 6, absolute: true });
  T(f, '18 Nov', 'Caption/Medium', { c: 'accent/lake', x: bx, y: Hh + 6, absolute: true });
  T(f, '30 Nov', 'Caption/Medium', { c: 'accent/lake', x: W - 36, y: Hh + 6, absolute: true });
  const s = F(f, { name: 'Selection summary', w: 10, h: 10, W: 'hug', H: 'hug', x: 0, y: Hh + 24, absolute: true, dir: 'h', g: 6, ai: 'center' });
  T(s, '18–30 Nov', 'Caption/Medium'); T(s, '5,429 refunds, 2.1× the 13 days before. Drag the handles and the text above follows.', 'Caption', { c: 'text/muted' });
  return f;
}
function article(name, o = {}) {
  const r = newsScreen(name, { crumbs: ['News', 'Operations', 'Refunds in Surabaya doubled…'] });
  const c = r.content; slimMasthead(c, 0.22, 2);
  const g = F(c, { name: 'Story', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', g: 0, clipC: true });
  const rail = F(g, { name: 'On this story', w: 192, h: 100, H: 'fill', dir: 'v', g: 2, p: [28, 12, 0, 24] });
  T(rail, 'On this story', 'Caption', { c: 'text/muted' }); F(rail, { name: 'gap', w: 4, h: 6 });
  SECTIONS.forEach((s, i) => { const it = F(rail, { name: s, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 8 }); R(it, { w: 2, h: 16, fill: i === 0 ? 'accent/lake' : 'border/default' }); T(it, s, i === 0 ? 'Caption/Medium' : 'Caption', { c: i === 0 ? 'text/primary' : 'text/muted', W: 'fill', trunc: true }); });
  const a = F(g, { name: 'Article', w: 690, h: 100, H: 'fill', dir: 'v', g: 13, p: [24, 10, 0, 10], clipC: true });
  kicker(a, 'Danger', 'Critical', 'Operations desk', 'Monday 30 November, 06:00');
  D(a, 'Refunds in Surabaya doubled after the courier switch', 28, { w: 670 });
  D(a, 'Damaged parcels explain most of the rise. Malang moved to the same courier on Friday and is the next city to watch.', 16, { weight: 'Regular', w: 640, c: 'text/secondary' });
  const br = row(a, { ai: 'center', g: 6 }); byline(br); spacer(br);
  for (const [ic, t] of [['thumbs-up', 'More like this'], ['thumbs-down', 'Less like this']]) { const b = F(br, { name: t, w: 10, h: 24, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 7, stroke: 'border/default' }); I(b, ic, 'text/secondary', 12); T(b, t, 'Caption', { c: 'text/secondary' }); }
  hair(a);
  T(a, 'What happened', 'Caption/Medium', { c: 'text/secondary' });
  const lead = row(a, { g: 18, ai: 'min' });
  const dn = col(lead, { w: 112, g: 2 }); D(dn, '11.8%', 38, { c: 'status/danger', tnum: true }); T(dn, 'of Surabaya orders refunded since 18 Nov', 'Caption', { c: 'text/muted', w: 108 });
  const para = o.para || 'Before the switch, Surabaya refunded [[5.6%|num]] of delivered orders, close to every other city. In the 12 days since JNE Express took over, the rate rose to [[11.8%|num]]. Of the [[2,914|num]] refunds, 71% carry the reason "arrived damaged", which was 22% in October. Most are glassware and small appliances.';
  prose(lead, para, { w: 530, size: 15 });
  T(a, 'Where it moved', 'Caption/Medium', { c: 'text/secondary' });
  const ch = row(a, { ai: 'center', g: 10 }); T(ch, 'Refunds per day, Surabaya', 'Caption/Medium'); spacer(ch); chips(ch, ['Since switch', '30 d', '90 d'], 1);
  scrubChart(a);
  const why = F(a, { name: 'Why it matters', w: 660, h: 40, H: 'hug', dir: 'v', g: 4, p: [10, 14], r: 10, fill: 'bg/subtle' });
  T(why, 'Why it matters', 'Caption/Medium', { c: 'text/secondary' });
  T(why, 'Each refund costs Rp 64K in return shipping and write-off, about Rp 186 M since the switch. At this rate December would cost Rp 470 M.', 'Body/Prose', { w: 630 });
  const side = F(g, { name: 'Verification', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: [24, 24, 0, 12] });
  const v = K.card(side, { p: [12, 14], g: 9 });
  const vh = row(v, { ai: 'center', g: 6 }); T(vh, 'How this story was verified', 'Title/Section', { W: 'fill' }); U(vh, 'Badge', { Tone: 'Success', Label: 'Trusted' });
  for (const [ic, t, s] of [['layers', 'sales_analytics', 'Semantic view · refund_rate'], ['terminal', 'Refunds by city and day', 'Query · 1.2 s · 06:00'], ['terminal', 'Refund reasons, Oct vs Nov', 'Query · 0.8 s · 06:00'], ['terminal', 'Courier by city', 'Query · 0.3 s · 06:00']]) {
    const it = row(v, { g: 8, ai: 'center' }); I(it, ic, 'text/muted', 13); const tc = col(it, { g: 0, W: 'fill' }); T(tc, t, ic === 'layers' ? 'Mono' : 'Caption/Medium'); T(tc, s, 'Caption', { c: 'text/muted' }); I(it, 'chevron-right', 'text/disabled', 12);
  }
  T(v, 'Rows are what your role can see. Figures match the semantic view to the rupiah.', 'Caption', { c: 'text/muted', w: 250 });
  const rel = K.card(side, { p: [12, 14], g: 9 });
  T(rel, 'Related signals and findings', 'Title/Section');
  for (const [dot, t, s] of [['status/warning', 'Malang refunds 7.1%', 'Above baseline since Saturday'], ['status/danger', 'Damage reason share 71%', 'Was 22% in October'], ['text/disabled', 'Courier on-time rate 96%', 'Parcels arrive on time, but damaged']]) {
    const it = row(rel, { g: 8, ai: 'min' }); F(it, { name: 'dot', w: 6, h: 14, dir: 'v', jc: 'center' }); const d0 = it; R(d0, { type: 'ellipse', w: 6, h: 6, fill: dot, x: 0, y: 5, absolute: true }); const tc = col(it, { g: 0, W: 'fill' }); T(tc, t, 'Caption/Medium'); T(tc, s, 'Caption', { c: 'text/muted' });
  }
  const act = col(side, { g: 8 });
  const ask = F(act, { name: 'Ask Astro about this story', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], r: 9, stroke: 'border/strong', fill: 'bg/surface' });
  I(ask, 'sparkle', 'accent/lake', 14); T(ask, 'Ask Astro about this story', 'Body', { c: 'text/muted', W: 'fill' }); U(ask, 'Kbd', { Keys: '/' });
  set(btn(act, ['Investigate in Studio', 'Primary', 'arrow-up-right']), { sizingH: 'fill' });
  return r;
}
export function n3() { article('N3 News · Reading a story'); }

// ---------------- N4 Interaction moments ----------------
export function n4a() {
  const r = article('N4a News · Hovering a number', { para: 'Before the switch, Surabaya refunded [[5.6%|num]] of delivered orders, close to every other city. In the 12 days since JNE Express took over, the rate rose to [[11.8%|hover]]. Of the [[2,914|num]] refunds, 71% carry the reason "arrived damaged", which was 22% in October. Most are glassware and small appliances.' });
  const sc = r.screen;
  const pop = floating(sc, { name: 'Number popover', w: 300, x: POP.x, y: POP.y, p: [12, 14], g: 8, r: 12 });
  const h = row(pop, { ai: 'center', g: 6 }); T(h, 'Refund rate, Surabaya', 'Title/Section', { W: 'fill' }); U(h, 'Badge', { Tone: 'Success', Label: 'Trusted' });
  T(pop, 'Refunded orders ÷ delivered orders, by delivery city. Counted on the refund date.', 'Caption', { c: 'text/secondary', w: 270 });
  const fig = row(pop, { ai: 'max', g: 8 }); D(fig, '11.8%', 22, { c: 'status/danger', tnum: true }); T(fig, 'was 5.6% in the 30 days before', 'Caption', { c: 'text/muted' });
  spark(pop, SBY, { w: 270, h: 40, c: 'status/danger' });
  hair(pop, 'border/subtle');
  const src = row(pop, { g: 6, ai: 'center' }); I(src, 'layers', 'text/muted', 12); T(src, 'sales_analytics.refund_rate', 'Mono', { c: 'text/secondary', W: 'fill' });
  const ac = row(pop, { g: 8, ai: 'center' }); btn(ac, ['Ask Astro', 'Secondary', 'sparkle', 'sm']); btn(ac, ['Open in Studio', 'Ghost', 'arrow-up-right', 'sm']);
}
export function n4c() {
  const r = article('N4c News · Selecting text', { para: 'Before the switch, Surabaya refunded [[5.6%|num]] of delivered orders, close to every other city. In the 12 days since JNE Express took over, the rate rose to [[11.8%|num]]. Of the [[2,914|num]] refunds, 71% carry the reason [["arrived damaged", which was 22% in October.|sel]] Most are glassware and small appliances.' });
  const sc = r.screen;
  const tb = floating(sc, { name: 'Selection toolbar', w: 10, x: TB.x, y: TB.y, p: 3, g: 2, r: 9 });
  set(tb, { layout: 'horizontal', sizingH: 'hug', crossAlign: 'center' });
  for (const [ic, t, hov] of [['sparkle', 'Ask Astro', true], ['bookmark-plus', 'Add to brief'], ['share', 'Share'], ['copy', 'Copy']]) {
    const b = F(tb, { name: t, w: 10, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, fill: hov ? 'bg/muted' : null });
    I(b, ic, ic === 'sparkle' ? 'accent/lake' : 'text/secondary', 13); T(b, t, 'Caption', { c: 'text/primary' });
  }
}
// Anchors for N4a overlays, in screen coordinates (tuned against the render).
const POP = { x: 573, y: 416 }, TB = { x: 902, y: 352 };
export function n4b() {
  const r = frontPage('N4b News · Live update while reading', { updated: true });
  const sc = r.screen;
  const t = floating(sc, { name: 'Live update toast', w: 360, x: 1440 - 8 - 20 - 360, y: 900 - 8 - 44 - 104, p: [12, 14], g: 6, r: 12 });
  const h = row(t, { g: 8, ai: 'center' }); R(h, { type: 'ellipse', w: 7, h: 7, fill: 'accent/lake' }); T(h, 'Updated 2 min ago', 'Caption/Medium', { W: 'fill' }); I(h, 'x', 'text/muted', 13);
  T(t, 'Refund rate for all cities is now 6.1%, up from 6.0% at 06:00. The lead story still holds.', 'Body', { c: 'text/secondary', w: 330 });
  const a = row(t, { g: 14, ai: 'center' }); T(a, 'Show what changed', 'Caption/Medium', { c: 'accent/lake' }); T(a, 'Keep the 06:00 numbers', 'Caption', { c: 'text/muted' });
}

// ---------------- N5 Alerts desk ----------------
const STATES = ['Triaged', 'Investigating', 'Decision pending', 'Action in progress', 'Observing the outcome', 'Resolved'];
export function n5() {
  const r = newsScreen('N5 News · Monitor alerts desk', { crumbs: ['News', 'Monitor alerts'], alerts: true });
  const c = r.content;
  const hd = F(c, { name: 'Desk header', w: 100, h: 64, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 24], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  const ht = col(hd, { g: 0, W: 'hug' }); D(ht, 'Monitor alerts', 22); T(ht, 'What the monitors caught, and what is being done about it', 'Caption', { c: 'text/muted' });
  spacer(hd); K.segmented(hd, [['Open', 4], ['Resolved', 18], ['Dismissed', 6]], 0); btn(hd, ['Manage monitors', 'Secondary', 'settings', 'sm']);
  const g = F(c, { name: 'Desk', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', g: 0 });
  const list = F(g, { name: 'Alerts', w: 380, h: 100, H: 'fill', dir: 'v', g: 0, stroke: 'border/default', strokeSides: [0, 1, 0, 0] });
  const AL = [
    ['Decision pending', 'Warning', 'Refund rate, Surabaya', 'refund_rate_by_city', '5.6%', '11.8%', '+6.2 pts', true],
    ['Investigating', 'Info', 'Stock-outs, Bandung', 'stockout_skus_by_city', '18', '41', '+128%'],
    ['Triaged', 'Neutral', 'Card fee per transaction', 'card_fee_rate', '1.9%', '2.1%', '+0.2 pts'],
    ['Action in progress', 'Info', 'Refund rate, Malang', 'refund_rate_by_city', '5.4%', '7.1%', '+1.7 pts'],
  ];
  for (const [st, tone, t, mon, b, o, ch, sel] of AL) {
    const it = F(list, { name: t, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [12, 16], fill: sel ? 'bg/selected' : null, stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
    const a = row(it, { ai: 'center', g: 6 }); T(a, t, 'Body/Medium', { W: 'fill' }); U(a, 'Badge', { Tone: tone, Label: st });
    T(it, mon, 'Mono', { c: 'text/muted' });
    const n = row(it, { g: 14, ai: 'center' });
    for (const [l, v, tc] of [['Baseline', b, 'text/secondary'], ['Observed', o, 'text/primary'], ['Change', ch, 'status/danger']]) { const x = row(n, { W: 'hug', g: 4, ai: 'center' }); T(x, l, 'Caption', { c: 'text/muted' }); T(x, v, 'Caption/Medium', { c: tc, tnum: true }); }
  }
  const d = F(g, { name: 'Alert detail', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 16, p: [18, 24, 0, 24], clipC: true });
  const dh = row(d, { ai: 'center', g: 8 }); const dt = col(dh, { g: 2, W: 'fill' }); D(dt, 'Refund rate, Surabaya', 20); T(dt, 'Fired 21 Nov, 09:12 · owner FINANCE_OPS · linked to the lead story', 'Caption', { c: 'text/muted' });
  btn(dh, ['Dismiss', 'Ghost', null, 'sm']); btn(dh, ['Mark resolved', 'Secondary', 'check', 'sm']); btn(dh, ['Investigate', 'Primary', 'arrow-up-right', 'sm']);
  const sp = F(d, { name: 'Incident state', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'min', g: 0 });
  STATES.forEach((s, i) => {
    const cur = 2, done = i < cur, on = i === cur;
    const st = F(sp, { name: s, w: 100, h: 40, W: 'fill', dir: 'v', g: 6 });
    const bar = F(st, { name: 'Track', w: 100, h: 14, W: 'fill', dir: 'h', ai: 'center', g: 0 });
    R(bar, { type: 'ellipse', w: 12, h: 12, fill: done ? 'accent/lake' : on ? 'bg/surface' : 'bg/emphasis', stroke: on ? 'accent/lake' : null, sw: 2 });
    if (i < STATES.length - 1) R(bar, { w: 10, h: 2, W: 'fill', fill: done ? 'accent/lake' : 'border/default' });
    T(st, s, on ? 'Caption/Medium' : 'Caption', { c: on ? 'text/primary' : done ? 'text/secondary' : 'text/muted' });
  });
  K.table(d, [{ l: 'Measure', strong: true }, { l: 'Baseline', w: 120, num: true }, { l: 'Observed', w: 120, num: true }, { l: 'Change', w: 120, num: true }], [
    ['Refund rate', '5.6%', '11.8%', '+6.2 pts'], ['Refunds per day', '216', '452', '+109%'], ['"Arrived damaged" share', '22%', '71%', '+49 pts'], ['Cost of refunds per day', 'Rp 13.8 M', 'Rp 28.9 M', '+Rp 15.1 M']]);
  const lw = row(d, { g: 20, ai: 'min' });
  const tl = col(lw, { g: 0, W: 'fill' }); T(tl, 'Business and system timeline', 'Title/Section'); F(tl, { name: 'gap', w: 4, h: 10 });
  for (const [when, kind, t, dot] of [['18 Nov', 'Business', 'Surabaya deliveries move to JNE Express', '#A1A1AA'], ['19 Nov', 'System', 'Refund rate leaves the usual range', 'status/warning'], ['21 Nov', 'System', 'Monitor fires; Astro triages and links 3 queries', 'status/danger'], ['24 Nov', 'Business', 'Ops lead asks the courier for damage reports', '#A1A1AA'], ['27 Nov', 'Business', 'Malang moves to the same courier', 'status/warning']]) {
    const it = row(tl, { g: 10, ai: 'min', p: [0, 0, 10, 0] }); T(it, when, 'Caption', { c: 'text/muted', w: 44 });
    const m = F(it, { name: 'Dot', w: 8, h: 14, dir: 'v', jc: 'center' }); R(m, { type: 'ellipse', w: 8, h: 8, fill: dot });
    const x = col(it, { g: 0, W: 'fill' }); T(x, t, 'Caption/Medium'); T(x, kind, 'Caption', { c: 'text/muted' });
  }
  const op = K.card(lw, { w: 330, p: [12, 14], g: 10 }); T(op, 'Options and assumptions', 'Title/Section');
  for (const [t, s] of [['Ask JNE for sturdier packing on fragile items', 'Assumes damage happens in transit. Cost: none.'], ['Move glassware back to the old courier', 'Cuts refunds about 40%. Cost: Rp 9 M a month.'], ['Wait for the courier report on 2 Dec', 'Costs about Rp 15 M a day meanwhile.']]) {
    const it = row(op, { g: 8, ai: 'min' }); I(it, 'circle', 'text/disabled', 13); const x = col(it, { g: 0, W: 'fill' }); T(x, t, 'Caption/Medium', { w: 270 }); T(x, s, 'Caption', { c: 'text/muted', w: 270 });
  }
}

// ---------------- N6 Edition navigation and personalization ----------------
export function n6a() {
  const r = frontPage('N6a News · Choosing an edition', { picker: true });
  const sc = r.screen;
  const p = floating(sc, { name: 'Edition picker', w: 300, x: PICK.x, y: PICK.y, p: [12, 12], g: 8, r: 12 });
  const h = row(p, { ai: 'center', g: 4 }); iconBtn(h, 'chevron-left', 'Ghost', 'sm'); T(h, 'November 2026', 'Title/Section', { W: 'fill', align: 'center' }); iconBtn(h, 'chevron-right', 'Ghost', 'sm');
  const grid = F(p, { name: 'Days', w: 276, h: 40, H: 'hug', dir: 'h', wrap: true, g: 0 });
  for (const d of ['M', 'T', 'W', 'T', 'F', 'S', 'S']) { const c = F(grid, { name: d, w: 39, h: 22, dir: 'h', ai: 'center', jc: 'center' }); T(c, d, 'Caption', { c: 'text/muted' }); }
  const crit = { 3: 'status/warning', 9: 'status/warning', 18: 'status/danger', 21: 'status/danger', 25: 'status/warning', 30: 'status/danger' };
  for (let k = 0; k < 6; k++) F(grid, { name: 'pad', w: 39, h: 34 });
  for (let d = 1; d <= 30; d++) {
    const on = d === 30, hov = d === 21;
    const c = F(grid, { name: String(d), w: 39, h: 34, dir: 'v', ai: 'center', jc: 'center', g: 2 });
    const n = F(c, { name: 'Day', w: 28, h: 22, dir: 'h', ai: 'center', jc: 'center', r: 7, fill: on ? 'ink' : hov ? 'bg/muted' : null }); T(n, String(d), 'Caption', { c: on ? 'text/inverse' : 'text/primary', tnum: true });
    R(c, { type: 'ellipse', w: 4, h: 4, fill: crit[d] || '#FFFFFF00' });
  }
  hair(p, 'border/subtle');
  const pv = col(p, { g: 2 }); T(pv, 'Saturday 21 November · Edition 205', 'Caption/Medium'); T(pv, 'Lead: Surabaya refund rate leaves the usual range', 'Caption', { c: 'text/secondary', w: 270 });
  const lg = row(p, { g: 10, ai: 'center' }); for (const [c, l] of [['status/danger', 'Critical story'], ['status/warning', 'Material only']]) { const it = row(lg, { W: 'hug', g: 5, ai: 'center' }); R(it, { type: 'ellipse', w: 5, h: 5, fill: c }); T(it, l, 'Caption', { c: 'text/muted' }); }
}
const PICK = { x: 1000, y: 48 };
export function n6b() {
  const r = newsScreen('N6b News · End of edition and your desks', { right: true, rightW: 340 });
  const c = r.content; slimMasthead(c, 1, 0);
  const b = F(c, { name: 'Page end', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 16, p: [20, 32, 0, 32], clipC: true });
  deskHead(b, 'Supply', '2 stories');
  const two = row(b, { g: 22, ai: 'min' });
  for (const [tag, tone, t, s, read] of [['Critical', 'Danger', 'Two suppliers missed the Thursday slot', 'PT Sinar Jaya and CV Makmur, 61 SKUs at risk in Bandung by Wednesday.', true], ['Material', 'Warning', 'Lead time from Semarang back to 3 days', 'The port backlog cleared on Friday. Home goods restock first.', false]]) {
    const s1 = col(two, { g: 6, W: 'fill' }); kicker(s1, tone, tag, 'Supply', '05:40'); D(s1, t, 18, { w: 360, c: read ? 'text/secondary' : 'text/primary' }); T(s1, s, 'Body/Prose', { w: 360, c: read ? 'text/muted' : 'text/primary' });
    if (read) { const rr = row(s1, { W: 'hug', g: 4, ai: 'center' }); I(rr, 'check', 'text/muted', 12); T(rr, 'Read', 'Caption', { c: 'text/muted' }); }
  }
  const e = F(b, { name: 'End of edition', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 12, p: [10, 0, 0, 0], ai: 'center' });
  doubleRule(e);
  D(e, 'End of edition', 24, { align: 'center' });
  T(e, 'You read 9 of 12 stories. The 3 left are material, none critical.', 'Body', { c: 'text/secondary' });
  const st = row(e, { W: 'hug', g: 36, ai: 'center' });
  for (const [v, l] of [['12', 'stories'], ['41', 'checks run'], ['6', 'semantic views'], ['06:00', 'next edition']]) { const x = col(st, { g: 0, W: 'hug', ai: 'center' }); D(x, v, 22, { tnum: true }); T(x, l, 'Caption', { c: 'text/muted' }); }
  const nx = K.card(e, { w: 600, p: [12, 16], g: 7 });
  T(nx, 'In tomorrow’s edition', 'Title/Section');
  for (const t of ['Whether Malang refunds follow Surabaya after three days on the new courier', 'The courier damage report, due 2 Dec', 'December stock plan for the two delayed suppliers']) { const it = row(nx, { g: 8, ai: 'center' }); I(it, 'arrow-right', 'text/muted', 12); T(it, t, 'Body'); }
  const ur = K.card(e, { w: 600, p: [12, 16], g: 7 });
  const urh = row(ur, { ai: 'center' }); T(urh, 'Still unread', 'Title/Section', { W: 'fill' }); T(urh, '3 material', 'Caption', { c: 'text/muted' });
  for (const [d, t, m] of [['Finance', 'Card fees rose with the new acquirer', '2 min read'], ['Customers', 'New members buy again sooner', '1 min read'], ['Supply', 'Lead time from Semarang back to 3 days', '1 min read']]) { const it = row(ur, { g: 10, ai: 'center' }); T(it, d, 'Caption', { c: 'text/muted', w: 70 }); T(it, t, 'Body', { W: 'fill' }); T(it, m, 'Caption', { c: 'text/muted' }); }
  const ac = row(e, { W: 'hug', g: 8 }); btn(ac, ['Previous day', 'Secondary', 'chevron-left', 'sm']); btn(ac, ['Back to the front page', 'Ghost', 'arrow-up', 'sm']);
  const p = r.panel;
  K.panelHeader(p, 'Your desks', { eyebrow: 'Personalize this paper' });
  const pb = col(p, { g: 14, p: [14, 16] });
  T(pb, 'Drag to change the order in the paper. Hidden desks still raise critical stories.', 'Caption', { c: 'text/muted', w: 300 });
  const dl = col(pb, { g: 0 });
  for (const [d, on, n] of [['Operations', true, 2], ['Sales', true, 3], ['Customers', true, 3], ['Supply', true, 2], ['Finance', false, 2]]) {
    const it = F(dl, { name: d, w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 8, stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
    I(it, 'grip-vertical', 'text/disabled', 14); T(it, d, 'Body', { c: on ? 'text/primary' : 'text/muted', W: 'fill' }); T(it, `${n} today`, 'Caption', { c: 'text/muted' }); U(it, 'Switch', { On: on ? 'On' : 'Off' });
  }
  const th = col(pb, { g: 6 }); T(th, 'Put a story on the front page when it is', 'Caption/Medium', { c: 'text/secondary' }); K.segmented(th, [['Critical only'], ['Material and up']], 1);
  const dt = col(pb, { g: 6 }); T(dt, 'Edition time', 'Caption/Medium', { c: 'text/secondary' });
  const tm = F(dt, { name: 'Time', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], r: 8, stroke: 'border/strong' }); I(tm, 'clock', 'text/muted', 13); T(tm, '06:00 · Asia/Jakarta', 'Body', { W: 'fill' }); I(tm, 'chevron-down', 'text/muted', 12);
  K.toggleRow(pb, 'Email me critical stories', 'As soon as Astro verifies them', true);
  K.toggleRow(pb, 'Learn from More like this', 'Stories you mark shape the next edition', true);
  spacer(p, 'v');
  const f = F(p, { name: 'Footer', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', jc: 'max', g: 8, p: [0, 16], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  btn(f, ['Cancel', 'Ghost', null, 'sm']); btn(f, ['Save', 'Primary', null, 'sm']);
}

LIST.push('n1', 'n2', 'n3', 'n4a', 'n4c', 'n4b', 'n5', 'n6a', 'n6b');
