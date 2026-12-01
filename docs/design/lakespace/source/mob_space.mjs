// LakeSpace on tablet and phone. Owned by one worker.
// Compact (phone) uses its own type step for legibility: Page 20/26, Section 16/22, Body 14/20, Caption 12/16,
// Figure 22/28 tabular, Mono 12/18. Medium (tablet) and up keep the desktop dense scale; touch targets stay 44 px
// on any touch screen, because touch sizing follows the pointer, not the width.
import * as M from './mkit.mjs';
import * as K from './kit.mjs';
import { F, T, I, U, R, C, cmd, ref, hex, VAR } from './lib.mjs';
export const LIST = [];

// ---------- board rows (mirrors mkit's placement so the spec board can sit under the last row) ----------
let RY = 0, RH = 0;
export function resetRows() { RY = 0; RH = 0; }
function row(title, note) { if (RH) RY += RH + 120; RH = 0; RY += 72; M.boardRow(title, note); }
const ph = (name, o) => { RH = Math.max(RH, M.PHONE.h); return M.phone(name, o); };
const tb = (name, o) => { RH = Math.max(RH, M.TABLET.h); return M.tablet(name, o); };

// ---------- compact type ----------
const MS = { page: [20, 26, 'Medium'], h: [16, 22, 'Medium'], body: [14, 20, 'Regular'], bodyM: [14, 20, 'Medium'], cap: [12, 16, 'Regular'], capM: [12, 16, 'Medium'],
  fig: [22, 28, 'Medium', 'Geist', true], mono: [12, 18, 'Regular', 'Geist Mono'] };
function mt(parent, text, k = 'body', o = {}) {
  const [size, lh, fs, fam = 'Geist', tn] = MS[k];
  const c = o.c || 'text/primary';
  const props = { fontFamily: fam, fontStyle: fs, fontSize: size, lineHeight: lh, letterSpacing: k === 'page' ? -0.3 : 0, fills: [hex(c)] };
  if (o.align) props.textAlign = o.align;
  if (o.W) props.sizingH = o.W;
  if (o.absolute) props.absolute = true;
  const p = { type: 'text', text: String(text), name: o.name || 'text', parent: ref(parent), props, select: false };
  if (o.w) p.width = o.w;
  if (o.x !== undefined) { p.x = o.x; p.y = o.y; }
  const as = cmd('node.create', p);
  if (tn || o.tnum) cmd('node.set', { ids: [ref(as)], props: { features: { tnum: true } } });
  if (VAR[c]) cmd('variable.bind', { ids: [ref(as)], field: 'fill', variable: ref(VAR[c]) });
  if (o.trunc) cmd('node.set', { ids: [ref(as)], props: { textAutoResize: 'truncate', maxLines: 1, height: lh, sizingH: o.W || 'fill' } });
  return as;
}

// ---------- layout bits ----------
const box = (p, o = {}) => F(p, { name: o.name || 'Group', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', ...o });
const hrow = (p, o = {}) => F(p, { name: o.name || 'Row', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'h', ai: 'center', ...o });
const fill = (p) => F(p, { name: 'spacer', w: 1, h: 1, W: 'fill' });

/** Large title used at the root of each tab (no app bar). */
function largeHeader(c, title, sub, actions = []) {
  const r = hrow(c, { name: 'Large title', g: 4, p: [4, 0, 4, 0] });
  const t = box(r, { name: 'Title', g: 2, W: 'fill' });
  mt(t, title, 'page'); if (sub) mt(t, sub, 'cap', { c: 'text/muted' });
  for (const a of actions) M.tapIcon(r, a, { label: a });
  return r;
}
/** Collapsed title bar after scrolling: title centred, hairline. */
function compactBar(c, title) {
  const r = F(c, { name: 'Collapsed title', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', jc: 'center', stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  mt(r, title, 'bodyM');
}
function card(p, title, o = {}) {
  const c = box(p, { name: 'Card · ' + title, fill: 'bg/surface', stroke: 'border/default', r: 12, p: [0, 14, 14, 14], g: 8, W: o.w ? 'fixed' : 'fill', w: o.w || 100 });
  const h = F(c, { name: 'Card header', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  const tt = box(h, { name: 'Title', g: 0, W: 'fill' }); mt(tt, title, 'bodyM'); if (o.sub) mt(tt, o.sub, 'cap', { c: 'text/muted', trunc: true });
  if (o.right) o.right(h);
  else if (o.link) { const l = F(h, { name: 'Link · ' + o.link, w: 40, h: 44, W: 'hug', dir: 'h', ai: 'center', p: [0, 2] }); mt(l, o.link, 'capM', { c: 'accent/lake' }); }
  return c;
}
function kpi(p, label, value, delta, tone, note) {
  const t = box(p, { name: 'KPI · ' + label, W: 'fill', stroke: 'border/default', r: 12, p: 12, g: 4 });
  mt(t, label, 'cap', { c: 'text/muted', trunc: true });
  mt(t, value, 'fig');
  const d = hrow(t, { g: 6 });
  if (delta) mt(d, delta, 'capM', { c: tone || 'status/success' });
  if (note) mt(d, note, 'cap', { c: 'text/muted', W: 'fill', trunc: true });
  return t;
}
function grid2(p, items, fn) {
  const g = box(p, { name: 'Grid · 2 columns', g: 8 });
  for (let i = 0; i < items.length; i += 2) { const r = hrow(g, { g: 8, ai: 'min' }); fn(r, items[i]); if (items[i + 1]) fn(r, items[i + 1]); }
  return g;
}
/** Touch list row, 56 high, compact type. */
function mrow(p, o) {
  const r = F(p, { name: 'Row · ' + o.title, w: 100, h: o.h || 56, W: 'fill', dir: 'h', ai: 'center', g: 12, p: o.p || [0, 4], fill: o.sel ? 'bg/selected' : null, r: o.sel ? 10 : 0,
    stroke: o.last || o.sel ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
  if (o.tile) U(r, 'Icon tile', { Tone: o.tile[0], Size: '32', Icon: o.tile[1] });
  if (o.icon) I(r, o.icon, o.ic || 'text/secondary', 20);
  if (o.avatar) U(r, 'Avatar', { Size: '32', Tone: o.avatar[1], Initials: o.avatar[0] });
  const t = box(r, { name: 'Text', g: 1, W: 'fill' });
  mt(t, o.title, o.mono ? 'mono' : 'bodyM', { trunc: true, c: o.tc });
  if (o.sub) mt(t, o.sub, 'cap', { c: 'text/muted', trunc: true });
  if (o.value) mt(r, o.value, o.valueK || 'body', { c: o.vc || 'text/secondary', tnum: true });
  if (o.badge) U(r, 'Badge', { Tone: o.badge[0], Label: o.badge[1] });
  if (o.right) o.right(r);
  if (o.chevron) I(r, o.chevron === true ? 'chevron-right' : o.chevron, 'text/muted', 16);
  return r;
}
function sectionLabel(p, label, count) {
  const r = hrow(p, { g: 6, p: [8, 0, 0, 0] }); mt(r, label, 'capM', { c: 'text/muted' }); if (count !== undefined) mt(r, String(count), 'cap', { c: 'text/muted' });
}
/** Underlined tabs in a contained scroller: the cut-off last tab shows there is more. */
function scrollTabs(p, tabs, active) {
  const s = F(p, { name: 'Tabs · scroll', w: 100, h: 44, W: 'fill', dir: 'h', clipC: true, stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  for (const t of tabs) {
    const [label, n] = Array.isArray(t) ? t : [t];
    const on = label === active;
    const it = F(s, { name: 'Tab · ' + label, w: 60, h: 44, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 12], stroke: on ? 'accent/lake' : null, sw: 2, strokeSides: [0, 0, 2, 0] });
    mt(it, label, on ? 'bodyM' : 'body', { c: on ? 'text/primary' : 'text/secondary' });
    if (n !== undefined) mt(it, String(n), 'cap', { c: 'text/muted' });
  }
  return s;
}
function segmented(p, items, active, o = {}) {
  const s = F(p, { name: 'Segmented', w: o.w || 100, h: 44, W: o.w ? 'fixed' : 'fill', dir: 'h', p: 3, g: 2, r: 10, fill: 'bg/muted' });
  for (const it of items) {
    const on = it === active;
    const b = F(s, { name: 'Segment · ' + it, w: 60, h: 38, W: 'fill', dir: 'h', ai: 'center', jc: 'center', r: 8, fill: on ? 'bg/surface' : null, stroke: on ? 'border/default' : null });
    mt(b, it, on ? 'bodyM' : 'body', { c: on ? 'text/primary' : 'text/secondary' });
  }
  return s;
}
function searchField(p, placeholder) {
  const s = F(p, { name: 'Search', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12], r: 10, fill: 'bg/surface', stroke: 'border/strong' });
  I(s, 'search', 'text/muted', 18); mt(s, placeholder, 'body', { c: 'text/muted', W: 'fill', trunc: true });
  return s;
}
function pill(p, text, o = {}) {
  const b = F(p, { name: 'Pill · ' + text, w: 40, h: o.h || 24, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 8], r: 6, fill: o.fill || 'bg/muted', stroke: o.stroke || null });
  if (o.icon) I(b, o.icon, o.c || 'text/secondary', 14);
  mt(b, text, o.k || 'cap', { c: o.c || 'text/secondary', tnum: true });
  return b;
}
function callout(p, tone, text) {
  const map = { warning: ['status/warning-bg', 'status/warning', 'triangle-alert'], success: ['status/success-bg', 'status/success', 'circle-check'], info: ['status/info-bg', 'status/info', 'circle-alert'], danger: ['status/danger-bg', 'status/danger', 'circle-x'] }[tone];
  const c = hrow(p, { name: 'Callout · ' + tone, g: 10, p: 12, r: 10, fill: map[0], ai: 'min' });
  I(c, map[2], map[1], 18); mt(c, text, 'body', { W: 'fill' });
  return c;
}

// ---------- SQL ----------
const KW = new Set(['SELECT', 'FROM', 'JOIN', 'ON', 'WHERE', 'AND', 'GROUP', 'BY', 'ORDER', 'AS', 'DESC', 'SUM', 'COUNT', 'AVG', 'MIN', 'INSERT', 'INTO', 'LIMIT']);
const SQL = [
  [1, '-- Net revenue by region, last quarter'], [2, 'SELECT r.region_name,'], [3, '       COUNT(o.order_id) AS orders,'], [4, '       SUM(o.amount) AS revenue,'],
  [5, '       AVG(o.amount) AS avg_order,'], [6, '       MIN(o.order_date) AS first_order'], [7, 'FROM sales_db.orders o'], [8, 'JOIN sales_db.regions r'], [null, '  ON r.region_id = o.region_id'],
  [9, "WHERE o.order_date >= '2026-07-01'"], [10, "  AND o.order_date < '2026-10-01'"], [11, 'GROUP BY r.region_name'], [12, 'ORDER BY revenue DESC;']];
function codeLine(parent, text, desk) {
  const line = F(parent, { name: 'Code', w: 100, h: 18, W: 'hug', dir: 'h' });
  const put = (s, c) => (desk ? T(line, s, 'Mono', { c }) : mt(line, s, 'mono', { c }));
  if (text.trim().startsWith('--')) { put(text, 'code/comment'); return; }
  // Whitespace travels with the token after it: a node of only spaces collapses to nothing.
  const segs = [];
  const re = /('[^']*')|\b([A-Z]+)\b|\b(\d+)\b/g;
  let last = 0, m;
  const push = (str, c) => { if (!str) return; const prev = segs[segs.length - 1]; if (prev && !prev[0].trim()) { prev[0] += str; prev[1] = c; } else segs.push([str, c]); };
  while ((m = re.exec(text))) {
    push(text.slice(last, m.index), 'text/primary');
    push(m[0], m[1] ? 'code/string' : m[2] && KW.has(m[2]) ? 'code/keyword' : m[3] ? 'code/number' : 'text/primary');
    last = re.lastIndex;
  }
  push(text.slice(last), 'text/primary');
  // merge neighbours of the same colour
  const out = [];
  for (const sg of segs) { const pv = out[out.length - 1]; if (pv && pv[1] === sg[1]) pv[0] += sg[0]; else out.push([...sg]); }
  // trailing spaces are dropped at a node's end too, so they move to the start of the next node
  for (let i = 0; i < out.length - 1; i++) { const t = out[i][0].match(/\s+$/); if (t) { out[i][0] = out[i][0].slice(0, -t[0].length); out[i + 1][0] = t[0] + out[i + 1][0]; } }
  for (const [str, c] of out) put(str, c);
}
/** Code with a line-number gutter. Long lines are shown soft-wrapped (gutter left empty), never scrolled sideways. */
function codeView(p, lines, o = {}) {
  const v = box(p, { name: 'Code view', fill: o.bg || 'bg/subtle', r: o.r ?? 10, p: [10, 12, 10, 0], g: 0, H: o.H || 'hug', h: o.h || 10, clipC: true });
  let prev = 0;
  for (const [n, text] of lines) {
    const ln = n ?? prev; prev = ln;
    const hl = o.hl && ln >= o.hl[0] && ln <= o.hl[1];
    const r = F(v, { name: 'Line ' + (n ?? '↳'), w: 100, h: o.desk ? 18 : 20, W: 'fill', dir: 'h', ai: 'center', g: 10, fill: hl ? 'accent/lake-subtle' : null });
    const g = F(r, { name: 'Gutter', w: 32, h: 18, dir: 'h', jc: 'max' });
    if (o.desk) T(g, n === null ? '' : String(n), 'Mono', { c: 'text/disabled' }); else mt(g, n === null ? '' : String(n), 'mono', { c: 'text/disabled' });
    codeLine(r, text, o.desk);
  }
  return v;
}

// ======================================================================
// Row 1 · Home
// ======================================================================
const KPIS = [['Queries today', '12,480', '+8.2%', 'status/success', 'vs yesterday'], ['Rows scanned', '4.2B', '+3.1%', 'status/success', 'last 24 h'],
  ['Failed tasks', '3', '2 fewer', 'status/success', 'since 06:00'], ['AI tokens', '1.84M', '+12%', 'status/success', 'this week']];
const PINNED = [['lake', 'file-code', 'orders_by_region.sql', 'Workspace · edited 2 h ago'], ['teal', 'layout-dashboard', 'Regional sales', 'Dashboard · 14 widgets'],
  ['amber', 'brain-circuit', 'Revenue Analyst', 'Agent · 1,204 questions'], ['green', 'layers', 'sales_analytics', 'Semantic view · 22 metrics']];
const VOLUME = [[120, 90, 70, 60, 80, 220, 540, 880, 1020, 980, 1100, 1180, 1050, 990], [140, 100, 80, 70, 90, 260, 610, 940, 1160, 1090, 1240, 1310, 1190, 1120]];

export function mHome() {
  row('Home: the same page at four widths', 'Compact (phone) stacks everything in one column under a large title, with the bottom tab bar. Medium (tablet) uses the rail and two columns. Expanded (1024–1279) is screen S2, with the sidebar collapsed to a rail and inspectors as drawers. Wide (1280 and up) is screen 01.');
  const { content: c } = ph('P1 Phone · Home', { noAppBar: true, tab: 'Home' });
  largeHeader(c, 'Home', 'Good morning, Dwicky · ANALYST', ['search', 'bell']);
  grid2(c, KPIS, (r, k) => kpi(r, ...k));
  const q = card(c, 'Query volume', { sub: 'Queries per hour, today vs last week' });
  K.legend(q, [['Today', C['chart/1']], ['Last week', C['chart/7']]]);
  K.lineChart(q, [{ data: VOLUME[0], color: C['chart/7'] }, { data: VOLUME[1], color: C['chart/1'] }], { w: 326, h: 104, labels: ['00:00', '06:00', '12:00'] });
  const pn = card(c, 'Pinned', { right: (h) => M.tapIcon(h, 'plus', { label: 'Add pin' }) });
  PINNED.forEach(([tone, ic, n, d], i) => mrow(pn, { tile: [tone, ic], title: n, sub: d, chevron: true, last: i === 3 }));

  const { content: c2 } = ph('P1b Phone · Home, scrolled', { noAppBar: true, tab: 'Home', p: [0, 16, 16, 16] });
  compactBar(c2, 'Home');
  const rw = card(c2, 'Recent work', { link: 'View all' });
  scrollTabs(rw, ['All', 'Queries', 'Notebooks', 'Dashboards', 'Agents'], 'All');
  for (const [ic, n, d, t, last] of [['file-code', 'orders_by_region.sql', 'SQL · Shared / Sales', '2 h ago'], ['notebook-pen', 'churn_features.ipynb', 'Notebook · Personal / ML', 'Yesterday'], ['layout-dashboard', 'Regional sales', 'Dashboard · Studio', 'Nov 28'], ['file-code', 'margin_by_plan.sql', 'SQL · Shared / Sales', 'Nov 27', true]])
    mrow(rw, { icon: ic, title: n, sub: d, value: t, valueK: 'cap', vc: 'text/muted', last });
  const ac = card(c2, 'Activity', { link: 'View audit' });
  for (const [av, tone, n, d, last] of [['SM', 'Green', 'Sara granted FINANCE to maya', '12 min ago'], ['PR', 'Rose', 'Priya trained churn_model v4', '1 h ago'], ['NS', 'Slate', 'daily_revenue_rollup finished', '06:01'], ['JA', 'Amber', 'Jon added a mask on email', 'Yesterday', true]])
    mrow(ac, { avatar: [av, tone], title: n, sub: d, last });

  const t = tb('T1 Tablet · Home', { title: 'Home', crumbs: ['LakeSpace'], active: 'Home' });
  const hd = K.row(t.content, { ai: 'center', g: 8 });
  const ht = K.col(hd, { g: 2 }); T(ht, 'Good morning, Dwicky', 'Title/Page'); T(ht, 'Here is what changed in your data since yesterday.', 'Caption', { c: 'text/muted' });
  M.tapBtn(hd, 'Customize', { icon: 'sliders-horizontal' }); M.tapBtn(hd, 'New query', { kind: 'primary', icon: 'plus' });
  const kr = K.row(t.content, { g: 10 });
  for (const [l, v, d, tone, n] of KPIS) { const k = F(kr, { name: 'KPI · ' + l, w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', g: 4, p: 12, r: 12, stroke: 'border/default' });
    T(k, l, 'Caption', { c: 'text/muted' }); T(k, v, 'Figure/Large'); const dd = K.row(k, { g: 6 }); T(dd, d, 'Caption/Medium', { c: tone }); T(dd, n, 'Caption', { c: 'text/muted' }); }
  const r2 = K.row(t.content, { g: 12, ai: 'min' });
  const ch = tcard(r2, 'Query volume', 'Queries per hour, today vs last week');
  K.legend(ch, [['Today', C['chart/1']], ['Last week', C['chart/7']]]);
  K.lineChart(ch, [{ data: VOLUME[0], color: C['chart/7'] }, { data: VOLUME[1], color: C['chart/1'] }], { w: 378, h: 150, labels: ['00:00', '04:00', '08:00', '12:00'] });
  const pp = tcard(r2, 'Pinned', null, { w: 276 });
  for (const [tone, ic, n, d] of PINNED) trow(pp, { tile: [tone, ic], title: n, sub: d });
  const r3 = K.row(t.content, { g: 12, ai: 'min' });
  const rc = tcard(r3, 'Recent work', null);
  ttable(rc, [['Name', null], ['Type', 80], ['Edited', 70]], [['orders_by_region.sql', 'SQL', '2 h ago'], ['churn_features.ipynb', 'Notebook', 'Yesterday'], ['Regional sales', 'Dashboard', 'Nov 28'], ['margin_by_plan.sql', 'SQL', 'Nov 27']]);
  const at = tcard(r3, 'Activity', null, { w: 276 });
  for (const [av, tone, n, d] of [['SM', 'Green', 'Sara granted FINANCE to maya', '12 min ago'], ['PR', 'Rose', 'Priya trained churn_model v4', '1 h ago'], ['NS', 'Slate', 'daily_revenue_rollup finished', '06:01']]) trow(at, { avatar: [av, tone], title: n, sub: d });
  const r4 = K.row(t.content, { g: 12, ai: 'min' });
  const tk = tcard(r4, 'Tasks today', '14 runs · 3 failed');
  ttable(tk, [['Task', null], ['Schedule', 92], ['Last run', 56], ['Status', 72]], [['daily_revenue_rollup', 'Daily 06:00', '06:01', 'Succeeded'], ['refresh_mv_weekly', 'Hourly', '09:00', 'Succeeded'], ['load_crm_orders', 'Every 15 min', '09:30', 'Failed'], ['score_churn_model', 'Daily 07:00', '07:04', 'Succeeded']]);
  const fr = tcard(r4, 'Freshness', 'Minutes since the last write', { w: 276 });
  for (const [n, v, b] of [['orders', '2 min', ['Success', 'Fresh']], ['customers', '64 min', ['Warning', 'Late']], ['regions', '58 days', ['Neutral', 'Static']]]) trow(fr, { icon: 'table', title: n, value: v, badge: b });
}
// tablet (desktop type) helpers
function tcard(p, title, desc, o = {}) {
  const c = F(p, { name: 'Card · ' + title, w: o.w || 100, h: 10, W: o.w ? 'fixed' : 'fill', H: 'hug', dir: 'v', g: 8, p: [12, 14, 14, 14], r: 12, stroke: 'border/default', fill: 'bg/surface' });
  const h = K.col(c, { g: 2 }); T(h, title, 'Title/Section'); if (desc) T(h, desc, 'Caption', { c: 'text/muted' });
  return c;
}
function trow(p, o) {
  const r = F(p, { name: 'Row · ' + o.title, w: 100, h: o.h || 48, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 6], r: 8, fill: o.sel ? 'bg/selected' : null });
  if (o.tile) U(r, 'Icon tile', { Tone: o.tile[0], Size: '28', Icon: o.tile[1] });
  if (o.icon) I(r, o.icon, o.ic || 'text/secondary', 16);
  if (o.avatar) U(r, 'Avatar', { Size: '24', Tone: o.avatar[1], Initials: o.avatar[0] });
  const t = F(r, { name: 'Text', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', g: 1 });
  T(t, o.title, o.mono ? 'Mono' : 'Body/Medium', { trunc: true, c: 'text/primary' }); if (o.sub) T(t, o.sub, 'Caption', { c: 'text/muted', trunc: true });
  if (o.value) T(r, o.value, 'Caption', { c: 'text/muted', tnum: true });
  if (o.badge) U(r, 'Badge', { Tone: o.badge[0], Label: o.badge[1] });
  if (o.chevron) I(r, 'chevron-right', 'text/muted', 14);
  return r;
}
function ttable(p, cols, rows, o = {}) {
  const tbl = F(p, { name: 'Table', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v' });
  const head = F(tbl, { name: 'Head', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 6], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  const cell = (r, [l, w], text, k, c) => { const f = F(r, { name: 'Cell', w: w || 100, h: 20, W: w ? 'fixed' : 'fill', dir: 'h', ai: 'center', jc: o.num && o.num.includes(l) ? 'max' : 'min' }); T(f, text, k, { c, trunc: true, tnum: true }); };
  for (const col of cols) cell(head, col, col[0], 'Caption/Medium', 'text/muted');
  rows.forEach((rw, i) => { const r = F(tbl, { name: 'Row', w: 100, h: o.rowH || 44, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 6], stroke: i === rows.length - 1 ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
    cols.forEach((col, j) => cell(r, col, rw[j], j === 0 ? 'Body/Medium' : 'Body', j === 0 ? 'text/primary' : 'text/secondary')); });
  return tbl;
}

// ======================================================================
// Row 2 · Data
// ======================================================================
const COLUMNS = [['hash', 'order_id', 'BIGINT · key', ['Neutral', 'Key']], ['hash', 'customer_id', 'BIGINT'], ['hash', 'region_id', 'INT'], ['hash', 'amount', 'DECIMAL(12,2)'],
  ['hash', 'discount', 'DECIMAL(5,2) · added Nov 26'], ['type', 'channel', 'VARCHAR(20)'], ['calendar', 'order_date', 'DATE · partition'], ['type', 'email', 'VARCHAR(120) · EMAIL', ['Warning', 'Masked']], ['type', 'status', 'VARCHAR(16)']];
function tableHeader(c, tab) {
  const facts = hrow(c, { g: 6, wrap: true });
  for (const f of ['Table', '48.2M rows', '12.4 GB', '9 columns', 'Updated 2 min ago']) pill(facts, f);
  const b = hrow(c, { g: 8 });
  M.tapBtn(b, 'Query', { kind: 'primary', icon: 'terminal', W: 'fill' }); M.tapBtn(b, 'Ask Astro', { icon: 'sparkles', W: 'fill' });
  scrollTabs(c, ['Insights', ['Columns', 9], 'Data preview', 'Lineage', 'Access', 'DDL'], tab);
}
export function mData() {
  row('Data on the go', 'Compact turns the explorer tree into drill-in lists with a back stack; a table opens as its own page with scrolling tabs. Wide grids stay in a contained scroller with a pinned first column and a hint, so the page itself never scrolls sideways. Medium shows the list and the detail side by side.');
  const { content: c } = ph('P2 Phone · Database Explorer', { back: true, title: 'sales_db', subtitle: 'default_catalog · database', actions: ['ellipsis'], tab: 'Data' });
  searchField(c, 'Search sales_db');
  const bc = hrow(c, { g: 4 });
  for (const [t, last] of [['Catalogs'], ['default_catalog'], ['sales_db', true]]) { pill(bc, t, { h: 28, fill: last ? 'bg/selected' : 'bg/muted', c: last ? 'accent/lake' : 'text/secondary' }); if (!last) I(bc, 'chevron-right', 'text/muted', 12); }
  sectionLabel(c, 'Tables', 3);
  const tl = box(c, { g: 0 });
  mrow(tl, { tile: ['lake', 'table'], title: 'customers', sub: '1.2M rows · updated 1 h ago', chevron: true });
  mrow(tl, { tile: ['lake', 'table'], title: 'orders', sub: '48.2M rows · updated 2 min ago', chevron: true });
  mrow(tl, { tile: ['lake', 'table'], title: 'regions', sub: '6 rows · updated Oct 2', chevron: true, last: true });
  sectionLabel(c, 'Other objects');
  const ol = box(c, { g: 0 });
  for (const [tone, ic, n, d, last] of [['teal', 'eye', 'Views', '2 views'], ['green', 'table-2', 'Materialized views', 'mv_weekly_revenue'], ['amber', 'git-branch', 'Streams and pipes', '1 stream · 1 pipe'], ['slate', 'clock', 'Tasks', '2 tasks · next run 06:00'], ['slate', 'hard-drive', 'Stages', '@raw_stage · @chat_uploads', true]])
    mrow(ol, { tile: [tone, ic], title: n, sub: d, chevron: true, last });

  const { content: c2 } = ph('P3 Phone · Table, Columns', { back: true, title: 'orders', subtitle: 'sales_db · Owner ANALYST', actions: ['ellipsis'], tab: 'Data' });
  tableHeader(c2, 'Columns');
  const cl = box(c2, { g: 0 });
  COLUMNS.forEach(([ic, n, d, b], i) => mrow(cl, { icon: ic, ic: 'text/muted', title: n, mono: true, sub: d, badge: b, h: 52, last: i === COLUMNS.length - 1 }));

  const { content: c3 } = ph('P4 Phone · Table, Data preview', { back: true, title: 'orders', subtitle: 'sales_db · Owner ANALYST', actions: ['ellipsis'], tab: 'Data' });
  tableHeader(c3, 'Data preview');
  const info = hrow(c3, { g: 8 });
  mt(info, '20 of 48.2M rows', 'cap', { c: 'text/muted', W: 'fill' }); segmented(info, ['Table', 'Cards'], 'Table', { w: 150 });
  const grid = F(c3, { name: 'Preview · contained scroller', w: 100, h: 292, W: 'fill', r: 10, stroke: 'border/default', clipC: true, dir: 'h' });
  const pcols = [['order_id', 92], ['customer_id', 104], ['amount', 96], ['region_id', 90]];
  const prow = [['20481731', 'C-118204', '264.10', '3'], ['20481730', 'C-091422', '89.00', '1'], ['20481729', 'C-118204', '1,204.55', '3'], ['20481728', 'C-007731', '42.90', '5'], ['20481727', 'C-220019', '310.00', '2'], ['20481726', 'C-150877', '77.25', '4'], ['20481725', 'C-091422', '18.60', '1']];
  pcols.forEach(([n, w], j) => {
    const colF = F(grid, { name: 'Column · ' + n, w, h: 292, dir: 'v', fill: j === 0 ? 'bg/surface' : null, stroke: j === 0 ? 'border/strong' : null, strokeSides: [0, 1, 0, 0],
      effects: j === 0 ? [{ type: 'dropShadow', color: '#18181B14', offset: [2, 0], radius: 4 }] : undefined });
    const h = F(colF, { name: 'Head', w, h: 36, dir: 'h', ai: 'center', p: [0, 10], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 0, 1, 0] }); mt(h, n, 'capM', { c: 'text/muted' });
    prow.forEach((r) => { const cc = F(colF, { name: 'Cell', w, h: 36, dir: 'h', ai: 'center', jc: j === 2 ? 'max' : 'min', p: [0, 10], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] }); mt(cc, r[j], 'mono', { c: j === 0 ? 'text/primary' : 'text/secondary' }); });
  });
  R(grid, { name: 'Scroll indicator', w: 64, h: 3, r: 2, x: 120, y: 284, fill: 'border/strong', absolute: true });
  const hint = hrow(c3, { g: 6 }); I(hint, 'chevrons-right', 'accent/lake', 16); mt(hint, 'Swipe for 7 more columns', 'capM', { c: 'accent/lake' }); fill(hint); mt(hint, 'Tap a row for all fields', 'cap', { c: 'text/muted' });
  callout(c3, 'warning', 'email is masked for ANALYST.');

  const t = tb('T2 Tablet · Database Explorer', { title: 'orders', crumbs: ['Database Explorer', 'default_catalog', 'sales_db'], active: 'Explorer', p: 0, g: 0 });
  const split = F(t.content, { name: 'Split', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  const lp = F(split, { name: 'List pane', w: 268, h: 100, H: 'fill', dir: 'v', g: 6, p: [14, 10], stroke: 'border/default', strokeSides: [0, 1, 0, 0] });
  const sf = F(lp, { name: 'Search', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], r: 10, stroke: 'border/strong' }); I(sf, 'search', 'text/muted', 16); T(sf, 'Search sales_db', 'Body', { c: 'text/muted' });
  T(lp, 'default_catalog › sales_db', 'Caption', { c: 'text/muted' });
  T(lp, 'Tables · 3', 'Caption/Medium', { c: 'text/muted' });
  trow(lp, { icon: 'table', title: 'customers', sub: '1.2M rows' }); trow(lp, { icon: 'table', ic: 'accent/lake', title: 'orders', sub: '48.2M rows', sel: true }); trow(lp, { icon: 'table', title: 'regions', sub: '6 rows' });
  T(lp, 'Other objects', 'Caption/Medium', { c: 'text/muted' });
  for (const [ic, n, d] of [['eye', 'Views', '2'], ['table-2', 'Materialized views', '1'], ['git-branch', 'Streams and pipes', '2'], ['clock', 'Tasks', '2'], ['hard-drive', 'Stages', '2'], ['sigma', 'Functions', '4']]) trow(lp, { icon: ic, title: n, value: d, chevron: true });
  const dp = F(split, { name: 'Detail pane', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: [16, 18], clipC: true });
  const dh = K.row(dp, { ai: 'center', g: 8 }); U(dh, 'Icon tile', { Tone: 'lake', Size: '32', Icon: 'table' }); const dt = K.col(dh, { g: 2 }); T(dt, 'orders', 'Title/Page'); T(dt, 'Table · Owner ANALYST · 48.2M rows · 12.4 GB', 'Caption', { c: 'text/muted' });
  const db = K.row(dp, { g: 8 }); M.tapBtn(db, 'Query', { kind: 'primary', icon: 'terminal' }); M.tapBtn(db, 'Ask Astro', { icon: 'sparkles' });
  const tabsF = F(dp, { name: 'Tabs', w: 100, h: 44, W: 'fill', dir: 'h', clipC: true, stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  for (const [l, on] of [['Insights', true], ['Columns 9'], ['Data preview'], ['Lineage'], ['Access'], ['DDL'], ['Load history']]) { const it = F(tabsF, { name: 'Tab · ' + l, w: 40, h: 44, W: 'hug', dir: 'h', ai: 'center', p: [0, 12], stroke: on ? 'accent/lake' : null, sw: 2, strokeSides: [0, 0, 2, 0] }); T(it, l, on ? 'Body/Medium' : 'Body', { c: on ? 'text/primary' : 'text/secondary' }); }
  const g1 = K.row(dp, { g: 12, ai: 'min' });
  const cls = tcard(g1, 'Classification', null);
  const fr = K.row(cls, { g: 16 }); for (const [l, v] of [['Sensitive columns', '2 of 9'], ['Last classified', 'Nov 28']]) { const f = K.col(fr, { g: 2 }); T(f, l, 'Caption', { c: 'text/muted' }); T(f, v, 'Figure/Small'); }
  const tg = K.row(cls, { g: 6 }); for (const x of ['EMAIL', 'PERSONAL', 'FINANCIAL']) U(tg, 'Tag', { Label: x });
  const st = tcard(g1, 'Storage and writes', null);
  const sr = K.row(st, { g: 16 }); for (const [l, v] of [['Rows', '48.2M'], ['Size', '12.4 GB']]) { const f = K.col(sr, { g: 2 }); T(f, l, 'Caption', { c: 'text/muted' }); T(f, v, 'Figure/Small'); }
  K.barChart(st, [42, 40, 45, 44, 47, 30, 28, 46, 48, 51, 49, 52, 33, 31], { w: 170, h: 40, bw: 8 });
  const tq = tcard(dp, 'Top queries', 'Last 30 days');
  for (const [s, n] of [['SELECT region_id, SUM(amount) FROM orders …', '752'], ['SELECT * FROM orders WHERE order_date >= …', '550'], ['INSERT INTO daily_revenue SELECT …', '420'], ['SELECT customer_id, COUNT(*) FROM orders …', '310']]) trow(tq, { title: s, mono: true, value: n, h: 40 });
  const ln = tcard(dp, 'Lineage', null);
  trow(ln, { icon: 'hard-drive', title: '@raw_stage/crm/orders_*.csv', mono: true, value: 'Pipe' }); trow(ln, { icon: 'layers', title: 'sales_analytics', value: 'Semantic view' }); trow(ln, { icon: 'table-2', title: 'mv_weekly_revenue', value: 'Materialized view' });
}

// ======================================================================
// Row 3 · SQL
// ======================================================================
function runFooter(f) { const r = hrow(f, { g: 8 }); M.tapBtn(r, 'Run', { kind: 'primary', icon: 'play', W: 'fill' }); M.tapBtn(r, 'Run all', { icon: 'list-checks' }); M.tapIcon(r, 'ellipsis', { label: 'More' }); }
const sqlBar = { back: true, title: 'orders_by_region.sql', subtitle: 'Sales · ANALYST · sales_db', actions: ['pencil'] };
export function mSql() {
  row('SQL on phone and tablet', 'Compact opens a file to read and run: code wraps instead of scrolling sideways, results come as one card per row, and long-press stands in for right-click. Medium keeps the editor over the results and slides the file tree in as a drawer.');
  const { content: c } = ph('P5 Phone · SQL file, read and run', { ...sqlBar, footer: runFooter });
  codeView(c, SQL);
  const rh = hrow(c, { g: 8 });
  const rt = box(rh, { g: 0, W: 'fill' }); mt(rt, 'Results', 'bodyM'); mt(rt, '6 rows · 184 ms · 2 min ago', 'cap', { c: 'text/muted' });
  segmented(rh, ['Table', 'Cards'], 'Cards', { w: 140 });
  const rc = box(c, { name: 'Result card', stroke: 'border/default', r: 12, p: [0, 14, 8, 14], g: 0 });
  const rch = F(rc, { name: 'Pager', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center' }); mt(rch, 'Row 1 of 6', 'capM', { c: 'text/muted', W: 'fill' });
  M.tapIcon(rch, 'chevron-left', { label: 'Previous row', c: 'text/disabled' }); M.tapIcon(rch, 'chevron-right', { label: 'Next row' });
  for (const [k, v, last] of [['region_name', 'North America'], ['orders', '18,204'], ['revenue', '4,812,330.00'], ['avg_order', '264.36'], ['first_order', '2026-07-01', true]]) {
    const r = F(rc, { name: 'Field · ' + k, w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', stroke: last ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
    mt(r, k, 'mono', { c: 'text/muted', W: 'fill' }); mt(r, v, 'bodyM', { tnum: true });
  }

  const p6 = ph('P6 Phone · Long-press a selection', { ...sqlBar, footer: runFooter });
  codeView(p6.content, SQL, { hl: [2, 6] });
  for (const [x, y] of [[46, 150], [300, 250]]) { const hd = F(p6.s, { name: 'Selection handle', x, y, w: 12, h: 26, absolute: true, dir: 'v', ai: 'center' }); R(hd, { w: 10, h: 10, r: 5, fill: 'accent/lake' }); R(hd, { w: 2, h: 16, fill: 'accent/lake' }); }
  const menu = F(p6.s, { name: 'Selection menu', x: 64, y: 290, w: 262, h: 100, H: 'hug', absolute: true, dir: 'v', p: 6, g: 0, r: 14, fill: 'bg/surface', stroke: 'border/default',
    effects: [{ type: 'dropShadow', color: '#18181B29', offset: [0, 12], radius: 32 }] });
  const mi = (ic, l, sub, on) => { const r = F(menu, { name: 'Item · ' + l, w: 100, h: sub ? 52 : 44, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 10], r: 10, fill: on ? 'bg/selected' : null });
    I(r, ic, on ? 'accent/lake' : 'text/secondary', 18); const t = box(r, { g: 0, W: 'fill' }); mt(t, l, 'bodyM', { c: on ? 'accent/lake' : 'text/primary' }); if (sub) mt(t, sub, 'cap', { c: 'text/muted' }); };
  mi('sparkles', 'Ask Astro', 'Attach lines 2–6 to a chat', true); mi('play', 'Run selection'); mi('copy', 'Copy'); mi('hash', 'Comment out'); mi('wand-sparkles', 'Format selection');
  const tip = F(p6.s, { name: 'Gesture note', x: 64, y: 590, w: 262, h: 30, H: 'hug', absolute: true, dir: 'h', ai: 'center', g: 6, p: [6, 10], r: 8, fill: 'bg/muted' });
  I(tip, 'hand', 'text/muted', 14); mt(tip, 'Long-press does what right-click does on desktop.', 'cap', { c: 'text/secondary', W: 'fill' });

  const { content: c7 } = ph('P7 Phone · Run all, results', { back: true, title: 'orders_by_region.sql', subtitle: 'Run all · 5 queries · 1,412 ms', actions: ['download'],
    footer: (f) => { const r = hrow(f, { g: 8 }); M.tapBtn(r, 'Run all again', { kind: 'primary', icon: 'refresh-cw', W: 'fill' }); M.tapBtn(r, 'On failure: Continue', { icon: 'chevron-down' }); } });
  const sum = hrow(c7, { g: 8, p: 12, r: 10, fill: 'bg/subtle' });
  I(sum, 'circle-check', 'status/success', 18); mt(sum, '4 succeeded', 'bodyM'); I(sum, 'circle-x', 'status/danger', 18); mt(sum, '1 failed', 'bodyM', { c: 'status/danger' }); fill(sum); mt(sum, '1,289 rows', 'cap', { c: 'text/muted' });
  const chips = F(c7, { name: 'Results · chip scroller', w: 100, h: 44, W: 'fill', dir: 'h', g: 8, clipC: true });
  for (const [n, s, ok, on] of [['1', '6 rows', 'ok'], ['2', '1,204 rows', 'ok', true], ['3', 'Failed', 'fail'], ['4', '64 rows', 'ok'], ['5', '15 rows', 'ok']]) {
    const ch = F(chips, { name: 'Result ' + n, w: 40, h: 44, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 12], r: 10, fill: on ? 'bg/selected' : 'bg/surface', stroke: on ? 'accent/lake' : ok === 'fail' ? 'status/danger' : 'border/default' });
    I(ch, ok === 'fail' ? 'circle-x' : 'circle-check', ok === 'fail' ? 'status/danger' : 'status/success', 16); mt(ch, n, 'bodyM'); mt(ch, s, 'cap', { c: ok === 'fail' ? 'status/danger' : 'text/muted', tnum: true });
  }
  const rh2 = F(c7, { name: 'Switcher', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 4 });
  const rt2 = box(rh2, { g: 0, W: 'fill' }); mt(rt2, 'Results 2 of 5', 'bodyM'); mt(rt2, 'Revenue by category · 1,204 rows · 312 ms', 'cap', { c: 'text/muted', trunc: true });
  M.tapIcon(rh2, 'chevron-left', { label: 'Previous result' }); M.tapIcon(rh2, 'chevron-right', { label: 'Next result' });
  const rl = box(c7, { g: 0, stroke: 'border/default', r: 12, p: [0, 12] });
  for (const [cat, ord, rev, last] of [['Electronics', '4,212 orders', '1,802,440.00'], ['Groceries', '9,880 orders', '1,244,910.50'], ['Home and living', '3,104 orders', '688,120.00'], ['Fashion', '2,766 orders', '512,300.25'], ['Beauty', '1,940 orders', '298,775.10', true]])
    mrow(rl, { title: cat, sub: ord, value: rev, valueK: 'bodyM', vc: 'text/primary', h: 52, last, p: [0, 0] });
  mt(c7, 'Query 3 failed: returns_q3 was not found in sales_db. Tap 3 for the error and Fix with Astro.', 'cap', { c: 'text/muted', W: 'fill' });

  sqlTablet('T3 Tablet · SQL editor with the file drawer', { drawer: true });
}
function sqlTablet(name, o = {}) {
  const t = tb(name, { title: 'orders_by_region.sql', crumbs: ['Workspaces', 'Sales'], active: 'Workspaces', p: 0, g: 0, astro: o.astro,
    actions: (top) => { M.tapIcon(top, 'panel-left', { label: 'Files', fill: o.drawer ? 'bg/emphasis' : null }); } });
  const tbar = F(t.content, { name: 'Editor toolbar', w: 100, h: 56, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  M.tapBtn(tbar, 'Run', { kind: 'primary', icon: 'play' }); M.tapBtn(tbar, 'Run all', { icon: 'list-checks' });
  T(tbar, 'Saved 2 min ago', 'Caption', { c: 'text/muted' }); F(tbar, { name: 'spacer', w: 1, h: 1, W: 'fill' });
  const ctx = F(tbar, { name: 'Context', w: 40, h: 44, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 12], r: 10, stroke: 'border/default' });
  R(ctx, { w: 6, h: 6, r: 3, fill: 'status/success' }); T(ctx, 'ANALYST · sales_db', 'Body'); I(ctx, 'chevron-down', 'text/muted', 14);
  const lines = SQL.filter(([n]) => n !== null).map(([n, s]) => [n, n === 8 ? 'JOIN sales_db.regions r ON r.region_id = o.region_id' : s]);
  codeView(t.content, lines, { desk: true, bg: 'bg/surface', r: 0, H: 'fixed', h: 300 });
  const grip = F(t.content, { name: 'Resize handle', w: 100, h: 16, W: 'fill', dir: 'h', ai: 'center', jc: 'center', stroke: 'border/default', strokeSides: [1, 0, 0, 0] }); R(grip, { w: 40, h: 4, r: 2, fill: 'border/strong' });
  const res = F(t.content, { name: 'Results', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 8, p: [4, 16, 16, 16] });
  const rtab = K.row(res, { ai: 'center', g: 16 }); T(rtab, 'Results', 'Body/Medium'); T(rtab, 'Query details', 'Body', { c: 'text/secondary' }); F(rtab, { name: 'spacer', w: 1, h: 1, W: 'fill' }); T(rtab, '6 rows · 184 ms', 'Caption', { c: 'text/muted' });
  ttable(res, [['region_name', null], ['orders', 80], ['revenue', 120], ['avg_order', 80], ['first_order', 96]], [['North America', '18,204', '4,812,330.00', '264.36', '2026-07-01'], ['Europe', '15,880', '3,904,118.50', '245.85', '2026-07-01'],
    ['Asia Pacific', '12,310', '3,120,904.20', '253.53', '2026-07-01'], ['Latin America', '6,022', '1,310,550.00', '217.63', '2026-07-01'], ['Middle East', '3,118', '842,300.75', '270.14', '2026-07-02'], ['Africa', '2,196', '402,880.10', '183.46', '2026-07-02']], { num: ['orders', 'revenue', 'avg_order'], rowH: 40 });
  if (o.drawer) {
    R(t.s, { name: 'Scrim', x: 76, y: 28, w: M.TABLET.w - 76, h: M.TABLET.h - 28, fill: '#18181B47', absolute: true });
    const d = F(t.s, { name: 'Drawer · Files', x: 84, y: 36, w: 320, h: M.TABLET.h - 52, absolute: true, dir: 'v', g: 4, p: [8, 10], r: 16, fill: 'bg/surface', stroke: 'border/default',
      effects: [{ type: 'dropShadow', color: '#18181B29', offset: [8, 0], radius: 32 }] });
    const dh = K.row(d, { ai: 'center', g: 6, p: [0, 0, 0, 6] }); T(dh, 'My workspace', 'Title/Section'); I(dh, 'chevron-down', 'text/muted', 14); F(dh, { name: 'spacer', w: 1, h: 1, W: 'fill' }); M.tapIcon(dh, 'plus', { label: 'Add new' }); M.tapIcon(dh, 'x', { label: 'Close' });
    const sf = F(d, { name: 'Search', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], r: 10, stroke: 'border/strong' }); I(sf, 'search', 'text/muted', 16); T(sf, 'Search files', 'Body', { c: 'text/muted' });
    for (const [lv, ic, n, sel] of [[0, 'folder-open', 'Sales'], [1, 'file-code', 'orders_by_region.sql', true], [1, 'file-code', 'margin_by_plan.sql'], [1, 'notebook-pen', 'forecast_q4.ipynb'], [0, 'folder-open', 'ML'], [1, 'notebook-pen', 'churn_features.ipynb'], [1, 'file-code', 'feature_checks.sql'], [0, 'folder', 'Finance']]) {
      const r = F(d, { name: 'Tree · ' + n, w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 8 + lv * 18], r: 8, fill: sel ? 'bg/selected' : null });
      if (lv === 0) I(r, n === 'Finance' ? 'chevron-right' : 'chevron-down', 'text/muted', 14); I(r, ic, sel ? 'accent/lake' : 'text/secondary', 16); T(r, n, sel ? 'Body/Medium' : 'Body', { c: sel ? 'accent/lake' : 'text/primary' });
    }
    T(d, 'Tap a file to open it and the drawer closes. Swipe left or tap outside to close it.', 'Caption', { c: 'text/muted', w: 290 });
  }
  return t;
}

// ======================================================================
// Row 4 · Astro
// ======================================================================
function astroHeader(c) {
  const r = hrow(c, { name: 'Astro header', g: 4, p: [0, 0, 4, 0] });
  const m = F(r, { name: 'Mark', w: 32, h: 32, r: 10, fill: 'accent/lake-subtle', dir: 'h', ai: 'center', jc: 'center' }); I(m, 'sparkles', 'accent/lake', 18);
  const t = box(r, { g: 0, W: 'fill' }); mt(t, 'Astro', 'h'); mt(t, 'Looking at orders_by_region.sql · ANALYST', 'cap', { c: 'text/muted', trunc: true });
  M.tapIcon(r, 'history', { label: 'History' }); M.tapIcon(r, 'square-pen', { label: 'New chat' });
}
function userMsg(c, text, chip) {
  const w = F(c, { name: 'User message', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', ai: 'max', g: 6 });
  if (chip) pill(w, chip, { icon: 'file-code', h: 28, fill: 'bg/surface', stroke: 'border/default' });
  const b = F(w, { name: 'Bubble', w: 290, h: 10, H: 'hug', dir: 'v', p: [10, 14], r: 16, fill: 'bg/muted' }); mt(b, text, 'body', { W: 'fill' });
}
function astroMark(c) { const r = hrow(c, { g: 6 }); I(r, 'sparkles', 'accent/lake', 16); mt(r, 'Astro', 'capM', { c: 'text/secondary' }); }
function toolCard(c, title, target, state, time, o = {}) {
  const map = { done: ['circle-check', 'status/success', 'Done'], running: ['loader-circle', 'accent/lake', 'Running'], queued: ['clock', 'text/muted', 'Queued'], approval: ['triangle-alert', 'status/warning', 'Needs approval'] }[state];
  const k = F(c, { name: 'Tool · ' + title, w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [10, 12], r: 12, stroke: state === 'approval' ? 'status/warning' : 'border/default', fill: 'bg/surface' });
  const h = hrow(k, { g: 10 }); I(h, 'database', 'text/secondary', 18);
  const t = box(h, { g: 0, W: 'fill' }); mt(t, title, 'bodyM'); mt(t, target, 'cap', { c: 'text/muted', trunc: true });
  const s = F(h, { name: 'Status', w: 40, h: 20, W: 'hug', dir: 'h', g: 4, ai: 'center' }); I(s, map[0], map[1], 16); mt(s, time ? `${map[2]} · ${time}` : map[2], 'cap', { c: 'text/secondary', tnum: true });
  if (o.stop) { const r = hrow(k, { g: 8 }); const bar = F(r, { name: 'Progress', w: 100, h: 4, W: 'fill', r: 2, fill: 'bg/muted' }); R(bar, { w: 120, h: 4, r: 2, fill: 'accent/lake' }); M.tapBtn(r, 'Stop', { icon: 'square' }); }
  return k;
}
function composer(f, o = {}) {
  const cb = F(f, { name: 'Composer', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', g: 2, p: [10, 6, 4, 14], r: 16, stroke: 'border/strong', fill: 'bg/surface' });
  mt(cb, o.placeholder || 'Ask a follow-up…', 'body', { c: 'text/muted', W: 'fill' });
  F(cb, { name: 'Min height', w: 10, h: 18 });
  const tb2 = hrow(cb, { g: 2 });
  M.tapIcon(tb2, 'paperclip', { label: 'Attach' }); M.tapIcon(tb2, 'at-sign', { label: 'Add context' });
  const mp = F(tb2, { name: 'Model', w: 40, h: 44, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 8] }); mt(mp, 'Sonnet 5.5', 'cap', { c: 'text/secondary' }); I(mp, 'chevron-down', 'text/muted', 12);
  fill(tb2);
  const send = F(tb2, { name: o.working ? 'Stop' : 'Send', w: 44, h: 44, r: 22, fill: o.working ? 'text/primary' : 'action/primary', dir: 'h', ai: 'center', jc: 'center' });
  I(send, o.working ? 'square' : 'arrow-up', 'text/inverse', 18);
  mt(f, 'Astro can make mistakes. Double-check what matters.', 'cap', { c: 'text/muted', align: 'center', W: 'fill' });
}
export function mAstro() {
  row('Astro', 'Compact opens Astro full screen from the Astro tab: the composer is pinned to the bottom and rises with the keyboard, and approvals come as a bottom sheet with full-width buttons. Medium opens Astro as a 360 px panel over the page, so the work stays in view beside it.');
  const p8 = ph('P8 Phone · Astro, thinking and tools', { noAppBar: true, footer: (f) => composer(f, { working: true, placeholder: 'Astro is working…' }) });
  const c = p8.content; astroHeader(c);
  userMsg(c, 'Why did revenue drop in Asia Pacific last quarter?', 'orders_by_region.sql · lines 2–8');
  astroMark(c);
  const th = box(c, { name: 'Thinking', g: 4, p: [0, 0, 0, 12], stroke: 'accent/lake', sw: 2, strokeSides: [0, 0, 0, 2] });
  const thh = hrow(th, { g: 6 }); I(thh, 'loader-circle', 'accent/lake', 16); mt(thh, 'Thinking · 6 s', 'capM', { c: 'text/secondary' });
  mt(th, 'The query groups Q3 by region, so I need Q2 to compare.', 'cap', { c: 'text/disabled', W: 'fill' });
  mt(th, 'Next I check which countries inside Asia Pacific moved most…', 'cap', { c: 'text/secondary', W: 'fill' });
  toolCard(c, 'Query data', 'sales_db.orders · Q2 and Q3 · as ANALYST', 'done', '0.8 s');
  toolCard(c, 'Query data', 'sales_db.orders by country · as ANALYST', 'running', '2 s', { stop: true });
  toolCard(c, 'Read semantic view', 'sales_analytics · revenue', 'queued');

  const p8b = ph('P8b Phone · Astro, answer', { noAppBar: true, footer: (f) => composer(f) });
  const a = p8b.content; astroHeader(a);
  userMsg(a, 'Why did revenue drop in Asia Pacific last quarter?');
  astroMark(a);
  const fold = hrow(a, { g: 12 }); const f1 = F(fold, { name: 'Thought', w: 40, h: 44, W: 'hug', dir: 'h', ai: 'center', g: 4 }); I(f1, 'chevron-right', 'text/muted', 14); mt(f1, 'Thought for 12 s', 'cap', { c: 'text/secondary' });
  const f2 = F(fold, { name: 'Tools', w: 40, h: 44, W: 'hug', dir: 'h', ai: 'center', g: 4 }); I(f2, 'circle-check', 'status/success', 14); mt(f2, 'Ran 2 queries', 'cap', { c: 'text/secondary' });
  mt(a, 'Asia Pacific revenue fell 7.4% from Q2 to Q3, from 3.37M to 3.12M. Most of the drop is Japan, down 18%, where two large accounts paused orders in August. The other countries grew 2% together.', 'body', { W: 'fill' });
  const bars = box(a, { g: 8, p: 12, r: 12, stroke: 'border/default' });
  mt(bars, 'Change in revenue, Q2 to Q3', 'capM', { c: 'text/muted' });
  for (const [n, v, p, neg] of [['Japan', '−18.0%', 0.9, true], ['India', '+4.1%', 0.2], ['Australia', '+3.0%', 0.15], ['Singapore', '+2.2%', 0.11]]) {
    const r = hrow(bars, { g: 8 }); mt(r, n, 'cap', { w: 70 }); const tr = F(r, { name: 'Track', w: 100, h: 8, W: 'fill', r: 4, fill: 'bg/muted' }); R(tr, { w: 190 * p, h: 8, r: 4, fill: neg ? 'status/danger' : 'chart/1' }); mt(r, v, 'capM', { tnum: true, c: neg ? 'status/danger' : 'text/primary' });
  }
  const acts = hrow(a, { g: 0 }); for (const ic of ['copy', 'refresh-cw', 'thumbs-up', 'thumbs-down']) M.tapIcon(acts, ic, { label: ic, size: 18 });

  const p9 = ph('P9 Phone · Astro, approval sheet', { noAppBar: true, footer: (f) => composer(f, { working: true, placeholder: 'Waiting for your answer…' }) });
  astroHeader(p9.content); userMsg(p9.content, 'Compare this with spend by cost center in September.'); astroMark(p9.content);
  toolCard(p9.content, 'Query data', 'finance_db.gl_entries · as ANALYST', 'approval');
  const sb = M.sheet(p9.s, { title: 'Allow Astro to read finance_db?', h: 540, g: 10, p: [4, 16, 34, 16] });
  const tr = hrow(sb, { g: 10 }); U(tr, 'Icon tile', { Tone: 'amber', Size: '32', Icon: 'database' });
  const tt = box(tr, { g: 0, W: 'fill' }); mt(tt, 'Query data on finance_db', 'bodyM'); mt(tt, 'As ANALYST · reads 1 table · changes nothing', 'cap', { c: 'text/muted' });
  codeView(sb, [[1, 'SELECT cost_center, SUM(amount) AS spend'], [2, 'FROM finance_db.gl_entries'], [3, "WHERE period = '2026-09'"], [4, 'GROUP BY cost_center;']]);
  mt(sb, 'finance_db is not one of this chat\'s sources yet, so Astro asks before reading it. Your role\'s row filters and masks still apply.', 'cap', { c: 'text/secondary', W: 'fill' });
  M.tapBtn(sb, 'Allow once', { kind: 'primary', W: 'fill' }); M.tapBtn(sb, 'Allow for this chat', { W: 'fill' }); M.tapBtn(sb, 'Deny', { kind: 'ghost', W: 'fill' });

  const t = sqlTablet('T4 Tablet · Astro panel over the editor', { astro: true });
  const pnl = F(t.s, { name: 'Astro panel', x: M.TABLET.w - 8 - 360, y: 80, w: 360, h: M.TABLET.h - 88, absolute: true, dir: 'v', r: 14, fill: 'bg/surface', stroke: 'border/default', clipC: true,
    effects: [{ type: 'dropShadow', color: '#18181B29', offset: [-8, 0], radius: 32 }] });
  const ph2 = F(pnl, { name: 'Header', w: 100, h: 56, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 4, 0, 14], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  I(ph2, 'sparkles', 'accent/lake', 16); const pt = K.col(ph2, { g: 0, p: [0, 0, 0, 6] }); T(pt, 'Revenue drop in Asia Pacific', 'Body/Medium', { trunc: true }); T(pt, 'Looking at orders_by_region.sql', 'Caption', { c: 'text/muted' });
  M.tapIcon(ph2, 'history', { label: 'History' }); M.tapIcon(ph2, 'square-pen', { label: 'New chat' }); M.tapIcon(ph2, 'x', { label: 'Close' });
  const conv = F(pnl, { name: 'Conversation', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: [14, 14], clipC: true });
  const ub = F(conv, { name: 'User', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', ai: 'max' }); const bb = F(ub, { name: 'Bubble', w: 260, h: 10, H: 'hug', dir: 'v', p: [8, 12], r: 14, fill: 'bg/muted' });
  T(bb, 'Why did revenue drop in Asia Pacific last quarter?', 'Body', { W: 'fill' });
  const fr = K.row(conv, { g: 12 }); T(fr, '› Thought for 12 s', 'Caption', { c: 'text/secondary' }); T(fr, '✓ Ran 2 queries', 'Caption', { c: 'text/secondary' });
  T(conv, 'Asia Pacific revenue fell 7.4% from Q2 to Q3, from 3.37M to 3.12M. Most of the drop is Japan, down 18%, where two large accounts paused orders in August.', 'Body/Prose', { W: 'fill' });
  const sq = F(conv, { name: 'SQL card', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', clipC: true });
  const sqh = F(sq, { name: 'Head', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', p: [0, 4, 0, 12], fill: 'bg/subtle' }); T(sqh, 'SQL', 'Caption/Medium', { c: 'text/muted' }); F(sqh, { name: 'spacer', w: 1, h: 1, W: 'fill' }); M.tapIcon(sqh, 'copy', { label: 'Copy', size: 16 }); M.tapIcon(sqh, 'play', { label: 'Run', size: 16 });
  codeView(sq, [[1, 'SELECT country, SUM(amount) AS revenue'], [2, 'FROM sales_db.orders'], [3, "WHERE region = 'Asia Pacific'"], [4, 'GROUP BY country;']], { desk: true, bg: 'bg/surface', r: 0 });
  F(conv, { name: 'spacer', w: 1, h: 1, H: 'fill' });
  const cf = F(pnl, { name: 'Composer area', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [8, 12, 12, 12] });
  const cb = F(cf, { name: 'Composer', w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', g: 0, p: [10, 4, 2, 12], r: 14, stroke: 'border/strong' }); T(cb, 'Ask a follow-up…', 'Body', { c: 'text/muted' }); F(cb, { name: 'Min', w: 10, h: 20 });
  const ct = K.row(cb, { ai: 'center', g: 0 }); M.tapIcon(ct, 'paperclip', { label: 'Attach', size: 16 }); M.tapIcon(ct, 'at-sign', { label: 'Add context', size: 16 }); T(ct, 'Sonnet 5.5', 'Caption', { c: 'text/secondary' }); F(ct, { name: 'spacer', w: 1, h: 1, W: 'fill' });
  const snd = F(ct, { name: 'Send', w: 44, h: 44, r: 22, fill: 'action/primary', dir: 'h', ai: 'center', jc: 'center' }); I(snd, 'arrow-up', 'text/inverse', 18);
  T(cf, 'Astro can make mistakes. Double-check what matters.', 'Caption', { c: 'text/muted', align: 'center', W: 'fill' });
}

// ======================================================================
// Row 5 · Monitor and govern
// ======================================================================
const STEPS = [['list-checks', 'Preparation', 'Loading the conversation, agent and context', '120 ms', 0.05], ['route', 'Runtime routing', 'Intent: breakdown · semantic view first', '40 ms', 0.02],
  ['brain-circuit', 'LLM planning', 'claude-sonnet-5-5 · read 2 files, then query', '1.8 s', 0.75, true], ['wand-sparkles', 'Skill loading', 'margin-analysis', '60 ms', 0.03],
  ['paperclip', 'Attachments', 'stores_q3.csv · promo_banner.png', '500 ms', 0.2], ['layers', 'Semantic context', 'sales_analytics · gross_margin_pct', '210 ms', 0.09],
  ['database', 'SQL execution', 'Ran the generated query · 9 rows', '940 ms', 0.4], ['circle-check', 'Result review', '9 rows · no validation warnings', '30 ms', 0.02], ['message-square', 'LLM response generation', 'Wrote the answer', '2.2 s', 0.92]];
function menuPage(name) {
  const p = ph(name, { noAppBar: true, tab: 'Menu' });
  const c = p.content;
  largeHeader(c, 'Menu', null, []);
  const acc = hrow(c, { g: 12, p: 12, r: 12, stroke: 'border/default' });
  U(acc, 'Avatar', { Size: '32', Tone: 'Lake', Initials: 'DF' }); const at = box(acc, { g: 0, W: 'fill' }); mt(at, 'Dwicky F.', 'bodyM'); mt(at, 'dwicky · signed in 2 h ago', 'cap', { c: 'text/muted' });
  const role = F(acc, { name: 'Role', w: 40, h: 44, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 10, fill: 'bg/muted' }); R(role, { w: 6, h: 6, r: 3, fill: 'status/success' }); mt(role, 'ANALYST', 'capM'); I(role, 'chevron-down', 'text/muted', 14);
  sectionLabel(c, 'Develop');
  const dv = box(c, { g: 0 });
  for (const [ic, n, last] of [['file-code', 'Workspaces'], ['database', 'Database Explorer'], ['clock', 'Tasks'], ['plug', 'Connections', true]]) mrow(dv, { icon: ic, title: n, h: 48, chevron: true, last });
  sectionLabel(c, 'More sections');
  const ms = box(c, { g: 0 });
  for (const [ic, n, d, last] of [['brain-circuit', 'AI', 'Agents, Skills, Tools, AI Search'], ['layers', 'Semantics', 'Semantic Views, Business Ontology'], ['boxes', 'Machine learning', 'Entities, Feature Store, ML Models'], ['activity', 'Monitor', 'Queries, Data Loads, AI Monitoring and 2 more', true]])
    mrow(ms, { icon: ic, title: n, sub: d, h: 52, chevron: 'chevron-down', last });
  const ft = box(c, { g: 0 });
  mrow(ft, { icon: 'book-open', title: 'Docs', h: 48, chevron: true }); mrow(ft, { icon: 'log-out', ic: 'status/danger', title: 'Sign out', tc: 'status/danger', h: 48, last: true });
  return p;
}
export function mMonitor() {
  row('Monitor and govern', 'Compact replaces tables with rows that carry the one number that matters, and splits the three-pane trace into Chat, Steps and Detail, where a tapped step opens as its own page. The Menu tab holds every section the role can use; switching role is a sheet.');
  const { content: c } = ph('P10 Phone · Production Health', { noAppBar: true, tab: 'Monitor' });
  largeHeader(c, 'Monitor', 'OPS_ADMIN · checked 2 min ago', ['refresh-cw']);
  scrollTabs(c, ['Health', ['Queries', 7], 'AI usage', 'Data loads', 'Cluster'], 'Health');
  callout(c, 'warning', 'Degraded: 2 rules are over their threshold.');
  grid2(c, [['Critical', '0', null, null, 'none open'], ['Warnings', '2', 'needs a look', 'status/warning'], ['No data', '1', null, null, 'model endpoint'], ['Rules', '9', null, null, 'all enabled']], (r, k) => kpi(r, ...k));
  sectionLabel(c, 'Alert rules', 9);
  const al = box(c, { g: 0 });
  for (const [n, s, v, b, last] of [['Backend disk usage', 'be.disk_used_pct · above 85%', '87%', ['Warning', 'Warning']], ['Freshness of orders', 'freshness.orders_minutes · above 60 min', '74 min', ['Warning', 'Warning']],
    ['Model endpoint errors', 'ai.provider_error_rate · above 2%', '—', ['Neutral', 'No data']], ['Task failure rate', 'tasks.failed_ratio_1h · above 5%', '2.8%', ['Success', 'OK']], ['Session store latency', 'redis.p99_ms · above 20 ms', '2 ms', ['Success', 'OK'], true]])
    mrow(al, { title: n, sub: s, value: v, valueK: 'bodyM', vc: 'text/primary', badge: b, last });

  const { content: c2 } = ph('P10b Phone · AI usage', { noAppBar: true, tab: 'Monitor' });
  largeHeader(c2, 'Monitor', 'OPS_ADMIN · last 7 days', ['download']);
  scrollTabs(c2, ['Health', ['Queries', 7], 'AI usage', 'Data loads', 'Cluster'], 'AI usage');
  grid2(c2, [['Tokens', '18.4M', '+12%', 'status/success', 'in 14.1M · out 4.3M'], ['Activities', '9,812', '+6%', 'status/success', 'agent, SQL, embed'], ['Token coverage', '98.6%', '+0.3%', 'status/success', 'of activities'], ['Top action', 'Agent chat', null, null, '11.1M tokens']], (r, k) => kpi(r, ...k));
  const dt = card(c2, 'Daily tokens', { sub: 'Input and output' });
  K.legend(dt, [['Input', C['chart/1']], ['Output', C['chart/2']]]);
  K.lineChart(dt, [{ data: [1.8, 2.1, 1.9, 2.6, 2.4, 2.9, 2.4], color: C['chart/1'] }, { data: [0.5, 0.6, 0.55, 0.8, 0.7, 0.9, 0.7], color: C['chart/2'] }], { w: 326, h: 96, labels: ['Nov 24', 'Nov 27', 'Nov 30'] });
  const bm = card(c2, 'By model');
  for (const [n, v, p] of [['claude-sonnet-5-5', '9.8M', 1], ['claude-haiku-5-5', '5.1M', 0.52], ['embed-v3', '2.6M', 0.27]]) {
    const rr = box(bm, { g: 4 }); const h = hrow(rr); mt(h, n, 'mono', { W: 'fill' }); mt(h, v, 'bodyM', { tnum: true });
    const tr = F(rr, { name: 'Track', w: 100, h: 6, W: 'fill', r: 3, fill: 'bg/muted' }); R(tr, { w: 326 * p, h: 6, r: 3, fill: 'chart/1' });
  }

  const tbar = { back: true, title: 'Which city lost the most margin last month?', subtitle: 'Rina Wijaya · ANALYST · 18,204 tokens', actions: ['search'], noTabs: true };
  const { content: c3 } = ph('P11 Phone · Agent trace, Steps', tbar);
  segmented(c3, ['Chat', 'Steps', 'Detail'], 'Steps');
  const turn = F(c3, { name: 'Turn picker', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12], r: 10, stroke: 'border/default' });
  const tt = box(turn, { g: 0, W: 'fill' }); mt(tt, 'Turn 2 of 4 · Why? Break it down by category.', 'bodyM', { trunc: true }); mt(tt, '11 steps · 6.1 s · 2 files attached', 'cap', { c: 'text/muted' }); I(turn, 'chevron-down', 'text/muted', 16);
  const sl = box(c3, { g: 2 });
  STEPS.forEach(([ic, n, d, ms, p, sel], i) => mrow(sl, { icon: ic, ic: sel ? 'accent/lake' : 'text/secondary', title: n, sub: d, sel, h: 52, last: i === STEPS.length - 1, p: [0, 8],
    right: (r) => { const v = F(r, { name: 'Time', w: 56, h: 24, dir: 'v', g: 4, ai: 'max' }); mt(v, ms, 'cap', { c: 'text/secondary', tnum: true }); const tr = F(v, { name: 'Bar', w: 52, h: 4, r: 2, fill: 'bg/muted' }); R(tr, { w: Math.max(2, 52 * p), h: 4, r: 2, fill: sel ? 'accent/lake' : 'border/strong' }); } }));

  const { content: c4 } = ph('P11b Phone · Agent trace, step detail', { back: true, title: 'LLM planning', subtitle: 'Turn 2 · step 3 of 11 · 1.8 s', actions: ['copy'], noTabs: true });
  segmented(c4, ['Chat', 'Steps', 'Detail'], 'Detail');
  const sec = (title, open, right) => { const h = F(c4, { name: 'Section · ' + title, w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 6, stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
    I(h, open ? 'chevron-down' : 'chevron-right', 'text/muted', 14); mt(h, title, 'bodyM', { W: 'fill' }); if (right) mt(h, right, 'cap', { c: 'text/muted' }); };
  sec('Input', true, 'User question · 2 files');
  mt(c4, 'Why? Break it down by category. Only my stores in this file, and check if this promo is the cause.', 'body', { W: 'fill' });
  for (const [ic, n, d] of [['file-spreadsheet', 'stores_q3.csv', 'CSV · 214 KB · 38 of 38 rows read · step 5'], ['file-image', 'promo_banner.png', 'PNG · 1.2 MB · 1600 × 900 · step 5']]) {
    const r = hrow(c4, { g: 10, p: [8, 10], r: 10, stroke: 'border/default' }); I(r, ic, 'accent/lake', 18); const t = box(r, { g: 0, W: 'fill' }); mt(t, n, 'bodyM'); mt(t, d, 'cap', { c: 'text/muted', trunc: true });
  }
  sec('System instructions', true, '2,140 tokens');
  const sys = box(c4, { g: 0, p: 10, r: 10, fill: 'bg/subtle' });
  for (const l of ['You are Revenue Analyst for LakeSpace.', 'Answer as the caller\'s role: ANALYST.', 'Use sales_analytics before writing SQL.']) mt(sys, l, 'mono', { W: 'fill' });
  const red = hrow(sys, { g: 6 }); mt(red, 'warehouse_token:', 'mono'); pill(red, 'redacted', { icon: 'lock', h: 22 });
  sec('Model call', false, 'claude-sonnet-5-5'); sec('Output', false, '4 lines'); sec('Usage', false, '2,140 in · 186 out'); sec('Raw events', false, '14 · Copy JSON');

  menuPage('P12 Phone · Menu');
  const p13 = menuPage('P12b Phone · Switch role sheet');
  const sb = M.sheet(p13.s, { title: 'Switch role', h: 620, g: 6, p: [4, 16, 34, 16] });
  searchField(sb, 'Search roles...');
  const rl = box(sb, { g: 0 });
  for (const [n, d, on, last] of [['ANALYST', 'Default · sales and finance reads', true], ['FINANCE', 'finance_db and cost centers'], ['SALES_READ', 'Read-only sales data'], ['DATA_ENG', 'Pipelines, tasks and stages'], ['ML_ENG', 'Feature Store and ML Models'], ['OPS_ADMIN', 'Monitoring and alert rules', false, true]])
    mrow(rl, { title: n, sub: d, h: 52, last, right: on ? (r) => I(r, 'check', 'accent/lake', 18) : null });
  mt(sb, '18 more roles · search to find them', 'cap', { c: 'text/muted' });
  mt(sb, 'Switching changes which rows and columns you can see. Running queries keep the role they started with.', 'cap', { c: 'text/secondary', W: 'fill' });
}

// ======================================================================
// Row 6 · Responsive rules
// ======================================================================
export function mRules() {
  row('Responsive rules', 'One board for developers: where the layout changes, what changes, and the touch rules that hold at every width.');
  const b = F(null, { name: 'R0 Responsive rules', x: 0, y: RY, w: 1600, h: 900, H: 'hug', dir: 'v', g: 24, p: 32, r: 16, fill: 'bg/surface', stroke: 'border/default' });
  const hd = K.col(b, { g: 4 }); T(hd, 'Responsive rules', 'Title/Document');
  T(hd, 'Breakpoints sit where the content stops working, not at device sizes. Each state is designed on its own; none is the desktop squeezed.', 'Body', { c: 'text/secondary' });
  const cols = K.row(b, { g: 16, ai: 'min' });
  const states = [
    ['Compact', 'Under 640', 'phone', [['Navigation', 'Bottom tab bar: Home, Data, Monitor, Astro, Menu'], ['Inspectors', 'Pushed page'], ['Menus and popovers', 'Bottom sheet'], ['Tables', 'Rows or cards; wide grids in a contained scroller'], ['Grids', '1 column (KPI tiles 2)'], ['Dialogs', 'Full-height sheet'], ['Astro', 'Full screen']]],
    ['Medium', '640 to 1023', 'tablet', [['Navigation', 'Rail, 76 px, icons with labels'], ['Inspectors', 'Sheet or right drawer'], ['Menus and popovers', 'Anchored popover, 44 px rows'], ['Tables', 'Fewer columns; the rest in row detail'], ['Grids', '2 columns'], ['Dialogs', 'Centred dialog'], ['Astro', '360 px panel over the page']]],
    ['Expanded', '1024 to 1279', 'laptop', [['Navigation', 'Sidebar collapsed to the rail (S2)'], ['Inspectors', 'Drawer over the content'], ['Menus and popovers', 'Popover'], ['Tables', 'Full table'], ['Grids', '3 columns'], ['Dialogs', 'Centred dialog'], ['Astro', 'Side panel; the page narrows']]],
    ['Wide', '1280 and up', 'desktop', [['Navigation', 'Full sidebar with sections'], ['Inspectors', 'Side panel beside the content'], ['Menus and popovers', 'Popover'], ['Tables', 'Full table'], ['Grids', '4 columns'], ['Dialogs', 'Centred dialog'], ['Astro', 'Side panel, 352 px']]]];
  for (const [n, range, dev, rows] of states) {
    const c = F(cols, { name: 'State · ' + n, w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', g: 12, p: 16, r: 12, stroke: 'border/default' });
    const dg = F(c, { name: 'Diagram', w: 100, h: 148, W: 'fill', dir: 'h', ai: 'center', jc: 'center', fill: 'bg/subtle', r: 10 });
    silhouette(dg, dev);
    const t = K.col(c, { g: 0 }); T(t, n, 'Title/Section'); T(t, range + ' px', 'Caption', { c: 'text/muted', tnum: true });
    for (const [k, v] of rows) { const r = K.col(c, { g: 1 }); T(r, k, 'Caption', { c: 'text/muted' }); T(r, v, 'Body', { W: 'fill' }); }
  }
  const low = K.row(b, { g: 16, ai: 'min' });
  const box3 = (title, lines) => { const c = F(low, { name: title, w: 100, h: 10, W: 'fill', H: 'hug', dir: 'v', g: 8, p: 16, r: 12, stroke: 'border/default' }); T(c, title, 'Title/Section'); for (const l of lines) T(c, '•  ' + l, 'Body', { W: 'fill', c: 'text/secondary' }); };
  box3('Touch', ['Every control is at least 44 × 44 px, with 8 px between targets.', 'Touch sizes follow the pointer, not the width: a tablet keeps 44 px targets even in the Expanded layout.', 'Long-press does what right-click does.', 'Nothing opens only on hover: previews, tooltips and menus open on tap.', 'Swipe actions always have a visible button too.']);
  box3('Safe areas and bars', ['Status bar 44 px; home indicator 34 px.', 'The tab bar is 56 px above the home indicator, and pages end above it, so the last row is never covered.', 'Composers and action bars are pinned to the bottom and rise with the keyboard.', 'Sheets end above the home indicator.', 'The page never scrolls sideways; wide content scrolls inside its own frame, with a pinned first column and a hint.']);
  box3('Type on Compact', ['Page title 20/26 Medium', 'Section 16/22 Medium', 'Body 14/20 Regular; Medium for row titles', 'Caption 12/16', 'Figure 22/28, tabular', 'Mono 12/18 for SQL and identifiers', 'Medium and up use the desktop dense scale (Body 12/18). Geist Regular and Medium only.']);
}
function silhouette(p, dev) {
  const s = { phone: [64, 120], tablet: [104, 128], laptop: [176, 112], desktop: [220, 124] }[dev];
  const d = F(p, { name: 'Device · ' + dev, w: s[0], h: s[1], r: dev === 'phone' ? 12 : 8, fill: 'bg/surface', stroke: 'border/strong', dir: 'h', p: 4, g: 3, clipC: true });
  if (dev === 'phone') {
    const col = F(d, { name: 'Page', w: 10, h: 10, W: 'fill', H: 'fill', dir: 'v', g: 3 });
    R(col, { w: 30, h: 6, r: 2, fill: 'text/disabled' }); const kp = F(col, { name: 'KPIs', w: 10, h: 18, W: 'fill', dir: 'h', g: 3 }); R(kp, { w: 10, h: 18, W: 'fill', r: 3, fill: 'bg/muted' }); R(kp, { w: 10, h: 18, W: 'fill', r: 3, fill: 'bg/muted' });
    R(col, { w: 10, h: 30, W: 'fill', r: 3, fill: 'accent/lake-subtle' }); R(col, { w: 10, h: 18, W: 'fill', r: 3, fill: 'bg/muted' }); F(col, { name: 'spacer', w: 1, h: 1, H: 'fill' });
    const tab = F(col, { name: 'Tab bar', w: 10, h: 12, W: 'fill', dir: 'h', g: 4, jc: 'center', ai: 'center', fill: 'bg/subtle' }); for (let i = 0; i < 5; i++) R(tab, { w: 6, h: 6, r: 3, fill: i === 0 ? 'accent/lake' : 'text/disabled' });
    return;
  }
  const nav = F(d, { name: 'Navigation', w: dev === 'desktop' ? 44 : 14, h: 10, H: 'fill', dir: 'v', g: 4, p: [4, 2], fill: 'bg/subtle', r: 4, ai: 'center' });
  for (let i = 0; i < 6; i++) R(nav, { w: dev === 'desktop' ? 34 : 8, h: 5, r: 2, fill: i === 1 ? 'accent/lake' : 'text/disabled' });
  const main = F(d, { name: 'Main', w: 10, h: 10, W: 'fill', H: 'fill', dir: 'v', g: 3 });
  const n = { tablet: 2, laptop: 3, desktop: 4 }[dev];
  const g = F(main, { name: 'Grid', w: 10, h: 18, W: 'fill', dir: 'h', g: 3 }); for (let i = 0; i < n; i++) R(g, { w: 10, h: 18, W: 'fill', r: 3, fill: 'bg/muted' });
  R(main, { w: 10, h: 10, W: 'fill', H: 'fill', r: 3, fill: 'accent/lake-subtle' });
  if (dev === 'desktop') R(d, { name: 'Side panel', w: 40, h: 10, H: 'fill', r: 4, fill: 'bg/emphasis' });
  if (dev === 'laptop') R(d, { name: 'Drawer', w: 50, h: s[1] - 8, x: s[0] - 54, y: 4, r: 4, fill: 'bg/emphasis', absolute: true });
}

LIST.push('mHome', 'mData', 'mSql', 'mAstro', 'mMonitor', 'mRules');
