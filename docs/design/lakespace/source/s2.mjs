// Intelligence and Studio screens.
import { F, T, R, I, U, set, C, V } from './lib.mjs';
import { screen, header, tabs, body, row, col, spacer, section, card, metrics, stats, segmented, toolbar, listRow, list, table,
  props, field, selectF, toggleRow, callout, barChart, lineChart, legend, code, tree, divider, avatarStack, panelHeader, btn, iconBtn, floating } from './kit.mjs';

// ---------------- Intelligence ----------------
export function agents() {
  const { content } = screen('10 Agents', { area: 'intel', title: 'Agents', counts: { Agents: 6 } });
  header(content, { title: 'Agents', desc: 'Assistants that answer questions with your governed data.', actions: [['Templates', 'Secondary', 'layout-grid'], ['New agent', 'Primary', 'plus']] });
  const b = body(content);
  metrics(b, [['Active agents', '4', '+1', '1 paused · 1 draft', ['lake', 'message-square']], ['Questions', '3,912', '+14%', 'Last 30 days', ['green', 'message-square']],
    ['Helpful answers', '91%', '+2.3%', 'Rated by users', ['teal', 'circle-check']], ['Avg answer time', '6.4 s', '+0.8 s', 'p50 last 7 days', ['amber', 'timer'], 'down']]);
  section(b, 'Your agents', { desc: 'Each agent answers as the role you use it with.', right: (r) => { segmented(r, [['All', 6], ['Active', 4], ['Paused', 1], ['Drafts', 1]]); btn(r, ['Sort: Most used', 'Secondary', 'list-filter', 'sm']); } });
  list(b, [
    { tile: ['lake', 'message-square'], name: 'Revenue Analyst', desc: 'Answers revenue, margin and region questions', chip: ['layers', 'Source', 'sales_analytics'], stats: [['Questions', '1,204'], ['Helpful', '92%'], ['Avg time', '6.1 s']], status: ['Success', 'Active'], toggle: true },
    { tile: ['green', 'message-square'], name: 'Finance Close Helper', desc: 'Explains month-end variances', chip: ['layers', 'Source', 'finance_close'], stats: [['Questions', '842'], ['Helpful', '89%'], ['Avg time', '7.4 s']], status: ['Success', 'Active'], toggle: true },
    { tile: ['amber', 'message-square'], name: 'Supply Watch', desc: 'Flags stock that runs out in two weeks', chip: ['layers', 'Source', 'inventory'], stats: [['Questions', '610'], ['Helpful', '94%'], ['Avg time', '5.2 s']], status: ['Success', 'Active'], toggle: true },
    { tile: ['teal', 'message-square'], name: 'Customer Health', desc: 'Accounts at risk and why', chip: ['layers', 'Source', 'customer_360'], stats: [['Questions', '1,050'], ['Helpful', '90%'], ['Avg time', '6.8 s']], status: ['Success', 'Active'], toggle: true },
    { tile: ['rose', 'message-square'], name: 'Marketing Mix', desc: 'Spend and return by channel', chip: ['layers', 'Source', 'marketing_spend'], stats: [['Questions', '206'], ['Helpful', '84%'], ['Avg time', '8.0 s']], status: ['Warning', 'Paused'], toggle: false },
    { tile: ['slate', 'message-square'], name: 'Procurement Q&A', desc: 'Supplier terms and lead times', chip: ['layers', 'Source', 'Not set'], stats: [['Questions', '—'], ['Helpful', '—'], ['Avg time', '—']], status: ['Neutral', 'Draft'], toggle: false },
  ]);
}

export function agentDetail() {
  const { content, inspector } = screen('11 Agent · Configuration', { area: 'intel', title: 'Agents', crumbs: ['Agents', 'Revenue Analyst'], navActive: 'Agents', inspector: true, inspectorW: 380 });
  header(content, { back: true, tile: ['lake', 'message-square'], title: 'Revenue Analyst', badge: ['Success', 'Active'], desc: 'Owner ANALYST · 1,204 questions · edited 2 days ago',
    actions: [['Test agent', 'Secondary', 'play'], ['Save changes', 'Primary', 'check']], tabs: ['Instructions', ['Data', 3], ['Tools', 5], 'Evaluations', 'Usage'], active: 0 });
  const b = body(content, { p: [20, 24] });
  const c1 = card(b, { title: 'Instructions', desc: 'How the agent should think and answer. Plain language works best.' });
  const ta = F(c1, { name: 'Instructions text', w: 100, h: 150, W: 'fill', dir: 'v', g: 6, p: [10, 12], r: 8, stroke: 'border/strong' });
  for (const l of ['Answer questions about revenue, margin and orders by region and plan.', 'Use the sales_analytics semantic view first. Only write SQL when a metric is missing.',
    'Always state the period you used. Round money to whole dollars.', 'If a number changed more than 10% week over week, say what drove it.']) T(ta, l, 'Body', { c: 'text/secondary', W: 'fill' });
  const c2 = card(b, { title: 'Starter questions', desc: 'Shown to people the first time they open this agent.', right: (h) => btn(h, ['Add question', 'Ghost', 'plus', 'sm']) });
  for (const q of ['Which region grew fastest last quarter?', 'What is our net revenue this month vs plan?', 'Which plans have the highest refund rate?']) {
    const r = row(c2, { ai: 'center', g: 10, p: [8, 12], r: 8, fill: 'bg/subtle' }); I(r, 'message-square', 'text/muted', 14); T(r, q, 'Body', { W: 'fill' }); iconBtn(r, 'x', 'Ghost', 'sm');
  }
  const c3 = card(b, { title: 'Model', dir: 'v' }); const mr = row(c3, { g: 12 }); selectF(mr, 'Model', 'claude-sonnet-5-5'); selectF(mr, 'Answer length', 'Short with a table'); selectF(mr, 'Runs as', 'Caller role');
  panelHeader(inspector, 'Preview', { eyebrow: 'Test as ANALYST', tile: ['lake', 'play'], icons: ['rotate-ccw', 'x'] });
  const ib = col(inspector, { p: 16, g: 14, H: 'fill', fill: 'bg/subtle' });
  const q = row(ib, { jc: 'max' }); const qb = F(q, { name: 'Bubble', w: 100, h: 36, W: 'hug', H: 'hug', fill: 'action/primary', r: 12, p: [8, 12] }); T(qb, 'Which region grew fastest?', 'Body', { c: 'text/inverse' });
  const a = card(ib, { g: 10 });
  const st = row(a, { ai: 'center', g: 6 }); I(st, 'circle-check', 'status/success', 14); T(st, 'Checked 2 queries · 4 s', 'Caption', { c: 'text/muted' });
  T(a, 'Asia Pacific grew fastest: net revenue rose 18.4% to $3.12M in Q3, led by team plans in Japan and Australia.', 'Body', { w: 316 });
  table(a, [{ l: 'Region', strong: true }, { l: 'Growth', w: 90, num: true }], [['Asia Pacific', '+18.4%'], ['North America', '+12.1%'], ['Europe', '+9.4%']], { rowH: 32 });
  spacer(ib, 'v');
  const cb = F(ib, { name: 'Composer', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 12], r: 10, fill: 'bg/surface', stroke: 'border/strong' });
  T(cb, 'Ask a test question', 'Body', { c: 'text/muted', W: 'fill' }); U(cb, 'Icon button', { Kind: 'Secondary', Size: 'sm', Icon: 'send' });
}

export function skills() {
  const { content } = screen('12 Skills', { area: 'intel', title: 'Skills' });
  header(content, { title: 'Skills', desc: 'Reusable know-how agents can load: steps, rules and examples.', actions: [['Import', 'Secondary', 'upload'], ['New skill', 'Primary', 'plus']] });
  const b = body(content);
  toolbar(b, { search: 'Search skills', seg: [['All', 9], ['Shared', 6], ['Mine', 3]], result: '9 skills' });
  list(b, [
    { tile: ['lake', 'book'], name: 'Month-end close', desc: 'Steps and checks finance runs on day 1', chip: [null, 'Used by', '2 agents'], stats: [['Steps', '7'], ['Uses', '184'], ['Updated', 'Nov 20']], status: ['Success', 'Shared'] },
    { tile: ['green', 'book'], name: 'Revenue definitions', desc: 'Net vs gross, refunds, currency rules', chip: [null, 'Used by', '4 agents'], stats: [['Rules', '12'], ['Uses', '1,022'], ['Updated', 'Nov 02']], status: ['Success', 'Shared'] },
    { tile: ['amber', 'book'], name: 'Stockout triage', desc: 'What to check when stock runs low', chip: [null, 'Used by', '1 agent'], stats: [['Steps', '5'], ['Uses', '96'], ['Updated', 'Oct 28']], status: ['Success', 'Shared'] },
    { tile: ['teal', 'book'], name: 'Churn signals', desc: 'Leading indicators and thresholds', chip: [null, 'Used by', '1 agent'], stats: [['Rules', '8'], ['Uses', '310'], ['Updated', 'Oct 11']], status: ['Neutral', 'Private'] },
    { tile: ['slate', 'book'], name: 'Supplier scorecard', desc: 'Draft, not used yet', chip: [null, 'Used by', 'None'], stats: [['Rules', '3'], ['Uses', '—'], ['Updated', 'Today']], status: ['Neutral', 'Draft'] },
  ]);
}

export function tools() {
  const { content } = screen('13 Tools · MCP servers', { area: 'intel', title: 'Tools' });
  header(content, { title: 'Tools', desc: 'Actions agents may take. Every call asks for consent unless you allow it.', actions: [['Add MCP server', 'Primary', 'plus']], tabs: [['Built-in', 8], ['MCP servers', 3]], active: 1 });
  const b = body(content, { p: [16, 24] });
  list(b, [
    { tile: ['lake', 'server'], name: 'github', desc: 'Issues and pull requests for the data team repo', chip: ['link', 'Transport', 'HTTP'], stats: [['Tools', '14'], ['Calls · 7 d', '312'], ['Errors', '0']], status: ['Success', 'Connected'], toggle: true },
    { tile: ['teal', 'server'], name: 'jira_data_requests', desc: 'Create and update data request tickets', chip: ['link', 'Transport', 'HTTP'], stats: [['Tools', '6'], ['Calls · 7 d', '58'], ['Errors', '2']], status: ['Warning', 'Degraded'], toggle: true },
    { tile: ['slate', 'server'], name: 'local_files', desc: 'Read files in the shared drive', chip: ['link', 'Transport', 'Stdio'], stats: [['Tools', '3'], ['Calls · 7 d', '—'], ['Errors', '—']], status: ['Neutral', 'Off'], toggle: false },
  ]);
  section(b, 'Tools on github', { count: 14, desc: 'Choose which tools agents may call and whether they ask first.' });
  table(b, [{ l: 'Tool', strong: true, w: 220 }, { l: 'What it does' }, { l: 'Effect', w: 110 }, { l: 'Ask first', w: 100 }, { l: 'Allowed', w: 90 }], [
    ['list_issues', 'List open issues with labels', { badge: ['Neutral', 'Read'] }, 'No', { sw: true }],
    ['create_issue', 'Open a new issue', { badge: ['Warning', 'Write'] }, 'Yes', { sw: true }],
    ['comment_on_pr', 'Comment on a pull request', { badge: ['Warning', 'Write'] }, 'Yes', { sw: true }],
    ['merge_pr', 'Merge a pull request', { badge: ['Danger', 'Irreversible'] }, 'Always', { sw: false }]]);
}

export function semanticViews() {
  const { content } = screen('14 Semantic Views', { area: 'intel', title: 'Semantic Views' });
  header(content, { title: 'Semantic Views', desc: 'Business metrics and dimensions defined once and reused everywhere.', actions: [['Ask Astro', 'Secondary', 'message-square'], ['New view', 'Primary', 'plus']] });
  const b = body(content);
  toolbar(b, { search: 'Search views', seg: [['All', 7], ['Published', 5], ['Drafts', 2]], filters: ['Owner'] });
  list(b, [
    { tile: ['lake', 'layers'], name: 'sales_analytics', desc: 'Orders, revenue and customers by region', chip: ['database', 'Tables', '4 in sales_db'], stats: [['Metrics', '22'], ['Dimensions', '18'], ['Queries · 7 d', '3,410']], status: ['Success', 'Published'], statW: 80 },
    { tile: ['green', 'layers'], name: 'finance_close', desc: 'GL, budgets and variances', chip: ['database', 'Tables', '6 in finance_db'], stats: [['Metrics', '15'], ['Dimensions', '9'], ['Queries · 7 d', '1,022']], status: ['Success', 'Published'], statW: 80 },
    { tile: ['amber', 'layers'], name: 'inventory', desc: 'Stock on hand, days of cover', chip: ['database', 'Tables', '3 in supply_db'], stats: [['Metrics', '11'], ['Dimensions', '7'], ['Queries · 7 d', '640']], status: ['Success', 'Published'], statW: 80 },
    { tile: ['teal', 'layers'], name: 'customer_360', desc: 'Accounts, health and usage', chip: ['database', 'Tables', '5 in crm_db'], stats: [['Metrics', '19'], ['Dimensions', '14'], ['Queries · 7 d', '1,880']], status: ['Success', 'Published'], statW: 80 },
    { tile: ['slate', 'layers'], name: 'marketing_spend', desc: 'Spend and return by channel', chip: ['database', 'Tables', '2 in mkt_db'], stats: [['Metrics', '6'], ['Dimensions', '4'], ['Queries · 7 d', '—']], status: ['Neutral', 'Draft'], statW: 80 },
  ]);
}

export function semanticDetail() {
  const { content, inspector } = screen('15 Semantic View · Detail', { area: 'intel', title: 'Semantic Views', crumbs: ['Semantic Views', 'sales_analytics'], navActive: 'Semantic Views', inspector: true, inspectorW: 340 });
  header(content, { back: true, tile: ['lake', 'layers'], title: 'sales_analytics', badge: ['Success', 'Published'], desc: 'Owner ANALYST · 4 tables · version 12',
    actions: [['Query', 'Secondary', 'terminal'], ['Edit', 'Primary', 'pencil']], tabs: [['Metrics', 22], ['Dimensions', 18], ['Relationships', 3], 'YAML', 'Versions'], active: 0 });
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search metrics', filters: [['Table', 'Any']] });
  table(b, [{ l: 'Metric', strong: true, w: 200 }, { l: 'Definition', mono: true }, { l: 'Format', w: 100 }, { l: 'Used in', w: 120, num: true }], [
    ['net_revenue', 'SUM(orders.amount) - SUM(returns.amount)', 'Currency', '41'], ['orders', 'COUNT(DISTINCT orders.order_id)', 'Number', '28'], ['avg_order_value', 'net_revenue / orders', 'Currency', '17'],
    ['refund_rate', 'SUM(returns.amount) / SUM(orders.amount)', 'Percent', '12'], ['active_customers', 'COUNT(DISTINCT orders.customer_id)', 'Number', '9'], ['gross_margin', '(net_revenue - cogs) / net_revenue', 'Percent', '22']], { selected: 0 });
  panelHeader(inspector, 'net_revenue', { eyebrow: 'Metric', tile: ['green', 'sigma'], tabs: ['Details', 'Preview', 'Lineage'] });
  const ib = col(inspector, { p: 16, g: 14 });
  field(ib, 'Display name', 'Net revenue'); field(ib, 'Description', 'Order amount after returns, before tax');
  const cc = card(ib, { p: 0, fill: 'bg/subtle' }); code(cc, ['SUM(orders.amount)', '  - SUM(returns.amount)'], { numbers: false, p: [10, 12] });
  props(ib, [['Format', 'Currency · USD'], ['Synonyms', 'revenue, sales, net sales'], ['Certified', { badge: ['Success', 'Yes'] }]], { kw: 88 });
}

// ---------------- 16 Business Ontology ----------------
// One model, drawn by ontologyCanvas for the page and every 16x state. Domains are regions; concepts are cards
// with their definition, key metric, bound data and trust; relations carry a readable verb and how many on each side.
const ONT_DOMAINS = [
  { name: 'Customers', tone: 'lake', icon: 'users', steward: 'CRM_STEWARD' },
  { name: 'Sales', tone: 'green', icon: 'receipt', steward: 'SALES_STEWARD' },
  { name: 'Supply', tone: 'amber', icon: 'truck', steward: 'SUPPLY_STEWARD' },
  { name: 'Finance', tone: 'teal', icon: 'percent', steward: 'FINANCE_STEWARD' },
];
// name, domain, column, row (2 = Finance band), icon, kind, definition, [metric, value, trend, delta], spark, views, tables, trust, owner
const ONT_CONCEPTS = [
  ['Customer', 0, 0, 0, 'users', 'Business entity', 'Anyone who has paid for at least one order.', ['Active customers', '182.4K', 'Up', '+3.1%'], [4, 5, 5, 6, 6, 7, 8, 8, 9, 10], 2, 3, 'Certified', ['MR', 'Lake']],
  ['Segment', 0, 0, 1, 'layers', 'Dimension', 'Spend tier over 12 months: Gold, Silver or Bronze.', ['Gold share', '14.2%', 'Up', '+0.8 pt'], [6, 6, 7, 6, 7, 7, 8, 7, 8, 8], 1, 1, 'Certified', ['MR', 'Lake']],
  ['Order', 1, 1, 0, 'box', 'Business entity', 'A confirmed purchase by one customer, once paid.', ['Orders · 30 days', '48.2K', 'Up', '+5.2%'], [5, 6, 5, 7, 6, 8, 7, 9, 8, 10], 3, 4, 'Certified', ['SK', 'Green']],
  ['Net revenue', 1, 1, 1, 'sigma', 'Metric', 'Order amount after returns and discounts, pre-tax.', ['Last 30 days', '$4.82M', 'Up', '+6.4%'], [4, 5, 6, 5, 7, 7, 8, 9, 9, 10], 2, 2, 'Certified', ['SK', 'Green']],
  ['Product', 2, 2, 0, 'package', 'Business entity', 'An item we sell, identified by one SKU.', ['Active SKUs', '12,480', 'Flat', '+0.2%'], [70, 71, 71, 72, 72, 73, 72, 73, 74, 74], 2, 3, 'Certified', ['JT', 'Amber']],
  ['Shipment', 2, 2, 1, 'truck', 'Business entity', 'Parcels sent for an order. One order can ship in parts.', ['On time', '94.1%', 'Down', '−1.2 pt'], [9, 9, 8, 9, 8, 8, 7, 8, 7, 7], 1, 2, 'Draft', ['JT', 'Amber']],
  ['Gross margin', 3, 1, 2, 'percent', 'Metric', 'Net revenue less cost of goods and freight, as a share.', ['Last 30 days', '38.6%', 'Up', '+0.9 pt'], [6, 6, 7, 6, 7, 8, 7, 8, 8, 9], 1, 3, 'Certified', ['DL', 'Rose']],
  ['Freight cost', 3, 2, 2, 'receipt', 'Metric', 'What carriers charge to deliver, per order.', ['Per order', '$6.12', 'Flat', '+0.4%'], [60, 61, 61, 62, 61, 62, 62, 61, 62, 62], 1, 2, 'Drift', ['DL', 'Rose']],
];
// from, to, verb, cardinality (null for a metric link), relation type
export const ONT_EDGES = [
  ['Customer', 'Order', 'places', '1—n', 'RELATED_TO'],
  ['Order', 'Product', 'contains', 'n—n', 'HAS_PART'],
  ['Customer', 'Segment', 'belongs to', 'n—1', 'RELATED_TO'],
  ['Net revenue', 'Order', 'measures', null, 'MEASURES'],
  ['Order', 'Shipment', 'ships as', '1—n', 'HAS_PART'],
  ['Gross margin', 'Net revenue', 'derives from', null, 'DERIVES'],
  ['Freight cost', 'Shipment', 'measures', null, 'MEASURES'],
  ['Gross margin', 'Freight cost', 'derives from', null, 'DERIVES'],
];
const ONT_TRUST = { Certified: ['Success', 'Certified'], Draft: ['Neutral', 'Draft · v4'], Drift: ['Warning', 'Drift'] };

/** Draws the ontology graph into `content`. o: { W: canvas width, focus: concept name, hover: edge index }. */
export function ontologyCanvas(content, o = {}) {
  const W = o.W || 1204, M = 20, GAP = 72, PAD = 14, CH = 174, TOP = 52, HEAD = 40, RG = 44;
  const RW = Math.floor((W - 2 * M - 2 * GAP) / 3), CW = RW - 2 * PAD, IW = CW - 28;
  const rx = (c) => M + c * (RW + GAP);
  const rowY = [TOP + HEAD, TOP + HEAD + CH + RG], regionH = HEAD + 2 * CH + RG + PAD;
  const bandY = TOP + regionH + 16, bandH = HEAD + CH + PAD;
  rowY[2] = bandY + HEAD;
  const cv = F(content, { name: 'Graph', w: 100, h: 100, W: 'fill', H: 'fill', fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 0, 0], clipC: true });

  const near = new Set();
  if (o.focus) { near.add(o.focus); for (const [a, b] of ONT_EDGES) { if (a === o.focus) near.add(b); if (b === o.focus) near.add(a); } }
  const lit = (i) => (o.focus ? ONT_EDGES[i][0] === o.focus || ONT_EDGES[i][1] === o.focus : o.hover === i);
  const faded = (name) => o.focus && !near.has(name);

  // Domain regions
  const region = (d, x, y, w, h, count, stewardRight) => {
    const D = ONT_DOMAINS[d];
    R(cv, { name: `Domain · ${D.name}`, w, h, x, y, r: 16, fill: `tile/${D.tone}-bg`, opacity: 0.55, absolute: true });
    const hr = F(cv, { name: `${D.name} label`, w: w - 2 * PAD, h: 24, x: x + PAD, y: y + 10, dir: 'h', ai: 'center', g: 6, absolute: true });
    I(hr, D.icon, `tile/${D.tone}`, 14); T(hr, D.name, 'Title/Section'); T(hr, `${count} concepts`, 'Caption', { c: 'text/muted' });
    if (stewardRight) { spacer(hr); T(hr, D.steward, 'Mono', { c: 'text/muted' }); }
  };
  for (let c = 0; c < 3; c++) region(c, rx(c), TOP, RW, regionH, 2, RW > 300);
  region(3, rx(1), bandY, rx(2) + RW - rx(1), bandH, 2, false);

  const rect = {};
  for (const k of ONT_CONCEPTS) rect[k[0]] = { x: rx(k[2]) + PAD, y: rowY[k[3]], w: CW, h: CH };

  // Relations: straight when aligned, one rounded elbow otherwise
  const labels = [];
  ONT_EDGES.forEach(([a, b, verb, card], i) => {
    const A = rect[a], B = rect[b], on = lit(i), dim = (o.focus && !on) || (o.hover !== undefined && !on);
    const col = on ? C['accent/lake'] : dim ? C['border/default'] : C['border/strong'];
    const st = { stroke: col, sw: on ? 2 : 1.25, dashes: card ? undefined : [4, 3] };
    let path, arrow, lx, ly;
    if (A.y === B.y) {
      const l2r = A.x < B.x, sx = l2r ? A.x + A.w : A.x, ex = l2r ? B.x - 3 : B.x + B.w + 3, y = A.y + 86;
      path = `M${sx} ${y}L${ex} ${y}`; arrow = l2r ? `M${ex - 6} ${y - 4}L${ex} ${y}L${ex - 6} ${y + 4}` : `M${ex + 6} ${y - 4}L${ex} ${y}L${ex + 6} ${y + 4}`;
      lx = (sx + ex) / 2; ly = y;
    } else if (A.x === B.x) {
      const down = A.y < B.y, x = A.x + (A.y >= rowY[2] || B.y >= rowY[2] ? Math.round(A.w * 0.7) : Math.round(A.w / 2));
      const sy = down ? A.y + A.h : A.y, ey = down ? B.y - 3 : B.y + B.h + 3;
      path = `M${x} ${sy}L${x} ${ey}`; arrow = down ? `M${x - 4} ${ey - 6}L${x} ${ey}L${x + 4} ${ey - 6}` : `M${x - 4} ${ey + 6}L${x} ${ey}L${x + 4} ${ey + 6}`;
      lx = x; ly = (sy + ey) / 2;
    } else {
      const sx = A.x + A.w, sy = A.y + 134, ex = B.x - 3, ey = B.y + 52, mx = Math.round((sx + B.x) / 2), r = 10;
      path = `M${sx} ${sy}L${mx - r} ${sy}Q${mx} ${sy} ${mx} ${sy + r}L${mx} ${ey - r}Q${mx} ${ey} ${mx + r} ${ey}L${ex} ${ey}`;
      arrow = `M${ex - 6} ${ey - 4}L${ex} ${ey}L${ex - 6} ${ey + 4}`; lx = mx; ly = (sy + ey) / 2;
    }
    V(cv, path, { ...st, name: `${a} ${verb} ${b}` }); V(cv, arrow, { stroke: col, sw: st.sw, name: 'Arrow' });
    labels.push([verb, card, lx, ly, on, dim]);
  });
  const pills = [];
  for (const [verb, card, lx, ly, on, dim] of labels) {
    const w = Math.round(16 + verb.length * 5.8 + (card ? 26 : 0));
    const p = F(cv, { name: 'Relation label', w, h: 20, W: 'hug', x: Math.round(lx - w / 2), y: Math.round(ly - 10), fill: on ? 'accent/lake-subtle' : 'bg/surface', stroke: on ? 'accent/lake' : 'border/default', r: 10, dir: 'h', g: 6, p: [0, 8], ai: 'center', absolute: true, opacity: dim && o.focus ? 0.5 : 1 });
    T(p, verb, 'Caption', { c: on ? 'accent/lake-strong' : 'text/secondary' }); if (card) T(p, card, 'Mono', { c: on ? 'accent/lake-strong' : 'text/muted' });
    pills.push({ x: Math.round(lx - w / 2), y: Math.round(ly - 10), w });
  }

  // Concept cards
  const spark = (parent, data, w, tone) => {
    const f = F(parent, { name: 'Sparkline', w, h: 24 });
    const mn = Math.min(...data), mx = Math.max(...data), sx = w / (data.length - 1);
    V(f, data.map((v, i) => `${i ? 'L' : 'M'}${(i * sx).toFixed(1)} ${(21 - ((v - mn) / (mx - mn || 1)) * 18).toFixed(1)}`).join(''), { stroke: C[`tile/${tone}`], sw: 1.5 });
  };
  for (const [name, d, , , icon, kind, def, [ml, mv, md, mdl], sp, views, tables, trust, [oi, ot]] of ONT_CONCEPTS) {
    const r0 = rect[name], tone = ONT_DOMAINS[d].tone, isF = o.focus === name;
    const hov = o.hover !== undefined && (ONT_EDGES[o.hover][0] === name || ONT_EDGES[o.hover][1] === name);
    if (isF) R(cv, { name: 'Focus halo', w: CW + 10, h: CH + 10, x: r0.x - 5, y: r0.y - 5, r: 17, fill: 'accent/lake-subtle', absolute: true });
    const c = F(cv, { name, w: CW, h: CH, x: r0.x, y: r0.y, fill: 'bg/surface', stroke: isF || hov ? 'accent/lake' : 'border/default', sw: isF ? 2 : hov ? 1.5 : 1, r: 12, dir: 'v', g: 8, p: [12, 14], absolute: true,
      effects: [{ type: 'dropShadow', color: '#18181B0F', offset: [0, 1], radius: 2 }], opacity: faded(name) ? 0.4 : 1 });
    const h = F(c, { name: 'Head', w: IW, h: 32, dir: 'h', ai: 'center', g: 10 });
    U(h, 'Icon tile', { Tone: tone, Size: '32', Icon: icon });
    const hc = F(h, { name: 'Name', w: IW - 42, h: 32, dir: 'v', jc: 'center' });
    T(hc, name, 'Title/Section'); T(hc, `${kind} · ${ONT_DOMAINS[d].name}`, 'Caption', { c: 'text/muted' });
    const df = F(c, { name: 'Definition', w: IW, h: 28 }); T(df, def, 'Caption', { c: 'text/secondary', w: IW });
    const mb = F(c, { name: 'Key metric', w: IW, h: 46, dir: 'v', g: 2 });
    T(mb, ml, 'Caption', { c: 'text/muted' });
    const mr = F(mb, { name: 'Value', w: IW, h: 28, dir: 'h', ai: 'center', g: 8 });
    T(mr, mv, 'Figure/Large'); U(mr, 'Trend', { Direction: md, Value: mdl }); spacer(mr);
    spark(mr, sp, Math.max(36, Math.min(96, IW - 150)), tone);
    const ft = F(c, { name: 'Footer', w: IW, h: 20, dir: 'h', ai: 'center', g: 4 });
    const [bt, bl] = ONT_TRUST[trust]; U(ft, 'Badge', { Tone: bt, Label: bl }); spacer(ft);
    I(ft, 'layers', 'text/muted', 12); T(ft, String(views), 'Caption', { c: 'text/secondary', tnum: true });
    F(ft, { name: 'gap', w: 4, h: 4 });
    I(ft, 'table', 'text/muted', 12); T(ft, String(tables), 'Caption', { c: 'text/secondary', tnum: true });
    F(ft, { name: 'gap', w: 4, h: 4 });
    U(ft, 'Avatar', { Size: '20', Tone: ot, Initials: oi });
  }

  // Toolbar over the canvas
  const tb = F(cv, { name: 'Canvas toolbar', w: W - 2 * M, h: 28, x: M, y: 12, dir: 'h', ai: 'center', absolute: true });
  toolbar(tb, { search: o.focus ? 'Find a concept' : 'Find a concept, metric or synonym', searchW: o.focus ? 200 : 260, filters: o.focus ? [['Focus', o.focus], ['Domain', 'All']] : [['Domain', 'All'], ['Trust', 'Any'], ['Release', 'v3 · Live']],
    actions: [(r) => segmented(r, ['Graph', 'List'], 0), ['Ask Astro about ' + (o.focus || 'this model'), 'Secondary', 'sparkle', 'sm']] });

  // Legend, minimap and zoom in the free corner under Customers
  const lg = F(cv, { name: 'Legend', w: RW, h: 112, x: rx(0), y: bandY, fill: 'bg/surface', stroke: 'border/default', r: 12, dir: 'v', g: 7, p: [10, 12], absolute: true });
  T(lg, 'How to read this', 'Caption/Medium');
  const lr = (dash, text) => { const r = F(lg, { name: text, w: RW - 24, h: 16, dir: 'h', ai: 'center', g: 8 }); const s = F(r, { name: 'Line', w: 22, h: 16 }); V(s, 'M1 8L21 8', { stroke: C['border/strong'], sw: 1.25, dashes: dash }); T(r, text, 'Caption', { c: 'text/secondary' }); };
  lr(undefined, 'Relationship · 1—n is one to many'); lr([4, 3], 'A metric measures or derives');
  const br = F(lg, { name: 'Trust', w: RW - 24, h: 18, dir: 'h', ai: 'center', g: 4 });
  for (const t of ['Certified', 'Draft', 'Drift']) U(br, 'Badge', { Tone: ONT_TRUST[t][0], Label: t });
  const mmY = bandY + 124, mmW = RW - 40, mmH = bandY + bandH - mmY;
  const mm = F(cv, { name: 'Minimap', w: mmW, h: mmH, x: rx(0), y: mmY, fill: 'bg/surface', stroke: 'border/default', r: 12, absolute: true, clipC: true });
  const s = Math.min((mmW - 16) / W, (mmH - 16) / (bandY + bandH)), ox = Math.round((mmW - W * s) / 2), oy = 8;
  for (let c = 0; c < 3; c++) R(mm, { w: RW * s, h: regionH * s, x: ox + rx(c) * s, y: oy + TOP * s, r: 2, fill: `tile/${ONT_DOMAINS[c].tone}-bg`, absolute: true, name: 'Region' });
  R(mm, { w: (rx(2) + RW - rx(1)) * s, h: bandH * s, x: ox + rx(1) * s, y: oy + bandY * s, r: 2, fill: 'tile/teal-bg', absolute: true, name: 'Region' });
  for (const k of ONT_CONCEPTS) { const q = rect[k[0]]; R(mm, { w: q.w * s, h: q.h * s, x: ox + q.x * s, y: oy + q.y * s, r: 1, fill: o.focus === k[0] ? 'accent/lake' : 'border/strong', absolute: true, name: 'Concept' }); }
  R(mm, { w: W * s + 4, h: (bandY + bandH) * s + 2, x: ox - 2, y: oy - 2, r: 3, fill: null, stroke: 'accent/lake', sw: 1.5, absolute: true, name: 'Viewport' });
  const zm = F(cv, { name: 'Zoom', w: 32, h: mmH, x: rx(0) + RW - 32, y: mmY, fill: 'bg/surface', stroke: 'border/default', r: 12, dir: 'v', g: 2, p: [3, 0], ai: 'center', jc: 'center', absolute: true });
  for (const ic of ['plus', 'minus', 'maximize']) iconBtn(zm, ic, 'Ghost', 'sm');
  return { cv, rect, pills, W };
}

export function ontology(o = {}) {
  const { content } = screen('16 Business Ontology', { area: 'intel', title: 'Business Ontology' });
  header(content, { title: 'Business Ontology', desc: 'What the business means by each term, how terms relate, and which data stands for them.', actions: [['Releases', 'Secondary', 'git-branch'], ['New concept', 'Primary', 'plus']] });
  return ontologyCanvas(content, { W: 1204, hover: o.hover });
}

export function aiSearch() {
  const { content } = screen('17 AI Search', { area: 'intel', title: 'AI Search' });
  header(content, { title: 'AI Search', desc: 'Search documents and tables by meaning. Results respect your role.', actions: [['New index', 'Primary', 'plus']] });
  const b = body(content);
  const sb = F(b, { name: 'Search', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 8, 0, 14], r: 12, stroke: 'border/strong' });
  I(sb, 'search', 'text/muted', 16); T(sb, 'refund policy for damaged items', 'Body', { W: 'fill' }); set(U(sb, 'Select', { Value: 'support_docs' }), { width: 160, height: 28 }); btn(sb, ['Search', 'Primary', null, 'sm']);
  T(b, '8 results in support_docs · 42 ms', 'Caption', { c: 'text/muted' });
  const rs = col(b, { g: 8 });
  for (const [t, s, src, score] of [['Returns and refunds policy', 'Items that arrive damaged can be returned within 30 days for a full refund, including shipping…', 'policies/returns.md', '0.91'],
    ['Courier damage claims', 'If a parcel is damaged in transit, open a claim with the courier before issuing the refund…', 'ops/couriers.md', '0.84'],
    ['Refund approval limits', 'Agents can approve refunds up to $500 without a supervisor…', 'support/limits.md', '0.77']]) {
    const c = card(rs, { g: 4, p: [12, 16] }); const h = row(c, { ai: 'center', g: 8 }); I(h, 'file-text', 'text/muted', 14); T(h, t, 'Body/Medium', { W: 'fill' }); U(h, 'Tag', { Label: `Match ${score}` });
    T(c, s, 'Body', { c: 'text/secondary' }); T(c, src, 'Mono', { c: 'text/muted' });
  }
  section(b, 'Indexes', { count: 3 });
  table(b, [{ l: 'Index', strong: true }, { l: 'Source', w: 220, mono: true }, { l: 'Chunks', w: 120, num: true }, { l: 'Refreshed', w: 140 }, { l: 'Status', w: 120 }], [
    ['support_docs', '@docs_stage/support', '18,204', '1 h ago', { badge: ['Success', 'Ready'] }], ['product_catalog', 'sales_db.products', '4,410', 'Today 06:00', { badge: ['Success', 'Ready'] }],
    ['contracts', '@legal_stage/contracts', '—', 'Building', { badge: ['Info', 'Indexing'] }]]);
}

export function entities() {
  const { content } = screen('18 Entities', { area: 'intel', title: 'Entities' });
  header(content, { title: 'Entities', desc: 'The things features describe, and the keys that identify them.', actions: [['New entity', 'Primary', 'plus']] });
  const b = body(content);
  list(b, [
    { tile: ['lake', 'fingerprint-pattern'], name: 'customer', desc: 'A paying account', chip: ['key-round', 'Key', 'customer_id'], stats: [['Features', '41'], ['Views', '6'], ['Models', '3']], status: ['Success', 'Active'] },
    { tile: ['green', 'fingerprint-pattern'], name: 'product', desc: 'A sellable item', chip: ['key-round', 'Key', 'sku'], stats: [['Features', '18'], ['Views', '3'], ['Models', '1']], status: ['Success', 'Active'] },
    { tile: ['amber', 'fingerprint-pattern'], name: 'store', desc: 'A physical store', chip: ['key-round', 'Key', 'store_id'], stats: [['Features', '12'], ['Views', '2'], ['Models', '1']], status: ['Success', 'Active'] },
    { tile: ['slate', 'fingerprint-pattern'], name: 'supplier', desc: 'Draft, no features yet', chip: ['key-round', 'Key', 'supplier_id'], stats: [['Features', '—'], ['Views', '—'], ['Models', '—']], status: ['Neutral', 'Draft'] },
  ]);
}

export function featureStore() {
  const { content } = screen('19 Feature Store', { area: 'intel', title: 'Feature Store' });
  header(content, { title: 'Feature Store', desc: 'Versioned features for training and serving, kept in sync.', actions: [['New feature view', 'Primary', 'plus']], tabs: [['Feature views', 11], ['Features', 71], 'Materialization'], active: 0 });
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search feature views', filters: [['Entity', 'Any'], 'Owner'] });
  table(b, [{ l: 'Feature view', strong: true, w: 220 }, { l: 'Entity', w: 120 }, { l: 'Features', w: 100, num: true }, { l: 'Freshness', w: 120 }, { l: 'Online', w: 100 }, { l: 'Owner', w: 120 }, { l: 'Status', w: 120 }], [
    ['customer_activity_v3', 'customer', '14', '15 min', 'Yes', 'ML_ENG', { badge: ['Success', 'Fresh'] }], ['customer_billing_v2', 'customer', '9', '1 h', 'Yes', 'ML_ENG', { badge: ['Success', 'Fresh'] }],
    ['product_demand_v1', 'product', '8', '1 d', 'No', 'ML_ENG', { badge: ['Success', 'Fresh'] }], ['store_traffic_v2', 'store', '6', '3 d', 'No', 'ANALYST', { badge: ['Warning', 'Stale'] }],
    ['churn_inputs_v4', 'customer', '31', '1 d', 'Yes', 'ML_ENG', { badge: ['Info', 'Running'] }]], { footer: 'Showing 1–5 of 11' });
}

export function mlModels() {
  const { content } = screen('20 ML Models', { area: 'intel', title: 'ML Models' });
  header(content, { title: 'ML Models', desc: 'Trained models, their versions and where they serve.', actions: [['Train model', 'Primary', 'plus']] });
  const b = body(content);
  metrics(b, [['Serving', '3', null, '2 endpoints · 1 batch', ['lake', 'brain']], ['Predictions', '1.2M', '+9%', 'Last 7 days', ['green', 'zap']], ['Best AUC', '0.91', '+0.02', 'churn_model v4', ['teal', 'chart-line']]]);
  section(b, 'Models', { right: (r) => segmented(r, [['All', 5], ['Serving', 3], ['Training', 1]]) });
  list(b, [
    { tile: ['lake', 'brain'], name: 'churn_model', desc: 'Predicts churn in the next 30 days', chip: [null, 'Version', 'v4 · gradient boosting'], stats: [['AUC', '0.91'], ['Calls · 7 d', '410K'], ['Latency', '18 ms']], status: ['Success', 'Serving'], statW: 72 },
    { tile: ['green', 'brain'], name: 'demand_forecast', desc: 'Daily demand per product and store', chip: [null, 'Version', 'v2 · time series'], stats: [['MAPE', '8.4%'], ['Calls · 7 d', 'Batch'], ['Latency', '—']], status: ['Success', 'Serving'], statW: 72 },
    { tile: ['amber', 'brain'], name: 'lead_scoring', desc: 'Ranks new leads for sales', chip: [null, 'Version', 'v1 · logistic'], stats: [['AUC', '0.82'], ['Calls · 7 d', '21K'], ['Latency', '9 ms']], status: ['Success', 'Serving'], statW: 72 },
    { tile: ['teal', 'brain'], name: 'price_elasticity', desc: 'Price response by category', chip: [null, 'Version', 'v1 · training 64%'], stats: [['R²', '—'], ['Calls · 7 d', '—'], ['Latency', '—']], status: ['Info', 'Training'], statW: 72 },
  ]);
}

// ---------------- Studio ----------------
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

export function studioChat() {
  const { content } = screen('30 Studio · Chat', { area: 'studio', title: 'Studio', crumbs: ['Studio', 'Revenue by region Q3'], customSidebar: studioSide('Chat') });
  const t = F(content, { name: 'Transcript', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', p: [28, 0], g: 18, clipC: true });
  const lane = (n) => F(t, { name: n, w: 720, h: 40, H: 'hug', dir: 'v', g: 12 });
  const q = lane('User turn'); const qr = row(q, { jc: 'max' }); const qb = F(qr, { name: 'Bubble', w: 100, h: 36, W: 'hug', H: 'hug', fill: 'bg/muted', r: 14, p: [9, 14] });
  T(qb, 'Which region grew fastest last quarter, and what drove it?', 'Body');
  const a = lane('Agent turn');
  const hd = row(a, { ai: 'center', g: 8 }); U(hd, 'Icon tile', { Tone: 'lake', Size: '24', Icon: 'message-square' }); T(hd, 'Revenue Analyst', 'Body/Medium'); T(hd, 'as ANALYST', 'Caption', { c: 'text/muted' });
  const steps = row(a, { ai: 'center', g: 6, p: [6, 10], r: 8, fill: 'bg/subtle', W: 'hug' }); I(steps, 'circle-check', 'status/success', 14); T(steps, 'Worked for 9 s · ran 2 queries', 'Caption', { c: 'text/secondary' }); I(steps, 'chevron-down', 'text/muted', 12);
  T(a, 'Asia Pacific grew fastest. Net revenue rose 18.4% to $3.12M in Q3. Most of the gain came from team plans in Japan and Australia, which added 412 new accounts.', 'Body', { w: 720 });
  const ch = card(a, { title: 'Net revenue growth, Q3 vs Q2', right: (r) => { btn(r, ['Add to dashboard', 'Ghost', 'layout-dashboard', 'sm']); iconBtn(r, 'download', 'Ghost', 'sm'); } });
  barChart(ch, [12.1, 9.4, 18.4, 4.2, 6.8, 2.9], { w: 680, h: 120, labels: ['N. America', 'Europe', 'Asia Pacific', 'LatAm', 'Middle East', 'Africa'], highlight: 2, bw: 36 });
  table(a, [{ l: 'Region', strong: true }, { l: 'Q2 revenue', w: 140, num: true }, { l: 'Q3 revenue', w: 140, num: true }, { l: 'Growth', w: 100, num: true }], [
    ['Asia Pacific', '2,635,560', '3,120,904', '+18.4%'], ['North America', '4,292,800', '4,812,330', '+12.1%'], ['Europe', '3,568,700', '3,904,118', '+9.4%']], { rowH: 32 });
  const fb = row(a, { ai: 'center', g: 2 }); iconBtn(fb, 'copy', 'Ghost', 'sm'); iconBtn(fb, 'arrow-up', 'Ghost', 'sm'); iconBtn(fb, 'arrow-down', 'Ghost', 'sm'); T(fb, '  Answer details', 'Caption', { c: 'text/muted' });
  const cw = F(content, { name: 'Composer wrap', w: 100, h: 120, W: 'fill', dir: 'v', ai: 'center', p: [0, 0, 16, 0], g: 8 });
  const box = F(cw, { name: 'Composer', w: 720, h: 88, dir: 'v', g: 10, p: [12, 10, 10, 14], r: 14, stroke: 'border/strong', fill: 'bg/surface', effects: [{ type: 'dropShadow', color: '#18181B0F', offset: [0, 4], radius: 16 }] });
  T(box, 'Ask a follow-up', 'Body', { c: 'text/muted' });
  const br = row(box, { ai: 'center', g: 6 });
  const ag = F(br, { name: 'Agent picker', w: 100, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, fill: 'bg/muted' }); T(ag, 'Revenue Analyst', 'Caption'); I(ag, 'chevron-down', 'text/muted', 12);
  iconBtn(br, 'paperclip', 'Ghost', 'sm'); spacer(br); U(br, 'Icon button', { Kind: 'Secondary', Size: 'sm', Icon: 'send' });
  T(cw, 'Agents can make mistakes. Check important numbers.', 'Caption', { c: 'text/muted' });
}

export function studioNews() {
  const { content } = screen('31 Studio · News', { area: 'studio', title: 'Studio', crumbs: ['Studio', 'News'], customSidebar: studioSide('News') });
  header(content, { title: 'News · Monday, Nov 30', desc: 'What moved in your data overnight, checked against business rules.', actions: [(r) => { iconBtn(r, 'chevron-left', 'Secondary'); iconBtn(r, 'chevron-right', 'Secondary'); }, ['Monitor alerts', 'Secondary', 'bell']] });
  const b = body(content, { dir: 'h', g: 16 });
  const l = col(b, { g: 12 });
  const top = card(l, { g: 10, p: [16, 18] });
  const tr = row(top, { ai: 'center', g: 8 }); U(tr, 'Badge', { Tone: 'Danger', Label: 'Top story' }); T(tr, 'Sales desk · checked 06:10', 'Caption', { c: 'text/muted' });
  T(top, 'Refunds in Europe jumped 41% overnight', 'Title/Page');
  T(top, 'Most refunds came from one courier in Germany. Net revenue for Europe is 3.2% below the weekly plan as a result.', 'Body', { c: 'text/secondary', w: 520 });
  lineChart(top, [{ data: [215, 215, 215, 215, 215, 215, 215], color: C['chart/7'], dash: [4, 3] }, { data: [210, 220, 205, 230, 225, 240, 338], color: C['chart/6'] }], { w: 520, h: 110, labels: ['Tue', 'Thu', 'Sat', 'Mon'] });
  const ar = row(top, { g: 8 }); btn(ar, ['Investigate', 'Primary', 'message-square', 'sm']); btn(ar, ['Read story', 'Secondary', null, 'sm']); btn(ar, ['Dismiss', 'Ghost', null, 'sm']);
  section(l, 'More stories', { count: 4 });
  for (const [tone, lab, t, m] of [['Warning', 'Watch', 'Starter plan churn up for the third week', 'Customer desk · 2 rules checked'], ['Success', 'Good news', 'APAC team plans beat target by 12%', 'Sales desk'],
    ['Info', 'Change', 'Supplier lead times are 4 days shorter', 'Supply desk'], ['Neutral', 'Quiet', 'Inventory steady across stores', 'Supply desk']]) {
    const c = card(l, { dir: 'h', g: 12, p: [12, 14], ai: 'center' }); U(c, 'Badge', { Tone: tone, Label: lab }); const cc = col(c, { g: 0 }); T(cc, t, 'Body/Medium'); T(cc, m, 'Caption', { c: 'text/muted' }); I(c, 'chevron-right', 'text/muted', 14);
  }
  const r = col(b, { w: 300, g: 12 });
  const g = card(r, { title: 'This edition' }); props(g, [['Stories', '5'], ['Rules checked', '38'], ['Numbers watched', '62'], ['Read as', { tags: ['ANALYST'] }]], { kw: 120 });
  const d = card(r, { title: 'Desks', g: 4 });
  for (const [n, c] of [['Sales', 2], ['Customer', 1], ['Supply', 2], ['Finance', 0]]) { const rr = row(d, { ai: 'center', p: [4, 0] }); T(rr, n, 'Body', { W: 'fill' }); U(rr, 'Count', { Value: String(c) }); }
}

export function dataviz() {
  const { content, inspector } = screen('32 Studio · Dashboard editor', { area: 'studio', title: 'Studio', crumbs: ['Studio', 'Dashboards', 'Regional sales'], customSidebar: studioSide('Dashboards'), inspector: true, inspectorW: 300 });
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
  panelHeader(inspector, 'Net revenue by month', { eyebrow: 'Line chart', tile: ['lake', 'chart-line'], tabs: ['Data', 'Style'] });
  const ib = col(inspector, { p: 16, g: 14 });
  selectF(ib, 'Dataset', 'sales_analytics'); selectF(ib, 'X axis', 'order_month');
  const ya = col(ib, { g: 6 }); T(ya, 'Y axis', 'Caption', { c: 'text/secondary' });
  const pp = F(ya, { name: 'Field pill', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, fill: 'bg/muted' }); I(pp, 'sigma', 'text/muted', 14); T(pp, 'net_revenue · Sum', 'Body', { W: 'fill' }); I(pp, 'x', 'text/muted', 12);
  selectF(ib, 'Compare with', 'Same period last year'); toggleRow(ib, 'Show data labels', null, false); toggleRow(ib, 'Smooth line', null, true);
}
