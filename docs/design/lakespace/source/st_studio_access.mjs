// State screens for Studio (30–32) and Access (40–45). Each export in LIST draws one 1440x900 screen.
import { F, T, R, I, U, set, C } from './lib.mjs';
import * as K from './kit.mjs';
import * as SC from './screens.mjs';

export const LIST = [];
const { row, col, spacer, card, btn, iconBtn, table, props, selectF, toggleRow, callout, segmented, toolbar, body, header, section, metrics, legend, lineChart, panelHeader, divider } = K;

// ---------------- local helpers ----------------
/** Floating panel for pickers and filter popovers. */
function popover(sc, o) { return K.floating(sc, { name: o.name || 'Popover', w: o.w || 260, x: o.x, y: o.y, p: 0, g: 0, r: 10 }); }
/** Checkbox row used in pickers. */
function checkRow(p, label, on, o = {}) {
  const r = F(p, { name: label, w: 100, h: o.h || 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6, fill: o.hover ? 'bg/muted' : null });
  U(r, 'Checkbox', { Checked: on === 'mixed' ? 'Mixed' : on ? 'On' : 'Off' });
  if (o.av) U(r, 'Avatar', { Size: '20', Tone: o.av[1], Initials: o.av[0] });
  if (o.icon) I(r, o.icon, 'text/muted', 14);
  const c = F(r, { name: 'Text', w: 100, h: 16, W: 'fill', H: 'hug', dir: 'v' });
  T(c, label, o.mono ? 'Mono' : 'Body', { W: 'fill', trunc: true }); if (o.sub) T(c, o.sub, 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
  if (o.right) T(r, o.right, 'Caption', { c: 'text/muted', tnum: true });
  return r;
}
/** Footer of a popover: ghost left, primary right. */
function popFoot(p, left, right) {
  const f = F(p, { name: 'Footer', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  if (left) btn(f, [left, 'Ghost', null, 'sm']); spacer(f); btn(f, [right, 'Primary', null, 'sm']);
  return f;
}
/** Selectable option card with a radio. */
function optionCard(p, sel, title, desc) {
  const c = F(p, { name: title, w: 100, h: 48, W: 'fill', H: 'hug', dir: 'h', g: 10, p: [10, 12], r: 10, stroke: sel ? 'accent/lake' : 'border/default', sw: sel ? 1.5 : 1, fill: sel ? 'bg/selected' : null });
  U(c, 'Radio', { Selected: sel ? 'On' : 'Off' });
  const t = F(c, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v' }); T(t, title, 'Body/Medium'); T(t, desc, 'Caption', { c: 'text/muted', W: 'fill' });
  return c;
}
/** Label + Input component. */
function inputF(p, label, value, o = {}) {
  const c = F(p, { name: label, w: o.w || 100, h: 48, W: o.w ? 'fixed' : 'fill', H: 'hug', dir: 'v', g: 6 });
  const lr = F(c, { name: 'Label', w: 100, h: 16, W: 'fill', dir: 'h', ai: 'center' }); T(lr, label, 'Caption', { c: 'text/secondary', W: 'fill' }); if (o.hint) T(lr, o.hint, 'Caption', { c: 'text/muted' });
  const st = o.state || 'Default';
  const ctl = F(c, { name: 'Control', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 8, fill: 'bg/surface', stroke: st === 'Focus' ? 'accent/lake' : st === 'Error' ? 'status/danger' : 'border/strong',
    effects: st === 'Focus' ? [{ type: 'dropShadow', color: '#1A66CC2E', offset: [0, 0], radius: 0, spread: 3 }] : undefined });
  if (o.icon) I(ctl, o.icon, 'text/muted', 13);
  T(ctl, value, o.mono ? 'Mono' : 'Body', { W: 'fill', trunc: true });
  if (o.help) T(c, o.help, 'Caption', { c: o.state === 'Error' ? 'status/danger' : 'text/muted', W: 'fill' });
  return c;
}
/** Read-only Mono block (SQL or expression). */
function monoBlock(p, lines, o = {}) {
  const b = F(p, { name: o.name || 'Preview', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 2, p: [8, 10], r: 8, fill: 'bg/subtle', stroke: 'border/default' });
  if (o.label) T(b, o.label, 'Caption', { c: 'text/muted' });
  for (const l of lines) T(b, l, 'Mono', { c: 'text/primary', W: 'fill' });
  return b;
}
/** Icon + caption note. */
function note(p, icon, text, c = 'text/muted') { const r = F(p, { name: 'Note', w: 100, h: 16, W: 'fill', H: 'hug', dir: 'h', g: 6, ai: 'center' }); I(r, icon, c, 13); T(r, text, 'Caption', { c: 'text/muted', W: 'fill' }); return r; }

// ---------------- Studio sidebar (copy of s2 studioSide) ----------------
const studioSide = (active) => (s) => {
  const sb = F(s, { name: 'Studio sidebar', w: 248, h: 100, H: 'fill', dir: 'v', g: 2, p: [14, 10], stroke: 'border/default', strokeSides: [0, 1, 0, 0] });
  const w = F(sb, { name: 'New chat', w: 100, h: 36, W: 'fill', dir: 'v', p: [0, 0, 8, 0] }); set(U(w, 'Button', { Kind: 'Secondary', Size: 'md', Label: 'New chat', Icon: 'plus' }), { sizingH: 'fill' });
  for (const [l, i] of [['Chat', 'message-square'], ['News', 'inbox'], ['Dashboards', 'layout-dashboard']]) set(U(sb, 'Nav item', { State: l === active ? 'Active' : 'Default', Label: l, Icon: i }), { sizingH: 'fill' });
  F(sb, { name: 'gap', w: 4, h: 12 }); T(sb, 'Today', 'Caption', { c: 'text/muted', name: 'Section label' }); F(sb, { name: 'gap', w: 4, h: 4 });
  const item = (t, a) => { const r = F(sb, { name: t, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [0, 10], r: 8, fill: a ? 'bg/emphasis' : null }); T(r, t, a ? 'Body/Medium' : 'Body', { c: a ? 'text/primary' : 'text/secondary', W: 'fill', trunc: true }); };
  item('Revenue by region Q3', active === 'Chat'); item('Why did refunds spike?'); item('Top accounts at risk');
  F(sb, { name: 'gap', w: 4, h: 12 }); T(sb, 'Previous 7 days', 'Caption', { c: 'text/muted', name: 'Section label' }); F(sb, { name: 'gap', w: 4, h: 4 });
  for (const t of ['Margin by plan', 'Forecast next quarter', 'Store sales anomalies', 'Inventory below 2 weeks']) item(t);
};

// ================= 30 Chat =================
/** 30a: agent picker from the composer. */
export function chatAgentPicker() {
  const { screen: sc } = K.stateOf(SC.studioChat, '30a Studio · Chat · Agent picker');
  K.focusRing(sc, 609, 812, 118, 26);
  const m = popover(sc, { name: 'Agent picker', x: 594, y: 470, w: 320 });
  K.menuSearch(m, 'Search agents');
  const l = F(m, { name: 'Agents', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1, p: 4 });
  K.menuList(l, [['#', 'Your agents']]);
  for (const [n, d, st] of [['Revenue Analyst', 'Revenue, orders and growth', 'Hover'], ['Support Insights', 'Tickets, refunds and CSAT', 'Default'], ['Churn Watch', 'Accounts at risk and why', 'Default']])
    set(U(l, 'Menu item / described', { State: st, Label: n, Description: d, Icon: 'message-square', 'Show key': false }), { sizingH: 'fill' });
  K.menuList(l, [['#', 'Shared with your roles'], ['Finance Close', 'message-square', 'FINANCE'], ['Supply Planner', 'message-square', 'ANALYST']]);
  const f = F(m, { name: 'Footer', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 12], stroke: 'border/default', strokeSides: [1, 0, 0, 0], fill: 'bg/subtle' });
  I(f, 'info', 'text/muted', 13); T(f, 'Answers use the data your active role can read.', 'Caption', { c: 'text/muted', W: 'fill' });
}

/** 30b: attach data menu from the paperclip. */
export function chatAttach() {
  const { screen: sc } = K.stateOf(SC.studioChat, '30b Studio · Chat · Attach data');
  K.focusRing(sc, 733, 814, 22, 22, 6);
  K.popMenu(sc, { name: 'Attach menu', x: 733, y: 540, w: 260, items: [
    ['#', 'Add to this question'], ['Table or view', 'table'], ['Semantic view', 'layers'], ['Saved query', 'file-code'], ['Dashboard', 'layout-dashboard'], ['File from a stage', 'folder-open', '@'], '-',
    ['Upload a file', 'upload'],
  ], foot: (m) => { const f = F(m, { name: 'Hint', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [0, 8] }); T(f, 'CSV, Parquet or JSON up to 200 MB', 'Caption', { c: 'text/muted' }); } });
}

/** 30c: thread menu (right-click or ⋯ on a sidebar thread). */
export function chatThreadMenu() {
  const { screen: sc } = K.stateOf(SC.studioChat, '30c Studio · Chat · Thread menu');
  K.focusRing(sc, 239, 225, 227, 28);
  K.popMenu(sc, { name: 'Thread menu', x: 430, y: 256, w: 220, items: [
    ['Rename', 'pencil', 'F2'], ['Pin to top', 'pin'], ['Copy link', 'link'], ['Add answer to dashboard', 'layout-dashboard'], ['Export as PDF', 'download'], '-', ['Delete thread', 'trash', null, { danger: true }],
  ] });
}

/** 30d: the agent asks before a tool that changes something. Nothing runs until you answer. */
export function chatConsent() {
  const { content } = K.screen('30d Studio · Chat · Tool consent', { area: 'studio', title: 'Studio', crumbs: ['Studio', 'Revenue by region Q3'], customSidebar: studioSide('Chat') });
  const t = F(content, { name: 'Transcript', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', p: [28, 0], g: 18, clipC: true });
  const lane = (n) => F(t, { name: n, w: 720, h: 40, H: 'hug', dir: 'v', g: 12 });
  const q = lane('User turn'); const qr = row(q, { jc: 'max' }); const qb = F(qr, { name: 'Bubble', w: 100, h: 36, W: 'hug', H: 'hug', fill: 'bg/muted', r: 14, p: [9, 14] });
  T(qb, 'Send me this table every Monday morning.', 'Body');
  const a = lane('Agent turn');
  const hd = row(a, { ai: 'center', g: 8 }); U(hd, 'Icon tile', { Tone: 'lake', Size: '24', Icon: 'message-square' }); T(hd, 'Revenue Analyst', 'Body/Medium'); T(hd, 'as ANALYST', 'Caption', { c: 'text/muted' });
  T(a, 'I can set up a weekly task that runs this query and emails you the result. Creating a task changes your workspace, so I need your OK first.', 'Body', { w: 720 });
  const cc = card(a, { g: 12, p: [14, 16], stroke: 'accent/lake' });
  const ch = row(cc, { ai: 'center', g: 10 }); U(ch, 'Icon tile', { Tone: 'amber', Size: '28', Icon: 'shield-check' });
  const ct = col(ch, { g: 0 }); T(ct, 'Allow Revenue Analyst to create a task?', 'Title/Section'); T(ct, 'Tool: Create task · runs as ANALYST', 'Caption', { c: 'text/muted' });
  U(ch, 'Badge', { Tone: 'Warning', Label: 'Waiting for you' });
  props(cc, [['Task name', 'weekly_q3_revenue'], ['Schedule', 'Mondays at 08:00'], ['Runs', 'The query from this answer, 3 rows'], ['Sends', 'Email to you, CSV attached'], ['Changes', 'Adds 1 task in Tasks. Nothing else.']], { kw: 110, mono: ['Task name'] });
  monoBlock(cc, ['SELECT r.region_name, SUM(o.amount) AS revenue …', "WHERE o.order_date >= DATE_TRUNC('quarter', CURRENT_DATE)"], { label: 'Query' });
  const ca = row(cc, { ai: 'center', g: 8 });
  btn(ca, ['Allow once', 'Primary', 'check', 'sm']); btn(ca, ['Always allow for this agent', 'Secondary', null, 'sm']); spacer(ca); btn(ca, ['Deny', 'Ghost', null, 'sm']);
  note(cc, 'info', 'You can change what this agent may do in Agents · Tools.');
  const cw = F(content, { name: 'Composer wrap', w: 100, h: 120, W: 'fill', dir: 'v', ai: 'center', p: [0, 0, 16, 0], g: 8 });
  const box = F(cw, { name: 'Composer', w: 720, h: 88, dir: 'v', g: 10, p: [12, 10, 10, 14], r: 14, stroke: 'border/default', fill: 'bg/subtle' });
  T(box, 'Answer the request above to continue', 'Body', { c: 'text/muted' });
  const br = row(box, { ai: 'center', g: 6 });
  const ag = F(br, { name: 'Agent picker', w: 100, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, fill: 'bg/muted' }); T(ag, 'Revenue Analyst', 'Caption'); I(ag, 'chevron-down', 'text/muted', 12);
  iconBtn(br, 'paperclip', 'Ghost', 'sm'); spacer(br); U(br, 'Icon button', { Kind: 'Secondary', Size: 'sm', Icon: 'send' });
  T(cw, 'Agents can make mistakes. Check important numbers.', 'Caption', { c: 'text/muted' });
}

// ================= 31 News =================
/** 31a: Monitor alerts dialog. */
export function newsMonitor() {
  const { screen: sc } = K.stateOf(SC.studioNews, '31a Studio · News · Monitor alerts');
  K.focusRing(sc, 1291, 75, 120, 28);
  K.dim(sc);
  K.dialog(sc, { title: 'Monitor alerts', desc: 'News checks these numbers overnight. Alerts also appear in Notifications.', w: 640, y: 96, tile: ['lake', 'bell'],
    footLeft: (f) => btn(f, ['Add alert', 'Ghost', 'plus', 'sm']), footer: [['Cancel', 'Ghost'], ['Save', 'Primary']], body: (b) => {
      table(b, [{ l: 'Watched number', strong: true }, { l: 'Alert when', w: 190 }, { l: 'Desk', w: 84 }, { l: 'On', w: 52 }, { l: '', w: 44 }], [
        [{ t: 'Refunds · Europe', sub: 'sales_analytics.refund_amount' }, 'Up 25% day over day', 'Sales', { sw: true }, { menu: true }],
        [{ t: 'Churn · Starter plan', sub: 'customer_health.churn_rate' }, 'Above 4% for 2 weeks', 'Customer', { sw: true }, { menu: true }],
        [{ t: 'Net revenue vs plan', sub: 'sales_analytics.net_revenue' }, 'Below plan by 5%', 'Finance', { sw: true }, { menu: true }],
        [{ t: 'Stock cover', sub: 'supply.stock_weeks' }, 'Under 2 weeks', 'Supply', { sw: false }, { menu: true }]], { rowH: 44 });
      const r = row(b, { g: 12 }); selectF(r, 'Send alerts to', 'Notifications and email'); selectF(r, 'Quiet hours', '20:00 – 07:00');
      note(b, 'shield-check', 'Alerts are checked as your role, so you only hear about data you can see.');
    } });
}

/** 31b: story menu (⋯ or right-click on a story card). */
export function newsStoryMenu() {
  const { screen: sc } = K.stateOf(SC.studioNews, '31b Studio · News · Story menu');
  K.focusRing(sc, 497, 473, 598, 58, 12);
  K.popMenu(sc, { name: 'Story menu', x: 855, y: 538, w: 240, items: [
    ['Open story', 'external-link'], ['Investigate with Astro', 'message-square'], ['Add chart to dashboard', 'layout-dashboard'], '-',
    ['Mute this rule for 7 days', 'bell'], ['Not useful', 'arrow-down'], ['Copy link', 'link'],
  ] });
}

// ================= 32 Dashboard editor =================
/** Copy of the s2 dashboard editor so the inspector can open on another tab. */
function dashEditor(name, tab, inspectorBody) {
  const { content, inspector } = K.screen(name, { area: 'studio', title: 'Studio', crumbs: ['Studio', 'Dashboards', 'Regional sales'], customSidebar: studioSide('Dashboards'), inspector: true, inspectorW: 300 });
  const tb = F(content, { name: 'Editor bar', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 16], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  const tc = col(tb, { g: 0 }); const t1 = row(tc, { ai: 'center', g: 8 }); T(t1, 'Regional sales', 'Body/Medium'); U(t1, 'Badge', { Tone: 'Warning', Label: 'Unpublished changes' }); T(tc, 'Visible to role SALES_READ', 'Caption', { c: 'text/muted' });
  for (const [l, i] of [['Chart', 'chart-column'], ['Number', 'hash'], ['Table', 'table'], ['Filter', 'funnel']]) btn(tb, [l, 'Ghost', i, 'sm']);
  btn(tb, ['Publish', 'Primary', 'check', 'sm']);
  const cv = F(content, { name: 'Canvas', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: 16, fill: 'bg/subtle', clipC: true });
  const fr = row(cv, { g: 8, ai: 'center' }); U(fr, 'Filter chip / applied', { Key: 'Quarter', Value: 'Q3 2026' }); U(fr, 'Filter chip / applied', { Key: 'Region', Value: 'All' }); U(fr, 'Filter chip', { Label: 'Plan', Icon: 'plus' });
  metrics(cv, [['Net revenue', '$14.4M', '+11.2%', 'vs Q2', ['lake', 'dollar-sign']], ['Orders', '57,730', '+6.8%', 'vs Q2', ['green', 'box']], ['Refund rate', '3.1%', '+0.4 pt', 'vs Q2', ['rose', 'rotate-ccw'], 'down']]);
  const rr = row(cv, { g: 12 });
  const c1 = card(rr, { title: 'Net revenue by month', stroke: 'accent/lake', right: (r) => legend(r, [['2026', C['chart/1']], ['2025', C['chart/7']]]) });
  lineChart(c1, [{ data: [2.8, 2.9, 3.0, 3.1, 3.3, 3.2, 3.6, 3.7, 3.9], color: C['chart/7'] }, { data: [3.1, 3.4, 3.3, 3.8, 4.0, 4.2, 4.6, 4.5, 5.1], color: C['chart/1'] }], { w: 300, h: 150, labels: ['Jan', 'Apr', 'Jul', 'Sep'] });
  const c2 = card(rr, { title: 'Share by region', w: 210 });
  for (const [n, v, cc] of [['North America', 33, 'chart/1'], ['Europe', 27, 'chart/2'], ['Asia Pacific', 22, 'chart/3'], ['Latin America', 9, 'chart/4'], ['Other', 9, 'chart/7']]) {
    const r = row(c2, { ai: 'center', g: 8 }); R(r, { w: 8, h: 8, r: 2, fill: cc }); T(r, n, 'Body', { W: 'fill' }); T(r, `${v}%`, 'Body', { tnum: true });
  }
  panelHeader(inspector, 'Net revenue by month', { eyebrow: 'Line chart', tile: ['lake', 'chart-line'], tabs: ['Data', 'Style'], active: tab });
  inspectorBody(col(inspector, { p: 16, g: 14 }));
}
/** 32a: inspector Style tab. */
export function dashStyle() {
  dashEditor('32a Studio · Dashboard · Style tab', 1, (ib) => {
    inputF(ib, 'Title', 'Net revenue by month'); toggleRow(ib, 'Show title', null, true);
    const pc = col(ib, { g: 6 }); T(pc, 'Series colours', 'Caption', { c: 'text/secondary' });
    for (const [n, cc] of [['2026', 'chart/1'], ['2025', 'chart/7']]) {
      const r = F(pc, { name: n, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 8, stroke: 'border/strong' });
      R(r, { w: 14, h: 14, r: 4, fill: cc }); T(r, n, 'Body', { W: 'fill' }); I(r, 'chevron-down', 'text/muted', 13);
    }
    const lw = col(ib, { g: 6 }); T(lw, 'Line width', 'Caption', { c: 'text/secondary' }); segmented(lw, [['Thin'], ['Regular'], ['Bold']], 1);
    const lg = col(ib, { g: 6 }); T(lg, 'Legend', 'Caption', { c: 'text/secondary' }); segmented(lg, [['Top'], ['Right'], ['Hidden']], 0);
    selectF(ib, 'Number format', '$ millions, 1 decimal');
    toggleRow(ib, 'Gridlines', null, true); toggleRow(ib, 'Start Y axis at zero', null, false);
  });
}
/** 32b: add chart menu from Chart in the editor bar. */
export function dashAddWidget() {
  const { screen: sc } = K.stateOf(SC.dataviz, '32b Studio · Dashboard · Add chart menu');
  K.focusRing(sc, 757, 68, 63, 22, 6);
  K.popMenu(sc, { name: 'Add chart menu', x: 757, y: 98, w: 248, items: [
    ['#', 'Chart type'], ['Line', 'chart-line'], ['Column', 'chart-column'], ['Bar', 'chart-bar'], ['Area', 'chart-area'], ['Pie', 'chart-pie'], ['Scatter', 'chart-scatter'], '-',
    ['#', 'Start from'], ['A saved query', 'file-code'], ['A semantic view', 'layers'], ['A Studio answer', 'message-square'],
  ] });
}
/** 32c: filter chip popover with value checkboxes. */
export function dashFilter() {
  const { screen: sc } = K.stateOf(SC.dataviz, '32c Studio · Dashboard · Filter values');
  K.focusRing(sc, 619, 121, 82, 22, 6);
  const m = popover(sc, { name: 'Region filter', x: 619, y: 148, w: 260 });
  const h = F(m, { name: 'Head', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 10] }); T(h, 'Region', 'Body/Medium', { W: 'fill' }); segmented(h, [['Is'], ['Is not']], 0);
  K.menuSearch(m, 'Search values');
  const l = F(m, { name: 'Values', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 0, p: 4 });
  checkRow(l, 'Select all', 'mixed', { right: '6' });
  for (const [v, n, on] of [['North America', '18,204', true], ['Europe', '15,880', true], ['Asia Pacific', '12,310', true], ['Latin America', '6,022', false], ['Middle East', '3,118', false], ['Africa', '2,196', false]]) checkRow(l, v, on, { right: n, hover: v === 'Latin America' });
  popFoot(m, 'Clear', 'Apply');
}
/** 32d: publish dialog. Dashboards follow roles; viewers' data rules still apply. */
export function dashPublish() {
  const { screen: sc } = K.stateOf(SC.dataviz, '32d Studio · Dashboard · Publish');
  K.focusRing(sc, 1043, 68, 72, 22, 6);
  K.dim(sc);
  K.dialog(sc, { title: 'Publish Regional sales', desc: 'Dashboards follow roles. Choose which roles can open it.', w: 520, y: 96, tile: ['lake', 'layout-dashboard'],
    footer: [['Cancel', 'Ghost'], ['Publish', 'Primary', 'check']], body: (b) => {
      const l = col(b, { g: 6 }); T(l, 'Roles that can open it', 'Caption', { c: 'text/secondary' });
      const box = F(l, { name: 'Roles', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', p: 4 });
      checkRow(box, 'SALES_READ', true, { icon: 'user-cog', sub: '31 members · published now', mono: true, h: 40 });
      checkRow(box, 'ANALYST', true, { icon: 'user-cog', sub: '24 members · new', mono: true, h: 40 });
      checkRow(box, 'FINANCE', false, { icon: 'user-cog', sub: '6 members', mono: true, h: 40 });
      checkRow(box, 'SALES_EU', false, { icon: 'user-cog', sub: '0 members', mono: true, h: 40 });
      callout(b, 'Info', 'Each viewer sees only the rows and columns their role allows. ANALYST sees email masked.');
      const ch = col(b, { g: 6 }); T(ch, 'What changes', 'Caption', { c: 'text/secondary' });
      for (const [i, t] of [['plus', 'Adds ANALYST as a viewer role'], ['pencil', 'Updates 1 chart: Net revenue by month'], ['funnel', 'Adds the Plan filter']]) note(ch, i, t, 'text/secondary');
    } });
}

// ================= 40 Users =================
/** 40a: create user drawer. */
export function usersCreate() {
  const { screen: sc } = K.stateOf(SC.users, '40a Users · Create user');
  K.dim(sc);
  K.drawer(sc, { title: 'Create user', eyebrow: 'Users', tile: ['lake', 'user-plus'], w: 440, footer: [['Cancel', 'Ghost'], ['Create user', 'Primary']], body: (b) => {
    const n = row(b, { g: 12 }); inputF(n, 'Login name', 'nina.okafor', { help: 'Lowercase, used to sign in', mono: true }); inputF(n, 'Display name', 'Nina Okafor');
    const p = row(b, { g: 12 }); inputF(p, 'Password', '••••••••••••'); inputF(p, 'Confirm', '••••••••••', { state: 'Error', help: 'Does not match' });
    toggleRow(b, 'Ask for a new password at first sign-in', null, true);
    divider(b);
    selectF(b, 'Default role', 'ANALYST');
    const o = col(b, { g: 6 }); T(o, 'Other roles', 'Caption', { c: 'text/secondary' });
    const tg = F(o, { name: 'Roles', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, stroke: 'border/strong', fill: 'bg/surface' });
    U(tg, 'Tag', { Label: 'SALES_READ' }); U(tg, 'Tag', { Label: 'SALES_EU' }); T(tg, 'Add a role', 'Body', { c: 'text/muted', W: 'fill' }); I(tg, 'chevron-down', 'text/muted', 13);
    T(o, 'Only the default role is active at sign-in.', 'Caption', { c: 'text/muted' });
    toggleRow(b, 'Studio News', 'Morning stories for the default role', false);
    note(b, 'lock', 'The password is set in the database. LakeSpace keeps no copy.');
  } });
}
/** 40b: row menu on a locked user, and the protected account. */
export function usersRowMenu() {
  const { screen: sc } = K.stateOf(SC.users, '40b Users · Row menu');
  K.focusRing(sc, 1379, 423, 22, 22, 6);
  K.popMenu(sc, { name: 'User menu', x: 1187, y: 450, w: 214, items: [
    ['Open', 'external-link'], ['Grant role', 'plus'], ['Change default role', 'user-cog'], ['Reset password', 'key-round'], ['Unlock user', 'lock'], '-', ['Delete user', 'trash', null, { danger: true }],
  ] });
}
/** 40c: Default role filter popover. */
export function usersFilter() {
  const { screen: sc } = K.stateOf(SC.users, '40c Users · Filter by default role');
  K.focusRing(sc, 742, 129, 91, 22, 6);
  const m = popover(sc, { name: 'Default role filter', x: 742, y: 156, w: 250 });
  K.menuSearch(m, 'Search roles');
  const l = F(m, { name: 'Roles', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', p: 4 });
  for (const [r, n, on] of [['ANALYST', '18', true], ['FINANCE', '6', true], ['ML_ENG', '4', false], ['SALES_ADMIN', '3', false], ['SALES_READ', '9', false], ['ACCOUNTADMIN', '1', false]]) checkRow(l, r, on, { right: n, mono: true });
  popFoot(m, 'Clear', 'Apply');
}

// ================= 41 User detail =================
/** 41a: reset password. */
export function userResetPassword() {
  const { screen: sc } = K.stateOf(SC.userDetail, '41a User · Reset password');
  K.dim(sc);
  K.dialog(sc, { title: 'Reset password for sara', desc: 'The new password is set in the database right away.', w: 460, tile: ['amber', 'key-round'], footer: [['Cancel', 'Ghost'], ['Reset password', 'Primary']], body: (b) => {
    inputF(b, 'New password', '••••••••••••••', { state: 'Focus' }); inputF(b, 'Confirm password', '••••••••••••••');
    const h = col(b, { g: 4 }); note(h, 'circle-check', 'At least 12 characters', 'status/success'); note(h, 'circle-check', 'Contains a number', 'status/success');
    toggleRow(b, 'Ask sara to choose a new one at next sign-in', null, true);
    callout(b, 'Warning', 'sara is signed out of Console, Studio and notebooks. Running queries finish.');
  } });
}
/** 41b: grant roles. */
export function userGrantRole() {
  const { screen: sc } = K.stateOf(SC.userDetail, '41b User · Grant role');
  K.dim(sc);
  K.dialog(sc, { title: 'Grant roles to sara', desc: 'sara can switch to these roles from the role menu.', w: 500, footer: [['Cancel', 'Ghost'], ['Grant 2 roles', 'Primary']], body: (b) => {
    set(U(b, 'Input', { State: 'Focus', Value: 'sales', 'Show icon': true, Icon: 'search' }), { sizingH: 'fill', height: 28 });
    const box = F(b, { name: 'Roles', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', p: 4 });
    checkRow(box, 'SALES_READ', true, { icon: 'user-cog', sub: 'Read sales marts · 31 members', mono: true, h: 40 });
    checkRow(box, 'SALES_EU', true, { icon: 'user-cog', sub: 'European sales, row filtered · 0 members', mono: true, h: 40 });
    checkRow(box, 'SALES_ADMIN', false, { icon: 'user-cog', sub: 'Manage sales objects · 3 members', mono: true, h: 40 });
    const pc = row(b, { ai: 'center', g: 8 }); T(pc, 'Selected', 'Caption', { c: 'text/muted' }); U(pc, 'Tag', { Label: 'SALES_READ' }); U(pc, 'Tag', { Label: 'SALES_EU' });
    toggleRow(b, 'Make SALES_READ the default role', 'FINANCE stays the default if this is off', false);
    note(b, 'shield-check', 'What each role can see is decided by Data Access rules.');
  } });
}
/** 41c: revoke role confirm, from the role row menu. */
export function userRevokeRole() {
  const { screen: sc } = K.stateOf(SC.userDetail, '41c User · Revoke role');
  K.focusRing(sc, 1378, 241, 22, 22, 6);
  K.dim(sc);
  K.dialog(sc, { title: 'Revoke FINANCE_STEWARD from sara?', desc: 'sara loses this role on their next query.', w: 440, y: 200, tile: ['rose', 'triangle-alert'],
    footer: [['Cancel', 'Ghost'], ['Revoke role', 'Danger']], body: (b) => {
      props(b, [['Role', 'FINANCE_STEWARD'], ['Granted', 'Jun 18, 2025 by jon'], ['Default role', 'FINANCE stays the default']], { kw: 100, mono: ['Role'] });
      note(b, 'history', 'This is recorded in Audit with your name.');
    } });
}

// ================= 42 Roles =================
/** 42a: create role. */
export function rolesCreate() {
  const { screen: sc } = K.stateOf(SC.roles, '42a Roles · Create role');
  K.dim(sc);
  K.dialog(sc, { title: 'Create role', desc: 'A role groups privileges. People switch to it from the role menu.', w: 540, y: 90, footer: [['Cancel', 'Ghost'], ['Create role', 'Primary']], body: (b) => {
    inputF(b, 'Name', 'SALES_APAC', { help: 'Uppercase letters, numbers and underscores' });
    inputF(b, 'Description', 'Asia Pacific sales, row filtered');
    const s = col(b, { g: 6 }); T(s, 'Start from', 'Caption', { c: 'text/secondary' });
    optionCard(s, false, 'Empty role', 'Add privileges after it is created');
    optionCard(s, true, 'Copy privileges from a role', 'Takes a snapshot. Later changes to that role do not carry over.');
    const cp = F(s, { name: 'Copy from', w: 100, h: 28, W: 'fill', dir: 'h', p: [0, 0, 0, 36] }); set(U(cp, 'Select', { Value: 'SALES_EU · 4 privileges' }), { sizingH: 'fill' });
    optionCard(s, false, 'Inherit from a role', 'Nests it. Changes to that role apply here too.');
    note(b, 'lock', 'ACCOUNTADMIN cannot be copied or nested.');
  } });
}

// ================= 43 Role detail tabs =================
function roleDetailBase(name, active) {
  const r = K.screen(name, { area: 'access', title: 'Roles', crumbs: ['Roles', 'ANALYST'], navActive: 'Roles', role: 'USER_ADMIN' });
  const primary = [['Add privilege', 'Primary', 'plus'], ['Add members', 'Primary', 'user-plus'], ['Nest a role', 'Primary', 'plus']][active];
  header(r.content, { back: true, title: 'ANALYST', badge: ['Success', 'In use'], desc: 'Custom role · 24 members · created by jon',
    actions: [['Ask Astro', 'Secondary', 'message-square'], primary], tabs: [['Privileges', 38], ['Members', 24], ['Nested roles', 1]], active });
  return r;
}
/** 43a: Members tab. */
export function roleMembers() {
  const { content } = roleDetailBase('43a Role · Members', 1);
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search members', seg: [['All', 24], ['Default role', 18], ['Can switch to it', 6]] });
  table(b, [{ l: '', w: 44 }, { l: 'Member', strong: true }, { l: 'Uses it as', w: 150 }, { l: 'Granted', w: 140 }, { l: 'By', w: 120 }, { l: 'Last used', w: 130 }, { l: '', w: 52 }], [
    [{ check: false }, { av: ['DF', 'Lake'], t: 'dwicky', sub: 'Dwicky Feriansyah' }, { badge: ['Info', 'Default role'] }, 'Jan 14, 2025', 'jon', 'Today', { menu: true }],
    [{ check: false }, { av: ['PR', 'Rose'], t: 'priya', sub: 'Priya Raman' }, 'Can switch to', 'Apr 02, 2025', 'jon', 'Nov 28', { menu: true }],
    [{ check: false }, { av: ['MA', 'Slate'], t: 'maya', sub: 'Maya Alvarez' }, { badge: ['Info', 'Default role'] }, 'Nov 29, 2026', 'sara', 'Never', { menu: true }],
    [{ check: false }, { av: ['TK', 'Green'], t: 'tomas', sub: 'Tomas Kral' }, { badge: ['Info', 'Default role'] }, 'Feb 20, 2025', 'jon', 'Yesterday', { menu: true }],
    [{ check: false }, { av: ['LH', 'Amber'], t: 'lena', sub: 'Lena Hartmann' }, 'Can switch to', 'Sep 09, 2026', 'sara', 'Today', { menu: true }]], { rowH: 52, footer: 'Showing 1–5 of 24' });
}
/** 43b: Nested roles tab: what ANALYST inherits and which roles inherit it. */
export function roleNested() {
  const { content } = roleDetailBase('43b Role · Nested roles', 2);
  const b = body(content, { p: [16, 24], g: 14 });
  callout(b, 'Info', 'A nested role passes all its privileges down. ANALYST has everything SALES_READ has, plus its own 38.');
  const g = card(b, { title: 'How privileges flow', desc: 'Left to right. Each step passes privileges on.', p: [16, 18] });
  const fl = F(g, { name: 'Flow', w: 100, h: 72, W: 'fill', dir: 'h', ai: 'center', jc: 'center', g: 8 });
  const node = (n, d, on) => { const c = F(fl, { name: n, w: 204, h: 52, dir: 'h', ai: 'center', g: 10, p: [0, 12], r: 10, stroke: on ? 'accent/lake' : 'border/default', sw: on ? 1.5 : 1, fill: on ? 'bg/selected' : 'bg/surface' }); U(c, 'Icon tile', { Tone: on ? 'lake' : 'slate', Size: '24', Icon: 'user-cog' }); const t = col(c, { g: 0 }); T(t, n, 'Mono'); T(t, d, 'Caption', { c: 'text/muted' }); };
  const arrow = () => { const a = F(fl, { name: 'Arrow', w: 28, h: 16, dir: 'h', ai: 'center', jc: 'center' }); I(a, 'chevron-right', 'text/muted', 16); };
  node('PUBLIC', 'Everyone · 2 privileges'); arrow(); node('SALES_READ', 'Nested · 12 privileges'); arrow(); node('ANALYST', 'This role · 38 of its own', true); arrow(); node('SALES_ADMIN', 'Inherits ANALYST');
  section(b, 'Nested in ANALYST', { count: 1 });
  table(b, [{ l: 'Role', strong: true, mono: true }, { l: 'Passes down', w: 220 }, { l: 'Members', w: 110, num: true }, { l: 'Nested by', w: 180 }, { l: '', w: 52 }], [
    ['SALES_READ', '12 · read sales marts', '31', 'jon · Jan 14, 2025', { menu: true }]]);
  section(b, 'Roles that inherit ANALYST', { count: 1 });
  table(b, [{ l: 'Role', strong: true, mono: true }, { l: 'Gets from ANALYST', w: 220 }, { l: 'Members', w: 110, num: true }, { l: 'Nested by', w: 180 }, { l: '', w: 52 }], [
    ['SALES_ADMIN', 'All 50 privileges', '3', 'jon · Mar 03, 2025', { menu: true }]]);
}
/** 43c: add privilege dialog, with the GRANT it will run. */
export function roleAddPrivilege() {
  const { screen: sc } = K.stateOf(SC.roleDetail, '43c Role · Add privilege');
  K.dim(sc);
  K.dialog(sc, { title: 'Add privilege to ANALYST', desc: 'Lets members use an object. Data Access rules still filter and mask what they see.', w: 560, y: 80, footer: [['Cancel', 'Ghost'], ['Add privilege', 'Primary']], body: (b) => {
    const k = col(b, { g: 6 }); T(k, 'Object type', 'Caption', { c: 'text/secondary' }); segmented(k, [['Table'], ['Database'], ['Stage'], ['Catalog'], ['Semantic view']], 0);
    const o = row(b, { g: 12 }); selectF(o, 'Database', 'sales_db'); selectF(o, 'Table', 'refunds');
    const pv = col(b, { g: 6 }); T(pv, 'Privileges', 'Caption', { c: 'text/secondary' });
    const grid = F(pv, { name: 'Privileges', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 0, r: 10, stroke: 'border/default', p: 4 });
    for (const [p, on] of [['SELECT', true], ['INSERT', false], ['UPDATE', false], ['DELETE', false], ['ALTER', false], ['DROP', false]]) { const c = checkRow(grid, p, on, { mono: true }); set(c, { sizingH: 'fixed', width: 168 }); }
    toggleRow(b, 'Members can grant this to others', null, false);
    monoBlock(b, ['GRANT SELECT ON TABLE sales_db.refunds TO ROLE ANALYST;'], { label: 'Runs' });
  } });
}

// ================= 44 Data Access =================
function dataAccessBase(name, active, o = {}) {
  const r = K.screen(name, { area: 'access', title: 'Data Access', role: 'SECURITY_ADMIN', inspector: o.inspector, inspectorW: 360 });
  header(r.content, { title: 'Data Access', badge: ['Success', 'Enforcing'], desc: 'Who can see which data. Every rule applies to every query, agent and dashboard.',
    actions: [['New rule', 'Primary', 'plus']], tabs: [['Rules', 31], 'Check access', 'History'], active });
  return r;
}
/** 44a: Check access: pick a role and an object, see the decision and the rules behind it. */
export function accessCheck() {
  const { content } = dataAccessBase('44a Data Access · Check access', 1);
  const b = body(content, { p: [16, 24], g: 14 });
  const f = card(b, { dir: 'h', g: 12, p: [12, 14], ai: 'max' });
  const who = col(f, { g: 6, w: 150 }); T(who, 'Check as', 'Caption', { c: 'text/secondary' }); segmented(who, [['Role'], ['User']], 0);
  selectF(f, 'Role', 'ANALYST', 200); selectF(f, 'Object', 'sales_db.orders', 260); selectF(f, 'Action', 'SELECT', 140); spacer(f); btn(f, ['Check', 'Primary', 'shield-check']);
  const r = row(b, { g: 14 });
  const l = col(r, { g: 12 });
  const d = card(l, { g: 10, p: [14, 16] });
  const dh = row(d, { ai: 'center', g: 10 }); U(dh, 'Icon tile', { Tone: 'green', Size: '32', Icon: 'shield-check' });
  const dt = col(dh, { g: 0 }); T(dt, 'ANALYST can read sales_db.orders', 'Title/Section'); T(dt, 'With 1 row filter and 1 mask. Decided by Ranger · checked 2 s ago.', 'Caption', { c: 'text/muted' });
  U(dh, 'Badge', { Tone: 'Success', Label: 'Allowed' });
  section(l, 'Rules that apply, in order', { count: 3 });
  table(l, [{ l: '#', w: 40 }, { l: 'Rule', strong: true, mono: true }, { l: 'Kind', w: 110 }, { l: 'Effect for ANALYST', w: 250 }], [
    ['1', 'orders_read', { badge: ['Success', 'Allow'] }, 'Can SELECT the table'],
    ['2', 'orders_region_all', { badge: ['Info', 'Row filter'] }, 'Sees all 6 regions'],
    ['3', 'orders_email_mask', { badge: ['Warning', 'Mask'] }, 'email shown as xxxx']]);
  const rc = col(r, { w: 390, g: 10 });
  const pc = card(rc, { title: 'What ANALYST sees', desc: 'First 3 rows, as the role would see them' });
  table(pc, [{ l: 'order_id', w: 80, mono: true }, { l: 'email', mono: true }, { l: 'region', w: 90 }, { l: 'amount', w: 72, num: true }], [
    ['48211', { t: 'xxxx', c: 'status/warning' }, 'Europe', '264.00'], ['48212', { t: 'xxxx', c: 'status/warning' }, 'APAC', '81.50'], ['48213', { t: 'xxxx', c: 'status/warning' }, 'N. America', '412.10']], { rowH: 32 });
  callout(rc, 'Info', 'Checks use the same engine as real queries. No data is changed.');
}
/** 44b: History tab: every rule change and who made it. */
export function accessHistory() {
  const { content } = dataAccessBase('44b Data Access · History', 2);
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search rules or people', seg: [['All'], ['Created'], ['Changed'], ['Removed']], filters: [['Period', 'Last 30 days'], 'Changed by'], result: '64 changes' });
  table(b, [{ l: 'When', w: 130, mono: true }, { l: 'Changed by', w: 150 }, { l: 'Rule', mono: true, strong: true }, { l: 'Change', w: 110 }, { l: 'What changed', w: 360 }, { l: '', w: 64 }], [
    ['Nov 30 08:44', { av: ['SM', 'Green'], t: 'sara' }, 'orders_email_mask', { badge: ['Info', 'Changed'] }, 'Except roles: added FINANCE_STEWARD', { link: 'View' }],
    ['Nov 29 16:02', { av: ['JD', 'Amber'], t: 'jon' }, 'orders_region_eu', { badge: ['Success', 'Created'] }, 'Row filter region_id IN (1, 2) for SALES_EU', { link: 'View' }],
    ['Nov 27 11:15', { av: ['SM', 'Green'], t: 'sara' }, 'customers_phone_mask', { badge: ['Info', 'Changed'] }, 'Show values as: last 4 digits → fully hidden', { link: 'View' }],
    ['Nov 22 09:30', { av: ['DF', 'Lake'], t: 'dwicky' }, 'finance_read_tmp', { badge: ['Danger', 'Removed'] }, 'Allow SELECT on finance_db for ANALYST', { link: 'View' }],
    ['Nov 18 14:51', { av: ['JD', 'Amber'], t: 'jon' }, 'orders_read', { badge: ['Info', 'Changed'] }, 'Roles: added FINANCE', { link: 'View' }],
    ['Nov 12 10:04', { av: ['SM', 'Green'], t: 'sara' }, 'crm_pii_mask', { badge: ['Success', 'Created'] }, 'Mask email and phone in crm_db for 4 roles', { link: 'View' }]], { footer: 'Showing 1–6 of 64', pageText: 'Page 1 of 11' });
}
/** 44c: new rule dialog, step 2 of 3. */
export function accessNewRule() {
  const { screen: sc } = K.stateOf(SC.dataAccess, '44c Data Access · New rule');
  K.dim(sc);
  K.dialog(sc, { title: 'New rule', desc: 'Applies to every query, agent and dashboard within a minute.', w: 600, y: 64, steps: ['Kind', 'Target and roles', 'Review'], step: 1,
    footLeft: (f) => btn(f, ['Back', 'Ghost', 'chevron-left', 'sm']), footer: [['Cancel', 'Ghost'], ['Review', 'Primary']], body: (b) => {
      const k = row(b, { ai: 'center', g: 8 }); U(k, 'Icon tile', { Tone: 'teal', Size: '24', Icon: 'rows-3' }); T(k, 'Show only some rows', 'Body/Medium'); T(k, 'Row filter', 'Caption', { c: 'text/muted' });
      inputF(b, 'Rule name', 'orders_region_apac');
      const o = row(b, { g: 12 }); selectF(o, 'Database', 'sales_db'); selectF(o, 'Table', 'orders');
      const ex = col(b, { g: 6 }); const er = row(ex, { ai: 'center' }); T(er, 'Rows to show', 'Caption', { c: 'text/secondary', W: 'fill' }); T(er, 'SQL condition', 'Caption', { c: 'text/muted' });
      monoBlock(ex, ['region_id IN (3)   -- Asia Pacific']);
      const rl = col(b, { g: 6 }); T(rl, 'For roles', 'Caption', { c: 'text/secondary' });
      const tg = F(rl, { name: 'Roles', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, stroke: 'accent/lake', fill: 'bg/surface' }); U(tg, 'Tag', { Label: 'SALES_APAC' }); T(tg, 'Add a role', 'Body', { c: 'text/muted', W: 'fill' });
      const pv = row(b, { ai: 'center', g: 8, p: [6, 6, 6, 10], r: 8, fill: 'bg/subtle' }); I(pv, 'eye', 'text/muted', 14); T(pv, 'SALES_APAC would see 12,310 of 57,730 rows (21%).', 'Caption', { c: 'text/secondary', W: 'fill' }); btn(pv, ['Preview rows', 'Ghost', null, 'sm']);
    } });
}
/** 44d: inspector Preview tab: before and after the selected mask. */
export function accessPreview() {
  const { content, inspector } = dataAccessBase('44d Data Access · Rule preview', 0, { inspector: true });
  const b = body(content, { p: [16, 24] });
  const rr = row(b, { g: 12 });
  for (const [t, d, i, tone] of [['Let a role use a table', 'Read or write one table', 'table', 'lake'], ['Show only some rows', 'Filter by a column value', 'rows-3', 'teal'], ['Hide a sensitive column', 'Mask, hash or blank it', 'eye-off', 'amber']]) {
    const c = card(rr, { dir: 'h', g: 10, p: [12, 14], ai: 'center' }); U(c, 'Icon tile', { Tone: tone, Size: '28', Icon: i }); const cc = col(c, { g: 0 }); T(cc, t, 'Body/Medium'); T(cc, d, 'Caption', { c: 'text/muted' });
  }
  toolbar(b, { search: 'Search rules', seg: [['All', 31], ['Allow', 18], ['Row filters', 7], ['Masks', 6]], filters: [['Database', 'sales_db']] });
  table(b, [{ l: 'Rule', strong: true, mono: true }, { l: 'Kind', w: 120 }, { l: 'Applies to', w: 180, mono: true }, { l: 'Roles', w: 190 }, { l: '', w: 52 }], [
    ['orders_email_mask', { badge: ['Warning', 'Mask'] }, 'orders.email', { tags: ['ANALYST', 'SALES_READ'] }, { menu: true }],
    ['orders_region_eu', { badge: ['Info', 'Row filter'] }, 'region_id IN (1, 2)', { tags: ['SALES_EU'] }, { menu: true }],
    ['orders_read', { badge: ['Success', 'Allow'] }, 'orders · SELECT', { tags: ['ANALYST', 'FINANCE'] }, { menu: true }],
    ['customers_phone_mask', { badge: ['Warning', 'Mask'] }, 'customers.phone', { tags: ['ANALYST'] }, { menu: true }]], { selected: 0 });
  panelHeader(inspector, 'orders_email_mask', { eyebrow: 'Mask · sales_db.orders', tile: ['amber', 'eye-off'], tabs: ['Rule', 'Preview'], active: 1 });
  const ib = col(inspector, { p: 16, g: 14 });
  selectF(ib, 'Preview as role', 'ANALYST');
  const sb = col(ib, { g: 6 }); T(sb, 'Without this rule', 'Caption', { c: 'text/secondary' });
  table(sb, [{ l: 'order_id', w: 80, mono: true }, { l: 'email', mono: true }], [['48211', 'a.ng@example.com'], ['48212', 'l.ito@example.com'], ['48213', 'k.ross@example.com']], { rowH: 30 });
  const sa = col(ib, { g: 6 }); T(sa, 'With this rule', 'Caption', { c: 'text/secondary' });
  table(sa, [{ l: 'order_id', w: 80, mono: true }, { l: 'email', mono: true }], [['48211', { t: 'xxxx', c: 'status/warning' }], ['48212', { t: 'xxxx', c: 'status/warning' }], ['48213', { t: 'xxxx', c: 'status/warning' }]], { rowH: 30 });
  note(ib, 'eye-off', 'FINANCE_STEWARD is excepted and sees real values.');
}

// ================= 45 Audit =================
/** 45a: event detail drawer for the refused GRANT. Literals are redacted. */
export function auditEvent() {
  const { screen: sc } = K.stateOf(SC.audit, '45a Audit · Event detail');
  K.drawer(sc, { title: 'GRANT refused', eyebrow: 'Audit event · Nov 30, 09:10:22 UTC', tile: ['rose', 'shield'], w: 460, icons: ['x'],
    footLeft: (f) => btn(f, ['Copy event ID', 'Ghost', 'copy', 'sm']), footer: [['Check access', 'Secondary', 'shield-check', 'sm']], body: (b) => {
      callout(b, 'Danger', 'Refused by Ranger. No policy lets SALES_ADMIN grant privileges on finance_db.');
      props(b, [['User', { av: ['JD', 'Amber'], t: 'jon · Jon Davies' }], ['Role', 'SALES_ADMIN'], ['Source', 'SQL editor · orders_admin.sql'], ['Client', 'Console in a browser'], ['Session', 's-7f3a19c2'], ['Event ID', 'ev_01JDX4Q2M8'], ['Result', { badge: ['Danger', 'Refused'] }], ['Rows', '—']], { kw: 96, mono: ['Session', 'Event ID'] });
      const st = col(b, { g: 6 }); T(st, 'Statement', 'Caption', { c: 'text/secondary' });
      monoBlock(st, ['GRANT SELECT ON finance_db.*', '  TO ROLE ?;']);
      note(st, 'eye-off', 'Literals and values are hidden in audit records.');
      const pl = col(b, { g: 6 }); T(pl, 'Decision', 'Caption', { c: 'text/secondary' });
      props(pl, [['Checked by', 'StarRocks with Ranger'], ['Policy', 'finance_db · default deny'], ['Took', '4 ms']], { kw: 96 });
    } });
}
/** 45b: User filter popover. */
export function auditUserFilter() {
  const { screen: sc } = K.stateOf(SC.audit, '45b Audit · Filter by user');
  K.focusRing(sc, 840, 129, 56, 22, 6);
  const m = popover(sc, { name: 'User filter', x: 840, y: 156, w: 270 });
  K.menuSearch(m, 'Search people, agents and services');
  const l = F(m, { name: 'Users', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', p: 4 });
  K.menuList(l, [['#', 'People']]);
  for (const [n, a, on, ev] of [['dwicky', ['DF', 'Lake'], false, '1,204'], ['jon', ['JD', 'Amber'], true, '318'], ['priya', ['PR', 'Rose'], true, '2,880'], ['sara', ['SM', 'Green'], false, '412']]) checkRow(l, n, on, { av: a, right: ev });
  K.menuList(l, [['#', 'Agents and services']]);
  checkRow(l, 'Revenue Analyst', false, { av: ['RA', 'Lake'], right: '96' }); checkRow(l, 'lakespace_svc', false, { av: ['NS', 'Slate'], right: '7,568' });
  popFoot(m, 'Clear', 'Apply');
}
/** 45c: date range picker from the Period chip. */
export function auditDateRange() {
  const { screen: sc } = K.stateOf(SC.audit, '45c Audit · Date range');
  K.focusRing(sc, 696, 129, 136, 22, 6);
  const m = popover(sc, { name: 'Date range', x: 696, y: 158, w: 520 });
  const top = F(m, { name: 'Body', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h' });
  const pre = F(top, { name: 'Presets', w: 168, h: 100, H: 'hug', dir: 'v', g: 1, p: 4 });
  K.menuList(pre, [['Last hour'], ['Last 24 hours', null, null, { check: true, hover: true }], ['Last 7 days'], ['Last 30 days'], ['This month'], ['Last month'], '-', ['Custom range']]);
  const cal = F(top, { name: 'Calendar', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 4, p: [8, 12, 10, 12], stroke: 'border/default', strokeSides: [0, 0, 0, 1] });
  const ch = row(cal, { ai: 'center', g: 4 }); iconBtn(ch, 'chevron-left', 'Ghost', 'sm'); const mt = F(ch, { name: 'Month', w: 100, h: 20, W: 'fill', dir: 'h', jc: 'center' }); T(mt, 'November 2026', 'Body/Medium'); iconBtn(ch, 'chevron-right', 'Ghost', 'sm');
  const cell = 46;
  const hr = F(cal, { name: 'Weekdays', w: cell * 7, h: 20, dir: 'h' }); for (const d of ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']) { const c = F(hr, { name: d, w: cell, h: 20, dir: 'h', ai: 'center', jc: 'center' }); T(c, d, 'Caption', { c: 'text/muted' }); }
  // Nov 1, 2026 is a Sunday, so the first Monday-led week starts at Oct 26.
  let day = -5;
  while (day <= 30) {
    const wr = F(cal, { name: 'Week', w: cell * 7, h: 30, dir: 'h' });
    for (let i = 0; i < 7; i++, day++) {
      const inR = day === 29 || day === 30, valid = day >= 1 && day <= 30;
      const c = F(wr, { name: 'Day', w: cell, h: 30, dir: 'h', ai: 'center', jc: 'center', fill: day === 30 ? null : inR ? 'accent/lake-subtle' : null });
      if (!valid) continue;
      if (inR) { const d = F(c, { name: 'Picked', w: 28, h: 28, r: 14, fill: 'accent/lake', dir: 'h', ai: 'center', jc: 'center' }); T(d, String(day), 'Body', { c: 'text/inverse', tnum: true }); }
      else T(c, String(day), 'Body', { tnum: true });
    }
  }
  const tr = F(m, { name: 'Times', w: 100, h: 48, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  { const c = F(tr, { name: 'Time', w: 140, h: 26, dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, fill: 'bg/surface', stroke: 'border/strong' }); I(c, 'calendar', 'text/muted', 13); T(c, 'Nov 29, 09:12', 'Body', { W: 'fill', tnum: true }); }
  I(tr, 'chevron-right', 'text/muted', 13);
  { const c = F(tr, { name: 'Time', w: 140, h: 26, dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, fill: 'bg/surface', stroke: 'border/strong' }); I(c, 'calendar', 'text/muted', 13); T(c, 'Nov 30, 09:12', 'Body', { W: 'fill', tnum: true }); }
  spacer(tr); T(tr, 'UTC', 'Caption', { c: 'text/muted' }); btn(tr, ['Apply', 'Primary', null, 'sm']);
}

LIST.push(
  'usersCreate', 'usersRowMenu', 'usersFilter', 'userResetPassword', 'userGrantRole', 'userRevokeRole', 'rolesCreate', 'roleMembers', 'roleNested', 'roleAddPrivilege',
  'accessCheck', 'accessHistory', 'accessNewRule', 'accessPreview', 'auditEvent', 'auditUserFilter', 'auditDateRange');
