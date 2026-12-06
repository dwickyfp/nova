// LakeStudio · Dashboards. Free layout report pages (any x/y/w/h in px, snap to an 8 px grid while editing),
// floating images, icons and shapes over visuals, calculated fields, and Astro editing next to people.
//
// Research: what LakeStudio takes from Power BI, Tableau and Superset/Preset (Dec 2026)
// - Power BI: free canvas with shapes, lines, images and buttons; selection pane with show/hide groups;
//   bookmarks driven by buttons; drill down and drillthrough; tooltip pages; sync slicers across pages;
//   edit interactions (filter / highlight / none per visual); conditional formatting rules; what-if and field parameters.
// - Tableau: dashboard actions (filter, highlight, URL, set, parameter); floating vs tiled objects and containers;
//   show/hide buttons; parameters as controls; calculated fields and LOD expressions; story points.
// - Superset/Preset: native filters with dependencies (a parent narrows its children's values); cross-filters
//   by click; drill to detail and drill by in a modal with the underlying rows; markdown and tabs; annotation layers.
// - Combined in LakeStudio: one free canvas (snap on, Alt to place freely) with shapes, icons, images and
//   connectors that snap to card anchors and stay attached; a style pane with design-time shadow and ordered
//   conditional rules; a filter pane with dependent filters, page sync and per-visual interactions; drill in a
//   modal (City › Store › Day) with chart, rows and export; bookmarks + selection groups + toggle buttons;
//   tooltip pages and what-if parameters. Everything runs under the viewer's role: row filters and masks apply.
// - Not taken: Power BI's separate publish-to-workspace model. LakeStudio shares a dashboard per person and role
//   (Can view / Can edit) and keeps Publish only to move a draft to the published version.
import { F, T, R, I, U, V, set, cmd, ref } from './lib.mjs';
// The report keeps its own light theme in dark mode: the page is pinned to Light, like a report theme.
const reportLight = (pg) => cmd('variable.setMode', { ids: [ref(pg)], collection: 'LakeSpace color', mode: 'Light' });
import * as K from './kit.mjs';
export const LIST = [];

const { btn, iconBtn, spacer, row, col } = K;
// Report theme "Nusa Retail": the customer's own brand colours, set in the dashboard theme. They are data, not app tokens.
const BRAND = { navy: '#0F2A44', navy2: '#1C3D5E', navyText: '#A9BBD0', page: '#F5F6F8', accent: '#1A66CC', teal: '#0EA5B7', amber: '#F59E0B', rose: '#E11D74' };

// ---------------- small drawing helpers ----------------
function pill(p, text, o = {}) {
  const f = F(p, { name: o.name || text, w: 40, h: o.h || 22, W: 'hug', dir: 'h', ai: 'center', g: 5, p: o.pad || [0, 8], r: o.r ?? 6, fill: o.fill === undefined ? 'bg/surface' : o.fill, stroke: o.stroke });
  if (o.icon) I(f, o.icon, o.ic || 'text/muted', 12);
  T(f, text, o.style || 'Caption', { c: o.c || 'text/secondary' });
  if (o.chev) I(f, 'chevron-down', o.ic || 'text/muted', 11);
  if (o.close) I(f, 'x', o.ic || 'text/muted', 11);
  return f;
}
function spark(p, data, x, y, w, h, color) {
  const max = Math.max(...data), min = Math.min(...data);
  const pts = data.map((v, i) => [x + (i * w) / (data.length - 1), y + h - ((v - min) / (max - min || 1)) * h]);
  V(p, pts.map((q, i) => `${i ? 'L' : 'M'}${q[0].toFixed(1)} ${q[1].toFixed(1)}`).join(''), { stroke: color, sw: 1.5, name: 'Sparkline' });
}
const CURSOR = (x, y) => `M${x} ${y}L${x} ${y + 17}L${x + 4.6} ${y + 12.6}L${x + 7.6} ${y + 19.2}L${x + 10.4} ${y + 18}L${x + 7.4} ${y + 11.4}L${x + 13.4} ${y + 11.4}Z`;
/** Astro's cursor on the canvas with its status chip. */
function astroPointer(p, x, y, status) {
  V(p, CURSOR(x, y), { fill: '#1A66CC', stroke: '#FFFFFF', sw: 1.4, name: 'Astro pointer' });
  const chip = F(p, { name: 'Astro chip', w: 40, h: 22, W: 'hug', x: x + 12, y: y + 18, dir: 'h', ai: 'center', g: 5, p: [0, 8, 0, 6], r: 11, fill: 'accent/lake',
    effects: [{ type: 'dropShadow', color: '#1A66CC33', offset: [0, 2], radius: 6 }] });
  I(chip, 'sparkle', 'text/inverse', 12);
  T(chip, 'Astro', 'Caption/Medium', { c: 'text/inverse' });
  R(chip, { w: 1, h: 10, fill: '#FFFFFF66', name: 'Sep' });
  T(chip, status, 'Caption', { c: 'text/inverse' });
  return chip;
}
/** A person's cursor (someone else editing the same draft). */
function personPointer(p, x, y, name, color) {
  V(p, CURSOR(x, y), { fill: color, stroke: '#FFFFFF', sw: 1.4, name: 'Pointer · ' + name });
  const c = F(p, { name: 'Name', w: 40, h: 18, W: 'hug', x: x + 12, y: y + 17, dir: 'h', ai: 'center', p: [0, 6], r: 9, fill: color });
  T(c, name, 'Caption/Medium', { c: 'text/inverse' });
}
/** Selection box with 8 handles and a size readout. */
function selectBox(p, x, y, w, h, o = {}) {
  R(p, { x: x - 1, y: y - 1, w: w + 2, h: h + 2, stroke: 'accent/lake', sw: 1.5, r: 10, name: 'Selection' });
  if (o.handles !== false) for (const [hx, hy] of [[0, 0], [w / 2, 0], [w, 0], [0, h / 2], [w, h / 2], [0, h], [w / 2, h], [w, h]])
    R(p, { x: x + hx - 4, y: y + hy - 4, w: 8, h: 8, r: 2, fill: 'bg/surface', stroke: 'accent/lake', sw: 1.5, name: 'Handle' });
  if (o.readout) { const t = F(p, { name: 'Size', w: 40, h: 18, W: 'hug', x: x + w / 2 - 80, y: y + h + 8, dir: 'h', ai: 'center', p: [0, 6], r: 5, fill: 'accent/lake' }); T(t, o.readout, 'Caption', { c: 'text/inverse', tnum: true }); }
}
function guideV(p, x, y1, y2) { R(p, { x, y: y1, w: 1, h: y2 - y1, fill: '#E5484D', name: 'Guide' }); }
function guideH(p, y, x1, x2) { R(p, { x: x1, y, w: x2 - x1, h: 1, fill: '#E5484D', name: 'Guide' }); }
function gapMark(p, x, y, len, label, vertical) {
  if (vertical) R(p, { x, y, w: 1, h: len, fill: '#E5484D', name: 'Gap' }); else R(p, { x, y, w: len, h: 1, fill: '#E5484D', name: 'Gap' });
  const t = F(p, { name: 'Gap label', w: 20, h: 16, W: 'hug', x: vertical ? x + 5 : x + len / 2 - 9, y: vertical ? y + len / 2 - 8 : y - 20, dir: 'h', ai: 'center', p: [0, 4], r: 4, fill: '#E5484D' });
  T(t, label, 'Caption', { c: 'text/inverse', tnum: true });
}
/** Faint snap grid: a line every 24 px, stronger every 96 px. */
function snapGrid(p, w, h) {
  for (let x = 24; x < w; x += 24) R(p, { x, y: 0, w: 1, h, fill: x % 96 ? '#1A66CC0D' : '#1A66CC1F', name: 'Grid' });
  for (let y = 24; y < h; y += 24) R(p, { x: 0, y, w, h: 1, fill: y % 96 ? '#1A66CC0D' : '#1A66CC1F', name: 'Grid' });
}
/** A visual on the report page: white card at a free position. */
function vis(pg, o) {
  const f = F(pg, { name: o.name || o.title, x: o.x, y: o.y, w: o.w, h: o.h, fill: o.fill || '#FFFFFF', r: o.r ?? 10, stroke: '#E6E8EC', clipC: true,
    effects: [{ type: 'dropShadow', color: '#0F2A440F', offset: [0, 1], radius: 3 }] });
  if (o.title) T(f, o.title, 'Title/Section', { x: 14, y: 12 });
  if (o.sub) T(f, o.sub, 'Caption', { c: 'text/muted', x: 14, y: 30 });
  return f;
}
/** Round icon badge that floats over a visual's corner (a free icon layer, not part of the visual). */
function floatBadge(pg, x, y, icon, bg, fg, size = 34) {
  const b = F(pg, { name: 'Floating icon · ' + icon, x, y, w: size, h: size, r: size / 2, fill: bg, dir: 'h', ai: 'center', jc: 'center', stroke: '#FFFFFF', sw: 2,
    effects: [{ type: 'dropShadow', color: '#0F2A4426', offset: [0, 4], radius: 10 }] });
  I(b, icon, fg, Math.round(size * 0.47));
  return b;
}
/** Brand logo: a shopping bag drawn from shapes (stands in for the customer's uploaded logo image). */
function logo(p, x, y, s = 36, bg = '#FFFFFF', fg = BRAND.accent) {
  const f = F(p, { name: 'Logo image', x, y, w: s, h: s, r: s * 0.25, fill: bg });
  R(f, { x: s * 0.24, y: s * 0.36, w: s * 0.52, h: s * 0.44, r: s * 0.08, fill: fg, name: 'Bag' });
  V(f, `M${s * 0.36} ${s * 0.38}L${s * 0.36} ${s * 0.3}C${s * 0.36} ${s * 0.2} ${s * 0.64} ${s * 0.2} ${s * 0.64} ${s * 0.3}L${s * 0.64} ${s * 0.38}`, { stroke: fg, sw: s * 0.06, name: 'Handle' });
  R(f, { x: s * 0.42, y: s * 0.5, w: s * 0.16, h: s * 0.04, r: 1, fill: bg, name: 'Mark' });
  return f;
}
/** Product photo placeholder drawn from shapes: a coffee bag on a warm backdrop. */
function photo(p, x, y, w, h) {
  const f = F(p, { name: 'Image · promo.jpg', x, y, w, h, r: 8, fill: '#F3E6D6', clipC: true });
  R(f, { x: -w * 0.1, y: h * 0.62, w: w * 1.2, h: h * 0.6, type: 'ellipse', fill: '#E7D3BC', name: 'Table' });
  R(f, { x: w * 0.34, y: h * 0.16, w: w * 0.32, h: h * 0.62, r: 6, fill: '#3B2A1E', name: 'Bag' });
  R(f, { x: w * 0.34, y: h * 0.16, w: w * 0.32, h: h * 0.1, r: 6, fill: '#2B1E15', name: 'Fold' });
  R(f, { x: w * 0.39, y: h * 0.36, w: w * 0.22, h: h * 0.2, r: 4, fill: '#F59E0B', name: 'Label' });
  R(f, { x: w * 0.7, y: h * 0.52, w: w * 0.13, h: h * 0.2, r: 3, fill: '#FFFFFF', name: 'Cup' });
  R(f, { x: w * 0.12, y: h * 0.56, w: w * 0.12, h: h * 0.12, type: 'ellipse', fill: '#7A4E2D', name: 'Beans' });
  return f;
}
function miniLegend(p, x, y, items, w = 200) {
  const lg = F(p, { name: 'Legend', x, y, w, h: 16, dir: 'h', g: 12, ai: 'center', jc: 'max' });
  for (const [t, c] of items) { const it = F(lg, { name: t, w: 10, h: 16, W: 'hug', dir: 'h', g: 5, ai: 'center' }); R(it, { w: 8, h: 8, r: 2, fill: c }); T(it, t, 'Caption', { c: 'text/secondary' }); }
}

/** Five-point star path inside an s × s box at x, y. */
function starPath(x, y, s) {
  const cx = x + s / 2, cy = y + s * 0.54, r1 = s * 0.5, r2 = s * 0.21;
  let d = '';
  for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + (i * Math.PI) / 5, r = i % 2 ? r2 : r1; d += `${i ? 'L' : 'M'}${(cx + r * Math.cos(a)).toFixed(1)} ${(cy + r * Math.sin(a)).toFixed(1)}`; }
  return d + 'Z';
}
// The favorite star is the one place this warm yellow is used.
const STAR = '#EAB308';
/** Favorite toggle: filled yellow star when on, grey outline when off. */
function favStar(p, on, s = 14, hover) {
  const f = F(p, { name: on ? 'Favorite · on' : 'Favorite · off', w: s + 10, h: s + 10, r: 6, fill: hover ? 'bg/muted' : null });
  V(f, starPath(5, 5, s), on ? { fill: STAR, stroke: STAR, sw: 1, name: 'Star' } : { stroke: '#A1A1AA', sw: 1.3, name: 'Star' });
  return f;
}
/** Filled arrow head with its tip at x, y, pointing along angle a (radians). */
function arrowHead(p, x, y, a, color, s = 10) {
  const b1 = [x - s * Math.cos(a) + (s * 0.55) * Math.sin(a), y - s * Math.sin(a) - (s * 0.55) * Math.cos(a)];
  const b2 = [x - s * Math.cos(a) - (s * 0.55) * Math.sin(a), y - s * Math.sin(a) + (s * 0.55) * Math.cos(a)];
  V(p, `M${x} ${y}L${b1[0].toFixed(1)} ${b1[1].toFixed(1)}L${b2[0].toFixed(1)} ${b2[1].toFixed(1)}Z`, { fill: color, stroke: color, sw: 1, name: 'Arrow head' });
}
/** Anchor dots on a card's four edge centres. on: the snapped anchor ('top' | 'right' | 'bottom' | 'left'). */
function anchors(p, x, y, w, h, on) {
  for (const [k, ax, ay] of [['top', x + w / 2, y], ['right', x + w, y + h / 2], ['bottom', x + w / 2, y + h], ['left', x, y + h / 2]]) {
    const s = k === on ? 10 : 8;
    R(p, { type: 'ellipse', x: ax - s / 2, y: ay - s / 2, w: s, h: s, fill: k === on ? 'accent/lake' : 'bg/surface', stroke: 'accent/lake', sw: 1.5, name: 'Anchor · ' + k });
  }
}
/** Select-style control: value and a chevron. */
function selectPill(p, value, o = {}) {
  const f = F(p, { name: 'Select · ' + value, w: o.w || 100, h: 26, W: o.w ? 'fixed' : 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 7, stroke: 'border/strong', fill: 'bg/surface' });
  if (o.icon) I(f, o.icon, o.ic || 'text/muted', 13);
  T(f, value, o.mono ? 'Mono' : 'Body', { W: 'fill', trunc: true, c: o.c });
  I(f, 'chevron-down', 'text/muted', 12);
  return f;
}
function labelled(p, label, build) { const c = col(p, { g: 4 }); T(c, label, 'Caption', { c: 'text/muted' }); build(c); return c; }
/** Right-hand pane title. */
function paneTitle(panel, icon, title, sub) {
  const h = F(panel, { name: 'Pane head', w: 100, h: 48, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 14], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  I(h, icon, 'accent/lake', 14);
  const c = col(h, { g: 0 }); T(c, title, 'Body/Medium', { W: 'fill', trunc: true }); if (sub) T(c, sub, 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
  iconBtn(h, 'x', 'Ghost', 'sm');
  return h;
}
/** A collapsible group in a pane. */
function paneGroup(panel, title, rows, o = {}) {
  const g = F(panel, { name: title, w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v', g: o.g ?? 8, p: [10, 14, rows ? 12 : 10, 14], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  const h = row(g, { ai: 'center', g: 6 }); I(h, rows ? 'chevron-down' : 'chevron-right', 'text/muted', 12); T(h, title, 'Body/Medium', { W: 'fill' });
  if (o.right) o.right(h);
  if (rows) rows(g);
  return g;
}

// ---------------- charts drawn inside visuals ----------------
const WEEKS = ['W37', 'W38', 'W39', 'W40', 'W41', 'W42', 'W43', 'W44', 'W45', 'W46', 'W47', 'W48'];
function combo(f, x, y, w, h, o = {}) {
  const rev = [9.8, 10.4, 10.1, 10.9, 11.3, 10.8, 11.6, 12.4, 12.1, 12.9, 13.6, 14.2];
  const rr = [2.9, 3.0, 2.8, 3.1, 3.0, 3.2, 3.1, 3.3, 3.2, 3.6, 3.9, 4.1];
  for (let i = 0; i <= 3; i++) R(f, { x, y: y + h - (h * i) / 3, w, h: 1, fill: i ? '#F0F1F3' : '#E6E8EC', name: 'Grid' });
  ['0', '5B', '10B', '15B'].forEach((l, i) => T(f, l, 'Caption', { c: 'text/muted', x: x - 28, y: y + h - (h * i) / 3 - 7 }));
  ['2%', '3%', '4%', '5%'].forEach((l, i) => T(f, l, 'Caption', { c: 'text/muted', x: x + w + 8, y: y + h - (h * i) / 3 - 7 }));
  const slot = w / rev.length, bw = slot * 0.56;
  rev.forEach((v, i) => {
    const bh = (v / 15) * h;
    R(f, { x: x + i * slot + (slot - bw) / 2, y: y + h - bh, w: bw, h: bh, r: 3, fill: o.split ? '#C9D8EE' : BRAND.accent, name: 'Bar' });
    if (o.split) { const sh = bh * o.split[i]; R(f, { x: x + i * slot + (slot - bw) / 2, y: y + h - sh, w: bw, h: sh, r: 3, fill: BRAND.navy, name: 'Surabaya share' }); }
    if (i % 2 === 0 || i === rev.length - 1) T(f, WEEKS[i], 'Caption', { c: 'text/muted', x: x + i * slot + slot / 2 - 11, y: y + h + 5 });
  });
  const pts = rr.map((v, i) => [x + i * slot + slot / 2, y + h - ((v - 2) / 3) * h]);
  V(f, pts.map((q, i) => `${i ? 'L' : 'M'}${q[0].toFixed(1)} ${q[1].toFixed(1)}`).join(''), { stroke: BRAND.amber, sw: 2, name: 'Refund rate' });
  const q = pts[pts.length - 1]; R(f, { type: 'ellipse', x: q[0] - 4, y: q[1] - 4, w: 8, h: 8, fill: '#FFFFFF', stroke: BRAND.amber, sw: 2, name: 'Last point' });
}
const JAVA = (x, y, s) => { const P = (a, b) => `${(x + a * s).toFixed(1)} ${(y + b * s).toFixed(1)}`;
  return `M${P(10, 70)}C${P(40, 50)} ${P(90, 48)} ${P(130, 58)}C${P(170, 66)} ${P(210, 60)} ${P(250, 70)}C${P(300, 80)} ${P(350, 76)} ${P(400, 88)}C${P(430, 94)} ${P(458, 100)} ${P(470, 112)}C${P(462, 124)} ${P(436, 126)} ${P(406, 120)}C${P(360, 112)} ${P(318, 118)} ${P(270, 112)}C${P(220, 106)} ${P(170, 110)} ${P(120, 102)}C${P(80, 96)} ${P(40, 98)} ${P(14, 90)}Z`; };
const CITIES = [['Jakarta', 60, 66, 15.2], ['Bandung', 98, 92, 6.1], ['Semarang', 232, 72, 4.4], ['Yogyakarta', 236, 106, 3.2], ['Surabaya', 366, 90, 9.8], ['Malang', 372, 114, 2.6], ['Denpasar', 500, 120, 3.9]];
function javaMap(f, x, y, s, o = {}) {
  R(f, { x: x - 10, y: y - 6, w: 540 * s + 20, h: 180 * s, fill: '#EEF3F8', r: 8, name: 'Sea' });
  V(f, JAVA(x, y, s), { fill: '#FFFFFF', stroke: '#D5DEE8', sw: 1, name: 'Java' });
  const blob = (d) => V(f, d, { fill: '#FFFFFF', stroke: '#D5DEE8', sw: 1, name: 'Island' });
  blob(`M${x + 352 * s} ${y + 72 * s}C${x + 380 * s} ${y + 64 * s} ${x + 420 * s} ${y + 66 * s} ${x + 438 * s} ${y + 74 * s}C${x + 420 * s} ${y + 80 * s} ${x + 380 * s} ${y + 80 * s} ${x + 352 * s} ${y + 72 * s}Z`);
  blob(`M${x + 484 * s} ${y + 112 * s}C${x + 496 * s} ${y + 106 * s} ${x + 512 * s} ${y + 108 * s} ${x + 516 * s} ${y + 118 * s}C${x + 508 * s} ${y + 128 * s} ${x + 492 * s} ${y + 126 * s} ${x + 484 * s} ${y + 112 * s}Z`);
  for (const [n, cx, cy, v] of CITIES) {
    const r = (6 + v * 1.3) * s, sel = o.sel === n, dimmed = o.sel && !sel;
    R(f, { type: 'ellipse', x: x + cx * s - r, y: y + cy * s - r, w: r * 2, h: r * 2, fill: sel ? '#0F2A44D9' : dimmed ? '#1A66CC38' : '#1A66CCB3', stroke: '#FFFFFF', sw: 1.5, name: n });
    if (v > 4 || sel) T(f, n, sel ? 'Caption/Medium' : 'Caption', { c: sel ? 'text/primary' : dimmed ? 'text/muted' : 'text/secondary', x: x + cx * s - n.length * 2.8, y: y + cy * s + r + 2 });
  }
}

// ---------------- the report page ----------------
/** Retail performance · Overview. Free layout, 1140 × 641 (16:9). o: { sel: city } */
function retailPage(vp, x, y, o = {}) {
  const pg = F(vp, { name: 'Page · Overview', x, y, w: 1140, h: 641, fill: BRAND.page, r: 8, clipC: true, effects: [{ type: 'dropShadow', color: '#18181B1F', offset: [0, 2], radius: 10 }] });
  reportLight(pg);
  R(pg, { x: 0, y: 0, w: 1140, h: 72, fill: BRAND.navy, name: 'Header shape' });
  logo(pg, 20, 18);
  T(pg, 'Retail performance · Java', 'Title/Page', { c: '#FFFFFF', x: 66, y: 16 });
  T(pg, 'Week 48 · 24–30 Nov 2026 · Net of refunds', 'Caption', { c: BRAND.navyText, x: 66, y: 40 });
  const sl = F(pg, { name: 'Slicers', x: 640, y: 22, w: 480, h: 28, dir: 'h', g: 8, ai: 'center', jc: 'max' });
  for (const [k, v] of [['Region', 'All Java'], ['Date', 'Last 30 days'], ['Channel', 'All']]) {
    const s = F(sl, { name: 'Slicer · ' + k, w: 40, h: 28, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 7, fill: BRAND.navy2 });
    T(s, k, 'Caption', { c: BRAND.navyText }); T(s, v, 'Caption/Medium', { c: '#FFFFFF' }); I(s, 'chevron-down', 'text/inverse', 11);
  }
  const kpis = [['Net revenue', 'Rp 48.2B', '+6.4%', false, 'wallet', [38, 40, 39, 42, 44, 43, 46, 48]], ['Orders', '1.26M', '+3.1%', false, 'shopping-cart', [1.1, 1.12, 1.15, 1.13, 1.18, 1.2, 1.22, 1.26]],
    ['Avg basket', 'Rp 182K', '+1.8%', false, 'receipt', [176, 178, 177, 179, 180, 179, 181, 182]], ['Refund rate', '4.1%', '+0.8 pt', true, 'rotate-ccw', [3.1, 3.0, 3.2, 3.3, 3.2, 3.6, 3.9, 4.1]]];
  kpis.forEach(([label, value, delta, bad, icon, sp], i) => {
    const c = vis(pg, { name: 'KPI · ' + label, x: 16 + i * 280, y: 88, w: 268, h: 96 });
    const t = F(c, { name: 'Icon', x: 14, y: 14, w: 28, h: 28, r: 14, fill: bad ? '#FEF1F1' : '#EAF1FC', dir: 'h', ai: 'center', jc: 'center' }); I(t, icon, bad ? 'status/danger' : 'accent/lake', 14);
    T(c, label, 'Caption', { c: 'text/muted', x: 50, y: 21 });
    T(c, value, 'Figure/Large', { x: 14, y: 48 });
    const d = F(c, { name: 'Delta', x: 14, y: 76, w: 40, h: 14, W: 'hug', dir: 'h', g: 3, ai: 'center' });
    I(d, 'trending-up', bad ? 'status/danger' : 'status/success', 11);
    T(d, delta + ' vs last week', 'Caption', { c: bad ? 'status/danger' : 'status/success' });
    spark(c, sp, 164, 50, 88, 28, bad ? '#DC2626' : BRAND.accent);
  });
  const m = vis(pg, { name: 'Map · Revenue by city', title: 'Revenue by city', sub: 'Bubble size is net revenue', x: 16, y: 200, w: 548, h: 284 });
  javaMap(m, 18, 74, 0.96, { sel: o.sel });
  miniLegend(m, 14, 256, [['Store city', '#1A66CCB3'], ['Selected', BRAND.navy]], 300);
  const cb = vis(pg, { name: 'Combo · Revenue and refund rate', title: 'Weekly revenue and refund rate', sub: o.sel ? 'Surabaya share in dark' : 'Last 12 weeks', x: 576, y: 200, w: 548, h: 284 });
  miniLegend(cb, 330, 14, [['Net revenue', BRAND.accent], ['Refund rate', BRAND.amber]]);
  combo(cb, 44, 66, 458, 178, o.sel ? { split: [0.2, 0.2, 0.21, 0.2, 0.2, 0.21, 0.2, 0.21, 0.22, 0.23, 0.25, 0.27] } : {});
  const ts = vis(pg, { name: 'Table · Top stores', title: 'Top stores', x: 16, y: 496, w: 356, h: 129 });
  [['Store', 14], ['Revenue', 196], ['vs LW', 290]].forEach(([h, hx]) => T(ts, h, 'Caption', { c: 'text/muted', x: hx, y: 36 }));
  R(ts, { x: 14, y: 53, w: 328, h: 1, fill: '#E6E8EC', name: 'Rule' });
  [['Tunjungan Plaza, Surabaya', 'Rp 1.42B', '+9.2%'], ['Grand Indonesia, Jakarta', 'Rp 1.38B', '+4.0%'], ['Paris Van Java, Bandung', 'Rp 0.96B', '−1.3%']].forEach(([a, b, c], i) => {
    const ry = 60 + i * 21, off = o.sel && !a.includes('Surabaya');
    T(ts, a, 'Body', { x: 14, y: ry, c: off ? 'text/disabled' : 'text/primary' }); T(ts, b, 'Body', { x: 196, y: ry, tnum: true, c: off ? 'text/disabled' : 'text/primary' });
    T(ts, c, 'Body', { x: 290, y: ry, c: off ? 'text/disabled' : c.startsWith('−') ? 'status/danger' : 'status/success', tnum: true });
  });
  const rr = vis(pg, { name: 'Bar · Refund reasons', title: 'Refund reasons', x: 384, y: 496, w: 356, h: 129 });
  [['Damaged in delivery', 38], ['Wrong size', 24], ['Late delivery', 19], ['Changed mind', 12]].forEach(([l, v], i) => {
    const ry = 40 + i * 21; T(rr, l, 'Caption', { c: 'text/secondary', x: 14, y: ry });
    R(rr, { x: 140, y: ry + 3, w: 160, h: 8, r: 4, fill: '#F0F1F3', name: 'Track' }); R(rr, { x: 140, y: ry + 3, w: (160 * v) / 40, h: 8, r: 4, fill: i ? '#F7C873' : BRAND.amber, name: 'Bar' });
    T(rr, v + '%', 'Caption', { c: 'text/secondary', x: 310, y: ry, tnum: true });
  });
  const pr = vis(pg, { name: 'Promo of the week', x: 752, y: 496, w: 372, h: 129 });
  photo(pr, 8, 8, 132, 113);
  T(pr, 'Promo of the week', 'Caption', { c: 'text/muted', x: 154, y: 14 });
  T(pr, 'Kopi Gayo 250 g', 'Title/Section', { x: 154, y: 30 });
  T(pr, '8,410 sold · Rp 392M', 'Body', { c: 'text/secondary', x: 154, y: 50 });
  T(pr, 'Sold out in 14 Surabaya stores by Thursday.', 'Caption', { c: 'text/muted', x: 154, y: 74, w: 196 });
  floatBadge(pg, 540, 186, 'truck', '#FFFFFF', 'accent/lake');
  floatBadge(pg, 1100, 480, 'flame', BRAND.amber, 'text/inverse', 30);
  const st = F(pg, { name: 'Sticker · New', x: 1056, y: 508, w: 48, h: 20, r: 10, fill: BRAND.rose, dir: 'h', ai: 'center', jc: 'center' }); T(st, 'New', 'Caption/Medium', { c: 'text/inverse' });
  return pg;
}

// ---------------- editor chrome ----------------
const TITLE = 'Retail performance';
function editorHeader(content, o = {}) {
  const h = F(content, { name: 'Dashboard header', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 12, 0, 14], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  logo(h, 0, 0, 28, BRAND.navy, '#FFFFFF');
  F(h, { name: 'gap', w: 2, h: 4 });
  const t = col(h, { g: 0, W: 'hug' }); const tr = row(t, { ai: 'center', g: 8, W: 'hug' });
  T(tr, TITLE, 'Body/Medium'); U(tr, 'Badge', o.edit ? { Tone: 'Warning', Label: 'Unpublished changes' } : { Tone: 'Success', Label: 'Published' });
  T(t, o.edit ? 'Draft · saved 12 s ago · the published version stays live' : 'Shared with 3 people and 2 roles · data as of 09:40', 'Caption', { c: 'text/muted' });
  F(h, { name: 'gap', w: 8, h: 4 });
  K.segmented(h, ['Canvas', 'Data'], 0);
  spacer(h);
  if (o.collab) { K.avatarStack(h, [['SM', 'Green'], ['DF', 'Lake']]); F(h, { name: 'gap', w: 4, h: 4 }); }
  // Beside a right pane, Ask Astro and Share keep only their icon so Publish is never cut off.
  if (o.compact) iconBtn(h, 'sparkles', o.astro ? 'Secondary' : 'Ghost', 'sm'); else btn(h, ['Ask Astro', o.astro ? 'Secondary' : 'Ghost', 'sparkles', 'sm']);
  for (const ic of o.edit ? ['message-square', 'history'] : ['download', 'refresh-cw', 'message-square', 'history']) iconBtn(h, ic, 'Ghost', 'sm');
  favStar(h, true);
  if (o.compact) iconBtn(h, 'share-2', 'Ghost', 'sm'); else btn(h, ['Share', 'Ghost', 'share-2', 'sm']);
  btn(h, [o.edit ? 'Done' : 'Edit', 'Secondary', o.edit ? 'check' : 'pencil', 'sm']);
  btn(h, ['Publish', 'Primary', null, 'sm']);
  return h;
}
function insertBar(content, o = {}) {
  const b = F(content, { name: 'Insert bar', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 10], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  // With a pane open on the right the bar narrows: the less used items keep their icon and show the label as a tooltip.
  const compact = !!o.compact;
  // 'tight' is for the widest panes: every item but the active one is icon only, and Snap drops its label.
  const tight = o.compact === 'tight';
  const SHORT = tight ? { 'Chart': 1, 'KPI': 1, 'Table': 1, 'Text': 1, 'Shapes and icons': 1, 'Image': 1, 'Filter': 1, 'Button': 1, 'Calculated field': 1, 'Theme': 1 }
    : { 'Image': 1, 'Filter': 1, 'Button': 1, 'Calculated field': 1, 'Theme': 1 };
  const item = (l, i, on) => { const iconOnly = compact && SHORT[l] && !on;
    const it = F(b, { name: 'Insert · ' + l, w: 40, h: 28, W: iconOnly ? 'fixed' : 'hug', dir: 'h', ai: 'center', jc: 'center', g: 5, p: iconOnly ? 0 : [0, 7], r: 6, fill: on ? 'bg/emphasis' : null });
    if (iconOnly) set(it, { width: 28 });
    I(it, i, 'text/secondary', 14); if (!iconOnly) T(it, l, 'Caption', { c: 'text/secondary' }); };
  for (const [l, i] of [['Chart', 'chart-column'], ['KPI', 'hash'], ['Table', 'table'], ['Text', 'type'], ['Shapes and icons', 'shapes'], ['Image', 'image-plus'], ['Filter', 'funnel'], ['Button', 'mouse-pointer-click']]) item(l, i, o.hot === l);
  R(b, { w: 1, h: 18, fill: 'border/strong', name: 'Sep' });
  item('Calculated field', 'square-function', o.hot === 'Calculated field'); item('Theme', 'palette');
  spacer(b);
  iconBtn(b, 'undo-2', 'Ghost', 'sm'); iconBtn(b, 'redo-2', 'Ghost', 'sm');
  R(b, { w: 1, h: 18, fill: 'border/strong', name: 'Sep' });
  const sn = F(b, { name: 'Snap', w: 40, h: 28, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 6] }); I(sn, 'magnet', 'text/secondary', 14); if (!tight) T(sn, 'Snap', 'Caption', { c: 'text/secondary' }); U(sn, 'Switch', { On: 'On' });
  item('Layers', 'layers', o.layers);
  return b;
}
function pageTabs(content, o = {}) {
  const b = F(content, { name: 'Page tabs', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 10], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  for (const [i, p] of (o.pages || ['Overview', 'Stores', 'Refunds']).entries()) {
    const on = i === (o.active ?? 0);
    const t = F(b, { name: 'Page · ' + p, w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 10], r: 6, fill: on ? 'bg/surface' : null, stroke: on ? 'border/default' : null });
    if (o.proposed === p) R(t, { type: 'ellipse', w: 6, h: 6, fill: 'accent/lake', name: 'Proposed' });
    T(t, p, on ? 'Body/Medium' : 'Body', { c: on ? 'text/primary' : 'text/secondary' });
  }
  const add = F(b, { name: 'Add page', w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 8] }); I(add, 'plus', 'text/muted', 13); T(add, 'Add page', 'Caption', { c: 'text/muted' });
  spacer(b);
  if (o.edit) T(b, o.pageSize || 'Page 1140 × 641 · 16:9', 'Caption', { c: 'text/muted' });
  F(b, { name: 'gap', w: 8, h: 4 });
  iconBtn(b, 'minus', 'Ghost', 'sm'); T(b, o.zoom || '100%', 'Caption', { c: 'text/secondary', tnum: true }); iconBtn(b, 'plus', 'Ghost', 'sm'); iconBtn(b, 'maximize', 'Ghost', 'sm');
}
function viewport(parent, fill = 'bg/muted') { return F(parent, { name: 'Canvas viewport', w: 100, h: 100, W: 'fill', H: 'fill', fill, clipC: true }); }
function filterBar(content, o = {}) {
  const b = F(content, { name: 'Filter bar', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 16], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  I(b, 'funnel', 'text/muted', 13);
  U(b, 'Filter chip / applied', { Key: 'Date', Value: 'Last 30 days' });
  U(b, 'Filter chip / applied', { Key: 'Region', Value: 'All Java' });
  if (o.sel) pill(b, 'Selected · Surabaya', { fill: 'accent/lake-subtle', c: 'accent/lake', icon: 'mouse-pointer-click', ic: 'accent/lake', close: true });
  U(b, 'Filter chip', { Label: 'Add filter', Icon: 'plus' });
  spacer(b);
  if (o.sel) T(b, 'Click the bubble again or press Esc to clear', 'Caption', { c: 'text/muted' });
  T(b, 'Reset', 'Caption', { c: 'accent/lake' });
}

// ---------------- Astro panel ----------------
function astroPanel(panel, build, o = {}) {
  const h = F(panel, { name: 'Astro header', w: 100, h: 50, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 14], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  const m = F(h, { name: 'Mark', w: 24, h: 24, r: 7, fill: 'accent/lake', dir: 'h', ai: 'center', jc: 'center' }); I(m, 'sparkle', 'text/inverse', 13);
  const t = col(h, { g: 0 }); T(t, 'Astro', 'Body/Medium'); T(t, 'Can read and edit this dashboard', 'Caption', { c: 'text/muted' });
  iconBtn(h, 'message-square-plus', 'Ghost', 'sm'); iconBtn(h, 'history', 'Ghost', 'sm'); iconBtn(h, 'x', 'Ghost', 'sm');
  const b = F(panel, { name: 'Conversation', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 14, p: [14, 14], clipC: true });
  build(b);
  composer(panel, o);
}
function composer(panel, o = {}) {
  const w = F(panel, { name: 'Composer area', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [0, 12, 10, 12] });
  const c = F(w, { name: 'Composer', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [8, 10, 8, 10], r: 12, fill: 'bg/surface', stroke: o.focus ? 'accent/lake' : 'border/strong', sw: o.focus ? 1.5 : 1 });
  const ctx = row(c, { g: 4, ai: 'center', wrap: true });
  for (const [ic, t] of o.ctx || [['layout-dashboard', 'This page · Overview']]) pill(ctx, t, { icon: ic, fill: 'bg/muted', h: 20, pad: [0, 6] });
  T(c, o.text || 'Ask about this dashboard or describe a change', 'Body', { c: o.text ? 'text/primary' : 'text/muted', w: 330 });
  const r = row(c, { g: 2, ai: 'center' });
  iconBtn(r, 'paperclip', 'Ghost', 'sm');
  pill(r, 'Default model', { icon: 'cpu', chev: true, fill: null, h: 22, pad: [0, 6] });
  pill(r, 'Need approval', { icon: 'shield', chev: true, fill: null, h: 22, pad: [0, 6] });
  spacer(r);
  if (o.running) { const s = F(r, { name: 'Stop generating', w: 26, h: 26, r: 8, fill: 'ink', dir: 'h', ai: 'center', jc: 'center' }); R(s, { w: 9, h: 9, r: 2, fill: '#FFFFFF', name: 'Stop' }); }
  else { const s = F(r, { name: 'Send message', w: 26, h: 26, r: 8, fill: o.text ? 'accent/lake' : 'bg/emphasis', dir: 'h', ai: 'center', jc: 'center' }); I(s, 'arrow-up', o.text ? 'text/inverse' : 'text/muted', 14); }
  T(w, 'Astro shows each change on the canvas before saving it.', 'Caption', { c: 'text/muted', align: 'center', W: 'fill' });
}
function userMsg(b, text) {
  const r = row(b, { jc: 'max' });
  const m = F(r, { name: 'You', w: 290, h: 30, H: 'hug', dir: 'v', p: [8, 12], r: 12, fill: 'bg/muted' });
  T(m, text, 'Body', { w: 266 });
}
function trace(b, steps, o = {}) {
  const c = F(b, { name: 'Activity trace', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v', g: 0, r: 10, stroke: 'border/default' });
  const h = F(c, { name: 'Summary', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10] });
  I(h, o.done ? 'circle-check' : 'loader-circle', o.done ? 'status/success' : 'accent/lake', 14);
  T(h, o.title || 'Working', o.done ? 'Body' : 'Body/Medium', { W: 'fill', trunc: !!o.done, c: o.done ? 'text/secondary' : 'text/primary' });
  T(h, o.meta || `${steps.length} steps`, 'Caption', { c: 'text/muted', tnum: true }); I(h, o.open === false ? 'chevron-right' : 'chevron-down', 'text/muted', 12);
  if (o.open === false) return c;
  const l = F(c, { name: 'Run steps', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v', g: 0, p: [2, 10, 8, 10], stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
  for (const [st, t, d] of steps) {
    const r = F(l, { name: t, w: 100, h: 24, W: 'fill', H: 'hug', dir: 'h', g: 8, p: [5, 0] });
    const ic = st === 'done' ? ['check', 'status/success'] : st === 'run' ? ['loader-circle', 'accent/lake'] : ['circle-dashed', 'text/disabled'];
    const g = F(r, { name: 'Mark', w: 14, h: 18, dir: 'v', ai: 'center', jc: 'center' }); I(g, ic[0], ic[1], 13);
    const tc = col(r, { g: 1 }); T(tc, t, st === 'run' ? 'Body/Medium' : 'Body', { c: st === 'todo' ? 'text/muted' : 'text/primary', w: 300 });
    if (d) T(tc, d, 'Caption', { c: 'text/muted', w: 300 });
  }
  return c;
}

// ---------------- D1 Dashboard home ----------------
function thumb(p, theme) {
  const f = F(p, { name: 'Thumbnail', w: 100, h: 130, W: 'fill', fill: theme.bg, clipC: true });
  R(f, { x: 0, y: 0, w: 400, h: 22, fill: theme.head, name: 'Header' });
  R(f, { x: 10, y: 6, w: 10, h: 10, r: 3, fill: '#FFFFFF', name: 'Logo' }); R(f, { x: 26, y: 8, w: 70, h: 6, r: 3, fill: '#FFFFFF99', name: 'Title' });
  for (let i = 0; i < 4; i++) R(f, { x: 10 + i * 88, y: 30, w: 82, h: 22, r: 4, fill: '#FFFFFF', name: 'KPI' });
  R(f, { x: 10, y: 58, w: 170, h: 62, r: 4, fill: '#FFFFFF', name: 'Visual' }); R(f, { x: 186, y: 58, w: 172, h: 62, r: 4, fill: '#FFFFFF', name: 'Visual' });
  [20, 26, 22, 30, 34, 28, 38, 42, 40, 46].forEach((h, i) => R(f, { x: 198 + i * 15, y: 112 - h, w: 9, h, r: 2, fill: theme.c1, name: 'Bar' }));
  V(f, 'M22 104L44 96L66 100L88 86L110 90L132 76L166 70', { stroke: theme.c2, sw: 2, name: 'Line' });
  if (theme.deco) R(f, { type: 'ellipse', x: 170, y: 50, w: 18, h: 18, fill: theme.c2, stroke: '#FFFFFF', sw: 2, name: 'Floating icon' });
  return f;
}
const HOME_ITEMS = [
  ['Retail performance', 'Published', 'Sales', 'Can edit', 'Edited 4 min ago · draft open', { bg: '#F5F6F8', head: '#0F2A44', c1: '#1A66CC', c2: '#F59E0B', deco: true }, true],
  ['Refunds · Surabaya vs Jakarta', 'Draft', 'Personal', 'Can edit', 'Made with Astro · 12 min ago', { bg: '#F7F7F8', head: '#1A66CC', c1: '#0EA5B7', c2: '#E11D74' }],
  ['Store operations daily', 'Published', 'Operations', 'View only', 'Refreshed 09:40', { bg: '#F4F7F6', head: '#0F766E', c1: '#16A34A', c2: '#F59E0B' }, true],
  ['Member growth', 'Published', 'Marketing', 'Can edit', 'Edited yesterday', { bg: '#FBF6F9', head: '#BE185D', c1: '#E11D74', c2: '#1A66CC', deco: true }],
  ['Supplier on-time delivery', 'Published', 'Supply chain', 'View only', 'Edited Nov 26', { bg: '#F6F6F7', head: '#27272A', c1: '#52525B', c2: '#F59E0B' }],
  ['Finance close · November', 'Draft', 'Finance', 'Can edit', 'Edited Nov 25', { bg: '#F5F6F8', head: '#1553A8', c1: '#1A66CC', c2: '#16A34A' }],
];
const SHARED = { 'Retail performance': [['DF', 'Lake'], ['SM', 'Green'], ['PR', 'Rose'], ['RM', 'Amber'], ['FN', 'Slate']], 'Store operations daily': [['AW', 'Amber'], ['DF', 'Lake'], ['OP', 'Slate']],
  'Member growth': [['PR', 'Rose'], ['DF', 'Lake']], 'Supplier on-time delivery': [['BN', 'Green'], ['SC', 'Slate'], ['DF', 'Lake'], ['AW', 'Amber']], 'Finance close · November': [['DF', 'Lake']], 'Refunds · Surabaya vs Jakarta': [['DF', 'Lake']] };
function sectionHead(b, title, count, note) {
  const h = row(b, { ai: 'center', g: 8 }); T(h, title, 'Title/Section'); U(h, 'Count', { Value: String(count) });
  spacer(h); if (note) T(h, note, 'Caption', { c: 'text/muted' });
}
function homeScreen(name, favs) {
  const { content } = K.studioScreen(name, { nav: 'dashboards', crumbs: ['Dashboards'] });
  K.header(content, { title: 'Dashboards', desc: 'Share a dashboard with people and roles. Everyone sees only the rows and columns their role allows.', actions: [['New dashboard', 'Primary', 'plus']] });
  const b = K.body(content, { g: 12 });
  K.toolbar(b, { search: 'Search dashboards', seg: [['All', 9], ['Shared with me', 4], ['Drafts', 3]], filters: ['Space', 'Owner'], result: 'Sorted by last edited' });
  if (favs) {
    sectionHead(b, 'Favorites', 2, 'Only you see your favorites');
    const fr = F(b, { name: 'Favorites', w: 100, h: 64, W: 'fill', dir: 'h', g: 14 });
    for (const it of HOME_ITEMS.filter((x) => x[6])) {
      const [t, st, space, , meta, th] = it;
      const c = F(fr, { name: 'Favorite · ' + t, w: 372, h: 64, dir: 'h', ai: 'center', g: 10, p: [0, 8, 0, 8], r: 10, stroke: 'border/default', fill: 'bg/surface' });
      const m = F(c, { name: 'Mini thumbnail', w: 76, h: 48, r: 6, fill: th.bg, clipC: true, stroke: 'border/subtle' });
      R(m, { x: 0, y: 0, w: 76, h: 9, fill: th.head, name: 'Header' }); for (let i = 0; i < 3; i++) R(m, { x: 5 + i * 23, y: 13, w: 20, h: 8, r: 2, fill: '#FFFFFF', name: 'KPI' });
      [8, 12, 10, 15, 18].forEach((h, i) => R(m, { x: 8 + i * 8, y: 42 - h, w: 5, h, r: 1, fill: th.c1, name: 'Bar' }));
      V(m, 'M46 38L54 33L61 35L70 27', { stroke: th.c2, sw: 1.5, name: 'Line' });
      const tc = col(c, { g: 2 }); T(tc, t, 'Body/Medium', { W: 'fill', trunc: true }); T(tc, `${space} · ${meta}`, 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
      K.avatarStack(c, SHARED[t]);
      favStar(c, true);
    }
  } else {
    const hint = F(b, { name: 'Favorites hint', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12], r: 10, stroke: 'border/strong', dashes: [4, 3] });
    favStar(hint, false);
    T(hint, 'Star a dashboard to keep it in Favorites, above All dashboards. Only you see your favorites.', 'Body', { c: 'text/secondary', W: 'fill' });
  }
  sectionHead(b, 'All dashboards', 9);
  const g = F(b, { name: 'Grid', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 14 });
  HOME_ITEMS.forEach(([t, st, space, perm, meta, theme, fav], i) => {
    const c = F(g, { name: t, w: 372, h: 100, H: 'hug', dir: 'v', r: 12, stroke: 'border/default', fill: 'bg/surface', clipC: true });
    thumb(c, theme);
    const info = F(c, { name: 'Info', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [10, 12, 12, 12], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    const tr = row(info, { ai: 'center', g: 4 }); T(tr, t, 'Body/Medium', { W: 'fill', trunc: true });
    favStar(tr, favs && fav, 14, !favs && i === 0); iconBtn(tr, 'ellipsis', 'Ghost', 'sm');
    const m = row(info, { ai: 'center', g: 6 }); U(m, 'Badge', { Tone: st === 'Published' ? 'Success' : 'Neutral', Label: st }); U(m, 'Tag', { Label: space });
    const pm = F(m, { name: 'Permission', w: 40, h: 18, W: 'hug', dir: 'h', g: 3, ai: 'center' }); I(pm, perm === 'Can edit' ? 'pencil' : 'eye', 'text/muted', 11); T(pm, perm, 'Caption', { c: 'text/muted' });
    spacer(m); K.avatarStack(m, SHARED[t], { size: 20 });
    T(info, meta, 'Caption', { c: 'text/muted' });
  });
}
export function dHome() { homeScreen('D1 Dashboards · Home with favorites', true); }
export function dHomeNoFav() { homeScreen('D1b Dashboards · Home, no favorites yet', false); }

// ---------------- D2 View mode ----------------
export function dView() {
  const { content } = K.studioScreen('D2 Dashboards · View, cross-filtered', { nav: 'dashboards', crumbs: ['Dashboards', TITLE] });
  editorHeader(content);
  filterBar(content, { sel: true });
  const vp = viewport(content);
  retailPage(vp, 26, 16, { sel: 'Surabaya' });
  const tip = F(vp, { name: 'Tooltip', x: 432, y: 236, w: 190, h: 80, H: 'hug', dir: 'v', g: 4, p: [10, 12], r: 10, fill: 'ink', effects: [{ type: 'dropShadow', color: '#18181B33', offset: [0, 6], radius: 16 }] });
  T(tip, 'Surabaya', 'Body/Medium', { c: 'text/inverse' });
  for (const [k, v] of [['Net revenue', 'Rp 9.8B'], ['Refund rate', '5.6%'], ['Stores', '42']]) { const r = row(tip, { g: 8 }); T(r, k, 'Caption', { c: '#A1A1AA', W: 'fill' }); T(r, v, 'Caption/Medium', { c: 'text/inverse', tnum: true }); }
  pageTabs(content);
}

// ---------------- D3 Edit mode, free layout ----------------
function layersPane(parent, sel) {
  const p = F(parent, { name: 'Layers pane', w: 232, h: 100, H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [0, 1, 0, 0], fill: 'bg/surface' });
  const h = F(p, { name: 'Head', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 14] }); T(h, 'Layers', 'Body/Medium', { W: 'fill' }); iconBtn(h, 'x', 'Ghost', 'sm');
  T(F(p, { name: 'Note', w: 100, h: 18, W: 'fill', dir: 'h', p: [0, 14] }), 'Higher in the list draws in front', 'Caption', { c: 'text/muted' });
  const l = F(p, { name: 'List', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1, p: [4, 6] });
  const items = [['Sticker · New', 'shapes'], ['Floating icon · flame', 'star'], ['Floating icon · truck', 'star'], ['Promo of the week', 'image'], ['Refund reasons', 'chart-bar'], ['Top stores', 'table'], ['Weekly revenue and refund rate', 'chart-spline'], ['Revenue by city', 'map'], ['KPI · Refund rate', 'hash'], ['KPI · Avg basket', 'hash'], ['KPI · Orders', 'hash'], ['KPI · Net revenue', 'hash'], ['Slicers', 'funnel'], ['Logo image', 'image'], ['Header shape', 'square']];
  for (const [t, ic] of items) {
    const on = t === sel;
    const r = F(l, { name: t, w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 8], r: 6, fill: on ? 'bg/selected' : null });
    I(r, 'grip-vertical', 'text/disabled', 12); I(r, ic, on ? 'accent/lake' : 'text/muted', 13);
    T(r, t, on ? 'Body/Medium' : 'Body', { c: on ? 'text/primary' : 'text/secondary', W: 'fill', trunc: true });
    if (t === 'Header shape') I(r, 'lock', 'text/muted', 12); else if (on) I(r, 'eye', 'text/muted', 12);
  }
  spacer(p, 'v');
  const f = F(p, { name: 'Order', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 8], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  for (const ic of ['bring-to-front', 'send-to-back', 'group', 'ungroup', 'align-horizontal-distribute-center']) iconBtn(f, ic, 'Ghost', 'sm');
}
function numField(p, k, v, unit) {
  const c = col(p, { g: 4 }); T(c, k, 'Caption', { c: 'text/muted' });
  const f = F(c, { name: k, w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', p: [0, 8], r: 7, stroke: 'border/strong', fill: 'bg/surface' }); T(f, v, 'Body', { tnum: true, W: 'fill' }); if (unit) T(f, unit, 'Caption', { c: 'text/disabled' });
}
function swatch(p, k, hexv) {
  const c = col(p, { g: 4 }); T(c, k, 'Caption', { c: 'text/muted' });
  const f = F(c, { name: k, w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 7, stroke: 'border/strong', fill: 'bg/surface' });
  R(f, { w: 14, h: 14, r: 4, fill: hexv, stroke: 'border/strong', name: 'Swatch' }); T(f, hexv, 'Mono', { c: 'text/secondary' });
}
function formatPane(panel) {
  const tabsRow = F(panel, { name: 'Pane tabs', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10] });
  K.segmented(tabsRow, ['Build', 'Format', 'Data'], 1); spacer(tabsRow); iconBtn(tabsRow, 'panel-right', 'Ghost', 'sm');
  const id = F(panel, { name: 'Selected', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 14], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  I(id, 'chart-spline', 'accent/lake', 14); T(id, 'Weekly revenue and refund rate', 'Body/Medium', { W: 'fill', trunc: true });
  const sg = F(panel, { name: 'Sub tabs', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', p: [0, 14] }); K.segmented(sg, ['Visual', 'General'], 1);
  const b = F(panel, { name: 'Format body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 0, clipC: true });
  const group = (title, rows) => {
    const g = F(b, { name: title, w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [10, 14, rows ? 14 : 10, 14], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
    const h = row(g, { ai: 'center', g: 6 }); I(h, rows ? 'chevron-down' : 'chevron-right', 'text/muted', 12); T(h, title, 'Body/Medium', { W: 'fill' });
    if (rows) rows(g);
  };
  group('Position and size', (g) => {
    const r1 = row(g, { g: 8 }); numField(r1, 'X', '576', 'px'); numField(r1, 'Y', '200', 'px');
    const r2 = row(g, { g: 8 }); numField(r2, 'W', '548', 'px'); numField(r2, 'H', '284', 'px');
    const r3 = row(g, { g: 6, ai: 'center' }); U(r3, 'Checkbox', { Checked: 'Off' }); T(r3, 'Lock aspect ratio', 'Caption', { c: 'text/secondary', W: 'fill' }); T(r3, 'Snaps to 8 px', 'Caption', { c: 'text/muted' });
  });
  group('Title', (g) => { K.field(g, 'Text', 'Weekly revenue and refund rate'); const r = row(g, { g: 8 }); numField(r, 'Size', '13'); swatch(r, 'Colour', '#18181B'); });
  group('Background and border', (g) => {
    const r = row(g, { g: 8 }); swatch(r, 'Fill', '#FFFFFF'); swatch(r, 'Border', '#E6E8EC');
    const r2 = row(g, { g: 8 }); numField(r2, 'Corner radius', '10'); numField(r2, 'Padding', '14');
    const r3 = row(g, { g: 6, ai: 'center' }); T(r3, 'Shadow', 'Caption', { c: 'text/secondary', W: 'fill' }); U(r3, 'Switch', { On: 'Off' });
  });
  group('Header icons'); group('Tooltips'); group('Alt text');
}
function editCanvas(content, o = {}) {
  const mid = F(content, { name: 'Editor body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  if (o.layers) layersPane(mid, o.layers);
  const vp = viewport(mid, '#EDEDF0');
  const pg = retailPage(vp, o.px ?? 24, o.py ?? 20);
  snapGrid(pg, 1140, 641);
  return { vp, pg };
}
export function dEdit() {
  const { content, panel } = K.studioScreen('D3 Dashboards · Edit, free layout', { nav: 'dashboards', crumbs: ['Dashboards', TITLE, 'Edit'], right: true, rightW: 288 });
  editorHeader(content, { edit: true, collab: true, compact: true });
  insertBar(content, { layers: true, compact: true });
  const { pg } = editCanvas(content, { layers: 'Weekly revenue and refund rate', px: -160, py: 20 });
  selectBox(pg, 576, 200, 548, 284, { readout: 'X 576 · Y 200 · W 548 · H 284' });
  guideH(pg, 199, 16, 1124); guideV(pg, 575, 180, 504);
  gapMark(pg, 564, 340, 12, '12');
  gapMark(pg, 700, 484, 12, '12', true);
  personPointer(pg, 360, 400, 'Sara', '#15803D');
  formatPane(panel);
  pageTabs(content, { edit: true });
}

// ---------------- D4 Build and Data panes ----------------
const VISUALS = [['KPI', 'hash'], ['Bar', 'chart-bar'], ['Line', 'chart-line'], ['Area', 'chart-area'], ['Combo', 'chart-spline'], ['Pie', 'chart-pie'], ['Funnel', 'funnel'], ['Table', 'table'],
  ['Pivot', 'table-properties'], ['Scatter', 'chart-scatter'], ['Heatmap', 'grid-3x3'], ['Treemap', 'layout-template'], ['Flow', 'waypoints'], ['Histogram', 'chart-column'], ['Gauge', 'gauge'], ['Map', 'map']];
export function dBuild() {
  const { content, panel } = K.studioScreen('D4 Dashboards · Build a visual', { nav: 'dashboards', crumbs: ['Dashboards', TITLE, 'Edit'], right: true, rightW: 520 });
  editorHeader(content, { edit: true, compact: true });
  insertBar(content, { hot: 'Chart', compact: 'tight' });
  const { pg } = editCanvas(content, { px: -540, py: 20 });
  selectBox(pg, 576, 200, 548, 284);
  const two = F(panel, { name: 'Panes', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  const bp = F(two, { name: 'Build', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [0, 1, 0, 0] });
  const tr = F(bp, { name: 'Pane tabs', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', p: [0, 10] }); K.segmented(tr, ['Build', 'Format'], 0);
  const vb = F(bp, { name: 'Visual type', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [4, 12, 12, 12], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  T(vb, 'Visual type', 'Caption', { c: 'text/muted' });
  const grid = F(vb, { name: 'Visual picker', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 4 });
  for (const [l, ic] of VISUALS) {
    const on = l === 'Combo';
    const c = F(grid, { name: l, w: 64, h: 48, dir: 'v', ai: 'center', jc: 'center', g: 3, r: 8, fill: on ? 'bg/selected' : 'bg/subtle', stroke: on ? 'accent/lake' : 'border/default', sw: on ? 1.5 : 1 });
    I(c, ic, on ? 'accent/lake' : 'text/secondary', 16); T(c, l, 'Caption', { c: on ? 'text/primary' : 'text/secondary' });
  }
  const wells = F(bp, { name: 'Field wells', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: [12, 12] });
  const well = (label, fields, hint, drop) => {
    const w = col(wells, { g: 5 }); T(w, label, 'Caption', { c: 'text/muted' });
    for (const [ic, t, agg] of fields) {
      const f = F(w, { name: t, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 8], r: 7, fill: 'bg/surface', stroke: 'border/strong' });
      I(f, ic, ic === 'sigma' || ic === 'square-function' ? 'accent/lake' : 'text/muted', 13); T(f, t, 'Body', { W: 'fill', trunc: true }); if (agg) T(f, agg, 'Caption', { c: 'text/muted' }); I(f, 'chevron-down', 'text/muted', 11);
    }
    if (hint) { const d = F(w, { name: 'Drop', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', jc: 'center', r: 7, stroke: drop ? 'accent/lake' : 'border/strong', dashes: [4, 3], fill: drop ? 'accent/lake-subtle' : null }); T(d, hint, 'Caption', { c: drop ? 'accent/lake' : 'text/muted' }); }
  };
  well('X axis', [['calendar', 'order_date', 'Week']]);
  well('Bars', [['sigma', 'net_revenue', 'Sum']]);
  well('Line', [['square-function', 'refund_rate', 'Calculated']]);
  well('Legend', [], 'Drop city here', true);
  well('Tooltips', [['sigma', 'orders', 'Sum']], 'Add fields');
  const calc = row(wells, { ai: 'center', g: 6 }); I(calc, 'percent', 'text/muted', 13); T(calc, 'Table calculation', 'Caption', { c: 'text/secondary', W: 'fill' }); pill(calc, 'None', { chev: true, stroke: 'border/strong' });
  const dp = F(two, { name: 'Data', w: 222, h: 100, H: 'fill', dir: 'v' });
  const dh = F(dp, { name: 'Head', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', p: [0, 8, 0, 12] }); T(dh, 'Data', 'Body/Medium', { W: 'fill' }); iconBtn(dh, 'square-function', 'Ghost', 'sm');
  const ds = F(dp, { name: 'Source', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 12] }); I(ds, 'layers', 'accent/lake', 13); T(ds, 'sales_analytics', 'Mono', { W: 'fill' }); I(ds, 'chevron-down', 'text/muted', 11);
  const sr = F(dp, { name: 'Search', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', p: [0, 10] }); set(U(sr, 'Input', { State: 'Default', Value: 'Search fields' }), { sizingH: 'fill' });
  K.tree(dp, [[0, 'sigma', 'Measures', { open: true }], [1, 'sigma', 'net_revenue', { leaf: true, ic: 'accent/lake' }], [1, 'sigma', 'orders', { leaf: true, ic: 'accent/lake' }], [1, 'sigma', 'avg_order_value', { leaf: true, ic: 'accent/lake' }],
    [1, 'square-function', 'refund_rate', { leaf: true, ic: 'accent/lake', active: true }], [1, 'square-function', 'avg_basket_members', { leaf: true, ic: 'accent/lake' }],
    [0, 'tag', 'Dimensions', { open: true }], [1, 'map-pin', 'city', { leaf: true, muted: true }], [1, 'map', 'region', { leaf: true }], [1, 'store', 'store_name', { leaf: true }], [1, 'tag', 'channel', { leaf: true }], [1, 'calendar', 'order_date', { leaf: true }], [1, 'users', 'member_tier', { leaf: true }], [1, 'package', 'category', { leaf: true }]]);
  const drag = F(panel, { name: 'Dragging · city', x: 170, y: 500, w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 7, fill: 'bg/surface', stroke: 'accent/lake', absolute: true, effects: [{ type: 'dropShadow', color: '#18181B26', offset: [0, 6], radius: 14 }] });
  I(drag, 'map-pin', 'accent/lake', 13); T(drag, 'city', 'Body/Medium');
  pageTabs(content, { edit: true });
}

// ---------------- D5 Calculated field ----------------
function calcDialog(sc, tab, body) {
  K.dim(sc);
  K.dialog(sc, { title: 'New calculated field', desc: 'Added to this dashboard. A steward can add it to sales_analytics so other dashboards can use it.', tile: ['lake', 'square-function'], w: 680, y: 64,
    footLeft: (f) => { const r = row(f, { W: 'hug', g: 6, ai: 'center' }); I(r, 'shield-check', 'status/success', 13); T(r, 'Runs as your role. Row filters and masks still apply.', 'Caption', { c: 'text/muted' }); },
    footer: [['Cancel', 'Ghost'], ['Add field', 'Primary']], body: (b) => {
      const r = row(b, { g: 12, ai: 'max' }); K.field(r, 'Name', 'avg_basket_members'); K.selectF(r, 'Format', 'Currency · Rp', 200);
      K.segmented(b, ['Formula', 'Describe it'], tab);
      body(b);
    } });
}
function formulaBox(b, lines, o = {}) {
  const c = F(b, { name: 'Formula', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', p: [6, 0], r: 10, stroke: o.focus ? 'accent/lake' : 'border/strong', sw: o.focus ? 1.5 : 1, fill: 'bg/surface', clipC: true });
  lines.forEach((l, i) => {
    const r = F(c, { name: 'Line ' + (i + 1), w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', p: [0, 10], g: 10 });
    T(r, String(i + 1), 'Mono', { c: 'text/disabled' });
    T(r, l, 'Mono', { c: 'text/primary' });
    if (o.caret && i === lines.length - 1) R(r, { w: 1.5, h: 15, fill: 'accent/lake', name: 'Caret' });
  });
  return c;
}
export function dCalc() {
  const { screen: sc } = K.stateOf(dEdit, 'D5 Dashboards · Calculated field, formula');
  calcDialog(sc, 0, (b) => {
    formulaBox(b, ['SUM(IF [member_tier] <> "None" THEN [net_revenue] END)', '  / COUNTD'], { focus: true, caret: true });
    const ac = F(sc, { name: 'Autocomplete', w: 360, h: 100, H: 'hug', dir: 'v', p: 4, g: 1, r: 10, fill: 'bg/surface', stroke: 'border/default', absolute: true, x: 500, y: 292, effects: [{ type: 'dropShadow', color: '#18181B1A', offset: [0, 8], radius: 24 }] });
    for (const [n, sig, on] of [['COUNTD', 'COUNTD(expression) → Number', true], ['COUNT', 'COUNT(expression) → Number'], ['COALESCE', 'COALESCE(value, fallback) → Any']]) {
      const r = F(ac, { name: n, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6, fill: on ? 'bg/selected' : null }); I(r, 'square-function', on ? 'accent/lake' : 'text/muted', 13); T(r, n, 'Mono', { c: 'text/primary' }); T(r, sig, 'Caption', { c: 'text/muted', W: 'fill', align: 'right' });
    }
    const d = F(ac, { name: 'Doc', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', p: [6, 8], fill: 'bg/subtle', r: 6 }); T(d, 'Counts distinct values. NULL is not counted.', 'Caption', { c: 'text/secondary', w: 330 });
    const fn = row(b, { g: 6, ai: 'center' }); T(fn, 'Functions', 'Caption', { c: 'text/muted' }); for (const t of ['SUM', 'AVG', 'COUNTD', 'IF', 'DATETRUNC', 'ZN', 'WINDOW_SUM']) pill(fn, t, { fill: 'bg/muted', h: 20, style: 'Mono' });
    const v = row(b, { ai: 'center', g: 6 }); I(v, 'circle-alert', 'status/warning', 14); T(v, 'Incomplete · COUNTD needs an expression', 'Body', { c: 'status/warning', W: 'fill' }); T(v, 'Tab to insert', 'Caption', { c: 'text/muted' });
    const pv = K.card(b, { title: 'Preview', desc: 'Shown when the formula is valid', p: [12, 14], g: 8, fill: 'bg/subtle' });
    for (const c of ['Jakarta', 'Surabaya', 'Bandung']) { const r = row(pv, { g: 8 }); T(r, c, 'Body', { W: 'fill' }); R(r, { w: 70, h: 10, r: 5, fill: 'bg/emphasis', name: 'Pending' }); }
  });
}
export function dCalcPrompt() {
  const { screen: sc } = K.stateOf(dEdit, 'D5b Dashboards · Calculated field, describe it');
  calcDialog(sc, 1, (b) => {
    const pr = F(b, { name: 'Prompt', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [10, 12], r: 10, stroke: 'border/strong', fill: 'bg/surface' });
    T(pr, 'Average basket size for members only, in rupiah', 'Body');
    const pr2 = row(pr, { ai: 'center', g: 6 }); pill(pr2, 'sales_analytics', { icon: 'layers', fill: 'bg/muted', h: 20 }); spacer(pr2); btn(pr2, ['Write formula', 'Secondary', 'sparkles', 'sm']);
    const ans = F(b, { name: 'Astro answer', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [12, 14], r: 10, fill: 'accent/lake-subtle' });
    const h = row(ans, { ai: 'center', g: 6 }); I(h, 'sparkle', 'accent/lake', 13); T(h, 'Astro wrote this formula', 'Body/Medium', { W: 'fill' }); T(h, 'Uses 3 fields', 'Caption', { c: 'text/muted' });
    formulaBox(ans, ['SUM(IF [member_tier] <> "None" THEN [net_revenue] END)', '  / COUNTD(IF [member_tier] <> "None" THEN [order_id] END)']);
    const ex = col(ans, { g: 4 });
    for (const t of ['Members are customers whose member_tier is not "None".', 'Basket size is net revenue per order, after refunds.', 'An order is counted once even when it has several lines.']) { const r = row(ex, { g: 6, ai: 'center' }); R(r, { type: 'ellipse', w: 4, h: 4, fill: 'text/muted', name: 'Dot' }); T(r, t, 'Caption', { c: 'text/secondary' }); }
    const a = row(ans, { g: 6 }); btn(a, ['Use formula', 'Primary', 'check', 'sm']); btn(a, ['Edit formula', 'Secondary', 'pencil', 'sm']); btn(a, ['Try again', 'Ghost', 'refresh-cw', 'sm']);
    const v = row(b, { ai: 'center', g: 6 }); I(v, 'circle-check', 'status/success', 14); T(v, 'Valid · returns Number', 'Body', { c: 'status/success', W: 'fill' }); T(v, 'Rp 191,280 for all members, last 30 days', 'Caption', { c: 'text/muted' });
  });
}

// ---------------- D6–D8 Astro builds a new page ----------------
const NEWPAGE = 'Refunds · Surabaya vs Jakarta';
const SLOTS = [
  { name: 'KPI · Surabaya refund rate', x: 16, y: 72, w: 236, h: 84 }, { name: 'KPI · Jakarta refund rate', x: 262, y: 72, w: 236, h: 84 }, { name: 'KPI · Gap', x: 508, y: 72, w: 236, h: 84 },
  { name: 'Line · Refund rate by week', x: 16, y: 168, w: 470, h: 286 }, { name: 'Bar · Reasons by city', x: 498, y: 168, w: 246, h: 286 },
];
/** The proposed page, 760 × 470 at fit to width. o.stage: 'ghost' | 'proposed' */
function refundPage(vp, x, y, o = {}) {
  const pg = F(vp, { name: 'Page · ' + NEWPAGE, x, y, w: 760, h: 470, fill: BRAND.page, r: 8, clipC: true, effects: [{ type: 'dropShadow', color: '#18181B1F', offset: [0, 2], radius: 10 }] });
  reportLight(pg);
  snapGrid(pg, 760, 470);
  R(pg, { x: 0, y: 0, w: 760, h: 56, fill: BRAND.navy, name: 'Header shape' }); logo(pg, 16, 12, 32);
  T(pg, NEWPAGE, 'Title/Section', { c: '#FFFFFF', x: 58, y: 12 }); T(pg, 'Last 30 days · net of cancelled orders', 'Caption', { c: BRAND.navyText, x: 58, y: 31 });
  SLOTS.forEach((s, i) => {
    if (o.stage === 'ghost' && i >= (o.drawn || 0)) {
      const g = F(pg, { name: 'Placeholder · ' + s.name, x: s.x, y: s.y, w: s.w, h: s.h, r: 10, fill: '#FFFFFFB3', stroke: 'accent/lake', sw: 1, dashes: [5, 4] });
      R(g, { x: 14, y: 14, w: s.w * 0.4, h: 8, r: 4, fill: '#1A66CC24', name: 'Skeleton' }); R(g, { x: 14, y: 30, w: s.w * 0.25, h: 8, r: 4, fill: '#1A66CC17', name: 'Skeleton' });
      T(g, s.name.split(' · ')[0], 'Caption', { c: 'accent/lake', x: s.w - 50, y: 12 });
      return;
    }
    const v = vis(pg, { name: s.name, x: s.x, y: s.y, w: s.w, h: s.h });
    drawRefundVisual(v, i, s);
    if (o.stage === 'proposed' && i >= 3) R(pg, { x: s.x - 3, y: s.y - 3, w: s.w + 6, h: s.h + 6, r: 12, stroke: 'accent/lake', sw: 1.5, dashes: [5, 4], name: 'Proposed outline' });
  });
  if (o.stage === 'proposed') {
    for (const s of [SLOTS[3], SLOTS[4]]) {
      const t = F(pg, { name: 'Proposal tag', x: s.x + 8, y: s.y + s.h - 30, w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 3, 0, 6], r: 6, fill: 'accent/lake', effects: [{ type: 'dropShadow', color: '#1A66CC33', offset: [0, 2], radius: 6 }] });
      I(t, 'sparkle', 'text/inverse', 11); T(t, 'Proposed by Astro', 'Caption', { c: 'text/inverse' });
      const ac = F(t, { name: 'Accept', w: 40, h: 16, W: 'hug', dir: 'h', ai: 'center', p: [0, 6], r: 4, fill: '#FFFFFF' }); T(ac, 'Accept', 'Caption/Medium', { c: 'accent/lake' });
      const un = F(t, { name: 'Undo', w: 40, h: 16, W: 'hug', dir: 'h', ai: 'center', p: [0, 6], r: 4, fill: '#FFFFFF33' }); T(un, 'Undo', 'Caption', { c: 'text/inverse' });
    }
    floatBadge(pg, 726, 58, 'rotate-ccw', BRAND.amber, 'text/inverse', 28);
  }
  return pg;
}
function drawRefundVisual(v, i, s) {
  if (i < 3) {
    const [label, val, note, c] = [['Surabaya refund rate', '5.6%', '+1.9 pt in 4 weeks', 'status/danger'], ['Jakarta refund rate', '3.2%', '+0.2 pt in 4 weeks', 'text/muted'], ['Gap', '2.4 pt', 'Widest since March', 'status/warning']][i];
    T(v, label, 'Caption', { c: 'text/muted', x: 14, y: 12 }); T(v, val, 'Figure/Large', { x: 14, y: 28 }); T(v, note, 'Caption', { c, x: 14, y: 60 });
    spark(v, i === 0 ? [3.5, 3.7, 3.6, 4.1, 4.6, 5.0, 5.6] : i === 1 ? [3.0, 3.1, 3.0, 3.2, 3.1, 3.3, 3.2] : [0.5, 0.6, 0.6, 0.9, 1.5, 1.7, 2.4], s.w - 96, 32, 80, 30, i === 0 ? '#DC2626' : i === 1 ? BRAND.teal : BRAND.amber);
  } else if (i === 3) {
    T(v, 'Refund rate by week', 'Title/Section', { x: 14, y: 12 });
    miniLegend(v, 256, 12, [['Surabaya', BRAND.navy], ['Jakarta', BRAND.teal]]);
    const x0 = 44, y0 = 50, W = 404, H = 196;
    for (let k = 0; k <= 3; k++) { R(v, { x: x0, y: y0 + H - (H * k) / 3, w: W, h: 1, fill: k ? '#F0F1F3' : '#E6E8EC', name: 'Grid' }); T(v, ['2%', '3.3%', '4.7%', '6%'][k], 'Caption', { c: 'text/muted', x: 12, y: y0 + H - (H * k) / 3 - 7 }); }
    R(v, { x: x0 + (6 * W) / 9, y: y0, w: (3 * W) / 9, h: H, fill: '#F59E0B17', name: 'Band' }); T(v, 'New courier', 'Caption', { c: 'status/warning', x: x0 + (6 * W) / 9 + 6, y: y0 + 4 });
    const line = (d, c) => V(v, d.map((q, j) => `${j ? 'L' : 'M'}${(x0 + (j * W) / (d.length - 1)).toFixed(1)} ${(y0 + H - ((q - 2) / 4) * H).toFixed(1)}`).join(''), { stroke: c, sw: 2, name: 'Line' });
    line([3.4, 3.6, 3.5, 3.7, 3.6, 3.9, 4.2, 4.7, 5.1, 5.6], BRAND.navy); line([3.0, 3.1, 3.0, 3.2, 3.1, 3.1, 3.2, 3.1, 3.3, 3.2], BRAND.teal);
    ['W39', 'W41', 'W43', 'W45', 'W48'].forEach((l, k) => T(v, l, 'Caption', { c: 'text/muted', x: x0 + (k * W) / 4 - (k === 4 ? 22 : 10), y: y0 + H + 6 }));
  } else {
    T(v, 'Reasons by city', 'Title/Section', { x: 14, y: 12 });
    [['Damaged in delivery', 46, 22], ['Wrong size', 21, 27], ['Late delivery', 18, 15], ['Changed mind', 9, 14]].forEach(([l, a, b], k) => {
      const ry = 44 + k * 52; T(v, l, 'Caption', { c: 'text/secondary', x: 14, y: ry });
      R(v, { x: 14, y: ry + 18, w: (a / 50) * 170, h: 9, r: 3, fill: BRAND.navy, name: 'Surabaya' }); T(v, a + '%', 'Caption', { c: 'text/secondary', x: 20 + (a / 50) * 170, y: ry + 15 });
      R(v, { x: 14, y: ry + 30, w: (b / 50) * 170, h: 9, r: 3, fill: BRAND.teal, name: 'Jakarta' }); T(v, b + '%', 'Caption', { c: 'text/secondary', x: 20 + (b / 50) * 170, y: ry + 27 });
    });
  }
}
function astroScreen(name) {
  const r = K.studioScreen(name, { nav: 'dashboards', crumbs: ['Dashboards', TITLE, 'Edit'], right: true, rightW: 388 });
  editorHeader(r.content, { edit: true, astro: true, compact: true });
  insertBar(r.content, { compact: true });
  return { ...r, vp: viewport(r.content, '#EDEDF0') };
}
const NEWTABS = { edit: true, pages: ['Overview', 'Stores', 'Refunds', NEWPAGE], active: 3, proposed: NEWPAGE, pageSize: 'Page 1040 × 640', zoom: '73%' };
export function dAstroPrompt() {
  const { content, panel, vp } = astroScreen('D6 Dashboards · Astro, prompting');
  const pg = retailPage(vp, -430, 20);
  snapGrid(pg, 1140, 641);
  selectBox(pg, 576, 200, 548, 284, { handles: false });
  astroPanel(panel, (b) => {
    const e = col(b, { g: 4, p: [6, 0, 0, 0] }); T(e, 'Good morning, Dwicky', 'Title/Page'); T(e, 'How can I help with Retail performance?', 'Body', { c: 'text/muted' });
    T(b, 'Ask Astro', 'Caption', { c: 'text/muted' });
    const l = col(b, { g: 0 });
    for (const [ic, t] of [['wand-sparkles', 'Make this page match our brand'], ['square-function', 'Add a calculated field'], ['message-square-text', 'Explain why refunds rose this week'], ['layout-template', 'Tidy the layout and align visuals']]) {
      const r = F(l, { name: t, w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] }); I(r, ic, 'text/muted', 14); T(r, t, 'Body', { W: 'fill' }); I(r, 'arrow-right', 'text/disabled', 13);
    }
    T(b, 'Recent chats', 'Caption', { c: 'text/muted' });
    for (const [t, ago] of [['Add Bandung to the map', '2h ago'], ['Weekly revenue colours', '3d ago']]) { const r = row(b, { g: 8, ai: 'center' }); I(r, 'message-square', 'text/muted', 13); T(r, t, 'Body', { c: 'text/secondary', W: 'fill' }); T(r, ago, 'Caption', { c: 'text/muted' }); }
  }, { focus: true, text: 'Make a page comparing Surabaya and Jakarta refunds, match our brand', ctx: [['layout-dashboard', 'This page · Overview'], ['chart-spline', 'Weekly revenue and refund rate']] });
  pageTabs(content, { edit: true });
}
export function dAstroThinking() {
  const { content, panel, vp } = astroScreen('D7 Dashboards · Astro, thinking and drafting');
  const pg = refundPage(vp, 22, 22, { stage: 'ghost', drawn: 2 });
  astroPointer(pg, SLOTS[2].x + 24, SLOTS[2].y + 30, 'Waiting for your approval');
  astroPanel(panel, (b) => {
    userMsg(b, 'Make a page comparing Surabaya and Jakarta refunds, match our brand');
    trace(b, [['done', 'Read the semantic view', 'sales_analytics · refund_rate, city, reason'], ['done', 'Checked what your role can see', 'Row filter on orders applies · both cities in scope'], ['done', 'Planned the layout', '3 KPIs, a line and a bar · theme Nusa Retail'],
      ['run', 'Drafting 5 visuals on a new page', '2 of 5 drawn'], ['todo', 'Save the page', 'Needs your approval']], { meta: '0:14' });
    const ap = K.card(b, { p: [12, 12], g: 10, fill: 'bg/subtle' });
    const h = row(ap, { ai: 'center', g: 8 }); I(h, 'layout-dashboard', 'accent/lake', 14); T(h, 'Update this page', 'Body/Medium', { W: 'fill' }); U(h, 'Badge', { Tone: 'Warning', Label: 'Awaiting approval' });
    T(ap, 'Approve this step before the agent continues?', 'Body', { c: 'text/secondary' });
    for (const t of ['Add page “Refunds · Surabaya vs Jakarta”', 'Add 5 visuals and 1 floating icon', 'Use the measure refund_rate. No new fields.']) { const r = row(ap, { g: 6, ai: 'center' }); I(r, 'plus', 'text/muted', 12); T(r, t, 'Caption', { c: 'text/secondary' }); }
    const a = row(ap, { g: 6 }); btn(a, ['Allow once', 'Primary', null, 'sm']); btn(a, ['Allow for this chat', 'Secondary', null, 'sm']); spacer(a); btn(a, ['Deny', 'Ghost', null, 'sm']);
  }, { running: true });
  pageTabs(content, NEWTABS);
}
export function dAstroApply() {
  const { content, panel, vp } = astroScreen('D8 Dashboards · Astro, applied for review');
  const pg = refundPage(vp, 22, 22, { stage: 'proposed' });
  astroPointer(pg, SLOTS[4].x + 140, SLOTS[4].y + 120, 'Saving…');
  personPointer(pg, 250, 300, 'You', '#18181B');
  astroPanel(panel, (b) => {
    userMsg(b, 'Make a page comparing Surabaya and Jakarta refunds, match our brand');
    trace(b, [], { done: true, open: false, title: 'Planned the run, asked for approval, wrote the answer', meta: '0:31' });
    const tc = F(b, { name: 'Tool call', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], r: 10, stroke: 'border/default' });
    I(tc, 'layout-dashboard', 'text/muted', 14); T(tc, 'Update this page', 'Body', { W: 'fill' }); U(tc, 'Badge', { Tone: 'Info', Label: 'Approved' }); I(tc, 'chevron-right', 'text/muted', 12);
    const t = col(b, { g: 6 });
    T(t, 'I added the page in your Nusa Retail theme. Surabaya’s refund rate is 5.6%, 2.4 points above Jakarta. The gap opened when the new courier started in week 45.', 'Body/Prose', { w: 356 });
    T(t, 'Damaged in delivery explains most of it: 46% of Surabaya refunds against 22% in Jakarta.', 'Body/Prose', { w: 356 });
    const ch = K.card(b, { title: 'Changes on this page', p: [12, 12], g: 6 });
    for (const [ic, tt, st] of [['hash', '3 KPI cards', 'Accepted'], ['chart-line', 'Refund rate by week', 'To review'], ['chart-bar', 'Reasons by city', 'To review'], ['star', 'Floating icon', 'Accepted']]) {
      const r = row(ch, { g: 8, ai: 'center' }); I(r, ic, 'text/muted', 13); T(r, tt, 'Body', { W: 'fill' }); T(r, st, 'Caption', { c: st === 'Accepted' ? 'status/success' : 'accent/lake' });
    }
    const a = row(ch, { g: 6 }); btn(a, ['Accept all', 'Primary', 'check', 'sm']); btn(a, ['Undo all', 'Ghost', 'undo-2', 'sm']);
    const sr = row(b, { g: 6, ai: 'center' }); I(sr, 'shield-check', 'status/success', 13); T(sr, 'Trusted · From a Semantic View', 'Caption', { c: 'text/muted' });
  }, { ctx: [['layout-dashboard', 'This page · ' + NEWPAGE]] });
  pageTabs(content, NEWTABS);
}

// ---------------- D9 Interaction on a visual ----------------
export function dVisualMenu() {
  const { content } = K.studioScreen('D9 Dashboards · Visual menu, tooltip page, drill through', { nav: 'dashboards', crumbs: ['Dashboards', TITLE] });
  editorHeader(content);
  filterBar(content, { sel: true });
  const vp = viewport(content);
  const pg = retailPage(vp, 26, 16, { sel: 'Surabaya' });
  R(pg, { x: 575, y: 199, w: 550, h: 286, r: 11, stroke: 'border/strong', sw: 1, name: 'Hover outline' });
  const hv = F(pg, { name: 'Visual header icons', x: 1010, y: 206, w: 108, h: 26, dir: 'h', g: 2, ai: 'center', jc: 'center', r: 6, fill: 'bg/surface', stroke: 'border/default' });
  for (const ic of ['sparkles', 'funnel', 'maximize-2', 'ellipsis']) iconBtn(hv, ic, 'Ghost', 'sm');
  K.focusRing(vp, 26 + 1091, 16 + 208, 22, 22, 6);
  K.popMenu(vp, { name: 'Visual menu', x: 900, y: 252, w: 240, items: [['Ask Astro about this', 'sparkles'], ['Explain the change', 'message-square-text'], '-', ['Drill down', 'arrow-down'], ['Drill through', 'arrow-right', '›', { hover: true }], ['Show as table', 'table'], ['Export data', 'download'], '-', ['Duplicate', 'copy'], ['Bring to front', 'bring-to-front'], ['Edit interactions', 'mouse-pointer-click']] });
  K.popMenu(vp, { name: 'Drill through to', x: 696, y: 380, w: 200, items: [['#', 'Drill through to'], ['Stores', 'store'], ['Refunds', 'rotate-ccw', null, { hover: true }], ['Refunds · Surabaya vs Jakarta', 'layout-dashboard']] });
  const tp = F(vp, { name: 'Tooltip page · Week detail', x: 330, y: 300, w: 260, h: 100, H: 'hug', dir: 'v', g: 8, p: [12, 14], r: 12, fill: 'bg/surface', stroke: 'border/default', effects: [{ type: 'dropShadow', color: '#18181B29', offset: [0, 12], radius: 32 }] });
  const th = row(tp, { ai: 'center', g: 6 }); T(th, 'Week 47 · Surabaya', 'Body/Medium', { W: 'fill' }); U(th, 'Badge', { Tone: 'Danger', Label: 'Refunds up' });
  const kk = row(tp, { g: 16 }); for (const [k, v] of [['Revenue', 'Rp 3.6B'], ['Refund rate', '5.1%'], ['Orders', '20,880']]) { const c = col(kk, { g: 0, W: 'hug' }); T(c, k, 'Caption', { c: 'text/muted' }); T(c, v, 'Figure/Small'); }
  const bars = F(tp, { name: 'Mini chart', w: 232, h: 46, dir: 'h', g: 6, ai: 'max' }); [18, 22, 20, 26, 30, 38, 44].forEach((h, i) => R(bars, { w: 27, h, r: 3, fill: i === 6 ? BRAND.navy : '#C9D8EE', name: 'Bar' }));
  T(tp, 'Tooltip page “Week detail” · hold Ctrl to pin it', 'Caption', { c: 'text/muted' });
  pageTabs(content);
}

// ---------------- D10 Publish: draft to published. Who sees it is set in Share. ----------------
const ACCESS = [['DF', 'Lake'], ['SM', 'Green'], ['PR', 'Rose'], ['SR', 'Slate'], ['RM', 'Amber']];
export function dPublish() {
  const { screen: sc } = K.stateOf(dEdit, 'D10 Dashboards · Publish changes');
  K.dim(sc);
  K.dialog(sc, { title: 'Publish changes', desc: 'Everyone this dashboard is shared with sees version 15. Who has access is set in Share, per person and role.', tile: ['lake', 'upload'], w: 560, y: 90,
    footLeft: (f) => btn(f, ['Preview as role', 'Ghost', 'eye', 'sm']), footer: [['Cancel', 'Ghost'], ['Publish version 15', 'Primary']], body: (b) => {
      const ch = K.card(b, { p: [10, 12], g: 6, fill: 'bg/subtle' });
      T(ch, 'Changes since version 14', 'Body/Medium');
      for (const [ic, t] of [['plus', 'New page “Refunds · Surabaya vs Jakarta”, proposed by Astro and accepted by you'], ['pencil', 'Overview: combo chart moved and restyled'], ['arrow-up-right', 'Connector “drives” from Refund rate to Refund reasons'], ['square-function', 'New calculated field avg_basket_members']]) { const r = row(ch, { g: 6, ai: 'center' }); I(r, ic, 'text/muted', 12); T(r, t, 'Caption', { c: 'text/secondary', W: 'fill', trunc: true }); }
      const w = F(b, { name: 'Who sees it', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], r: 10, stroke: 'border/default' });
      K.avatarStack(w, ACCESS, { size: 24 });
      const c = col(w, { g: 0 }); T(c, 'Shared with 3 people and 2 roles', 'Body/Medium'); T(c, 'Sara M. and Priya R. can edit the draft too', 'Caption', { c: 'text/muted' });
      btn(w, ['Manage sharing', 'Ghost', 'share-2', 'sm']);
      K.toggleRow(b, 'Notify people with access', 'They get a note in LakeStudio with the list of changes', false);
      K.callout(b, 'Info', 'People who have the dashboard open keep their view until they refresh. Row filters and masks follow each person’s role.');
    } });
}

// ---------------- D11 Share with people and roles ----------------
export function dShare() {
  const { screen: sc } = K.stateOf(dView, 'D11 Dashboards · Share with people and roles');
  K.dim(sc);
  K.focusRing(sc, 1236, 66, 58, 24, 6);
  K.dialog(sc, { title: 'Share “Retail performance”', desc: 'People and roles you add can open the published version. Each person sees only the rows their role allows.', tile: ['lake', 'share-2'], w: 580, y: 72,
    footLeft: (f) => btn(f, ['Copy link', 'Secondary', 'link', 'sm']), footer: [['Done', 'Primary']], body: (b) => {
      const add = row(b, { g: 8, ai: 'center' });
      const inp = F(add, { name: 'Add people or roles', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 8], r: 8, stroke: 'accent/lake', sw: 1.5, fill: 'bg/surface' });
      pill(inp, 'FINANCE', { icon: 'users', fill: 'bg/muted', close: true, h: 22 });
      T(inp, 'Add people or roles', 'Body', { c: 'text/muted', W: 'fill' });
      selectPill(add, 'Can view', { w: 112 });
      btn(add, ['Share', 'Primary', null, 'sm']);
      const hh = row(b, { g: 8, ai: 'center' }); T(hh, 'Who has access', 'Caption/Medium', { c: 'text/secondary', W: 'fill' });
      K.avatarStack(hh, ACCESS); T(hh, '3 people · 2 roles', 'Caption', { c: 'text/muted' });
      const l = F(b, { name: 'Access list', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', clipC: true });
      const person = (o) => {
        const r = F(l, { name: o.n, w: 100, h: 46, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 10, 0, 12], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0], fill: o.isNew ? 'accent/lake-subtle' : null });
        if (o.role) { const t = F(r, { name: 'Role', w: 24, h: 24, r: 6, fill: 'bg/muted', dir: 'h', ai: 'center', jc: 'center' }); I(t, 'users', 'text/secondary', 13); }
        else U(r, 'Avatar', { Size: '24', Tone: o.tone, Initials: o.i });
        const c = col(r, { g: 0 }); const tr = row(c, { g: 6, ai: 'center' }); T(tr, o.n, o.role ? 'Mono' : 'Body/Medium'); if (o.isNew) U(tr, 'Badge', { Tone: 'Info', Label: 'Adding' });
        T(c, o.d, 'Caption', { c: 'text/muted' });
        if (o.note) pill(r, o.note, { icon: 'shield-check', fill: 'bg/muted', h: 20 });
        if (o.owner) T(r, 'Owner', 'Body', { c: 'text/muted' }); else selectPill(r, o.p, { w: 104 });
      };
      person({ n: 'Dwicky F. (you)', d: 'ANALYST', i: 'DF', tone: 'Lake', owner: true });
      person({ n: 'Sara M.', d: 'Sales analytics', i: 'SM', tone: 'Green', p: 'Can edit' });
      person({ n: 'Priya R.', d: 'Marketing', i: 'PR', tone: 'Rose', p: 'Can edit' });
      person({ n: 'SALES_READ', d: 'Role · 124 members', role: true, note: 'Own region only', p: 'Can view' });
      person({ n: 'REGIONAL_MANAGER', d: 'Role · 18 members', role: true, p: 'Can view' });
      person({ n: 'FINANCE', d: 'Role · 9 members', role: true, note: 'Customer email masked', p: 'Can view', isNew: true });
      const ga = F(b, { name: 'General access', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], r: 10, fill: 'bg/subtle' });
      const t = F(ga, { name: 'Lock', w: 28, h: 28, r: 14, fill: 'bg/surface', stroke: 'border/default', dir: 'h', ai: 'center', jc: 'center' }); I(t, 'lock', 'text/secondary', 13);
      const gc = col(ga, { g: 0 }); T(gc, 'General access', 'Caption', { c: 'text/muted' }); T(gc, 'Only people and roles above can open the link', 'Body');
      selectPill(ga, 'Restricted', { w: 120 });
      T(b, 'Sharing decides who can open it. Publish decides which version they see.', 'Caption', { c: 'text/muted' });
    } });
  K.popMenu(sc, { name: 'Permission menu', x: 874, y: 508, w: 200, items: [['Can view', 'eye', null, { check: true, hover: true }], ['Can edit', 'pencil'], '-', ['Remove access', 'x', null, { danger: true }]] });
}

// ---------------- shared editor frame for D12 to D18 ----------------
function editorScreen(name, o = {}) {
  const s = K.studioScreen(name, { nav: 'dashboards', crumbs: o.view ? ['Dashboards', TITLE] : ['Dashboards', TITLE, 'Edit'], right: !!o.rightW, rightW: o.rightW });
  editorHeader(s.content, o.view ? { compact: !!o.rightW } : { edit: true, collab: o.collab, compact: !!o.rightW });
  if (o.view) filterBar(s.content, { sel: o.sel }); else insertBar(s.content, { hot: o.hot, layers: o.layersOn, compact: !!o.rightW });
  const mid = F(s.content, { name: 'Editor body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  if (o.left) o.left(mid);
  const vp = viewport(mid, o.view ? 'bg/muted' : '#EDEDF0');
  const pg = (o.page || retailPage)(vp, o.px ?? 24, o.py ?? 16, { sel: o.sel, grid: !o.view && !o.noGrid });
  if (!o.page && !o.view && !o.noGrid) snapGrid(pg, 1140, 641);
  pageTabs(s.content, { edit: !o.view, active: o.active, pages: o.pages });
  return { ...s, vp, pg, mid };
}
const INK2 = '#3F3F46';
function shapeTile(p, name, draw, on) {
  const t = F(p, { name, w: 40, h: 40, r: 8, fill: on ? 'accent/lake-subtle' : null, stroke: on ? 'accent/lake' : null });
  draw(t); return t;
}
/** A navy callout bubble with a tail pointing down at tx. */
function callout(pg, x, y, w, h, tx, lines) {
  const c = (a, b) => `${a} ${b}`;
  V(pg, `M${c(x + 8, y)}L${c(x + w - 8, y)}C${c(x + w, y)} ${c(x + w, y)} ${c(x + w, y + 8)}L${c(x + w, y + h - 8)}C${c(x + w, y + h)} ${c(x + w, y + h)} ${c(x + w - 8, y + h)}L${c(tx + 8, y + h)}L${c(tx, y + h + 14)}L${c(tx - 6, y + h)}L${c(x + 8, y + h)}C${c(x, y + h)} ${c(x, y + h)} ${c(x, y + h - 8)}L${c(x, y + 8)}C${c(x, y)} ${c(x, y)} ${c(x + 8, y)}Z`,
    { fill: BRAND.navy, stroke: BRAND.navy, sw: 1, name: 'Callout shape' });
  T(pg, lines[0], 'Caption/Medium', { c: 'text/inverse', x: x + 12, y: y + 8 });
  if (lines[1]) T(pg, lines[1], 'Caption', { c: BRAND.navyText, x: x + 12, y: y + 25 });
}

// ---------------- Shapes: SVG paths for PowerPoint-style shapes at any x, y, w, h ----------------
// Each builder returns a list of closed paths (striped arrows need several). They are drawn filled with V().
const n1 = (v) => +v.toFixed(1);
const PT = (a, b) => `${n1(a)} ${n1(b)}`;
const poly = (pts) => 'M' + pts.map(([a, b]) => PT(a, b)).join('L') + 'Z';
function ellipsePath(x, y, w, h) {
  const k = 0.5523, rx = w / 2, ry = h / 2, cx = x + rx, cy = y + ry;
  return `M${PT(cx - rx, cy)}C${PT(cx - rx, cy - k * ry)} ${PT(cx - k * rx, cy - ry)} ${PT(cx, cy - ry)}C${PT(cx + k * rx, cy - ry)} ${PT(cx + rx, cy - k * ry)} ${PT(cx + rx, cy)}` +
    `C${PT(cx + rx, cy + k * ry)} ${PT(cx + k * rx, cy + ry)} ${PT(cx, cy + ry)}C${PT(cx - k * rx, cy + ry)} ${PT(cx - rx, cy + k * ry)} ${PT(cx - rx, cy)}Z`;
}
function roundRectPath(x, y, w, h, r) {
  return `M${PT(x + r, y)}L${PT(x + w - r, y)}C${PT(x + w, y)} ${PT(x + w, y)} ${PT(x + w, y + r)}L${PT(x + w, y + h - r)}C${PT(x + w, y + h)} ${PT(x + w, y + h)} ${PT(x + w - r, y + h)}` +
    `L${PT(x + r, y + h)}C${PT(x, y + h)} ${PT(x, y + h)} ${PT(x, y + h - r)}L${PT(x, y + r)}C${PT(x, y)} ${PT(x, y)} ${PT(x + r, y)}Z`;
}
function starPoly(x, y, w, h, n, inner) {
  const cx = x + w / 2, cy = y + h / 2, pts = [];
  for (let i = 0; i < n * 2; i++) { const a = -Math.PI / 2 + (i * Math.PI) / n, r = i % 2 ? inner : 1; pts.push([cx + (w / 2) * r * Math.cos(a), cy + (h / 2) * r * Math.sin(a)]); }
  return poly(pts);
}
const RIGHT = (x, y, w, h, hl = 0.4) => { const s = h * 0.25, hx = x + w - w * hl; return poly([[x, y + s], [hx, y + s], [hx, y], [x + w, y + h / 2], [hx, y + h], [hx, y + h - s], [x, y + h - s]]); };
const SHAPES = {
  'Rectangle': (x, y, w, h) => [poly([[x, y], [x + w, y], [x + w, y + h], [x, y + h]])],
  'Rounded rectangle': (x, y, w, h) => [roundRectPath(x, y, w, h, Math.min(w, h) * 0.22)],
  'Oval': (x, y, w, h) => [ellipsePath(x, y, w, h)],
  'Triangle': (x, y, w, h) => [poly([[x + w / 2, y], [x + w, y + h], [x, y + h]])],
  'Diamond': (x, y, w, h) => [poly([[x + w / 2, y], [x + w, y + h / 2], [x + w / 2, y + h], [x, y + h / 2]])],
  'Pentagon': (x, y, w, h) => [poly([[x + w / 2, y], [x + w, y + h * 0.38], [x + w * 0.81, y + h], [x + w * 0.19, y + h], [x, y + h * 0.38]])],
  'Hexagon': (x, y, w, h) => [poly([[x + w * 0.25, y], [x + w * 0.75, y], [x + w, y + h / 2], [x + w * 0.75, y + h], [x + w * 0.25, y + h], [x, y + h / 2]])],
  'Right arrow': (x, y, w, h) => [RIGHT(x, y, w, h)],
  'Left arrow': (x, y, w, h) => { const s = h * 0.25, hx = x + w * 0.4; return [poly([[x + w, y + s], [hx, y + s], [hx, y], [x, y + h / 2], [hx, y + h], [hx, y + h - s], [x + w, y + h - s]])]; },
  'Up arrow': (x, y, w, h) => { const s = w * 0.25, hy = y + h * 0.4; return [poly([[x + s, y + h], [x + s, hy], [x, hy], [x + w / 2, y], [x + w, hy], [x + w - s, hy], [x + w - s, y + h]])]; },
  'Down arrow': (x, y, w, h) => { const s = w * 0.25, hy = y + h * 0.6; return [poly([[x + s, y], [x + s, hy], [x, hy], [x + w / 2, y + h], [x + w, hy], [x + w - s, hy], [x + w - s, y]])]; },
  'Left-right arrow': (x, y, w, h) => { const s = h * 0.25, a = x + w * 0.28, b = x + w * 0.72; return [poly([[x, y + h / 2], [a, y], [a, y + s], [b, y + s], [b, y], [x + w, y + h / 2], [b, y + h], [b, y + h - s], [a, y + h - s], [a, y + h]])]; },
  'Striped right arrow': (x, y, w, h, hl = 0.36) => {
    const s = h * 0.25, st = w * 0.05;
    return [poly([[x, y + s], [x + st, y + s], [x + st, y + h - s], [x, y + h - s]]), poly([[x + st * 2, y + s], [x + st * 3, y + s], [x + st * 3, y + h - s], [x + st * 2, y + h - s]]), RIGHT(x + st * 4, y, w - st * 4, h, (w * hl) / (w - st * 4))];
  },
  'Notched right arrow': (x, y, w, h) => { const s = h * 0.25, hx = x + w * 0.6; return [poly([[x, y + s], [hx, y + s], [hx, y], [x + w, y + h / 2], [hx, y + h], [hx, y + h - s], [x, y + h - s], [x + w * 0.14, y + h / 2]])]; },
  'Pentagon arrow': (x, y, w, h) => { const d = Math.min(h * 0.5, w * 0.35); return [poly([[x, y], [x + w - d, y], [x + w, y + h / 2], [x + w - d, y + h], [x, y + h]])]; },
  'Chevron': (x, y, w, h) => { const d = Math.min(h * 0.5, w * 0.35); return [poly([[x, y], [x + w - d, y], [x + w, y + h / 2], [x + w - d, y + h], [x, y + h], [x + d, y + h / 2]])]; },
  'U-turn arrow': (x, y, w, h) => {
    const t = w * 0.2, hw = w * 0.46, xr = x + w - hw / 2, xo = xr + t / 2, xi = xr - t / 2, yb = y + h * 0.55, R = t * 1.3, r = t * 0.4;
    return [`M${PT(x, y + h)}L${PT(x, y + R)}C${PT(x, y)} ${PT(x, y)} ${PT(x + R, y)}L${PT(xo - R, y)}C${PT(xo, y)} ${PT(xo, y)} ${PT(xo, y + R)}L${PT(xo, yb)}L${PT(x + w, yb)}L${PT(xr, y + h)}L${PT(x + w - hw, yb)}L${PT(xi, yb)}` +
      `L${PT(xi, y + t + r)}C${PT(xi, y + t)} ${PT(xi, y + t)} ${PT(xi - r, y + t)}L${PT(x + t + r, y + t)}C${PT(x + t, y + t)} ${PT(x + t, y + t)} ${PT(x + t, y + t + r)}L${PT(x + t, y + h)}Z`];
  },
  'Curved arrow': (x, y, w, h) => [`M${PT(x, y + h)}C${PT(x, y + h * 0.42)} ${PT(x + w * 0.28, y + h * 0.22)} ${PT(x + w * 0.62, y + h * 0.22)}L${PT(x + w * 0.62, y)}L${PT(x + w, y + h * 0.4)}L${PT(x + w * 0.62, y + h * 0.8)}L${PT(x + w * 0.62, y + h * 0.56)}C${PT(x + w * 0.42, y + h * 0.56)} ${PT(x + w * 0.27, y + h * 0.68)} ${PT(x + w * 0.27, y + h)}Z`],
  'Circular arrow': (x, y, w, h) => {
    const cx = x + w / 2, cy = y + h * 0.55, R = Math.min(w, h) * 0.46, r = R * 0.58, a0 = 150, a1 = 375, pts = [], rad = (a) => (a * Math.PI) / 180;
    for (let a = a0; a <= a1; a += 15) pts.push([cx + R * Math.cos(rad(a)), cy + R * Math.sin(rad(a))]);
    const m = (R + r) / 2, hw = (R - r) * 0.95;
    pts.push([cx + (R + hw) * Math.cos(rad(a1)), cy + (R + hw) * Math.sin(rad(a1))]);
    pts.push([cx + m * Math.cos(rad(a1 + 30)), cy + m * Math.sin(rad(a1 + 30))]);
    pts.push([cx + (r - hw) * Math.cos(rad(a1)), cy + (r - hw) * Math.sin(rad(a1))]);
    for (let a = a1; a >= a0; a -= 15) pts.push([cx + r * Math.cos(rad(a)), cy + r * Math.sin(rad(a))]);
    return [poly(pts)];
  },
  'Process': (x, y, w, h) => [poly([[x, y + h * 0.15], [x + w, y + h * 0.15], [x + w, y + h * 0.85], [x, y + h * 0.85]])],
  'Decision': (x, y, w, h) => [poly([[x + w / 2, y], [x + w, y + h / 2], [x + w / 2, y + h], [x, y + h / 2]])],
  'Data': (x, y, w, h) => [poly([[x + w * 0.22, y + h * 0.15], [x + w, y + h * 0.15], [x + w * 0.78, y + h * 0.85], [x, y + h * 0.85]])],
  'Terminator': (x, y, w, h) => [roundRectPath(x, y + h * 0.2, w, h * 0.6, h * 0.3)],
  'Callout': (x, y, w, h) => [poly([[x, y], [x + w, y], [x + w, y + h * 0.72], [x + w * 0.45, y + h * 0.72], [x + w * 0.22, y + h], [x + w * 0.25, y + h * 0.72], [x, y + h * 0.72]])],
  'Rounded callout': (x, y, w, h) => { const b = y + h * 0.72, r = h * 0.16; return [`M${PT(x + r, y)}L${PT(x + w - r, y)}C${PT(x + w, y)} ${PT(x + w, y)} ${PT(x + w, y + r)}L${PT(x + w, b - r)}C${PT(x + w, b)} ${PT(x + w, b)} ${PT(x + w - r, b)}L${PT(x + w * 0.45, b)}L${PT(x + w * 0.22, y + h)}L${PT(x + w * 0.25, b)}L${PT(x + r, b)}C${PT(x, b)} ${PT(x, b)} ${PT(x, b - r)}L${PT(x, y + r)}C${PT(x, y)} ${PT(x, y)} ${PT(x + r, y)}Z`]; },
  'Oval callout': (x, y, w, h) => {
    const cx = x + w / 2, cy = y + h * 0.4, rx = w / 2, ry = h * 0.4, pts = [];
    for (let a = 0; a < 360; a += 10) { if (a > 100 && a < 140) { if (a === 110) pts.push([x + w * 0.12, y + h]); continue; } pts.push([cx + rx * Math.cos((a * Math.PI) / 180), cy + ry * Math.sin((a * Math.PI) / 180)]); }
    return [poly(pts)];
  },
  'Star': (x, y, w, h) => [starPoly(x, y, w, h, 5, 0.42)],
  '4-point star': (x, y, w, h) => [starPoly(x, y, w, h, 4, 0.34)],
  'Seal': (x, y, w, h) => [starPoly(x, y, w, h, 12, 0.8)],
  'Banner': (x, y, w, h) => { const d = w * 0.14; return [poly([[x, y + h * 0.2], [x + w, y + h * 0.2], [x + w - d, y + h * 0.5], [x + w, y + h * 0.8], [x, y + h * 0.8], [x + d, y + h * 0.5]])]; },
};
/** Draw a shape from SHAPES. o: fill, stroke, sw, name. */
function shape(p, kind, x, y, w, h, o = {}) {
  for (const d of SHAPES[kind](x, y, w, h, o.hl)) V(p, d, { fill: o.fill, stroke: o.stroke || o.fill, sw: o.sw ?? 1, name: o.name || kind });
}
/** PowerPoint-like selection on a free shape: thin box, 8 round handles, rotate handle and yellow adjustment handles. */
function shapeSelection(p, x, y, w, h, adjust = []) {
  R(p, { x, y, w, h, stroke: 'accent/lake', sw: 1, name: 'Selection' });
  R(p, { x: x + w / 2 - 0.5, y: y - 20, w: 1, h: 20, fill: 'accent/lake', name: 'Rotate stem' });
  const rh = F(p, { name: 'Rotate handle', x: x + w / 2 - 9, y: y - 30, w: 18, h: 18, r: 9, fill: 'bg/surface', stroke: 'accent/lake', sw: 1.5, dir: 'h', ai: 'center', jc: 'center' });
  I(rh, 'rotate-ccw', 'accent/lake', 10);
  for (const [hx, hy] of [[0, 0], [w / 2, 0], [w, 0], [0, h / 2], [w, h / 2], [0, h], [w / 2, h], [w, h]])
    R(p, { type: 'ellipse', x: x + hx - 4.5, y: y + hy - 4.5, w: 9, h: 9, fill: 'bg/surface', stroke: 'accent/lake', sw: 1.5, name: 'Resize handle' });
  for (const [ax, ay] of adjust) V(p, poly([[ax, ay - 6], [ax + 6, ay], [ax, ay + 6], [ax - 6, ay]]), { fill: '#F59E0B', stroke: '#FFFFFF', sw: 1.5, name: 'Adjust handle' });
}

// ---------------- Funnel page: shapes and big icons used as real report parts ----------------
const ARW = { y: 106, w: 192, h: 100 };
function kpiCard(pg, x, w, label, value, delta, icon, sub, pad = 0) {
  const c = vis(pg, { name: 'KPI · ' + label, x, y: 96, w, h: 120 });
  const t = F(c, { name: 'Icon', x: 14 + pad, y: 14, w: 28, h: 28, r: 14, fill: '#EAF1FC', dir: 'h', ai: 'center', jc: 'center' }); I(t, icon, 'accent/lake', 14);
  T(c, label, 'Caption', { c: 'text/muted', x: 50 + pad, y: 21 });
  T(c, value, 'Figure/Large', { x: 14 + pad, y: 54 });
  const d = F(c, { name: 'Delta', x: 14 + pad, y: 88, w: 40, h: 14, W: 'hug', dir: 'h', g: 3, ai: 'center' });
  I(d, 'trending-up', 'status/success', 11); T(d, delta, 'Caption', { c: 'status/success' });
  if (sub) T(c, sub, 'Caption', { c: 'text/muted', x: 14 + pad, y: 104 });
  return c;
}
/** A block arrow with a label inside, as placed on the page. */
function flowArrow(pg, x, label, fill, o = {}) {
  const w = o.w || ARW.w;
  if (o.ghost) { shape(pg, 'Right arrow', x, ARW.y, w, ARW.h, { fill: '#1A66CC1A', stroke: 'accent/lake', sw: 1.5, name: 'Drawing · right arrow' }); return; }
  // On top of the cards the shape keeps a 2 px white edge so it reads as a layer above them.
  shape(pg, 'Right arrow', x, ARW.y, w, ARW.h, { fill, stroke: o.over ? '#FFFFFF' : fill, sw: o.over ? 2 : 1, name: 'Shape · right arrow' });
  const t = F(pg, { name: 'Shape text', x: x + w * 0.06, y: ARW.y + ARW.h / 2 - 9, w: w * 0.56, h: 18, dir: 'h', ai: 'center', jc: 'center' });
  T(t, label, 'Body/Medium', { c: '#FFFFFF', tnum: true });
}
function funnelPage(vp, x, y, o = {}) {
  const pg = F(vp, { name: 'Page · Funnel', x, y, w: 1140, h: 641, fill: BRAND.page, r: 8, clipC: true, effects: [{ type: 'dropShadow', color: '#18181B1F', offset: [0, 2], radius: 10 }] });
  reportLight(pg);
  if (o.grid) snapGrid(pg, 1140, 641);
  R(pg, { x: 0, y: 0, w: 1140, h: 72, fill: BRAND.navy, name: 'Header shape' });
  logo(pg, 20, 18);
  T(pg, 'From visit to margin · Java', 'Title/Page', { c: '#FFFFFF', x: 66, y: 16 });
  T(pg, 'Week 48 · 24–30 Nov 2026 · Net of refunds', 'Caption', { c: BRAND.navyText, x: 66, y: 40 });
  // A shape sent behind visuals: a soft band under the first two cards.
  if (o.band) shape(pg, 'Rounded rectangle', OV.band.x, OV.band.y, OV.band.w, OV.band.h, { fill: '#DCE7F7', name: 'Shape · band (behind visuals)' });
  // Row 1: Orders → Net revenue → Gross margin, joined by block arrows (free shapes, not connectors).
  if (o.overlap) {
    // Free layer: the arrows are drawn after the cards, so they sit above them and cover part of each card.
    kpiCard(pg, 16, 300, 'Orders', '1.26M', '+3.1% vs last week', 'shopping-cart', 'Avg basket Rp 38.3K');
    kpiCard(pg, 432, 320, 'Net revenue', 'Rp 48.2B', '+6.4% vs last week', 'wallet', 'After refunds of Rp 2.0B', 72);
    kpiCard(pg, 900, 224, 'Gross margin', 'Rp 18.6B', '+5.2% vs last week', 'percent', null, 50);
    flowArrow(pg, OV.a1.x, '+6.4% vs LW', BRAND.accent, { w: OV.a1.w, over: true });
    flowArrow(pg, OV.a2.x, '38.6% margin', BRAND.navy, { w: OV.a2.w, over: true });
  } else {
    kpiCard(pg, 16, 240, 'Orders', '1.26M', '+3.1% vs last week', 'shopping-cart', 'Avg basket Rp 38.3K');
    kpiCard(pg, 472, 240, 'Net revenue', 'Rp 48.2B', '+6.4% vs last week', 'wallet', 'After refunds of Rp 2.0B');
    kpiCard(pg, 928, 196, 'Gross margin', 'Rp 18.6B', '+5.2% vs last week', 'percent');
    flowArrow(pg, 268, '+6.4% vs LW', BRAND.accent);
    if (o.drawing) flowArrow(pg, 724, '', null, { ghost: true }); else flowArrow(pg, 724, '38.6% margin', BRAND.navy);
  }
  // Row 2: a large inserted icon with its figure, then a chevron process strip.
  set(I(pg, 'store', 'accent/lake', 64), { x: 24, y: 248 });
  T(pg, '56 stores', 'Figure/Large', { x: 100, y: 254 });
  T(pg, 'Surabaya and Malang', 'Caption', { c: 'text/muted', x: 100, y: 284 });
  T(pg, 'Checkout funnel · this week', 'Caption/Medium', { c: 'text/secondary', x: 220, y: 236 });
  const steps = [['Visit', '4.8M', '#0F2A44', '#FFFFFF'], ['Cart', '1.9M', '#1A66CC', '#FFFFFF'], ['Checkout', '1.4M', '#5B8FD9', '#FFFFFF'], ['Paid', '1.26M', '#BFD4F2', '#0F2A44']];
  steps.forEach(([l, v, f, c], i) => {
    const sx = 220 + i * 150;
    shape(pg, i ? 'Chevron' : 'Pentagon arrow', sx, 256, 160, 56, { fill: f, name: 'Shape · ' + (i ? 'chevron' : 'pentagon arrow') });
    const t = F(pg, { name: 'Shape text · ' + l, x: sx + (i ? 30 : 14), y: 264, w: 100, h: 40, dir: 'v', g: 0, jc: 'center' });
    T(t, l, 'Caption', { c: c === '#FFFFFF' ? '#E3ECF8' : '#3D5A80' }); T(t, v, 'Body/Medium', { c, tnum: true });
  });
  ['40% add to cart', '74% check out', '90% pay'].forEach((t, i) => T(pg, t, 'Caption', { c: 'text/muted', x: 220 + (i + 1) * 150 + 30, y: 318 }));
  // Row 3: the weekly chart and a note card with a large icon.
  const cb = vis(pg, { name: 'Combo · Orders and revenue', title: 'Weekly net revenue and refund rate', sub: 'Last 12 weeks', x: 16, y: 346, w: 740, h: 279 });
  miniLegend(cb, 520, 14, [['Net revenue', BRAND.accent], ['Refund rate', BRAND.amber]]);
  combo(cb, 44, 66, 650, 180);
  const nt = vis(pg, { name: 'Note', x: 768, y: 346, w: 356, h: 279 });
  set(I(nt, 'truck', BRAND.amber, 48), { x: 18, y: 18 });
  T(nt, 'Late deliveries cost 19% of refunds', 'Title/Section', { x: 18, y: 80 });
  T(nt, 'Surabaya hubs missed the 2-day promise on 6.2% of orders.', 'Body', { c: 'text/secondary', x: 18, y: 104, w: 300 });
  if (o.extras) {
    // A callout whose tail points into the chart, and a big icon breaking out of the note card's top-right edge.
    callout(pg, OV.co.x, OV.co.y, OV.co.w, OV.co.h, OV.co.tx, ['Promo week', 'TV promo from 14 Oct lifted W42']);
    const ic = F(pg, { name: 'Shape · icon trending-up', x: OV.ic.x, y: OV.ic.y, w: 96, h: 96, r: 48, fill: BRAND.accent, stroke: '#FFFFFF', sw: 3, dir: 'h', ai: 'center', jc: 'center' });
    I(ic, 'trending-up', '#FFFFFF', 52);
  }
  return pg;
}
// Positions of the free shapes in the overlap layout (page coordinates).
const OV = {
  a1: { x: 176, w: 320 },   // tail over Orders' empty right side, head over Net revenue's left edge
  a2: { x: 700, w: 250 },   // Net revenue → Gross margin
  band: { x: 4, y: 84, w: 764, h: 144 },
  co: { x: 300, y: 392, w: 214, h: 44, tx: 382 },
  ic: { x: 1020, y: 300 },
};
const FUNNEL_TABS = { pages: ['Overview', 'Stores', 'Refunds', 'Funnel'], active: 3 };

// ---------------- D12 Insert ▸ Shapes and icons ----------------
export function dShapes() {
  const { screen: sc, pg } = editorScreen('D12 Dashboards · Insert shapes, icons and images', { hot: 'Shapes and icons', px: -40, py: 16, page: (vp, x, y, o) => funnelPage(vp, x, y, { ...o, drawing: true }), ...FUNNEL_TABS });
  // Drawing the second arrow: dashed preview, crosshair and the size readout.
  const gx = 724, gy = ARW.y, gw = ARW.w, gh = ARW.h;
  R(pg, { x: gx, y: gy, w: gw, h: gh, stroke: 'accent/lake', sw: 1, dashes: [4, 3], name: 'Drag box' });
  const rd = F(pg, { name: 'Size', x: gx + gw / 2 - 52, y: gy + gh + 8, w: 40, h: 18, W: 'hug', dir: 'h', ai: 'center', p: [0, 6], r: 5, fill: 'accent/lake' }); T(rd, 'W 192 · H 100', 'Caption', { c: 'text/inverse', tnum: true });
  V(pg, `M${gx + gw - 8} ${gy + gh}L${gx + gw + 8} ${gy + gh}M${gx + gw} ${gy + gh - 8}L${gx + gw} ${gy + gh + 8}`, { stroke: '#18181B', sw: 1.5, name: 'Crosshair' });
  const m = K.floating(sc, { name: 'Shapes and icons', w: 412, x: 484, y: 132, p: 0, g: 0, r: 12 });
  K.menuSearch(m, 'Search shapes, icons and images');
  const band = (title, note, icon) => {
    const b = F(m, { name: 'Band · ' + title, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], fill: 'bg/subtle', stroke: 'border/subtle', strokeSides: [1, 0, 1, 0] });
    I(b, icon, 'text/secondary', 13); T(b, title, 'Body/Medium', { W: 'hug' }); T(b, note, 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
  };
  const sec = (title) => {
    const s = F(m, { name: title, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 4, p: [6, 10, 6, 10] });
    T(s, title, 'Caption', { c: 'text/muted' });
    return F(s, { name: 'Grid', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 4 });
  };
  const tile = (g, kind, on, draw) => {
    const t = F(g, { name: kind, w: 34, h: 34, r: 7, fill: on ? 'accent/lake-subtle' : null, stroke: on ? 'accent/lake' : null });
    if (draw) draw(t); else shape(t, kind, 5, 8, 24, 18, { fill: on ? '#1A66CC' : '#D4D4D8', stroke: on ? '#1A66CC' : '#52525B', sw: 1 });
  };
  const st = { stroke: INK2, sw: 1.5 };
  band('Connectors', 'Snap to card anchors and follow the cards', 'link');
  const lg = sec('Lines and arrows');
  tile(lg, 'Line', false, (t) => V(t, 'M9 25L25 9', st));
  tile(lg, 'Arrow', false, (t) => { V(t, 'M9 25L24 10', st); V(t, 'M18 9L25 9L25 16', st); });
  tile(lg, 'Double arrow', false, (t) => { V(t, 'M10 24L24 10', st); V(t, 'M18 9L25 9L25 16', st); V(t, 'M9 18L9 25L16 25', st); });
  tile(lg, 'Elbow connector', false, (t) => { V(t, 'M9 9L9 23L24 23', st); V(t, 'M20 19L24 23L20 27', st); });
  tile(lg, 'Curved connector', false, (t) => { V(t, 'M9 26C9 15 14 10 24 10', st); V(t, 'M20 6L24 10L20 14', st); });
  tile(lg, 'Dashed arrow', false, (t) => { V(t, 'M9 25L24 10', { ...st, dashes: [3, 3] }); V(t, 'M18 9L25 9L25 16', st); });
  band('Shapes', 'Free placement, any size · drag on the page to draw', 'shapes');
  const bs = sec('Basic shapes'); for (const k of ['Rectangle', 'Rounded rectangle', 'Oval', 'Triangle', 'Diamond', 'Pentagon', 'Hexagon']) tile(bs, k);
  const ba = sec('Block arrows'); for (const k of ['Right arrow', 'Left arrow', 'Up arrow', 'Down arrow', 'Left-right arrow', 'Striped right arrow', 'Notched right arrow', 'Pentagon arrow', 'Chevron', 'U-turn arrow', 'Curved arrow', 'Circular arrow']) tile(ba, k, k === 'Right arrow');
  const two = F(m, { name: 'Flowchart and callouts', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 0 });
  const half = (title, kinds) => { const s = F(two, { name: title, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 4, p: [6, 10, 6, 10] }); T(s, title, 'Caption', { c: 'text/muted' }); const g = F(s, { name: 'Grid', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 4 }); for (const k of kinds) tile(g, k); };
  half('Flowchart', ['Process', 'Decision', 'Data', 'Terminator']);
  half('Callouts', ['Callout', 'Rounded callout', 'Oval callout']);
  const sb = sec('Stars and banners'); for (const k of ['Star', '4-point star', 'Seal', 'Banner']) tile(sb, k);
  band('Icons', '293 icons · insert at any size and colour', 'star');
  const ig = sec('Business');
  ['store', 'truck', 'package', 'shopping-cart', 'wallet', 'receipt', 'tag', 'trending-up', 'trending-down', 'map-pin'].forEach((n) => {
    const t = F(ig, { name: 'Icon · ' + n, w: 34, h: 34, r: 7, dir: 'h', ai: 'center', jc: 'center' }); I(t, n, 'text/secondary', 20);
  });
  band('Image', 'PNG, JPG or SVG up to 5 MB', 'image');
  const im = F(m, { name: 'Image actions', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10] });
  btn(im, ['Upload image', 'Secondary', 'upload', 'sm']);
  const fs = row(im, { g: 6, ai: 'center' }); I(fs, 'folder', 'text/muted', 13); T(fs, 'From a stage', 'Body', { c: 'text/secondary' }); T(fs, '@brand_assets', 'Mono', { c: 'accent/lake' });
  const ft = F(m, { name: 'Hint', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [0, 10], fill: 'bg/subtle', stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
  T(ft, 'Shift keeps proportions · Alt places without snapping', 'Caption', { c: 'text/muted' });
}

// ---------------- D12b A block arrow selected, with its Shape pane ----------------
export function dShapeFormat() {
  const { panel, pg } = editorScreen('D12b Dashboards · Block arrow selected', { rightW: 300, px: 16, py: 14, page: (vp, x, y, o) => funnelPage(vp, x, y, { ...o, overlap: true }), ...FUNNEL_TABS });
  const x = OV.a1.x, y = ARW.y, w = OV.a1.w, h = ARW.h, st = w * 0.05, hx = x + w - w * 0.36;
  shapeSelection(pg, x, y, w, h, [[x + st * 4, y + h * 0.25], [hx, y]]);
  const tip = F(pg, { name: 'Adjust tip', x: hx + 10, y: y - 26, w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', p: [0, 6], r: 5, fill: '#18181B' });
  T(tip, 'Drag to change the head', 'Caption', { c: 'text/inverse' });
  paneTitle(panel, 'shapes', 'Shape', 'Right arrow · in front of visuals');
  paneGroup(panel, 'Type', (g) => { const r = row(g, { g: 8, ai: 'center' }); selectPill(r, 'Right arrow', { icon: 'arrow-right' }); btn(r, ['Change shape', 'Ghost', null, 'sm']); });
  paneGroup(panel, 'Fill', (g) => {
    K.segmented(g, ['Solid', 'None'], 0);
    const sw = row(g, { g: 6, ai: 'center' });
    for (const [c, on] of [[BRAND.accent, true], [BRAND.navy], [BRAND.teal], [BRAND.amber], [BRAND.rose], ['#71717A'], ['#FFFFFF']]) {
      const f = F(sw, { name: 'Colour ' + c, w: 24, h: 24, r: 6, stroke: on ? 'accent/lake' : null, sw: 2, dir: 'h', ai: 'center', jc: 'center' }); R(f, { w: 16, h: 16, r: 4, fill: c, stroke: 'border/strong', name: 'Swatch' });
    }
    const r = row(g, { g: 8 }); swatch(r, 'Colour', BRAND.accent); numField(r, 'Transparency', '0', '%');
  });
  paneGroup(panel, 'Outline', (g) => { K.segmented(g, ['None', 'Solid', 'Dashed'], 1); const r = row(g, { g: 8 }); swatch(r, 'Colour', '#FFFFFF'); numField(r, 'Width', '2', 'px'); });
  paneGroup(panel, 'Text', (g) => {
    K.field(g, 'Text in shape', '+6.4% vs LW');
    const r = row(g, { g: 8 }); numField(r, 'Size', '13'); swatch(r, 'Colour', '#FFFFFF');
    const al = F(g, { name: 'Text align', w: 90, h: 26, W: 'hug', fill: 'bg/muted', r: 7, dir: 'h', p: 2, g: 2, ai: 'center' });
    [['text-align-start', 'Align left'], ['text-align-center', 'Align centre'], ['text-align-end', 'Align right']].forEach(([ic, nm], i) => {
      const b = F(al, { name: nm, w: 28, h: 22, r: 5, dir: 'h', ai: 'center', jc: 'center', fill: i === 1 ? 'bg/surface' : null, stroke: i === 1 ? 'border/default' : null });
      I(b, ic, i === 1 ? 'text/primary' : 'text/muted', 14);
    });
  });
  paneGroup(panel, 'Size and rotation', (g) => {
    const r = row(g, { g: 8 }); numField(r, 'W', '320', 'px'); numField(r, 'H', '100', 'px'); numField(r, 'Rotation', '0', '°');
    const r3 = row(g, { g: 6, ai: 'center' }); U(r3, 'Checkbox', { Checked: 'On' }); T(r3, 'Lock aspect ratio', 'Caption', { c: 'text/secondary', W: 'fill' });
  });
  paneGroup(panel, 'Arrange', (g) => { const r = row(g, { g: 2, ai: 'center' }); for (const i of ['bring-to-front', 'send-to-back', 'group', 'move']) iconBtn(r, i, 'Ghost', 'sm'); spacer(r); T(r, 'Lock', 'Caption', { c: 'text/secondary' }); U(r, 'Switch', { On: 'Off' }); });
  paneGroup(panel, 'Pin to a card', (g) => {
    const r = row(g, { g: 8, ai: 'center' }); I(r, 'pin', 'accent/lake', 13); T(r, 'KPI · Orders', 'Body', { W: 'fill' }); iconBtn(r, 'x', 'Ghost', 'sm');
    T(g, 'The arrow moves with Orders. Unpinned shapes stay where you put them.', 'Caption', { c: 'text/muted', w: 268 });
  });
}

// ---------------- D12c Dragging a shape freely over cards: smart guides, no grid ----------------
const OVERLAP_PAGE = (more) => (vp, x, y, o) => funnelPage(vp, x, y, { ...o, overlap: true, extras: true, ...more });
export function dShapeDrag() {
  const { pg } = editorScreen('D12c Dashboards · Dragging a shape over cards', { px: -16, py: 14, noGrid: true, page: OVERLAP_PAGE(), ...FUNNEL_TABS });
  // Where the drag started: a dashed outline.
  R(pg, { x: 590, y: 470, w: 200, h: 80, stroke: 'accent/lake', sw: 1, dashes: [4, 3], name: 'Drag start' });
  // The block arrow being dragged sits above the chart and the note card. Its centre lines up with the note card's left edge.
  const ax = 668, ay = 533, aw = 200, ah = 80;
  guideV(pg, 768, 330, 641);
  shape(pg, 'Right arrow', ax, ay, aw, ah, { fill: BRAND.amber, stroke: '#FFFFFF', sw: 2, name: 'Shape · right arrow (dragging)' });
  const at = F(pg, { name: 'Shape text', x: ax + 18, y: ay + ah / 2 - 9, w: 100, h: 18, dir: 'h', ai: 'center', jc: 'center' }); T(at, 'Fix hubs first', 'Body/Medium', { c: '#FFFFFF' });
  R(pg, { x: ax, y: ay, w: aw, h: ah, stroke: 'accent/lake', sw: 1, name: 'Selection' });
  gapMark(pg, 700, ay + ah, 12, '12 px', true);
  const rd = F(pg, { name: 'Position', x: ax + 40, y: ay - 26, w: 40, h: 18, W: 'hug', dir: 'h', ai: 'center', p: [0, 6], r: 5, fill: 'accent/lake' });
  T(rd, 'X 668 · Y 533', 'Caption', { c: 'text/inverse', tnum: true });
  V(pg, CURSOR(800, 566), { fill: '#18181B', stroke: '#FFFFFF', sw: 1.4, name: 'Pointer' });
  const tip = F(pg, { name: 'Tooltip', x: 882, y: 572, w: 40, h: 40, W: 'hug', H: 'hug', dir: 'v', g: 2, p: [6, 9], r: 6, fill: '#18181B' });
  T(tip, 'Centred on the note card · 12 px to chart', 'Caption', { c: 'text/inverse' });
  T(tip, 'Hold Alt to turn off guides', 'Caption', { c: '#A1A1AA' });
  const note = F(pg, { name: 'Free layer note', x: 830, y: 238, w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 11, fill: '#FFFFFF', stroke: 'border/default' });
  I(note, 'layers', 'accent/lake', 12); T(note, 'Shapes move freely · not snapped to the grid', 'Caption', { c: 'text/secondary' });
}

// ---------------- D12d Right-click on a shape: order and arrange ----------------
export function dShapeMenu() {
  const { pg } = editorScreen('D12d Dashboards · Shape menu, order', { px: 16, py: 14, noGrid: true, page: OVERLAP_PAGE(), ...FUNNEL_TABS });
  const x = OV.a1.x, y = ARW.y, w = OV.a1.w, h = ARW.h;
  shapeSelection(pg, x, y, w, h);
  V(pg, CURSOR(300, 150), { fill: '#18181B', stroke: '#FFFFFF', sw: 1.4, name: 'Pointer' });
  const m = K.floating(pg, { name: 'Shape menu', w: 248, x: 308, y: 166, p: 4, g: 1, r: 10 });
  K.menuList(m, [['Cut', 'scissors', '⌘X'], ['Copy', 'copy', '⌘C'], ['Paste', 'clipboard-paste', '⌘V'], ['Duplicate', null, '⌘D'], '-',
    ['Bring to front', 'bring-to-front', '⇧⌘]', { muted: true }], ['Bring forward', null, '⌘]', { muted: true }], ['Send backward', null, '⌘['], ['Send to back', 'send-to-back', '⇧⌘['],
    ['Send behind visuals', 'layers', null, { hover: true }], '-', ['Group', 'group', '⌘G'], ['Lock', 'lock'], ['Pin to a card', 'pin'], '-', ['Delete', 'trash', '⌫', { danger: true }]], { indent: true });
  const hint = F(m, { name: 'Hint', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', p: [6, 8], fill: 'bg/subtle', r: 6 });
  T(hint, 'Already in front of every visual. "Send behind visuals" turns it into a background shape.', 'Caption', { c: 'text/muted', w: 224 });
}

// ---------------- D12e Layers: order of shapes and visuals ----------------
function layerRow(l, name, icon, o = {}) {
  const r = F(l, { name, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 6], r: 6, fill: o.sel ? 'bg/selected' : null, stroke: o.sel ? 'accent/lake' : null });
  I(r, 'grip-vertical', 'text/disabled', 12); I(r, icon, o.sel ? 'accent/lake' : o.ghost || o.hidden ? 'text/disabled' : 'text/muted', 13);
  T(r, name, o.sel ? 'Body/Medium' : 'Body', { c: o.ghost || o.hidden ? 'text/disabled' : o.sel ? 'text/primary' : 'text/secondary', W: 'fill', trunc: true });
  I(r, o.hidden ? 'eye-off' : 'eye', o.hidden ? 'text/secondary' : 'text/disabled', 12);
  I(r, o.locked ? 'lock' : 'lock-open', o.locked ? 'text/secondary' : 'text/disabled', 12);
  return r;
}
function layersOrderPane(mid) {
  const p = F(mid, { name: 'Layers pane', w: 264, h: 100, H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [0, 1, 0, 0], fill: 'bg/surface' });
  const h = F(p, { name: 'Head', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 14] }); I(h, 'layers', 'text/secondary', 14); T(h, 'Layers', 'Body/Medium', { W: 'fill' }); iconBtn(h, 'x', 'Ghost', 'sm');
  T(F(p, { name: 'Note', w: 100, h: 20, W: 'fill', dir: 'h', p: [0, 14] }), 'Shapes sit above visuals unless sent behind.', 'Caption', { c: 'text/muted' });
  const l = F(p, { name: 'List', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1, p: [4, 6] });
  const head = (t) => { const r = F(l, { name: t, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', p: [6, 8, 0, 8] }); T(r, t, 'Caption', { c: 'text/muted' }); };
  head('Shapes · in front');
  layerRow(l, 'Callout · Promo week', 'message-square', { ghost: true });
  layerRow(l, 'Icon · trending-up', 'trending-up');
  layerRow(l, 'Arrow · +6.4% vs LW', 'arrow-right');
  layerRow(l, 'Arrow · 38.6% margin', 'arrow-right');
  const ins = F(l, { name: 'Insertion line', w: 100, h: 8, W: 'fill', dir: 'h', ai: 'center', p: [0, 6] });
  R(ins, { type: 'ellipse', w: 6, h: 6, fill: 'accent/lake', name: 'Dot' }); R(ins, { w: 10, h: 2, W: 'fill', fill: 'accent/lake', name: 'Line' });
  layerRow(l, 'Chevrons · Checkout funnel', 'shapes');
  layerRow(l, 'Icon · store', 'store', { hidden: true });
  head('Visuals');
  for (const [t, ic] of [['Weekly revenue and refund rate', 'chart-spline'], ['Note · Late deliveries', 'square'], ['KPI · Orders', 'hash'], ['KPI · Net revenue', 'hash'], ['KPI · Gross margin', 'hash']]) layerRow(l, t, ic);
  head('Behind visuals');
  layerRow(l, 'Band · Sales flow', 'square', { sel: true });
  head('Background');
  layerRow(l, 'Header shape', 'square', { locked: true });
  layerRow(l, 'Page background', 'image', { locked: true });
  // The callout row being dragged down to the insertion line.
  const d = F(p, { name: 'Dragged row', x: 26, y: 204, w: 232, h: 28, absolute: true, dir: 'h', ai: 'center', g: 6, p: [0, 6], r: 6, fill: 'bg/surface', stroke: 'accent/lake',
    effects: [{ type: 'dropShadow', color: '#18181B29', offset: [0, 6], radius: 16 }] });
  I(d, 'grip-vertical', 'text/muted', 12); I(d, 'message-square', 'accent/lake', 13); T(d, 'Callout · Promo week', 'Body/Medium', { W: 'fill' });
  spacer(p, 'v');
  const v = F(p, { name: 'In view mode', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 4, p: [10, 14], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  const vh = row(v, { g: 6, ai: 'center' }); I(vh, 'eye', 'text/secondary', 12); T(vh, 'In view mode', 'Caption/Medium', { c: 'text/secondary' });
  T(v, 'Shapes still overlap the visuals. A covered part of a visual takes no clicks; tooltips and cross-filters work on the parts you can see.', 'Caption', { c: 'text/muted', w: 236 });
  const f = F(p, { name: 'Order', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 8], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  for (const ic of ['bring-to-front', 'send-to-back', 'group', 'lock']) iconBtn(f, ic, 'Ghost', 'sm');
  spacer(f); T(f, '14 layers', 'Caption', { c: 'text/muted' });
}
export function dShapeLayers() {
  const { pg } = editorScreen('D12e Dashboards · Layers and order', { px: -8, py: 14, noGrid: true, layersOn: true, left: layersOrderPane, page: OVERLAP_PAGE({ band: true }), ...FUNNEL_TABS });
  shapeSelection(pg, OV.band.x, OV.band.y, OV.band.w, OV.band.h);
}

// ---------------- D13 Connector arrow between two cards ----------------
export function dConnector() {
  const { panel, pg } = editorScreen('D13 Dashboards · Connector arrow between cards', { rightW: 288, px: -280, py: 10 });
  // From the Refund rate KPI (bottom anchor) to the Refund reasons card (top anchor). It floats over the combo chart and the map.
  R(pg, { x: 383, y: 495, w: 358, h: 131, r: 11, stroke: 'accent/lake', sw: 1.5, dashes: [5, 4], name: 'Snap target' });
  anchors(pg, 856, 88, 268, 96, 'bottom');
  anchors(pg, 384, 496, 356, 129, 'top');
  V(pg, 'M990 184C990 330 562 340 562 486', { stroke: BRAND.navy, sw: 2, dashes: [6, 4], name: 'Connector · drives' });
  arrowHead(pg, 562, 496, Math.PI / 2, BRAND.navy, 11);
  const lb = F(pg, { name: 'Label · drives', x: 748, y: 325, w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 8], r: 11, fill: '#FFFFFF', stroke: BRAND.navy });
  T(lb, 'drives', 'Caption/Medium', { c: BRAND.navy });
  for (const [x, y] of [[990, 184], [562, 496]]) R(pg, { type: 'ellipse', x: x - 6, y: y - 6, w: 12, h: 12, fill: '#FFFFFF', stroke: 'accent/lake', sw: 2, name: 'End handle' });
  const tip = F(pg, { name: 'Snap readout', x: 578, y: 504, w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 5, fill: 'accent/lake' });
  I(tip, 'magnet', 'text/inverse', 11); T(tip, 'Refund reasons · top', 'Caption', { c: 'text/inverse' });
  V(pg, CURSOR(568, 500), { fill: '#18181B', stroke: '#FFFFFF', sw: 1.4, name: 'Pointer' });
  paneTitle(panel, 'arrow-up-right', 'Connector', 'Curved · in front of visuals');
  paneGroup(panel, 'Type', (g) => K.segmented(g, ['Straight', 'Elbow', 'Curved'], 2));
  paneGroup(panel, 'Line', (g) => {
    const r = row(g, { g: 8 }); swatch(r, 'Colour', BRAND.navy); numField(r, 'Width', '2', 'px');
    labelled(g, 'Dash', (c) => K.segmented(c, ['Solid', 'Dashed', 'Dotted'], 1));
  });
  paneGroup(panel, 'Ends', (g) => {
    const r = row(g, { g: 8 }); labelled(r, 'Start', (c) => selectPill(c, 'None')); labelled(r, 'End', (c) => selectPill(c, 'Arrow', { icon: 'arrow-right' }));
  });
  paneGroup(panel, 'Label', (g) => {
    K.field(g, 'Text', 'drives');
    const r = row(g, { g: 8 }); labelled(r, 'Position', (c) => selectPill(c, 'Middle')); swatch(r, 'Background', '#FFFFFF');
  });
  paneGroup(panel, 'Attached to', (g) => {
    for (const [k, v, a] of [['Start', 'KPI · Refund rate', 'Bottom'], ['End', 'Refund reasons', 'Top']]) {
      const r = row(g, { g: 8, ai: 'center' }); I(r, 'link', 'accent/lake', 13); const c = col(r, { g: 0 }); T(c, v, 'Body', { W: 'fill', trunc: true }); T(c, `${k} · ${a} anchor`, 'Caption', { c: 'text/muted' });
      iconBtn(r, 'crosshair', 'Ghost', 'sm');
    }
    T(g, 'The arrow follows both cards when they move or resize. Drag an end off a card to detach it.', 'Caption', { c: 'text/muted', w: 256 });
  });
  paneGroup(panel, 'Arrange', (g) => { const r = row(g, { g: 2, ai: 'center' }); for (const i of ['bring-to-front', 'send-to-back', 'group']) iconBtn(r, i, 'Ghost', 'sm'); spacer(r); T(r, 'Lock', 'Caption', { c: 'text/secondary' }); U(r, 'Switch', { On: 'Off' }); });
}

// ---------------- D14 Style and conditional formatting ----------------
export function dStyle() {
  const { panel, pg } = editorScreen('D14 Dashboards · Style and conditional formatting', { rightW: 288, px: -280, py: 10 });
  // Rule 1 matches (4.1% > 4.0%): red border and a soft red fill on the card.
  R(pg, { x: 856, y: 88, w: 268, h: 96, r: 10, fill: '#DC26260D', stroke: '#DC2626', sw: 1.5, name: 'Rule · red border' });
  selectBox(pg, 856, 88, 268, 96, { readout: 'KPI · Refund rate' });
  const rb = F(pg, { name: 'Rule chip', x: 1000, y: 96, w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 10, fill: '#FEF1F1' });
  I(rb, 'palette', 'status/danger', 11); T(rb, 'Rule 1', 'Caption/Medium', { c: 'status/danger' });
  paneTitle(panel, 'palette', 'Format · KPI · Refund rate', 'Style applies in view and export');
  const tr = F(panel, { name: 'Tabs', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', p: [0, 14] }); K.segmented(tr, ['Style', 'Text', 'Rules'], 0);
  paneGroup(panel, 'Fill and border', (g) => {
    const r = row(g, { g: 8 }); swatch(r, 'Fill', '#FFFFFF'); swatch(r, 'Border', '#E6E8EC');
    const r2 = row(g, { g: 8 }); numField(r2, 'Border width', '1', 'px'); numField(r2, 'Corner radius', '10', 'px');
    const r3 = row(g, { g: 8 }); numField(r3, 'Padding', '14', 'px'); numField(r3, 'Opacity', '100', '%');
  });
  paneGroup(panel, 'Shadow', (g) => {
    K.toggleRow(g, 'Show shadow', 'A design setting for this card. Off by default.', false);
  });
  paneGroup(panel, 'Conditional formatting', (g) => {
    const r = row(g, { g: 8 }); labelled(r, 'Based on', (c) => selectPill(c, 'refund_rate', { mono: true })); labelled(r, 'Format by', (c) => selectPill(c, 'Rules'));
    T(g, 'Rules run top to bottom. The first match wins.', 'Caption', { c: 'text/muted' });
    const rule = (n, cond, eff, colr, on) => {
      const c = F(g, { name: 'Rule ' + n, w: 100, h: 50, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 8, p: [8, 8, 8, 6], r: 8, stroke: on ? 'accent/lake' : 'border/default', fill: on ? 'accent/lake-subtle' : 'bg/surface' });
      I(c, 'grip-vertical', 'text/disabled', 12);
      const cc = col(c, { g: 2 }); T(cc, cond, 'Mono'); const e = row(cc, { g: 6, ai: 'center' }); R(e, { w: 10, h: 10, r: 3, fill: colr, name: 'Colour' }); T(e, eff, 'Caption', { c: 'text/secondary' });
      if (on) U(c, 'Badge', { Tone: 'Danger', Label: 'Matches' }); else iconBtn(c, 'ellipsis', 'Ghost', 'sm');
    };
    rule(1, '> 4.0 %', 'Border and value red', '#DC2626', true);
    rule(2, '3.0 % to 4.0 %', 'Value amber', '#F59E0B');
    rule(3, 'Otherwise', 'Default style', '#E6E8EC');
    btn(g, ['Add rule', 'Ghost', 'plus', 'sm']);
  });
}

// ---------------- D15 Filter pane: dependent filters, page sync, interactions ----------------
export function dFilters() {
  const { panel } = editorScreen('D15 Dashboards · Filters, sync and cross-filter', { view: true, sel: 'Surabaya', rightW: 300, px: -236, py: 14 });
  paneTitle(panel, 'funnel', 'Filters', 'Each filter narrows the ones under it');
  paneGroup(panel, 'On this page', (g) => {
    const f = (label, dep) => { const c = col(g, { g: 4 }); const h = row(c, { g: 6, ai: 'center' }); T(h, label, 'Caption/Medium', { c: 'text/secondary', W: 'fill' }); if (dep) { I(h, 'link', 'text/muted', 11); T(h, 'Depends on ' + dep, 'Caption', { c: 'text/muted' }); } return c; };
    selectPill(f('Region'), 'Java');
    const city = f('City', 'Region');
    const l = F(city, { name: 'Cities', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', r: 8, stroke: 'border/default', p: [4, 0] });
    for (const [n, v, on] of [['Surabaya', 'Rp 9.8B', 'On'], ['Malang', 'Rp 2.6B', 'On'], ['Jakarta', 'Rp 15.2B', 'Off'], ['Bandung', 'Rp 6.1B', 'Off'], ['Semarang', 'Rp 4.4B', 'Off']]) {
      const r = F(l, { name: n, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10] }); U(r, 'Checkbox', { Checked: on }); T(r, n, 'Body', { W: 'fill' }); T(r, v, 'Caption', { c: 'text/muted', tnum: true });
    }
    T(city, '7 cities in Java · 2 selected', 'Caption', { c: 'text/muted' });
    selectPill(f('Store', 'City'), '56 stores in Surabaya, Malang');
  });
  paneGroup(panel, 'Sync across pages', (g) => {
    const t = F(g, { name: 'Sync table', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v' });
    const hr = row(t, { g: 0, ai: 'center' }); T(hr, 'Page', 'Caption', { c: 'text/muted', W: 'fill' }); T(F(hr, { name: 'c', w: 48, h: 16, dir: 'h', jc: 'center' }), 'Sync', 'Caption', { c: 'text/muted' }); T(F(hr, { name: 'c', w: 48, h: 16, dir: 'h', jc: 'center' }), 'Show', 'Caption', { c: 'text/muted' });
    for (const [p, s, v] of [['Overview', 'On', 'On'], ['Stores', 'On', 'On'], ['Refunds', 'On', 'Off'], ['Refunds · Surabaya vs Jakarta', 'Off', 'Off']]) {
      const r = row(t, { g: 0, ai: 'center', h: 26 }); set(r, { height: 26, sizingV: 'fixed' });
      T(r, p, 'Body', { W: 'fill', trunc: true });
      U(F(r, { name: 'c', w: 48, h: 20, dir: 'h', jc: 'center', ai: 'center' }), 'Checkbox', { Checked: s }); U(F(r, { name: 'c', w: 48, h: 20, dir: 'h', jc: 'center', ai: 'center' }), 'Checkbox', { Checked: v });
    }
    T(g, 'Region, City and Date keep their values when you change page.', 'Caption', { c: 'text/muted', w: 268 });
  });
  paneGroup(panel, 'When you select on Revenue by city', (g) => {
    for (const [t, a] of [['Weekly revenue and refund rate', 1], ['Top stores', 0], ['Refund reasons', 0], ['KPI cards', 2]]) {
      const r = row(g, { g: 8, ai: 'center' }); T(r, t, 'Body', { W: 'fill', trunc: true }); K.segmented(r, ['Filter', 'Highlight', 'None'], a);
    }
  });
}

// ---------------- D16 Drill to detail in a modal ----------------
const NOV = Array.from({ length: 30 }, (_, i) => { const dow = (i) % 7; const wk = dow === 0 || dow === 6; return +(44 + ((i * 7) % 9) + (wk ? 9 : 0) + i * 0.15).toFixed(1); });
NOV[25] = 58.4;
export function dDrill() {
  const { screen: sc } = K.stateOf(dView, 'D16 Dashboards · Drill to detail, City › Store › Day');
  K.dim(sc);
  const d = K.floating(sc, { name: 'Drill to detail', w: 1040, x: 200, y: 40, p: 0, g: 0, r: 14, dialog: true });
  const hd = F(d, { name: 'Header', w: 100, h: 56, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12, 0, 20] });
  const hc = col(hd, { g: 1 }); T(hc, 'Net revenue by day · Tunjungan Plaza', 'Title/Section'); T(hc, 'Drilled from Revenue by city · Last 30 days · All channels', 'Caption', { c: 'text/muted' });
  iconBtn(hd, 'maximize-2', 'Ghost', 'sm'); iconBtn(hd, 'x', 'Ghost', 'sm');
  const bc = F(d, { name: 'Drill path', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 20], stroke: 'border/default', strokeSides: [1, 0, 1, 0], fill: 'bg/subtle' });
  iconBtn(bc, 'arrow-up', 'Ghost', 'sm');
  const crumb = (lvl, v, on) => { const f = F(bc, { name: lvl, w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, fill: on ? 'bg/surface' : null, stroke: on ? 'border/default' : null }); T(f, lvl, 'Caption', { c: 'text/muted' }); T(f, v, on ? 'Body/Medium' : 'Body', { c: on ? 'text/primary' : 'accent/lake' }); };
  crumb('City', 'Surabaya'); I(bc, 'chevron-right', 'text/muted', 12); crumb('Store', 'Tunjungan Plaza'); I(bc, 'chevron-right', 'text/muted', 12); crumb('Day', 'Thu 26 Nov', true);
  spacer(bc);
  T(bc, 'Next level', 'Caption', { c: 'text/secondary' }); selectPill(bc, 'Hour', { w: 96 });
  K.segmented(bc, ['Chart and rows', 'Rows only'], 0);
  const ch = F(d, { name: 'Chart', w: 1040, h: 210, clipC: true });
  T(ch, 'Rp 1.42B', 'Figure/Large', { x: 20, y: 14 }); T(ch, 'Net revenue in November · avg Rp 47.3M a day', 'Caption', { c: 'text/muted', x: 20, y: 46 });
  const x0 = 60, y0 = 70, w = 950, h = 110, slot = w / 30;
  for (let i = 0; i <= 2; i++) { R(ch, { x: x0, y: y0 + (h * i) / 2, w, h: 1, fill: i === 2 ? '#E6E8EC' : '#F0F1F3', name: 'Grid' }); T(ch, ['60M', '30M', '0'][i], 'Caption', { c: 'text/muted', x: 24, y: y0 + (h * i) / 2 - 7 }); }
  NOV.forEach((v, i) => {
    const bh = (v / 60) * h, sel = i === 25;
    R(ch, { x: x0 + i * slot + slot * 0.18, y: y0 + h - bh, w: slot * 0.64, h: bh, r: 3, fill: sel ? BRAND.navy : '#C9D8EE', name: 'Day ' + (i + 1) });
    if (i % 5 === 0 || sel) T(ch, sel ? '26' : String(i + 1), sel ? 'Caption/Medium' : 'Caption', { c: sel ? 'text/primary' : 'text/muted', x: x0 + i * slot + slot / 2 - 6, y: y0 + h + 6 });
  });
  const sx = x0 + 25 * slot + slot / 2;
  const tg = F(ch, { name: 'Selected day', x: sx - 70, y: y0 - 6 - 22 + 0, w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 6, fill: 'ink' });
  T(tg, 'Thu 26 Nov · Rp 58.4M · 312 orders', 'Caption', { c: 'text/inverse', tnum: true });
  const tb = F(d, { name: 'Rows', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', p: [0, 20], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  const cols = [['Order', 150], ['Time', 64], ['Product', 0], ['Qty', 48], ['Net', 112], ['Refund', 170], ['Courier', 120]];
  const line = (vals, head) => {
    const r = F(tb, { name: head ? 'Header' : vals[0], w: 100, h: head ? 32 : 30, W: 'fill', dir: 'h', ai: 'center', stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
    cols.forEach(([n, cw], i) => {
      const c = F(r, { name: n, w: cw || 100, h: 20, W: cw ? 'fixed' : 'fill', dir: 'h', ai: 'center', jc: i === 3 || i === 4 ? 'max' : 'min', p: [0, 8] });
      const v = vals[i];
      if (head) T(c, v, 'Caption', { c: 'text/muted' });
      else T(c, v, i === 0 ? 'Mono' : 'Body', { tnum: i >= 3 && i <= 4, c: i === 5 && v !== '—' ? 'status/danger' : i === 5 ? 'text/muted' : 'text/primary', trunc: true, W: cw ? undefined : 'fill' });
    });
  };
  line(cols.map((c) => c[0]), true);
  for (const r of [['TP-261126-0418', '10:42', 'Kopi Gayo 250 g', '2', 'Rp 178,000', '—', 'Kilat Express'], ['TP-261126-0431', '10:58', 'Beras Pandan Wangi 5 kg', '1', 'Rp 92,500', '—', 'Store pickup'],
    ['TP-261126-0466', '11:37', 'Minyak Goreng 2 L', '3', 'Rp 111,000', 'Damaged in delivery', 'Kilat Express'], ['TP-261126-0502', '12:15', 'Susu UHT 1 L, pack of 12', '1', 'Rp 204,000', '—', 'Kilat Express'],
    ['TP-261126-0517', '12:31', 'Kopi Gayo 250 g', '4', 'Rp 356,000', '—', 'Store pickup'], ['TP-261126-0548', '13:06', 'Teh Celup Melati, 50 bags', '2', 'Rp 38,000', 'Wrong item', 'Lintas Kurir'],
    ['TP-261126-0583', '13:49', 'Gula Pasir 1 kg', '6', 'Rp 105,000', '—', 'Store pickup'], ['TP-261126-0611', '14:20', 'Sabun Cair 900 ml', '2', 'Rp 64,000', '—', 'Lintas Kurir']]) line(r);
  const ft = F(d, { name: 'Footer', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 16, 0, 20], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  I(ft, 'shield-check', 'status/success', 13); T(ft, '8 of 312 orders on Thu 26 Nov · your role’s row filter applies', 'Caption', { c: 'text/muted', W: 'fill' });
  btn(ft, ['Show 50 more', 'Ghost', null, 'sm']); btn(ft, ['Export CSV', 'Secondary', 'download', 'sm']); btn(ft, ['Export Excel', 'Secondary', 'download', 'sm']);
}

// ---------------- D17 Bookmarks, selection groups and a toggle button ----------------
function toggleButton(pg, x, y, active) {
  const b = F(pg, { name: 'Button · Revenue / Refunds', x, y, w: 40, h: 28, W: 'hug', dir: 'h', ai: 'center', g: 2, p: 2, r: 8, fill: BRAND.navy2 });
  for (const [l, ic] of [['Revenue', 'wallet'], ['Refunds', 'rotate-ccw']]) {
    const on = l === active, s = F(b, { name: l, w: 40, h: 24, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 10], r: 6, fill: on ? '#FFFFFF' : null });
    I(s, ic, on ? 'accent/lake' : 'text/inverse', 12); T(s, l, 'Caption/Medium', { c: on ? BRAND.navy : BRAND.navyText });
  }
  return b;
}
function selectionPane(mid) {
  const p = F(mid, { name: 'Selection and bookmarks', w: 248, h: 100, H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [0, 1, 0, 0], fill: 'bg/surface' });
  const h = F(p, { name: 'Head', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 14] }); T(h, 'Bookmarks', 'Body/Medium', { W: 'fill' }); iconBtn(h, 'bookmark-plus', 'Ghost', 'sm');
  const bl = F(p, { name: 'Bookmarks', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1, p: [0, 6, 8, 6] });
  for (const [t, d, on] of [['Revenue view', 'Overview · all filters', true], ['Refund view', 'Overview · Refunds group shown'], ['Surabaya focus', 'City = Surabaya, Malang']]) {
    const r = F(bl, { name: t, w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 6, 0, 8], r: 6, fill: on ? 'bg/selected' : null });
    I(r, 'bookmark', on ? 'accent/lake' : 'text/muted', 13); const c = col(r, { g: 0 }); T(c, t, on ? 'Body/Medium' : 'Body', { W: 'fill', trunc: true }); T(c, d, 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
    if (on) iconBtn(r, 'ellipsis', 'Ghost', 'sm');
  }
  const opt = F(p, { name: 'Bookmark captures', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 14], wrap: true });
  for (const [l, on] of [['Data', 'On'], ['Display', 'On'], ['Page', 'On']]) { const c = F(opt, { name: l, w: 40, h: 20, W: 'hug', dir: 'h', g: 5, ai: 'center' }); U(c, 'Checkbox', { Checked: on }); T(c, l, 'Caption', { c: 'text/secondary' }); }
  const h2 = F(p, { name: 'Head', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 14], stroke: 'border/default', strokeSides: [1, 0, 0, 0] }); T(h2, 'Selection', 'Body/Medium', { W: 'fill' }); iconBtn(h2, 'eye', 'Ghost', 'sm'); iconBtn(h2, 'eye-off', 'Ghost', 'sm');
  const l = F(p, { name: 'Layers', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1, p: [0, 6] });
  const item = (t, ic, o = {}) => {
    const r = F(l, { name: t, w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, o.child ? 26 : 6], r: 6, fill: o.sel ? 'bg/selected' : null });
    if (!o.child) I(r, o.group ? 'chevron-down' : 'grip-vertical', 'text/muted', 12);
    I(r, ic, o.sel ? 'accent/lake' : 'text/muted', 13); T(r, t, o.group || o.sel ? 'Body/Medium' : 'Body', { c: o.hidden ? 'text/disabled' : 'text/primary', W: 'fill', trunc: true });
    I(r, o.hidden ? 'eye-off' : 'eye', o.hidden ? 'text/disabled' : 'text/muted', 12);
  };
  item('Button · Revenue / Refunds', 'mouse-pointer-click', { sel: true });
  item('Revenue group', 'folder', { group: true }); item('Weekly revenue and refund rate', 'chart-spline', { child: true }); item('Revenue by city', 'map', { child: true });
  item('Refunds group', 'folder', { group: true, hidden: true }); item('Refund rate by week', 'chart-line', { child: true, hidden: true }); item('Reasons by city', 'chart-bar', { child: true, hidden: true });
  item('KPI cards', 'folder', { group: true }); item('Header shape', 'square');
  spacer(p, 'v');
  T(F(p, { name: 'Note', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', p: [0, 14], stroke: 'border/default', strokeSides: [1, 0, 0, 0] }), 'A bookmark saves which groups are shown.', 'Caption', { c: 'text/muted' });
}
export function dBookmarks() {
  const { panel, pg } = editorScreen('D17 Dashboards · Bookmarks, show and hide groups, toggle button', { rightW: 288, left: selectionPane, px: -10, py: 12 });
  toggleButton(pg, 380, 22, 'Revenue');
  selectBox(pg, 380, 22, 176, 28, { handles: true });
  const tt = F(pg, { name: 'Action tooltip', x: 380, y: 58, w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 5, fill: 'accent/lake' });
  I(tt, 'bookmark', 'text/inverse', 11); T(tt, 'Refunds → Refund view', 'Caption', { c: 'text/inverse' });
  paneTitle(panel, 'mouse-pointer-click', 'Button · Revenue / Refunds', 'Two states · switches bookmarks');
  paneGroup(panel, 'Action', (g) => {
    labelled(g, 'Type', (c) => selectPill(c, 'Bookmark', { icon: 'bookmark' }));
    const r = row(g, { g: 8 }); labelled(r, 'Revenue', (c) => selectPill(c, 'Revenue view')); labelled(r, 'Refunds', (c) => selectPill(c, 'Refund view'));
    K.field(g, 'Tooltip', 'Switch between revenue and refunds');
  });
  paneGroup(panel, 'State', (g) => {
    K.segmented(g, ['Default', 'Hover', 'Pressed', 'Selected'], 3);
    const r = row(g, { g: 8 }); swatch(r, 'Fill', '#FFFFFF'); swatch(r, 'Text', BRAND.navy);
  });
  paneGroup(panel, 'Button style', (g) => { const r = row(g, { g: 8 }); swatch(r, 'Track', BRAND.navy2); numField(r, 'Corner radius', '8', 'px'); });
  paneGroup(panel, 'Alt text');
  const n = F(panel, { name: 'Hint', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', p: [0, 14] });
  T(n, 'In view mode a click runs the action. While editing, hold Ctrl and click.', 'Caption', { c: 'text/muted', w: 256 });
}

// ---------------- D18 Tooltip page and a what-if parameter ----------------
export function dTooltipParam() {
  const { panel, pg } = editorScreen('D18 Dashboards · Tooltip page and what-if parameter', { rightW: 300, px: -280, py: 10, noGrid: true });
  // What-if card placed over the Refund reasons area.
  const w = vis(pg, { name: 'What-if · Cut refunds', title: 'What if we cut refunds?', sub: 'Parameter refund_cut · 0 to 50 %', x: 384, y: 496, w: 356, h: 129 });
  R(w, { x: 14, y: 66, w: 200, h: 4, r: 2, fill: '#E6E8EC', name: 'Track' }); R(w, { x: 14, y: 66, w: 80, h: 4, r: 2, fill: BRAND.accent, name: 'Fill' });
  R(w, { type: 'ellipse', x: 86, y: 60, w: 16, h: 16, fill: '#FFFFFF', stroke: BRAND.accent, sw: 2, name: 'Thumb' });
  T(w, '20 %', 'Body/Medium', { x: 226, y: 59, tnum: true });
  ['0', '25', '50 %'].forEach((l, i) => T(w, l, 'Caption', { c: 'text/muted', x: 14 + i * 96, y: 78 }));
  T(w, 'Net revenue would be', 'Caption', { c: 'text/muted', x: 14, y: 100 }); T(w, 'Rp 48.6B', 'Body/Medium', { x: 140, y: 98, tnum: true }); T(w, '+Rp 0.41B', 'Caption/Medium', { c: 'status/success', x: 206, y: 100, tnum: true });
  // Hovering week 47 on the combo chart opens the tooltip page.
  V(pg, CURSOR(1018, 300), { fill: '#18181B', stroke: '#FFFFFF', sw: 1.4, name: 'Pointer' });
  R(pg, { x: 576 + 44 + 10 * (458 / 12), y: 266, w: 458 / 12, h: 178, fill: '#1A66CC14', name: 'Hover band' });
  const tp = F(pg, { name: 'Tooltip page · Week detail', x: 730, y: 230, w: 270, h: 100, H: 'hug', dir: 'v', g: 8, p: [12, 14], r: 12, fill: 'bg/surface', stroke: 'border/default', effects: [{ type: 'dropShadow', color: '#18181B29', offset: [0, 12], radius: 32 }] });
  const th = row(tp, { ai: 'center', g: 6 }); T(th, 'Week 47 · All Java', 'Body/Medium', { W: 'fill' }); U(th, 'Badge', { Tone: 'Danger', Label: 'Refunds up' });
  const kk = row(tp, { g: 16 }); for (const [k, v] of [['Revenue', 'Rp 13.6B'], ['Refund rate', '3.9%'], ['With 20 % cut', '3.1%']]) { const c = col(kk, { g: 0, W: 'hug' }); T(c, k, 'Caption', { c: 'text/muted' }); T(c, v, 'Figure/Small'); }
  const bars = F(tp, { name: 'Top cities', w: 242, h: 60, H: 'hug', dir: 'v', g: 4 });
  for (const [n, v] of [['Jakarta', 0.9], ['Surabaya', 0.62], ['Bandung', 0.38]]) { const r = row(bars, { g: 8, ai: 'center' }); T(F(r, { name: 'n', w: 64, h: 16, dir: 'h' }), n, 'Caption', { c: 'text/secondary' }); R(r, { w: Math.round(150 * v), h: 8, r: 4, fill: n === 'Surabaya' ? BRAND.navy : '#C9D8EE', name: 'Bar' }); }
  T(tp, 'Tooltip page “Week detail” · hold Ctrl to pin it', 'Caption', { c: 'text/muted' });
  paneTitle(panel, 'variable', 'Parameters and tooltips', 'Used by 3 visuals on this page');
  paneGroup(panel, 'What-if · refund_cut', (g) => {
    const r = row(g, { g: 8 }); numField(r, 'Min', '0', '%'); numField(r, 'Max', '50', '%'); numField(r, 'Step', '5', '%');
    const r2 = row(g, { g: 8 }); numField(r2, 'Default', '0', '%'); labelled(r2, 'Control', (c) => selectPill(c, 'Slider'));
    const f = F(g, { name: 'Formula', w: 100, h: 50, W: 'fill', H: 'hug', dir: 'v', g: 2, p: [8, 10], r: 8, fill: 'bg/subtle', stroke: 'border/default' });
    T(f, 'projected_net_revenue =', 'Mono', { c: 'text/secondary' }); T(f, '  net_revenue + refunds * refund_cut', 'Mono');
  });
  paneGroup(panel, 'Field parameter · breakdown', (g) => {
    T(g, 'Lets viewers switch what the combo chart is split by.', 'Caption', { c: 'text/muted', w: 266 });
    for (const [f, l] of [['city', 'City'], ['store_name', 'Store'], ['channel', 'Channel']]) { const r = row(g, { g: 8, ai: 'center' }); I(r, 'grip-vertical', 'text/disabled', 12); T(r, f, 'Mono', { W: 'fill' }); T(r, l, 'Caption', { c: 'text/muted' }); }
  });
  paneGroup(panel, 'Tooltip pages', (g) => {
    for (const [t, d, on] of [['Week detail', '270 × 160 · Weekly revenue, Revenue by city', true], ['Store card', '240 × 140 · Top stores']]) {
      const r = F(g, { name: t, w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 8, stroke: on ? 'accent/lake' : 'border/default' });
      I(r, 'message-square', on ? 'accent/lake' : 'text/muted', 13); const c = col(r, { g: 0 }); T(c, t, 'Body/Medium'); T(c, d, 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
    }
    btn(g, ['New tooltip page', 'Ghost', 'plus', 'sm']);
  });
}

// ---------------- D10b Version history ----------------
export function dHistory() {
  const { screen: sc } = K.stateOf(dEdit, 'D10b Dashboards · Version history');
  K.drawer(sc, { title: 'Version history', eyebrow: TITLE, w: 420, footer: [['Restore this version', 'Secondary', 'rotate-ccw']], body: (b) => {
    K.segmented(b, ['All', 'Published', 'By Astro'], 0);
    const l = col(b, { g: 0 });
    const ev = (o) => {
      const r = F(l, { name: o.t, w: 100, h: 50, W: 'fill', H: 'hug', dir: 'h', g: 10, p: [10, 10], r: 8, fill: o.sel ? 'bg/selected' : null });
      if (o.astro) { const m = F(r, { name: 'Astro', w: 20, h: 20, r: 10, fill: 'accent/lake', dir: 'h', ai: 'center', jc: 'center' }); I(m, 'sparkle', 'text/inverse', 11); }
      else U(r, 'Avatar', { Size: '20', Tone: o.tone || 'Lake', Initials: o.who });
      const c = col(r, { g: 3 }); const tr = row(c, { g: 6, ai: 'center' }); T(tr, o.t, 'Body/Medium', { W: 'fill' }); if (o.badge) U(tr, 'Badge', { Tone: o.badge[0], Label: o.badge[1] });
      T(c, o.d, 'Caption', { c: 'text/secondary', w: 320 }); T(c, o.meta, 'Caption', { c: 'text/muted' });
    };
    ev({ t: 'Current draft', d: 'Moved the combo chart. Shadow off.', meta: 'Dwicky F. · 12 s ago', who: 'DF', badge: ['Warning', 'Current'], sel: true });
    ev({ t: 'Proposed by Astro · accepted', d: 'Added page “Refunds · Surabaya vs Jakarta” with 5 visuals. Approved by Dwicky F.', meta: 'Astro · 12 min ago', astro: true });
    ev({ t: 'Proposed by Astro · undone', d: 'Recoloured the map bubbles by refund rate. Undone by Sara M.', meta: 'Astro · 40 min ago', astro: true });
    ev({ t: 'Calculated field added', d: 'avg_basket_members', meta: 'Sara M. · 1 h ago', who: 'SM', tone: 'Green' });
    ev({ t: 'Version 14', d: 'Published. Shared with 3 people and 2 roles.', meta: 'Dwicky F. · Nov 28, 16:02', who: 'DF', badge: ['Success', 'Published'] });
    ev({ t: 'Version 13', d: 'Added the Promo of the week image', meta: 'Priya R. · Nov 27', who: 'PR', tone: 'Rose' });
  } });
}

LIST.push('dHome', 'dHomeNoFav', 'dView', 'dEdit', 'dBuild', 'dCalc', 'dCalcPrompt', 'dAstroPrompt', 'dAstroThinking', 'dAstroApply', 'dVisualMenu', 'dPublish', 'dHistory',
  'dShare', 'dShapes', 'dShapeFormat', 'dShapeDrag', 'dShapeMenu', 'dShapeLayers', 'dConnector', 'dStyle', 'dFilters', 'dDrill', 'dBookmarks', 'dTooltipParam');
