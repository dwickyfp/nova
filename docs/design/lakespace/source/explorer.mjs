// Database Explorer: one central place for everything in a catalog.
// Engine model: catalog → database (the engine calls it a schema too) → object groups → objects.
// LakeSpace schemas hold 12 object kinds; external catalogs (PostgreSQL, Snowflake) hold tables, views and materialized views only.
import { F, T, R, I, U, set } from './lib.mjs';
import { screen, tabs, row, col, spacer, card, table, props, code, tree, iconBtn, btn, lineChart, legend } from './kit.mjs';

/** Object kinds in a LakeSpace schema, in tree order. key, label, icon, count in sales_db, singular. */
export const KINDS = [
  ['tables', 'Tables', 'table', 12, 'Table'], ['views', 'Views', 'eye', 4, 'View'], ['mvs', 'Materialized views', 'table-2', 2, 'Materialized view'],
  ['streams', 'Streams', 'history', 1, 'Stream'], ['pipes', 'Pipes', 'split', 1, 'Pipe'], ['routine', 'Routine loads', 'radio-tower', 1, 'Routine load'],
  ['stages', 'Stages', 'hard-drive', 2, 'Stage'], ['tasks', 'Tasks', 'workflow', 3, 'Task'], ['functions', 'Functions', 'sigma', 6, 'Function'],
  ['semantic', 'Semantic views', 'layers', 1, 'Semantic view'], ['entities', 'Entities', 'fingerprint-pattern', 2, 'Entity'], ['features', 'Feature views', 'boxes', 0, 'Feature view'],
];
const ITEMS = {
  tables: [['customers', '1.2M'], ['order_items', '210M'], ['orders', '48M'], ['regions', '6'], ['returns', '3.1M']],
  views: [['v_revenue_daily'], ['v_open_orders'], ['v_customer_360'], ['v_returns_rate']],
  mvs: [['mv_weekly_revenue'], ['mv_region_daily']], streams: [['orders_changes']], pipes: [['orders_pipe']], routine: [['orders_from_kafka']],
  stages: [['@raw_stage'], ['@exports']], tasks: [['daily_revenue_rollup'], ['orders_cdc_apply'], ['returns_backfill']],
  functions: [['net_revenue'], ['fiscal_quarter'], ['mask_email'], ['churn_score'], ['return_reason_topic'], ['review_summary']],
  semantic: [['sales_analytics']], entities: [['customer'], ['order']], features: [],
};

/** Tree rows for the side panel. o: { open: group key to expand, sel: selected object or 'group:<key>' or 'schema' or 'catalog:<name>', ext: true to open the Snowflake catalog instead } */
function treeRows(o) {
  const rows = [];
  if (o.ext) {
    rows.push([0, 'database', 'default_catalog', { right: '4' }]);
    rows.push([0, 'cloud', 'snowflake_prod', { open: true, active: o.sel === 'catalog:snowflake_prod', right: 'Snowflake' }]);
    rows.push([1, 'folder', 'ANALYTICS', { open: true, active: o.sel === 'schema:ANALYTICS' }]);
    rows.push([2, 'table', 'Tables', { open: true, right: '24' }]);
    for (const [t, r] of [['DIM_ACCOUNT', '84K'], ['FCT_INVOICE', '96M'], ['FCT_USAGE', '1.4B']]) rows.push([3, null, t, { leaf: true, right: r, active: o.sel === t }]);
    rows.push([2, 'eye', 'Views', { right: '6' }]); rows.push([2, 'table-2', 'Materialized views', { right: '1' }]);
    rows.push([1, 'folder', 'FINANCE']); rows.push([1, 'folder', 'MARKETING']); rows.push([1, 'folder', 'PUBLIC']);
    rows.push([0, 'database', 'postgres_crm', { right: 'PostgreSQL' }]);
    return rows;
  }
  rows.push([0, 'database', 'default_catalog', { open: true, active: o.sel === 'catalog:default_catalog', right: 'LakeSpace' }]);
  rows.push([1, 'folder', 'sales_db', { open: true, active: o.sel === 'schema' }]);
  for (const [k, label, icon, n] of KINDS) {
    const open = o.open === k;
    rows.push([2, icon, label, { open, right: String(n), muted: n === 0, active: o.sel === 'group:' + k, ic: open ? 'text/secondary' : 'text/muted' }]);
    if (open) {
      const list = ITEMS[k];
      for (const [name, right] of list.slice(0, o.limit || 6)) rows.push([3, null, name, { leaf: true, right, active: o.sel === name }]);
    }
  }
  rows.push([1, 'folder', 'finance_db', { right: '38' }]); rows.push([1, 'folder', 'ml_db', { right: '21' }]);
  rows.push([0, 'cloud', 'snowflake_prod', { right: 'Snowflake' }]); rows.push([0, 'database', 'postgres_crm', { right: 'PostgreSQL' }]);
  return rows;
}

/** Explorer side panel: catalogs, schemas, object groups and objects. */
export function exSide(o) {
  return (b) => {
    const sb = F(b, { name: 'Explorer tree', w: 264, h: 100, H: 'fill', dir: 'v', g: 8, p: [12, 8, 10, 8], stroke: 'border/default', strokeSides: [0, 1, 0, 0], clipC: true });
    const h = row(sb, { ai: 'center', g: 2, p: [0, 2, 0, 8] });
    T(h, 'Catalogs', 'Title/Section', { W: 'fill' }); iconBtn(h, 'plus', 'Ghost', 'sm'); iconBtn(h, 'refresh-cw', 'Ghost', 'sm');
    const s = F(sb, { name: 'Filter', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, fill: 'bg/surface', stroke: 'border/strong' });
    I(s, 'search', 'text/muted', 13); T(s, 'Filter objects', 'Body', { c: 'text/muted', W: 'fill' }); I(s, 'list-filter', 'text/muted', 13);
    tree(sb, treeRows(o));
    spacer(sb, 'v');
    const f = F(sb, { name: 'Scope note', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 6, p: [6, 8, 0, 8], stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
    R(f, { type: 'ellipse', w: 6, h: 6, fill: 'status/success' }); T(f, 'Showing what ANALYST can see', 'Caption', { c: 'text/muted', W: 'fill' });
  };
}

/** Object header: type tile, path, name, facts, actions, tabs. */
export function exHeader(content, o) {
  const h = F(content, { name: 'Object header', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [14, 20, 10, 20] });
  const top = F(h, { name: 'Title row', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 10 });
  U(top, 'Icon tile', { Tone: o.tone || 'lake', Size: '28', Icon: o.icon });
  const p = F(top, { name: 'Path', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 4 });
  for (const seg of o.path) { T(p, seg, 'Title/Page', { c: 'text/muted' }); T(p, '/', 'Title/Page', { c: 'text/disabled' }); }
  T(p, o.name, 'Title/Page');
  if (o.badge) U(p, 'Badge', { Tone: o.badge[0], Label: o.badge[1] });
  iconBtn(top, 'ellipsis', 'Secondary', 'sm');
  for (const a of o.actions || []) btn(top, [a[0], a[1] || 'Secondary', a[2], 'sm']);
  const facts = F(h, { name: 'Facts', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', g: 14, p: [0, 0, 0, 38] });
  for (const [ic, t, x = {}] of o.facts) {
    const f = F(facts, { name: t, w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 5 });
    if (ic === 'dot') R(f, { type: 'ellipse', w: 6, h: 6, fill: x.c || 'status/success' }); else if (ic) I(f, ic, 'text/muted', 13);
    T(f, t, x.mono ? 'Mono' : 'Caption', { c: 'text/secondary', tnum: true });
  }
  if (o.popularity !== undefined) {
    const f = F(facts, { name: 'Popularity', w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 5 }); T(f, 'Popularity', 'Caption', { c: 'text/secondary' });
    const bars = F(f, { name: 'Bars', w: 22, h: 12, dir: 'h', ai: 'max', g: 2 });
    [4, 7, 10, 12].forEach((hh, i) => R(bars, { w: 3, h: hh, r: 1, fill: i < o.popularity ? 'accent/lake' : 'border/strong' }));
  }
  if (o.tabs) tabs(content, o.tabs, o.active || 0);
  return h;
}

/** Full explorer screen. o: { tree: treeRows options, header: exHeader options, inspector, inspectorW, crumbs } */
export function exScreen(name, o) {
  const r = screen(name, { area: 'data', title: 'Database Explorer', crumbs: ['Database Explorer', ...(o.crumbs || [])], customSidebar: exSide(o.tree || {}), inspector: o.inspector, inspectorW: o.inspectorW });
  exHeader(r.content, o.header);
  return r;
}

// ---------------- insight building blocks ----------------
export function insightsBar(b, o = {}) {
  const r = F(b, { name: 'Insights heading', w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  T(r, 'Insights', 'Title/Section'); T(r, o.period || 'Last 30 days', 'Caption', { c: 'text/muted' }); spacer(r);
  I(r, 'info', 'text/muted', 13); T(r, o.note || 'Usage can be up to 15 minutes behind', 'Caption', { c: 'text/muted' });
  return r;
}
/** Insight card with a title and an optional "View …" link on the right. */
export function ic(parent, title, link, build, o = {}) {
  const c = card(parent, { name: title, p: [12, 14], g: 10, H: o.H || 'hug', W: o.W, w: o.w });
  const h = F(c, { name: 'Card header', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', g: 6 });
  T(h, title, 'Title/Section', { W: 'fill' });
  if (o.info) I(h, 'info', 'text/muted', 12);
  if (link) { const l = F(h, { name: 'Link', w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 2 }); T(l, link, 'Caption', { c: 'text/secondary' }); I(l, 'chevron-right', 'text/muted', 12); }
  build(c);
  return c;
}
/** Grid row of cards with equal widths. */
export const cardRow = (b, name) => F(b, { name: name || 'Card row', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', g: 12 });
/** Ranked list with proportional bars. items: [label, value, display?, x] */
export function barList(p, items, o = {}) {
  const max = Math.max(...items.map((i) => i[1]));
  for (const [label, v, disp, x = {}] of items) {
    const r = F(p, { name: label, w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 8 });
    if (x.icon) I(r, x.icon, 'text/muted', 13);
    if (x.av) U(r, 'Avatar', { Size: '20', Tone: x.tone || 'Slate', Initials: x.av });
    T(r, label, o.mono ? 'Mono' : 'Body', { W: 'fill', trunc: true, c: 'text/primary' });
    const tr = F(r, { name: 'Bar', w: o.bw || 110, h: 6, r: 3, fill: 'bg/muted', clipC: true });
    R(tr, { w: Math.max(3, Math.round((v / max) * (o.bw || 110))), h: 6, r: 3, fill: x.c || 'accent/lake', name: 'Value' });
    T(r, disp || v.toLocaleString('en-US'), 'Caption', { c: 'text/secondary', w: 44, align: 'right', tnum: true });
  }
}
/** Key figure pair inside a card. */
export function figs(p, items) {
  const r = F(p, { name: 'Figures', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 16 });
  for (const [label, v, note, c] of items) {
    const f = F(r, { name: label, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 1 });
    T(f, label, 'Caption', { c: 'text/muted' });
    const vr = F(f, { name: 'Value', w: 100, h: 24, W: 'hug', H: 'hug', dir: 'h', ai: 'baseline', g: 5 });
    T(vr, v, 'Figure/Large', { c: c || 'text/primary' }); if (note) T(vr, note, 'Caption', { c: c && note ? c : 'text/muted' });
  }
  return r;
}
/** Small row: icon, name, meta on the right. */
export function itemRow(p, icon, name, meta, o = {}) {
  const r = F(p, { name, w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  if (icon) I(r, icon, o.ic || 'text/muted', 13);
  T(r, name, o.mono ? 'Mono' : 'Body', { W: 'fill', trunc: true });
  if (o.badge) U(r, 'Badge', { Tone: o.badge[0], Label: o.badge[1] });
  if (meta) T(r, meta, 'Caption', { c: 'text/muted', tnum: true });
  return r;
}
const pageBody = (content, o = {}) => F(content, { name: 'Page body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: o.g ?? 12, p: o.p || [14, 20, 20, 20], clipC: true });
/** Tiny bar sparkline. */
function spark(p, data, o = {}) {
  const w = o.w || 200, h = o.h || 36, max = Math.max(...data), bw = Math.floor(w / data.length) - 2;
  const f = F(p, { name: o.name || 'Spark', w, h, dir: 'h', ai: 'max', g: 2 });
  data.forEach((v, i) => R(f, { w: bw, h: Math.max(2, Math.round((v / max) * h)), r: 1.5, fill: o.cs?.[i] || o.c || 'accent/lake', name: 'b' + i }));
  return f;
}

// ---------------- screens ----------------
const TABLE_TABS = ['Insights', ['Columns', 9], 'Data preview', 'Lineage', 'Access', 'DDL', 'Load history'];
export const TABLE_HEADER = (active = 0) => ({ icon: 'table', path: ['default_catalog', 'sales_db'], name: 'orders', actions: [['Ask Astro', 'Secondary', 'message-square'], ['Query', 'Primary', 'terminal']],
  facts: [['table', 'Table · duplicate key'], ['user-cog', 'Owner ANALYST'], ['rows-3', '48.2M rows'], ['hard-drive', '12.4 GB'], ['columns-3', '9 columns'], ['dot', 'Updated 2 min ago']], popularity: 4, tabs: TABLE_TABS, active });
export const TABLE_TREE = { open: 'tables', sel: 'orders' };

/** 04 Table · Insights */
export function exTable() {
  const { content } = exScreen('04 Database Explorer · Table insights', { crumbs: ['sales_db', 'orders'], tree: TABLE_TREE, header: TABLE_HEADER(0) });
  const b = pageBody(content);
  insightsBar(b);
  const r1 = cardRow(b, 'Row 1');
  ic(r1, 'Classification', 'View columns', (c) => {
    figs(c, [['Sensitive columns', '2', 'of 9'], ['Last classified', 'Nov 28', '06:10']]);
    T(c, 'Categories found', 'Caption', { c: 'text/muted' });
    const tg = row(c, { g: 6, wrap: true }); for (const t of ['EMAIL', 'PERSONAL', 'FINANCIAL']) U(tg, 'Tag', { Label: t });
    itemRow(c, 'eye-off', 'email is masked for ANALYST and SALES_READ', null, { ic: 'status/warning' });
  });
  ic(r1, 'Top queries', 'View all 2,140', (c) => barList(c, [['SELECT region_id, SUM(amount) FROM orders …', 752], ['SELECT * FROM orders WHERE order_date >= …', 550], ['INSERT INTO daily_revenue SELECT …', 420], ['SELECT customer_id, COUNT(*) FROM orders …', 310], ['DELETE FROM orders WHERE channel = …', 12]], { mono: true }));
  const r2 = cardRow(b, 'Row 2');
  ic(r2, 'Top roles reading this table', 'View access', (c) => barList(c, [['ANALYST', 4120], ['FINANCE', 2210], ['SALES_ETL', 1406, null, { c: 'chart/4' }], ['DATA_ENG', 388], ['SALES_READ', 90]], { mono: true }));
  ic(r2, 'Top people and agents', 'View in Audit', (c) => barList(c, [['dwicky', 1840, null, { av: 'DF', tone: 'Lake' }], ['lakespace.svc', 1406, null, { av: 'LS', tone: 'Slate' }], ['Revenue Analyst', 980, null, { av: 'RA', tone: 'Amber' }], ['sara', 702, null, { av: 'SM', tone: 'Green' }], ['priya', 418, null, { av: 'PR', tone: 'Rose' }]]));
  const r3 = cardRow(b, 'Row 3');
  ic(r3, 'Lineage', 'View lineage', (c) => {
    figs(c, [['Filled from', '3'], ['Feeds', '5']]);
    itemRow(c, 'hard-drive', '@raw_stage/crm/orders_*.csv', 'Pipe', { mono: true }); itemRow(c, 'layers', 'sales_analytics', 'Semantic view'); itemRow(c, 'table-2', 'mv_weekly_revenue', 'Materialized view');
  });
  ic(r3, 'Storage and writes', 'View load history', (c) => {
    figs(c, [['Rows', '48.2M', '+2.1%', 'status/success'], ['Size', '12.4 GB']]);
    T(c, 'Rows written per day', 'Caption', { c: 'text/muted' });
    spark(c, [42, 40, 45, 44, 47, 30, 28, 46, 48, 51, 49, 52, 33, 31, 50, 53, 55, 52, 56, 38, 35, 54, 57, 58, 56, 60, 41, 39, 59, 61], { w: 240, h: 34 });
  });
  ic(r3, 'Changes', 'View history', (c) => {
    for (const [what, who, when] of [['Column discount added', 'jon', 'Nov 26'], ['Tag domain=sales added', 'sara', 'Nov 20'], ['Mask on email changed', 'sara', 'Nov 12'], ['Comment edited', 'dwicky', 'Oct 30']]) {
      const r = F(c, { name: what, w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 8 });
      T(r, what, 'Body', { W: 'fill', trunc: true }); T(r, who, 'Caption', { c: 'text/secondary' }); T(r, when, 'Caption', { c: 'text/muted', w: 40, align: 'right' });
    }
  });
}

/** 04h Schema overview */
export function exSchema() {
  const { content } = exScreen('04h Database Explorer · Schema overview', { crumbs: ['sales_db'], tree: { sel: 'schema' },
    header: { icon: 'folder', tone: 'slate', path: ['default_catalog'], name: 'sales_db', actions: [['Ask Astro', 'Secondary', 'message-square'], ['Create', 'Primary', 'plus']],
      facts: [['folder', 'Database (schema)'], ['user-cog', 'Owner DATA_ENG'], ['shapes', '35 objects'], ['hard-drive', '86.2 GB'], ['dot', 'Last write 2 min ago']], popularity: 4, tabs: ['Overview', ['Objects', 35], 'Access', 'Changes', 'DDL'] } });
  const b = pageBody(content);
  const grid = F(b, { name: 'Object kinds', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 8 });
  for (const [k, label, icon, n] of KINDS) {
    const t = F(grid, { name: label, w: 216, h: 48, dir: 'h', ai: 'center', g: 10, p: [0, 12], r: 10, stroke: 'border/default', fill: 'bg/surface' });
    I(t, icon, n ? 'text/secondary' : 'text/disabled', 16);
    const c = F(t, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' });
    T(c, label, 'Caption', { c: 'text/muted' }); T(c, String(n), 'Figure/Small', { c: n ? 'text/primary' : 'text/disabled' });
    I(t, 'chevron-right', 'text/muted', 12);
  }
  insightsBar(b);
  const r1 = cardRow(b);
  ic(r1, 'Largest tables', 'View all tables', (c) => barList(c, [['order_items', 41.0, '41.0 GB'], ['orders', 12.4, '12.4 GB'], ['returns', 6.8, '6.8 GB'], ['customers', 1.9, '1.9 GB'], ['regions', 0.1, '1 MB']], { mono: true }));
  ic(r1, 'Most queried', 'View in Queries', (c) => barList(c, [['orders', 8214, null, { icon: 'table' }], ['sales_analytics', 5120, null, { icon: 'layers' }], ['customers', 3906, null, { icon: 'table' }], ['mv_weekly_revenue', 1204, null, { icon: 'table-2' }], ['v_open_orders', 640, null, { icon: 'eye' }]], { mono: true }));
  const r2 = cardRow(b);
  ic(r2, 'Health', null, (c) => {
    itemRow(c, 'table-2', 'mv_region_daily', 'Refresh failed 2 h ago', { mono: true, ic: 'status/danger', badge: ['Danger', 'Failed'] });
    itemRow(c, 'radio-tower', 'orders_from_kafka', 'Lag 1,240 rows', { mono: true, badge: ['Warning', 'Behind'] });
    itemRow(c, 'history', 'orders_changes', '412 changes waiting', { mono: true, badge: ['Success', 'OK'] });
    itemRow(c, 'workflow', 'returns_backfill', 'Failed at 06:02', { mono: true, badge: ['Danger', 'Failed'] });
  });
  ic(r2, 'Recent changes', 'View all', (c) => {
    for (const [ic2, what, who, when] of [['plus', 'Created stream orders_changes', 'jon', 'Nov 29'], ['pencil', 'Changed mask on orders.email', 'sara', 'Nov 28'], ['plus', 'Created function fiscal_quarter', 'sara', 'Nov 26'], ['trash', 'Dropped table orders_tmp', 'dwicky', 'Nov 25']]) {
      const r = F(c, { name: what, w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 8 }); I(r, ic2, 'text/muted', 13);
      T(r, what, 'Body', { W: 'fill', trunc: true }); T(r, who, 'Caption', { c: 'text/secondary' }); T(r, when, 'Caption', { c: 'text/muted', w: 40, align: 'right' });
    }
  });
}

/** 04i External catalog (Snowflake): synced metadata, schemas only hold tables, views and materialized views. */
export function exCatalog() {
  const { content } = exScreen('04i Database Explorer · External catalog', { crumbs: ['snowflake_prod'], tree: { ext: true, sel: 'catalog:snowflake_prod' },
    header: { icon: 'cloud', tone: 'teal', name: 'snowflake_prod', path: [], badge: ['Success', 'Synced'], actions: [['Refresh metadata', 'Secondary', 'refresh-cw'], ['Query', 'Primary', 'terminal']],
      facts: [['cloud', 'Snowflake · key pair'], ['folder', '4 schemas'], ['table', '31 tables'], ['dot', 'Synced 4 min ago'], ['user-cog', 'Queries run as your role']], tabs: ['Overview', ['Schemas', 4], 'Access', 'Sync history'] } });
  const b = pageBody(content);
  const n = F(b, { name: 'Note', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 8, p: [8, 12], r: 8, fill: 'accent/lake-subtle' });
  I(n, 'info', 'accent/lake', 14); T(n, 'External catalogs show tables, views and materialized views. Streams, pipes, stages and tasks live in LakeSpace schemas.', 'Body', { W: 'fill' });
  table(b, [{ l: 'Schema', strong: true }, { l: 'Tables', w: 90, num: true }, { l: 'Views', w: 90, num: true }, { l: 'Materialized views', w: 140, num: true }, { l: 'Size', w: 110, num: true }, { l: 'Last synced', w: 130 }, { l: '', w: 48 }], [
    [{ icon: 'folder', t: 'ANALYTICS' }, '24', '6', '1', '1.8 TB', '4 min ago', { menu: true }], [{ icon: 'folder', t: 'FINANCE' }, '5', '2', '0', '220 GB', '4 min ago', { menu: true }],
    [{ icon: 'folder', t: 'MARKETING' }, '2', '3', '0', '41 GB', '4 min ago', { menu: true }], [{ icon: 'folder', t: 'PUBLIC' }, '0', '0', '0', '—', '4 min ago', { menu: true }]]);
  insightsBar(b, { note: 'Counted from queries run through LakeSpace' });
  const r1 = cardRow(b);
  ic(r1, 'Most queried tables', 'View in Queries', (c) => barList(c, [['ANALYTICS.FCT_USAGE', 2210], ['ANALYTICS.FCT_INVOICE', 1630], ['FINANCE.GL_ENTRIES', 420], ['ANALYTICS.DIM_ACCOUNT', 380]], { mono: true }));
  ic(r1, 'Sync', 'View sync history', (c) => {
    figs(c, [['Last sync', '4 min', 'ago'], ['Duration', '9 s'], ['Changes', '+2', 'tables']]);
    itemRow(c, 'plus', 'ANALYTICS.FCT_REFUNDS added', 'Nov 30'); itemRow(c, 'pencil', 'ANALYTICS.DIM_ACCOUNT · 1 column added', 'Nov 29');
  });
}

/** 04r Group list: every table in the schema with its usage, one place to compare them. */
export function exTablesGroup() {
  const { content } = exScreen('04r Database Explorer · Tables in a schema', { crumbs: ['sales_db', 'Tables'], tree: { open: 'tables', sel: 'group:tables' },
    header: { icon: 'table', path: ['default_catalog', 'sales_db'], name: 'Tables', actions: [['Create table', 'Primary', 'plus']], facts: [['table', '12 tables'], ['rows-3', '263M rows'], ['hard-drive', '62.6 GB']] } });
  const b = pageBody(content);
  const tb = F(b, { name: 'Toolbar', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  const s = F(tb, { name: 'Search', w: 240, h: 26, dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 7, stroke: 'border/strong' }); I(s, 'search', 'text/muted', 13); T(s, 'Search tables', 'Body', { c: 'text/muted' });
  U(tb, 'Filter chip', { Label: 'Owner' }); U(tb, 'Filter chip', { Label: 'Tag' }); U(tb, 'Filter chip', { Label: 'Has sensitive data' }); spacer(tb); T(tb, 'Usage over the last 30 days', 'Caption', { c: 'text/muted' });
  table(b, [{ l: 'Name', strong: true }, { l: 'Model', w: 120 }, { l: 'Rows', w: 80, num: true }, { l: 'Size', w: 80, num: true }, { l: 'Queries', w: 80, num: true }, { l: 'Readers', w: 74, num: true }, { l: 'Last write', w: 100 }, { l: 'Owner', w: 100 }, { l: 'Policy', w: 92 }], [
    [{ icon: 'table', t: 'orders' }, 'Duplicate key', '48.2M', '12.4 GB', '8,214', '41', '2 min ago', 'ANALYST', { badge: ['Warning', 'Masked'] }],
    [{ icon: 'table', t: 'order_items' }, 'Duplicate key', '210M', '41.0 GB', '2,906', '22', '2 min ago', 'DATA_ENG', '—'],
    [{ icon: 'table', t: 'customers' }, 'Primary key', '1.2M', '1.9 GB', '3,906', '38', '1 h ago', 'DATA_ENG', { badge: ['Warning', 'Masked'] }],
    [{ icon: 'table', t: 'returns' }, 'Duplicate key', '3.1M', '6.8 GB', '1,410', '17', 'Today 06:02', 'FINANCE', '—'],
    [{ icon: 'table', t: 'orders_cdc' }, 'Primary key', '412K', '210 MB', '96', '3', '1 min ago', 'DATA_ENG', '—'],
    [{ icon: 'table', t: 'regions' }, 'Primary key', '6', '1 MB', '5,402', '44', 'Mar 14', 'DATA_ENG', { badge: ['Info', 'Row filter'] }],
    [{ icon: 'table', t: 'daily_revenue' }, 'Aggregate', '1,460', '2 MB', '820', '19', 'Today 06:01', 'FINANCE', '—'],
    [{ icon: 'table', t: 'events_eu' }, 'Duplicate key', '—', '—', '0', '0', 'Never', 'DATA_ENG', '—']], { footer: 'Showing 1–8 of 12' });
}

/** 04j View */
export function exView() {
  const { content } = exScreen('04j Database Explorer · View', { crumbs: ['sales_db', 'v_revenue_daily'], tree: { open: 'views', sel: 'v_revenue_daily' },
    header: { icon: 'eye', tone: 'teal', path: ['default_catalog', 'sales_db'], name: 'v_revenue_daily', actions: [['Ask Astro', 'Secondary', 'message-square'], ['Query', 'Primary', 'terminal']],
      facts: [['eye', 'View · definer security'], ['user-cog', 'Owner FINANCE'], ['columns-3', '4 columns'], ['table', 'Reads 2 tables'], ['dot', 'Edited Nov 12']], popularity: 3, tabs: ['Insights', 'Definition', ['Columns', 4], 'Lineage', 'Access'] } });
  const b = pageBody(content);
  const dc = card(b, { p: 0, fill: 'bg/subtle', g: 0 });
  code(dc, ['CREATE VIEW sales_db.v_revenue_daily AS', 'SELECT o.order_date, r.region_name,', '       SUM(o.amount) AS revenue, COUNT(*) AS orders', 'FROM sales_db.orders o JOIN sales_db.regions r ON r.region_id = o.region_id', 'GROUP BY 1, 2;'], { p: [10, 12] });
  insightsBar(b);
  const r1 = cardRow(b);
  ic(r1, 'Reads from', 'View lineage', (c) => { itemRow(c, 'table', 'sales_db.orders', '48.2M rows', { mono: true }); itemRow(c, 'table', 'sales_db.regions', '6 rows', { mono: true }); T(c, 'Data Access rules on orders still apply to everyone who reads this view.', 'Caption', { c: 'text/muted' }); });
  ic(r1, 'Used by', null, (c) => { itemRow(c, 'layout-dashboard', 'Regional sales', 'Dashboard'); itemRow(c, 'message-square', 'Revenue Analyst', 'Agent'); itemRow(c, 'workflow', 'daily_revenue_rollup', 'Task'); });
  const r2 = cardRow(b);
  ic(r2, 'Top roles', null, (c) => barList(c, [['FINANCE', 1210], ['ANALYST', 990], ['SALES_READ', 140]], { mono: true }));
  ic(r2, 'Query time', null, (c) => { figs(c, [['Queries', '2,340'], ['Median', '0.4 s'], ['Slowest', '6.1 s', null, 'status/warning']]); T(c, 'Slow runs scan all of orders. A materialized view could answer them.', 'Caption', { c: 'text/muted' }); });
}

/** 04k Materialized view */
export function exMV() {
  const { content } = exScreen('04k Database Explorer · Materialized view', { crumbs: ['sales_db', 'mv_weekly_revenue'], tree: { open: 'mvs', sel: 'mv_weekly_revenue' },
    header: { icon: 'table-2', tone: 'teal', path: ['default_catalog', 'sales_db'], name: 'mv_weekly_revenue', badge: ['Success', 'Active'], actions: [['Refresh now', 'Secondary', 'refresh-cw'], ['Query', 'Primary', 'terminal']],
      facts: [['refresh-cw', 'Async · every 1 hour'], ['user-cog', 'Owner FINANCE'], ['rows-3', '1,820 rows'], ['dot', 'Refreshed 12 min ago']], popularity: 3, tabs: ['Insights', 'Definition', 'Refresh history', 'Lineage', 'Access'] } });
  const b = pageBody(content);
  insightsBar(b);
  const r1 = cardRow(b);
  ic(r1, 'Refreshes', 'View refresh history', (c) => {
    figs(c, [['Success', '99.3%', null, 'status/success'], ['Median time', '14 s'], ['Failed', '5', 'of 720']]);
    T(c, 'Last 48 refreshes', 'Caption', { c: 'text/muted' });
    const d = Array.from({ length: 48 }, (_, i) => 10 + ((i * 7) % 9)); const cs = d.map((_, i) => (i === 31 ? 'status/danger' : 'accent/lake'));
    spark(c, d, { w: 420, h: 30, cs });
  });
  ic(r1, 'Answers queries for you', null, (c) => {
    figs(c, [['Queries rewritten', '1,204'], ['Scan saved', '3.1 TB']]);
    T(c, 'Queries on orders that group by week are answered from this view automatically.', 'Caption', { c: 'text/muted' });
    barList(c, [['ANALYST', 820], ['Revenue Analyst', 310], ['FINANCE', 74]], { mono: true, bw: 90 });
  });
  const r2 = cardRow(b);
  ic(r2, 'Freshness', null, (c) => { props(c, [['Base tables', 'orders, regions'], ['Last refresh', 'Today 09:48 · 13 s'], ['Next refresh', 'Today 10:48'], ['Behind source', '12 min']], { kw: 110, rowH: 24 }); });
  ic(r2, 'Last failure', 'View refresh history', (c) => {
    const e = F(c, { name: 'Error', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 2, p: [8, 10], r: 8, fill: '#FDEDED' });
    T(e, 'Nov 28, 02:00 · Memory limit reached', 'Body/Medium', { c: 'status/danger' }); T(e, 'The next refresh succeeded. No action needed.', 'Caption', { c: 'text/secondary' });
  });
}

/** 04l Stream */
export function exStream() {
  const { content } = exScreen('04l Database Explorer · Stream', { crumbs: ['sales_db', 'orders_changes'], tree: { open: 'streams', sel: 'orders_changes' },
    header: { icon: 'history', tone: 'amber', path: ['default_catalog', 'sales_db'], name: 'orders_changes', badge: ['Success', 'Readable'], actions: [['Ask Astro', 'Secondary', 'message-square'], ['Read changes', 'Primary', 'terminal']],
      facts: [['table', 'On sales_db.orders_cdc'], ['history', 'Standard mode'], ['user-cog', 'Owner DATA_ENG'], ['dot', 'Consumed 4 min ago']], tabs: ['Insights', 'Changes waiting', 'Consumers', 'DDL'] } });
  const b = pageBody(content);
  insightsBar(b, { period: 'Last 7 days' });
  const r1 = cardRow(b);
  ic(r1, 'Changes waiting', 'View changes', (c) => {
    figs(c, [['Inserted', '318'], ['Updated', '86'], ['Deleted', '8']]);
    T(c, 'Rows changed since the last consume.', 'Caption', { c: 'text/muted' });
  });
  ic(r1, 'Consumed by', 'View task', (c) => {
    itemRow(c, 'workflow', 'orders_cdc_apply', 'Every 5 min · when the stream has data', { mono: true });
    figs(c, [['Runs today', '112'], ['Rows applied', '41.2K'], ['Last run', '4 min', 'ago']]);
  });
  const r2 = cardRow(b);
  ic(r2, 'Changes per hour', null, (c) => spark(c, [80, 64, 40, 22, 18, 30, 120, 240, 410, 520, 488, 512, 470, 430, 452, 498, 520, 480, 390, 300, 220, 160, 120, 96], { w: 560, h: 60 }));
  ic(r2, 'Bookmark', null, (c) => props(c, [['Offset', 'v.1904772'], ['Source version', 'v.1905184'], ['Stale after', 'Dec 14 if not read'], ['Source rules', 'No filters or masks']], { kw: 110, rowH: 24, mono: ['Offset', 'Source version'] }), { w: 320 });
}

/** 04m Pipe */
export function exPipe() {
  const { content } = exScreen('04m Database Explorer · Pipe', { crumbs: ['sales_db', 'orders_pipe'], tree: { open: 'pipes', sel: 'orders_pipe' },
    header: { icon: 'split', tone: 'green', path: ['default_catalog', 'sales_db'], name: 'orders_pipe', badge: ['Success', 'Running'], actions: [['Pause', 'Secondary', 'circle-pause'], ['Show DDL', 'Secondary', 'code']],
      facts: [['hard-drive', '@raw_stage/crm/orders_*.csv', { mono: true }], ['table', 'Into sales_db.orders'], ['user-cog', 'Owner SALES_ETL'], ['dot', 'Last file 6 min ago']], tabs: ['Insights', ['Files', 1284], 'Errors', 'DDL'] } });
  const b = pageBody(content);
  insightsBar(b, { period: 'Last 7 days' });
  const r1 = cardRow(b);
  ic(r1, 'Files', 'View files', (c) => {
    figs(c, [['Loaded', '1,281', null, 'status/success'], ['Waiting', '2'], ['Failed', '1', null, 'status/danger']]);
    T(c, 'Files loaded per day', 'Caption', { c: 'text/muted' }); spark(c, [180, 176, 188, 190, 170, 184, 193], { w: 360, h: 34 });
  });
  ic(r1, 'Last error', 'View errors', (c) => {
    const e = F(c, { name: 'Error', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 2, p: [8, 10], r: 8, fill: '#FDEDED' });
    T(e, 'orders_2026_11_30_0400.csv · row 18,211', 'Mono', { c: 'status/danger' }); T(e, 'Column amount: "N/A" is not a number. The file was skipped; other files kept loading.', 'Caption', { c: 'text/secondary', w: 380 });
    const a = row(c, { g: 6 }); btn(a, ['Retry file', 'Secondary', 'refresh-cw', 'sm']); btn(a, ['Ask Astro', 'Ghost', 'message-square', 'sm']);
  });
  const r2 = cardRow(b);
  ic(r2, 'Rows loaded', null, (c) => { figs(c, [['This week', '4.1M'], ['Per file', '3.2K'], ['Load time', '2.4 s', 'median']]); });
  ic(r2, 'Settings', null, (c) => props(c, [['Format', 'CSV · header row'], ['On error', 'Skip file'], ['Checks for files', 'Every 1 minute']], { kw: 120, rowH: 24 }));
}

/** 04n Routine load */
export function exRoutine() {
  const { content } = exScreen('04n Database Explorer · Routine load', { crumbs: ['sales_db', 'orders_from_kafka'], tree: { open: 'routine', sel: 'orders_from_kafka' },
    header: { icon: 'radio-tower', tone: 'rose', path: ['default_catalog', 'sales_db'], name: 'orders_from_kafka', badge: ['Warning', 'Behind'], actions: [['Pause', 'Secondary', 'circle-pause'], ['Show DDL', 'Secondary', 'code']],
      facts: [['plug', 'kafka_orders · topic orders.v2', { mono: true }], ['table', 'Into sales_db.orders_cdc'], ['user-cog', 'Owner DATA_ENG'], ['dot', 'Running', { c: 'status/warning' }]], tabs: ['Insights', 'Partitions', 'Errors', 'DDL'] } });
  const b = pageBody(content);
  insightsBar(b, { period: 'Last 24 hours' });
  const r1 = cardRow(b);
  ic(r1, 'Throughput', null, (c) => {
    figs(c, [['Rows per second', '1,840'], ['Rows today', '61.2M'], ['Error rows', '14', null, 'status/warning']]);
    lineChart(c, [{ data: [1200, 1350, 1500, 1620, 1580, 1700, 1820, 1760, 1900, 1840, 1880, 1840], color: '#1A66CC' }], { w: 420, h: 70, labels: ['10:00', '14:00', '18:00', 'Now'] });
  });
  ic(r1, 'Lag by partition', 'View partitions', (c) => {
    barList(c, [['Partition 0', 120, '120'], ['Partition 1', 1240, '1,240', { c: 'status/warning' }], ['Partition 2', 90, '90'], ['Partition 3', 60, '60']], { bw: 140 });
    T(c, 'Partition 1 is behind since 09:40. Messages there are larger than usual.', 'Caption', { c: 'text/muted' });
  });
}

/** 04o Task summary in the explorer; the run graph stays on Tasks. */
export function exTask() {
  const { content } = exScreen('04o Database Explorer · Task', { crumbs: ['sales_db', 'daily_revenue_rollup'], tree: { open: 'tasks', sel: 'daily_revenue_rollup' },
    header: { icon: 'workflow', tone: 'amber', path: ['default_catalog', 'sales_db'], name: 'daily_revenue_rollup', badge: ['Success', 'Active'], actions: [['Run now', 'Secondary', 'play'], ['Open in Tasks', 'Primary', 'external-link']],
      facts: [['clock', 'Every day at 06:00 · Asia/Jakarta'], ['user-cog', 'Runs as FINANCE'], ['git-branch', '4 steps'], ['dot', 'Next run in 19 h']], tabs: ['Insights', 'Steps', 'Runs', 'DDL'] } });
  const b = pageBody(content);
  insightsBar(b);
  const r1 = cardRow(b);
  ic(r1, 'Runs', 'View runs', (c) => {
    figs(c, [['Succeeded', '29', 'of 30', 'status/success'], ['Median time', '41 s'], ['Last run', 'Today 06:00']]);
    const d = Array.from({ length: 30 }, (_, i) => 36 + ((i * 5) % 11)); spark(c, d, { w: 420, h: 30, cs: d.map((_, i) => (i === 22 ? 'status/danger' : 'status/success')) });
  });
  ic(r1, 'Reads and writes', 'View lineage', (c) => {
    itemRow(c, 'arrow-down-right', 'sales_db.orders', 'Reads', { mono: true }); itemRow(c, 'arrow-down-right', 'sales_db.returns', 'Reads', { mono: true });
    itemRow(c, 'arrow-up-right', 'finance_db.daily_revenue', 'Writes', { mono: true }); itemRow(c, 'send', '#revenue', 'Notifies on failure');
  });
}

/** 04p Function */
export function exFunction() {
  const { content } = exScreen('04p Database Explorer · Function', { crumbs: ['sales_db', 'net_revenue'], tree: { open: 'functions', sel: 'net_revenue' },
    header: { icon: 'sigma', tone: 'green', path: ['default_catalog', 'sales_db'], name: 'net_revenue', actions: [['Edit', 'Secondary', 'pencil'], ['Use in query', 'Primary', 'terminal']],
      facts: [['code', 'SQL · returns DECIMAL(14,2)'], ['user-cog', 'Owner FINANCE'], ['users', 'Callable by ANALYST, FINANCE'], ['dot', 'Edited Nov 26']], popularity: 3, tabs: ['Insights', 'Definition', 'Access'] } });
  const b = pageBody(content);
  const dc = card(b, { p: 0, fill: 'bg/subtle', g: 0 });
  code(dc, ['CREATE FUNCTION sales_db.net_revenue(amount DECIMAL(12,2), discount DECIMAL(12,2), tax DECIMAL(12,2))', 'RETURNS DECIMAL(14,2)', 'AS amount - COALESCE(discount, 0) - COALESCE(tax, 0);'], { p: [10, 12] });
  insightsBar(b);
  const r1 = cardRow(b);
  ic(r1, 'Calls', null, (c) => { figs(c, [['Calls', '182K'], ['Queries', '6,410'], ['Errors', '0', null, 'status/success']]); spark(c, [5, 6, 6, 7, 5, 3, 3, 6, 7, 8, 7, 7, 4, 3, 7, 8, 8, 9, 8, 4, 4, 8, 9, 9, 8, 9, 5, 4, 9, 10], { w: 400, h: 30 }); });
  ic(r1, 'Used in', null, (c) => { itemRow(c, 'layers', 'sales_analytics · net_revenue', 'Metric', { mono: true }); itemRow(c, 'eye', 'v_revenue_daily', 'View', { mono: true }); itemRow(c, 'workflow', 'daily_revenue_rollup', 'Task', { mono: true }); });
}

/** 04q Semantic view as an explorer object; authoring stays in Semantic Views. */
export function exSemantic() {
  const { content } = exScreen('04q Database Explorer · Semantic view', { crumbs: ['sales_db', 'sales_analytics'], tree: { open: 'semantic', sel: 'sales_analytics' },
    header: { icon: 'layers', tone: 'lake', path: ['default_catalog', 'sales_db'], name: 'sales_analytics', badge: ['Success', 'Published'], actions: [['Query', 'Secondary', 'terminal'], ['Open in Semantic Views', 'Primary', 'external-link']],
      facts: [['sigma', '22 metrics'], ['shapes', '18 dimensions'], ['table', '4 tables'], ['user-cog', 'Owner ANALYST'], ['git-branch', 'Version 12']], popularity: 4, tabs: ['Insights', 'Metrics', 'Dimensions', 'YAML'] } });
  const b = pageBody(content);
  insightsBar(b);
  const r1 = cardRow(b);
  ic(r1, 'Most used metrics', null, (c) => barList(c, [['net_revenue', 3120], ['orders', 1840], ['refund_rate', 920], ['avg_order_value', 610]], { mono: true }));
  ic(r1, 'Asked through', null, (c) => barList(c, [['Revenue Analyst', 2410, null, { icon: 'message-square' }], ['Regional sales', 1620, null, { icon: 'layout-dashboard' }], ['SQL (SEMANTIC_VIEW)', 1090, null, { icon: 'terminal' }]]));
}
