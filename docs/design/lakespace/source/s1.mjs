// Patterns page, Home and Data screens.
import { F, T, R, I, U, set, C } from './lib.mjs';
import { exTable, exScreen } from './explorer.mjs';
import { screen, header, tabs, body, row, col, spacer, section, card, metrics, stats, segmented, toolbar, listRow, list, table,
  props, field, selectF, toggleRow, callout, barChart, lineChart, legend, code, tree, divider, avatarStack, panelHeader, btn, iconBtn, floating, rolePill, resultGrid, diffBlock, menuList } from './kit.mjs';

// ---------------- Patterns ----------------
export function patterns() {
  const p = F(null, { name: 'Patterns', w: 1240, h: 400, x: 0, y: 0, H: 'hug', dir: 'v', g: 28, p: 32, fill: 'bg/surface', r: 16 });
  const lbl = (t, d) => { const c = col(p, { g: 2 }); T(c, t, 'Title/Section'); T(c, d, 'Caption', { c: 'text/muted' }); };
  lbl('Metric row', 'Tinted tile + Medium title, Figure/Large value, trend chip, Caption footer under a hairline.');
  metrics(p, [['Queries today', '12,480', '+8.2%', 'vs yesterday', ['lake', 'terminal']], ['Rows scanned', '4.2B', '+3.1%', 'Last 24 hours', ['green', 'database']],
    ['Failed tasks', '3', '−2', 'Since 06:00', ['amber', 'workflow'], 'down'], ['AI tokens', '1.84M', '+12%', 'This week', ['teal', 'cpu']]]);
  lbl('Section header + segmented filter', 'Title/Section with a Caption description; filters show counts.');
  section(p, 'Your agents', { desc: 'Each agent answers as the role you use it with.', right: (r) => { segmented(r, [['All', 6], ['Active', 4], ['Paused', 1], ['Drafts', 1]]); btn(r, ['Sort: Most used', 'Secondary', 'list-filter', 'sm']); } });
  lbl('List rows', 'For collections with status and actions. One Medium (the name), Regular everywhere else, inline stats with tabular figures.');
  list(p, [
    { tile: ['lake', 'message-square'], name: 'Revenue Analyst', desc: 'Answers revenue and margin questions', chip: ['layers', 'Source', 'sales_analytics'], stats: [['Questions', '1,204'], ['Helpful', '92%'], ['Avg time', '6.1 s']], status: ['Success', 'Active'], toggle: true },
    { tile: ['amber', 'workflow'], name: 'daily_revenue_rollup', desc: 'Builds the revenue mart every morning', chip: ['clock', 'Schedule', 'Daily 06:00'], dots: [4, 4, '4 steps'], stats: [['Runs', '30'], ['Success', '97%'], ['Last', '42 s']], status: ['Info', 'Running'], toggle: true },
    { tile: ['slate', 'plug'], name: 'legacy_mysql', desc: 'Read only replica of the old CRM', chip: ['database', 'Type', 'MySQL'], stats: [['Tables', '41'], ['Synced', '2 d'], ['Errors', '—']], status: ['Neutral', 'Draft'], toggle: false },
  ]);
  lbl('Data table', 'Caption headers without fill or uppercase. Body cells. Only the entity column is Medium. Numbers right-aligned, Mono for identifiers.');
  table(p, [{ l: 'Table', strong: true }, { l: 'Database', w: 160, mono: true }, { l: 'Owner', w: 160 }, { l: 'Rows', w: 120, num: true, sort: true }, { l: 'Size', w: 100, num: true }, { l: 'Updated', w: 140 }], [
    ['orders', 'sales_db', 'ANALYST', '48,210,904', '12.4 GB', '2 min ago'], ['customers', 'sales_db', 'ANALYST', '1,204,330', '820 MB', '1 h ago'], ['budget_lines', 'finance_db', 'FINANCE', '88,120', '64 MB', 'Yesterday']],
  { footer: 'Showing 1–3 of 41' });
  lbl('Inspector and form', 'Inspector: eyebrow Caption + Medium title, tabs, Caption labels above 32 px controls.');
  const ins = F(p, { name: 'Inspector sample', w: 380, h: 100, H: 'hug', dir: 'v', stroke: 'border/default', r: 12, clipC: true });
  panelHeader(ins, 'Welcome to the revenue mart', { eyebrow: 'Step 2 · Query', tile: ['lake', 'terminal'], tabs: ['Content', 'Settings', 'Stats'] });
  const ib = col(ins, { p: 16, g: 14 });
  field(ib, 'Name', 'extract_orders'); selectF(ib, 'Warehouse', 'default_warehouse'); toggleRow(ib, 'Retry on failure', 'Up to 3 times with backoff', true);
}

// ---------------- Home ----------------
export function home() {
  const { content } = screen('01 Home', { area: 'home', title: 'Home', crumbs: ['LakeSpace', 'Home'] });
  header(content, { title: 'Good morning, Dwicky', desc: 'Here is what changed in your data since yesterday.', actions: [['Customize', 'Secondary', 'sliders-horizontal'], ['New query', 'Primary', 'plus']] });
  const b = body(content);
  metrics(b, [['Queries today', '12,480', '+8.2%', 'vs yesterday', ['lake', 'terminal']], ['Rows scanned', '4.2B', '+3.1%', 'Last 24 hours', ['green', 'database']],
    ['Failed tasks', '3', '−2', 'Since 06:00', ['amber', 'workflow'], 'down'], ['AI tokens', '1.84M', '+12%', 'This week', ['teal', 'cpu']]]);
  const r = row(b, { g: 16 });
  const c1 = card(r, { title: 'Query volume', desc: 'Queries per hour, today vs last week', right: (h) => legend(h, [['Today', C['chart/1']], ['Last week', C['chart/7']]]) });
  lineChart(c1, [{ data: [120, 90, 70, 60, 80, 220, 540, 880, 1020, 980, 1100, 1180, 1050, 990], color: C['chart/7'] },
    { data: [140, 100, 80, 70, 90, 260, 610, 940, 1160, 1090, 1240, 1310, 1190, 1120], color: C['chart/1'] }], { w: 640, h: 170, labels: ['00:00', '04:00', '08:00', '12:00'] });
  const c2 = card(r, { title: 'Pinned', w: 360, right: (h) => iconBtn(h, 'plus', 'Ghost', 'sm') });
  for (const [ic, tone, n, d] of [['file-code', 'lake', 'orders_by_region.sql', 'Workspace · edited 2 h ago'], ['layout-dashboard', 'teal', 'Regional sales', 'Dashboard · 14 widgets'],
    ['message-square', 'amber', 'Revenue Analyst', 'Agent · 1,204 questions'], ['layers', 'green', 'sales_analytics', 'Semantic view · 22 metrics']]) {
    const it = row(c2, { ai: 'center', g: 10 }); U(it, 'Icon tile', { Tone: tone, Size: '28', Icon: ic });
    const t = col(it, { g: 0 }); T(t, n, 'Body/Medium'); T(t, d, 'Caption', { c: 'text/muted' }); I(it, 'chevron-right', 'text/muted', 14);
  }
  const r2 = row(b, { g: 16 });
  const rec = col(r2, { g: 10 });
  section(rec, 'Recent work', { right: (h) => segmented(h, [['All'], ['Queries'], ['Notebooks'], ['Dashboards']]) });
  table(rec, [{ l: 'Name', strong: true }, { l: 'Type', w: 120 }, { l: 'Location', w: 200, mono: true }, { l: 'Edited', w: 120 }], [
    [{ icon: 'file-code', t: 'orders_by_region.sql' }, 'SQL', 'Shared / Sales', '2 h ago'], [{ icon: 'notebook-pen', t: 'churn_features.ipynb' }, 'Notebook', 'Personal / ML', 'Yesterday'],
    [{ icon: 'layout-dashboard', t: 'Regional sales' }, 'Dashboard', 'Studio', 'Nov 28']], { rowH: 40 });
  const act = card(r2, { title: 'Activity', w: 360, g: 4 });
  for (const [i, tone, t, m] of [['SM', 'Green', 'Sara granted FINANCE to maya', '12 min ago'], ['PR', 'Rose', 'Priya trained churn_model v4', '1 h ago'], ['NS', 'Slate', 'daily_revenue_rollup finished', '06:01']]) {
    const it = row(act, { g: 10, ai: 'min', p: [4, 0] }); U(it, 'Avatar', { Size: '24', Tone: tone, Initials: i });
    const c = col(it, { g: 0 }); T(c, t, 'Body'); T(c, m, 'Caption', { c: 'text/muted' });
  }
}

// ---------------- Workspaces ----------------
/** Left workspace panel: stacked, collapsible sections like a desktop IDE. */
const wsPanel = (active, w = {}) => (b) => {
  const sb = F(b, { name: 'Workspace panel', w: 244, h: 100, H: 'fill', dir: 'v', g: 0, fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 1, 0, 0], clipC: true });
  const sec = (title, o = {}) => {
    const s = F(sb, { name: title, w: 100, h: 100, W: 'fill', H: o.fill ? 'fill' : 'hug', dir: 'v', g: 6, p: [8, 8, 10, 8], stroke: o.last ? null : 'border/default', strokeSides: [0, 0, 1, 0], clipC: true });
    const h = row(s, { ai: 'center', g: 4, p: [0, 0, 0, 4] });
    if (o.wsIcon) I(h, o.wsIcon, 'text/muted', 13);
    const sw = o.chevron ? F(h, { name: 'Workspace switcher', w: 100, h: 24, W: 'hug', dir: 'h', g: 4, ai: 'center', p: [0, 6, 0, 4], r: 6, fill: o.open ? 'bg/emphasis' : null }) : h;
    T(sw, title, 'Title/Section'); if (o.chevron) I(sw, 'chevron-down', 'text/muted', 12);
    spacer(h); for (const i of o.icons || ['ellipsis']) iconBtn(h, i, 'Ghost', 'sm');
    if (o.search) set(U(s, 'Input', { State: 'Default', Value: o.search }), { sizingH: 'fill', height: 24 });
    return s;
  };
  const a = (n) => ({ leaf: true, active: n === active, ic: n === active ? 'accent/lake' : undefined });
  const s1 = sec(w.name || 'My workspace', { chevron: true, open: w.open, wsIcon: w.shared ? 'users' : 'user', icons: w.shared ? ['history', 'ellipsis'] : ['ellipsis', 'minus'], search: 'Search files' });
  if (w.shared) {
    const m = row(s1, { ai: 'center', g: 6, p: [0, 4] });
    avatarStack(m, [['SM', 'Rose'], ['PR', 'Green'], ['DF', 'Lake'], ['JA', 'Amber'], ['AW', 'Slate']]);
    T(m, 'SALES_READ · FINANCE · 5 people', 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
  }
  set(btn(s1, ['Add new', 'Secondary', 'plus', 'sm']), { sizingH: 'fill' });
  tree(s1, [[0, 'folder-open', 'Sales', { open: true }], [1, 'file-code', 'orders_by_region.sql', a('orders_by_region.sql')], [1, 'file-code', 'margin_by_plan.sql', a('margin_by_plan.sql')],
    [1, 'notebook-pen', 'forecast_q4.ipynb', a('forecast_q4.ipynb')], [0, 'folder-open', 'ML', { open: true }], [1, 'notebook-pen', 'churn_features.ipynb', a('churn_features.ipynb')],
    [1, 'file-code', 'feature_checks.sql', a('feature_checks.sql')], [0, 'folder', 'Finance']]);
  const s3 = sec('Database explorer', { icons: ['refresh-cw', 'minus'], search: 'Search objects', fill: true, last: true });
  tree(s3, [[0, 'database', 'default_catalog', { open: true }], [1, 'layers', 'sales_db', { open: true }], [2, null, 'Tables', { open: true, right: '5' }],
    [3, 'table', 'customers', { leaf: true }], [3, 'table', 'orders', { leaf: true }], [3, 'table', 'regions', { leaf: true }], [2, null, 'Views', { right: '2' }],
    [1, 'layers', 'finance_db'], [1, 'layers', 'ml_db'], [0, 'cloud', 'snowflake_prod'], [0, 'database', 'postgres_crm']]);
};

/** Open files strip shared by the SQL editor and notebooks. Multiple files stay open as tabs. */
const OPEN_FILES = [['orders_by_region.sql', 'file-code'], ['margin_by_plan.sql', 'file-code', true], ['churn_features.ipynb', 'notebook-pen'], ['feature_checks.sql', 'file-code']];
function editorTabs(content, active, tabW = 150) {
  const s = F(content, { name: 'Open files', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 6, 0, 6], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  for (const [name, icon, unsaved] of OPEN_FILES) {
    const on = name === active;
    set(U(s, 'Editor tab', { State: on ? 'Active' : 'Default', Label: name, Icon: icon, Unsaved: !!unsaved, 'Show menu': on, 'Show close': !unsaved }), { width: tabW });
  }
  iconBtn(s, 'plus', 'Ghost', 'sm');
  spacer(s);
  iconBtn(s, 'columns-3', 'Ghost', 'sm');
  return s;
}
/** Split run button: run statement / run options. */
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
function sqlToolbar(content, o = {}) {
  const r = F(content, { name: 'Editor toolbar', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 10] });
  runSplit(r); iconBtn(r, 'message-square', 'Ghost', 'sm'); iconBtn(r, 'wand-sparkles', 'Ghost', 'sm');
  T(r, o.saved || 'Saved', 'Caption', { c: 'text/muted' });
  spacer(r);
  rolePill(r, o.role || 'ANALYST', { solid: true });
  ctxPicker(r, 'database', 'default_catalog.sales_db');
  iconBtn(r, 'ellipsis', 'Ghost', 'sm');
  return r;
}
const QUERY = ['-- Net revenue by region, last full quarter', 'SELECT r.region_name,', '       COUNT(o.order_id) AS orders,', '       SUM(o.amount) AS revenue,',
  '       AVG(o.amount) AS avg_order,', '       MIN(o.order_date) AS first_order', 'FROM sales_db.orders o', 'JOIN sales_db.regions r ON r.region_id = o.region_id',
  "WHERE o.order_date >= '2026-07-01'", "  AND o.order_date <  '2026-10-01'", 'GROUP BY r.region_name', 'ORDER BY revenue DESC;'];
const GRID_COLS = [{ l: 'REGION_NAME', t: 'text', note: '6 unique' }, { l: 'ORDERS', t: 'num', w: 110, hist: [2, 3, 1, 4, 6, 3], note: '2,196 – 18,204' },
  { l: 'REVENUE', t: 'num', w: 130, hist: [3, 2, 4, 2, 5, 3], note: '0.40M – 4.81M' }, { l: 'AVG_ORDER', t: 'num', w: 104, hist: [1, 4, 6, 3, 2, 1], note: '183 – 271' }, { l: 'FIRST_ORDER', t: 'date', w: 116, hist: [6, 1, 1, 1, 1, 1], note: 'Jul 1 – Jul 2' }];
const GRID_ROWS = [['North America', '18,204', '4,812,330.00', '264.36', '2026-07-01'], ['Europe', '15,880', '3,904,118.50', '245.85', '2026-07-01'], ['Asia Pacific', '12,310', '3,120,904.20', '253.53', '2026-07-01'],
  ['Latin America', '6,022', '1,310,550.00', '217.63', '2026-07-01'], ['Middle East', '3,118', '842,300.75', '270.14', '2026-07-02'], ['Africa', '2,196', '402,880.10', '183.46', '2026-07-02']];
function resultsPanel(content, o = {}) {
  const p = F(content, { name: 'Results', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  tabs(p, [['Results'], 'Query details'], 0, (r) => { T(r, o.when || 'Ran 2 min ago', 'Caption', { c: 'text/muted' }); iconBtn(r, 'minus', 'Ghost', 'sm'); }, { p: [0, 12] });
  const tb = F(p, { name: 'Result toolbar', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10, 0, 12] });
  segmented(tb, [['Table'], ['Chart']], 0); spacer(tb);
  iconBtn(tb, 'search', 'Ghost', 'sm'); iconBtn(tb, 'columns-3', 'Ghost', 'sm');
  T(tb, '6 rows', 'Caption', { c: 'text/secondary' }); T(tb, '·', 'Caption', { c: 'text/muted' }); T(tb, '184 ms', 'Caption', { c: 'text/secondary', tnum: true });
  const tm = F(tb, { name: 'Time split', w: 44, h: 4, dir: 'h', r: 2, clipC: true, fill: 'bg/muted' });
  R(tm, { w: 10, h: 4, fill: 'chart/4', name: 'Compile' }); R(tm, { w: 26, h: 4, fill: 'accent/lake', name: 'Execute' });
  iconBtn(tb, 'download', 'Ghost', 'sm');
  if (o.note) { const n = F(p, { name: 'Note', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', p: [0, 12, 8, 12] }); callout(n, 'Info', o.note); }
  resultGrid(p, GRID_COLS, o.rows || GRID_ROWS, { hist: o.hist !== false });
  return p;
}
function historyPanel(content) {
  const p = F(content, { name: 'Query history', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  tabs(p, [['Query history']], 0, (r) => { segmented(r, [['This file'], ['All files']], 0); iconBtn(r, 'minus', 'Ghost', 'sm'); }, { p: [0, 12] });
  for (const [ok, when, ms, q, id] of [[true, '2 min ago', '184 ms', "SELECT r.region_name, COUNT(o.order_id) AS orders, SUM(o.amount) AS revenue …", '01bc7b63-0a10'],
    [true, '9 min ago', '211 ms', "SELECT r.region_name, COUNT(DISTINCT o.order_id) AS orders …", '01bc7b2a-0a10'], [false, '1 h ago', '53 ms', 'SELECT * FROM sales_db.order LIMIT 10;', '01bc7b29-0a10']]) {
    const r = F(p, { name: when, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 12], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
    R(r, { type: 'ellipse', w: 6, h: 6, fill: ok ? 'status/success' : 'status/danger', name: 'Status' });
    T(r, when, 'Caption', { c: 'text/muted', w: 64 }); T(r, ms, 'Caption', { c: 'text/secondary', w: 48, align: 'right', tnum: true });
    T(r, q, 'Mono', { c: 'text/primary', W: 'fill', trunc: true }); T(r, id, 'Mono', { c: 'text/muted' });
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

export function workspaces() {
  const { content } = screen('02 Workspaces · SQL editor', { area: 'data', title: 'Workspaces', crumbs: ['Workspaces', 'Sales', 'orders_by_region.sql'], customSidebar: wsPanel('orders_by_region.sql') });
  editorTabs(content, 'orders_by_region.sql');
  sqlToolbar(content, { saved: 'Saved 2 min ago' });
  const ed = F(content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  code(ed, QUERY, { hl: 8 });
  resultsPanel(content);
  historyPanel(content);
  statusBar(content, ['Ln 9, Col 34', '·', 'SQL', '·', 'Spaces 2   ']);
}

/** Astro proposed an edit: inline GitHub-style diff with per-hunk and file-level accept / reject. */
export function workspacesAstro() {
  const { content, inspector } = screen('02b Workspaces · Astro edit review', { area: 'data', title: 'Workspaces', crumbs: ['Workspaces', 'Sales', 'orders_by_region.sql'], customSidebar: wsPanel('orders_by_region.sql'), inspector: true, inspectorW: 300 });
  editorTabs(content, 'orders_by_region.sql', 128);
  sqlToolbar(content, { saved: 'Unsaved changes' });
  const rv = F(content, { name: 'Review bar', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 12], fill: 'accent/lake-subtle', stroke: 'border/default', strokeSides: [1, 0, 1, 0] });
  U(rv, 'Icon tile', { Tone: 'lake', Size: '24', Icon: 'message-square' });
  T(rv, 'Astro suggested 2 changes', 'Body/Medium');
  T(rv, '+2', 'Caption', { c: 'status/success', tnum: true }); T(rv, '−1', 'Caption', { c: 'status/danger', tnum: true });
  spacer(rv);
  T(rv, '1 of 2', 'Caption', { c: 'text/muted' }); iconBtn(rv, 'arrow-up', 'Ghost', 'sm'); iconBtn(rv, 'arrow-down', 'Ghost', 'sm');
  btn(rv, ['Reject all', 'Ghost', null, 'sm']); btn(rv, ['Accept all', 'Primary', 'check', 'sm']);
  const ed = F(content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  diffBlock(ed, [
    [' ', 1, 1, '-- Net revenue by region, last full quarter'],
    [' ', 2, 2, 'SELECT r.region_name,'],
    ['-', 3, null, '       COUNT(DISTINCT o.order_id) AS orders,', [13, 22], true],
    ['+', null, 3, '       COUNT(o.order_id) AS orders,'],
    [' ', 4, 4, '       SUM(o.amount) AS revenue'],
    [' ', 5, 5, 'FROM sales_db.orders o'],
    [' ', 6, 6, 'JOIN sales_db.regions r ON r.region_id = o.region_id'],
    [' ', 7, 7, "WHERE o.order_date >= '2026-07-01'"],
    ['+', null, 8, "  AND o.order_date <  '2026-10-01'", null, true],
    [' ', 8, 9, 'GROUP BY r.region_name'],
    [' ', 9, 10, 'ORDER BY revenue DESC;'],
  ]);
  resultsPanel(content, { hist: false, when: 'From your last run', note: 'These results are from the original query. Accept the changes, then run to refresh them.' });
  statusBar(content, ['Reviewing Astro changes', '·', 'SQL   ']);
  // Astro panel
  panelHeader(inspector, 'Astro', { eyebrow: 'Sees this file · as ANALYST', tile: ['lake', 'message-square'], icons: ['plus', 'x'] });
  const th = F(inspector, { name: 'Thread', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: [14, 14] });
  const ub = F(th, { name: 'You', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', jc: 'max' });
  const bub = F(ub, { name: 'Bubble', w: 200, h: 20, H: 'hug', dir: 'v', p: [7, 10], r: 12, fill: 'accent/lake' });
  T(bub, 'Is this right for last quarter? It looks too high.', 'Body', { c: 'text/inverse', w: 180 });
  T(th, 'The date filter has no upper bound, so October and November orders are counted too. I added one.', 'Body', { c: 'text/primary', w: 272 });
  T(th, 'I also removed DISTINCT. order_id is the key of orders, so the count is the same and the query skips a sort.', 'Body', { c: 'text/primary', w: 272 });
  const ch = card(th, { p: [10, 12], g: 8 });
  const cr = row(ch, { ai: 'center', g: 8 }); I(cr, 'git-compare', 'text/muted', 14); T(cr, 'orders_by_region.sql', 'Body/Medium', { W: 'fill', trunc: true });
  T(cr, '+2', 'Caption', { c: 'status/success' }); T(cr, '−1', 'Caption', { c: 'status/danger' });
  T(ch, 'Ran a dry run as ANALYST: 6 rows, 3.1M rows scanned instead of 4.9M.', 'Caption', { c: 'text/muted', w: 248 });
  const ca = row(ch, { g: 6 }); btn(ca, ['Reject', 'Secondary', null, 'sm']); btn(ca, ['Accept', 'Primary', 'check', 'sm']);
  spacer(th, 'v');
  const comp = F(th, { name: 'Composer', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 4, 0, 10], r: 10, fill: 'bg/surface', stroke: 'border/strong' });
  T(comp, 'Ask about this file', 'Body', { c: 'text/muted', W: 'fill' }); iconBtn(comp, 'arrow-up', 'Secondary', 'sm');
}

const scrim = (sc) => R(sc, { w: 1440, h: 900, x: 0, y: 0, fill: '#0F172A47', absolute: true, name: 'Scrim' });
/** Base workspace screen used by the overlay states. */
function wsBase(name, o = {}) {
  const r = screen(name, { area: 'data', title: 'Workspaces', crumbs: ['Workspaces', o.wsName || 'My workspace', 'orders_by_region.sql'], customSidebar: wsPanel('orders_by_region.sql', o.ws || {}), inspector: o.inspector, inspectorW: o.inspectorW });
  editorTabs(r.content, 'orders_by_region.sql', o.tabW || 150);
  sqlToolbar(r.content, { saved: o.saved || 'Saved 2 min ago', role: o.role });
  return r;
}

/** Workspace switcher: My workspace is the default; shared workspaces follow, with how they are shared and your access. */
export function workspaceSwitcher() {
  const { content, screen: sc } = wsBase('02c Workspaces · Switch workspace', { ws: { open: true } });
  const ed = F(content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true }); code(ed, QUERY, { hl: 8 });
  statusBar(content, ['Ln 9, Col 34', '·', 'SQL   ']);
  const pop = floating(sc, { name: 'Workspace menu', w: 300, x: 236, y: 86, p: 6, g: 2 });
  set(U(pop, 'Input', { State: 'Default', Value: 'Find a workspace' }), { sizingH: 'fill', height: 26 });
  const item = (tone, icon, name, desc, o = {}) => {
    const r = F(pop, { name, w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 8], r: 7, fill: o.on ? 'bg/selected' : null });
    U(r, 'Icon tile', { Tone: tone, Size: '24', Icon: icon });
    const c = F(r, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' });
    T(c, name, 'Body/Medium', { trunc: true, W: 'fill' }); T(c, desc, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
    if (o.access) { const a = F(r, { name: 'Access', w: 40, h: 18, W: 'hug', dir: 'h', g: 3, ai: 'center', p: [0, 6], r: 9, fill: 'bg/muted' }); I(a, o.access === 'Can edit' ? 'pencil' : 'eye', 'text/muted', 11); T(a, o.access, 'Caption', { c: 'text/secondary' }); }
    if (o.on) I(r, 'check', 'accent/lake', 14);
  };
  menuList(pop, [['#', 'Yours']]);
  item('lake', 'user', 'My workspace', 'Private · default', { on: true });
  menuList(pop, [['#', 'Shared with you']]);
  item('green', 'users', 'Sales analytics', 'Roles SALES_READ, FINANCE · 1 person', { access: 'Can edit' });
  item('amber', 'users', 'Finance close', 'Shared by Sara M. with FINANCE', { access: 'Can view' });
  item('teal', 'users', 'ML experiments', 'Priya R., Dwicky F. and 2 others', { access: 'Can edit' });
  R(pop, { w: 10, h: 1, W: 'fill', fill: 'border/subtle', name: 'Separator' });
  menuList(pop, [['Create workspace', 'plus'], ['Manage workspaces', 'settings']]);
}

/** Create workspace: name, who it is shared with (roles and people), and their access. */
export function createWorkspace() {
  const { content, screen: sc } = wsBase('02d Workspaces · Create workspace');
  const ed = F(content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true }); code(ed, QUERY);
  scrim(sc);
  const d = floating(sc, { name: 'Create workspace', w: 480, x: 480, y: 110, p: 0, g: 0, dialog: true, r: 14 });
  const hd = F(d, { name: 'Header', w: 100, h: 52, W: 'fill', H: 'hug', dir: 'h', ai: 'min', g: 8, p: [16, 12, 4, 18] });
  const ht = col(hd, { g: 2 }); T(ht, 'Create workspace', 'Title/Section'); T(ht, 'A place for files you work on together. Sharing gives access to files, not to data.', 'Caption', { c: 'text/muted', w: 420 });
  iconBtn(hd, 'x', 'Ghost', 'sm');
  const bd = F(d, { name: 'Body', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 14, p: [12, 18, 16, 18] });
  field(bd, 'Name', 'Sales analytics');
  const sh = col(bd, { g: 6 }); T(sh, 'Who can open it', 'Caption', { c: 'text/secondary' });
  const opts = row(sh, { g: 8 });
  for (const [t, desc, icon, on] of [['Only me', 'Private workspace', 'lock', false], ['Shared', 'Roles or people you choose', 'users', true]]) {
    const o = F(opts, { name: t, w: 100, h: 52, W: 'fill', dir: 'h', g: 10, ai: 'center', p: [0, 12], r: 10, fill: on ? 'bg/selected' : 'bg/surface', stroke: on ? 'accent/lake' : 'border/default' });
    U(o, 'Radio', { Selected: on ? 'On' : 'Off' });
    const c = F(o, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(c, t, 'Body/Medium'); T(c, desc, 'Caption', { c: 'text/muted' });
    I(o, icon, on ? 'accent/lake' : 'text/muted', 14);
  }
  const share = col(bd, { g: 8 });
  const st = row(share, { ai: 'center', g: 8 }); segmented(st, [['Roles', 2], ['People', 1]], 0); spacer(st); T(st, 'Members get the access you set', 'Caption', { c: 'text/muted' });
  const pick = F(share, { name: 'Add', w: 100, h: 28, W: 'fill', dir: 'h', g: 6, ai: 'center', p: [0, 4, 0, 10], r: 8, fill: 'bg/surface', stroke: 'border/strong' });
  I(pick, 'search', 'text/muted', 13); T(pick, 'Add a role', 'Body', { c: 'text/muted', W: 'fill' });
  set(U(pick, 'Select', { Value: 'Can view' }), { width: 96, height: 22 });
  const lst = F(share, { name: 'Members', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', clipC: true });
  const mem = (icon, name, sub, access, last, you) => {
    const r = F(lst, { name, w: 100, h: 40, W: 'fill', dir: 'h', g: 10, ai: 'center', p: [0, 8, 0, 12], stroke: last ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
    if (icon.length === 2) U(r, 'Avatar', { Size: '24', Tone: icon[1], Initials: icon[0] }); else { const t = F(r, { name: 'Role', w: 24, h: 24, r: 6, fill: 'bg/muted', dir: 'h', ai: 'center', jc: 'center' }); I(t, 'key-round', 'text/secondary', 13); }
    const c = F(r, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(c, name, icon.length === 2 ? 'Body/Medium' : 'Mono', { c: 'text/primary' }); T(c, sub, 'Caption', { c: 'text/muted' });
    if (you) T(r, 'Owner', 'Caption', { c: 'text/muted' }); else { set(U(r, 'Select', { Value: access }), { width: 96, height: 24 }); iconBtn(r, 'x', 'Ghost', 'sm'); }
  };
  mem(['DF', 'Lake'], 'Dwicky F.', 'You', null, false, true);
  mem(['k'], 'SALES_READ', '12 people with this role', 'Can edit', false);
  mem(['k'], 'FINANCE', '5 people with this role', 'Can view', true);
  callout(bd, 'Info', 'Members only see data their own active role allows. A query in this workspace runs as the role of whoever runs it.');
  const ft = F(d, { name: 'Footer', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 18], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  T(ft, 'You can change sharing later.', 'Caption', { c: 'text/muted' }); spacer(ft);
  btn(ft, ['Cancel', 'Secondary']); btn(ft, ['Create workspace', 'Primary']);
}

/** Editor tab: ⋮ opens a rename popover; right-click opens the tab menu. */
export function tabRename() {
  const { content, screen: sc } = wsBase('02e Workspaces · Rename tab');
  const ed = F(content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true }); code(ed, QUERY, { hl: 8 });
  statusBar(content, ['Ln 9, Col 34', '·', 'SQL   ']);
  const pop = floating(sc, { name: 'Rename popover', w: 280, x: 478, y: 86, p: [12, 12], g: 8, r: 12 });
  T(pop, 'Rename file', 'Title/Section');
  const i = U(pop, 'Input', { State: 'Focus', Value: 'orders_by_region_q3', 'Show icon': false }); set(i, { sizingH: 'fill' });
  const hint = row(pop, { ai: 'center', g: 6 }); T(hint, 'Keeps the .sql extension. Links to this file still work.', 'Caption', { c: 'text/muted', W: 'fill' });
  const a = row(pop, { g: 6, jc: 'max' }); btn(a, ['Cancel', 'Ghost', null, 'sm']); btn(a, ['Rename', 'Primary', null, 'sm']);
}
export function tabContextMenu() {
  const { content, screen: sc } = wsBase('02f Workspaces · Tab menu');
  const ed = F(content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true }); code(ed, QUERY, { hl: 8 });
  statusBar(content, ['Ln 9, Col 34', '·', 'SQL   ']);
  const m = floating(sc, { name: 'Tab menu', w: 236, x: 800, y: 82, p: 4, g: 1, r: 10 });
  menuList(m, [['Rename', 'pencil', 'F2'], ['Duplicate', 'copy'], ['Copy link', 'link'], ['Move to workspace', 'users', null], '-',
    ['Close', null, '⌘W'], ['Close other tabs', null, null, { hover: true }], ['Close tabs to the right'], ['Close saved tabs'], ['Close all tabs', null, '⇧⌘W'], '-',
    ['Reveal in workspace', 'folder-open'], ['Pin tab', 'pin']], { indent: true });
}

/** Shared workspace: every edit is recorded with who made it, the role it ran as, and a diff that can be restored. */
export function workspaceHistory() {
  const { content, inspector } = wsBase('02g Shared workspace · Edit history', { ws: { name: 'Sales analytics', shared: true }, wsName: 'Sales analytics', inspector: true, inspectorW: 320, tabW: 120, saved: 'Saved by Sara M. · 14:32', role: 'SALES_READ' });
  const bn = F(content, { name: 'Version bar', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 12], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 1, 0] });
  U(bn, 'Avatar', { Size: '20', Tone: 'Rose', Initials: 'SM' });
  T(bn, 'Sara M. edited this file', 'Body/Medium'); T(bn, 'Today 14:32', 'Caption', { c: 'text/muted' });
  spacer(bn); btn(bn, ['Back to latest', 'Ghost', null, 'sm']); btn(bn, ['Restore', 'Secondary', 'undo-2', 'sm']);
  const ed = F(content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  diffBlock(ed, [
    [' ', 1, 1, '-- Net revenue by region, last full quarter'],
    [' ', 2, 2, 'SELECT r.region_name,'],
    [' ', 3, 3, '       COUNT(o.order_id) AS orders,'],
    ['-', 4, null, '       SUM(o.amount) AS revenue'],
    ['+', null, 4, '       SUM(o.amount) AS revenue,'],
    ['+', null, 5, '       AVG(o.amount) AS avg_order,'],
    ['+', null, 6, '       MIN(o.order_date) AS first_order'],
    [' ', 5, 7, 'FROM sales_db.orders o'],
    [' ', 6, 8, 'JOIN sales_db.regions r ON r.region_id = o.region_id'],
    [' ', 7, 9, "WHERE o.order_date >= '2026-07-01'"],
    [' ', 8, 10, "  AND o.order_date <  '2026-10-01'"],
    [' ', 9, 11, 'GROUP BY r.region_name'],
    ['-', 10, null, 'ORDER BY revenue DESC;'],
    ['+', null, 12, 'ORDER BY revenue DESC, orders DESC;', [21, 34]],
  ]);
  statusBar(content, ['Viewing a past version', '·', 'Read only   ']);
  panelHeader(inspector, 'History', { eyebrow: 'Sales analytics', icons: ['list-filter', 'x'], tabs: ['All files', 'This file'], active: 0 });
  const h = F(inspector, { name: 'Events', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 2, p: [8, 8], clipC: true });
  const day = (t) => { const d = F(h, { name: t, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', p: [6, 8, 0, 8] }); T(d, t, 'Caption', { c: 'text/muted' }); };
  const ev = (av, who, what, meta, o = {}) => {
    const r = F(h, { name: `${who} ${what}`, w: 100, h: 44, W: 'fill', H: 'hug', dir: 'h', g: 10, ai: 'min', p: [8, 8], r: 8, fill: o.on ? 'bg/selected' : null });
    U(r, 'Avatar', { Size: '24', Tone: av[1], Initials: av[0] });
    const c = F(r, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v', g: 2 });
    const l = F(c, { name: 'Line', w: 100, h: 18, W: 'fill', H: 'hug', dir: 'h', g: 4, wrap: true });
    T(l, who, 'Body/Medium'); T(l, what, 'Body', { c: 'text/secondary' });
    if (o.target) T(c, o.target, 'Mono', { c: 'text/primary', W: 'fill', trunc: true });
    const m = F(c, { name: 'Meta', w: 100, h: 14, W: 'fill', dir: 'h', g: 6, ai: 'center' });
    T(m, meta, 'Caption', { c: 'text/muted' });
    if (o.add !== undefined) { T(m, `+${o.add}`, 'Caption', { c: 'status/success' }); T(m, `−${o.del}`, 'Caption', { c: 'status/danger' }); }
  };
  day('Today');
  ev(['SM', 'Rose'], 'Sara M.', 'edited', '14:32 · as SALES_READ', { target: 'orders_by_region.sql', add: 4, del: 2, on: true });
  ev(['PR', 'Green'], 'Priya R.', 'renamed', '11:05 · as FINANCE', { target: 'q3_margin.sql → margin_by_plan.sql' });
  ev(['DF', 'Lake'], 'Dwicky F.', 'accepted a Astro edit in', '10:48 · as ANALYST', { target: 'orders_by_region.sql', add: 2, del: 1 });
  day('Yesterday');
  ev(['DF', 'Lake'], 'Dwicky F.', 'changed access for', '17:20', { target: 'FINANCE: Can edit → Can view' });
  ev(['SM', 'Rose'], 'Sara M.', 'created', '15:02 · as SALES_READ', { target: 'feature_checks.sql' });
  ev(['DF', 'Lake'], 'Dwicky F.', 'shared the workspace with', '09:30', { target: 'SALES_READ, FINANCE' });
  const ft = F(inspector, { name: 'Footer', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', p: [0, 14], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  T(ft, 'History is kept for 90 days. Only editors can restore.', 'Caption', { c: 'text/muted' });
}

/*
 * Notebook: cells with a quiet header (language · cell name), code on a soft tint with line numbers,
 * outputs under the code, and an outline rail on the right. Every cell has a grey border; the active one is lake.
 * A vertical line beside the line numbers shows the run state: green ran, lake running, red failed, grey not run.
 */
// ---------------- Results · Chart view ----------------
const WEEK_QUERY = ['-- Weekly revenue, two largest regions, Q3', "SELECT DATE_TRUNC('week', o.order_date) AS order_week,", '       r.region_name,', '       SUM(o.amount) AS revenue',
  'FROM sales_db.orders o', 'JOIN sales_db.regions r ON r.region_id = o.region_id', "WHERE o.order_date >= '2026-07-01' AND o.order_date < '2026-10-01'", 'GROUP BY 1, 2', 'ORDER BY 1;'];
const WEEKS = ['Jul 6', 'Jul 13', 'Jul 20', 'Jul 27', 'Aug 3', 'Aug 10', 'Aug 17', 'Aug 24', 'Aug 31', 'Sep 7', 'Sep 14', 'Sep 21', 'Sep 28'];
const NA = [338, 352, 361, 344, 372, 389, 376, 395, 381, 402, 410, 398, 421];
const EU = [282, 290, 301, 288, 274, 266, 279, 297, 305, 312, 318, 309, 326];
/** Label above a config control. */
function cfgLabel(p, text, right) {
  const r = F(p, { name: text, w: 100, h: 16, W: 'fill', dir: 'h', ai: 'center' });
  T(r, text, 'Caption', { c: 'text/secondary', W: 'fill' }); if (right) T(r, right, 'Caption', { c: 'text/muted' });
  return r;
}
/** Select with a type glyph before the column name. */
function colSelect(p, glyph, value, w) {
  const s = F(p, { name: value, w: w || 100, h: 28, W: w ? 'fixed' : 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 8], r: 8, fill: 'bg/surface', stroke: 'border/strong' });
  if (glyph) {
    const g = F(s, { name: 'Type', w: 18, h: 16, dir: 'h', ai: 'center', jc: 'center', r: 4, fill: 'bg/muted' });
    if (glyph === 'date') I(g, 'calendar', 'text/muted', 11); else T(g, glyph, 'Caption', { c: 'text/muted' });
  }
  T(s, value, glyph ? 'Mono' : 'Body', { W: 'fill', trunc: true }); I(s, 'chevron-down', 'text/muted', 13);
  return s;
}
function cfgGroup(c, name, right) {
  const g = F(c, { name, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6 }); cfgLabel(g, name, right);
  return g;
}
function chartConfig(body) {
  const c = F(body, { name: 'Chart settings', w: 248, h: 100, H: 'fill', dir: 'v', g: 14, p: [12, 12], stroke: 'border/default', strokeSides: [0, 1, 0, 0], clipC: true });
  const ty = cfgGroup(c, 'Chart type');
  const seg = F(ty, { name: 'Types', w: 100, h: 28, W: 'fill', dir: 'h', g: 2, p: 2, r: 8, fill: 'bg/muted' });
  ['chart-column', 'chart-bar', 'chart-line', 'chart-area', 'chart-scatter', 'chart-pie'].forEach((ic, i) => {
    const on = i === 0;
    const b = F(seg, { name: ic, w: 30, h: 24, W: 'fill', dir: 'h', ai: 'center', jc: 'center', r: 6, fill: on ? 'bg/surface' : undefined, stroke: on ? 'border/default' : undefined });
    I(b, ic, on ? 'accent/lake' : 'text/muted', 14);
  });
  divider(c);
  colSelect(cfgGroup(c, 'X axis', 'Week'), 'date', 'ORDER_WEEK');
  const y = cfgGroup(c, 'Y axis');
  const yr = row(y, { g: 6 }); colSelect(yr, '#', 'REVENUE'); colSelect(yr, null, 'Sum', 72);
  const add = F(y, { name: 'Add series', w: 100, h: 20, W: 'hug', dir: 'h', g: 4, ai: 'center' }); I(add, 'plus', 'accent/lake', 12); T(add, 'Add series', 'Caption', { c: 'accent/lake' });
  colSelect(cfgGroup(c, 'Group by', '2 of 6 values'), 'Aa', 'REGION_NAME');
  const sr = row(cfgGroup(c, 'Sort'), { g: 6 }); colSelect(sr, null, 'X axis'); colSelect(sr, null, 'Ascending', 100);
  divider(c);
  for (const lbl of ['Stack bars', 'Value labels']) {
    const st = F(c, { name: lbl, w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center' }); T(st, lbl, 'Body', { W: 'fill' }); U(st, 'Switch', { On: 'Off' });
  }
  return c;
}
/** Grouped column chart drawn with plain shapes. */
function groupedColumns(p, o) {
  const W = o.w, Hh = o.h, L = 44, B = 22, max = 450, ticks = [0, 100, 200, 300, 400];
  const f = F(p, { name: 'Plot', w: W, h: Hh });
  const ph = Hh - B, pw = W - L;
  ticks.forEach((t) => {
    const yy = Math.round(ph - (t / max) * ph);
    R(f, { w: pw, h: 1, x: L, y: yy, fill: t === 0 ? 'border/strong' : 'border/subtle', absolute: true, name: 'Grid ' + t });
    T(f, t === 0 ? '$0' : `$${t}k`, 'Caption', { c: 'text/muted', x: 0, y: yy - 7, w: L - 8, align: 'right', absolute: true, name: 'Tick ' + t });
  });
  const n = WEEKS.length, slot = pw / n, bw = 14, gap = 2;
  if (o.hover !== undefined) R(f, { w: Math.round(slot - 6), h: ph, x: Math.round(L + o.hover * slot + 3), y: 0, r: 4, fill: 'bg/muted', absolute: true, name: 'Hover band' });
  WEEKS.forEach((wk, i) => {
    const cx = L + i * slot + slot / 2;
    [[NA[i], 'chart/1'], [EU[i], 'chart/2']].forEach(([v, col], k) => {
      const h = Math.round((v / max) * ph); const hl = o.hover === i;
      R(f, { w: bw, h, x: Math.round(cx - bw - gap / 2 + k * (bw + gap)), y: ph - h, r: 3, fill: col, absolute: true, name: `${wk} ${k ? 'Europe' : 'North America'}` });
    });
    if (i % 2 === 0) T(f, wk, 'Caption', { c: 'text/muted', x: Math.round(cx - 24), y: ph + 6, w: 48, align: 'center', absolute: true, name: 'X ' + wk });
  });
  if (o.hover !== undefined) {
    const i = o.hover, cx = L + i * slot + slot / 2;
    const tip = F(f, { name: 'Tooltip', w: 176, h: 70, H: 'hug', dir: 'v', g: 6, p: [8, 10], r: 8, fill: 'bg/surface', stroke: 'border/default',
      effects: [{ type: 'dropShadow', color: '#18181B1A', offset: [0, 8], radius: 24 }] });
    set(tip, { absolute: true, x: Math.round(cx - slot / 2 - 176 - 6), y: 12 });
    T(tip, `Week of ${WEEKS[i]}, 2026`, 'Caption', { c: 'text/muted' });
    for (const [lbl, v, col] of [['North America', NA[i], 'chart/1'], ['Europe', EU[i], 'chart/2']]) {
      const r = F(tip, { name: lbl, w: 100, h: 16, W: 'fill', dir: 'h', ai: 'center', g: 6 });
      R(r, { w: 8, h: 8, r: 2, fill: col }); T(r, lbl, 'Caption', { c: 'text/secondary', W: 'fill' }); T(r, `$${v}.${(v * 7) % 10}k`, 'Caption', { c: 'text/primary', tnum: true });
    }
  }
  return f;
}
/** 02h: results as a chart. Table/Chart toggle, filter chips, settings on the left, chart on the right. */
export function resultsChart() {
  const { content } = wsBase('02h Workspaces · Results chart');
  const ed = F(content, { name: 'Editor', w: 100, h: 180, W: 'fill', dir: 'v', clipC: true }); code(ed, WEEK_QUERY, { hl: 2 });
  const p = F(content, { name: 'Results', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  tabs(p, [['Results'], 'Query details'], 0, (r) => { T(r, 'Ran 1 min ago', 'Caption', { c: 'text/muted' }); iconBtn(r, 'minus', 'Ghost', 'sm'); }, { p: [0, 12] });
  const tb = F(p, { name: 'Result toolbar', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10, 0, 12], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  segmented(tb, [['Table'], ['Chart']], 1);
  R(tb, { w: 1, h: 16, fill: 'border/default', name: 'Separator' });
  U(tb, 'Filter chip / applied', { Key: 'REGION_NAME', Value: '2 of 6' });
  U(tb, 'Filter chip / applied', { Key: 'ORDER_WEEK', Value: 'Q3 2026' });
  U(tb, 'Filter chip', { Label: 'Add filter' });
  spacer(tb);
  T(tb, '26 rows', 'Caption', { c: 'text/secondary' }); T(tb, '·', 'Caption', { c: 'text/muted' }); T(tb, '212 ms', 'Caption', { c: 'text/secondary', tnum: true });
  iconBtn(tb, 'image', 'Ghost', 'sm'); iconBtn(tb, 'download', 'Ghost', 'sm'); iconBtn(tb, 'maximize-2', 'Ghost', 'sm');
  const body = F(p, { name: 'Chart body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  chartConfig(body);
  const area = F(body, { name: 'Chart', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 10, p: [14, 18, 12, 14] });
  const hd = F(area, { name: 'Chart header', w: 100, h: 36, W: 'fill', H: 'hug', dir: 'h', ai: 'min' });
  const tt = F(hd, { name: 'Title', w: 100, h: 36, W: 'fill', H: 'hug', dir: 'v', g: 2 });
  T(tt, 'Weekly revenue by region', 'Body/Medium'); T(tt, 'Sum of REVENUE by ORDER_WEEK, grouped by REGION_NAME', 'Caption', { c: 'text/muted' });
  const lgc = F(hd, { name: 'Legend', w: 100, h: 36, W: 'hug', H: 'hug', dir: 'v', g: 4 });
  T(lgc, 'REGION_NAME', 'Caption', { c: 'text/muted' }); legend(lgc, [['North America', 'chart/1'], ['Europe', 'chart/2']]);
  groupedColumns(area, { w: 676, h: 352, hover: 9 });
  const xa = F(area, { name: 'X title', w: 100, h: 14, W: 'fill', dir: 'h', jc: 'center' }); T(xa, 'Week', 'Caption', { c: 'text/secondary' });
  statusBar(content, ['Ln 2, Col 18', '·', 'SQL', '·', 'Spaces 2   ']);
}

function nbCell(doc, o) {
  const c = F(doc, { name: o.name, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [6, 8, 8, 8], r: 10, stroke: o.active ? 'accent/lake' : 'border/default',
    fill: 'bg/surface', effects: o.active ? [{ type: 'dropShadow', color: '#1A66CC1A', offset: [0, 0], radius: 0, spread: 3 }] : undefined });
  const h = row(c, { ai: 'center', g: 6, p: [0, 2], h: 22 });
  const lang = F(h, { name: 'Language', w: 60, h: 20, W: 'hug', dir: 'h', g: 3, ai: 'center', p: [0, 4], r: 5 });
  T(lang, o.lang, 'Caption', { c: 'text/secondary' }); I(lang, 'chevron-down', 'text/muted', 10);
  T(h, 'as', 'Caption', { c: 'text/muted' }); T(h, o.name, 'Mono', { c: 'accent/lake' });
  spacer(h);
  if (o.running) { I(h, 'loader-circle', 'text/muted', 12); T(h, 'Running · 3.1 s', 'Caption', { c: 'text/muted' }); T(h, 'Stop', 'Caption', { c: 'accent/lake' }); }
  else if (o.meta) T(h, o.meta, 'Caption', { c: 'text/muted', tnum: true });
  if (o.active) { iconBtn(h, 'play', 'Ghost', 'sm'); iconBtn(h, 'message-square', 'Ghost', 'sm'); iconBtn(h, 'ellipsis', 'Ghost', 'sm'); }
  const src = F(c, { name: 'Source', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', r: 8, fill: 'bg/subtle', p: [4, 0] });
  code(src, o.lines, { p: [2, 0], gutterLine: o.running ? 'accent/lake' : o.error ? 'status/danger' : o.stale ? 'border/strong' : 'status/success' });
  if (o.out) { const out = F(c, { name: 'Output', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [4, 4, 0, 4] }); o.out(out); }
  return c;
}
function nbText(doc, build) { const t = F(doc, { name: 'Text cell', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [6, 12] }); build(t); return t; }
function nbInsert(doc) {
  const r = F(doc, { name: 'Insert cell', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 12] });
  R(r, { w: 10, h: 1, W: 'fill', fill: 'border/default', name: 'Line' });
  for (const [l, i] of [['Python', 'code'], ['SQL', 'database'], ['Markdown', 'type']]) btn(r, [l, 'Ghost', i, 'sm']);
  R(r, { w: 10, h: 1, W: 'fill', fill: 'border/default', name: 'Line' });
}

export function notebook() {
  const { content } = screen('03 Workspaces · Notebook', { area: 'data', title: 'Workspaces', h: 1080, crumbs: ['Workspaces', 'ML', 'churn_features.ipynb'], customSidebar: wsPanel('churn_features.ipynb') });
  editorTabs(content, 'churn_features.ipynb');
  const nb = F(content, { name: 'Notebook toolbar', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 10] });
  const k = F(nb, { name: 'Kernel', w: 100, h: 24, W: 'hug', dir: 'h', g: 5, ai: 'center', p: [0, 6], r: 6 });
  R(k, { type: 'ellipse', w: 6, h: 6, fill: 'status/success', name: 'Dot' }); T(k, 'Python 3.12', 'Caption', { c: 'text/secondary' }); T(k, '· Ready', 'Caption', { c: 'text/muted' }); I(k, 'chevron-down', 'text/muted', 11);
  ctxPicker(nb, 'boxes', 'Packages');
  T(nb, 'Saved', 'Caption', { c: 'text/muted' });
  spacer(nb);
  rolePill(nb, 'ML_ENG', { solid: true });
  ctxPicker(nb, 'database', 'ml_db');
  btn(nb, ['Share', 'Secondary', null, 'sm']); btn(nb, ['Run all', 'Primary', 'play', 'sm']); iconBtn(nb, 'ellipsis', 'Ghost', 'sm');
  const area = F(content, { name: 'Notebook area', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', clipC: true, stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
  const scroll = F(area, { name: 'Scroll', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', p: [18, 20, 40, 20], clipC: true });
  const page = F(scroll, { name: 'Document', w: 740, h: 100, H: 'hug', dir: 'v', g: 8 });
  const hd = F(page, { name: 'Heading', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [0, 12, 6, 12] });
  T(hd, 'Churn features by plan', 'Title/Document');
  const m = row(hd, { ai: 'center', g: 8 }); U(m, 'Avatar', { Size: '20', Tone: 'Lake', Initials: 'DF' });
  T(m, 'Dwicky F. · edited 2 min ago', 'Caption', { c: 'text/muted' });
  nbText(page, (t) => T(t, 'Plan-level churn features from the v4 inputs. The result feeds the churn_risk model and is written back to the feature store as ML_ENG.', 'Body/Prose', { c: 'text/secondary', W: 'fill' }));
  nbCell(page, { name: 'load_inputs', lang: 'Python', meta: '0.8 s', lines: ['import lakespace', 'con = lakespace.connect()', "df = con.sql('SELECT * FROM ml_db.churn_inputs_v4').df()", 'df.shape'],
    out: (o) => T(o, '(48210, 31)', 'Mono', { c: 'text/primary' }) });
  nbCell(page, { name: 'plan_rates', lang: 'SQL', meta: '142 ms · 3 rows', active: true,
    lines: ['SELECT plan, AVG(churned) AS churn_rate, MEDIAN(seats) AS seats', 'FROM ml_db.churn_inputs_v4', 'GROUP BY plan', 'ORDER BY churn_rate DESC;'],
    out: (o) => { const w = col(o, { w: 420, g: 0 }); const g = F(w, { name: 'Grid frame', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', r: 8, stroke: 'border/default', clipC: true });
      resultGrid(g, [{ l: 'PLAN', t: 'text' }, { l: 'CHURN_RATE', t: 'num', w: 120 }, { l: 'SEATS', t: 'num', w: 90 }], [['Starter', '0.084', '3'], ['Team', '0.041', '12'], ['Enterprise', '0.012', '140']]); } });
  nbCell(page, { name: 'write_features', lang: 'Python', running: true, lines: ['features = plan_rates.to_pandas()', "con.write('ml_db.churn_features', features)"] });
  nbInsert(page);
  nbText(page, (t) => { T(t, 'Check against last quarter', 'Title/Section'); T(t, 'Starter churn rose from 0.071. The chart compares the same cohort.', 'Body/Prose', { c: 'text/secondary', W: 'fill' }); });
  nbCell(page, { name: 'quarter_chart', lang: 'Python', meta: 'Not run since edit', stale: true, lines: ["q = con.sql('SELECT plan, quarter, AVG(churned) AS rate FROM ml_db.churn_inputs_v4 GROUP BY 1, 2')", "q.plot.bar(x='quarter', y='rate')"],
    out: (o) => { barChart(o, [71, 84, 38, 41, 11, 12], { w: 420, h: 80, labels: ['Q2', 'Q3', 'Q2', 'Q3', 'Q2', 'Q3'], highlight: 1 }); legend(o, [['Starter Q3', 'chart/1'], ['Other', 'chart/7']]); } });
  // outline rail
  const rail = F(area, { name: 'Outline', w: 168, h: 100, H: 'fill', dir: 'v', g: 2, p: [18, 12], stroke: 'border/subtle', strokeSides: [0, 0, 0, 1] });
  T(rail, 'Outline', 'Caption', { c: 'text/muted' }); F(rail, { name: 'gap', w: 4, h: 6 });
  for (const [label, kind, on, mono] of [['Churn features by plan', 'h'], ['load_inputs', 'Python', false, true], ['plan_rates', 'SQL', true, true], ['write_features', 'Python', false, true],
    ['Check against last quarter', 'h'], ['quarter_chart', 'Python', false, true]]) {
    const r = F(rail, { name: label, w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 6 });
    R(r, { w: 2, h: 16, r: 1, fill: on ? 'accent/lake' : 'border/default', name: 'Bar' });
    T(r, label, mono ? 'Mono' : 'Caption', { c: on ? 'accent/lake' : mono ? 'text/secondary' : 'text/primary', W: 'fill', trunc: true });
  }
  statusBar(content, ['4 cells · 1 running', '·', 'CPU 12%', '·', 'MEM 1.4 GB   ']);
}

export function explorer() { exTable(); }

export function connections() {
  const { content } = screen('05 Connections', { area: 'data', title: 'Connections' });
  header(content, { title: 'Connections', desc: 'External databases and warehouses LakeSpace can read and write.', actions: [['New connection', 'Primary', 'plus']] });
  const b = body(content);
  section(b, 'Catalogs', { desc: 'Queries run as your role. Credentials are stored encrypted and never shown again.', right: (r) => segmented(r, [['All', 5], ['Healthy', 4], ['Needs attention', 1]]) });
  list(b, [
    { tile: ['lake', 'database'], name: 'default_catalog', desc: 'Built-in LakeSpace storage', chip: [null, 'Type', 'Internal'], stats: [['Databases', '6'], ['Tables', '182'], ['Latency', '4 ms']], status: ['Success', 'Healthy'] },
    { tile: ['teal', 'cloud'], name: 'snowflake_prod', desc: 'Analytics warehouse, key-pair sign-in', chip: [null, 'Type', 'Snowflake'], stats: [['Databases', '3'], ['Tables', '96'], ['Latency', '210 ms']], status: ['Success', 'Healthy'] },
    { tile: ['green', 'database'], name: 'postgres_crm', desc: 'CRM replica, read and write-back', chip: [null, 'Type', 'PostgreSQL'], stats: [['Databases', '1'], ['Tables', '41'], ['Latency', '18 ms']], status: ['Success', 'Healthy'] },
    { tile: ['amber', 'database'], name: 'starrocks_legacy', desc: 'Old cluster, kept for migration', chip: [null, 'Type', 'StarRocks'], stats: [['Databases', '9'], ['Tables', '311'], ['Latency', '—']], status: ['Warning', 'Slow'] },
    { tile: ['slate', 'database'], name: 'pg_sandbox', desc: 'Scratch space for experiments', chip: [null, 'Type', 'PostgreSQL'], stats: [['Databases', '1'], ['Tables', '12'], ['Latency', '9 ms']], status: ['Neutral', 'Paused'] },
  ]);
  const tpl = row(b, { ai: 'center', g: 10, p: [12, 14], r: 12, fill: 'bg/subtle' });
  U(tpl, 'Icon tile', { Tone: 'slate', Size: '28', Icon: 'plus' });
  const tc = col(tpl, { g: 0 }); T(tc, 'Add another source', 'Body/Medium'); T(tc, 'StarRocks, PostgreSQL and Snowflake are supported', 'Caption', { c: 'text/muted' });
  for (const l of ['StarRocks', 'PostgreSQL', 'Snowflake']) U(tpl, 'Chip', { Key: '', Value: l, 'Show icon': false });
}

/** 06: a stage is an object in the explorer. Files on the left, the selected file on the right. */
export function stages() {
  const { content, inspector } = exScreen('06 Database Explorer · Stage files', { crumbs: ['sales_db', '@raw_stage'], tree: { open: 'stages', sel: '@raw_stage' }, inspector: true, inspectorW: 300,
    header: { icon: 'hard-drive', tone: 'green', path: ['default_catalog', 'sales_db'], name: '@raw_stage', actions: [['Upload', 'Secondary', 'upload'], ['Query files', 'Primary', 'terminal']],
      facts: [['hard-drive', 'Managed'], ['file', '214 files · 18.2 GB'], ['user-cog', '2 roles can read'], ['dot', 'Upload 6 min ago']], tabs: [['Files', 214], 'Insights', 'Access', 'DDL'], active: 0 } });
  const b = body(content, { p: [12, 20, 20, 20], g: 12 });
  toolbar(b, { search: 'Search files', seg: [['All', 214], ['CSV'], ['Parquet'], ['JSON']], result: 'crm /' });
  table(b, [{ l: '', w: 40 }, { l: 'Name', strong: true }, { l: 'Format', w: 80 }, { l: 'Size', w: 76, num: true }, { l: 'Modified', w: 104 }, { l: '', w: 44 }], [
    [{ check: false }, { icon: 'folder', t: 'archive' }, '—', '—', 'Nov 01', { menu: true }],
    [{ check: true }, { icon: 'file-text', t: 'orders_2026_11.csv' }, 'CSV', '1.2 GB', 'Today 06:02', { menu: true }],
    [{ check: false }, { icon: 'file-text', t: 'orders_2026_10.csv' }, 'CSV', '1.1 GB', 'Nov 01', { menu: true }],
    [{ check: false }, { icon: 'file', t: 'events_eu.parquet' }, 'Parquet', '4.8 GB', 'Today 05:40', { menu: true }],
    [{ check: false }, { icon: 'file-braces', t: 'accounts_sync.json' }, 'JSON', '96 MB', 'Yesterday', { menu: true }]], { selected: 1, footer: 'Showing 1–5 of 214' });
  panelHeader(inspector, 'orders_2026_11.csv', { eyebrow: 'File', tile: ['green', 'file-text'] });
  const ib = col(inspector, { p: 16, g: 14 });
  props(ib, [['Path', 'crm/orders_2026_11.csv'], ['Size', '1.2 GB'], ['Rows (est.)', '4.1M'], ['Header', 'Detected'], ['Delimiter', 'Comma'], ['Loaded by', 'orders_pipe']], { kw: 88, mono: ['Path'] });
  T(ib, 'Query this file', 'Title/Section');
  const cc = card(ib, { p: 0, fill: 'bg/subtle' }); code(cc, ['SELECT *', 'FROM @raw_stage.crm.orders_2026_11.csv', 'LIMIT 100;'], { numbers: false, p: [10, 12] });
  const a = row(ib, { g: 8 }); btn(a, ['Open in editor', 'Secondary', 'file-code', 'sm']); btn(a, ['Load into table', 'Ghost', 'upload', 'sm']);
}

/** 07: the Functions group of a schema. */
export function functions() {
  const { content } = exScreen('07 Database Explorer · Functions', { crumbs: ['sales_db', 'Functions'], tree: { open: 'functions', sel: 'group:functions' },
    header: { icon: 'sigma', tone: 'green', path: ['default_catalog', 'sales_db'], name: 'Functions', actions: [['New function', 'Primary', 'plus']],
      facts: [['sigma', '6 functions'], ['code', '3 SQL · 1 Python · 2 AI'], ['activity', '214K calls in 30 days']], tabs: [['All', 6], ['SQL', 3], ['Python', 1], ['AI', 2]], active: 0 } });
  const b = body(content, { p: [14, 20, 20, 20] });
  toolbar(b, { search: 'Search functions', filters: ['Owner'] });
  table(b, [{ l: 'Name', strong: true, w: 150 }, { l: 'Signature', mono: true }, { l: 'Language', w: 80 }, { l: 'Returns', w: 104, mono: true }, { l: 'Calls · 30 d', w: 90, num: true }, { l: 'Owner', w: 120 }, { l: '', w: 44 }], [
    ['net_revenue', 'net_revenue(amount, discount, tax)', 'SQL', 'DECIMAL', '182K', 'FINANCE', { menu: true }],
    ['fiscal_quarter', 'fiscal_quarter(d DATE)', 'SQL', 'VARCHAR', '21K', 'FINANCE', { menu: true }],
    ['mask_email', 'mask_email(email VARCHAR)', 'SQL', 'VARCHAR', '8,410', 'DATA_ENG', { menu: true }],
    ['churn_score', 'churn_score(customer_id BIGINT)', 'Python', 'DOUBLE', '1,204', 'ML_ENG', { menu: true }],
    ['return_reason_topic', 'return_reason_topic(note VARCHAR)', 'AI', 'VARCHAR', '1,820', 'SUPPORT', { menu: true }],
    ['review_summary', 'review_summary(body VARCHAR)', 'AI', 'VARCHAR', '640', 'SUPPORT', { menu: true }]], { footer: 'Showing 1–6 of 6' });
}

export function tasks() {
  const { content } = screen('08 Tasks', { area: 'data', title: 'Tasks', counts: { Tasks: 248 } });
  header(content, { title: 'Tasks', desc: 'Scheduled pipelines. Each task runs as its owner role.', actions: [['Templates', 'Secondary', 'layout-grid'], ['New task', 'Primary', 'plus']] });
  const b = body(content, { g: 12 });
  metrics(b, [['Active tasks', '211', '+6', '29 paused · 8 drafts', ['lake', 'workflow']], ['Runs today', '4,312', '+4.1%', 'Last 24 hours', ['green', 'play']],
    ['Success rate', '98.7%', '+0.4%', 'Last 30 days', ['teal', 'circle-check']], ['Failed', '4', '+1', 'Since 06:00', ['rose', 'circle-x'], 'down']]);
  toolbar(b, { search: 'Search tasks', seg: [['All', 248], ['Active', 211], ['Paused', 29], ['Failed', 4]], filters: [['Owner', 'Any role'], 'Schedule', 'Last run'], result: '248 tasks' });
  const T_ = (name, icon = 'workflow') => ({ icon, t: name, strong: true });
  table(b, [{ l: '', w: 40 }, { l: 'Task', strong: true, sort: true }, { l: 'Schedule', w: 112 }, { l: 'Owner', w: 120, mono: true }, { l: 'Last run', w: 104 },
    { l: 'Success', w: 72, num: true }, { l: 'Avg time', w: 76, num: true }, { l: 'Next run', w: 124 }, { l: 'On', w: 52 }, { l: '', w: 44 }], [
    [{ check: false }, T_('daily_revenue_rollup'), 'Daily 06:00', 'FINANCE_ETL', { badge: ['Success', 'Succeeded'] }, '100%', '42 s', 'Tomorrow 06:00', { sw: true }, { menu: true }],
    [{ check: false }, T_('crm_sync'), 'Every 15 min', 'SALES_ETL', { badge: ['Info', 'Running'] }, '99.1%', '12 s', '14:45', { sw: true }, { menu: true }],
    [{ check: true }, T_('returns_backfill'), 'On new file', 'OPS_ETL', { badge: ['Danger', 'Failed'] }, '50.0%', '1m 03s', '—', { sw: true }, { menu: true }],
    [{ check: false }, T_('churn_features_weekly'), 'Mondays 02:00', 'ML_ENG', { badge: ['Success', 'Succeeded'] }, '91.7%', '6m 10s', '—', { sw: false }, { menu: true }],
    [{ check: false }, T_('inventory_snapshot'), 'Hourly', 'OPS_ETL', { badge: ['Success', 'Succeeded'] }, '100%', '18 s', '15:00', { sw: true }, { menu: true }],
    [{ check: false }, T_('marketing_attribution'), 'Daily 04:30', 'MARKETING', { badge: ['Success', 'Succeeded'] }, '97.4%', '3m 41s', 'Tomorrow 04:30', { sw: true }, { menu: true }],
    [{ check: false }, T_('fx_rates_load'), 'Daily 00:15', 'FINANCE_ETL', { badge: ['Success', 'Succeeded'] }, '100%', '4 s', 'Tomorrow 00:15', { sw: true }, { menu: true }],
    [{ check: false }, T_('support_tickets_sync'), 'Every 30 min', 'SUPPORT', { badge: ['Warning', 'Retrying'] }, '94.2%', '27 s', '15:00', { sw: true }, { menu: true }],
    [{ check: false }, T_('budget_import'), 'Not scheduled', 'FINANCE_ETL', { badge: ['Neutral', 'Never run'] }, '—', '—', '—', { sw: false }, { menu: true }],
    [{ check: false }, T_('sessions_compaction'), 'Daily 03:00', 'PLATFORM', { badge: ['Success', 'Succeeded'] }, '100%', '9m 02s', 'Tomorrow 03:00', { sw: true }, { menu: true }],
    [{ check: false }, T_('partner_feed_export'), 'Fridays 18:00', 'SALES_ETL', { badge: ['Success', 'Succeeded'] }, '98.0%', '1m 12s', 'Fri 18:00', { sw: true }, { menu: true }],
    [{ check: false }, T_('gdpr_erasure'), 'Daily 01:00', 'PRIVACY', { badge: ['Success', 'Succeeded'] }, '100%', '51 s', 'Tomorrow 01:00', { sw: true }, { menu: true }],
  ], { footer: '1–12 of 248', pageText: 'Page 1 of 21', selected: 2 });
}

export function taskGraph() {
  const { content, inspector } = screen('09 Task · Run graph', { area: 'data', title: 'Tasks', crumbs: ['Tasks', 'daily_revenue_rollup'], navActive: 'Tasks', inspector: true, inspectorW: 360 });
  const h = F(content, { name: 'Flow header', w: 100, h: 60, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 16], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  iconBtn(h, 'chevron-left', 'Secondary', 'sm');
  const tc = col(h, { g: 0 }); T(tc, 'daily_revenue_rollup', 'Body/Medium');
  const st = row(tc, { ai: 'center', g: 6 }); R(st, { type: 'ellipse', w: 6, h: 6, fill: 'status/success' }); T(st, 'Active · 30 runs · edited 3 days ago', 'Caption', { c: 'text/muted' });
  U(h, 'Switch', { On: 'On' }); T(h, 'Active', 'Body'); btn(h, ['Run now', 'Secondary', 'play', 'sm']); btn(h, ['Save changes', 'Primary', 'check', 'sm']);
  const cv = F(content, { name: 'Canvas', w: 100, h: 100, W: 'fill', H: 'fill', fill: 'bg/subtle', dir: 'v', ai: 'center', p: [18, 0], g: 0 });
  const note = F(cv, { name: 'Note', w: 100, h: 24, W: 'hug', dir: 'h', g: 6, ai: 'center', p: [0, 10], r: 12, fill: 'bg/surface', stroke: 'border/default' });
  I(note, 'info', 'text/muted', 12); T(note, 'Live task · edits apply from the next run', 'Caption', { c: 'text/secondary' });
  const node = (tile, ic, t, d, sel) => {
    F(cv, { name: 'link', w: 1, h: 22, fill: 'border/strong' });
    const n = F(cv, { name: t, w: 280, h: 52, dir: 'h', g: 10, ai: 'center', p: [0, 12], r: 12, fill: 'bg/surface', stroke: sel ? 'accent/lake' : 'border/default', sw: sel ? 1.5 : 1,
      effects: sel ? [{ type: 'dropShadow', color: '#2F5BEA24', offset: [0, 0], radius: 0, spread: 3 }] : undefined });
    U(n, 'Icon tile', { Tone: tile, Size: '28', Icon: ic }); const c = col(n, { g: 0 }); T(c, t, 'Body/Medium'); T(c, d, 'Caption', { c: 'text/muted' });
  };
  node('slate', 'clock', 'Every day at 06:00', 'Schedule · Asia/Jakarta');
  node('lake', 'terminal', 'extract_orders', 'SQL · last run 12 s', true);
  node('lake', 'terminal', 'build_revenue_mart', 'SQL · last run 21 s');
  node('green', 'circle-check', 'check_row_counts', 'Assertion · 3 checks');
  node('amber', 'bell', 'Notify #revenue', 'Only on failure');
  const z = F(cv, { name: 'Zoom', w: 100, h: 28, W: 'hug', dir: 'h', g: 4, ai: 'center', p: [0, 6], r: 8, fill: 'bg/surface', stroke: 'border/default', x: 16, y: 600, absolute: true });
  T(z, '−', 'Body', { c: 'text/muted' }); T(z, '100%', 'Caption'); T(z, '+', 'Body', { c: 'text/muted' }); T(z, '  Fit', 'Caption', { c: 'text/secondary' });
  panelHeader(inspector, 'extract_orders', { eyebrow: 'Step 2 · SQL', tile: ['lake', 'terminal'], tabs: ['Query', 'Settings', 'Runs'] });
  const ib = col(inspector, { p: 16, g: 14 });
  field(ib, 'Step name', 'extract_orders'); selectF(ib, 'Run as', 'FINANCE');
  const qc = card(ib, { p: 0, fill: 'bg/subtle' }); code(qc, ['INSERT INTO finance_db.daily_revenue', 'SELECT order_date, SUM(amount)', 'FROM sales_db.orders', 'GROUP BY order_date;'], { numbers: false, p: [10, 12] });
  toggleRow(ib, 'Retry on failure', 'Up to 3 times', true); toggleRow(ib, 'Skip on weekends', null, false);
  divider(ib);
  const s = row(ib, { ai: 'center' }); T(s, 'Last 30 days', 'Caption', { c: 'text/muted', W: 'fill' }); T(s, 'Since Nov 1', 'Caption', { c: 'text/muted' });
  const sr = row(ib, { g: 0, r: 10, fill: 'bg/subtle', p: [10, 12] });
  for (const [l, v, n] of [['Runs', '30'], ['Rows', '48.2K'], ['Avg', '12 s']]) { const c = col(sr, { g: 0 }); T(c, l, 'Caption', { c: 'text/muted' }); T(c, v, 'Figure/Small'); }
  const a = row(ib, { g: 8 }); btn(a, ['Open in editor', 'Secondary', 'file-code', 'sm']); btn(a, ['Preview', 'Ghost', 'eye', 'sm']);
}
