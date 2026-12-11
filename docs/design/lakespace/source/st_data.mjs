// State screens for Home and Data. Each export in LIST draws one 1440x900 screen.
import { F, T, R, I, U, set, C } from './lib.mjs';
import * as K from './kit.mjs';
import * as SC from './screens.mjs';
import * as EX from './explorer.mjs';

export const LIST = [];
const { row, col, spacer, btn, iconBtn, card, table, props, field, selectF, toggleRow, callout, segmented, tabs, code, tree, divider, header, body, section, toolbar, stats, metrics, legend, lineChart, resultGrid, panelHeader, rolePill, menuList } = K;

// ---------------- local building blocks ----------------
/** Described menu item (icon tile, label, description). */
function described(m, label, desc, icon, hover, key) {
  set(U(m, 'Menu item / described', { State: hover ? 'Hover' : 'Default', Label: label, Description: desc, Icon: icon, 'Show key': !!key, Key: key || '' }), { sizingH: 'fill' });
}
/** Popover with an optional title row, for pickers that are more than a list. */
function popover(sc, o) {
  const m = K.floating(sc, { name: o.name, w: o.w, x: o.x, y: o.y, p: 0, g: 0, r: 12 });
  if (o.title) {
    const h = F(m, { name: 'Header', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 12], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
    T(h, o.title, 'Body/Medium', { W: 'fill' }); if (o.right) o.right(h);
  }
  return m;
}
function footRow(m, build) {
  const f = F(m, { name: 'Footer', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 12], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  build(f); return f;
}
/** Option card with a radio, used in dialogs. */
function optionCard(p, on, title, desc, tile) {
  const o = F(p, { name: title, w: 100, h: 52, W: 'fill', H: 'hug', dir: 'h', g: 10, ai: 'center', p: [10, 12], r: 10, stroke: on ? 'accent/lake' : 'border/default', sw: on ? 1.5 : 1, fill: on ? 'bg/selected' : null });
  if (tile) U(o, 'Icon tile', { Tone: tile[0], Size: '28', Icon: tile[1] });
  const c = col(o, { g: 0 }); T(c, title, 'Body/Medium'); T(c, desc, 'Caption', { c: 'text/muted' });
  U(o, 'Radio', { Selected: on ? 'On' : 'Off' });
  return o;
}
function label(p, t, right) { const r = row(p, { ai: 'center', g: 6 }); T(r, t, 'Caption', { c: 'text/secondary', W: 'fill' }); if (right) T(r, right, 'Caption', { c: 'text/muted' }); return r; }
function input(p, value, o = {}) { const i = U(p, 'Input', { State: o.state || 'Default', Value: value, 'Show icon': !!o.icon }); set(i, o.w ? { width: o.w } : { sizingH: 'fill' }); return i; }
function sel(p, value, w) { const s = U(p, 'Select', { Value: value }); set(s, w ? { width: w } : { sizingH: 'fill' }); return s; }

// ---------------- Workspace shell (local copy of the 02 layout, with hooks) ----------------
const OPEN_FILES = [['orders_by_region.sql', 'file-code'], ['margin_by_plan.sql', 'file-code', true], ['churn_features.ipynb', 'notebook-pen'], ['feature_checks.sql', 'file-code']];
const QUERY = ['-- Net revenue by region, last full quarter', 'SELECT r.region_name,', '       COUNT(o.order_id) AS orders,', '       SUM(o.amount) AS revenue,',
  '       AVG(o.amount) AS avg_order,', '       MIN(o.order_date) AS first_order', 'FROM sales_db.orders o', 'JOIN sales_db.regions r ON r.region_id = o.region_id',
  "WHERE o.order_date >= '2026-07-01'", "  AND o.order_date <  '2026-10-01'", 'GROUP BY r.region_name', 'ORDER BY revenue DESC;'];
const wsPanel = (active) => (b) => {
  const sb = F(b, { name: 'Workspace panel', w: 244, h: 100, H: 'fill', dir: 'v', g: 0, fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 1, 0, 0], clipC: true });
  const sec = (title, o = {}) => {
    const s = F(sb, { name: title, w: 100, h: 100, W: 'fill', H: o.fill ? 'fill' : 'hug', dir: 'v', g: 6, p: [8, 8, 10, 8], stroke: o.last ? null : 'border/default', strokeSides: [0, 0, 1, 0], clipC: true });
    const h = row(s, { ai: 'center', g: 4, p: [0, 0, 0, 4] });
    if (o.wsIcon) I(h, o.wsIcon, 'text/muted', 13);
    const sw = o.chevron ? F(h, { name: 'Workspace switcher', w: 100, h: 24, W: 'hug', dir: 'h', g: 4, ai: 'center', p: [0, 6, 0, 4], r: 6 }) : h;
    T(sw, title, 'Title/Section'); if (o.chevron) I(sw, 'chevron-down', 'text/muted', 12);
    spacer(h); for (const i of o.icons || ['ellipsis']) iconBtn(h, i, 'Ghost', 'sm');
    if (o.search) set(U(s, 'Input', { State: 'Default', Value: o.search }), { sizingH: 'fill', height: 24 });
    return s;
  };
  const a = (n) => ({ leaf: true, active: n === active, ic: n === active ? 'accent/lake' : undefined });
  const s1 = sec('My workspace', { chevron: true, wsIcon: 'user', icons: ['ellipsis', 'minus'], search: 'Search files' });
  set(btn(s1, ['Add new', 'Secondary', 'plus', 'sm']), { sizingH: 'fill' });
  tree(s1, [[0, 'folder-open', 'Sales', { open: true }], [1, 'file-code', 'orders_by_region.sql', a('orders_by_region.sql')], [1, 'file-code', 'margin_by_plan.sql', a('margin_by_plan.sql')],
    [1, 'notebook-pen', 'forecast_q4.ipynb', a('forecast_q4.ipynb')], [0, 'folder-open', 'ML', { open: true }], [1, 'notebook-pen', 'churn_features.ipynb', a('churn_features.ipynb')],
    [1, 'file-code', 'feature_checks.sql', a('feature_checks.sql')], [0, 'folder', 'Finance']]);
  const s3 = sec('Database explorer', { icons: ['refresh-cw', 'minus'], search: 'Search objects', fill: true, last: true });
  tree(s3, [[0, 'database', 'default_catalog', { open: true }], [1, 'layers', 'sales_db', { open: true }], [2, null, 'Tables', { open: true, right: '5' }],
    [3, 'table', 'customers', { leaf: true }], [3, 'table', 'orders', { leaf: true }], [3, 'table', 'regions', { leaf: true }], [2, null, 'Views', { right: '2' }],
    [1, 'layers', 'finance_db'], [1, 'layers', 'ml_db'], [0, 'cloud', 'snowflake_prod'], [0, 'database', 'postgres_crm']]);
};
function editorTabs(content, active) {
  const s = F(content, { name: 'Open files', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 6, 0, 6], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  for (const [name, icon, unsaved] of OPEN_FILES) {
    const on = name === active;
    set(U(s, 'Editor tab', { State: on ? 'Active' : 'Default', Label: name, Icon: icon, Unsaved: !!unsaved, 'Show menu': on, 'Show close': !unsaved }), { width: 150 });
  }
  iconBtn(s, 'plus', 'Ghost', 'sm'); spacer(s); iconBtn(s, 'columns-3', 'Ghost', 'sm');
}
function ctxPicker(p, icon, lbl) {
  const f = F(p, { name: lbl, w: 80, h: 24, W: 'hug', dir: 'h', g: 5, ai: 'center', p: [0, 6, 0, 6], r: 6 });
  I(f, icon, 'text/muted', 12); T(f, lbl, 'Caption', { c: 'text/secondary' }); I(f, 'chevron-down', 'text/muted', 11);
  return f;
}
function sqlToolbar(content, o = {}) {
  const r = F(content, { name: 'Editor toolbar', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 10] });
  if (o.running) {
    const st = F(r, { name: 'Stop', w: 60, h: 24, W: 'hug', dir: 'h', g: 5, ai: 'center', p: [0, 8], r: 7, fill: 'bg/surface', stroke: 'border/strong' });
    R(st, { w: 8, h: 8, r: 2, fill: 'status/danger', name: 'Stop glyph' }); T(st, 'Stop', 'Caption/Medium');
  } else {
    const run = F(r, { name: 'Run', w: 52, h: 24, W: 'hug', dir: 'h', r: 7, fill: 'action/primary', clipC: true });
    const a = F(run, { name: 'Run statement', w: 30, h: 24, dir: 'h', ai: 'center', jc: 'center' }); I(a, 'play', 'text/inverse', 12);
    R(run, { w: 1, h: 24, fill: '#FFFFFF4D', name: 'Split' });
    const c = F(run, { name: 'Run options', w: 22, h: 24, dir: 'h', ai: 'center', jc: 'center' }); I(c, 'chevron-down', 'text/inverse', 12);
  }
  iconBtn(r, 'message-square', 'Ghost', 'sm'); iconBtn(r, 'wand-sparkles', 'Ghost', 'sm');
  T(r, o.saved || 'Saved 2 min ago', 'Caption', { c: 'text/muted' });
  spacer(r); rolePill(r, 'ANALYST', { solid: true }); ctxPicker(r, 'database', 'default_catalog.sales_db'); iconBtn(r, 'ellipsis', 'Ghost', 'sm');
}
function statusBar(content, right) {
  const r = F(content, { name: 'Status bar', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 4, p: [0, 6], stroke: 'border/default', strokeSides: [1, 0, 0, 0], fill: 'bg/subtle' });
  iconBtn(r, 'panel-left', 'Ghost', 'sm'); iconBtn(r, 'panel-bottom', 'Ghost', 'sm'); spacer(r);
  for (const t of right) T(r, t, 'Caption', { c: 'text/muted' });
  iconBtn(r, 'keyboard', 'Ghost', 'sm');
}
/** Results panel frame: tabs, then o.body(p). */
function resultsFrame(content, o) {
  const p = F(content, { name: 'Results', w: 100, h: o.h || 330, W: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [1, 0, 0, 0], clipC: true });
  tabs(p, [['Results'], 'Query details'], o.tab || 0, (r) => { T(r, o.when || 'Ran 2 min ago', 'Caption', { c: o.whenC || 'text/muted' }); iconBtn(r, 'minus', 'Ghost', 'sm'); }, { p: [0, 12] });
  o.body(p);
  return p;
}
function wsShell(name, o = {}) {
  const r = K.screen(name, { area: 'data', title: 'Workspaces', crumbs: ['Workspaces', 'My workspace', 'orders_by_region.sql'], customSidebar: wsPanel('orders_by_region.sql') });
  editorTabs(r.content, 'orders_by_region.sql');
  sqlToolbar(r.content, o);
  const ed = F(r.content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  code(ed, o.lines || QUERY, { hl: o.hl ?? 8 });
  if (o.results) resultsFrame(r.content, o.results);
  statusBar(r.content, o.status || ['Ln 9, Col 34', '·', 'SQL', '·', 'Spaces 2   ']);
  return r;
}

// ================= 01 Home =================
export function homeNew() {
  const { screen: sc } = K.stateOf(SC.home, '01a Home · New menu');
  K.focusRing(sc, 1314, 74, 98, 26, 7);
  K.popMenu(sc, { name: 'New menu', x: 1176, y: 106, w: 236, items: [['#', 'Create'], ['SQL file', 'file-code', '⌥N'], ['Notebook', 'notebook-pen'], ['Dashboard', 'layout-dashboard'], ['Task', 'workflow'], '-', ['Upload to a stage', 'upload'], ['Ask Astro', 'message-square', '⌘J']] });
}
export function homeCustomize() {
  const { screen: sc } = K.stateOf(SC.home, '01b Home · Customize');
  K.dim(sc);
  K.dialog(sc, { title: 'Customize Home', desc: 'Choose what shows on your Home page. Only you see these changes.', w: 460, footer: [['Cancel', 'Ghost'], ['Save', 'Primary']], footLeft: (f) => btn(f, ['Reset to default', 'Ghost', 'rotate-ccw', 'sm']), body: (b) => {
    for (const [l, d, on] of [['Metrics', 'Four headline figures for your role', true], ['Query volume', 'Queries per hour, today vs last week', true], ['Pinned', 'Files, dashboards and agents you pinned', true],
      ['Recent work', 'Files, notebooks and dashboards', true], ['Activity', 'Grants, runs and model changes you can see', true], ['Astro suggestions', 'Questions worth asking about your data', false]]) {
      const r = row(b, { ai: 'center', g: 10 }); I(r, 'grip-vertical', 'text/muted', 14); toggleRow(r, l, d, on);
    }
    divider(b);
    const per = col(b, { g: 6 }); T(per, 'Metric period', 'Caption', { c: 'text/secondary' }); segmented(per, [['Today'], ['7 days'], ['30 days']], 0);
  } });
}
/** Local Home copy with a chosen Recent work filter. */
function homeLocal(name, seg) {
  const { content, screen: sc } = K.screen(name, { area: 'home', title: 'Home', crumbs: ['LakeSpace', 'Home'] });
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
  section(rec, 'Recent work', { right: (h) => segmented(h, [['All'], ['Queries'], ['Notebooks'], ['Dashboards']], seg) });
  table(rec, [{ l: 'Query', mono: true }, { l: 'Run as', w: 96, mono: true }, { l: 'Rows', w: 64, num: true }, { l: 'Time', w: 72, num: true }, { l: 'Ran', w: 88 }], [
    [{ t: 'SELECT r.region_name, SUM(o.amount) …', c: 'text/primary' }, 'ANALYST', '6', '184 ms', '2 h ago'],
    [{ t: 'SELECT plan, AVG(churned) FROM ml_db…', c: 'text/primary' }, 'ML_ENG', '3', '142 ms', 'Yesterday'],
    [{ t: 'SELECT * FROM sales_db.order LIMIT 10', c: 'text/primary' }, 'ANALYST', { t: 'Failed', c: 'status/danger' }, '53 ms', 'Yesterday']], { rowH: 40 });
  const act = card(r2, { title: 'Activity', w: 360, g: 4 });
  for (const [i, tone, t, m] of [['SM', 'Green', 'Sara granted FINANCE to maya', '12 min ago'], ['PR', 'Rose', 'Priya trained churn_model v4', '1 h ago'], ['NS', 'Slate', 'daily_revenue_rollup finished', '06:01']]) {
    const it = row(act, { g: 10, ai: 'min', p: [4, 0] }); U(it, 'Avatar', { Size: '24', Tone: tone, Initials: i });
    const c = col(it, { g: 0 }); T(c, t, 'Body'); T(c, m, 'Caption', { c: 'text/muted' });
  }
  return sc;
}
export function homeRecentQueries() { homeLocal('01c Home · Recent work · Queries', 1); }
export function homeMetricMenu() {
  const { screen: sc } = K.stateOf(SC.home, '01d Home · Metric card menu');
  K.focusRing(sc, 490, 139, 22, 22, 6);
  K.popMenu(sc, { name: 'Metric menu', x: 302, y: 166, w: 210, indent: true, items: [['View queries', 'terminal'], ['Open in AI Monitoring', 'activity'], ['Add to a dashboard', 'layout-dashboard'], '-', ['#', 'Compare with'], ['Yesterday', null, null, { check: true }], ['Same day last week'], '-', ['Hide from Home', 'eye-off']] });
}
export function homePinPicker() {
  const { screen: sc } = K.stateOf(SC.home, '01e Home · Pin an item');
  K.focusRing(sc, 1372, 266, 22, 22, 6);
  const m = popover(sc, { name: 'Pin picker', w: 320, x: 1074, y: 294 });
  K.menuSearch(m, 'Search files, dashboards and agents');
  const l = F(m, { name: 'Results', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1, p: 4 });
  const sec = (t) => { const h = F(l, { name: t, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', p: [4, 8, 0, 8] }); T(h, t, 'Caption', { c: 'text/muted' }); };
  const it = (tone, ic, n, d, pinned, hover) => {
    const r = F(l, { name: n, w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 8], r: 6, fill: hover ? 'bg/muted' : null });
    U(r, 'Icon tile', { Tone: tone, Size: '24', Icon: ic }); const c = col(r, { g: 0 }); T(c, n, 'Body', { W: 'fill', trunc: true }); T(c, d, 'Caption', { c: 'text/muted' });
    I(r, 'pin', pinned ? 'accent/lake' : 'text/disabled', 14);
  };
  sec('Recent');
  it('lake', 'file-code', 'margin_by_plan.sql', 'SQL file · Sales', false, true);
  it('lake', 'notebook-pen', 'churn_features.ipynb', 'Notebook · ML', false);
  it('teal', 'layout-dashboard', 'Regional sales', 'Dashboard · pinned', true);
  sec('Agents');
  it('amber', 'message-square', 'Support Triage', 'Agent · 312 questions', false);
  footRow(m, (f) => { T(f, 'Only you see your pins', 'Caption', { c: 'text/muted', W: 'fill' }); U(f, 'Kbd', { Keys: '↵' }); T(f, 'Pin', 'Caption', { c: 'text/muted' }); });
}
LIST.push('homeNew', 'homeCustomize', 'homeRecentQueries', 'homeMetricMenu', 'homePinPicker');

// ================= 02 SQL editor =================
export function wsRunOptions() {
  const { screen: sc } = K.stateOf(SC.workspaces, '02i Workspaces · Run options');
  K.focusRing(sc, 514, 96, 22, 24, 7);
  K.popMenu(sc, { name: 'Run options', x: 484, y: 124, w: 252, indent: true, items: [['Run statement', 'play', '⌘↵'], ['Run all', 'play', '⇧⌘↵'], ['Run selection', 'text-cursor-input', '⌥↵', { muted: true }], '-',
    ['Explain plan', 'list-tree', '⌘E'], ['Estimate cost', 'gauge'], '-', ['#', 'Row limit'], ['100 rows'], ['1,000 rows', null, null, { check: true }], ['10,000 rows'], ['No limit']] });
}
export function wsContextPicker() {
  const { screen: sc } = K.stateOf(SC.workspaces, '02j Workspaces · Database picker');
  K.focusRing(sc, 1223, 96, 172, 24, 6);
  const m = popover(sc, { name: 'Database picker', w: 440, x: 954, y: 124 });
  K.menuSearch(m, 'Search catalogs and databases');
  const cols = F(m, { name: 'Columns', w: 100, h: 236, W: 'fill', dir: 'h' });
  const colm = (t, items, w) => {
    const c = F(cols, { name: t, w: w || 100, h: 100, W: w ? 'fixed' : 'fill', H: 'fill', dir: 'v', g: 1, p: 4, stroke: w ? 'border/default' : null, strokeSides: [0, 1, 0, 0] });
    const h = F(c, { name: 'Head', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', p: [0, 8] }); T(h, t, 'Caption', { c: 'text/muted' });
    for (const [ic, l, on, right, muted] of items) {
      const r = F(c, { name: l, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6, fill: on ? 'bg/selected' : null });
      I(r, ic, on ? 'accent/lake' : 'text/muted', 14); T(r, l, on ? 'Body/Medium' : 'Body', { c: muted ? 'text/muted' : 'text/primary', W: 'fill', trunc: true });
      if (right === 'check') I(r, 'check', 'accent/lake', 14); else if (right === 'more') I(r, 'chevron-right', 'text/muted', 12); else if (right) T(r, right, 'Caption', { c: 'text/muted' });
    }
  };
  colm('Catalog', [['database', 'default_catalog', true, 'more'], ['cloud', 'snowflake_prod', false, 'more'], ['database', 'postgres_crm', false, 'more'], ['database', 'starrocks_legacy', false, 'Slow', true]], 200);
  colm('Database', [['layers', 'sales_db', true, 'check'], ['layers', 'finance_db'], ['layers', 'ml_db'], ['layers', 'marketing_db'], ['layers', 'staging_db']]);
  footRow(m, (f) => { I(f, 'info', 'text/muted', 12); T(f, 'Only databases ANALYST can read are listed', 'Caption', { c: 'text/muted', W: 'fill' }); });
}
export function wsToolbarMenu() {
  const { screen: sc } = K.stateOf(SC.workspaces, '02k Workspaces · File menu');
  K.focusRing(sc, 1401, 97, 22, 22, 6);
  K.popMenu(sc, { name: 'File menu', x: 1190, y: 124, w: 230, items: [['Format SQL', 'wand-sparkles', '⇧⌥F'], ['Toggle comment', 'code', '⌘/'], ['Find and replace', 'search', '⌘F'], '-',
    ['Save as task', 'workflow'], ['Copy link', 'link'], ['Download .sql', 'download'], ['Move to…', 'folder'], '-', ['Editor settings', 'settings'], '-', ['Delete file', 'trash', null, { danger: true }]] });
}
export function wsAddNew() {
  const { screen: sc } = K.stateOf(SC.workspaces, '02l Workspaces · Add new');
  K.focusRing(sc, 237, 121, 227, 22, 7);
  const m = K.floating(sc, { name: 'Add new', w: 280, x: 237, y: 148, p: 4, g: 1, r: 10 });
  described(m, 'SQL file', 'Query one or more databases', 'file-code', true, 'S');
  described(m, 'Notebook', 'Python and SQL cells with outputs', 'notebook-pen', false, 'N');
  described(m, 'Folder', 'Group files in this workspace', 'folder', false, 'F');
  menuList(m, ['-', ['Upload files', 'upload'], ['Start from a template', 'layout-grid']]);
}
export function wsTreeMenu() {
  const { screen: sc } = K.stateOf(SC.workspaces, '02m Workspaces · File right-click menu');
  R(sc, { w: 227, h: 24, x: 237, y: 199, r: 6, stroke: 'accent/lake', sw: 1.5, absolute: true, name: 'Right-clicked row' });
  K.popMenu(sc, { name: 'File menu', x: 392, y: 214, w: 220, items: [['Open', 'file-code', '↵'], ['Open to the side', 'columns-3'], '-', ['Rename', 'pencil', 'F2'], ['Duplicate', 'copy', '⌘D'], ['Move to…', 'folder'], ['Copy path', 'link'],
    ['Download', 'download'], '-', ['Show history', 'history'], '-', ['Delete', 'trash', '⌫', { danger: true }]] });
}
export function wsQueryDetails() {
  wsShell('02n Workspaces · Query details', { results: { tab: 1, h: 330, body: (p) => {
    const b = F(p, { name: 'Details', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', g: 24, p: [14, 16] });
    const l = col(b, { w: 340, g: 10 });
    props(l, [['Query ID', '01bc7b63-0a10-4c2e'], ['Status', { badge: ['Success', 'Succeeded'] }], ['Run as', 'ANALYST'], ['Database', 'default_catalog.sales_db'], ['Started', 'Today 14:02:11'], ['Rows returned', '6']], { kw: 112, mono: ['Query ID', 'Run as', 'Database'] });
    const r = col(b, { g: 12 });
    T(r, 'Where the time went', 'Title/Section');
    const bar = F(r, { name: 'Time bar', w: 100, h: 10, W: 'fill', dir: 'h', r: 5, clipC: true, fill: 'bg/muted' });
    R(bar, { w: 90, h: 10, fill: 'chart/4', name: 'Compile' }); R(bar, { w: 12, h: 10, fill: 'chart/2', name: 'Queue' }); R(bar, { w: 300, h: 10, fill: 'accent/lake', name: 'Execute' });
    const lg = row(r, { g: 16 });
    for (const [l2, v, c] of [['Compile', '41 ms', 'chart/4'], ['Queue', '5 ms', 'chart/2'], ['Execute', '138 ms', 'accent/lake']]) { const it = row(lg, { W: 'hug', ai: 'center', g: 6 }); R(it, { w: 8, h: 8, r: 2, fill: c }); T(it, l2, 'Caption', { c: 'text/secondary' }); T(it, v, 'Caption', { tnum: true }); }
    stats(r, [['Rows scanned', '4.9M'], ['Data read', '312 MB'], ['Cache', '82%', 'hit', 'status/success'], ['Peak memory', '96 MB']]);
    const a = row(r, { g: 8 }); btn(a, ['Open query profile', 'Secondary', 'activity', 'sm']); btn(a, ['Copy query ID', 'Ghost', 'copy', 'sm']); btn(a, ['Ask Astro why', 'Ghost', 'message-square', 'sm']);
  } } });
}
export function wsRunning() {
  wsShell('02o Workspaces · Query running', { running: true, saved: 'Running as ANALYST', status: ['Ln 9, Col 34', '·', 'SQL', '·', 'Running 4.2 s   '], results: { h: 330, when: 'Running · 4.2 s', whenC: 'accent/lake', body: (p) => {
    const b = F(p, { name: 'Progress', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', jc: 'center', g: 10 });
    I(b, 'loader-circle', 'accent/lake', 20);
    T(b, 'Running statement 1 of 1', 'Body/Medium');
    const pr = F(b, { name: 'Bar', w: 320, h: 6, r: 3, fill: 'bg/muted', dir: 'h' }); R(pr, { w: 138, h: 6, r: 3, fill: 'accent/lake', name: 'Done' });
    T(b, '2.1M of about 4.9M rows scanned · 134 MB read', 'Caption', { c: 'text/muted', tnum: true });
    const a = row(b, { W: 'hug', g: 8 }); btn(a, ['Cancel query', 'Secondary', 'x', 'sm']); btn(a, ['Keep running in the background', 'Ghost', null, 'sm']);
  } } });
}
export function wsError() {
  const lines = QUERY.slice(); lines[3] = '       SUM(o.ammount) AS revenue,';
  const r = wsShell('02p Workspaces · Query error', { lines, hl: 3, saved: 'Saved just now', status: ['Ln 4, Col 15', '·', '1 problem', '·', 'SQL   '], results: { h: 330, when: 'Failed after 53 ms', whenC: 'status/danger', body: (p) => {
    const b = F(p, { name: 'Error', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: [14, 16] });
    const e = F(b, { name: 'Error card', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'h', g: 10, p: [12, 14], r: 10, fill: 'status/danger-bg' });
    I(e, 'circle-x', 'status/danger', 16);
    const c = col(e, { g: 4 }); T(c, "Column 'o.ammount' was not found in sales_db.orders", 'Body/Medium');
    T(c, 'Line 4, column 15. Did you mean amount?', 'Caption', { c: 'text/secondary' });
    const a = row(c, { g: 8, p: [6, 0, 0, 0] }); btn(a, ['Replace with amount', 'Secondary', 'check', 'sm']); btn(a, ['Ask Astro to fix', 'Ghost', 'message-square', 'sm']); btn(a, ['Copy error', 'Ghost', 'copy', 'sm']);
    props(b, [['Query ID', '01bc7b71-0a10-4c2e'], ['Run as', 'ANALYST'], ['Error code', '1054 · unknown column']], { kw: 112, mono: ['Query ID', 'Run as'] });
  } } });
  R(r.screen, { w: 59, h: 2, x: 598, y: 207, fill: 'status/danger', absolute: true, name: 'Error underline' });
  R(r.screen, { type: 'ellipse', w: 6, h: 6, x: 484, y: 197, fill: 'status/danger', absolute: true, name: 'Error marker' });
  const tip = K.floating(r.screen, { name: 'Error tooltip', w: 260, x: 598, y: 214, p: [8, 10], g: 2, r: 8 });
  T(tip, "Unknown column 'ammount'", 'Caption/Medium'); T(tip, 'orders has amount · DECIMAL(12,2)', 'Caption', { c: 'text/muted' });
}
export function wsColumnMenu() {
  const { screen: sc } = K.stateOf(SC.workspaces, '02q Workspaces · Result column menu');
  K.focusRing(sc, 1084, 508, 128, 24, 4);
  K.popMenu(sc, { name: 'Column menu', x: 1084, y: 538, w: 220, items: [['#', 'REVENUE · DECIMAL(18,2)'], ['Sort ascending', 'arrow-up'], ['Sort descending', 'arrow-down', null, { check: true }], '-', ['Filter values…', 'funnel'], ['Chart this column', 'chart-column'],
    '-', ['Copy column', 'copy'], ['Copy name', 'type'], ['Hide column', 'eye-off']] });
}
export function wsAutocomplete() {
  const lines = QUERY.slice(0, 8); lines[7] = 'JOIN sales_db.re';
  const r = wsShell('02r Workspaces · Autocomplete', { lines, hl: 7, saved: 'Unsaved changes', status: ['Ln 8, Col 17', '·', 'SQL', '·', 'Spaces 2   '],
    results: { h: 330, body: (p) => { const b = F(p, { name: 'Empty', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', jc: 'center', g: 6 }); I(b, 'play', 'text/muted', 18); T(b, 'Run the query to see results', 'Body', { c: 'text/muted' }); U(b, 'Kbd', { Keys: '⌘↵' }); } } });
  R(r.screen, { w: 1, h: 16, x: 631, y: 264, fill: 'accent/lake', absolute: true, name: 'Caret' });
  const m = K.floating(r.screen, { name: 'Autocomplete', w: 420, x: 584, y: 284, p: 0, g: 0, r: 10 });
  const pane = F(m, { name: 'Panes', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h' });
  const l = F(pane, { name: 'Suggestions', w: 220, h: 100, H: 'hug', dir: 'v', g: 1, p: 4, stroke: 'border/default', strokeSides: [0, 1, 0, 0] });
  for (const [ic, n, t, on] of [['table', 'regions', 'table', true], ['table', 'returns', 'table'], ['table', 'returns_archive', 'table'], ['eye', 'revenue_daily', 'view'], ['sigma', 'regexp_extract', 'function']]) {
    const it = F(l, { name: n, w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6, fill: on ? 'bg/selected' : null });
    I(it, ic, on ? 'accent/lake' : 'text/muted', 13); T(it, n, 'Mono', { W: 'fill', c: 'text/primary' }); T(it, t, 'Caption', { c: 'text/muted' });
  }
  const d = F(pane, { name: 'Detail', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 6, p: [10, 12] });
  T(d, 'sales_db.regions', 'Mono', { c: 'text/primary' }); T(d, '6 rows · 3 columns', 'Caption', { c: 'text/muted' });
  for (const [n, t] of [['region_id', 'INT'], ['region_name', 'VARCHAR'], ['country_code', 'CHAR(2)']]) { const rr = row(d, { ai: 'center', g: 6 }); T(rr, n, 'Mono', { W: 'fill', c: 'text/secondary' }); T(rr, t, 'Caption', { c: 'text/muted' }); }
  footRow(m, (f) => { for (const [k, t] of [['↑↓', 'Move'], ['Tab', 'Insert'], ['esc', 'Close']]) { U(f, 'Kbd', { Keys: k }); T(f, t, 'Caption', { c: 'text/muted' }); } });
}
LIST.push('wsRunOptions', 'wsContextPicker', 'wsToolbarMenu', 'wsAddNew', 'wsTreeMenu', 'wsQueryDetails', 'wsRunning', 'wsError', 'wsColumnMenu', 'wsAutocomplete');

// ================= 03 Notebook =================
export function nbCellMenu() {
  const { screen: sc } = K.stateOf(SC.notebook, '03a Notebook · Cell menu');
  K.focusRing(sc, 1192, 440, 22, 22, 6);
  K.popMenu(sc, { name: 'Cell menu', x: 984, y: 466, w: 230, items: [['Run cell', 'play', '⇧↵'], ['Run cells above', 'arrow-up'], ['Run this and below', 'arrow-down'], '-', ['Move up', 'chevron-up', '⌥↑'], ['Move down', 'chevron-down', '⌥↓'],
    ['Duplicate', 'copy'], ['Change to Python', 'code'], '-', ['Collapse output', 'minus'], ['Clear output', 'x'], '-', ['Delete cell', 'trash', '⌘⌫', { danger: true }]] });
}
export function nbInsertMenu() {
  const { screen: sc } = K.stateOf(SC.notebook, '03b Notebook · Insert cell');
  K.focusRing(sc, 762, 796, 212, 24, 7);
  const m = K.floating(sc, { name: 'Insert cell', w: 300, x: 718, y: 826, p: 4, g: 1, r: 10 });
  described(m, 'Python', 'Code with lakespace.connect()', 'code', true, 'P');
  described(m, 'SQL', 'Query as ML_ENG, output as a table', 'database', false, 'S');
  described(m, 'Markdown', 'Headings, notes and links', 'type', false, 'M');
  menuList(m, ['-', ['Chart from a result', 'chart-column'], ['Ask Astro to write a cell', 'message-square', '⌘J']]);
}
export function nbKernel() {
  const { screen: sc } = K.stateOf(SC.notebook, '03c Notebook · Kernel and packages');
  K.focusRing(sc, 478, 96, 128, 24, 6);
  const m = popover(sc, { name: 'Kernel', w: 340, x: 478, y: 126, title: 'Python 3.12', right: (h) => U(h, 'Badge', { Tone: 'Success', Label: 'Ready' }) });
  const b = F(m, { name: 'Body', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [10, 12] });
  for (const [l, v, pct] of [['Memory', '1.4 of 4 GB', 0.35], ['CPU', '12%', 0.12]]) {
    const c = col(b, { g: 4 }); label(c, l, v); const pr = F(c, { name: 'Bar', w: 100, h: 4, W: 'fill', r: 2, fill: 'bg/muted', dir: 'h' }); R(pr, { w: Math.round(316 * pct), h: 4, r: 2, fill: 'accent/lake', name: 'Used' });
  }
  T(b, 'Runs in an isolated sandbox as ML_ENG. Up for 38 min.', 'Caption', { c: 'text/muted' });
  const a = row(b, { g: 6 }); btn(a, ['Restart', 'Secondary', 'rotate-ccw', 'sm']); btn(a, ['Interrupt', 'Secondary', 'circle-pause', 'sm']); btn(a, ['Shut down', 'Ghost', null, 'sm']);
  divider(b);
  label(b, 'Packages', '14 installed');
  for (const [n, v, added] of [['lakespace', '0.9.4', false], ['pandas', '2.3.1', false], ['scikit-learn', '1.7.0', true], ['matplotlib', '3.10.3', false]]) {
    const r = row(b, { ai: 'center', g: 8 }); T(r, n, 'Mono', { W: 'fill', c: 'text/primary' }); if (added) U(r, 'Tag', { Label: 'Added by you' }); T(r, v, 'Mono', { c: 'text/muted' });
  }
  const ar = row(b, { g: 6, ai: 'center' }); input(ar, 'Add a package, e.g. xgboost'); btn(ar, ['Install', 'Secondary', null, 'sm']);
}
export function nbMenu() {
  const { screen: sc } = K.stateOf(SC.notebook, '03d Notebook · Notebook menu');
  K.focusRing(sc, 1401, 96, 22, 22, 6);
  K.popMenu(sc, { name: 'Notebook menu', x: 1194, y: 124, w: 230, items: [['Run all', 'play', '⇧⌘↵'], ['Restart and run all', 'rotate-ccw'], ['Clear all outputs', 'x'], '-',
    ['Schedule as a task', 'calendar-clock'], ['Export as .ipynb', 'download'], ['Export as HTML', 'file-text'], ['Copy link', 'link'], '-', ['Notebook settings', 'settings'], '-', ['Delete notebook', 'trash', null, { danger: true }]] });
}
LIST.push('nbCellMenu', 'nbInsertMenu', 'nbKernel', 'nbMenu');

// ================= 04 Database Explorer =================
function explorerShell(name, active) {
  return EX.exScreen(name, { crumbs: ['sales_db', 'orders'], tree: EX.TABLE_TREE, header: EX.TABLE_HEADER(active) });
}
const COLS9 = [['order_id', 'BIGINT', 'No', '—', 'Unique order number', '—', 'Key'], ['customer_id', 'BIGINT', 'No', '—', 'Buyer, joins customers', '—'], ['email', 'VARCHAR(255)', 'Yes', '—', 'Buyer email at order time', 'mask'],
  ['order_date', 'DATE', 'No', '—', 'Day the order was placed', '—', 'Partition'], ['amount', 'DECIMAL(12,2)', 'No', '0.00', 'Net of discounts, before tax', '—'], ['discount', 'DECIMAL(12,2)', 'Yes', '0.00', 'Applied promo value', '—'],
  ['region_id', 'INT', 'No', '—', 'Joins regions', 'filter'], ['channel', 'VARCHAR(32)', 'Yes', "'web'", 'web, app or partner', '—'], ['updated_at', 'DATETIME', 'No', 'now()', 'Last change to the row', '—']];
export function exColumns() {
  const { content } = explorerShell('04a Database Explorer · Columns', 1);
  const b = body(content, { p: [16, 24], g: 12 });
  toolbar(b, { search: 'Search columns', filters: ['Type', 'Has policy'], result: '9 columns', actions: [['Edit descriptions', 'Secondary', 'pencil', 'sm']] });
  table(b, [{ l: '#', w: 44, num: true }, { l: 'Name', strong: true, w: 150 }, { l: 'Type', w: 130, mono: true }, { l: 'Nullable', w: 80 }, { l: 'Default', w: 80, mono: true }, { l: 'Description' }, { l: 'Policy', w: 110 }, { l: 'Key', w: 96 }],
    COLS9.map((c, i) => [String(i + 1), c[0], c[1], c[2], c[3], c[4], c[5] === 'mask' ? { badge: ['Warning', 'Masked'] } : c[5] === 'filter' ? { badge: ['Info', 'Row filter'] } : '—', c[6] ? { tags: [c[6]] } : '—']), { selected: 2 });
}
export function exPreview() {
  const { content } = explorerShell('04b Database Explorer · Preview', 2);
  const b = body(content, { p: [16, 24], g: 12 });
  toolbar(b, { search: false, filters: [['order_date', 'Last 7 days'], 'Add filter'], actions: [(r) => { T(r, 'Rows', 'Caption', { c: 'text/muted' }); sel(r, '100', 70); }, ['Open in editor', 'Secondary', 'file-code', 'sm'], ['Refresh', 'Ghost', 'refresh-cw', 'sm']] });
  callout(b, 'Info', 'You are seeing this as ANALYST: email is masked, and a row filter limits rows to your regions.');
  const g = F(b, { name: 'Grid frame', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', clipC: true });
  resultGrid(g, [{ l: 'ORDER_ID', t: 'num', w: 110 }, { l: 'CUSTOMER_ID', t: 'num', w: 120 }, { l: 'EMAIL', t: 'text', w: 150 }, { l: 'ORDER_DATE', t: 'date', w: 120 }, { l: 'AMOUNT', t: 'num', w: 110 }, { l: 'REGION_ID', t: 'num', w: 100 }, { l: 'CHANNEL', t: 'text' }], [
    ['90412871', '120044', '••••••••', '2026-11-29', '264.10', '1', 'web'], ['90412870', '118230', '••••••••', '2026-11-29', '89.00', '1', 'app'], ['90412866', '201977', '••••••••', '2026-11-29', '1,204.50', '2', 'partner'],
    ['90412861', '120044', '••••••••', '2026-11-28', '42.75', '1', 'web'], ['90412855', '173310', '••••••••', '2026-11-28', '318.20', '2', 'web'], ['90412850', '160002', '••••••••', '2026-11-28', '77.00', '1', 'app'],
    ['90412843', '118230', '••••••••', '2026-11-28', '509.90', '1', 'web'], ['90412839', '190415', '••••••••', '2026-11-27', '23.40', '2', 'app'], ['90412830', '120044', '••••••••', '2026-11-27', '156.00', '1', 'web'],
    ['90412822', '144871', '••••••••', '2026-11-27', '980.00', '2', 'partner'], ['90412815', '160002', '••••••••', '2026-11-27', '61.25', '1', 'web']], { hist: false });
}
function lnode(p, tone, ic, t, d, o = {}) {
  const n = F(p, { name: t, w: 220, h: 48, dir: 'h', g: 10, ai: 'center', p: [0, 12], r: 10, fill: 'bg/surface', stroke: o.sel ? 'accent/lake' : 'border/default', sw: o.sel ? 1.5 : 1 });
  U(n, 'Icon tile', { Tone: tone, Size: '24', Icon: ic }); const c = col(n, { g: 0 }); T(c, t, 'Body/Medium', { trunc: true, W: 'fill' }); T(c, d, 'Caption', { c: 'text/muted' });
  return n;
}
export function exLineage() {
  const { content } = explorerShell('04c Database Explorer · Lineage', 3);
  const b = body(content, { p: [16, 24], g: 12 });
  toolbar(b, { search: false, seg: [['Table level'], ['Column level']], filters: [['Depth', '2 hops']], result: 'From query history · last 30 days', actions: [['Fit', 'Ghost', 'maximize-2', 'sm']] });
  const cv = F(b, { name: 'Canvas', w: 100, h: 100, W: 'fill', H: 'fill', fill: 'bg/subtle', r: 12, stroke: 'border/default', dir: 'h', ai: 'center', jc: 'center', g: 0, clipC: true });
  const colm = (t, items) => { const c = F(cv, { name: t, w: 220, h: 100, H: 'hug', dir: 'v', g: 12 }); T(c, t, 'Caption', { c: 'text/muted' }); items.forEach((it) => lnode(c, ...it)); return c; };
  const link = (fanIn) => {
    const l = F(cv, { name: 'Links', w: 56, h: 194 });
    for (const y of fanIn ? [50, 110, 170] : [110]) R(l, { w: 28, h: 1, x: 0, y, fill: 'border/strong', name: 'Stub' });
    R(l, { w: 1, h: 121, x: 28, y: 50, fill: 'border/strong', name: 'Join' });
    for (const y of fanIn ? [110] : [50, 110, 170]) R(l, { w: 28, h: 1, x: 28, y, fill: 'border/strong', name: 'Stub' });
  };
  colm('Upstream', [['slate', 'folder', '@raw_stage/crm', 'Stage · CSV files'], ['lake', 'workflow', 'crm_sync', 'Task · every 15 min'], ['teal', 'cloud', 'snowflake_prod.orders', 'External table']]);
  link(true);
  const mid = F(cv, { name: 'This table', w: 220, h: 100, H: 'hug', dir: 'v', g: 12 }); T(mid, 'This table', 'Caption', { c: 'text/muted' }); lnode(mid, 'lake', 'table', 'sales_db.orders', '48.2M rows · 2 min ago', { sel: true });
  link(false);
  colm('Downstream', [['green', 'layers', 'sales_analytics', 'Semantic view · 9 metrics'], ['lake', 'workflow', 'daily_revenue_rollup', 'Task · writes finance_db'], ['teal', 'layout-dashboard', 'Regional sales', 'Dashboard · 14 widgets']]);
}
export function exAccess() {
  const { content } = explorerShell('04d Database Explorer · Access', 4);
  const b = body(content, { p: [16, 24], g: 12 });
  section(b, 'Who can use this table', { desc: 'Privileges come from role grants and Data Access rules. Change them in Access.', right: (r) => { btn(r, ['Check access as…', 'Secondary', 'user-cog', 'sm']); btn(r, ['Open in Data Access', 'Ghost', 'external-link', 'sm']); } });
  table(b, [{ l: 'Role', strong: true, w: 170 }, { l: 'Privileges' }, { l: 'How', w: 150 }, { l: 'Members', w: 84, num: true }, { l: 'Granted by', w: 120 }], [
    ['ANALYST', { tags: ['SELECT'] }, 'Direct grant', '24', 'jon'], ['FINANCE', { tags: ['SELECT'] }, 'Via ANALYST', '9', 'jon'], ['SALES_ETL', { tags: ['SELECT', 'INSERT', 'UPDATE'] }, 'Direct grant', '3', 'sara'],
    ['DATA_ENG', { tags: ['ALL'] }, 'Owner', '5', 'system'], ['SUPPORT', { tags: ['SELECT'] }, 'Via SALES_READ', '12', 'priya']]);
  section(b, 'Rules on this table', { count: 2 });
  table(b, [{ l: 'Rule', strong: true, w: 220 }, { l: 'Kind', w: 110 }, { l: 'Applies to' }, { l: 'Except', w: 160 }, { l: 'Edited', w: 90 }], [
    [{ icon: 'eye-off', t: 'orders_email_mask' }, { badge: ['Warning', 'Mask'] }, 'email · ANALYST, SALES_READ', 'FINANCE_STEWARD', 'Nov 12'],
    [{ icon: 'funnel', t: 'orders_region_filter' }, { badge: ['Info', 'Row filter'] }, 'Rows in each person’s regions', 'DATA_ENG', 'Oct 30']]);
}
export function exDDL() {
  const { content } = explorerShell('04e Database Explorer · DDL', 5);
  const b = body(content, { p: [16, 24], g: 12 });
  toolbar(b, { search: false, result: 'Read only · generated from the current definition', actions: [['Copy', 'Secondary', 'copy', 'sm'], ['Open in editor', 'Secondary', 'file-code', 'sm']] });
  const cc = card(b, { p: 0, fill: 'bg/subtle' });
  code(cc, ['CREATE TABLE sales_db.orders (', '  order_id     BIGINT        NOT NULL COMMENT "Unique order number",', '  customer_id  BIGINT        NOT NULL,', '  email        VARCHAR(255)  NULL,',
    '  order_date   DATE          NOT NULL,', '  amount       DECIMAL(12,2) NOT NULL DEFAULT "0.00",', '  discount     DECIMAL(12,2) NULL DEFAULT "0.00",', '  region_id    INT           NOT NULL,', "  channel      VARCHAR(32)   NULL DEFAULT 'web',",
    '  updated_at   DATETIME      NOT NULL', ')', 'DUPLICATE KEY(order_id)', 'COMMENT "Orders after returns"', "PARTITION BY date_trunc('month', order_date)", 'DISTRIBUTED BY HASH(order_id) BUCKETS 16', 'PROPERTIES ("replication_num" = "3");'], { p: [12, 0] });
}
export function exObjectMenu() {
  const { screen: sc } = K.stateOf(SC.explorer, '04f Database Explorer · Table right-click menu');
  R(sc, { w: 248, h: 24, x: 236, y: 256, r: 6, stroke: 'accent/lake', sw: 1.5, absolute: true, name: 'Right-clicked row' });
  K.popMenu(sc, { name: 'Table menu', x: 380, y: 272, w: 230, items: [['New query on orders', 'terminal', '⌘↵'], ['Preview data', 'eye'], ['Ask Astro about orders', 'message-square'], '-', ['Copy name', 'copy'], ['Copy CREATE statement', 'code'], '-',
    ['Rename…', 'pencil'], ['Truncate…', 'x'], ['Drop table…', 'trash', null, { danger: true }]] });
}
export function exDropConfirm() {
  const { screen: sc } = K.stateOf(SC.explorer, '04g Database Explorer · Drop table');
  K.dim(sc);
  K.dialog(sc, { title: 'Drop sales_db.orders?', desc: 'This deletes the table and all 48,210,904 rows.', tile: ['rose', 'triangle-alert'], w: 480, y: 150, footer: [['Cancel', 'Ghost'], ['Drop table', 'Danger', 'trash']], body: (b) => {
    T(b, 'These read from the table and will stop working:', 'Body');
    const l = F(b, { name: 'Dependents', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 0, r: 10, stroke: 'border/default', clipC: true });
    [['layers', 'sales_analytics', 'Semantic view'], ['workflow', 'daily_revenue_rollup', 'Task · next run 06:00'], ['layout-dashboard', 'Regional sales', 'Dashboard']].forEach(([ic, t, d], i) => {
      const r = F(l, { name: t, w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12], stroke: i < 2 ? 'border/subtle' : null, strokeSides: [0, 0, 1, 0] }); I(r, ic, 'text/muted', 14); T(r, t, 'Body', { W: 'fill' }); T(r, d, 'Caption', { c: 'text/muted' });
    });
    T(b, 'DATA_ENG can restore a dropped table for 24 hours. After that it is gone.', 'Caption', { c: 'text/muted' });
    const c = col(b, { g: 6 }); T(c, 'Type orders to confirm', 'Caption', { c: 'text/secondary' }); input(c, 'orders', { state: 'Focus' });
  } });
}
LIST.push('exColumns', 'exPreview', 'exLineage', 'exAccess', 'exDDL', 'exObjectMenu', 'exDropConfirm');

// ================= 05 Connections =================
export function connNewType() {
  const { screen: sc } = K.stateOf(SC.connections, '05a Connections · New connection · Type');
  K.dim(sc);
  K.dialog(sc, { title: 'New connection', desc: 'People query it with their own LakeSpace role.', w: 540, steps: ['Type', 'Details', 'Test'], step: 0, footer: [['Cancel', 'Ghost'], ['Continue', 'Primary']], body: (b) => {
    optionCard(b, false, 'StarRocks', 'Another StarRocks cluster, read as an external catalog', ['amber', 'database']);
    optionCard(b, false, 'PostgreSQL', 'Read tables and write results back', ['green', 'database']);
    optionCard(b, true, 'Snowflake', 'Warehouse access with a key pair or an access token', ['teal', 'cloud']);
    T(b, 'For other sources, load files through a stage.', 'Caption', { c: 'text/muted' });
  } });
}
export function connNewDetails() {
  const { screen: sc } = K.stateOf(SC.connections, '05b Connections · New connection · Details');
  K.dim(sc);
  K.dialog(sc, { title: 'New Snowflake connection', desc: 'Credentials are stored encrypted and never shown again.', tile: ['teal', 'cloud'], w: 560, y: 60, steps: ['Type', 'Details', 'Test'], step: 1,
    footLeft: (f) => btn(f, ['Test connection', 'Secondary', 'plug', 'sm']), footer: [['Back', 'Ghost'], ['Create connection', 'Primary']], body: (b) => {
      const r1 = row(b, { g: 12 }); field(r1, 'Connection name', 'snowflake_finance'); field(r1, 'Account identifier', 'xy12345.ap-southeast-1');
      const r2 = row(b, { g: 12 }); field(r2, 'Warehouse', 'ANALYTICS_WH'); field(r2, 'Default database', 'FINANCE');
      const m = col(b, { g: 6 }); T(m, 'Sign-in method', 'Caption', { c: 'text/secondary' }); segmented(m, [['Key pair'], ['Access token']], 0);
      const r3 = row(b, { g: 12 }); field(r3, 'Service user', 'LAKESPACE_SVC');
      const k = col(r3, { g: 6 }); T(k, 'Private key', 'Caption', { c: 'text/secondary' });
      const kf = F(k, { name: 'Key file', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 4, 0, 10], r: 8, stroke: 'border/strong', dashes: [3, 2] }); I(kf, 'key-round', 'text/muted', 13); T(kf, 'rsa_key.p8 · 1.7 KB', 'Body', { W: 'fill' }); iconBtn(kf, 'x', 'Ghost', 'sm');
      selectF(b, 'Who can query it', 'FINANCE, ANALYST');
      const ok = F(b, { name: 'Test result', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 8, ai: 'center', p: [10, 12], r: 10, fill: 'status/success-bg' });
      I(ok, 'circle-check', 'status/success', 16); const c = col(ok, { g: 0 }); T(c, 'Connected in 640 ms', 'Body/Medium'); T(c, '3 databases and 96 tables are visible to LAKESPACE_SVC', 'Caption', { c: 'text/secondary' });
    } });
}
export function connRowMenu() {
  const { screen: sc } = K.stateOf(SC.connections, '05c Connections · Row menu');
  K.focusRing(sc, 1371, 248, 22, 22, 6);
  K.popMenu(sc, { name: 'Connection menu', x: 1173, y: 274, w: 220, items: [['Browse databases', 'database'], ['Test connection', 'plug'], ['Edit details', 'pencil'], ['Rotate credentials…', 'key-round'], '-', ['Pause', 'circle-pause'], '-', ['Remove connection…', 'trash', null, { danger: true }]] });
}
export function connDrawer() {
  const { screen: sc } = K.stateOf(SC.connections, '05d Connections · Connection detail');
  K.dim(sc);
  K.drawer(sc, { title: 'snowflake_prod', eyebrow: 'Snowflake connection', tile: ['teal', 'cloud'], w: 460, tabs: ['Overview', ['Databases', 3], 'Activity'], active: 0, icons: ['ellipsis', 'x'],
    footer: [['Test connection', 'Secondary', 'plug'], ['Edit', 'Primary', 'pencil']], body: (b) => {
      const st = row(b, { ai: 'center', g: 8 }); U(st, 'Badge', { Tone: 'Success', Label: 'Healthy' }); T(st, 'Checked 3 min ago · 210 ms', 'Caption', { c: 'text/muted' });
      stats(b, [['Databases', '3'], ['Tables', '96'], ['Queries · 7 d', '1,842']]);
      props(b, [['Account', 'xy12345.ap-southeast-1'], ['Warehouse', 'ANALYTICS_WH'], ['Signs in as', 'LAKESPACE_SVC'], ['Sign-in method', 'Key pair · stored encrypted'], ['Last rotated', 'Oct 2, 2026'], ['Created by', 'jon · Mar 3, 2026']], { kw: 120, mono: ['Account', 'Warehouse', 'Signs in as'] });
      T(b, 'Who can query it', 'Title/Section');
      const tg = row(b, { g: 6 }); for (const r of ['ANALYST', 'FINANCE', 'DATA_ENG']) U(tg, 'Tag', { Label: r });
      callout(b, 'Info', 'People query Snowflake with their own LakeSpace role. Data Access rules apply as they do to built-in tables.');
    } });
}
LIST.push('connNewType', 'connNewDetails', 'connRowMenu', 'connDrawer');

// ================= 06 Stages =================
export function stageUpload() {
  const { screen: sc } = K.stateOf(SC.stages, '06a Stages · Upload files');
  K.dim(sc);
  K.dialog(sc, { title: 'Upload to @raw_stage', desc: 'Files can be queried as soon as they finish.', w: 520, footer: [['Cancel uploads', 'Ghost'], ['Done', 'Primary']], body: (b) => {
    const d = F(b, { name: 'Drop zone', w: 100, h: 96, W: 'fill', dir: 'v', ai: 'center', jc: 'center', g: 4, r: 10, stroke: 'border/strong', dashes: [4, 3], fill: 'bg/subtle' });
    I(d, 'cloud-upload', 'text/muted', 20); T(d, 'Drop files here or browse', 'Body/Medium'); T(d, 'CSV, Parquet or JSON, up to 5 GB each', 'Caption', { c: 'text/muted' });
    const dst = row(b, { ai: 'center', g: 8 }); T(dst, 'Folder', 'Caption', { c: 'text/secondary' }); sel(dst, '@raw_stage / crm', 220); spacer(dst); T(dst, '3 files · 2.3 GB', 'Caption', { c: 'text/muted' });
    const fr = (ic, n, s, pct, st) => {
      const r = F(b, { name: n, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [8, 10], r: 8, stroke: 'border/default' });
      const t = row(r, { ai: 'center', g: 8 }); I(t, ic, 'text/muted', 14); T(t, n, 'Body', { W: 'fill' }); T(t, s, 'Caption', { c: st === 'error' ? 'status/danger' : 'text/muted', tnum: true });
      if (st === 'done') I(t, 'circle-check', 'status/success', 14); else iconBtn(t, st === 'error' ? 'refresh-cw' : 'x', 'Ghost', 'sm');
      if (pct !== null) { const pr = F(r, { name: 'Bar', w: 100, h: 4, W: 'fill', r: 2, fill: 'bg/muted', dir: 'h' }); R(pr, { w: Math.round(456 * pct), h: 4, r: 2, fill: st === 'error' ? 'status/danger' : 'accent/lake', name: 'Done' }); }
    };
    fr('file-text', 'orders_2026_12.csv', '820 MB of 1.3 GB · 40 s left', 0.62, 'up');
    fr('file-braces', 'accounts_sync.json', '96 MB · Uploaded', null, 'done');
    fr('file', 'events_eu.parquet', 'Stopped · connection lost', 0.31, 'error');
  } });
}
export function stageFileMenu() {
  const { screen: sc } = K.stateOf(SC.stages, '06b Stages · File menu');
  K.focusRing(sc, 1083, 285, 22, 22, 6);
  K.popMenu(sc, { name: 'File menu', x: 885, y: 311, w: 220, items: [['Query file', 'terminal'], ['Preview', 'eye'], ['Load into a table…', 'table'], '-', ['Copy path', 'link'], ['Download', 'download'], ['Rename', 'pencil'], ['Move to…', 'folder'], '-', ['Delete file…', 'trash', null, { danger: true }]] });
}
export function stageCreate() {
  const { screen: sc } = K.stateOf(SC.stages, '06c Stages · Create stage');
  K.dim(sc);
  K.dialog(sc, { title: 'Create stage', desc: 'A named place for files that queries read with FROM @name.', w: 500, footer: [['Cancel', 'Ghost'], ['Create stage', 'Primary']], body: (b) => {
    const n = col(b, { g: 6 }); T(n, 'Name', 'Caption', { c: 'text/secondary' });
    const nr = F(n, { name: 'Name input', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', r: 8, stroke: 'accent/lake', sw: 1.5, fill: 'bg/surface', p: [0, 10], g: 0 });
    T(nr, '@', 'Mono', { c: 'text/muted' }); T(nr, 'finance_stage', 'Mono', { W: 'fill', c: 'text/primary' });
    T(n, 'Lowercase letters, numbers and underscores', 'Caption', { c: 'text/muted' });
    const loc = col(b, { g: 6 }); T(loc, 'Where files live', 'Caption', { c: 'text/secondary' });
    optionCard(loc, true, 'Managed by LakeSpace', 'Storage is set up and backed up for you', ['lake', 'hard-drive']);
    optionCard(loc, false, 'An existing connection', 'Read files from a storage connection an admin added', ['slate', 'plug']);
    const r = row(b, { g: 12 }); selectF(r, 'Default file format', 'Detect from file'); selectF(r, 'Readable by', 'FINANCE');
    toggleRow(b, 'Allow uploads from the browser', 'People with write access can add files', true);
  } });
}
LIST.push('stageUpload', 'stageFileMenu', 'stageCreate');

// ================= 07 Functions =================
export function fnAiTab() {
  const { content } = EX.exScreen('07a Database Explorer · Functions, AI tab', { crumbs: ['sales_db', 'Functions'], tree: { open: 'functions', sel: 'group:functions' },
    header: { icon: 'sigma', tone: 'green', path: ['default_catalog', 'sales_db'], name: 'Functions', actions: [['New function', 'Primary', 'plus']],
      facts: [['sigma', '6 functions'], ['code', '3 SQL · 1 Python · 2 AI'], ['activity', '214K calls in 30 days']], tabs: [['All', 6], ['SQL', 3], ['Python', 1], ['AI', 2]], active: 3 } });
  const b = body(content, { p: [14, 20, 20, 20], g: 12 });
  callout(b, 'Info', 'These functions call a model through the built-in AI functions. Built-ins such as ai_classify are listed in AI Providers, under SQL AI functions.');
  toolbar(b, { search: 'Search AI functions', filters: [['Model', 'Any']], result: '2 functions' });
  table(b, [{ l: 'Name', strong: true, w: 160 }, { l: 'Signature', mono: true }, { l: 'Calls', w: 130, mono: true }, { l: 'Calls · 7 d', w: 84, num: true }, { l: 'Tokens · 7 d', w: 90, num: true }, { l: 'Owner', w: 90 }, { l: '', w: 44 }], [
    ['return_reason_topic', 'return_reason_topic(note VARCHAR)', 'ai_classify', '1,820', '0.4M', 'SUPPORT', { menu: true }],
    ['review_summary', 'review_summary(body VARCHAR)', 'ai_summarize', '640', '1.1M', 'SUPPORT', { menu: true }]], { footer: 'Showing 1–2 of 2' });
}
export function fnNew() {
  const { screen: sc } = K.stateOf(SC.functions, '07b Functions · New function');
  K.dim(sc);
  K.dialog(sc, { title: 'New function', desc: 'Callable from any query by the roles you allow.', w: 720, y: 60, footLeft: (f) => btn(f, ['Test with sample values', 'Secondary', 'play', 'sm']), footer: [['Cancel', 'Ghost'], ['Create function', 'Primary']], body: (b) => {
    const r1 = row(b, { g: 12, ai: 'max' }); field(r1, 'Name', 'fiscal_week'); selectF(r1, 'Database', 'finance_db', 180);
    const lg = col(r1, { w: 140, g: 6 }); T(lg, 'Language', 'Caption', { c: 'text/secondary' }); segmented(lg, [['SQL'], ['Python']], 0);
    const ar = col(b, { g: 6 }); label(ar, 'Arguments');
    for (const [n, t] of [['d', 'DATE'], ['week_start', 'VARCHAR']]) { const r = row(ar, { g: 8, ai: 'center' }); input(r, n, { w: 220 }); sel(r, t, 160); iconBtn(r, 'x', 'Ghost', 'sm'); }
    const add = row(ar, { W: 'hug', g: 4, ai: 'center' }); I(add, 'plus', 'accent/lake', 12); T(add, 'Add argument', 'Caption', { c: 'accent/lake' });
    const r2 = row(b, { g: 12 }); selectF(r2, 'Returns', 'VARCHAR'); selectF(r2, 'Owner role', 'FINANCE'); selectF(r2, 'Who can call it', 'ANALYST, FINANCE');
    const ed = col(b, { g: 6 }); label(ed, 'Body', 'SQL expression');
    const cc = card(ed, { p: 0, fill: 'bg/subtle' }); code(cc, ["CONCAT('FY', YEAR(DATE_ADD(d, INTERVAL 6 MONTH)),", "       '-W', LPAD(WEEKOFYEAR(d), 2, '0'))"], { p: [10, 0] });
    const pv = F(b, { name: 'Sample', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12], r: 8, fill: 'bg/subtle' });
    T(pv, "fiscal_week('2026-11-30', 'MON')", 'Mono', { c: 'text/secondary', W: 'fill' }); T(pv, 'returns', 'Caption', { c: 'text/muted' }); T(pv, "'FY2027-W49'", 'Mono', { c: 'code/string' });
  } });
}
LIST.push('fnAiTab', 'fnNew');

// ================= 08 Tasks =================
export function taskNew() {
  const { screen: sc } = K.stateOf(SC.tasks, '08a Tasks · New task · Schedule');
  K.dim(sc);
  K.dialog(sc, { title: 'New task', desc: 'daily_margin_refresh · runs as FINANCE_ETL', w: 560, y: 60, steps: ['Basics', 'Steps', 'Schedule'], step: 2, footer: [['Back', 'Ghost'], ['Create task', 'Primary']], footLeft: (f) => T(f, 'Saved as a draft', 'Caption', { c: 'text/muted' }), body: (b) => {
    T(b, 'When should it run?', 'Body/Medium');
    optionCard(b, true, 'On a schedule', 'Every day, every hour or a custom pattern', ['lake', 'calendar-clock']);
    const sch = F(b, { name: 'Schedule', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [12, 12], r: 10, fill: 'bg/subtle' });
    const r = row(sch, { g: 8, ai: 'max' }); selectF(r, 'Repeat', 'Every day', 140); selectF(r, 'At', '06:00', 100); selectF(r, 'Time zone', 'Asia/Jakarta');
    const days = row(sch, { g: 4, ai: 'center' }); T(days, 'On', 'Caption', { c: 'text/secondary', w: 24 });
    for (const [d, on] of [['Mon', 1], ['Tue', 1], ['Wed', 1], ['Thu', 1], ['Fri', 1], ['Sat', 0], ['Sun', 0]]) { const c = F(days, { name: d, w: 40, h: 24, dir: 'h', ai: 'center', jc: 'center', r: 6, fill: on ? 'accent/lake-subtle' : 'bg/surface', stroke: on ? 'accent/lake' : 'border/default' }); T(c, d, 'Caption', { c: on ? 'accent/lake' : 'text/muted' }); }
    T(sch, 'Next runs: Tue Dec 1, 06:00 · Wed Dec 2, 06:00 · Thu Dec 3, 06:00', 'Caption', { c: 'text/muted' });
    optionCard(b, false, 'When a file arrives', 'Watch a stage folder for new files', ['slate', 'folder']);
    optionCard(b, false, 'After another task', 'Start when an upstream task succeeds', ['slate', 'workflow']);
    optionCard(b, false, 'Only when someone runs it', 'No schedule', ['slate', 'play']);
  } });
}
export function taskTemplates() {
  const { screen: sc } = K.stateOf(SC.tasks, '08b Tasks · Templates');
  K.dim(sc);
  K.dialog(sc, { title: 'Start from a template', desc: 'Templates fill in the steps. You can change everything before saving.', w: 820, y: 90, footer: [['Cancel', 'Ghost'], ['Use template', 'Primary']], body: (b) => {
    const wrap = row(b, { g: 16 });
    const nav = F(wrap, { name: 'Categories', w: 168, h: 100, H: 'hug', dir: 'v', g: 1 });
    for (const [l, n, on] of [['All templates', 12, 1], ['Loading', 4], ['Transform', 3], ['Quality checks', 2], ['Export', 2], ['ML', 1]]) {
      const r = F(nav, { name: l, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [0, 8], r: 6, fill: on ? 'bg/selected' : null }); T(r, l, on ? 'Body/Medium' : 'Body', { W: 'fill' }); T(r, String(n), 'Caption', { c: 'text/muted' });
    }
    const right = col(wrap, { g: 10 }); set(U(right, 'Search field', { Placeholder: 'Search templates' }), { sizingH: 'fill' });
    const grid = F(right, { name: 'Grid', w: 600, h: 100, H: 'hug', dir: 'h', wrap: true, g: 10 });
    for (const [tone, ic, t, d, s, on] of [['lake', 'calendar-clock', 'Daily rollup', 'Sum yesterday’s rows into a summary table', '3 steps', 1], ['slate', 'folder', 'Load new stage files', 'Copy each new file into a table, skip bad rows', '2 steps'],
      ['teal', 'cloud', 'Sync from Snowflake', 'Copy changed rows from a Snowflake table', '2 steps'], ['green', 'circle-check', 'Data quality checks', 'Row counts, nulls and freshness with alerts', '4 steps'],
      ['amber', 'upload', 'Export to a partner', 'Write a file to a stage on a schedule', '2 steps'], ['rose', 'brain', 'Retrain a model', 'Refresh features and retrain when data drifts', '3 steps']]) {
      const c = F(grid, { name: t, w: 193, h: 112, dir: 'v', g: 6, p: [12, 12], r: 10, stroke: on ? 'accent/lake' : 'border/default', sw: on ? 1.5 : 1, fill: on ? 'bg/selected' : 'bg/surface' });
      U(c, 'Icon tile', { Tone: tone, Size: '24', Icon: ic }); T(c, t, 'Body/Medium'); T(c, d, 'Caption', { c: 'text/muted', w: 169 }); T(c, s, 'Caption', { c: 'text/secondary' });
    }
  } });
}
export function taskRowMenu() {
  const { screen: sc } = K.stateOf(SC.tasks, '08c Tasks · Row menu');
  K.focusRing(sc, 1386, 390, 22, 22, 6);
  K.popMenu(sc, { name: 'Task menu', x: 1188, y: 416, w: 220, items: [['Retry failed run', 'rotate-ccw'], ['Run now', 'play'], ['View runs', 'history'], '-', ['Edit', 'pencil'], ['Duplicate', 'copy'], ['Change owner…', 'user-cog'], ['Pause', 'circle-pause'], '-', ['Delete task…', 'trash', null, { danger: true }]] });
}
export function taskBulk() {
  const { screen: sc } = K.stateOf(SC.tasks, '08d Tasks · Bulk selection');
  const bar = F(sc, { name: 'Bulk bar', w: 100, h: 40, W: 'hug', x: 520, y: 836, dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 12], r: 10, fill: 'bg/surface', stroke: 'border/default', absolute: true,
    effects: [{ type: 'dropShadow', color: '#18181B1A', offset: [0, 8], radius: 24 }] });
  U(bar, 'Checkbox', { Checked: 'Mixed' }); T(bar, '1 of 248 selected', 'Body/Medium'); T(bar, 'Select all 248', 'Caption', { c: 'accent/lake' });
  R(bar, { w: 1, h: 18, fill: 'border/default', name: 'Separator' });
  btn(bar, ['Run now', 'Ghost', 'play', 'sm']); btn(bar, ['Pause', 'Ghost', 'circle-pause', 'sm']); btn(bar, ['Change owner', 'Ghost', 'user-cog', 'sm']); btn(bar, ['Delete', 'Ghost', 'trash', 'sm']);
  iconBtn(bar, 'x', 'Ghost', 'sm');
}
export function taskFilter() {
  const { screen: sc } = K.stateOf(SC.tasks, '08e Tasks · Owner filter');
  K.focusRing(sc, 755, 246, 112, 26, 6);
  const m = popover(sc, { name: 'Owner filter', w: 260, x: 755, y: 278 });
  K.menuSearch(m, 'Search roles');
  const l = F(m, { name: 'Roles', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1, p: 4 });
  for (const [r, n, on] of [['FINANCE_ETL', 61, 1], ['SALES_ETL', 44, 1], ['OPS_ETL', 38], ['ML_ENG', 22], ['MARKETING', 19], ['SUPPORT', 14], ['PLATFORM', 9]]) {
    const it = F(l, { name: r, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6 });
    U(it, 'Checkbox', { Checked: on ? 'On' : 'Off' }); T(it, r, 'Mono', { W: 'fill', c: 'text/primary' }); T(it, String(n), 'Caption', { c: 'text/muted', tnum: true });
  }
  footRow(m, (f) => { T(f, '2 selected', 'Caption', { c: 'text/muted', W: 'fill' }); btn(f, ['Clear', 'Ghost', null, 'sm']); btn(f, ['Apply', 'Primary', null, 'sm']); });
}
LIST.push('taskNew', 'taskTemplates', 'taskRowMenu', 'taskBulk', 'taskFilter');

// ================= 09 Task run graph =================
function graphShell(name, o) {
  const { content, inspector, screen: sc } = K.screen(name, { area: 'data', title: 'Tasks', crumbs: ['Tasks', 'daily_revenue_rollup'], navActive: 'Tasks', inspector: true, inspectorW: 360 });
  const h = F(content, { name: 'Flow header', w: 100, h: 60, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 16], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  iconBtn(h, 'chevron-left', 'Secondary', 'sm');
  const tc = col(h, { g: 0 }); T(tc, 'daily_revenue_rollup', 'Body/Medium');
  const st = row(tc, { ai: 'center', g: 6 }); R(st, { type: 'ellipse', w: 6, h: 6, fill: o.failed ? 'status/danger' : 'status/success' }); T(st, o.failed ? 'Run #31 failed at 06:02 · tried 3 times' : 'Active · 30 runs · edited 3 days ago', 'Caption', { c: 'text/muted' });
  U(h, 'Switch', { On: 'On' }); T(h, 'Active', 'Body'); btn(h, [o.failed ? 'Retry run' : 'Run now', 'Secondary', o.failed ? 'rotate-ccw' : 'play', 'sm']); btn(h, ['Save changes', 'Primary', 'check', 'sm']);
  const cv = F(content, { name: 'Canvas', w: 100, h: 100, W: 'fill', H: 'fill', fill: 'bg/subtle', dir: 'v', ai: 'center', p: [18, 0], g: 0 });
  const note = F(cv, { name: 'Note', w: 100, h: 24, W: 'hug', dir: 'h', g: 6, ai: 'center', p: [0, 10], r: 12, fill: o.failed ? 'status/danger-bg' : 'bg/surface', stroke: o.failed ? null : 'border/default' });
  I(note, o.failed ? 'circle-x' : 'info', o.failed ? 'status/danger' : 'text/muted', 12); T(note, o.failed ? 'Run #31 stopped at build_revenue_mart. Later steps were skipped.' : 'Live task · edits apply from the next run', 'Caption', { c: o.failed ? 'status/danger' : 'text/secondary' });
  const node = (tile, ic, t, d, s) => {
    F(cv, { name: 'link', w: 1, h: 22, fill: s === 'skip' ? 'border/default' : 'border/strong' });
    const bad = s === 'fail', on = s === 'sel' || bad;
    const n = F(cv, { name: t, w: 280, h: 52, dir: 'h', g: 10, ai: 'center', p: [0, 12], r: 12, fill: 'bg/surface', stroke: bad ? 'status/danger' : on ? 'accent/lake' : 'border/default', sw: on ? 1.5 : 1,
      effects: on ? [{ type: 'dropShadow', color: bad ? '#DC262624' : '#1A66CC24', offset: [0, 0], radius: 0, spread: 3 }] : undefined });
    if (s === 'skip') set(n, { opacity: 0.55 });
    U(n, 'Icon tile', { Tone: bad ? 'rose' : tile, Size: '28', Icon: bad ? 'circle-x' : ic }); const c = col(n, { g: 0 }); T(c, t, 'Body/Medium'); T(c, d, 'Caption', { c: bad ? 'status/danger' : 'text/muted' });
    if (s === 'ok') I(n, 'circle-check', 'status/success', 14);
  };
  const steps = o.failed
    ? [['slate', 'clock', 'Every day at 06:00', 'Schedule · Asia/Jakarta', 'ok'], ['lake', 'terminal', 'extract_orders', 'SQL · 12 s', 'ok'], ['lake', 'terminal', 'build_revenue_mart', 'Failed after 3 tries · 41 s', 'fail'], ['green', 'circle-check', 'check_row_counts', 'Skipped', 'skip'], ['amber', 'bell', 'Notify #revenue', 'Sent at 06:03', 'ok']]
    : [['slate', 'clock', 'Every day at 06:00', 'Schedule · Asia/Jakarta'], ['lake', 'terminal', 'extract_orders', 'SQL · last run 12 s', 'sel'], ['lake', 'terminal', 'build_revenue_mart', 'SQL · last run 21 s'], ['green', 'circle-check', 'check_row_counts', 'Assertion · 3 checks'], ['amber', 'bell', 'Notify #revenue', 'Only on failure']];
  for (const s of steps) node(...s);
  const z = F(cv, { name: 'Zoom', w: 100, h: 28, W: 'hug', dir: 'h', g: 4, ai: 'center', p: [0, 6], r: 8, fill: 'bg/surface', stroke: 'border/default', x: 16, y: 600, absolute: true });
  T(z, '−', 'Body', { c: 'text/muted' }); T(z, '100%', 'Caption'); T(z, '+', 'Body', { c: 'text/muted' }); T(z, '  Fit', 'Caption', { c: 'text/secondary' });
  panelHeader(inspector, o.failed ? 'build_revenue_mart' : 'extract_orders', { eyebrow: o.failed ? 'Step 3 · SQL' : 'Step 2 · SQL', tile: o.failed ? ['rose', 'circle-x'] : ['lake', 'terminal'], tabs: ['Query', 'Settings', 'Runs'], active: o.tab });
  const ib = col(inspector, { p: 16, g: 14 });
  o.panel(ib);
  return sc;
}
export function graphSettings() {
  graphShell('09a Task run graph · Step settings', { tab: 1, panel: (ib) => {
    field(ib, 'Step name', 'extract_orders'); selectF(ib, 'Run as', 'FINANCE');
    const r = row(ib, { g: 10 }); selectF(r, 'Timeout', '30 minutes'); selectF(r, 'On failure', 'Retry, then stop');
    const r2 = row(ib, { g: 10 }); selectF(r2, 'Retries', '3 times'); selectF(r2, 'Wait between', '1, 2, 4 min');
    selectF(ib, 'Starts after', 'Schedule trigger');
    divider(ib);
    toggleRow(ib, 'Skip on weekends', 'Saturday and Sunday, Asia/Jakarta', false);
    toggleRow(ib, 'Allow overlapping runs', 'Off: a run waits for the last one to finish', false);
    toggleRow(ib, 'Email the owner on failure', 'FINANCE_ETL members', true);
    btn(ib, ['Remove step', 'Ghost', 'trash', 'sm']);
  } });
}
export function graphRuns() {
  graphShell('09b Task run graph · Step runs', { tab: 2, panel: (ib) => {
    const s = row(ib, { ai: 'center' }); T(s, 'Last 30 runs', 'Caption', { c: 'text/muted', W: 'fill' }); T(s, '29 succeeded · 1 failed', 'Caption', { c: 'text/muted' });
    const ch = F(ib, { name: 'Durations', w: 328, h: 56, dir: 'h', ai: 'max', g: 3 });
    [11, 12, 13, 11, 12, 14, 12, 11, 25, 12, 12, 13, 11, 12, 12, 13, 12, 11, 12, 13, 12, 12, 14, 12, 11, 12, 13, 12, 12, 12].forEach((v, i) => R(ch, { w: 8, h: v * 2, r: 2, fill: i === 8 ? 'status/danger' : 'chart/1', name: 'Run' }));
    const l = F(ib, { name: 'Runs', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', clipC: true });
    for (const [ok, when, dur, rows, s2] of [[1, 'Today 06:00', '12 s', '48.2K', 1], [1, 'Nov 29 06:00', '11 s', '47.9K'], [1, 'Nov 28 06:00', '13 s', '51.0K'], [0, 'Nov 22 06:00', '25 s', 'Timed out'], [1, 'Nov 21 06:00', '12 s', '46.3K'], [1, 'Nov 20 06:00', '12 s', '45.8K']]) {
      const r = F(l, { name: when, w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0], fill: s2 ? 'bg/selected' : null });
      R(r, { type: 'ellipse', w: 6, h: 6, fill: ok ? 'status/success' : 'status/danger', name: 'Status' }); T(r, when, 'Body', { W: 'fill' });
      T(r, dur, 'Caption', { c: 'text/secondary', tnum: true, w: 40, align: 'right' }); T(r, rows, 'Caption', { c: ok ? 'text/muted' : 'status/danger', tnum: true, w: 64, align: 'right' });
    }
    btn(ib, ['Open all runs', 'Ghost', 'history', 'sm']);
  } });
}
export function graphFailed() {
  graphShell('09c Task run graph · Step failed', { failed: true, tab: 2, panel: (ib) => {
    const e = F(ib, { name: 'Error', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 4, p: [10, 12], r: 10, fill: 'status/danger-bg' });
    T(e, 'Memory limit reached while joining orders and returns', 'Body/Medium', { W: 'fill' }); T(e, 'Tried 3 times · Run #31 · 06:01:58 to 06:02:39', 'Caption', { c: 'text/secondary' });
    label(ib, 'Log', 'Try 3 of 3');
    const lg = card(ib, { p: 0, fill: 'bg/subtle' });
    const lc = F(lg, { name: 'Lines', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 2, p: [10, 12] });
    for (const [t, m, c] of [['06:02:01', 'Started as FINANCE', 'text/secondary'], ['06:02:02', 'Reading sales_db.orders · 48.2M rows', 'text/secondary'], ['06:02:18', 'Joining sales_db.returns · 3.1M rows', 'text/secondary'],
      ['06:02:38', 'Memory 4.0 of 4.0 GB used', 'status/warning'], ['06:02:39', 'Stopped: memory limit reached', 'status/danger'], ['06:02:39', 'No rows were written', 'text/secondary']]) {
      const r = row(lc, { g: 8 }); T(r, t, 'Mono', { c: 'text/muted' }); T(r, m, 'Mono', { c, W: 'fill' });
    }
    const a = row(ib, { g: 8 }); btn(a, ['Retry from this step', 'Primary', 'rotate-ccw', 'sm']); btn(a, ['Ask Astro', 'Secondary', 'message-square', 'sm']); btn(a, ['Copy log', 'Ghost', 'copy', 'sm']);
  } });
}
LIST.push('graphSettings', 'graphRuns', 'graphFailed');
