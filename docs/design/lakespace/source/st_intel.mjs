// State screens for the Intelligence pages (10 Agents through 20 ML Models).
// Each export in LIST draws one 1440x900 screen: an open tab, menu, dialog or drawer on the real page.
import { F, T, R, I, U, V, set, C } from './lib.mjs';
import * as K from './kit.mjs';
import * as SC from './screens.mjs';

export const LIST = [];
const add = (...n) => LIST.push(...n);

// ---------------- local helpers ----------------
const { row, col, card, table, props, field, toggleRow, callout, section, toolbar, spacer, divider, btn, iconBtn, body, header, stats, lineChart, legend, code, panelHeader, segmented } = K;
/** Selectable option card (radio, or an icon tile when o.tile is set). */
function choice(p, sel, title, desc, o = {}) {
  const c = F(p, { name: title, w: 100, h: 52, W: 'fill', H: 'hug', dir: 'h', g: 10, p: [10, 12], r: 10, stroke: sel ? 'accent/lake' : 'border/default', sw: sel ? 1.5 : 1, fill: sel ? 'bg/selected' : null });
  if (o.tile) U(c, 'Icon tile', { Tone: o.tile[0], Size: '28', Icon: o.tile[1] }); else U(c, 'Radio', { Selected: sel ? 'On' : 'Off' });
  const t = col(c, { g: 2 }); T(t, title, 'Body/Medium'); if (desc) T(t, desc, 'Caption', { c: 'text/muted', W: 'fill' });
  return c;
}
/** Checkbox row inside a boxed list. */
function checkRow(p, on, label, right, o = {}) {
  const r = F(p, { name: label, w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], stroke: o.last ? null : 'border/subtle', strokeSides: [0, 0, 1, 0], fill: on ? 'bg/subtle' : null });
  U(r, 'Checkbox', { Checked: on ? 'On' : 'Off' });
  if (o.icon) I(r, o.icon, 'text/muted', 14);
  T(r, label, o.mono ? 'Mono' : 'Body', { W: 'fill' });
  if (right) T(r, right, 'Caption', { c: 'text/muted' });
  return r;
}
/** A bordered group of rows. */
function boxed(p, name) { return F(p, { name, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', clipC: true }); }
/** Label + control column with an optional hint. */
function labeled(p, label, build, hint) {
  const c = F(p, { name: label, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6 });
  T(c, label, 'Caption', { c: 'text/secondary' }); build(c); if (hint) T(c, hint, 'Caption', { c: 'text/muted', W: 'fill' });
  return c;
}
function textarea(p, lines, h, o = {}) {
  const t = F(p, { name: 'Textarea', w: 100, h, W: 'fill', dir: 'v', g: 4, p: [8, 10], r: 8, fill: 'bg/surface', stroke: o.focus ? 'accent/lake' : 'border/strong', clipC: true });
  for (const l of lines) T(t, l || ' ', o.mono ? 'Mono' : 'Body', { W: 'fill' });
  return t;
}
/** Picker row with a title, a caption and an optional check. */
function describedItem(m, title, desc, o = {}) {
  const r = F(m, { name: title, w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6, fill: o.hover ? 'bg/muted' : null });
  if (o.icon) I(r, o.icon, 'text/muted', 14);
  const c = F(r, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(c, title, o.mono ? 'Mono' : 'Body'); T(c, desc, 'Caption', { c: 'text/muted' });
  if (o.tag) U(r, 'Tag', { Label: o.tag });
  if (o.check) I(r, 'check', 'accent/lake', 14);
  return r;
}
function menuSection(m, t) { T(F(m, { name: 'Section', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', p: [4, 8, 0, 8] }), t, 'Caption', { c: 'text/muted' }); }
function menuDivider(m) { const sp = F(m, { name: 'Separator', w: 100, h: 9, W: 'fill', dir: 'v', jc: 'center', p: [0, 4] }); R(sp, { w: 10, h: 1, W: 'fill', fill: 'border/default', name: 'Line' }); }
function dropZone(p, title, desc) {
  const z = F(p, { name: 'Drop zone', w: 100, h: 112, W: 'fill', dir: 'v', g: 6, ai: 'center', jc: 'center', r: 10, stroke: 'border/strong', dashes: [4, 3], fill: 'bg/subtle' });
  U(z, 'Icon tile', { Tone: 'lake', Size: '32', Icon: 'upload' }); T(z, title, 'Body/Medium'); T(z, desc, 'Caption', { c: 'text/muted' });
  return z;
}
const sel = (p, v, w) => set(U(p, 'Select', { Value: v }), w ? { width: w } : { sizingH: 'fill' });
const ring = K.focusRing;

// ---------------- 10 Agents ----------------
export function agentsNew() {
  const { screen: sc } = K.stateOf(SC.agents, '10a Agents · New agent');
  ring(sc, 1314, 75, 98, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'New agent', desc: 'It answers with the data the person asking can see.', tile: ['lake', 'message-square'], w: 520, y: 96, footLeft: (f) => btn(f, ['Start from a template', 'Ghost', 'layout-grid']),
    footer: [['Cancel', 'Ghost'], ['Create agent', 'Primary']], body: (b) => {
      field(b, 'Name', 'Procurement Q&A');
      labeled(b, 'What should it answer?', (c) => textarea(c, ['Supplier terms, lead times and open purchase orders.', 'Say which supplier and period you used.'], 64));
      labeled(b, 'Main source', (c) => sel(c, 'procurement · semantic view'), 'Agents use semantic views first and write SQL only when a metric is missing.');
      labeled(b, 'Answers as', (c) => {
        choice(c, true, 'The person asking', 'Uses their active role. Two people can get different answers.');
        choice(c, false, 'A service role', 'Needs approval from a security admin. Every answer is audited.');
      });
    } });
}
export function agentsTemplates() {
  const { screen: sc } = K.stateOf(SC.agents, '10b Agents · Templates');
  ring(sc, 1207, 75, 99, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'Start from a template', desc: 'Templates set instructions, starter questions and tools. You pick the data.', w: 760, y: 80,
    footer: [['Cancel', 'Ghost'], ['Use template', 'Primary']], body: (b) => {
      const tb = row(b, { ai: 'center', g: 8 }); set(U(tb, 'Input', { State: 'Default', Value: 'Search templates' }), { width: 260 }); segmented(tb, [['All', 8], ['Finance', 3], ['Sales', 3], ['Operations', 2]]);
      const g = F(b, { name: 'Grid', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', g: 10, wrap: true });
      const TPL = [['Revenue analyst', 'Revenue, margin and growth by region and plan', 'lake', 'chart-line', 'Sales'], ['Month-end close', 'Explains variances against budget', 'green', 'book', 'Finance'],
        ['Stockout watch', 'Items that run out within two weeks', 'amber', 'boxes', 'Operations'], ['Account health', 'Accounts at risk and the reason', 'teal', 'users', 'Sales'],
        ['Spend control', 'Spend by cost centre and vendor', 'rose', 'dollar-sign', 'Finance'], ['Pipeline review', 'Deals by stage, slipped and won', 'lake', 'workflow', 'Sales']];
      TPL.forEach(([n, d, tone, ic, cat], i) => {
        const c = F(g, { name: n, w: 230, h: 112, dir: 'v', g: 8, p: [12, 14], r: 12, stroke: i === 0 ? 'accent/lake' : 'border/default', sw: i === 0 ? 1.5 : 1, fill: i === 0 ? 'bg/selected' : 'bg/surface' });
        const h = row(c, { ai: 'center', g: 8 }); U(h, 'Icon tile', { Tone: tone, Size: '28', Icon: ic }); spacer(h); U(h, 'Tag', { Label: cat });
        T(c, n, 'Body/Medium'); T(c, d, 'Caption', { c: 'text/muted', W: 'fill' });
      });
    } });
}
export function agentsSort() {
  const { screen: sc } = K.stateOf(SC.agents, '10c Agents · Sort menu');
  ring(sc, 1294, 260, 118, 22, 7);
  K.popMenu(sc, { name: 'Sort menu', x: 1212, y: 288, w: 200, indent: true, items: [['#', 'Sort by'], ['Most used', null, null, { check: true, hover: true }], ['Most helpful'], ['Fastest answers'], ['Recently edited'], ['Name A–Z'], '-', ['#', 'Show'], ['Only agents I own']] });
}
export function agentsRowMenu() {
  const { screen: sc } = K.stateOf(SC.agents, '10d Agents · Row menu');
  ring(sc, 1377, 316, 22, 22, 6);
  K.popMenu(sc, { name: 'Row menu', x: 1196, y: 344, w: 212, items: [['Open', 'pencil'], ['Test agent', 'play'], ['Open in Studio', 'external-link'], ['Duplicate', 'copy'], ['Copy link', 'link'], '-', ['Pause', 'circle-pause'], ['Transfer ownership', 'user-cog'], '-', ['Delete agent', 'trash', null, { danger: true }]] });
}
add('agentsNew', 'agentsTemplates', 'agentsSort', 'agentsRowMenu');

// ---------------- 11 Agent configuration ----------------
const AGENT_TABS = ['Instructions', ['Data', 3], ['Tools', 5], 'Evaluations', 'Usage'];
function agentBase(name, active) {
  const r = K.screen(name, { area: 'intel', title: 'Agents', crumbs: ['Agents', 'Revenue Analyst'], navActive: 'Agents' });
  header(r.content, { back: true, tile: ['lake', 'message-square'], title: 'Revenue Analyst', badge: ['Success', 'Active'], desc: 'Owner ANALYST · 1,204 questions · edited 2 days ago',
    actions: [['Test agent', 'Secondary', 'play'], ['Save changes', 'Primary', 'check']], tabs: AGENT_TABS, active });
  return r;
}
export function agentData() {
  const { content } = agentBase('11a Agent · Data', 1);
  const b = body(content, { p: [20, 24] });
  callout(b, 'Info', 'The agent reads data as the role of the person asking. It can only use the sources listed here, and only rows that role can see.');
  section(b, 'Semantic views', { count: 2, desc: 'Used first. Metrics are defined once, so answers match dashboards.', right: (r) => btn(r, ['Add view', 'Secondary', 'plus', 'sm']) });
  table(b, [{ l: 'View', strong: true, w: 220 }, { l: 'What it covers' }, { l: 'Metrics', w: 90, num: true }, { l: 'ANALYST can read', w: 150 }, { l: '', w: 48 }], [
    [{ t: 'sales_analytics', icon: 'layers' }, 'Orders, revenue and customers by region', '22', { badge: ['Success', 'All metrics'] }, { menu: true }],
    [{ t: 'customer_360', icon: 'layers' }, 'Accounts, health and usage', '19', { badge: ['Warning', '17 of 19'] }, { menu: true }]]);
  section(b, 'Tables', { count: 1, desc: 'Used when a question needs a column no view has. The agent shows its SQL.', right: (r) => btn(r, ['Add table', 'Secondary', 'plus', 'sm']) });
  table(b, [{ l: 'Table', mono: true, w: 260 }, { l: 'Columns the agent may use' }, { l: 'Masked for ANALYST', w: 170, mono: true }, { l: '', w: 48 }], [
    ['sales_db.refunds', { tags: ['refund_id', 'order_id', 'amount', 'reason', '+3'] }, 'customer_email', { menu: true }]]);
  section(b, 'Documents', { count: 0, desc: 'Search indexes the agent can quote from.' });
  const e = card(b, { p: [14, 16], ai: 'center', dir: 'h', g: 12 }); I(e, 'scan-search', 'text/muted', 16); T(e, 'No index added. Add one to let the agent cite policies and notes.', 'Body', { c: 'text/secondary', W: 'fill' }); btn(e, ['Add index', 'Secondary', 'plus', 'sm']);
}
export function agentTools() {
  const { content } = agentBase('11b Agent · Tools', 2);
  const b = body(content, { p: [20, 24] });
  toolbar(b, { search: 'Search tools', seg: [['Enabled', 5], ['All', 22]], actions: [['Add tool', 'Secondary', 'plus', 'sm']] });
  table(b, [{ l: 'Tool', strong: true, w: 220 }, { l: 'From', w: 100 }, { l: 'What it does' }, { l: 'Effect', w: 110 }, { l: 'Ask first', w: 110 }, { l: 'On', w: 64 }], [
    [{ t: 'run_query', icon: 'terminal' }, 'Built-in', 'Run read-only SQL as the caller', { badge: ['Neutral', 'Read'] }, 'No', { sw: true }],
    [{ t: 'query_semantic_view', icon: 'layers' }, 'Built-in', 'Ask a semantic view for a metric', { badge: ['Neutral', 'Read'] }, 'No', { sw: true }],
    [{ t: 'create_chart', icon: 'chart-column' }, 'Built-in', 'Draw a chart in the answer', { badge: ['Neutral', 'Read'] }, 'No', { sw: true }],
    [{ t: 'search_index', icon: 'scan-search' }, 'Built-in', 'Search a document index', { badge: ['Neutral', 'Read'] }, 'No', { sw: true }],
    [{ t: 'create_issue', icon: 'server' }, 'github', 'Open an issue in the data team repo', { badge: ['Warning', 'Write'] }, 'Every time', { sw: true }],
    [{ t: 'send_email', icon: 'mail' }, 'Built-in', 'Email a summary to a person', { badge: ['Warning', 'Write'] }, 'Every time', { sw: false }],
    [{ t: 'merge_pr', icon: 'server' }, 'github', 'Merge a pull request', { badge: ['Danger', 'Irreversible'] }, 'Not allowed', { sw: false }]]);
  T(b, 'Write tools always ask the person before they run. Irreversible tools cannot be turned on for agents.', 'Caption', { c: 'text/muted' });
}
export function agentEvals() {
  const { content } = agentBase('11c Agent · Evaluations', 3);
  const b = body(content, { p: [20, 24] });
  stats(b, [['Pass rate', '88%', '22 of 25'], ['Last run', 'Today', '09:12'], ['Compared with v11', '+4%', null, 'status/success'], ['Avg answer time', '6.2 s']]);
  section(b, 'Test questions', { count: 25, desc: 'Each question has an expected answer. Runs use the ANALYST role and the current instructions.', right: (r) => { btn(r, ['Add question', 'Secondary', 'plus', 'sm']); btn(r, ['Run all', 'Primary', 'play', 'sm']); } });
  table(b, [{ l: 'Question', strong: true }, { l: 'Expected', w: 240 }, { l: 'Result', w: 110 }, { l: 'Time', w: 80, num: true }, { l: '', w: 48 }], [
    ['Which region grew fastest last quarter?', 'Asia Pacific, +18.4%', { badge: ['Success', 'Pass'] }, '4.1 s', { menu: true }],
    ['Net revenue this month vs plan', '$4.81M, 3% over plan', { badge: ['Success', 'Pass'] }, '5.6 s', { menu: true }],
    ['Refund rate by plan, last 90 days', 'Team plan highest at 2.9%', { badge: ['Danger', 'Fail'] }, '7.9 s', { menu: true }],
    ['Top 5 accounts by revenue in Europe', 'Five names with amounts', { badge: ['Success', 'Pass'] }, '6.0 s', { menu: true }],
    ['Average order value in Q3', '$254.10', { badge: ['Warning', 'Partly'] }, '3.8 s', { menu: true }]], { selected: 2, footer: 'Showing 1–5 of 25' });
  const f = card(b, { p: [12, 14], g: 6, fill: 'bg/subtle' });
  const h = row(f, { ai: 'center', g: 8 }); I(h, 'circle-x', 'status/danger', 14); T(h, 'Refund rate by plan, last 90 days', 'Body/Medium', { W: 'fill' }); btn(h, ['Ask Astro why', 'Ghost', 'message-square', 'sm']);
  T(f, 'The agent used gross revenue as the base. The expected answer uses net revenue from sales_analytics.refund_rate.', 'Body', { c: 'text/secondary', W: 'fill' });
}
export function agentUsage() {
  const { content } = agentBase('11d Agent · Usage', 4);
  const b = body(content, { p: [20, 24] });
  const tb = row(b, { ai: 'center', g: 8 }); segmented(tb, [['7 days'], ['30 days'], ['90 days']], 1); spacer(tb); btn(tb, ['Export', 'Secondary', 'download', 'sm']);
  stats(b, [['Questions', '1,204', '+14%', 'status/success'], ['People', '86'], ['Helpful', '92%'], ['Avg time', '6.1 s'], ['Tokens', '3.4M', '$41.20']]);
  const r = row(b, { g: 16 });
  const c1 = card(r, { title: 'Questions per day', right: (h) => legend(h, [['Answered', C['chart/1']], ['Refused', C['chart/6']]]) });
  lineChart(c1, [{ data: [32, 38, 41, 36, 44, 22, 18, 40, 46, 43, 50, 47, 24, 20, 45, 52, 49, 55, 51, 26, 23, 48, 54, 58, 53, 60, 31, 27, 56, 61], color: C['chart/1'] },
    { data: [2, 1, 3, 1, 2, 0, 0, 1, 2, 1, 3, 2, 0, 0, 1, 2, 1, 1, 2, 0, 0, 1, 2, 1, 1, 2, 0, 0, 1, 2], color: C['chart/6'] }], { w: 760, h: 140, labels: ['Nov 1', 'Nov 15', 'Nov 30'] });
  const c2 = card(r, { title: 'By role', w: 320 });
  for (const [rl, n, f] of [['ANALYST', '702', 0.58], ['SALES_READ', '318', 0.26], ['FINANCE', '142', 0.12], ['Others', '42', 0.04]]) {
    const rr = row(c2, { ai: 'center', g: 10 }); T(rr, rl, 'Mono', { w: 96 }); const bar = F(rr, { name: 'Bar', w: 100, h: 6, W: 'fill', r: 3, fill: 'bg/muted' }); R(bar, { w: Math.max(4, Math.round(120 * f / 0.58)), h: 6, r: 3, fill: 'accent/lake' }); T(rr, n, 'Caption', { c: 'text/secondary', tnum: true, w: 32, align: 'right' });
  }
  section(b, 'Most asked', { desc: 'Grouped by meaning. Low ratings are worth a test question.' });
  table(b, [{ l: 'Question', strong: true }, { l: 'Times', w: 90, num: true }, { l: 'Helpful', w: 100, num: true }, { l: 'Last asked', w: 120 }], [
    ['Revenue by region this quarter', '214', '96%', '12 min ago'], ['Why did refunds go up?', '88', '71%', '1 h ago'], ['Net revenue vs plan', '76', '94%', 'Today']]);
}
export function agentModelSelect() {
  const { screen: sc } = K.stateOf(SC.agentDetail, '11e Agent · Model list');
  ring(sc, 268, 708, 239, 28);
  const m = K.popMenu(sc, { name: 'Model list', x: 268, y: 426, w: 320, items: [], head: (mm) => {
    K.menuSearch(mm, 'Search models');
    menuSection(mm, 'anthropic_main');
    describedItem(mm, 'claude-sonnet-5-5', 'Balanced. Default for agents.', { check: true, hover: true, mono: true });
    describedItem(mm, 'claude-opus-5-5', 'Most careful. Slower and costs about 5x.', { mono: true });
    describedItem(mm, 'claude-haiku-5-5', 'Fastest. Good for short lookups.', { mono: true });
    menuSection(mm, 'openai_eu');
    describedItem(mm, 'gpt-5.1', 'Processed in the EU region.', { mono: true });
  } });
  T(F(m, { name: 'Note', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [4, 8] }), 'Only models an admin turned on appear here.', 'Caption', { c: 'text/muted' });
}
export function agentTestPanel() {
  const { screen: sc } = K.stateOf(SC.agentDetail, '11f Agent · Test agent');
  ring(sc, 806, 75, 100, 26);
  K.drawer(sc, { title: 'Test agent', eyebrow: 'Unsaved instructions', tile: ['lake', 'play'], w: 420, icons: ['rotate-ccw', 'x'], body: (b) => {
    const tr = row(b, { ai: 'center', g: 8 }); T(tr, 'Test as', 'Caption', { c: 'text/secondary' }); sel(tr, 'SALES_READ', 150); spacer(tr); T(tr, 'You hold this role', 'Caption', { c: 'text/muted' });
    divider(b);
    const q = row(b, { jc: 'max' }); const qb = F(q, { name: 'Bubble', w: 100, h: 36, W: 'hug', H: 'hug', fill: 'action/primary', r: 12, p: [8, 12] }); T(qb, 'Refund rate by plan, last 90 days', 'Body', { c: 'text/inverse' });
    const steps = boxed(b, 'Steps');
    for (const [ic, tc, t, d] of [['circle-check', 'status/success', 'Read sales_analytics', 'as SALES_READ'], ['circle-check', 'status/success', 'Ran 1 query · 1.8 s', 'customer_email masked'], ['loader-circle', 'accent/lake', 'Writing the answer', '']]) {
      const r = F(steps, { name: t, w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
      I(r, ic, tc, 14); T(r, t, 'Body', { W: 'fill' }); if (d) T(r, d, 'Caption', { c: 'text/muted' });
    }
    const a = card(b, { g: 8 });
    T(a, 'Team plans have the highest refund rate at 2.9%, using net revenue as the base.', 'Body', { W: 'fill' });
    table(a, [{ l: 'Plan', strong: true }, { l: 'Refund rate', w: 100, num: true }], [['Team', '2.9%'], ['Business', '1.7%'], ['Starter', '1.2%']], { rowH: 30 });
    const fb = row(a, { ai: 'center', g: 6 }); T(fb, 'Was this right?', 'Caption', { c: 'text/muted', W: 'fill' }); btn(fb, ['Save as test', 'Ghost', 'plus', 'sm']);
    spacer(b, 'v');
    const cb = F(b, { name: 'Composer', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 4, 0, 12], r: 10, fill: 'bg/surface', stroke: 'border/strong' });
    T(cb, 'Ask a test question', 'Body', { c: 'text/muted', W: 'fill' }); iconBtn(cb, 'arrow-up', 'Secondary', 'sm');
  } });
}
add('agentData', 'agentTools', 'agentEvals', 'agentUsage', 'agentModelSelect', 'agentTestPanel');

// ---------------- 12 Skills ----------------
export function skillsImport() {
  const { screen: sc } = K.stateOf(SC.skills, '12a Skills · Import');
  ring(sc, 1237, 75, 79, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'Import skills', desc: 'Bring in skill files from your computer, a stage or a Git repository.', w: 540, y: 90, footer: [['Cancel', 'Ghost'], ['Import 3 skills', 'Primary']], body: (b) => {
    segmented(b, [['Upload'], ['From a stage'], ['From Git']], 0);
    dropZone(b, 'Drop SKILL.md files or a folder', 'Up to 50 files · Markdown with a name and description');
    const l = boxed(b, 'Found');
    const FOUND = [['pricing_rules', '12 rules · 2 examples', ['Success', 'Ready']], ['vendor_onboarding', '6 steps', ['Success', 'Ready']], ['revenue_definitions', 'Already exists · adds version 4', ['Warning', 'Update']], ['notes.txt', 'Not a skill file', ['Neutral', 'Skipped']]];
    FOUND.forEach(([n, d, st], i) => {
      const r = F(l, { name: n, w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], stroke: i === FOUND.length - 1 ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
      I(r, 'file-text', 'text/muted', 14); const c = col(r, { g: 0 }); T(c, n, 'Mono'); T(c, d, 'Caption', { c: 'text/muted' }); U(r, 'Badge', { Tone: st[0], Label: st[1] });
    });
    labeled(b, 'Share with', (c) => sel(c, 'Only me'), 'You can share later. An agent loads a skill only if its owner can read it.');
  } });
}
export function skillsNew() {
  const { screen: sc } = K.stateOf(SC.skills, '12b Skills · New skill');
  ring(sc, 1324, 75, 88, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'New skill', desc: 'Know-how an agent loads when a question needs it.', tile: ['lake', 'book'], w: 840, y: 56,
    footLeft: (f) => T(f, 'Draft saved 2 s ago', 'Caption', { c: 'text/muted' }), footer: [['Cancel', 'Ghost'], ['Test with an agent', 'Secondary', 'play'], ['Publish', 'Primary']], body: (b) => {
      const r = row(b, { g: 16 });
      const l = col(r, { g: 12 });
      field(l, 'Name', 'supplier_scorecard');
      labeled(l, 'When to use it', (c) => textarea(c, ['When someone asks how a supplier is performing, or which supplier to choose.'], 56), 'Agents read this to decide whether to load the skill.');
      labeled(l, 'Share with', (c) => sel(c, 'PROCUREMENT, FINANCE'));
      labeled(l, 'Used by', (c) => { const cr = row(c, { g: 6, ai: 'center' }); U(cr, 'Chip', { Key: '', Value: 'Procurement Q&A', 'Show icon': false }); U(cr, 'Filter chip', { Label: 'Add agent', Icon: 'plus' }); });
      const rr = col(r, { w: 480, g: 6 });
      const th = row(rr, { ai: 'center' }); T(th, 'Steps and rules', 'Caption', { c: 'text/secondary', W: 'fill' }); segmented(th, [['Write'], ['Preview']], 0);
      textarea(rr, ['## Score a supplier', '1. On-time rate from supply_db.deliveries, last 90 days.', '2. Defect rate = returned units / delivered units.', '3. Price change against the contract price.', '', '## Rules', '- Below 92% on time is a risk. Say so first.', '- Compare with the two closest suppliers.', '- Never share contract prices with SALES roles.'], 240, { mono: true, focus: true });
      T(rr, 'Markdown. Name tables and metrics directly; access is checked when the agent runs.', 'Caption', { c: 'text/muted' });
    } });
}
add('skillsImport', 'skillsNew');

// ---------------- 13 Tools ----------------
function toolsBase(name, active) {
  const r = K.screen(name, { area: 'intel', title: 'Tools' });
  header(r.content, { title: 'Tools', desc: 'Actions agents may take. Every call asks for consent unless you allow it.', actions: [['Add MCP server', 'Primary', 'plus']], tabs: [['Built-in', 8], ['MCP servers', 3]], active });
  return r;
}
export function toolsBuiltin() {
  const { content } = toolsBase('13a Tools · Built-in', 0);
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search tools', seg: [['All', 8], ['Read', 5], ['Write', 3]] });
  table(b, [{ l: 'Tool', strong: true, w: 220 }, { l: 'What it does' }, { l: 'Effect', w: 110 }, { l: 'Ask first', w: 110 }, { l: 'Agents using', w: 110, num: true }, { l: 'Allowed', w: 80 }], [
    [{ t: 'run_query', icon: 'terminal' }, 'Run read-only SQL as the person asking', { badge: ['Neutral', 'Read'] }, 'No', '6', { sw: true }],
    [{ t: 'query_semantic_view', icon: 'layers' }, 'Get a metric from a semantic view', { badge: ['Neutral', 'Read'] }, 'No', '6', { sw: true }],
    [{ t: 'describe_table', icon: 'table' }, 'Read column names, types and comments', { badge: ['Neutral', 'Read'] }, 'No', '5', { sw: true }],
    [{ t: 'search_index', icon: 'scan-search' }, 'Search a document index', { badge: ['Neutral', 'Read'] }, 'No', '3', { sw: true }],
    [{ t: 'create_chart', icon: 'chart-column' }, 'Draw a chart in the answer', { badge: ['Neutral', 'Read'] }, 'No', '4', { sw: true }],
    [{ t: 'save_to_workspace', icon: 'save' }, 'Save SQL or a notebook to the person’s workspace', { badge: ['Warning', 'Write'] }, 'Every time', '2', { sw: true }],
    [{ t: 'send_email', icon: 'mail' }, 'Email a summary to people in the company', { badge: ['Warning', 'Write'] }, 'Every time', '1', { sw: true }],
    [{ t: 'schedule_task', icon: 'calendar-clock' }, 'Create a task that runs as the person’s role', { badge: ['Warning', 'Write'] }, 'Every time', '0', { sw: false }]]);
  T(b, 'Built-in tools run inside LakeSpace with the caller’s role. Turning one off removes it from every agent.', 'Caption', { c: 'text/muted' });
}
export function toolsAddServer() {
  const { screen: sc } = K.stateOf(SC.tools, '13b Tools · Add MCP server');
  ring(sc, 1284, 75, 128, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'Add MCP server', desc: 'Agents can call its tools after you choose which ones and how they ask.', tile: ['lake', 'server'], w: 560, y: 64,
    steps: ['Connect', 'Choose tools'], step: 0, footer: [['Cancel', 'Ghost'], ['Next', 'Primary']], body: (b) => {
      field(b, 'Name', 'linear_data');
      labeled(b, 'Transport', (c) => segmented(c, [['HTTP'], ['Stdio']], 0));
      field(b, 'Server URL', 'https://mcp.linear.app/sse');
      labeled(b, 'Sign in', (c) => { const r = row(c, { g: 8 }); choice(r, true, 'OAuth', 'Each person signs in'); choice(r, false, 'Token', 'One shared token, stored encrypted'); }, 'With OAuth, a tool acts as the person who approved the call.');
      const ok = F(b, { name: 'Test result', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 10, p: [10, 12], r: 10, fill: 'status/success-bg' });
      I(ok, 'circle-check', 'status/success', 16); const c = col(ok, { g: 0 }); T(c, 'Connected · 11 tools found', 'Body/Medium'); T(c, '4 read · 6 write · 1 irreversible', 'Caption', { c: 'text/secondary' }); btn(ok, ['Test again', 'Ghost', 'refresh-cw', 'sm']);
    } });
}
export function toolsPermission() {
  const { screen: sc } = K.stateOf(SC.tools, '13c Tools · Tool permission');
  ring(sc, 1218, 466, 100, 32, 4);
  const m = K.popMenu(sc, { name: 'Permission', x: 1100, y: 504, w: 300, items: [], head: (mm) => {
    const h = F(mm, { name: 'Title', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', p: [6, 8, 6, 8] }); T(h, 'create_issue', 'Mono'); T(h, 'Opens an issue in the data team repo', 'Caption', { c: 'text/muted' });
    describedItem(mm, 'Ask every time', 'The person approves each call', { check: true, hover: true });
    describedItem(mm, 'Ask once per chat', 'Approval lasts until the chat ends');
    describedItem(mm, 'Don’t ask', 'Not allowed for write tools on shared agents');
  } });
  menuDivider(m);
  const f = F(m, { name: 'Roles', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [6, 8, 8, 8] });
  T(f, 'Roles that may approve', 'Caption', { c: 'text/muted' }); const r = row(f, { g: 4, ai: 'center' }); for (const t of ['ANALYST', 'DATA_ENG']) U(r, 'Tag', { Label: t }); U(r, 'Filter chip', { Label: 'Role', Icon: 'plus' });
}
add('toolsBuiltin', 'toolsAddServer', 'toolsPermission');

// ---------------- 14 Semantic Views ----------------
export function semNew() {
  const { screen: sc } = K.stateOf(SC.semanticViews, '14a Semantic Views · New view');
  ring(sc, 1320, 75, 92, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'New semantic view', desc: 'Pick the tables. LakeSpace then suggests metrics and dimensions for you to check.', tile: ['lake', 'layers'], w: 640, y: 64,
    steps: ['Tables', 'Relationships', 'Metrics', 'Review'], step: 0, footLeft: (f) => T(f, '3 tables selected', 'Caption', { c: 'text/muted' }), footer: [['Cancel', 'Ghost'], ['Next', 'Primary']], body: (b) => {
      const r = row(b, { g: 8 }); field(r, 'Name', 'returns_analysis'); labeled(r, 'Database', (c) => sel(c, 'default_catalog.sales_db'));
      const t = row(b, { ai: 'center', g: 8 }); set(U(t, 'Input', { State: 'Default', Value: 'Search tables' }), { sizingH: 'fill' }); T(t, 'Only tables ANALYST can read', 'Caption', { c: 'text/muted' });
      const l = boxed(b, 'Tables');
      const TB = [[true, 'orders', '48.2M rows · key order_id'], [true, 'returns', '1.1M rows · key return_id'], [true, 'customers', '2.4M rows · key customer_id'], [false, 'regions', '6 rows · key region_id'], [false, 'products', '18,204 rows · key sku'], [false, 'order_items', '131M rows · key order_id, line_no']];
      TB.forEach(([on, n, d], i) => checkRow(l, on, n, d, { mono: true, icon: 'table', last: i === TB.length - 1 }));
      T(b, 'Masked columns stay masked for every role that queries this view.', 'Caption', { c: 'text/muted' });
    } });
}
add('semNew');

// ---------------- 15 Semantic view detail ----------------
const SEM_TABS = [['Metrics', 22], ['Dimensions', 18], ['Relationships', 3], 'YAML', 'Versions'];
function semBase(name, active, insTab) {
  const r = K.screen(name, { area: 'intel', title: 'Semantic Views', crumbs: ['Semantic Views', 'sales_analytics'], navActive: 'Semantic Views', inspector: insTab !== undefined, inspectorW: 340 });
  header(r.content, { back: true, tile: ['lake', 'layers'], title: 'sales_analytics', badge: ['Success', 'Published'], desc: 'Owner ANALYST · 4 tables · version 12',
    actions: [['Query', 'Secondary', 'terminal'], ['Edit', 'Primary', 'pencil']], tabs: SEM_TABS, active });
  return r;
}
function metricsTable(b) {
  toolbar(b, { search: 'Search metrics', filters: [['Table', 'Any']] });
  table(b, [{ l: 'Metric', strong: true, w: 200 }, { l: 'Definition', mono: true }, { l: 'Format', w: 100 }, { l: 'Used in', w: 120, num: true }], [
    ['net_revenue', 'SUM(orders.amount) - SUM(returns.amount)', 'Currency', '41'], ['orders', 'COUNT(DISTINCT orders.order_id)', 'Number', '28'], ['avg_order_value', 'net_revenue / orders', 'Currency', '17'],
    ['refund_rate', 'SUM(returns.amount) / SUM(orders.amount)', 'Percent', '12'], ['active_customers', 'COUNT(DISTINCT orders.customer_id)', 'Number', '9'], ['gross_margin', '(net_revenue - cogs) / net_revenue', 'Percent', '22']], { selected: 0 });
}
export function semDimensions() {
  const { content } = semBase('15a Semantic View · Dimensions', 1);
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search dimensions', filters: [['Table', 'Any'], 'Type'], actions: [['Add dimension', 'Secondary', 'plus', 'sm']] });
  table(b, [{ l: 'Dimension', strong: true, w: 180 }, { l: 'Column', mono: true, w: 280 }, { l: 'Type', w: 80 }, { l: 'Synonyms' }, { l: 'Access', w: 120 }], [
    ['region', 'regions.region_name', 'Text', { tags: ['area', 'territory'] }, { badge: ['Neutral', 'Everyone'] }],
    ['order_date', 'orders.order_date', 'Date', { tags: ['day', 'purchase date'] }, { badge: ['Neutral', 'Everyone'] }],
    ['order_month', "DATE_TRUNC('month', orders.order_date)", 'Date', { tags: ['month'] }, { badge: ['Neutral', 'Everyone'] }],
    ['plan', 'customers.plan', 'Text', { tags: ['tier', 'subscription'] }, { badge: ['Neutral', 'Everyone'] }],
    ['customer_email', 'customers.email', 'Text', { t: '—' }, { badge: ['Warning', 'Masked'] }],
    ['channel', 'orders.channel', 'Text', { tags: ['source'] }, { badge: ['Neutral', 'Everyone'] }],
    ['return_reason', 'returns.reason', 'Text', { tags: ['why returned'] }, { badge: ['Neutral', 'Everyone'] }],
    ['country', 'customers.country', 'Text', { tags: ['market'] }, { badge: ['Info', 'Row filter'] }]], { footer: 'Showing 1–8 of 18' });
}
export function semRelationships() {
  const { content } = semBase('15b Semantic View · Relationships', 2);
  const b = body(content, { p: [16, 24] });
  const g = F(b, { name: 'Diagram', w: 100, h: 230, W: 'fill', r: 12, fill: 'bg/subtle', stroke: 'border/default', clipC: true });
  const nodes = [['orders', 420, 90, 'order_id · customer_id · region_id', true], ['customers', 40, 24, 'customer_id'], ['regions', 40, 156, 'region_id'], ['returns', 820, 90, 'return_id · order_id']];
  const ctr = (n) => [n[1] + 125, n[2] + 26];
  for (const [a, c, l] of [[0, 1, 'many to one'], [0, 2, 'many to one'], [3, 0, 'many to one']]) {
    const [x1, y1] = ctr(nodes[a]), [x2, y2] = ctr(nodes[c]); V(g, `M${x1} ${y1}L${x2} ${y2}`, { stroke: C['border/strong'], sw: 1.25 });
    const lb = F(g, { name: 'Edge label', w: 60, h: 20, W: 'hug', x: Math.round((x1 + x2) / 2 - 38), y: Math.round((y1 + y2) / 2 - 10), fill: 'bg/surface', stroke: 'border/default', r: 10, dir: 'h', p: [0, 8], ai: 'center', absolute: true }); T(lb, l, 'Caption', { c: 'text/secondary' });
  }
  for (const [n, x, y, k, s] of nodes) {
    const f = F(g, { name: n, w: 250, h: 52, x, y, fill: 'bg/surface', stroke: s ? 'accent/lake' : 'border/default', sw: s ? 1.5 : 1, r: 10, dir: 'h', g: 10, ai: 'center', p: [0, 12], absolute: true });
    U(f, 'Icon tile', { Tone: s ? 'lake' : 'slate', Size: '28', Icon: 'table' }); const c = col(f, { g: 0 }); T(c, n, 'Mono'); T(c, k, 'Caption', { c: 'text/muted' });
  }
  section(b, 'Joins', { count: 3, right: (r) => btn(r, ['Add relationship', 'Secondary', 'plus', 'sm']) });
  table(b, [{ l: 'From', mono: true, w: 180 }, { l: 'To', mono: true, w: 180 }, { l: 'Join on', mono: true }, { l: 'Type', w: 130 }, { l: '', w: 48 }], [
    ['orders', 'customers', 'orders.customer_id = customers.customer_id', 'Many to one', { menu: true }], ['orders', 'regions', 'orders.region_id = regions.region_id', 'Many to one', { menu: true }],
    ['returns', 'orders', 'returns.order_id = orders.order_id', 'Many to one', { menu: true }]]);
}
export function semYaml() {
  const { content } = semBase('15c Semantic View · YAML', 3);
  const tb = F(content, { name: 'YAML toolbar', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 16, 0, 24] });
  T(tb, 'sales_analytics.yaml · version 12', 'Caption', { c: 'text/muted', W: 'fill' }); btn(tb, ['Copy', 'Ghost', 'copy', 'sm']); btn(tb, ['Download', 'Ghost', 'download', 'sm']);
  const ed = F(content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true, stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  code(ed, ['name: sales_analytics', 'description: Orders, revenue and customers by region', 'tables:', '  - name: orders', '    base_table: default_catalog.sales_db.orders', '    primary_key: order_id',
    '  - name: returns', '    base_table: default_catalog.sales_db.returns', 'relationships:', '  - from: returns.order_id', '    to: orders.order_id', '    type: many_to_one', 'metrics:', '  - name: net_revenue',
    '    expr: SUM(orders.amount) - SUM(returns.amount)', '    format: currency', '    synonyms: [revenue, sales, net sales]', '  - name: refund_rate', '    expr: SUM(returns.amount) / SUM(orders.amount)', '    format: percent',
    'dimensions:', '  - name: region', '    expr: regions.region_name', '    synonyms: [area, territory]'], { hl: 14 });
  const sb = F(content, { name: 'Status bar', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 16, 0, 24], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  I(sb, 'circle-check', 'status/success', 12); T(sb, 'Valid · read only. Choose Edit to change it.', 'Caption', { c: 'text/muted', W: 'fill' }); T(sb, 'Ln 15, Col 9', 'Caption', { c: 'text/muted' });
}
export function semVersions() {
  const { content } = semBase('15d Semantic View · Versions', 4);
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search changes', filters: ['Author'], actions: [['Compare', 'Secondary', 'git-compare', 'sm']] });
  table(b, [{ l: 'Version', w: 90, strong: true }, { l: 'Change', strong: true }, { l: 'Author', w: 130 }, { l: 'Published', w: 140 }, { l: '', w: 110 }], [
    ['12', { t: 'Added refund_rate synonyms', sub: '+2 synonyms' }, { t: 'sara', av: ['SM', 'Green'] }, 'Nov 28, 14:02', { badge: ['Success', 'Current'] }],
    ['11', { t: 'net_revenue now subtracts returns', sub: 'Changed 1 metric · 6 dashboards affected' }, { t: 'jon', av: ['JD', 'Amber'] }, 'Nov 20, 09:40', { link: 'Restore' }],
    ['10', { t: 'Joined returns to orders', sub: 'Added 1 table and 1 relationship' }, { t: 'jon', av: ['JD', 'Amber'] }, 'Nov 12, 16:15', { link: 'Restore' }],
    ['9', { t: 'Masked customer_email', sub: 'Changed access on 1 dimension' }, { t: 'priya', av: ['PR', 'Rose'] }, 'Oct 30, 11:02', { link: 'Restore' }],
    ['8', { t: 'Renamed sales to net_revenue', sub: 'Kept "sales" as a synonym' }, { t: 'sara', av: ['SM', 'Green'] }, 'Oct 21, 08:55', { link: 'Restore' }]], { rowH: 44, selected: 1 });
  T(b, 'Restoring publishes the old definition as a new version. Agents and dashboards use it from their next query.', 'Caption', { c: 'text/muted' });
}
function semInspector(ins, active) {
  panelHeader(ins, 'net_revenue', { eyebrow: 'Metric', tile: ['green', 'sigma'], tabs: ['Details', 'Preview', 'Lineage'], active });
  return col(ins, { p: 16, g: 12, H: 'fill' });
}
export function semPreview() {
  const { content, inspector } = semBase('15e Semantic View · Metric preview', 0, 1);
  metricsTable(body(content, { p: [16, 24] }));
  const ib = semInspector(inspector, 1);
  const r = row(ib, { g: 6 }); sel(r, 'by region'); sel(r, 'Last quarter', 120);
  T(ib, 'As ANALYST · 6 rows · 0.4 s', 'Caption', { c: 'text/muted' });
  const max = 4.81;
  for (const [rg, v] of [['North America', 4.81], ['Europe', 3.9], ['Asia Pacific', 3.12], ['Latin America', 1.31], ['Middle East', 0.84], ['Africa', 0.4]]) {
    const rr = col(ib, { g: 4 }); const h = row(rr, { ai: 'center' }); T(h, rg, 'Body', { W: 'fill' }); T(h, `$${v.toFixed(2)}M`, 'Body', { tnum: true });
    const bar = F(rr, { name: 'Bar', w: 100, h: 6, W: 'fill', r: 3, fill: 'bg/muted' }); R(bar, { w: Math.max(4, Math.round(306 * v / max)), h: 6, r: 3, fill: 'chart/1' });
  }
  const c = card(ib, { p: 0, fill: 'bg/subtle' }); code(c, ['SELECT region, net_revenue', 'FROM SEMANTIC sales_analytics', "WHERE order_date >= '2026-07-01'"], { numbers: false, p: [10, 12] });
  btn(ib, ['Open in a SQL file', 'Secondary', 'terminal', 'sm']);
}
export function semLineage() {
  const { content, inspector } = semBase('15f Semantic View · Metric lineage', 0, 2);
  metricsTable(body(content, { p: [16, 24] }));
  const ib = semInspector(inspector, 2);
  T(ib, 'Where net_revenue comes from and where it is used.', 'Caption', { c: 'text/muted' });
  const node = (p, ic, t, s, on) => { const f = F(p, { name: t, w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], r: 8, stroke: on ? 'accent/lake' : 'border/default', fill: on ? 'bg/selected' : 'bg/surface' }); I(f, ic, on ? 'accent/lake' : 'text/muted', 14); const c = col(f, { g: 0 }); T(c, t, 'Mono'); if (s) T(c, s, 'Caption', { c: 'text/muted' }); return f; };
  const joint = (p) => { const j = F(p, { name: 'Joint', w: 100, h: 10, W: 'fill', dir: 'h', jc: 'center' }); R(j, { w: 1, h: 10, fill: 'border/strong' }); };
  T(ib, 'Sources', 'Caption', { c: 'text/secondary' });
  node(ib, 'table', 'sales_db.orders', 'amount'); node(ib, 'table', 'sales_db.returns', 'amount'); joint(ib);
  node(ib, 'sigma', 'net_revenue', 'Metric · version 12', true); joint(ib);
  T(ib, 'Used by', 'Caption', { c: 'text/secondary' });
  for (const [ic, t, s] of [['layout-dashboard', 'Regional sales', 'Dashboard · 4 widgets'], ['message-square', 'Revenue Analyst', 'Agent'], ['file-code', 'margin_by_plan.sql', 'SQL file · sara']]) node(ib, ic, t, s);
  T(ib, '41 places in total. You see the ones ANALYST can open.', 'Caption', { c: 'text/muted' });
}
add('semDimensions', 'semRelationships', 'semYaml', 'semVersions', 'semPreview', 'semLineage');

// ---------------- 16 Business Ontology ----------------
// Focus mode: Order and its neighbours stay lit, the rest dims, and the side panel opens on Order.
function ontBase(name, insTab) {
  const r = K.screen(name, { area: 'intel', title: 'Business Ontology', inspector: true, inspectorW: 320 });
  header(r.content, { title: 'Business Ontology', desc: 'What the business means by each term, how terms relate, and which data stands for them.', actions: [['Releases', 'Secondary', 'git-branch'], ['New concept', 'Primary', 'plus']] });
  SC.ontologyCanvas(r.content, { W: 884, focus: 'Order' });
  panelHeader(r.inspector, 'Order', { eyebrow: 'Business entity · Sales', tile: ['green', 'box'], tabs: ['Details', ['Relations', 4], 'Data'], active: insTab || 0, icons: ['ellipsis', 'x'] });
  r.ib = col(r.inspector, { p: 16, g: 12, H: 'fill' });
  return r;
}
export function ontNewConcept() {
  const { screen: sc } = K.stateOf(SC.ontology, '16a Business Ontology · New concept');
  ring(sc, 1300, 75, 112, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'New concept', desc: 'A business thing people talk about, linked to the data that stands for it.', tile: ['amber', 'truck'], w: 540, y: 72,
    footLeft: (f) => T(f, 'Supply stewards review it before the next release', 'Caption', { c: 'text/muted' }), footer: [['Cancel', 'Ghost'], ['Propose concept', 'Primary']], body: (b) => {
      const r0 = row(b, { g: 8 }); field(r0, 'Name', 'Shipment'); field(r0, 'Domain', 'Supply', 150);
      labeled(b, 'Definition', (c) => textarea(c, ['Parcels sent for an order. One order can ship in parts.'], 52));
      labeled(b, 'Stands for', (c) => { const r = row(c, { g: 6 }); sel(r, 'sales_db.shipments'); sel(r, 'Key: shipment_id', 170); });
      labeled(b, 'Relations', (c) => {
        const l = boxed(c, 'Relations');
        for (const [v, t, last] of [['is part of', 'Order · 1—n'], ['is measured by', 'Freight cost', true]]) {
          const r = F(l, { name: v, w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 12], stroke: last ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
          T(r, 'Shipment', 'Body', { c: 'text/muted', w: 64 }); sel(r, v, 130); sel(r, t); iconBtn(r, 'x', 'Ghost', 'sm');
        }
        btn(c, ['Add relation', 'Ghost', 'plus', 'sm']);
      });
      labeled(b, 'Synonyms', (c) => { const r = row(c, { g: 4, ai: 'center' }); for (const s of ['delivery', 'parcel']) U(r, 'Tag', { Label: s }); U(r, 'Filter chip', { Label: 'Add', Icon: 'plus' }); });
    } });
}
export function ontReleases() {
  const { screen: sc } = K.stateOf(SC.ontology, '16b Business Ontology · Releases');
  ring(sc, 1199, 75, 93, 26);
  K.dim(sc);
  K.drawer(sc, { title: 'Releases', eyebrow: 'Business Ontology', tile: ['lake', 'git-branch'], w: 460, footLeft: (f) => T(f, 'Agents and Astro read the live release', 'Caption', { c: 'text/muted' }), footer: [['Publish v4', 'Primary']], body: (b) => {
    const d = card(b, { g: 8, stroke: 'accent/lake' });
    const h = row(d, { ai: 'center', g: 8 }); T(h, 'v4 · draft', 'Body/Medium', { W: 'fill' }); U(h, 'Badge', { Tone: 'Info', Label: 'Not published' });
    for (const [ic, tc, t] of [['circle-plus', 'status/success', 'Added concept Shipment to Supply'], ['circle-plus', 'status/success', 'Added relation Order ships as Shipment'], ['pencil', 'text/muted', 'Rebound Freight cost after its view changed']]) { const r = row(d, { ai: 'center', g: 8 }); I(r, ic, tc, 14); T(r, t, 'Body', { W: 'fill' }); }
    const ch = row(d, { ai: 'center', g: 6 }); I(ch, 'circle-check', 'status/success', 14); T(ch, 'Checks passed: the graph is consistent and every metric is bound', 'Caption', { c: 'text/muted', W: 'fill' });
    section(b, 'Published');
    const l = boxed(b, 'History');
    const H = [['v3', '7 concepts · 7 relations · 4 domains', 'sara', 'Nov 18', true], ['v2', 'Added Segment and Gross margin', 'jon', 'Oct 30'], ['v1', 'First release · 5 concepts', 'jon', 'Oct 02']];
    H.forEach(([v, t, who, when, cur], i) => {
      const r = F(l, { name: v, w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], stroke: i === H.length - 1 ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
      T(r, v, 'Mono', { w: 24 }); const c = col(r, { g: 0 }); T(c, t, 'Body'); T(c, `${who} · ${when}`, 'Caption', { c: 'text/muted' });
      if (cur) U(r, 'Badge', { Tone: 'Success', Label: 'Live' }); else btn(r, ['Roll back', 'Ghost', null, 'sm']);
    });
  } });
}
export function ontRelations() {
  const { ib } = ontBase('16c Business Ontology · Relations', 1);
  T(ib, 'How Order connects to other concepts. Agents follow these to join data.', 'Caption', { c: 'text/muted', W: 'fill' });
  const l = boxed(ib, 'Relations');
  const RL = [['Customer', 'places', 'Order', '1—n', 'Each customer places many orders'], ['Order', 'contains', 'Product', 'n—n', 'Through sales_db.order_items'], ['Order', 'ships as', 'Shipment', '1—n', 'Draft in v4 · one order, many parcels'], ['Net revenue', 'measures', 'Order', null, 'Bound to sales_analytics.net_revenue']];
  RL.forEach(([a, v, b2, cd, d], i) => {
    const r = F(l, { name: v, w: 100, h: 48, W: 'fill', dir: 'v', g: 2, p: [8, 8, 8, 12], H: 'hug', stroke: i === RL.length - 1 ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
    const t = row(r, { ai: 'center', g: 6 }); T(t, a, 'Body/Medium'); T(t, v, 'Body', { c: 'text/muted' }); T(t, b2, 'Body/Medium'); spacer(t); if (cd) T(t, cd, 'Mono', { c: 'text/muted' }); iconBtn(t, 'ellipsis', 'Ghost', 'sm');
    T(r, d, 'Caption', { c: 'text/muted' });
  });
  btn(ib, ['Add relation', 'Secondary', 'plus', 'sm']);
}
export function ontData() {
  const { ib } = ontBase('16d Business Ontology · Data', 2);
  T(ib, 'The data that stands for Order. Queries run as your role.', 'Caption', { c: 'text/muted', W: 'fill' });
  props(ib, [['Table', 'sales_db.orders'], ['Key', 'order_id'], ['Rows', '48,210,904'], ['Freshness', { badge: ['Success', '2 min ago'] }]], { kw: 80, mono: ['Table', 'Key'] });
  section(ib, 'Metrics', { count: 6 });
  for (const [m, v] of [['net_revenue', 'sales_analytics'], ['orders', 'sales_analytics'], ['avg_order_value', 'sales_analytics']]) { const r = row(ib, { ai: 'center', g: 8 }); I(r, 'sigma', 'text/muted', 14); T(r, m, 'Mono', { W: 'fill' }); T(r, v, 'Caption', { c: 'text/muted' }); }
  section(ib, 'Sample', { right: (r) => T(r, 'As ANALYST', 'Caption', { c: 'text/muted' }) });
  table(ib, [{ l: 'order_id', mono: true }, { l: 'amount', w: 90, num: true }], [['A-918204', '264.00'], ['A-918203', '89.50'], ['A-918202', '1,204.10']], { rowH: 30 });
}
export function ontFocus() {
  const { ib } = ontBase('16e Business Ontology · Focus on a concept', 0);
  T(ib, 'A confirmed purchase by one customer, counted once it is paid. Cancelled and test orders are left out.', 'Body', { c: 'text/secondary', w: 288 });
  const k = row(ib, { g: 8 });
  for (const [l, v, d, dl] of [['Orders · 30 days', '48.2K', 'Up', '+5.2%'], ['Net revenue · 30 days', '$4.82M', 'Up', '+6.4%']]) {
    const c = F(k, { name: l, w: 140, h: 70, fill: 'bg/subtle', stroke: 'border/subtle', r: 10, dir: 'v', g: 4, p: [10, 12] });
    T(c, l, 'Caption', { c: 'text/muted' }); T(c, v, 'Figure/Large'); U(c, 'Trend', { Direction: d, Value: dl });
  }
  section(ib, 'Stands for');
  props(ib, [['Semantic views', 'sales_analytics +2'], ['Tables', 'sales_db.orders +3'], ['Key', 'order_id'], ['Grain', 'One row per order']], { kw: 100, rowH: 26, mono: ['Semantic views', 'Tables', 'Key'] });
  section(ib, 'Trust');
  for (const [ic, tc, t] of [['badge-check', 'status/success', 'Certified by SALES_STEWARD on Nov 18'], ['circle-check', 'status/success', 'Meaning checks passed'], ['circle-check', 'status/success', 'Joins verified on 4 of 4 relations']]) { const r = row(ib, { ai: 'center', g: 8 }); I(r, ic, tc, 14); T(r, t, 'Body', { W: 'fill' }); }
  props(ib, [['Release', 'v3 · Live'], ['Steward', 'SALES_STEWARD']], { kw: 100, rowH: 26, mono: ['Steward'] });
  section(ib, 'Also called');
  const sy = row(ib, { g: 4 }); for (const s of ['purchase', 'sale', 'transaction']) U(sy, 'Tag', { Label: s });
  btn(ib, ['Ask Astro about Order', 'Secondary', 'sparkle', 'sm']);
}
export function ontHoverRelation() {
  let g;
  const { screen: sc } = K.stateOf(() => { g = SC.ontology({ hover: 1 }); }, '16f Business Ontology · Hover on a relation');
  const p = g.pills[1];
  const pop = K.floating(g.cv, { name: 'Relation card', x: Math.round(p.x + p.w / 2 - 150), y: p.y + 28, w: 300, p: 0, g: 0 });
  const b = F(pop, { name: 'Body', w: 300, h: 100, H: 'hug', dir: 'v', g: 10, p: [12, 14] });
  const h = F(b, { name: 'Title', w: 272, h: 20, dir: 'h', ai: 'center', g: 6 });
  T(h, 'Order', 'Body/Medium'); T(h, 'contains', 'Body', { c: 'text/muted' }); T(h, 'Product', 'Body/Medium'); spacer(h); T(h, 'HAS_PART', 'Mono', { c: 'text/muted' });
  T(b, 'Many to many. One order holds 1 to 40 products, and a product appears in many orders.', 'Caption', { c: 'text/secondary', w: 272 });
  props(b, [['Joined through', 'sales_db.order_items'], ['Keys', 'order_id · product_id'], ['Join check', { badge: ['Success', '99.8% of rows match'] }], ['Approved by', 'Sales and Supply']], { kw: 92, rowH: 24, mono: ['Joined through', 'Keys'] });
  const f = F(pop, { name: 'Footer', w: 300, h: 44, dir: 'h', ai: 'center', g: 6, p: [0, 14], stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
  btn(f, ['Open relation', 'Secondary', null, 'sm']); btn(f, ['Ask Astro', 'Ghost', 'sparkle', 'sm']);
  return sc;
}
add('ontNewConcept', 'ontReleases', 'ontRelations', 'ontData', 'ontFocus', 'ontHoverRelation');

// ---------------- 17 AI Search ----------------
export function searchIndexPicker() {
  const { screen: sc } = K.stateOf(SC.aiSearch, '17a AI Search · Index picker');
  ring(sc, 1187, 134, 160, 28);
  const m = K.popMenu(sc, { name: 'Index picker', x: 1071, y: 168, w: 280, items: [], head: (mm) => {
    K.menuSearch(mm, 'Find an index');
    describedItem(mm, 'support_docs', '18,204 chunks · refreshed 1 h ago', { check: true, hover: true, mono: true, icon: 'file-text' });
    describedItem(mm, 'product_catalog', '4,410 chunks · today 06:00', { mono: true, icon: 'table' });
    describedItem(mm, 'contracts', 'Indexing · 62%', { mono: true, icon: 'loader-circle', tag: 'Not ready' });
  } });
  menuDivider(m);
  K.menuList(m, [['Search all indexes', 'layers'], ['New index', 'plus']]);
}
export function searchNewIndex() {
  const { screen: sc } = K.stateOf(SC.aiSearch, '17b AI Search · New index');
  ring(sc, 1315, 75, 97, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'New search index', desc: 'Splits documents or rows into chunks and makes them searchable by meaning.', tile: ['lake', 'scan-search'], w: 580, y: 72,
    footLeft: (f) => T(f, 'About 3,200 files · first build takes about 20 min', 'Caption', { c: 'text/muted' }), footer: [['Cancel', 'Ghost'], ['Create index', 'Primary']], body: (b) => {
      field(b, 'Name', 'hr_policies');
      labeled(b, 'Source', (c) => { const r = row(c, { g: 8 }); choice(r, true, 'Files in a stage', '@docs_stage/hr'); choice(r, false, 'A table column', 'Text column in a table'); });
      const r = row(b, { g: 8 }); labeled(r, 'File types', (c) => sel(c, 'PDF, Markdown, Word')); labeled(r, 'Refresh', (c) => sel(c, 'Every day at 06:00'));
      labeled(b, 'Embedding model', (c) => sel(c, 'voyage-3 · anthropic_main'));
      callout(b, 'Info', 'Results follow each file’s access. People only find text from files their role can read.');
    } });
}
add('searchIndexPicker', 'searchNewIndex');

// ---------------- 18 Entities ----------------
export function entityNew() {
  const { screen: sc } = K.stateOf(SC.entities, '18a Entities · New entity');
  ring(sc, 1314, 75, 98, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'New entity', desc: 'Features describe an entity. Its key joins features to training and serving data.', tile: ['lake', 'fingerprint-pattern'], w: 500, y: 110,
    footer: [['Cancel', 'Ghost'], ['Create entity', 'Primary']], body: (b) => {
      field(b, 'Name', 'warehouse');
      field(b, 'Description', 'A distribution centre that holds stock');
      labeled(b, 'Key columns', (c) => {
        const l = boxed(c, 'Keys');
        const r = F(l, { name: 'Key', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 12] });
        T(r, 'warehouse_id', 'Mono', { W: 'fill' }); sel(r, 'VARCHAR', 110); iconBtn(r, 'x', 'Ghost', 'sm');
        btn(c, ['Add key column', 'Ghost', 'plus', 'sm']);
      }, 'Use two columns when one is not unique, such as store_id and date.');
      labeled(b, 'Owner role', (c) => sel(c, 'ML_ENG'));
    } });
}
add('entityNew');

// ---------------- 19 Feature Store ----------------
function fsBase(name, active) {
  const r = K.screen(name, { area: 'intel', title: 'Feature Store' });
  header(r.content, { title: 'Feature Store', desc: 'Versioned features for training and serving, kept in sync.', actions: [['New feature view', 'Primary', 'plus']], tabs: [['Feature views', 11], ['Features', 71], 'Materialization'], active });
  return r;
}
export function fsFeatures() {
  const { content } = fsBase('19a Feature Store · Features', 1);
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search features', filters: [['Entity', 'customer'], 'Type', 'Feature view'] });
  table(b, [{ l: 'Feature', mono: true, w: 220 }, { l: 'Feature view', mono: true, w: 190 }, { l: 'Type', w: 90 }, { l: 'Description' }, { l: 'Nulls', w: 80, num: true }, { l: 'Models', w: 80, num: true }], [
    ['orders_30d', 'customer_activity_v3', 'INT', 'Orders in the last 30 days', '0%', '3'], ['revenue_90d', 'customer_activity_v3', 'DECIMAL', 'Net revenue in the last 90 days', '0%', '3'],
    ['days_since_last_order', 'customer_activity_v3', 'INT', 'Days since the latest order', '2.1%', '2'], ['support_tickets_30d', 'customer_activity_v3', 'INT', 'Tickets opened in 30 days', '0%', '1'],
    ['plan', 'customer_billing_v2', 'VARCHAR', 'Current plan', '0%', '3'], ['seats', 'customer_billing_v2', 'INT', 'Paid seats', '0.4%', '2'],
    ['late_payments_12m', 'customer_billing_v2', 'INT', 'Invoices paid late in 12 months', '0%', '1'], ['churn_score_prev', 'churn_inputs_v4', 'DOUBLE', 'Last churn score, for drift checks', '8.7%', '0']],
    { footer: 'Showing 1–8 of 41', pageText: 'Page 1 of 6' });
}
export function fsMaterialization() {
  const { content } = fsBase('19b Feature Store · Materialization', 2);
  const b = body(content, { p: [16, 24] });
  stats(b, [['Online store', '4 views', 'in sync'], ['Last 24 h', '96 runs'], ['Failed', '1', null, 'status/danger'], ['Rows written', '18.2M']]);
  section(b, 'Schedules', { desc: 'Each run writes fresh values to the offline table and, when online, to the serving store.' });
  table(b, [{ l: 'Feature view', strong: true, w: 220 }, { l: 'Schedule', w: 130 }, { l: 'Last run', w: 100 }, { l: 'Duration', w: 100, num: true }, { l: 'Rows', w: 100, num: true }, { l: 'Next run' }, { l: 'Status', w: 110 }], [
    ['customer_activity_v3', 'Every 15 min', '09:45', '42 s', '1.2M', '10:00', { badge: ['Success', 'Succeeded'] }],
    ['customer_billing_v2', 'Hourly', '09:00', '1 m 08 s', '2.4M', '10:00', { badge: ['Success', 'Succeeded'] }],
    ['churn_inputs_v4', 'Daily 02:00', 'Running', '—', '—', 'Tomorrow 02:00', { badge: ['Info', 'Running'] }],
    ['store_traffic_v2', 'Daily 03:00', '03:00', '4 m 12 s', '0', 'Tomorrow 03:00', { badge: ['Danger', 'Failed'] }],
    ['product_demand_v1', 'Daily 04:00', '04:00', '2 m 40 s', '18,204', 'Tomorrow 04:00', { badge: ['Success', 'Succeeded'] }]], { selected: 3 });
  const e = card(b, { g: 8, fill: 'bg/subtle' });
  const h = row(e, { ai: 'center', g: 8 }); I(h, 'circle-x', 'status/danger', 14); T(h, 'store_traffic_v2 failed at 03:04', 'Body/Medium', { W: 'fill' }); btn(h, ['Ask Astro', 'Ghost', 'message-square', 'sm']); btn(h, ['Run again', 'Secondary', 'refresh-cw', 'sm']);
  T(e, 'The source table ops_db.store_visits had no rows for Nov 29. Serving keeps the previous values, now 3 days old.', 'Body', { c: 'text/secondary', W: 'fill' });
}
export function fsNewView() {
  const { screen: sc } = K.stateOf(SC.featureStore, '19c Feature Store · New feature view');
  ring(sc, 1277, 75, 135, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'New feature view', desc: 'A set of features computed by one query, for one entity.', tile: ['lake', 'boxes'], w: 680, y: 56,
    steps: ['Source', 'Features', 'Serving'], step: 1, footLeft: (f) => T(f, 'Preview ran as ML_ENG · 0.9 s', 'Caption', { c: 'text/muted' }), footer: [['Back', 'Ghost'], ['Next', 'Primary']], body: (b) => {
      const r = row(b, { g: 8 }); field(r, 'Name', 'customer_support_v1'); labeled(r, 'Entity', (c) => sel(c, 'customer · customer_id'));
      T(b, 'The query returns 5 columns. Choose the ones to keep as features.', 'Caption', { c: 'text/secondary' });
      table(b, [{ l: '', w: 40 }, { l: 'Column', mono: true, w: 190 }, { l: 'Type', w: 90 }, { l: 'Description' }, { l: 'Sample', w: 80, num: true }], [
        [{ check: true }, 'tickets_30d', 'INT', 'Tickets opened in 30 days', '3'], [{ check: true }, 'avg_first_reply_h', 'DOUBLE', 'Average first reply time', '4.2'],
        [{ check: true }, 'csat_90d', 'DOUBLE', 'Satisfaction score, 90 days', '4.6'], [{ check: false }, 'last_agent_name', 'VARCHAR', 'Not useful for models', '—'], [{ check: true }, 'escalations_90d', 'INT', 'Escalated tickets', '0']], { rowH: 32 });
      const s = row(b, { g: 8 }); labeled(s, 'Timestamp column', (c) => sel(c, 'snapshot_date'), 'Keeps training data correct at each point in time.');
      labeled(s, 'Refresh', (c) => sel(c, 'Every hour'));
    } });
}
add('fsFeatures', 'fsMaterialization', 'fsNewView');

// ---------------- 20 ML Models ----------------
export function mlTrain() {
  const { screen: sc } = K.stateOf(SC.mlModels, '20a ML Models · Train model');
  ring(sc, 1309, 75, 103, 26);
  K.dim(sc);
  K.dialog(sc, { title: 'Train a model', desc: 'Runs in an isolated ML worker as your role. Nothing serves until you deploy it.', tile: ['lake', 'brain'], w: 640, y: 56,
    steps: ['Data', 'Model', 'Review'], step: 1, footLeft: (f) => T(f, 'About 18 min on 1 GPU', 'Caption', { c: 'text/muted' }), footer: [['Back', 'Ghost'], ['Next', 'Primary']], body: (b) => {
      const r = row(b, { g: 8 }); field(r, 'Model name', 'churn_model'); labeled(r, 'Version', (c) => sel(c, 'v5 · new version'));
      labeled(b, 'What to predict', (c) => { const rr = row(c, { g: 8 }); choice(rr, true, 'Yes or no', 'churned_30d', { tile: ['lake', 'circle-check'] }); choice(rr, false, 'A number', 'Revenue, demand', { tile: ['green', 'hash'] }); choice(rr, false, 'Over time', 'Forecast by date', { tile: ['amber', 'chart-line'] }); });
      const r2 = row(b, { g: 8 }); labeled(r2, 'Algorithm', (c) => sel(c, 'Gradient boosting')); labeled(r2, 'Optimise for', (c) => sel(c, 'AUC'));
      labeled(b, 'Validation split', (c) => {
        const bar = F(c, { name: 'Split', w: 100, h: 8, W: 'fill', dir: 'h', r: 4, clipC: true, g: 2 }); R(bar, { w: 100, h: 8, W: 'fill', fill: 'chart/1', name: 'Train' }); R(bar, { w: 86, h: 8, fill: 'chart/2', name: 'Validate' }); R(bar, { w: 86, h: 8, fill: 'chart/3', name: 'Test' });
        legend(c, [['Train 70%', C['chart/1']], ['Validate 15%', C['chart/2']], ['Test 15%', C['chart/3']]]);
      }, 'Split by customer, so the same customer never appears in two sets.');
      toggleRow(b, 'Compare with the serving version', 'churn_model v4 · AUC 0.91', true);
    } });
}
export function mlVersionDrawer() {
  const { screen: sc } = K.stateOf(SC.mlModels, '20b ML Models · Model versions');
  ring(sc, 248, 294, 1164, 52, 12);
  K.dim(sc);
  K.drawer(sc, { title: 'churn_model', eyebrow: 'Model · gradient boosting', tile: ['lake', 'brain'], w: 520, tabs: ['Versions', 'Metrics', 'Serving', 'Lineage'], active: 0, icons: ['external-link', 'x'],
    footLeft: (f) => T(f, 'Deploying replaces v4 for every caller', 'Caption', { c: 'text/muted' }), footer: [['Compare', 'Secondary', 'git-compare'], ['Deploy v5', 'Primary']], body: (b) => {
      table(b, [{ l: 'Version', strong: true, w: 80 }, { l: 'Trained', w: 110 }, { l: 'AUC', w: 70, num: true }, { l: 'Recall', w: 80, num: true }, { l: 'Status' }], [
        ['v5', 'Today 09:20', '0.93', '0.81', { badge: ['Info', 'Ready'] }], ['v4', 'Oct 30', '0.91', '0.78', { badge: ['Success', 'Serving'] }], ['v3', 'Sep 14', '0.88', '0.74', { badge: ['Neutral', 'Archived'] }]], { selected: 0 });
      section(b, 'v5 compared with v4');
      const c = card(b, { g: 10 });
      for (const [k, a, z, up] of [['AUC', '0.91', '0.93', true], ['Precision at top 10%', '0.62', '0.66', true], ['Recall', '0.78', '0.81', true], ['p50 latency', '18 ms', '21 ms', false]]) {
        const r = row(c, { ai: 'center', g: 8 }); T(r, k, 'Body', { W: 'fill', c: 'text/secondary' }); T(r, a, 'Body', { tnum: true, c: 'text/muted' }); I(r, 'chevron-right', 'text/muted', 12); T(r, z, 'Body/Medium', { tnum: true, w: 44, align: 'right' }); I(r, up ? 'arrow-up-right' : 'arrow-down-right', up ? 'status/success' : 'status/danger', 14);
      }
      section(b, 'Top features');
      for (const [f, v] of [['days_since_last_order', 0.31], ['support_tickets_30d', 0.22], ['late_payments_12m', 0.14], ['seats', 0.09]]) {
        const r = row(b, { ai: 'center', g: 10 }); T(r, f, 'Mono', { w: 180 }); const bar = F(r, { name: 'Bar', w: 100, h: 6, W: 'fill', r: 3, fill: 'bg/muted' }); R(bar, { w: Math.round(230 * v / 0.31), h: 6, r: 3, fill: 'accent/lake' }); T(r, v.toFixed(2), 'Caption', { c: 'text/secondary', tnum: true });
      }
      T(b, 'Trained on customer_activity_v3 and customer_billing_v2 as of Nov 29. The ML worker signed the artifact.', 'Caption', { c: 'text/muted', W: 'fill' });
    } });
}
add('mlTrain', 'mlVersionDrawer');
