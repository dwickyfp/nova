// Owned by one design pass. Exports LIST: the screen functions, drawn in order on this module's page.
// Workspace split editors (02s–02v) and the Astro assistant panel in the LakeSpace shell (A1–A6c).
import { F, T, R, I, U, V, set, C, OV } from './lib.mjs';
import * as K from './kit.mjs';
export const LIST = [];

const { row, col, spacer, tabs, segmented, code, resultGrid, btn, iconBtn, rolePill, tree, diffBlock, card, popMenu, focusRing, floating } = K;

// ---------------- shared workspace pieces ----------------
/** Workspace file panel, slimmer than the single-editor layout so two editor groups fit. open: files open in groups A, B. */
const wsPanel = (open) => (b) => {
  const sb = F(b, { name: 'Workspace panel', w: 220, h: 100, H: 'fill', dir: 'v', fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 1, 0, 0], clipC: true });
  const s1 = F(sb, { name: 'My workspace', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [8, 8, 10, 8], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  const h = row(s1, { ai: 'center', g: 4, p: [0, 0, 0, 4] });
  I(h, 'user', 'text/muted', 13);
  const sw = F(h, { name: 'Workspace switcher', w: 100, h: 24, W: 'hug', dir: 'h', g: 4, ai: 'center', p: [0, 6, 0, 4], r: 6 });
  T(sw, 'My workspace', 'Title/Section'); I(sw, 'chevron-down', 'text/muted', 12);
  spacer(h); iconBtn(h, 'ellipsis', 'Ghost', 'sm');
  set(U(s1, 'Input', { State: 'Default', Value: 'Search files' }), { sizingH: 'fill', height: 24 });
  set(btn(s1, ['Add new', 'Secondary', 'plus', 'sm']), { sizingH: 'fill' });
  const f = (n, ic) => [1, ic, n, { leaf: true, active: open[0] === n, ic: open.includes(n) ? 'accent/lake' : undefined, right: open.length > 1 && open.includes(n) ? (open.indexOf(n) === 0 ? 'A' : 'B') : undefined }];
  tree(s1, [[0, 'folder-open', 'Sales', { open: true }], f('orders_by_region.sql', 'file-code'), f('margin_by_plan.sql', 'file-code'), f('returns_check.sql', 'file-code'),
    [0, 'folder-open', 'ML', { open: true }], f('churn_features.ipynb', 'notebook-pen'), f('feature_checks.sql', 'file-code'), [0, 'folder', 'Finance']]);
  const s3 = F(sb, { name: 'Database explorer', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 6, p: [8, 8, 10, 8], clipC: true });
  const h3 = row(s3, { ai: 'center', g: 4, p: [0, 0, 0, 4] }); T(h3, 'Database explorer', 'Title/Section'); spacer(h3); iconBtn(h3, 'refresh-cw', 'Ghost', 'sm');
  tree(s3, [[0, 'database', 'default_catalog', { open: true }], [1, 'layers', 'sales_db', { open: true }], [2, null, 'Tables', { open: true, right: '12' }],
    [3, 'table', 'customers', { leaf: true }], [3, 'table', 'orders', { leaf: true }], [3, 'table', 'regions', { leaf: true }], [2, null, 'Views', { right: '4' }],
    [1, 'layers', 'finance_db'], [1, 'layers', 'ml_db'], [0, 'cloud', 'snowflake_prod']]);
};

/** Tab strip of one editor group. tabsList: [name, icon, unsaved]. The focused group marks its active tab with a lake line. */
function groupTabs(g, tabsList, active, o = {}) {
  const tw = o.tabW || 150;
  const s = F(g, { name: 'Open files', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 6, 0, 6], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  tabsList.forEach(([name, icon, unsaved], i) => {
    const on = name === active;
    set(U(s, 'Editor tab', { State: on ? 'Active' : 'Default', Label: name, Icon: icon, Unsaved: !!unsaved, 'Show menu': on, 'Show close': !unsaved }), { width: tw });
    if (on && o.focused) R(s, { w: tw - 12, h: 2, x: 12 + i * (tw + 2), y: 0, r: 1, fill: 'accent/lake', absolute: true, name: 'Focused group' });
  });
  iconBtn(s, 'plus', 'Ghost', 'sm');
  spacer(s);
  iconBtn(s, o.splitIcon || 'columns-2', 'Ghost', 'sm');
  iconBtn(s, 'ellipsis', 'Ghost', 'sm');
  return s;
}
function runSplit(p) {
  const run = F(p, { name: 'Run', w: 52, h: 24, W: 'hug', dir: 'h', r: 7, fill: 'action/primary', clipC: true });
  const a = F(run, { name: 'Run statement', w: 30, h: 24, dir: 'h', ai: 'center', jc: 'center' }); I(a, 'play', 'text/inverse', 12);
  R(run, { w: 1, h: 24, fill: '#FFFFFF4D', name: 'Split' });
  const c = F(run, { name: 'Run options', w: 22, h: 24, dir: 'h', ai: 'center', jc: 'center' }); I(c, 'chevron-down', 'text/inverse', 12);
  return run;
}
function ctxPicker(p, icon, label) {
  const f = F(p, { name: label, w: 80, h: 24, W: 'hug', dir: 'h', g: 5, ai: 'center', p: [0, 6, 0, 6], r: 6 });
  I(f, icon, 'text/muted', 12); T(f, label, 'Caption', { c: 'text/secondary' }); I(f, 'chevron-down', 'text/muted', 11);
  return f;
}
/** Per-group context: each group runs with its own role and database. */
function groupContext(g, o = {}) {
  const r = F(g, { name: 'Group context', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 10] });
  runSplit(r); iconBtn(r, 'sparkle', 'Ghost', 'sm');
  T(r, o.saved || 'Saved', 'Caption', { c: 'text/muted', trunc: true, W: 'hug' });
  spacer(r);
  rolePill(r, o.role || 'ANALYST', { solid: true });
  ctxPicker(r, 'database', o.db || 'sales_db');
  return r;
}
const Q_A = ['-- Net revenue by region, last full quarter', 'SELECT r.region_name,', '       COUNT(o.order_id) AS orders,', '       SUM(o.amount) AS revenue,',
  '       AVG(o.amount) AS avg_order', 'FROM sales_db.orders o', 'JOIN sales_db.regions r ON r.region_id = o.region_id',
  "WHERE o.order_date >= '2026-07-01'", "  AND o.order_date <  '2026-10-01'", 'GROUP BY r.region_name', 'ORDER BY revenue DESC;'];
const Q_B = ['-- Margin by membership plan, 2026 to date', 'SELECT c.plan,', '       COUNT(DISTINCT c.customer_id) AS customers,', '       SUM(o.amount - o.cost) AS margin,',
  '       ROUND(100 * SUM(o.amount - o.cost)', '             / SUM(o.amount), 1) AS margin_pct', 'FROM sales_db.orders o', 'JOIN sales_db.customers c USING (customer_id)',
  "WHERE o.order_date >= '2026-01-01'", 'GROUP BY c.plan', 'ORDER BY margin DESC;'];
const COLS_A = [{ l: 'REGION_NAME', t: 'text', note: '6 unique' }, { l: 'ORDERS', t: 'num', w: 84, hist: [2, 3, 1, 4, 6, 3], note: '2.2K – 18.2K' },
  { l: 'REVENUE', t: 'num', w: 112, hist: [3, 2, 4, 2, 5, 3], note: '0.40M – 4.81M' }, { l: 'AVG_ORDER', t: 'num', w: 92, hist: [1, 4, 6, 3, 2, 1], note: '183 – 271' }];
const ROWS_A = [['North America', '18,204', '4,812,330.00', '264.36'], ['Europe', '15,880', '3,904,118.50', '245.85'], ['Asia Pacific', '12,310', '3,120,904.20', '253.53'],
  ['Latin America', '6,022', '1,310,550.00', '217.63'], ['Middle East', '3,118', '842,300.75', '270.14']];
const COLS_B = [{ l: 'PLAN', t: 'text', note: '5 unique' }, { l: 'CUSTOMERS', t: 'num', w: 92, hist: [5, 3, 2, 1, 1], note: '310 – 412K' },
  { l: 'MARGIN', t: 'num', w: 112, hist: [2, 5, 3, 1, 1], note: '0.1M – 6.2M' }, { l: 'MARGIN_PCT', t: 'num', w: 92, hist: [1, 2, 5, 3, 1], note: '8.4 – 31.0' }];
const ROWS_B = [['Gold', '84,120', '6,204,880.10', '31.0'], ['Silver', '211,904', '4,118,302.00', '24.6'], ['Enterprise', '310', '2,940,115.40', '28.2'],
  ['Bronze', '412,077', '1,802,660.75', '15.3'], ['Free trial', '96,433', '120,904.20', '8.4']];

/** Result panel of one group. o: { cols, rows, when, rowsLabel, ms, collapsed } */
function groupResults(g, o) {
  const p = F(g, { name: 'Results', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  tabs(p, [['Results']], 0, (r) => { T(r, o.when || 'Ran 2 min ago', 'Caption', { c: 'text/muted' }); iconBtn(r, o.collapsed ? 'chevron-up' : 'minus', 'Ghost', 'sm'); }, { p: [0, 12] });
  if (o.collapsed) return p;
  const tb = F(p, { name: 'Result toolbar', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10, 0, 12] });
  segmented(tb, [['Table'], ['Chart']], 0); spacer(tb);
  iconBtn(tb, 'search', 'Ghost', 'sm'); iconBtn(tb, 'columns-3', 'Ghost', 'sm');
  T(tb, o.rowsLabel || '6 rows', 'Caption', { c: 'text/secondary' }); T(tb, '·', 'Caption', { c: 'text/muted' }); T(tb, o.ms || '184 ms', 'Caption', { c: 'text/secondary', tnum: true });
  iconBtn(tb, 'download', 'Ghost', 'sm');
  resultGrid(p, o.cols, o.rows, { hist: o.hist !== false });
  return p;
}
/** One editor group: tabs, context, editor, results. */
function editorGroup(parent, o) {
  const g = F(parent, { name: o.name, w: o.w || 100, h: 100, W: o.w ? 'fixed' : 'fill', H: o.H || 'fill', dir: 'v', clipC: true });
  groupTabs(g, o.tabs, o.active, { focused: o.focused, tabW: o.tabW, splitIcon: o.splitIcon });
  groupContext(g, o);
  const ed = F(g, { name: 'Editor', w: 100, h: 100, W: 'fill', H: o.H === 'hug' ? 'hug' : 'fill', dir: 'v', clipC: true });
  code(ed, o.lines, { hl: o.hl });
  if (o.results) groupResults(g, o.results);
  return g;
}
/** Vertical splitter between groups. state: 'rest' | 'hover' | 'drag' */
function splitter(parent, state = 'rest') {
  const on = state !== 'rest';
  const s = F(parent, { name: `Splitter · ${state}`, w: 7, h: 100, H: 'fill', dir: 'v', ai: 'center', jc: 'center', fill: on ? 'accent/lake-subtle' : 'bg/subtle', stroke: 'border/default', strokeSides: [0, 1, 0, 1] });
  R(s, { w: 3, h: 28, r: 2, fill: on ? 'accent/lake' : 'border/strong', name: 'Grip' });
  return s;
}
/** Splitter between stacked groups. */
function hSplitter(parent) {
  const s = F(parent, { name: 'Splitter · horizontal', w: 100, h: 7, W: 'fill', dir: 'h', ai: 'center', jc: 'center', fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 1, 0] });
  R(s, { w: 28, h: 3, r: 2, fill: 'border/strong', name: 'Grip' });
  return s;
}
function historySpan(content) {
  const p = F(content, { name: 'Query history', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  tabs(p, [['Query history']], 0, (r) => { segmented(r, [['Current file'], ['All files']], 1); iconBtn(r, 'minus', 'Ghost', 'sm'); }, { p: [0, 12] });
  for (const [ok, when, ms, file, q, id, sel] of [[true, '2 min ago', '184 ms', 'orders_by_region.sql', 'SELECT r.region_name, COUNT(o.order_id) AS orders, SUM(o.amount) AS revenue …', '01bc7b63-0a10', true],
    [true, '3 min ago', '412 ms', 'margin_by_plan.sql', 'SELECT c.plan, COUNT(DISTINCT c.customer_id) AS customers, SUM(o.amount - o.cost) …', '01bc7b5e-0a10'],
    [false, '1 h ago', '53 ms', 'orders_by_region.sql', 'SELECT * FROM sales_db.order LIMIT 10;', '01bc7b29-0a10']]) {
    const r = F(p, { name: when, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 12], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0], fill: sel ? 'bg/selected' : null });
    R(r, { type: 'ellipse', w: 6, h: 6, fill: ok ? 'status/success' : 'status/danger', name: 'Status' });
    T(r, when, 'Caption', { c: 'text/muted', w: 64 }); T(r, ms, 'Caption', { c: 'text/secondary', w: 48, align: 'right', tnum: true });
    T(r, file, 'Caption', { c: 'text/secondary', w: 130, W: 'fixed', trunc: true });
    T(r, q, 'Mono', { c: 'text/primary', W: 'fill', trunc: true, align: 'left' }); T(r, id, 'Mono', { c: 'text/muted' });
  }
  return p;
}
function statusBar(content, right) {
  const r = F(content, { name: 'Status bar', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 4, p: [0, 6], stroke: 'border/default', strokeSides: [1, 0, 0, 0], fill: 'bg/subtle' });
  iconBtn(r, 'panel-left', 'Ghost', 'sm'); iconBtn(r, 'panel-bottom', 'Ghost', 'sm'); spacer(r);
  for (const t of right) T(r, t, 'Caption', { c: 'text/muted' });
  iconBtn(r, 'keyboard', 'Ghost', 'sm');
  return r;
}
const TABS_A = [['orders_by_region.sql', 'file-code'], ['returns_check.sql', 'file-code']];
const TABS_B = [['margin_by_plan.sql', 'file-code', true], ['churn_features.ipynb', 'notebook-pen']];
const WS_OPTS = (crumb, open = ['orders_by_region.sql', 'margin_by_plan.sql']) => ({ area: 'data', title: 'Workspaces', collapsed: true, crumbs: ['Workspaces', 'My workspace', crumb], customSidebar: wsPanel(open) });

// Screen geometry with the collapsed rail: surface x 60–1432, y 52–892; the workspace panel takes x 60–280.
const SPLIT_X = 280; // left edge of the editor groups
/** Two groups side by side. */
function sideBySide(name, o = {}) {
  const r = K.screen(name, WS_OPTS('orders_by_region.sql'));
  const groups = F(r.content, { name: 'Editor groups', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', clipC: true });
  editorGroup(groups, { name: 'Group A', w: o.wA || 572, tabs: TABS_A, active: 'orders_by_region.sql', focused: true, lines: Q_A, saved: 'Saved 2 min ago', tabW: 150,
    results: { cols: COLS_A, rows: ROWS_A, when: 'Ran 2 min ago' } });
  splitter(groups, o.splitter || 'rest');
  editorGroup(groups, { name: 'Group B', tabs: TABS_B, active: 'margin_by_plan.sql', lines: Q_B, saved: 'Unsaved changes', role: 'FINANCE', tabW: 150,
    results: { cols: COLS_B, rows: ROWS_B, when: 'Ran 3 min ago', rowsLabel: '5 rows', ms: '412 ms' } });
  historySpan(r.content);
  statusBar(r.content, ['2 groups', '·', 'Ln 9, Col 34', '·', 'SQL   ']);
  return r;
}

// ---------------- 02s–02v ----------------
/** 02s: two editor groups, each with its own tabs, role, database, Run and results. The splitter shows its hover state. */
export function wsSplit() {
  const { screen: sc } = sideBySide('02s Workspaces · Split editors', { splitter: 'hover' });
  const tip = U(sc, 'Tooltip', { Text: 'Drag to resize · Double-click to make equal' });
  set(tip, { absolute: true, x: SPLIT_X + 572 + 14, y: 300 });
}
/** 02t: dragging the splitter. A lake line follows the pointer; widths are shown live; no group gets narrower than 360 px. */
export function wsSplitDrag() {
  const { screen: sc } = sideBySide('02t Workspaces · Resize split', { splitter: 'drag', wA: 620 });
  const x = SPLIT_X + 620 + 2;
  R(sc, { w: 2, h: 840, x, y: 52, fill: 'accent/lake', absolute: true, name: 'Drag line' });
  const pill = floating(sc, { name: 'Width readout', w: 172, x: x - 86, y: 380, p: [5, 10], g: 0, r: 8 });
  const pr = row(pill, { ai: 'center', jc: 'center', g: 5 });
  T(pr, '54%', 'Caption/Medium', { tnum: true }); T(pr, '620 px', 'Caption', { c: 'text/muted', tnum: true }); T(pr, '·', 'Caption', { c: 'text/muted' });
  T(pr, '46%', 'Caption/Medium', { tnum: true }); T(pr, '525 px', 'Caption', { c: 'text/muted', tnum: true });
  // minimum width guards: 360 px from each outer edge of the editor area (280–1432)
  for (const gx of [SPLIT_X + 360, 1432 - 360]) {
    R(sc, { w: 1, h: 700, x: gx, y: 150, fill: '#1A66CC52', absolute: true, name: 'Min width guard' });
    const t = floating(sc, { name: 'Guard label', w: 84, x: gx - 42, y: 140, p: [2, 6], g: 0, r: 6 });
    T(t, 'Min 360 px', 'Caption', { c: 'accent/lake', align: 'center', W: 'fill' });
  }
}
/** 02u: one group; a tab is dragged over the editor. Drop targets appear; the right half is highlighted. */
export function wsDragTab() {
  const r = K.screen('02u Workspaces · Drag a tab to split', WS_OPTS('orders_by_region.sql', ['orders_by_region.sql']));
  const sc = r.screen;
  const groups = F(r.content, { name: 'Editor groups', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', clipC: true });
  editorGroup(groups, { name: 'Group A', tabs: [...TABS_A, ['margin_by_plan.sql', 'file-code', true]], active: 'orders_by_region.sql', focused: true, lines: Q_A, saved: 'Saved 2 min ago', tabW: 150,
    results: { cols: [...COLS_A, { l: 'FIRST_ORDER', t: 'date', w: 116, hist: [6, 1, 1, 1, 1, 1], note: 'Jul 1 – Jul 2' }], rows: ROWS_A.map((x) => [...x, '2026-07-01']), when: 'Ran 2 min ago' } });
  historySpan(r.content);
  statusBar(r.content, ['Ln 9, Col 34', '·', 'SQL   ']);
  const top = 52 + 36 + 36, bottom = 470, mid = Math.round((SPLIT_X + 1432) / 2);
  R(sc, { w: 1432 - mid - 8, h: bottom - top - 8, x: mid + 2, y: top + 4, r: 8, fill: '#1A66CC1A', stroke: 'accent/lake', sw: 1.5, dashes: [5, 4], absolute: true, name: 'Drop zone · right half' });
  const lab = floating(sc, { name: 'Drop label', w: 260, x: mid + Math.round((1432 - mid) / 2) - 130, y: top + 24, p: [6, 10], g: 2, r: 8 });
  T(lab, 'Split right', 'Body/Medium', { align: 'center', W: 'fill' }); T(lab, 'Opens margin_by_plan.sql beside this file', 'Caption', { c: 'text/muted', align: 'center', W: 'fill' });
  const cx = mid, cy = Math.round((top + bottom) / 2);
  const pad = floating(sc, { name: 'Drop targets', w: 106, x: cx - 53, y: cy - 53, p: 8, g: 0, r: 12 });
  const grid = F(pad, { name: 'Targets', w: 90, h: 90, dir: 'v', g: 4 });
  const cell = (p, on, ic, nm) => { const c = F(p, { name: nm, w: 26, h: 26, r: 6, dir: 'h', ai: 'center', jc: 'center', fill: on ? 'accent/lake' : 'bg/muted', stroke: on ? null : 'border/default' }); I(c, ic, on ? 'text/inverse' : 'text/muted', 13); };
  for (const [ri, cells] of [[0, [null, ['arrow-up', 'Split up'], null]], [1, [['arrow-left', 'Split left'], ['square', 'Open here'], ['arrow-right', 'Split right']]], [2, [null, ['arrow-down', 'Split down'], null]]]) {
    const rr = F(grid, { name: `Row ${ri}`, w: 90, h: 26, dir: 'h', g: 4 });
    for (const c of cells) { if (!c) F(rr, { name: 'empty', w: 26, h: 26 }); else cell(rr, c[1] === 'Split right', c[0], c[1]); }
  }
  const ghost = floating(sc, { name: 'Dragged tab', w: 156, x: mid + 170, y: cy + 40, p: 0, g: 0, r: 8 });
  set(U(ghost, 'Editor tab', { State: 'Active', Label: 'margin_by_plan.sql', Icon: 'file-code', Unsaved: true, 'Show menu': false, 'Show close': false }), { width: 156 });
  R(sc, { w: 148, h: 26, x: SPLIT_X + 6 + 2 * 152, y: 52 + 5, r: 6, fill: 'bg/muted', stroke: 'border/strong', dashes: [3, 3], absolute: true, name: 'Tab slot' });
}
/** 02v: split down. The top group's results are collapsed; the tab ⋯ menu shows split and group commands. */
export function wsSplitDown() {
  const r = K.screen('02v Workspaces · Split down and editor menu', WS_OPTS('orders_by_region.sql'));
  const sc = r.screen;
  const stack = F(r.content, { name: 'Editor groups', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  editorGroup(stack, { name: 'Group A · top', H: 'hug', tabs: TABS_A, active: 'orders_by_region.sql', focused: true, lines: Q_A, saved: 'Saved 2 min ago', tabW: 150, splitIcon: 'rows-2',
    results: { collapsed: true, when: 'Ran 2 min ago · 6 rows' } });
  hSplitter(stack);
  editorGroup(stack, { name: 'Group B · bottom', tabs: TABS_B, active: 'margin_by_plan.sql', lines: Q_B.slice(0, 6), saved: 'Unsaved changes', role: 'FINANCE', tabW: 150, splitIcon: 'rows-2',
    results: { cols: COLS_B, rows: ROWS_B.slice(0, 4), when: 'Ran 3 min ago', rowsLabel: '5 rows', ms: '412 ms', hist: false } });
  statusBar(r.content, ['2 groups', '·', 'Ln 4, Col 12', '·', 'SQL   ']);
  const mx = SPLIT_X + 6 + 150 - 47, my = 52 + 7;
  focusRing(sc, mx, my, 22, 22, 6);
  popMenu(sc, { name: 'Editor menu', x: mx, y: my + 28, w: 260, items: [['#', 'Split editor'], ['Split right', 'columns-2', '⌘\\'], ['Split down', 'rows-2', '⌘K ⌘\\', { hover: true }], '-',
    ['#', 'Group'], ['Move to other group', 'arrow-right', '⌃⌘→'], ['Join groups', 'minimize-2'], ['Close group', 'x', '⌘K W'], '-', ['Rename', 'pencil'], ['Close', 'x', '⌘W']] });
}
LIST.push('wsSplit', 'wsSplitDrag', 'wsDragTab', 'wsSplitDown');

// ---------------- Astro: the assistant panel in LakeSpace ----------------
// Default 352 px wide (min 320, max 720). The panel is the screen's inspector: x 1080–1432.
const AW = 352, AX = 1432 - AW;

/** Workspaces page with Astro open on the right. */
function astroBase(name, o = {}) {
  const r = K.screen(name, { area: 'data', title: 'Workspaces', astroOpen: true, crumbs: ['Workspaces', 'My workspace', 'orders_by_region.sql'], customSidebar: wsPanel(['orders_by_region.sql']), inspector: true, inspectorW: AW });
  const g = F(r.content, { name: 'Editor group', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  groupTabs(g, [['orders_by_region.sql', 'file-code', !!o.diff], ['margin_by_plan.sql', 'file-code']], 'orders_by_region.sql', { focused: true, tabW: 150 });
  groupContext(g, { saved: o.diff ? 'Unsaved' : 'Saved 2 min ago' });
  if (o.diff) {
    const rv = F(g, { name: 'Review bar', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 12], fill: 'accent/lake-subtle', stroke: 'border/default', strokeSides: [1, 0, 1, 0] });
    I(rv, 'sparkle', 'accent/lake', 14); T(rv, 'Astro proposed a rewrite', 'Body/Medium', { W: 'fill', trunc: true });
    T(rv, '+1', 'Caption', { c: 'status/success' }); T(rv, '−1', 'Caption', { c: 'status/danger' });
    btn(rv, ['Deny', 'Secondary', null, 'sm']); btn(rv, ['Approve', 'Primary', 'check', 'sm']);
    const ed = F(g, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
    diffBlock(ed, [[' ', 1, 1, '-- Net revenue by region, last full quarter'], [' ', 2, 2, 'SELECT r.region_name,'], [' ', 3, 3, '       COUNT(o.order_id) AS orders,'],
      ['-', 4, null, '       SUM(o.amount) AS revenue,'], ['+', null, 4, '       SUM(o.amount - o.discount) AS revenue,'],
      [' ', 5, 5, '       AVG(o.amount) AS avg_order'], [' ', 6, 6, 'FROM sales_db.orders o'], [' ', 7, 7, 'JOIN sales_db.regions r'], [' ', 8, 8, '  ON r.region_id = o.region_id'],
      [' ', 9, 9, "WHERE o.order_date >= '2026-07-01'"], [' ', 10, 10, "  AND o.order_date <  '2026-10-01'"], [' ', 11, 11, 'GROUP BY r.region_name'], [' ', 12, 12, 'ORDER BY revenue DESC;']]);
  } else {
    const ed = F(g, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
    code(ed, Q_A, { hl: o.hl });
  }
  groupResults(g, { cols: COLS_A.slice(0, 3), rows: ROWS_A.map((x) => x.slice(0, 3)), when: o.diff ? 'From your last run' : 'Ran 2 min ago' });
  statusBar(r.content, ['Ln 9, Col 34', '·', 'SQL   ']);
  const panel = astroPanel(r.inspector, o);
  return { ...r, ...panel };
}
/** Panel chrome: header, a scrolling thread and the composer. Returns { thread, composer }.
 * o: { title, histOpen, busy, draft: [lines], chips: [[kind, label, meta]], openPicker, mode, resizeHover, hint } */
function astroPanel(ins, o = {}) {
  const h = F(ins, { name: 'Astro header', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 14], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  const mk = F(h, { name: 'Astro mark', w: 24, h: 24, r: 7, dir: 'h', ai: 'center', jc: 'center', fill: 'accent/lake' }); I(mk, 'sparkle', 'text/inverse', 13);
  const tc = F(h, { name: 'Title', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v' });
  T(tc, o.title || 'New chat', 'Body/Medium', { trunc: true, W: 'fill' });
  const tr = row(tc, { ai: 'center', g: 4 });
  I(tr, 'shield-check', 'status/success', 11); T(tr, 'Astro · orders_by_region.sql', 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  const hb = (icon, name, on) => { const b = F(h, { name, w: 22, h: 22, r: 6, dir: 'h', ai: 'center', jc: 'center', fill: on ? 'bg/muted' : null }); I(b, icon, on ? 'text/primary' : 'text/secondary', 14); return b; };
  hb('history', 'Chat history', o.histOpen); hb('square-pen', 'New chat'); hb('x', 'Close assistant');
  const thread = F(ins, { name: 'Thread', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: [14, 14, 8, 14], clipC: true });
  const comp = composer(ins, o);
  R(ins, { w: 4, h: 40, x: 0, y: 380, r: 2, fill: o.resizeHover ? 'accent/lake' : 'border/strong', absolute: true, name: 'Resize assistant panel' });
  if (o.resizeHover) R(ins, { w: 2, h: 840, x: 0, y: 0, fill: 'accent/lake', absolute: true, name: 'Resize edge' });
  return { thread, composer: comp };
}
/** Multi-row composer: attachments, a text area of at least three rows that grows to eight, then the toolbar. The note sits under it. */
function composer(parent, o = {}) {
  const cw = F(parent, { name: 'Composer area', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [6, 12, 10, 12] });
  const focus = !!(o.draft || o.focus);
  const comp = F(cw, { name: 'Composer', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [8, 8, 8, 8], r: 12, fill: 'bg/surface', stroke: focus ? 'accent/lake' : 'border/strong', sw: focus ? 1.5 : 1 });
  if (o.chips) {
    const cr = F(comp, { name: 'Attachments', w: 100, h: 26, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 6 });
    for (const [kind, label, meta, st] of o.chips) attachChip(cr, kind, label, meta, st);
  }
  const lines = o.draft || [];
  const ta = F(comp, { name: 'Text area', w: 100, h: Math.max(60, lines.length * 20), W: 'fill', dir: 'v', g: 0, p: [2, 4, 0, 4] });
  if (!lines.length) T(ta, o.busy ? 'Astro is working. You can still type.' : 'Ask about this file, your data or SQL', 'Body', { c: 'text/muted', W: 'fill' });
  lines.forEach((l, k) => {
    const r = F(ta, { name: 'Line', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', g: 0 });
    T(r, l, 'Body', { c: 'text/primary' });
    if (k === lines.length - 1) R(r, { w: 1.5, h: 16, fill: 'accent/lake', name: 'Caret' });
  });
  const tb = F(comp, { name: 'Toolbar', w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 2 });
  const tool = (icon, name) => { const b = F(tb, { name, w: 26, h: 26, r: 7, dir: 'h', ai: 'center', jc: 'center', fill: o.openPicker === name ? 'bg/muted' : null }); I(b, icon, 'text/secondary', 14); };
  tool('paperclip', 'Add file'); tool('at-sign', 'Add context');
  const pick = (icon, label, nm) => { const f = F(tb, { name: nm, w: 40, h: 26, W: 'hug', dir: 'h', g: 4, ai: 'center', p: [0, 6], r: 7, fill: o.openPicker === nm ? 'bg/muted' : null }); I(f, icon, 'text/muted', 12); if (label) T(f, label, 'Caption', { c: 'text/secondary' }); I(f, 'chevron-down', 'text/muted', 10); };
  pick('cpu', o.model || 'Default model', 'Model'); pick('shield', null, 'Approval mode');
  spacer(tb);
  const send = F(tb, { name: o.busy ? 'Stop generating' : 'Send message', w: 26, h: 26, r: 8, dir: 'h', ai: 'center', jc: 'center', fill: o.busy ? 'text/primary' : lines.length ? 'action/primary' : 'bg/muted' });
  if (o.busy) R(send, { w: 9, h: 9, r: 2, fill: 'bg/surface', name: 'Stop' }); else I(send, 'arrow-up', lines.length ? 'text/inverse' : 'text/disabled', 14);
  const n = F(cw, { name: 'Note', w: 100, h: 16, W: 'fill', dir: 'h', ai: 'center', jc: 'center', g: 4 });
  T(n, 'Astro can make mistakes. Double-check what matters.', 'Caption', { c: 'text/muted' });
  return comp;
}
/** Composer attachment. kind: 'query' | 'file' | 'table'. st: 'uploading' | 'error' */
function attachChip(p, kind, label, meta, st) {
  const icon = { query: 'file-code', file: 'file-spreadsheet', table: 'table', pdf: 'file-text' }[kind] || 'file';
  const f = F(p, { name: label, w: 40, h: 26, W: 'hug', dir: 'h', g: 5, ai: 'center', p: [0, 4, 0, 7], r: 7, fill: st === 'error' ? 'status/danger-bg' : 'bg/subtle', stroke: 'border/default' });
  I(f, st === 'uploading' ? 'loader-circle' : icon, st === 'error' ? 'status/danger' : 'accent/lake', 12);
  T(f, label, 'Caption/Medium'); if (meta) T(f, meta, 'Caption', { c: st === 'error' ? 'status/danger' : 'text/muted', tnum: true });
  I(f, 'x', 'text/muted', 11);
  return f;
}
/** Attached query: chip in the composer, card on the sent message. */
function queryChip(p, [file, ctx, lines]) {
  const f = F(p, { name: file, w: 40, h: 26, W: 'hug', dir: 'h', g: 6, ai: 'center', p: [0, 8, 0, 8], r: 7, fill: 'bg/surface', stroke: 'border/default' });
  I(f, 'file-code', 'accent/lake', 13); T(f, file, 'Caption/Medium'); T(f, ctx, 'Caption', { c: 'text/muted' }); T(f, lines, 'Caption', { c: 'text/muted', tnum: true });
  return f;
}
function userMsg(th, text, chip) {
  const w = F(th, { name: 'You', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', ai: 'max', g: 6 });
  if (chip) queryChip(w, chip);
  const b = F(w, { name: 'Message', w: 260, h: 20, H: 'hug', dir: 'v', p: [8, 12], r: 12, fill: 'bg/muted' });
  T(b, text, 'Body', { w: 236 });
}
/** Activity trace. o: { state: 'live'|'done', steps: [[icon, label, detail, 'done'|'running'|'wait']], summary, open, time, shimmer } */
function trace(th, o) {
  const t = F(th, { name: 'Activity trace', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v', g: 10 });
  const h = row(t, { ai: 'center', g: 6 });
  if (o.state === 'live') I(h, 'loader-circle', 'accent/lake', 14); else I(h, 'circle-check', 'status/success', 14);
  if (o.open) { T(h, 'Working', 'Body/Medium'); T(h, `${o.steps.length} steps`, 'Caption', { c: 'text/muted' }); spacer(h); }
  else T(h, o.summary, 'Body', { c: 'text/secondary', W: 'fill', trunc: true });
  T(h, o.time || '4 s', 'Caption', { c: 'text/muted', tnum: true }); I(h, o.open ? 'chevron-up' : 'chevron-down', 'text/muted', 12);
  if (!o.open) return t;
  const rail = F(t, { name: 'Run steps', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 0, p: [0, 0, 0, 0] });
  o.steps.forEach(([icon, label, detail, st], i) => {
    const r = F(rail, { name: label, w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', g: 10 });
    const lc = F(r, { name: 'Rail', w: 16, h: 20, H: 'hug', dir: 'v', ai: 'center', g: 2 });
    const dot = F(lc, { name: 'Mark', w: 16, h: 16, r: 8, dir: 'h', ai: 'center', jc: 'center', fill: st === 'running' ? 'accent/lake-subtle' : 'bg/surface', stroke: st === 'running' ? 'accent/lake' : 'border/strong' });
    I(dot, st === 'done' ? 'check' : icon, st === 'running' ? 'accent/lake' : st === 'done' ? 'text/secondary' : 'text/disabled', 10);
    if (i < o.steps.length - 1) R(lc, { w: 1, h: 22, fill: 'border/default', name: 'Line' });
    const c = F(r, { name: 'Text', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 1, p: [0, 0, 12, 0] });
    T(c, label, st === 'running' ? 'Body/Medium' : 'Body', { c: st === 'wait' ? 'text/muted' : 'text/primary' });
    if (detail) T(c, detail, detail.startsWith('sales_db') ? 'Mono' : 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
  });
  if (o.shimmer) {
    // The live line: a light band moves across it while Astro works. Drawn as the brighter middle words.
    const s = row(t, { ai: 'center', g: 4, p: [0, 0, 0, 26] });
    const [a, b, c] = o.shimmer;
    T(s, a, 'Caption', { c: 'text/disabled' }); T(s, b, 'Caption', { c: 'text/secondary' }); T(s, c, 'Caption', { c: 'text/disabled' });
  }
  return t;
}
/** Tool call card. status: Done | Running | Awaiting approval | Failed | Denied */
function toolCard(th, o) {
  const c = F(th, { name: `Tool · ${o.title}`, w: 100, h: 36, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: o.status === 'Awaiting approval' ? 'status/warning' : 'border/default', fill: 'bg/surface', clipC: true });
  const h = F(c, { name: 'Head', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10] });
  I(h, o.icon || 'terminal', 'text/muted', 14); T(h, o.title, 'Body/Medium', { W: 'fill', trunc: true });
  const tone = { Done: 'Success', Running: 'Info', 'Awaiting approval': 'Warning', Failed: 'Danger', Denied: 'Neutral', Approved: 'Success' }[o.status];
  U(h, 'Badge', { Tone: tone, Label: o.status });
  I(h, o.open ? 'chevron-up' : 'chevron-down', 'text/muted', 12);
  if (o.progress) {
    const p = F(c, { name: 'Progress', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [0, 10, 10, 10] });
    const bar = F(p, { name: 'Bar', w: 100, h: 4, W: 'fill', r: 2, fill: 'bg/muted', dir: 'h', clipC: true });
    R(bar, { w: 80, h: 4, r: 2, fill: 'accent/lake', name: 'Done' });
    T(p, o.progress, 'Caption', { c: 'text/muted' });
  }
  if (o.sql) {
    const s = F(c, { name: 'SQL preview', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 1, 0] });
    code(s, o.sql, { numbers: false, p: [8, 12] });
  }
  if (o.approve) {
    const a = F(c, { name: 'Approval', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [10, 10, 10, 10] });
    T(a, 'Read-only. Runs as ANALYST on sales_db.', 'Caption', { c: 'text/muted' });
    const r = row(a, { ai: 'center', g: 8 }); U(r, 'Checkbox', { Checked: 'Off' }); T(r, 'Always allow read-only queries in this conversation', 'Caption', { c: 'text/secondary', W: 'fill' });
    const b = row(a, { ai: 'center', g: 6 }); spacer(b); btn(b, ['Deny', 'Secondary', null, 'sm']); btn(b, ['Allow', 'Primary', null, 'sm']);
  }
  return c;
}
/** SQL code card. o: { lines, status 'Not run'|'Running'|'Success'|'Failed', rows, cols, meta, error, fix, ring } */
function codeCard(th, o) {
  const c = F(th, { name: 'Code card', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', fill: 'bg/surface', clipC: true });
  const h = F(c, { name: 'Head', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 10], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  T(h, 'SQL', 'Caption/Medium', { c: 'text/secondary' });
  U(h, 'Badge', { Tone: { 'Not run': 'Neutral', Running: 'Info', Success: 'Success', Failed: 'Danger' }[o.status], Label: o.status });
  spacer(h);
  btn(h, ['Copy', 'Ghost', 'copy', 'sm']); btn(h, ['Run', 'Secondary', 'play', 'sm']);
  code(c, o.lines, { p: [8, 0] });
  if (o.rows) {
    const rb = F(c, { name: 'Result', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    const m = F(rb, { name: 'Meta', w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10] });
    T(m, o.meta || '6 rows · 184 ms', 'Caption', { c: 'text/muted', W: 'fill' });
    resultGrid(rb, o.cols, o.rows, { rowH: 26 });
  }
  if (o.error) {
    const e = F(c, { name: 'Error', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [10, 10], fill: 'status/danger-bg', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    T(e, o.error, 'Caption', { c: 'status/danger', w: 300 });
    if (o.fix) btn(e, ['Fix with Astro', 'Secondary', 'sparkle', 'sm']);
  }
  return c;
}
function answer(th, text, w = 320) { T(th, text, 'Body', { w }); }
function sourceLine(th, label) {
  const r = row(th, { ai: 'center', g: 6 });
  I(r, 'badge-check', 'status/success', 13); T(r, 'Trusted', 'Caption/Medium', { c: 'status/success' }); T(r, '·', 'Caption', { c: 'text/muted' }); T(r, label, 'Caption', { c: 'text/secondary' });
}
function followUps(th, list) {
  const c = col(th, { g: 4 });
  for (const t of list) {
    const r = F(c, { name: t, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], r: 8, stroke: 'border/default' });
    I(r, 'arrow-right', 'text/muted', 12); T(r, t, 'Body', { c: 'text/secondary', W: 'fill', trunc: true });
  }
}
const CHIP = ['orders_by_region.sql', 'sales_db', '11 ln'];
const TW = 324; // thread width inside the 352 px panel

// ---------- thinking ----------
/** Thinking block. Live: streams the model's reasoning, newest line last with a caret, older lines fade.
 * Done: collapses to "Thought for N s"; opening it shows the full reasoning. o: { state: 'live'|'done', open, time, lines } */
function thinking(th, o) {
  const t = F(th, { name: o.state === 'live' ? 'Thinking · live' : 'Thought', w: 100, h: 24, W: 'fill', H: 'hug', dir: 'v', g: 8 });
  const h = F(t, { name: 'Head', w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 6 });
  if (o.state === 'live') { I(h, 'loader-circle', 'accent/lake', 14); T(h, 'Thinking', 'Body/Medium'); T(h, o.time, 'Caption', { c: 'text/muted', tnum: true }); }
  else { I(h, 'lightbulb', 'text/muted', 14); T(h, `Thought for ${o.time}`, 'Body', { c: 'text/secondary' }); }
  I(h, o.open ? 'chevron-up' : 'chevron-down', 'text/muted', 12);
  if (!o.open) return t;
  const c = F(t, { name: 'Reasoning', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [0, 0, 0, 12], stroke: o.state === 'live' ? 'accent/lake' : 'border/default', sw: 2, strokeSides: [0, 0, 0, 1] });
  o.lines.forEach((l, k) => {
    const last = k === o.lines.length - 1;
    const fade = o.state === 'live' && k === 0 && o.lines.length > 2;
    if (last && o.state === 'live') {
      const r = F(c, { name: 'Streaming', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', ai: 'max', g: 2, wrap: true });
      T(r, l, 'Caption', { c: 'text/secondary', w: TW - 40 });
      R(r, { w: 6, h: 12, r: 1, fill: 'accent/lake', name: 'Caret' });
    } else T(c, l, 'Caption', { c: fade ? 'text/disabled' : 'text/secondary', w: TW - 30 });
  });
  return t;
}
/** Answer text while it streams: text with a lake block caret at the end. */
function streaming(th, text) {
  const r = F(th, { name: 'Answer · streaming', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 4 });
  T(r, text, 'Body', { w: TW });
  R(r, { w: 7, h: 14, r: 1, fill: 'accent/lake', name: 'Caret' });
}

// ---------- tool calls ----------
const ST = {
  queued: { mark: 'circle-dashed', c: 'text/disabled', label: 'Queued' },
  running: { mark: 'loader-circle', c: 'accent/lake', label: 'Running' },
  done: { mark: 'circle-check', c: 'status/success', label: 'Done' },
  failed: { mark: 'circle-x', c: 'status/danger', label: 'Failed' },
  approval: { badge: ['Warning', 'Awaiting approval'] },
  approved: { mark: 'circle-check', c: 'status/success', label: 'Approved' },
  denied: { badge: ['Neutral', 'Denied'] },
  cancelled: { mark: 'circle-stop', c: 'text/muted', label: 'Cancelled' },
};
/** Tool call. o: { icon, title, target, status, time, open, input: [sql], inputText, output: { cols, rows, meta }, outText, error, retry, progress, approve, stop } */
function tool(th, o) {
  const st = ST[o.status];
  const warn = o.status === 'approval';
  const c = F(th, { name: `Tool · ${o.title} · ${o.status}`, w: 100, h: 36, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: warn ? 'status/warning' : o.status === 'failed' ? 'status/danger' : 'border/default', fill: 'bg/surface', clipC: true });
  const h = F(c, { name: 'Head', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 8] });
  const ti = F(h, { name: 'Tool icon', w: 22, h: 22, r: 6, dir: 'h', ai: 'center', jc: 'center', fill: 'bg/subtle' }); I(ti, o.icon || 'terminal', 'text/secondary', 12);
  const tt = F(h, { name: 'Title', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v' });
  T(tt, o.title, 'Body/Medium', { trunc: true, W: 'fill', c: o.status === 'cancelled' || o.status === 'denied' ? 'text/muted' : 'text/primary' });
  if (o.target) T(tt, o.target, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  if (st.badge) U(h, 'Badge', { Tone: st.badge[0], Label: st.badge[1] });
  else { I(h, st.mark, st.c, 13); T(h, o.time || st.label, 'Caption', { c: 'text/muted', tnum: true }); }
  if (o.stop) { const sb = F(h, { name: 'Stop tool', w: 22, h: 22, r: 6, dir: 'h', ai: 'center', jc: 'center', stroke: 'border/default' }); R(sb, { w: 8, h: 8, r: 2, fill: 'text/secondary', name: 'Stop' }); }
  I(h, o.open ? 'chevron-up' : 'chevron-down', 'text/muted', 12);
  if (o.progress) {
    const p = F(c, { name: 'Progress', w: 100, h: 24, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [0, 10, 10, 38] });
    const bar = F(p, { name: 'Bar', w: 100, h: 4, W: 'fill', r: 2, fill: 'bg/muted', dir: 'h', clipC: true });
    R(bar, { w: o.pct || 80, h: 4, r: 2, fill: 'accent/lake', name: 'Done' });
    T(p, o.progress, 'Caption', { c: 'text/muted' });
  }
  if (!o.open) return c;
  const sec = (label) => { const r = F(c, { name: label, w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], stroke: 'border/default', strokeSides: [1, 0, 0, 0] }); T(r, label, 'Caption/Medium', { c: 'text/muted', W: 'fill' }); return r; };
  if (o.input || o.inputText) {
    const r = sec('Input'); if (o.input) T(r, 'SQL', 'Caption', { c: 'text/muted' });
    if (o.input) { const s = F(c, { name: 'Input SQL', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', fill: 'bg/subtle' }); code(s, o.input, { numbers: false, p: [6, 12] }); }
    else T(F(c, { name: 'Input text', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', p: [0, 10, 8, 10] }), o.inputText, 'Caption', { c: 'text/secondary', w: TW - 24 });
  }
  if (o.output || o.outText) {
    const r = sec('Output'); if (o.output?.meta) T(r, o.output.meta, 'Caption', { c: 'text/muted', tnum: true });
    if (o.output) resultGrid(c, o.output.cols, o.output.rows, { rowH: 24 });
    else T(F(c, { name: 'Output text', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', p: [0, 10, 8, 10] }), o.outText, 'Caption', { c: 'text/secondary', w: TW - 24 });
  }
  if (o.error) {
    const e = F(c, { name: 'Error', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 4, p: [8, 10], fill: 'status/danger-bg', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    T(e, o.error, 'Caption', { c: 'status/danger', w: TW - 24 });
    if (o.retry) T(e, o.retry, 'Caption', { c: 'text/secondary', w: TW - 24 });
  }
  if (o.approve) {
    const a = F(c, { name: 'Approval', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [10, 10], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    T(a, o.approve, 'Caption', { c: 'text/secondary', w: TW - 24 });
    const r = row(a, { ai: 'center', g: 8 }); U(r, 'Checkbox', { Checked: 'Off' }); T(r, 'Always allow read-only queries in this conversation', 'Caption', { c: 'text/secondary', W: 'fill' });
    const b = row(a, { ai: 'center', g: 6 }); spacer(b); btn(b, ['Deny', 'Secondary', null, 'sm']); btn(b, ['Allow', 'Primary', null, 'sm']);
  }
  return c;
}
/** Several tools that ran together, folded into one card. items: [icon, title, target, status, time] */
function toolGroup(th, o) {
  const c = F(th, { name: 'Tool group', w: 100, h: 36, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', fill: 'bg/surface', clipC: true });
  const h = F(c, { name: 'Head', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10] });
  I(h, 'layers', 'text/muted', 13); T(h, o.summary, 'Body/Medium', { W: 'fill' }); T(h, o.time, 'Caption', { c: 'text/muted', tnum: true }); I(h, 'chevron-up', 'text/muted', 12);
  for (const [icon, title, target, status, time] of o.items) {
    const st = ST[status];
    const r = F(c, { name: title, w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 12], stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
    I(r, icon, 'text/muted', 12); T(r, title, 'Caption/Medium'); T(r, target, 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
    I(r, st.mark, st.c, 12); T(r, time, 'Caption', { c: 'text/muted', tnum: true });
  }
}

// ---------- welcome ----------
function greeting(th, o = {}) {
  F(th, { name: 'gap', w: 4, h: 20 });
  const mk = F(th, { name: 'Astro mark', w: 36, h: 36, r: 10, dir: 'h', ai: 'center', jc: 'center', fill: 'accent/lake' }); I(mk, 'sparkle', 'text/inverse', 18);
  F(th, { name: 'gap', w: 4, h: 2 });
  T(th, 'Good afternoon, Dwicky', 'Title/Page');
  T(th, "I'm Astro. I can explain, write and fix SQL, and look up the data ANALYST can see. I ask before running anything.", 'Body', { c: 'text/secondary', w: TW });
  const ctx = F(th, { name: 'Context', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 10], r: 10, fill: 'bg/subtle' });
  I(ctx, 'file-code', 'accent/lake', 15);
  const cc = F(ctx, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v' });
  T(cc, 'Looking at orders_by_region.sql', 'Body/Medium', { trunc: true, W: 'fill' }); T(cc, 'sales_db · 12 lines · saved 2 min ago', 'Caption', { c: 'text/muted' });
  if (o.short) return;
  const sg = col(th, { g: 0 });
  T(sg, 'Try asking', 'Caption', { c: 'text/muted' });
  for (const [ic, t] of [['file-code', 'Explain this SQL'], ['gauge', 'Check query performance'], ['table', 'Write a query on sales_db.returns']]) {
    const r = F(sg, { name: t, w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 10, stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
    I(r, ic, 'text/muted', 14); T(r, t, 'Body', { W: 'fill' }); I(r, 'arrow-right', 'text/muted', 12);
  }
}
function recent(th) {
  const rc = col(th, { g: 2 });
  const hr = row(rc, { ai: 'center' }); T(hr, 'Recent chats', 'Caption', { c: 'text/muted', W: 'fill' }); T(hr, 'View all', 'Caption', { c: 'accent/lake' });
  for (const [t, w] of [['Revenue by region last quarter', '5m ago'], ['Why is margin_by_plan slow?', '2h ago'], ['Explain the orders table', '3d ago']]) {
    const r = F(rc, { name: t, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 6], r: 6 });
    I(r, 'message-square', 'text/muted', 13); T(r, t, 'Body', { c: 'text/secondary', W: 'fill', trunc: true }); T(r, w, 'Caption', { c: 'text/muted' });
  }
}
const Q = 'Why is this higher than the finance revenue report for Q3?';
const THOUGHT = [
  'The user compares their Q3 revenue with the finance report. Their query sums o.amount.',
  'Finance usually reports revenue net of discounts and refunds. I should check how the finance definition is written before guessing.',
  'The revenue-definitions skill says net revenue = amount − discount, and refunds are booked in sales_db.returns, not in orders.',
  'So the gap could be discounts, refunds, or both. I will measure each one for Q3 instead of assuming',
];
const SQL_GROSS = ['SELECT SUM(amount) AS gross,', '       SUM(discount) AS discounts', 'FROM sales_db.orders', "WHERE order_date >= '2026-07-01'", "  AND order_date <  '2026-10-01';"];

/** A1: welcome. Header has history and new chat; the welcome says what Astro can do here and what it is looking at. */
export function astroEmpty() {
  const { thread, screen: sc } = astroBase('A1 Astro · Welcome', { resizeHover: true });
  greeting(thread);
  spacer(thread, 'v');
  recent(thread);
  const tip = U(sc, 'Tooltip', { Text: 'Resize assistant panel · 352 px' });
  set(tip, { absolute: true, x: AX - 206, y: 52 + 388 });
}
/** A2: thinking, live. The reasoning streams in; older lines fade, the newest ends in a caret. */
export function astroThinking() {
  const { thread } = astroBase('A2 Astro · Thinking, live preview', { busy: true, hl: 3, title: 'Revenue vs finance report, Q3' });
  userMsg(thread, Q, CHIP);
  thinking(thread, { state: 'live', open: true, time: '6 s', lines: THOUGHT });
}
/** A2b: thought finished. It folds to "Thought for 12 s"; here it is opened again. The answer streams below. */
export function astroThought() {
  const { thread } = astroBase('A2b Astro · Thought, opened, answer streaming', { busy: true, title: 'Revenue vs finance report, Q3' });
  userMsg(thread, Q);
  thinking(thread, { state: 'done', open: true, time: '12 s', lines: [THOUGHT[1], THOUGHT[2], 'Measured both: discounts are Rp 1.9 B and refunds Rp 0.4 B for Q3. Discounts explain most of the 4.2% gap.'] });
  toolGroup(thread, { summary: 'Ran 2 queries', time: '3.1 s', items: [['terminal', 'Run query', 'gross and discounts', 'done', '1.8 s'], ['terminal', 'Run query', 'refunds in returns', 'done', '1.3 s']] });
  streaming(thread, 'Finance reports revenue net of discounts. Your query sums the gross amount, so Q3 is 4.2% higher. Discounts account for');
}
/** A3: tool calls in a run: one opened with its input and output, one running with Stop, one queued. */
export function astroTools() {
  const { thread } = astroBase('A3 Astro · Tool calls', { busy: true, title: 'Revenue vs finance report, Q3' });
  userMsg(thread, Q);
  thinking(thread, { state: 'done', open: false, time: '12 s' });
  tool(thread, { icon: 'shield-check', title: 'Check the SQL', target: 'Valid · reads sales_db.orders', status: 'done', time: '0.2 s' });
  tool(thread, { icon: 'terminal', title: 'Run query', target: 'sales_db.orders · as ANALYST', status: 'done', time: '1.8 s', open: true, input: SQL_GROSS,
    output: { cols: [{ l: 'GROSS', t: 'num' }, { l: 'DISCOUNTS', t: 'num' }], rows: [['45,120,882,400', '1,904,210,050']], meta: '1 row · 1.8 s' } });
  tool(thread, { icon: 'terminal', title: 'Run query', target: 'sales_db.returns · as ANALYST', status: 'running', time: '4 s', stop: true, progress: 'Scanning 1.2M of 3.1M rows', pct: 110 });
  tool(thread, { icon: 'chart-line', title: 'Draw a chart', target: 'Gap by month', status: 'queued' });
}
/** A3b: approval and the other ends: a failed call that Astro retried, a call waiting for approval, and one you denied earlier. */
export function astroToolStates() {
  const { thread } = astroBase('A3b Astro · Approval, failed and denied', { busy: true, title: 'Revenue vs finance report, Q3' });
  tool(thread, { icon: 'terminal', title: 'Run query', target: 'sales_db.returns', status: 'failed', time: '30 s', open: true,
    error: 'Stopped after 30 s: the query scanned every partition.', retry: 'Astro retried with a date filter on returned_at.' });
  tool(thread, { icon: 'terminal', title: 'Run query', target: 'sales_db.returns · Q3 only', status: 'approval', open: true,
    input: ['SELECT SUM(refund_amount) AS refunds', 'FROM sales_db.returns', "WHERE returned_at >= '2026-07-01'", "  AND returned_at <  '2026-10-01';"],
    approve: 'Read-only. Runs as ANALYST on default_catalog.sales_db.' });
  tool(thread, { icon: 'user-cog', title: 'Change role', target: 'USE ROLE FINANCE', status: 'denied' });
}
/** A4: the answer with a SQL box, inline rows, the source line and follow-ups. The editor shows the proposed rewrite. */
export function astroAnswer() {
  const { thread } = astroBase('A4 Astro · Answer with SQL', { diff: true, title: 'Revenue vs finance report, Q3' });
  thinking(thread, { state: 'done', open: false, time: '12 s' });
  toolGroup(thread, { summary: 'Ran 3 queries', time: '6.2 s', items: [['terminal', 'Run query', 'gross and discounts', 'done', '1.8 s'], ['terminal', 'Run query', 'refunds, Q3 only', 'done', '2.6 s'], ['terminal', 'Run query', 'net by region', 'done', '1.8 s']] });
  answer(thread, 'Finance reports revenue net of discounts. Your query sums the gross amount, which is 4.2% higher for Q3. The rewrite in your editor subtracts discount.', TW);
  codeCard(thread, { status: 'Success', lines: ['SELECT r.region_name,', '       SUM(o.amount - o.discount)', '         AS revenue', 'FROM sales_db.orders o', 'JOIN sales_db.regions r', '  USING (region_id)', 'GROUP BY 1 ORDER BY 2 DESC;'],
    cols: [{ l: 'REGION_NAME', t: 'text' }, { l: 'REVENUE', t: 'num', w: 120 }], rows: [['North America', '4,610,204.10'], ['Europe', '3,741,880.00']], meta: '6 rows · 196 ms · first 2 shown' });
  sourceLine(thread, 'From a query on your data');
  followUps(thread, ['Show net revenue by month', 'Compare Q3 with Q2']);
}
/** A5: a statement failed; Astro offers to fix it. */
export function astroFailed() {
  const { thread } = astroBase('A5 Astro · Failed statement', { title: 'Returns per region, October' });
  userMsg(thread, 'Count returns per region for October', CHIP);
  thinking(thread, { state: 'done', open: false, time: '5 s' });
  answer(thread, 'Here is a query for October returns by region.', TW);
  codeCard(thread, { status: 'Failed', lines: ['SELECT r.region_name,', '       COUNT(*) AS returns', 'FROM sales_db.returns t', 'JOIN sales_db.regions r', '  ON r.region_id = t.region', "WHERE t.returned_at >= '2026-10-01'", 'GROUP BY r.region_name;'],
    error: "Unknown column 'region' in 'on clause'. The returns table has region_id.", fix: true });
}
/** A5b: a statement that changes data asks for confirmation before it runs. */
export function astroConfirmWrite() {
  const { thread, screen: sc } = astroBase('A5b Astro · Confirm SQL execution', { title: 'Test orders cleanup' });
  userMsg(thread, 'Remove the test orders I loaded this morning', CHIP);
  thinking(thread, { state: 'done', open: false, time: '7 s' });
  answer(thread, "214 rows have channel = 'test' and were loaded today at 08:12. Run this to delete them.", TW);
  codeCard(thread, { status: 'Not run', lines: ['DELETE FROM sales_db.orders', "WHERE channel = 'test'", "  AND created_at >= '2026-11-30';"] });
  K.dim(sc);
  K.dialog(sc, { title: 'Confirm SQL execution', desc: 'This SQL changes or removes data. Completed statements cannot be automatically undone.', tile: ['rose', 'triangle-alert'], w: 480, y: 220,
    footer: [['Cancel', 'Ghost'], ['Confirm and run', 'Danger']], body: (b) => {
      const cc = card(b, { p: 0, fill: 'bg/subtle' }); code(cc, ['DELETE FROM sales_db.orders', "WHERE channel = 'test'", "  AND created_at >= '2026-11-30';"], { p: [8, 0] });
      const r = row(b, { ai: 'center', g: 6 }); I(r, 'user-cog', 'text/muted', 13); T(r, 'Runs as ANALYST on default_catalog.sales_db', 'Caption', { c: 'text/secondary' });
    } });
}
// Header buttons are 22 px, 8 px apart, 10 px from the panel's right edge: close 1400, new chat 1370, history 1340.
const HIST_X = 1340, HDR_Y = 8 + 44 + 15;
/** A6: chat history popover from the header, with a row menu open. */
export function astroHistory() {
  const { thread, screen: sc } = astroBase('A6 Astro · Chat history', { histOpen: true, title: 'Revenue vs finance report, Q3' });
  userMsg(thread, Q, CHIP);
  thinking(thread, { state: 'done', open: false, time: '12 s' });
  answer(thread, 'Finance reports revenue net of discounts. Your query sums the gross amount, which is 4.2% higher for Q3.', TW);
  focusRing(sc, HIST_X, HDR_Y, 22, 22, 6);
  const m = floating(sc, { name: 'Chat history', w: 320, x: 1432 - 330, y: HDR_Y + 30, p: 0, g: 0, r: 12 });
  const hh = F(m, { name: 'Head', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [12, 12, 8, 12] });
  const ht = row(hh, { ai: 'center' }); T(ht, 'Chat history', 'Title/Section', { W: 'fill' }); btn(ht, ['New chat', 'Ghost', 'square-pen', 'sm']);
  set(U(hh, 'Input', { State: 'Default', Value: 'Search conversations' }), { sizingH: 'fill', height: 28 });
  const l = F(m, { name: 'List', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 1, p: [0, 6, 6, 6] });
  const grp = (t) => T(F(l, { name: t, w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', p: [0, 8] }), t, 'Caption', { c: 'text/muted' });
  grp('Today');
  for (const [t, w, on, hov] of [['Revenue vs finance report, Q3', 'just now', true], ['Revenue by region last quarter', '5m ago'], ['Why is margin_by_plan slow?', '2h ago', false, true]]) histRow(l, t, w, on, hov);
  grp('Earlier');
  for (const [t, w] of [['Explain the orders table', '3d ago'], ['Test orders cleanup', '3d ago']]) histRow(l, t, w);
  const lm = F(m, { name: 'Footer', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', jc: 'center', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  T(lm, 'Load more conversations', 'Caption', { c: 'text/secondary' });
  popMenu(sc, { name: 'Conversation menu', x: 1262, y: HDR_Y + 30 + 192, w: 160, items: [['Rename', 'pencil'], ['Delete', 'trash', null, { danger: true }]] });
}
function histRow(l, t, w, on, hov) {
  const r = F(l, { name: t, w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 4, 0, 8], r: 7, fill: on ? 'bg/selected' : hov ? 'bg/muted' : null });
  I(r, 'message-square', 'text/muted', 13); T(r, t, on ? 'Body/Medium' : 'Body', { c: 'text/primary', W: 'fill', trunc: true });
  if (hov) iconBtn(r, 'ellipsis', 'Ghost', 'sm'); else T(r, w, 'Caption', { c: 'text/muted' });
}
// Composer toolbar row: the panel ends at y 892; note 16 + gaps, so the toolbar sits at about y 832.
const TB_Y = 832;
/** A6b: the model picker in the composer. */
export function astroModels() {
  const { thread, screen: sc } = astroBase('A6b Astro · Model picker', { openPicker: 'Model', draft: ['Explain the join on line 7 and whether', 'it can drop orders without a region.'] });
  greeting(thread, { short: true });
  popMenu(sc, { name: 'Model menu', x: AX + 60, y: TB_Y - 236, w: 260, items: [['#', 'Model'], ['Default model', 'cpu', 'Admin default', { check: true }], '-',
    ['Claude Sonnet', null, 'Anthropic', { hover: true }], ['Claude Haiku', null, 'Anthropic'], ['GPT-4.1 mini', null, 'OpenAI'], ['Qwen3 32B', null, 'Self-hosted']], indent: true });
}
/** A6c: the approval mode picker in the composer. */
export function astroApproval() {
  const { thread, screen: sc } = astroBase('A6c Astro · Approval mode', { openPicker: 'Approval mode' });
  greeting(thread, { short: true });
  const m = floating(sc, { name: 'Approval mode menu', w: 300, x: AX + 40, y: TB_Y - 120, p: 4, g: 1, r: 10 });
  for (const [t, d, on] of [['Need approval', 'Read-only queries ask before running.', true], ['Always allow read-only', 'Read-only queries run without asking. Writes still ask.']]) {
    const r = F(m, { name: t, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 8, p: [8, 8], r: 6, fill: on ? null : 'bg/muted' });
    I(r, on ? 'shield' : 'shield-check', 'text/muted', 14);
    const c = F(r, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v', g: 2 }); T(c, t, 'Body'); T(c, d, 'Caption', { c: 'text/muted', W: 'fill' });
    if (on) I(r, 'check', 'accent/lake', 14);
  }
}
/** A7: writing a longer question. The text area grows row by row (up to eight, then it scrolls); files and a query are attached; @ opens context. */
export function astroComposer() {
  const { thread, screen: sc } = astroBase('A7 Astro · Writing a longer question', { openPicker: 'Add context', hint: true,
    chips: [['query', 'orders_by_region.sql', 'lines 4–12'], ['file', 'finance_q3.xlsx', '48 KB'], ['pdf', 'revenue_policy.pdf', 'Uploading 62%', 'uploading']],
    draft: ['Compare my Q3 revenue with the finance report in', 'finance_q3.xlsx. Use the definition in the policy', 'PDF, then tell me which rows differ and why.', '@'] });
  greeting(thread, { short: true });
  const m = floating(sc, { name: 'Context menu', w: 300, x: AX + 14, y: 352, p: 4, g: 1, r: 10 });
  K.menuSearch(m, 'Search files, tables and views');
  K.menuList(m, [['#', 'This workspace'], ['orders_by_region.sql', 'file-code', 'Open', { hover: true }], ['margin_by_plan.sql', 'file-code'], ['#', 'Tables'], ['sales_db.orders', 'table'], ['sales_db.returns', 'table'], ['#', 'Semantic views'], ['sales_analytics', 'layers']], {});
}
LIST.push('astroEmpty', 'astroThinking', 'astroThought', 'astroTools', 'astroToolStates', 'astroAnswer', 'astroFailed', 'astroConfirmWrite', 'astroHistory', 'astroModels', 'astroApproval', 'astroComposer');

/** A8: Astro components on one board: header, welcome, thinking, tool call states, composer states. Drawn in the grid slot after the last screen (02z). */
export function astroSpec() {
  const b = F(null, { name: 'A8 Astro · Components', w: 1440, h: 960, x: 0, y: 7 * 1160, fill: 'bg/surface', dir: 'v', g: 20, p: [28, 32], r: 12, clipC: true });
  T(b, 'Astro components', 'Title/Document');
  T(b, 'The pieces of the Astro panel and their states. Width is the 352 px panel minus 14 px padding on each side.', 'Body', { c: 'text/secondary' });
  const cols = F(b, { name: 'Columns', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', g: 16 });
  const column = (title, note) => { const c = F(cols, { name: title, w: TW + 8, h: 100, H: 'fill', dir: 'v', g: 10 }); T(c, title, 'Title/Section'); T(c, note, 'Caption', { c: 'text/muted', w: TW }); return c; };
  const label = (c, t) => T(c, t, 'Caption/Medium', { c: 'text/muted' });
  const c1 = column('Thinking', 'Live while the model reasons; folds to one line when the answer starts. Never shown for tool output.');
  label(c1, 'Live, open'); thinking(c1, { state: 'live', open: true, time: '6 s', lines: THOUGHT.slice(1) });
  label(c1, 'Done, folded'); thinking(c1, { state: 'done', open: false, time: '12 s' });
  label(c1, 'Answer streaming'); streaming(c1, 'Discounts account for');
  const c2 = column('Tool call states', 'One card per tool call. Open to see the input and output. Parallel calls fold into one group.');
  for (const [st, t, tg] of [['queued', 'Draw a chart', 'Gap by month'], ['running', 'Run query', 'sales_db.returns'], ['done', 'Run query', 'sales_db.orders'], ['failed', 'Run query', 'Stopped after 30 s'], ['approval', 'Run query', 'Read-only'], ['denied', 'Change role', 'USE ROLE FINANCE'], ['cancelled', 'Search the web', 'Stopped by you']])
    tool(c2, { icon: st === 'denied' ? 'user-cog' : st === 'queued' ? 'chart-line' : st === 'cancelled' ? 'globe' : 'terminal', title: t, target: tg, status: st, time: { running: '4 s', done: '1.8 s', failed: '30 s' }[st], stop: st === 'running' });
  label(c2, 'Group'); toolGroup(c2, { summary: 'Ran 2 queries', time: '3.1 s', items: [['terminal', 'Run query', 'gross and discounts', 'done', '1.8 s'], ['terminal', 'Run query', 'refunds', 'done', '1.3 s']] });
  const c3 = column('Composer', 'At least three rows, grows to eight, then scrolls. Enter sends, Shift+Enter adds a line.');
  label(c3, 'Empty'); composer(c3, {});
  label(c3, 'Writing, with attachments'); composer(c3, { chips: [['query', 'orders_by_region.sql', '11 ln'], ['file', 'finance_q3.xlsx', '48 KB']], draft: ['Compare my Q3 revenue with the finance', 'report and list the rows that differ.'], hint: true });
  label(c3, 'Astro working'); composer(c3, { busy: true });
  label(c3, 'File too large'); const er = F(c3, { name: 'Chips', w: 100, h: 26, W: 'fill', H: 'hug', dir: 'h', g: 6 }); attachChip(er, 'pdf', 'contracts.pdf', 'Over 20 MB', 'error');
  const c4 = column('Header and welcome', 'History and New chat are always in the header. The welcome names the page Astro is looking at.');
  const hd = F(c4, { name: 'Header', w: 100, h: 52, W: 'fill', dir: 'v', r: 10, stroke: 'border/default', clipC: true });
  astroHeaderOnly(hd);
  greeting(c4, { short: true });
}
function astroHeaderOnly(p) {
  const h = F(p, { name: 'Astro header', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 14] });
  const mk = F(h, { name: 'Astro mark', w: 24, h: 24, r: 7, dir: 'h', ai: 'center', jc: 'center', fill: 'accent/lake' }); I(mk, 'sparkle', 'text/inverse', 13);
  const tc = F(h, { name: 'Title', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v' });
  T(tc, 'New chat', 'Body/Medium'); const tr = row(tc, { ai: 'center', g: 4 }); I(tr, 'shield-check', 'status/success', 11); T(tr, 'Astro · orders_by_region.sql', 'Caption', { c: 'text/muted' });
  for (const ic of ['history', 'square-pen', 'x']) { const b = F(h, { name: ic, w: 22, h: 22, r: 6, dir: 'h', ai: 'center', jc: 'center' }); I(b, ic, 'text/secondary', 14); }
}

// ---------------- 02w–02z: Ask Astro on a selection, and Run all ----------------
// Real today: the editor's right-click "Attach to Neva" (renamed Ask Astro), Format SQL ⇧⌘F, Run all ⇧⌘↵ in "More ways to run",
// "Running {current} of {total} queries" with "Cancel {s}s", the "{n} queries · {rows} rows · {ms} ms" header, per-statement result tabs
// with a failed icon, "Fix with Neva" (Astro). Run all stops at the first failure today; the Continue option is designed beyond the code.
const Q_RUN = ['-- Q3 review. ⇧⌘↵ runs every statement in order', 'SELECT r.region_name,', '       COUNT(o.order_id) AS orders,', '       SUM(o.amount) AS revenue',
  'FROM sales_db.orders o', 'JOIN sales_db.regions r ON r.region_id = o.region_id', "WHERE o.order_date >= '2026-07-01'", 'GROUP BY r.region_name;', '',
  'SELECT COUNT(*) AS late_orders', 'FROM sales_db.orders', 'WHERE shipped_at > promised_at;', '',
  'SELECT * FROM sales_db.returns_q3 LIMIT 100;', '',
  'SELECT c.plan, AVG(o.amount) AS avg_order', 'FROM sales_db.orders o', 'JOIN sales_db.customers c USING (customer_id)', 'GROUP BY c.plan;', '',
  'SELECT region_id, MAX(order_date) AS last_order FROM sales_db.orders GROUP BY region_id;'];
/** First line (0-based) of each statement in Q_RUN. */
const STMT_AT = [1, 9, 13, 15, 20];
const SEL = [1, 7]; // the selected statement: lines 2–8
const SEL_CHIP = ['query', 'orders_by_region.sql', 'lines 2–8 · sales_db'];
const ED_TOP = 52 + 36 + 36 + 10, LINE_H = 18, CH_W = 6.6; // first code line y; Geist Mono 11 advances 0.6 em
/** Selection highlight over lines a..b of Q_RUN, drawn in screen coordinates. */
const ASTRO_X = 448; // editor left edge when Astro is open: the sidebar is expanded
function selection(sc, x0, a, b) {
  for (let i = a; i <= b; i++) {
    const w = Math.round(Q_RUN[i].length * CH_W) + (i < b ? 7 : 1);
    R(sc, { w, h: LINE_H, x: x0 + 52, y: ED_TOP + i * LINE_H, fill: '#1A66CC2E', absolute: true, name: `Selection · line ${i + 1}` });
  }
}
/** One editor group on orders_by_region.sql; results are drawn by the caller. */
function runShell(name, o = {}) {
  const r = K.screen(name, o.astro ? { area: 'data', title: 'Workspaces', astroOpen: true, crumbs: ['Workspaces', 'My workspace', 'orders_by_region.sql'], customSidebar: wsPanel(['orders_by_region.sql']), inspector: true, inspectorW: AW }
    : WS_OPTS('orders_by_region.sql', ['orders_by_region.sql']));
  const g = F(r.content, { name: 'Editor group', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  groupTabs(g, TABS_A, 'orders_by_region.sql', { focused: true, tabW: 150 });
  groupContext(g, { saved: o.saved || 'Saved 2 min ago' });
  const ed = F(g, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  code(ed, Q_RUN, { hl: o.hl });
  return { ...r, group: g };
}
/** Status glyph in the editor gutter at the first line of a statement. st: 'ok' | 'fail' | 'run' | 'wait' */
function gutterMark(sc, line, st) {
  const ic = { ok: 'circle-check', fail: 'circle-x', run: 'loader-circle', wait: 'circle-dashed' }[st];
  const c = { ok: 'status/success', fail: 'status/danger', run: 'accent/lake', wait: 'text/disabled' }[st];
  const n = I(sc, ic, c, 12); set(n, { absolute: true, x: SPLIT_X + 4, y: ED_TOP + line * LINE_H + 3, name: `Run state · line ${line + 1}` });
}

/** 02w: SQL selected, right-click. Ask Astro sits first, above the editor's own commands. */
export function wsAskAstroMenu() {
  const r = runShell('02w Workspaces · Ask Astro on a selection', { saved: 'Saved 2 min ago' });
  groupResults(r.group, { cols: COLS_A.slice(0, 3), rows: ROWS_A.map((x) => x.slice(0, 3)), when: 'Ran 2 min ago', hist: false, rowsLabel: '5 rows' });
  statusBar(r.content, ['Ln 8, Col 24', '·', '7 lines selected', '·', 'SQL   ']);
  const sc = r.screen;
  selection(sc, SPLIT_X, SEL[0], SEL[1]);
  const mx = SPLIT_X + 52 + Math.round(24 * CH_W), my = ED_TOP + 5 * LINE_H + 10;
  popMenu(sc, { name: 'Editor right-click menu', x: mx, y: my, w: 250, indent: true, items: [['Ask Astro', 'sparkle', null, { hover: true }], ['Run selection', 'play', '⌥↵'], '-',
    ['Change all occurrences', 'pencil', '⌘F2'], ['Format selection', 'wand-sparkles', '⌘K ⌘F'], ['Format SQL', 'wand-sparkles', '⇧⌘F'], ['Toggle comment', 'code', '⌘/'], '-',
    ['Cut', 'scissors', '⌘X'], ['Copy', 'copy', '⌘C'], ['Paste', 'clipboard-paste', '⌘V'], '-', ['Command palette', 'command', 'F1']] });
  const tip = floating(sc, { name: 'Ask Astro hint', w: 236, x: mx + 258, y: my + 2, p: [7, 10], g: 2, r: 8 });
  T(tip, 'Attach the selection to Astro', 'Caption/Medium');
  T(tip, 'Opens Astro with lines 2–8, the file and sales_db as context. Nothing runs.', 'Caption', { c: 'text/muted', w: 216 });
}

/** Astro thread for 02x and 02xb: the welcome, short. */
function selectionAstro(name, o) {
  const r = runShell(name, { astro: true, saved: 'Saved 2 min ago' });
  groupResults(r.group, { cols: COLS_A.slice(0, 3), rows: ROWS_A.slice(0, 4).map((x) => x.slice(0, 3)), when: 'Ran 2 min ago', hist: false, rowsLabel: '5 rows' });
  statusBar(r.content, ['Ln 8, Col 24', '·', '7 lines selected', '·', 'SQL   ']);
  selection(r.screen, ASTRO_X, SEL[0], SEL[1]);
  const panel = astroPanel(r.inspector, { chips: [SEL_CHIP], focus: true, draft: o.draft });
  greeting(panel.thread, { short: true });
  return { ...r, ...panel };
}
/** 02x: Ask Astro opened the panel. The selection is a chip in the composer, the caret waits in the text area, the editor keeps the selection. */
export function wsAskAstroChip() {
  selectionAstro('02x Workspaces · Selection attached to Astro', {});
}
/** 02xb: typing a question; the pointer rests on the chip and a preview shows the attached SQL. */
export function wsAskAstroPreview() {
  const { screen: sc, composer: comp } = selectionAstro('02xb Workspaces · Selection chip preview', { draft: ['Why does this count more orders than', 'the finance report?'] });
  const px = AX + 12, py = 900 - 8 - 16 - 6 - 10 - 26 - 6 - 40 - 26 - 8 - 8 - 6 - 236;
  R(sc, { w: 260, h: 28, x: 1100, y: 725, r: 8, fill: null, stroke: 'accent/lake', sw: 1.5, absolute: true, name: 'Chip · hover' }); // measured from the render
  const pv = floating(sc, { name: 'Chip preview', w: 328, x: px, y: py, p: 0, g: 0, r: 10 });
  const h = F(pv, { name: 'Header', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  I(h, 'file-code', 'accent/lake', 13); T(h, 'orders_by_region.sql', 'Caption/Medium'); T(h, 'lines 2–8', 'Caption', { c: 'text/muted', tnum: true }); spacer(h);
  T(h, 'ANALYST · sales_db', 'Caption', { c: 'text/muted' });
  const body = F(pv, { name: 'SQL', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', fill: 'bg/subtle' });
  code(body, Q_RUN.slice(SEL[0], SEL[1] + 1).map((l) => l.replace('JOIN sales_db.regions r ON r.region_id = o.region_id', 'JOIN sales_db.regions r ON r.region_id = …')), { numbers: false, p: [8, 10] });
  const f = F(pv, { name: 'Footer', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  T(f, 'Sent with your message', 'Caption', { c: 'text/muted', W: 'fill' }); T(f, 'Show in editor', 'Caption', { c: 'accent/lake' });
}

/** Results for Run all. o: { running, sel, stmts: [[st, rows, time]], summary, onError, body(fn) } */
function runAllResults(g, o) {
  const p = F(g, { name: 'Results', w: 100, h: o.h || 330, W: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [1, 0, 0, 0], clipC: true });
  tabs(p, [['Results'], ['History'], ['Chart']], 0, (r) => {
    if (o.running) {
      I(r, 'loader-circle', 'accent/lake', 13); T(r, 'Running 3 of 5 queries', 'Caption/Medium', { c: 'text/primary' });
      btn(r, ['Cancel 4s', 'Secondary', 'x', 'sm']);
    } else {
      T(r, '5 queries · 1,289 rows · 1,412 ms', 'Caption', { c: 'text/secondary', tnum: true });
      btn(r, ['Export', 'Ghost', 'download', 'sm']);
    }
    iconBtn(r, 'minus', 'Ghost', 'sm');
  }, { p: [0, 12] });
  // statement switcher: previous / next and one tab per statement with its status, rows and time
  const sw = F(p, { name: 'Statements', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  iconBtn(sw, 'chevron-left', 'Ghost', 'sm');
  T(sw, `Results ${o.sel + 1} of 5`, 'Caption/Medium', { tnum: true });
  iconBtn(sw, 'chevron-right', 'Ghost', 'sm');
  R(sw, { w: 1, h: 18, fill: 'border/default', name: 'Divider' });
  o.stmts.forEach(([st, meta], i) => {
    const on = i === o.sel;
    const t = F(sw, { name: `Result ${i + 1}`, w: 60, h: 28, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 9, 0, 7], r: 7, fill: on ? 'bg/surface' : null, stroke: on ? (st === 'fail' ? 'status/danger' : 'accent/lake') : null, sw: on ? 1.5 : 1 });
    const ic = { ok: 'circle-check', fail: 'circle-x', run: 'loader-circle', wait: 'circle-dashed', skip: 'circle-dashed' }[st];
    const c = { ok: 'status/success', fail: 'status/danger', run: 'accent/lake', wait: 'text/disabled', skip: 'text/disabled' }[st];
    I(t, ic, c, 13);
    T(t, `Result ${i + 1}`, on ? 'Caption/Medium' : 'Caption', { c: st === 'wait' || st === 'skip' ? 'text/muted' : 'text/primary' });
    T(t, meta, 'Caption', { c: st === 'fail' ? 'status/danger' : 'text/muted', tnum: true });
  });
  const body = F(p, { name: 'Body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  o.body(body);
  // summary row with the on-error setting
  const s = F(p, { name: 'Summary', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 10, 0, 12], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  for (const [ic, c, label] of o.summary) { const it = row(s, { W: 'hug', ai: 'center', g: 5 }); I(it, ic, c, 12); T(it, label, 'Caption', { c: 'text/secondary', tnum: true }); }
  spacer(s);
  T(s, 'If a query fails', 'Caption', { c: 'text/muted' });
  segmented(s, [['Stop'], ['Continue']], o.onError === 'continue' ? 1 : 0);
  return p;
}

/** 02y: Run all in progress. Two results are back, the third is running, two wait. Finished results can be opened while the rest run. */
export function wsRunAllRunning() {
  const r = runShell('02y Workspaces · Run all, running', { saved: 'Running as ANALYST', hl: 13 });
  runAllResults(r.group, { running: true, sel: 1, onError: 'stop',
    stmts: [['ok', '5 rows · 184 ms'], ['ok', '1 row · 96 ms'], ['run', '4 s'], ['wait', 'Waiting'], ['wait', 'Waiting']],
    summary: [['circle-check', 'status/success', '2 done'], ['loader-circle', 'accent/lake', '1 running'], ['circle-dashed', 'text/muted', '2 waiting']],
    body: (b) => {
      const tb = F(b, { name: 'Result toolbar', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10, 0, 12] });
      T(tb, 'Lines 10–12', 'Caption', { c: 'text/muted' }); spacer(tb);
      T(tb, '1 row', 'Caption', { c: 'text/secondary' }); T(tb, '·', 'Caption', { c: 'text/muted' }); T(tb, '96 ms', 'Caption', { c: 'text/secondary', tnum: true });
      resultGrid(b, [{ l: 'LATE_ORDERS', t: 'num' }], [['1,284']]);
    } });
  statusBar(r.content, ['Ln 14, Col 1', '·', 'Running 3 of 5', '·', 'SQL   ']);
  const sc = r.screen;
  STMT_AT.forEach((l, i) => gutterMark(sc, l, ['ok', 'ok', 'run', 'wait', 'wait'][i]));
}

/** 02z: Run all finished with "Continue" chosen. The failed statement is open: its error, Fix with Astro, and the next results ran anyway. */
export function wsRunAllDone() {
  const r = runShell('02z Workspaces · Run all, results and a failed statement', { saved: 'Saved 2 min ago', hl: 13 });
  runAllResults(r.group, { sel: 2, onError: 'continue',
    stmts: [['ok', '5 rows · 184 ms'], ['ok', '1 row · 96 ms'], ['fail', 'Failed · 31 ms'], ['ok', '5 rows · 412 ms'], ['ok', '1,278 rows · 689 ms']],
    summary: [['circle-check', 'status/success', '4 succeeded'], ['circle-x', 'status/danger', '1 failed'], ['rows-3', 'text/muted', '1,289 rows'], ['clock', 'text/muted', '1,412 ms']],
    body: (b) => {
      const w = F(b, { name: 'Error', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 10, p: [12, 14] });
      const e = F(w, { name: 'Error card', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'h', g: 10, p: [12, 14], r: 10, fill: 'status/danger-bg' });
      I(e, 'circle-x', 'status/danger', 16);
      const c = col(e, { g: 4 });
      T(c, "Table 'returns_q3' was not found in sales_db", 'Body/Medium');
      T(c, 'Query 3 of 5 · line 14. Queries 4 and 5 ran because "If a query fails" is set to Continue.', 'Caption', { c: 'text/secondary' });
      const a = row(c, { g: 8, p: [6, 0, 0, 0] }); btn(a, ['Fix with Astro', 'Secondary', 'sparkle', 'sm']); btn(a, ['Copy error', 'Ghost', 'copy', 'sm']); btn(a, ['Run from here', 'Ghost', 'play', 'sm']);
      const m = row(w, { g: 16, p: [2, 2] });
      for (const [k, v] of [['Query ID', '01bc7c40-0a10'], ['Run as', 'ANALYST'], ['Database', 'sales_db']]) {
        const it = row(m, { W: 'hug', g: 6 }); T(it, k, 'Caption', { c: 'text/muted' }); T(it, v, 'Mono', { c: 'text/secondary' });
      }
    } });
  statusBar(r.content, ['Ln 14, Col 15', '·', '1 problem', '·', 'SQL   ']);
  const sc = r.screen;
  STMT_AT.forEach((l, i) => gutterMark(sc, l, ['ok', 'ok', 'fail', 'ok', 'ok'][i]));
  R(sc, { w: Math.round(10 * CH_W), h: 2, x: SPLIT_X + 52 + Math.round(23 * CH_W), y: ED_TOP + 13 * LINE_H + 15, fill: 'status/danger', absolute: true, name: 'Error underline' });
}
LIST.push('wsAskAstroMenu', 'wsAskAstroChip', 'wsAskAstroPreview', 'wsRunAllRunning', 'wsRunAllDone', 'astroSpec');
