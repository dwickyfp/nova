// State screens: Shell, Operations and Admin. Each export in LIST draws one 1440x900 screen.
import { F, T, R, I, U, V, set, C, OV } from './lib.mjs';
import * as K from './kit.mjs';
import * as SC from './screens.mjs';

export const LIST = [];
const { row, col, spacer, divider, btn, iconBtn, card, section, table, props, field, selectF, toggleRow, callout, segmented, stats, toolbar, body, header, screen, code, lineChart, barChart, legend } = K;

const POP_FX = [{ type: 'dropShadow', color: '#18181B1A', offset: [0, 8], radius: 24 }];
const FOCUS_FX = [{ type: 'dropShadow', color: '#1A66CC2E', offset: [0, 0], radius: 0, spread: 3 }];
/** A text input shown focused, with a value and an optional unit or icon at the end. */
function focusInput(p, value, o = {}) {
  const v = F(p, { name: o.name || 'Input', w: o.w || 100, h: 28, W: o.w ? 'fixed' : 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 8, fill: 'bg/surface', stroke: 'accent/lake', effects: FOCUS_FX });
  T(v, value, o.mono ? 'Mono' : 'Body', { W: 'fill', tnum: true });
  if (o.unit) T(v, o.unit, 'Caption', { c: 'text/muted' });
  if (o.icon) I(v, o.icon, 'text/muted', 13);
  return v;
}
function sqlBox(p, lines) {
  const cc = F(p, { name: 'SQL', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', r: 8, fill: 'bg/subtle', stroke: 'border/subtle', clipC: true });
  code(cc, lines, { p: [6, 0] });
  return cc;
}

// ---------------- Shell ----------------
function notif(m, o) {
  const r = F(m, { name: o.title, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 10, p: [8, 10], r: 8, fill: o.hover ? 'bg/muted' : null });
  U(r, 'Icon tile', { Tone: o.tone, Size: '24', Icon: o.icon });
  const c = F(r, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v', g: 2 });
  T(c, o.title, 'Body', { w: 290 });
  T(c, o.meta, 'Caption', { c: 'text/muted' });
  if (o.action) { const a = row(c, { g: 6, p: [4, 0, 0, 0] }); for (const b of o.action) btn(a, b); }
  const d = F(r, { name: 'Unread', w: 8, h: 16, dir: 'h', ai: 'center' });
  if (o.unread) R(d, { type: 'ellipse', w: 6, h: 6, fill: 'accent/lake', name: 'Dot' });
}
/** S1: notifications popover from the bell. */
export function shellNotifications() {
  const { screen: sc } = K.stateOf(SC.aiMonitoring, 'S1 Shell · Notifications');
  K.focusRing(sc, 1404, 17, 26, 26, 7);
  const m = F(sc, { name: 'Notifications', w: 388, h: 100, H: 'hug', dir: 'v', fill: 'bg/surface', stroke: 'border/default', r: 12, clipC: true, effects: POP_FX });
  set(m, { absolute: true, x: 1044, y: 50 });
  const h = F(m, { name: 'Header', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 14] });
  T(h, 'Notifications', 'Title/Section'); U(h, 'Count', { Value: '4' }); spacer(h);
  T(h, 'Mark all as read', 'Caption', { c: 'accent/lake' }); iconBtn(h, 'settings', 'Ghost', 'sm');
  const tb = F(m, { name: 'Filter', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', p: [0, 14], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  segmented(tb, [['All'], ['Unread', 4], ['Mentions']], 0);
  const l = F(m, { name: 'Items', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1, p: [4, 4] });
  const grp = (t) => { const g = F(l, { name: t, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', p: [0, 10] }); T(g, t, 'Caption', { c: 'text/muted' }); };
  grp('Today');
  notif(l, { tone: 'rose', icon: 'circle-x', title: 'daily_revenue_rollup failed at extract_orders', meta: 'Task · 08:12 · runs as FINANCE', unread: true, hover: true, action: [['View run', 'Secondary', null, 'sm'], ['Retry', 'Ghost', 'refresh-cw', 'sm']] });
  notif(l, { tone: 'lake', icon: 'users', title: 'Priya shared Sales analytics with you. You can edit.', meta: 'Workspace · 07:40', unread: true });
  notif(l, { tone: 'amber', icon: 'hard-drive', title: 'be-3:9060 disk is at 87%, above the 85% rule', meta: 'Production Health · 07:02', unread: true });
  notif(l, { tone: 'green', icon: 'user-cog', title: 'sara granted you FINANCE', meta: 'Access · 06:58 · switch to it from the role menu', unread: true });
  grp('Earlier');
  notif(l, { tone: 'slate', icon: 'message-square', title: 'Astro finished the churn driver analysis in churn_features.ipynb', meta: 'Yesterday · 17:31' });
  const f = F(m, { name: 'Footer', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', jc: 'center', stroke: 'border/default', strokeSides: [1, 0, 0, 0], fill: 'bg/subtle' });
  T(f, 'View all notifications', 'Caption', { c: 'text/secondary' });
}

// Rail rows, from the kit's collapsed sidebar: Home 88, Studio 118, then sections from 163 every 30 px.
const RAIL_Y = { Home: 88, Studio: 118, Develop: 163, AI: 193, Semantics: 223, 'Machine learning': 253, Governance: 283, Monitor: 313, Admin: 343 };
/** S2: sidebar collapsed to a rail of section icons; hovering one shows its name. */
export function shellCollapsed() {
  const { screen: sc } = K.stateOf(SC.queries, 'S2 Shell · Collapsed sidebar', { collapsed: true });
  const tip = U(sc, 'Tooltip', { Text: 'Studio' });
  set(tip, { absolute: true, x: 58, y: RAIL_Y.Studio + 2 });
}
/** S3: collapsed rail, the Monitor section opened as a flyout. */
export function shellFlyout() {
  const { screen: sc } = K.stateOf(SC.queries, 'S3 Shell · Section flyout', { collapsed: true });
  K.focusRing(sc, 14, RAIL_Y.Monitor, 32, 28, 7);
  K.popMenu(sc, { name: 'Monitor flyout', x: 54, y: RAIL_Y.Monitor - 4, w: 212, items: [['#', 'Monitor'], ['Queries', 'terminal', null, { check: true, hover: true }], ['Data Loads', 'cloud-upload'], ['AI Monitoring', 'chart-line'], ['Cluster Monitor', 'server'], ['Production Health', 'gauge']] });
}
/** S4: the same app for an ANALYST. Governance and Admin are not drawn at all, not greyed out. */
export function shellAnalyst() {
  K.stateOf(SC.home, 'S4 Shell · Sidebar for ANALYST', { navRole: 'ANALYST', role: 'ANALYST', navOpen: ['develop', 'ai', 'semantics', 'ml', 'monitor'] });
}
/** S5: Customize sidebar from the account menu. People hide sections for themselves; the role decides what can be shown. */
export function shellCustomize() {
  const { screen: sc } = K.stateOf(SC.home, 'S5 Shell · Customize sidebar', { navRole: 'ANALYST', role: 'ANALYST' });
  K.dim(sc);
  K.dialog(sc, { title: 'Customize sidebar', desc: 'Choose what you see. Your role decides which sections are available.', tile: ['slate', 'panel-left'], w: 520, y: 90, footLeft: (f) => btn(f, ['Reset to default', 'Ghost', 'rotate-ccw', 'sm']), footer: [['Cancel', 'Ghost'], ['Save', 'Primary']], body: (b) => {
    const sec = (label, icon, items, o = {}) => {
      const c = F(b, { name: label, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', clipC: true });
      const h = F(c, { name: 'Head', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], fill: 'bg/subtle' });
      I(h, 'grip-vertical', 'text/disabled', 14); I(h, icon, o.locked ? 'text/disabled' : 'text/secondary', 15);
      T(h, label, 'Body/Medium', { c: o.locked ? 'text/muted' : 'text/primary', W: 'fill' });
      if (o.locked) { const l = row(h, { W: 'hug', g: 4, ai: 'center' }); I(l, 'lock', 'text/muted', 12); T(l, 'Not available to ANALYST', 'Caption', { c: 'text/muted' }); }
      else U(h, 'Switch', { On: o.off ? 'Off' : 'On' });
      if (items && !o.locked && !o.off) {
        const l = F(c, { name: 'Items', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 6, p: [10, 12, 12, 48] });
        for (const [t, on] of items) {
          const ch = F(l, { name: t, w: 40, h: 24, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, stroke: on ? 'border/strong' : 'border/default', fill: on ? 'bg/surface' : 'bg/subtle' });
          I(ch, on ? 'eye' : 'eye-off', on ? 'text/secondary' : 'text/disabled', 12); T(ch, t, 'Caption', { c: on ? 'text/primary' : 'text/muted' });
        }
      }
    };
    sec('Develop', 'file-code', [['Workspaces', true], ['Database Explorer', true], ['Tasks', true], ['Connections', false]]);
    sec('AI', 'sparkles', [['Agents', true], ['Skills', true], ['Tools', true], ['AI Search', true]]);
    sec('Semantics', 'layers', [['Semantic Views', true], ['Business Ontology', true]]);
    sec('Machine learning', 'brain', null, { off: true });
    sec('Monitor', 'activity', [['Queries', true], ['Data Loads', false], ['AI Monitoring', false]]);
    sec('Governance', 'shield', null, { locked: true });
    sec('Admin', 'settings', null, { locked: true });
  } });
}
LIST.push('shellNotifications', 'shellCollapsed', 'shellFlyout', 'shellAnalyst', 'shellCustomize');

// ---------------- 50 AI Monitoring ----------------
export function aiDateRange() {
  const { screen: sc } = K.stateOf(SC.aiMonitoring, '50a AI Monitoring · Date range');
  K.focusRing(sc, 1185, 75, 140, 28, 8);
  K.popMenu(sc, { name: 'Date range', x: 1185, y: 107, w: 200, indent: true, items: [['Today'], ['Last 24 hours'], ['Last 7 days', null, null, { check: true, hover: true }], ['Last 30 days'], ['This month'], ['Last month'], '-', ['Custom range…', 'calendar']] });
}
export function aiExport() {
  const { screen: sc } = K.stateOf(SC.aiMonitoring, '50b AI Monitoring · Export');
  K.dim(sc);
  K.dialog(sc, { title: 'Export token use', desc: 'A file of token counts. Prompts and answers are never included.', tile: ['lake', 'download'], w: 480, footer: [['Cancel', 'Ghost'], ['Export CSV', 'Primary', 'download']], body: (b) => {
    const r = row(b, { g: 12 }); selectF(r, 'Period', 'Last 7 days · Nov 24 – 30'); selectF(r, 'One row per', 'Day');
    const inc = col(b, { g: 8 }); T(inc, 'Break down by', 'Caption', { c: 'text/secondary' });
    for (const [l, on] of [['Model', true], ['Action', true], ['Person and role', true], ['Agent', false]]) { const cr = row(inc, { ai: 'center', g: 8 }); U(cr, 'Checkbox', { Checked: on ? 'On' : 'Off' }); T(cr, l, 'Body'); }
    const ft = col(b, { g: 6 }); T(ft, 'Format', 'Caption', { c: 'text/secondary' }); segmented(ft, [['CSV'], ['JSON'], ['Parquet']], 0);
    callout(b, 'Info', 'About 8,600 rows. The file includes user names, so share it only with people who can see this page.');
  } });
}
LIST.push('aiDateRange', 'aiExport');

// ---------------- 51 Queries ----------------
const Q_TABS = [['Running now', 7], 'History', 'Cost', ['Autopilot', 3]];
function queriesTab(id, name, active) {
  const r = screen(`${id} Queries · ${name}`, { area: 'ops', title: 'Queries', role: 'OPS_ADMIN' });
  header(r.content, { title: 'Queries', desc: 'Running queries, history, cost and Autopilot advice.', actions: [['Ask Astro', 'Secondary', 'message-square']], tabs: Q_TABS, active });
  return r;
}
export function queriesHistory() {
  const { content } = queriesTab('51a', 'History', 1);
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search SQL or query ID', searchW: 240, filters: [['Status', 'Failed, Finished'], 'User', 'Role', 'Database'], result: 'Last 24 hours', actions: [['Export', 'Secondary', 'download', 'sm']] });
  table(b, [{ l: 'Started', w: 84, mono: true }, { l: 'User', w: 150 }, { l: 'Role', w: 130, mono: true }, { l: 'Query', mono: true }, { l: 'Status', w: 96 }, { l: 'Duration', w: 84, num: true, sort: true }, { l: 'Scanned', w: 84, num: true }, { l: '', w: 44 }], [
    ['09:14:02', { av: ['DF', 'Lake'], t: 'dwicky' }, 'ANALYST', 'SELECT r.region_name, COUNT(o.order_id) …', { badge: ['Success', 'Finished'] }, '184 ms', '3.1M', { menu: true }],
    ['09:12:47', { av: ['PR', 'Rose'], t: 'priya' }, 'DATA_SCIENTIST', 'SELECT * FROM churn_inputs_v4 WHERE …', { badge: ['Danger', 'Failed'] }, '30.0 s', '88.4M', { menu: true }],
    ['09:10:11', { av: ['NS', 'Slate'], t: 'lakespace_svc' }, 'FINANCE', 'INSERT INTO daily_revenue SELECT …', { badge: ['Success', 'Finished'] }, '2m 03s', '48.2M', { menu: true }],
    ['09:08:30', { av: ['RA', 'Lake'], t: 'Revenue Analyst' }, 'ANALYST', 'SELECT … FROM sales_analytics', { badge: ['Success', 'Finished'] }, '1.2 s', '1.4M', { menu: true }],
    ['09:05:44', { av: ['SM', 'Green'], t: 'sara' }, 'FINANCE', 'SELECT cost_center, budget FROM …', { badge: ['Neutral', 'Stopped'] }, '41.9 s', '22.0M', { menu: true }],
    ['09:01:03', { av: ['JN', 'Amber'], t: 'jon' }, 'SALES_READ', 'SELECT email FROM crm_db.contacts …', { badge: ['Warning', 'Refused'] }, '12 ms', '—', { menu: true }],
    ['08:58:20', { av: ['DF', 'Lake'], t: 'dwicky' }, 'ANALYST', 'EXPLAIN SELECT region_name, SUM(amount) …', { badge: ['Success', 'Finished'] }, '41 ms', '—', { menu: true }],
    ['08:55:12', { av: ['PR', 'Rose'], t: 'priya' }, 'DATA_SCIENTIST', 'SELECT customer_id, tenure FROM …', { badge: ['Success', 'Finished'] }, '3.8 s', '12.9M', { menu: true }]],
    { selected: 1, footer: '1–50 of 18,402', pageText: 'Page 1 of 369' });
}
export function queriesCost() {
  const { content } = queriesTab('51b', 'Cost', 2);
  const b = body(content, { p: [16, 24] });
  stats(b, [['CPU time · today', '41.8 h', '+9% vs last week', 'status/warning'], ['Data scanned · today', '6.2 TB'], ['Queries · today', '18,402'], ['Top 10 query shapes', '62%', 'of CPU time']]);
  const r = row(b, { g: 16 });
  const c = card(r, { title: 'CPU time by day', desc: 'Hours, all roles, last 14 days' });
  barChart(c, [28, 31, 30, 34, 29, 18, 16, 33, 36, 35, 39, 37, 22, 42], { w: 600, h: 120, labels: ['Nov 17', '', '', '', 'Nov 21', '', '', '', 'Nov 25', '', '', '', 'Nov 29', ''] });
  const w = card(r, { title: 'By role', desc: 'CPU time today', w: 340 });
  for (const [n, v, p] of [['FINANCE', '14.2 h', 1], ['DATA_SCIENTIST', '11.8 h', 0.83], ['ANALYST', '9.1 h', 0.64], ['SALES_READ', '6.7 h', 0.47]]) {
    const rr = col(w, { g: 4 }); const h = row(rr, { ai: 'center' }); T(h, n, 'Mono', { c: 'text/primary', W: 'fill' }); T(h, v, 'Body', { tnum: true });
    const tr = F(rr, { name: 'Track', w: 100, h: 6, W: 'fill', fill: 'bg/muted', r: 3 }); R(tr, { w: Math.round(300 * p), h: 6, fill: 'chart/1', r: 3 });
  }
  section(b, 'Most expensive query shapes', { desc: 'Queries with the same shape are grouped. Last 24 hours.' });
  table(b, [{ l: 'Query shape', mono: true }, { l: 'Runs', w: 80, num: true }, { l: 'CPU time', w: 100, num: true, sort: true }, { l: 'Scanned', w: 100, num: true }, { l: 'Top user', w: 160 }, { l: '', w: 160 }], [
    ['SELECT * FROM churn_inputs_v4 WHERE …', '214', '6.4 h', '1.9 TB', { av: ['PR', 'Rose'], t: 'priya' }, { link: 'See Autopilot advice' }],
    ['INSERT INTO daily_revenue SELECT …', '24', '4.1 h', '1.1 TB', { av: ['NS', 'Slate'], t: 'lakespace_svc' }, { link: 'Open task' }],
    ['SELECT … FROM sales_analytics GROUP BY ?', '1,402', '3.2 h', '0.6 TB', { av: ['RA', 'Lake'], t: 'Revenue Analyst' }, { link: 'See Autopilot advice' }]]);
}
function advice(l, o) {
  const c = card(l, { g: 10, p: [14, 16], stroke: o.first ? 'accent/lake' : 'border/default' });
  const h = row(c, { ai: 'center', g: 10 });
  U(h, 'Icon tile', { Tone: o.tone, Size: '28', Icon: o.icon });
  const t = col(h, { g: 2 }); T(t, o.title, 'Body/Medium'); T(t, o.desc, 'Caption', { c: 'text/muted' });
  U(h, 'Badge', { Tone: o.badge[0], Label: o.badge[1] });
  const m = row(c, { g: 24, ai: 'center' });
  for (const [k, v] of o.stats) { const s = col(m, { w: 160, g: 0 }); T(s, k, 'Caption', { c: 'text/muted' }); T(s, v, 'Figure/Small'); }
  spacer(m);
  for (const b2 of o.actions) btn(m, b2);
  if (o.code) sqlBox(c, o.code);
}
export function queriesAutopilot() {
  const { content } = queriesTab('51c', 'Autopilot', 3);
  const b = body(content, { p: [16, 24] });
  callout(b, 'Info', 'Autopilot studies the last 7 days of queries and suggests changes. Nothing is applied until someone with the right role reviews and applies it.');
  section(b, 'Suggestions', { count: 3, right: (r) => segmented(r, [['Open', 3], ['Applied', 12], ['Dismissed', 4]], 0) });
  const l = col(b, { g: 10 });
  advice(l, { first: true, tone: 'lake', icon: 'layers', title: 'Add a materialized view for weekly revenue by region', desc: 'sales_db · used by Revenue Analyst and 4 dashboards', badge: ['Info', 'Needs review'],
    stats: [['Runs affected · 7 d', '1,402'], ['CPU time saved', 'about 3.0 h a day'], ['Extra storage', '120 MB']], actions: [['Dismiss', 'Ghost', null, 'sm'], ['Review change', 'Primary', null, 'sm']],
    code: ['CREATE MATERIALIZED VIEW sales_db.mv_weekly_revenue_region', 'REFRESH ASYNC EVERY (INTERVAL 1 HOUR) AS', "SELECT DATE_TRUNC('week', order_date) AS order_week, region_id, SUM(amount) AS revenue …"] });
  advice(l, { tone: 'amber', icon: 'table', title: 'Read only the columns churn_inputs_v4 needs', desc: 'ml_db · 214 runs of SELECT * by priya', badge: ['Warning', 'Ask the owner'],
    stats: [['Runs affected · 7 d', '214'], ['Data scanned saved', 'about 71%'], ['Who changes it', 'priya']], actions: [['Dismiss', 'Ghost', null, 'sm'], ['Send to priya', 'Secondary', 'send', 'sm']] });
  advice(l, { tone: 'green', icon: 'sliders-horizontal', title: 'Partition events_db.events by day', desc: 'Most queries filter on event_time. The table has no partitions.', badge: ['Info', 'Needs review'],
    stats: [['Runs affected · 7 d', '3,880'], ['Data scanned saved', 'about 64%'], ['Downtime', 'None, runs online']], actions: [['Dismiss', 'Ghost', null, 'sm'], ['Review change', 'Secondary', null, 'sm']] });
}
export function queryDetail() {
  const { screen: sc } = K.stateOf(SC.queries, '51d Queries · Query detail');
  K.dim(sc);
  K.drawer(sc, { title: 'Query 01bc7c12-0a10', eyebrow: 'Running · 42 s', tile: ['amber', 'terminal'], icons: ['copy', 'x'], tabs: ['Overview', 'Profile', 'SQL'], active: 0, w: 460,
    footer: [['Copy SQL', 'Secondary', 'copy'], ['Stop query', 'Danger', 'circle-x']], body: (b) => {
      props(b, [['User', { av: ['PR', 'Rose'], t: 'priya' }], ['Role', 'DATA_SCIENTIST'], ['Database', 'ml_db'], ['Started', 'Today 09:13:20'], ['Client', 'Notebook · churn_features.ipynb'], ['Warehouse', 'default_warehouse']], { mono: ['Role', 'Database', 'Warehouse'], kw: 100 });
      divider(b);
      section(b, 'Progress', { desc: '3 of 5 stages done' });
      for (const [s, p, t, c2] of [['Scan churn_inputs_v4', 1, '88.4M rows', 'status/success'], ['Filter', 1, '41.2M rows', 'status/success'], ['Join customers', 1, '41.2M rows', 'status/success'], ['Aggregate', 0.64, '64%', 'accent/lake'], ['Sort and return', 0, 'Waiting', 'border/strong']]) {
        const r = row(b, { ai: 'center', g: 10 }); T(r, s, 'Body', { w: 150 });
        const tr = F(r, { name: 'Track', w: 100, h: 4, W: 'fill', fill: 'bg/muted', r: 2 }); R(tr, { w: Math.max(2, Math.round(180 * p)), h: 4, fill: c2, r: 2 });
        T(r, t, 'Caption', { c: 'text/muted', w: 78, align: 'right', tnum: true });
      }
      divider(b);
      section(b, 'SQL');
      sqlBox(b, ['SELECT *', 'FROM ml_db.churn_inputs_v4 c', 'JOIN crm_db.customers u ON u.id = c.customer_id', "WHERE c.snapshot_date >= '2026-06-01'"]);
    } });
}
export function killQuery() {
  const { screen: sc } = K.stateOf(SC.queries, '51e Queries · Stop query');
  K.dim(sc);
  K.dialog(sc, { title: "Stop priya's query?", desc: 'Running as DATA_SCIENTIST on ml_db for 42 s.', tile: ['rose', 'circle-x'], w: 460, y: 180, footer: [['Cancel', 'Ghost'], ['Stop query', 'Danger']], body: (b) => {
    sqlBox(b, ['SELECT * FROM ml_db.churn_inputs_v4 c', 'JOIN crm_db.customers u ON u.id = c.customer_id …']);
    T(b, 'The query ends now and priya sees that an admin stopped it. It only reads data, so nothing needs to be undone.', 'Body', { c: 'text/secondary', w: 420 });
    const n = col(b, { g: 6 }); T(n, 'Note for priya (optional)', 'Caption', { c: 'text/secondary' });
    set(U(n, 'Textarea', { Value: 'This scan is slowing the 09:30 finance close. Please add a column list.' }), { sizingH: 'fill' });
    T(b, 'Recorded in Audit as you, OPS_ADMIN.', 'Caption', { c: 'text/muted' });
  } });
}
LIST.push('queriesHistory', 'queriesCost', 'queriesAutopilot', 'queryDetail', 'killQuery');

// ---------------- 52 Data Loads ----------------
export function loadDetail() {
  const { screen: sc } = K.stateOf(SC.loads, '52a Data Loads · Load detail');
  K.dim(sc);
  K.drawer(sc, { title: 'returns_backfill', eyebrow: 'Stage load · failed', tile: ['rose', 'cloud-upload'], icons: ['ellipsis', 'x'], tabs: ['Overview', ['Rejected rows', 1], 'Log'], active: 0, w: 480,
    footLeft: (f) => btn(f, ['Download rejected rows', 'Ghost', 'download']), footer: [['Retry load', 'Primary', 'refresh-cw']], body: (b) => {
      const er = card(b, { g: 6, fill: 'status/danger-bg', stroke: null, p: [12, 14] });
      const eh = row(er, { ai: 'center', g: 8 }); I(eh, 'circle-x', 'status/danger', 15); T(eh, 'Stopped at row 41,002 of about 340,000', 'Body/Medium');
      T(er, 'Column return_reason has a value longer than 64 characters. Shorten it in the source file or widen the column, then retry.', 'Body', { c: 'text/secondary', w: 410 });
      props(b, [['Source', '@raw_stage/returns/2026-11/*.csv'], ['Target', 'sales_db.returns'], ['Started by', { av: ['NS', 'Slate'], t: 'lakespace_svc · FINANCE' }], ['Started', 'Today 07:41:12'], ['Duration', '1m 03s'], ['Rows loaded', '41,002'], ['Rows rejected', '1 · stops at the first error']], { mono: ['Source', 'Target'], kw: 110 });
      divider(b);
      section(b, 'First rejected row');
      table(b, [{ l: 'File', mono: true }, { l: 'Line', w: 64, num: true }, { l: 'Column', w: 110, mono: true }, { l: 'Length', w: 70, num: true }], [
        ['returns_2026_11_04.csv', '18,211', 'return_reason', '96 / 64']]);
      const cc = F(b, { name: 'Value', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', r: 8, fill: 'bg/subtle', stroke: 'border/subtle', clipC: true, p: [8, 10] });
      T(cc, '"Item arrived damaged; the outer box was crushed and two of the four glasses were broken"', 'Mono', { c: 'text/secondary', w: 420 });
      const ar = row(b, { g: 8 }); btn(ar, ['Widen column', 'Secondary', null, 'sm']); btn(ar, ['Fix with Astro', 'Ghost', 'message-square', 'sm']);
    } });
}
LIST.push('loadDetail');

// ---------------- 53 Cluster Monitor ----------------
export function nodeDetail() {
  const { screen: sc } = K.stateOf(SC.cluster, '53a Cluster Monitor · Node detail');
  K.dim(sc);
  K.drawer(sc, { title: 'be-3:9060', eyebrow: 'Backend node', tile: ['amber', 'server'], icons: ['refresh-cw', 'x'], tabs: ['Overview', 'Tablets', 'Log'], active: 0, w: 460,
    footer: [['Copy host', 'Secondary', 'copy'], ['Open alert rule', 'Secondary', 'gauge']], body: (b) => {
      callout(b, 'Warning', 'Disk use is 87%, above the 85% alert rule, and grew 4 points in 7 days. Loads stop at 95%. Free space or add a node before then.');
      stats(b, [['Disk', '87%', '', 'status/warning'], ['CPU', '41%'], ['Memory', '63%'], ['Tablets', '3,912']]);
      const c = card(b, { title: 'Disk use · 7 days', desc: 'Scale from 80% to 95%. The dashed line is the 85% alert.', p: [12, 14] });
      const ch = F(c, { name: 'Disk chart', w: 400, h: 96 });
      const H = 76, lo = 80, hi = 95, yOf = (v) => Math.round(H - ((v - lo) / (hi - lo)) * H);
      for (const [v, l] of [[95, '95%'], [90, '90%'], [80, '80%']]) { R(ch, { w: 364, h: 1, x: 36, y: yOf(v), fill: v === 80 ? 'border/default' : 'border/subtle', absolute: true, name: 'Grid ' + l }); T(ch, l, 'Caption', { c: 'text/muted', x: 0, y: yOf(v) - 7, w: 30, align: 'right', absolute: true }); }
      V(ch, `M36 ${yOf(85)} L400 ${yOf(85)}`, { stroke: C['status/warning'], sw: 1, dashes: [4, 3], name: 'Alert 85%' });
      const data = [83, 83.4, 84.1, 84.6, 85.2, 86.1, 87];
      const pts = data.map((v, i) => [36 + Math.round((i * 364) / 6), yOf(v)]);
      V(ch, 'M' + pts.map((p) => p.join(' ')).join(' L'), { stroke: C['accent/lake'], sw: 1.5, name: 'Line' });
      R(ch, { type: 'ellipse', w: 7, h: 7, x: pts[6][0] - 3, y: pts[6][1] - 3, fill: 'accent/lake', absolute: true, name: 'Now' });
      ['Nov 24', 'Nov 26', 'Nov 28', 'Nov 30'].forEach((l, i) => T(ch, l, 'Caption', { c: 'text/muted', x: 36 + Math.round((i * 2 * 364) / 6) - (i === 3 ? 40 : i ? 20 : 0), y: H + 6, w: 44, align: i === 3 ? 'right' : i ? 'center' : 'left', absolute: true }));
      props(b, [['State', { badge: ['Warning', 'Disk high'] }], ['Up since', 'Nov 12, 03:10'], ['Heartbeat', '2 s ago'], ['Storage', '2.0 TB · 260 GB free']], { kw: 100 });
      section(b, 'Largest tables on this node');
      table(b, [{ l: 'Table', mono: true }, { l: 'Size', w: 84, num: true }, { l: 'Growth · 7 d', w: 96, num: true }], [
        ['events_db.events', '612 GB', '+38 GB'], ['sales_db.orders', '410 GB', '+6 GB'], ['ml_db.churn_inputs_v4', '188 GB', '+21 GB']]);
    } });
}
LIST.push('nodeDetail');

// ---------------- 54 Production Health ----------------
export function editAlertRule() {
  const { screen: sc } = K.stateOf(SC.health, '54a Production Health · Edit alert rule');
  K.dim(sc);
  K.dialog(sc, { title: 'Edit alert rule', desc: 'Backend disk usage', tile: ['amber', 'gauge'], w: 520, y: 100, footLeft: (f) => btn(f, ['Delete rule', 'Ghost', 'trash']), footer: [['Cancel', 'Ghost'], ['Save rule', 'Primary']], body: (b) => {
    field(b, 'Name', 'Backend disk usage');
    const sg = col(b, { g: 6 }); T(sg, 'Signal', 'Caption', { c: 'text/secondary' });
    const ss = F(sg, { name: 'Signal', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 10], r: 8, fill: 'bg/surface', stroke: 'border/strong' });
    T(ss, 'be.disk_used_pct', 'Mono', { W: 'fill' }); T(ss, 'per backend', 'Caption', { c: 'text/muted' }); I(ss, 'chevron-down', 'text/muted', 13);
    const cd = col(b, { g: 6 }); T(cd, 'Warn when', 'Caption', { c: 'text/secondary' });
    const cr = row(cd, { g: 6, ai: 'center' });
    set(U(cr, 'Select', { Value: 'Above' }), { width: 100 });
    focusInput(cr, '85', { w: 80, unit: '%', name: 'Threshold' });
    T(cr, 'for at least', 'Body', { c: 'text/secondary' }); set(U(cr, 'Select', { Value: '10 minutes' }), { width: 120 });
    const cv = row(b, { g: 12 });
    const sv = col(cv, { g: 6, w: 160 }); T(sv, 'Severity', 'Caption', { c: 'text/secondary' }); segmented(sv, [['Warning'], ['Critical']], 0);
    selectF(cv, 'Notify', 'OPS_ADMIN role · email');
    const pv = card(b, { g: 6, p: [10, 12], fill: 'bg/subtle', stroke: 'border/subtle' });
    const ph = row(pv, { ai: 'center', g: 8 }); I(ph, 'history', 'text/muted', 14); T(ph, 'Preview on the last 7 days', 'Body/Medium', { W: 'fill' }); T(ph, 'Now 87% on be-3', 'Caption', { c: 'status/warning' });
    T(pv, 'This rule would have warned 3 times, all for be-3:9060. The longest stretch was 2 h 10 min on Nov 29.', 'Caption', { c: 'text/muted', w: 450 });
  } });
}
LIST.push('editAlertRule');

// ---------------- 55 Migration ----------------
function migrationFrame(id, name, step) {
  const { content } = screen(`${id} Migration · ${name}`, { area: 'ops', title: 'Migration', role: 'OPS_ADMIN' });
  header(content, { title: 'Migrate databases', desc: 'Copy databases from another StarRocks cluster into this one.' });
  const b = body(content, { dir: 'h', g: 28, p: [8, 24, 24, 24] });
  const st = col(b, { w: 220, g: 4 });
  ['Source connection', 'Choose databases', 'Review and run', 'Job status'].forEach((l, i) => {
    const s = i < step ? 'done' : i === step ? 'active' : '';
    const r = F(st, { name: l, w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 10], r: 8, fill: s === 'active' ? 'bg/emphasis' : null });
    const d = F(r, { name: 'Marker', w: 20, h: 20, r: 10, dir: 'h', ai: 'center', jc: 'center', fill: s === 'done' ? 'status/success-bg' : s === 'active' ? 'action/primary' : 'bg/muted' });
    if (s === 'done') I(d, 'check', 'status/success', 12); else T(d, String(i + 1), 'Caption/Medium', { c: s === 'active' ? 'text/inverse' : 'text/muted' });
    T(r, l, s === 'active' ? 'Body/Medium' : 'Body', { c: s ? 'text/primary' : 'text/muted' });
  });
  return col(b, { g: 14 });
}
export function migrationReview() {
  const f = migrationFrame('55a', 'Review and run', 2);
  const ft = card(f, { dir: 'h', g: 12, p: [12, 14], ai: 'center' });
  U(ft, 'Icon tile', { Tone: 'slate', Size: '28', Icon: 'server' });
  const a = col(ft, { g: 0, w: 220 }); T(a, 'legacy_cluster', 'Body/Medium'); T(a, 'Source · signed in as migrator', 'Caption', { c: 'text/muted' });
  I(ft, 'arrow-left-right', 'text/muted', 16);
  U(ft, 'Icon tile', { Tone: 'lake', Size: '28', Icon: 'database' });
  const b2 = col(ft, { g: 0 }); T(b2, 'This cluster · default_catalog', 'Body/Medium'); T(b2, 'Target · runs as OPS_ADMIN', 'Caption', { c: 'text/muted' });
  section(f, 'What will be copied', { desc: '3 databases · 45 tables · 66 GB · about 40 minutes' });
  table(f, [{ l: 'Database', strong: true, mono: true }, { l: 'Tables', w: 80, num: true }, { l: 'Views', w: 70, num: true }, { l: 'Size', w: 90, num: true }, { l: 'Into', w: 190, mono: true }, { l: 'Note', w: 200 }], [
    ['sales_db', '14', '3', '42 GB', 'sales_db · new', '—'], ['finance_db', '22', '6', '18 GB', 'finance_db · new', { badge: ['Warning', '2 views skipped'] }], ['crm_db', '9', '0', '6 GB', 'crm_db · exists, empty', '—']]);
  const opt = card(f, { title: 'Options', g: 10 });
  toggleRow(opt, 'Copy views', 'Views with old syntax are skipped and listed in the job log', true);
  toggleRow(opt, 'Keep the source writable during the copy', 'Rows written after the copy starts are not included', false);
  callout(f, 'Info', 'Users, roles and data access rules are not copied. New databases are visible only to OPS_ADMIN until you grant them.');
  const fa = row(f, { g: 8, jc: 'max' }); btn(fa, ['Back', 'Ghost']); btn(fa, ['Start migration', 'Primary', 'play']);
}
export function migrationStatus() {
  const f = migrationFrame('55b', 'Job status', 3);
  const top = card(f, { g: 10, p: [14, 16] });
  const th = row(top, { ai: 'center', g: 10 });
  const tc = col(th, { g: 2 }); const tr = row(tc, { ai: 'center', g: 8 }); T(tr, 'Copying 3 databases', 'Title/Section'); U(tr, 'Badge', { Tone: 'Info', Label: 'Running' });
  T(tc, 'Started 09:02 by dwicky · 38.4 of 66 GB · about 17 minutes left', 'Caption', { c: 'text/muted' });
  btn(th, ['Download log', 'Ghost', 'download', 'sm']); btn(th, ['Cancel migration', 'Secondary', null, 'sm']);
  const bar = F(top, { name: 'Overall', w: 100, h: 6, W: 'fill', fill: 'bg/muted', r: 3 }); R(bar, { w: 520, h: 6, fill: 'accent/lake', r: 3 });
  table(f, [{ l: 'Database', strong: true, mono: true }, { l: 'Status', w: 110 }, { l: 'Progress', w: 160 }, { l: 'Copied', w: 120, num: true }, { l: 'Tables', w: 84, num: true }, { l: 'Note', w: 180 }], [
    ['finance_db', { badge: ['Success', 'Done'] }, { bar: 1, bt: '100%', barC: 'status/success' }, '18 / 18 GB', '22 / 22', { t: '2 views skipped', c: 'status/warning' }],
    ['sales_db', { badge: ['Info', 'Copying'] }, { bar: 0.48, bt: '48%' }, '20.4 / 42 GB', '6 / 14', '—'],
    ['crm_db', { badge: ['Neutral', 'Queued'] }, { bar: 0, bt: '—' }, '0 / 6 GB', '0 / 9', '—']]);
  section(f, 'Log', { right: (r) => segmented(r, [['All'], ['Warnings', 2]], 0) });
  const lg = F(f, { name: 'Log', w: 100, h: 40, W: 'fill', H: 'hug', r: 8, fill: 'bg/subtle', stroke: 'border/subtle', clipC: true, dir: 'v', p: [8, 12], g: 2 });
  for (const [t, m, c2] of [['09:02:04', 'Connected to legacy_cluster as migrator', 'text/secondary'], ['09:02:09', 'finance_db: 22 tables, 6 views found', 'text/secondary'],
    ['09:14:51', 'finance_db.v_budget_2019 skipped: uses old syntax (OUTER APPLY)', 'status/warning'], ['09:14:52', 'finance_db.v_cost_rollup skipped: uses old syntax (OUTER APPLY)', 'status/warning'],
    ['09:15:30', 'finance_db done in 13 min 21 s', 'text/secondary'], ['09:15:31', 'sales_db: copying orders (12 of 36 partitions)', 'text/secondary']]) {
    const r = row(lg, { g: 12, ai: 'center' }); T(r, t, 'Mono', { c: 'text/muted', w: 64 }); T(r, m, 'Mono', { c: c2, W: 'fill' });
  }
}
LIST.push('migrationReview', 'migrationStatus');

// ---------------- 60 AI Providers ----------------
export function addProvider() {
  const { screen: sc } = K.stateOf(SC.aiProviders, '60a AI Providers · Add provider');
  K.dim(sc);
  K.dialog(sc, { title: 'Add provider', desc: 'Connect a model provider for Astro, agents and SQL AI functions.', w: 540, y: 90, steps: ['Provider', 'Connection', 'Models'], step: 1,
    footLeft: (f) => btn(f, ['Back', 'Ghost', 'chevron-left']), footer: [['Cancel', 'Ghost'], ['Continue', 'Primary']], body: (b) => {
      const pk = card(b, { dir: 'h', g: 10, p: [10, 12], ai: 'center', fill: 'bg/subtle', stroke: 'border/subtle' });
      U(pk, 'Icon tile', { Tone: 'lake', Size: '24', Icon: 'cpu' }); const pc = col(pk, { g: 0 }); T(pc, 'Anthropic', 'Body/Medium'); T(pc, 'Claude models through the Anthropic API', 'Caption', { c: 'text/muted' }); btn(pk, ['Change', 'Ghost', null, 'sm']);
      field(b, 'Name', 'anthropic_backup');
      const kc = col(b, { g: 6 }); T(kc, 'API key', 'Caption', { c: 'text/secondary' });
      focusInput(kc, '••••••••••••••••••••••••••••••••', { mono: true, icon: 'lock', name: 'API key' });
      const kn = row(kc, { ai: 'center', g: 6 }); T(kn, 'Stored encrypted when you save. Nobody can read it back, including you.', 'Caption', { c: 'text/muted' });
      selectF(b, 'Endpoint', 'Anthropic default');
      const tr = row(b, { ai: 'center', g: 8 }); btn(tr, ['Test connection', 'Secondary', 'plug', 'sm']);
      const ok = row(tr, { ai: 'center', g: 6, W: 'fill' }); I(ok, 'circle-check', 'status/success', 14); T(ok, 'Connected in 412 ms · 3 models available', 'Caption', { c: 'text/secondary' });
    } });
}
export function sqlAiFunctions() {
  const { content } = screen('60b AI Providers · SQL AI functions', { area: 'admin', title: 'AI Providers', role: 'ACCOUNTADMIN' });
  header(content, { title: 'AI Providers', desc: 'Model providers, keys and the default assistant model.', actions: [['Add provider', 'Primary', 'plus']], tabs: [['Providers', 3], ['SQL AI functions', 8]], active: 1 });
  const b = body(content, { p: [16, 24] });
  callout(b, 'Info', "Call these inside SQL, for example SELECT ai_classify(review, ['refund', 'delivery']) FROM reviews. They run as the caller's role, and each call counts in AI Monitoring.");
  toolbar(b, { search: 'Search functions', seg: [['All', 8], ['On', 7], ['Off', 1]] });
  const m = (p, v) => ({ t: v, sub: p, mono: false });
  table(b, [{ l: 'Function', strong: true, mono: true }, { l: 'What it does' }, { l: 'Model', w: 220 }, { l: 'Calls · 7 d', w: 100, num: true }, { l: 'Enabled', w: 80 }, { l: '', w: 44 }], [
    ['ai_complete', 'Answers a prompt with text', m('anthropic_main', 'claude-haiku-5-5'), '4,120', { sw: true }, { menu: true }],
    ['ai_classify', 'Picks one label from a list', m('anthropic_main', 'claude-haiku-5-5'), '2,804', { sw: true }, { menu: true }],
    ['ai_extract', 'Pulls named fields out of text', m('anthropic_main', 'claude-sonnet-5-5'), '611', { sw: true }, { menu: true }],
    ['ai_summarize', 'Shortens text to a summary', m('anthropic_main', 'claude-haiku-5-5'), '388', { sw: true }, { menu: true }],
    ['ai_sentiment', 'Scores text from −1 to 1', m('anthropic_main', 'claude-haiku-5-5'), '1,045', { sw: true }, { menu: true }],
    ['ai_translate', 'Translates text', m('anthropic_main', 'claude-haiku-5-5'), '96', { sw: true }, { menu: true }],
    ['ai_embed', 'Turns text into a vector', m('openai_compat_local', 'embed-v3'), '1,320', { sw: true }, { menu: true }],
    ['ai_similarity', 'Compares two texts by meaning', { t: 'Not set', c: 'text/muted' }, '—', { sw: false }, { menu: true }]], { rowH: 40 });
}
export function modelSelect() {
  const { screen: sc } = K.stateOf(SC.aiProviders, '60c AI Providers · Model list');
  K.focusRing(sc, 270, 228, 481, 28, 8);
  K.popMenu(sc, { name: 'Model list', x: 270, y: 260, w: 360, head: (m) => K.menuSearch(m, 'Search models'),
    items: [['#', 'anthropic_main'], ['claude-sonnet-5-5', 'cpu', 'Default', { check: true }], ['claude-haiku-5-5', 'cpu', 'Fast', { hover: true }], ['claude-opus-5-5', 'cpu', 'Turned off', { muted: true }],
      '-', ['#', 'openai_compat_local'], ['embed-v3', 'cpu', 'Embeddings only', { muted: true }], '-', ['#', 'openai_legacy · provider off'], ['gpt-legacy', 'cpu', null, { muted: true }]] });
}
export function providerDetail() {
  const { screen: sc } = K.stateOf(SC.aiProviders, '60d AI Providers · Provider key');
  K.dim(sc);
  K.drawer(sc, { title: 'anthropic_main', eyebrow: 'Anthropic · active', tile: ['lake', 'cpu'], icons: ['ellipsis', 'x'], tabs: ['Settings', ['Models', 3], 'Usage'], active: 0, w: 440,
    footLeft: (f) => btn(f, ['Turn off', 'Ghost']), footer: [['Save', 'Primary']], body: (b) => {
      field(b, 'Name', 'anthropic_main');
      const kc = card(b, { g: 8, p: [12, 14] });
      const kh = row(kc, { ai: 'center', g: 8 }); T(kh, 'API key', 'Body/Medium', { W: 'fill' }); U(kh, 'Badge', { Tone: 'Success', Label: 'Stored' });
      const km = F(kc, { name: 'Masked key', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 8, fill: 'bg/muted' });
      I(km, 'lock', 'text/muted', 13); T(km, '••••••••••••••••', 'Mono', { c: 'text/muted', W: 'fill' });
      T(kc, 'Added by dwicky on Nov 12. The key is encrypted and cannot be shown or copied.', 'Caption', { c: 'text/muted', w: 360 });
      btn(kc, ['Replace key', 'Secondary', 'key-round', 'sm']);
      selectF(b, 'Endpoint', 'Anthropic default');
      toggleRow(b, 'Agents can use this provider', 'Astro can always use the default provider', true);
      toggleRow(b, 'SQL AI functions can use this provider', null, true);
      divider(b);
      props(b, [['Calls · 7 d', '8,412'], ['Errors', '0.1% · last at 06:14'], ['p50 latency', '1.9 s']], { kw: 110 });
    } });
}
LIST.push('addProvider', 'sqlAiFunctions', 'modelSelect', 'providerDetail');

// ---------------- 61 Admin Settings ----------------
export function adminSession() {
  const { content } = screen('61a Admin Settings · Session', { area: 'admin', title: 'Admin Settings', role: 'ACCOUNTADMIN' });
  header(content, { title: 'Admin Settings', desc: 'Engine variables for your session or for everyone.', tabs: ['Session', 'Global'], active: 0 });
  const b = body(content, { p: [16, 24] });
  callout(b, 'Info', 'Session values apply only to you, until you sign out. They override the global value.');
  toolbar(b, { search: 'Search variables', searchW: 300, seg: [['All', 312], ['Set for this session', 2]] });
  table(b, [{ l: 'Variable', strong: true, mono: true }, { l: 'This session', w: 200, mono: true }, { l: 'Global', w: 200, mono: true }, { l: '', w: 160 }, { l: '', w: 56 }], [
    ['query_timeout', '1800', { t: '600', c: 'text/muted' }, { badge: ['Info', 'Session only'] }, { menu: true }], ['exec_mem_limit', '8G', { t: '2G', c: 'text/muted' }, { badge: ['Info', 'Session only'] }, { menu: true }],
    ['enable_spill', 'true', { t: 'true', c: 'text/muted' }, '', { menu: true }], ['pipeline_dop', '0', { t: '0', c: 'text/muted' }, '', { menu: true }],
    ['sql_mode', 'ONLY_FULL_GROUP_BY', { t: 'ONLY_FULL_GROUP_BY', c: 'text/muted' }, '', { menu: true }]], { footer: 'Showing 1–5 of 312' });
}
export function editVariable() {
  const { screen: sc } = K.stateOf(SC.adminSettings, '61b Admin Settings · Edit variable');
  K.dim(sc);
  K.dialog(sc, { title: 'Edit query_timeout', desc: 'Seconds before a query is stopped. Default 300.', tile: ['slate', 'sliders-horizontal'], w: 480, y: 150, footLeft: (f) => btn(f, ['Reset to default', 'Ghost', 'rotate-ccw']), footer: [['Cancel', 'Ghost'], ['Save for everyone', 'Primary']], body: (b) => {
    const vc = col(b, { g: 6 }); T(vc, 'Value', 'Caption', { c: 'text/secondary' });
    focusInput(vc, '600', { mono: true, unit: 'seconds', name: 'Value' });
    const sc2 = col(b, { g: 6 }); T(sc2, 'Apply to', 'Caption', { c: 'text/secondary' });
    const opt = (sel, t, d) => { const o = F(sc2, { name: t, w: 100, h: 44, W: 'fill', H: 'hug', dir: 'h', g: 10, p: [8, 12], r: 10, stroke: sel ? 'accent/lake' : 'border/default', sw: sel ? 1.5 : 1, fill: sel ? 'bg/selected' : null });
      U(o, 'Radio', { Selected: sel ? 'On' : 'Off' }); const c2 = col(o, { g: 0 }); T(c2, t, 'Body/Medium'); T(c2, d, 'Caption', { c: 'text/muted' }); };
    opt(false, 'My session', 'Only you, until you sign out');
    opt(true, 'Everyone', 'New sessions for every user. Open sessions keep their value.');
    callout(b, 'Warning', 'One heavy query can now hold resources for 10 minutes. The change is recorded in Audit as you, ACCOUNTADMIN.');
  } });
}
LIST.push('adminSession', 'editVariable');

// ---------------- 62 Profile ----------------
function profileSecurity(name) {
  const { content } = screen(name, { area: 'profile', title: 'Profile', crumbs: ['LakeSpace', 'Profile'] });
  header(content, { title: 'Profile', desc: 'Your details and preferences.', tabs: ['Details', 'Security'], active: 1 });
  const b = body(content, { p: [16, 24, 24, 24] });
  const c = card(b, { w: 640, g: 12, p: [16, 20], title: 'Password', desc: 'Checked by the database when you sign in.' });
  const pr = row(c, { ai: 'center', g: 8 }); I(pr, 'key-round', 'text/muted', 14); T(pr, 'Last changed 41 days ago', 'Body', { W: 'fill' }); btn(pr, ['Change password', 'Secondary', null, 'sm']);
  const s = card(b, { w: 640, g: 4, p: [16, 20], title: 'Signed-in sessions', desc: 'Signing out ends the session and clears its saved password.', right: (h) => btn(h, ['Sign out of other sessions', 'Secondary', 'log-out', 'sm']) });
  for (const [ic, d, m, cur] of [['laptop', 'Chrome on macOS', 'Jakarta · active now · role ANALYST', true], ['monitor', 'Edge on Windows', 'Jakarta · 3 h ago · role FINANCE', false], ['square-terminal', 'MySQL client · DBeaver', '10.4.2.18 · yesterday · role ANALYST', false]]) {
    const r = F(s, { name: d, w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 10, stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
    I(r, ic, 'text/muted', 16); const rc = col(r, { g: 0 }); T(rc, d, 'Body/Medium'); T(rc, m, 'Caption', { c: 'text/muted' });
    if (cur) U(r, 'Badge', { Tone: 'Success', Label: 'This device' }); else btn(r, ['Sign out', 'Ghost', null, 'sm']);
  }
  return K.lastScreen();
}
export function changePassword() {
  const { screen: sc } = profileSecurity('62a Profile · Change password');
  K.dim(sc);
  K.dialog(sc, { title: 'Change password', desc: 'You stay signed in here. Other sessions must sign in again.', tile: ['lake', 'key-round'], w: 460, y: 140, footer: [['Cancel', 'Ghost'], ['Change password', 'Primary']], body: (b) => {
    field(b, 'Current password', '••••••••••••');
    field(b, 'New password', '••••••••••••••');
    field(b, 'Confirm new password', '••••••••••••••');
    const h = col(b, { g: 4 });
    for (const [ok, t] of [[true, 'At least 12 characters'], [true, 'Includes a number'], [false, 'Different from your last 3 passwords']]) {
      const r = row(h, { ai: 'center', g: 6 }); I(r, ok ? 'circle-check' : 'circle', ok ? 'status/success' : 'text/muted', 13); T(r, t, 'Caption', { c: ok ? 'text/secondary' : 'text/muted' });
    }
  } });
}
export function signOutOthers() {
  const { screen: sc } = profileSecurity('62b Profile · Sign out of other sessions');
  K.dim(sc);
  K.dialog(sc, { title: 'Sign out of 2 other sessions?', desc: 'Edge on Windows and DBeaver will be signed out.', tile: ['amber', 'log-out'], w: 440, y: 200, footer: [['Cancel', 'Ghost'], ['Sign out others', 'Primary']], body: (b) => {
    T(b, 'Queries running from those sessions are stopped. You stay signed in here.', 'Body', { c: 'text/secondary', w: 400 });
  } });
}
LIST.push('changePassword', 'signOutOthers');
