// Access, Operations, Admin, sign in, docs, overlays and states.
import { F, T, R, I, U, set, C, V } from './lib.mjs';
import { wallpaper, screen, header, tabs, body, row, col, spacer, section, card, metrics, stats, segmented, toolbar, listRow, list, table,
  props, field, selectF, toggleRow, callout, barChart, lineChart, legend, code, tree, divider, avatarStack, panelHeader, btn, iconBtn, floating, SCREEN_W } from './kit.mjs';

// ---------------- Access ----------------
export function users() {
  const { content } = screen('40 Users', { area: 'access', title: 'Users', role: 'USER_ADMIN', counts: { Users: 42, Roles: 18 } });
  header(content, { title: 'Users', desc: 'People who can sign in, their default role and the roles they hold.', actions: [['Export', 'Secondary', 'download'], ['Create user', 'Primary', 'user-plus']] });
  const b = body(content);
  toolbar(b, { search: 'Search name or role', seg: [['All', 42], ['Active', 39], ['Locked', 1], ['Service', 2]], filters: ['Default role'] });
  table(b, [{ l: '', w: 44 }, { l: 'User', strong: true }, { l: 'Default role', w: 150 }, { l: 'Other roles', w: 260 }, { l: 'Last sign-in', w: 140 }, { l: 'Status', w: 110 }, { l: '', w: 52 }], [
    [{ check: false }, { av: ['DF', 'Lake'], t: 'dwicky', sub: 'Dwicky Feriansyah' }, 'ANALYST', { tags: ['SALES_READ', 'ML_ENG'] }, 'Today 08:41', { badge: ['Success', 'Active'] }, { menu: true }],
    [{ check: false }, { av: ['SM', 'Green'], t: 'sara', sub: 'Sara Mendes' }, 'FINANCE', { tags: ['FINANCE_STEWARD'] }, 'Today 07:58', { badge: ['Success', 'Active'] }, { menu: true }],
    [{ check: false }, { av: ['JD', 'Amber'], t: 'jon', sub: 'Jon Davies' }, 'SALES_ADMIN', '—', 'Yesterday', { badge: ['Success', 'Active'] }, { menu: true }],
    [{ check: false }, { av: ['PR', 'Rose'], t: 'priya', sub: 'Priya Raman' }, 'ML_ENG', { tags: ['ANALYST'] }, 'Nov 28', { badge: ['Success', 'Active'] }, { menu: true }],
    [{ check: false }, { av: ['MA', 'Slate'], t: 'maya', sub: 'Maya Alvarez' }, 'ANALYST', '—', 'Never', { badge: ['Warning', 'Locked'] }, { menu: true }],
    [{ check: false }, { av: ['RT', 'Slate'], t: 'root', sub: 'System administrator' }, 'ACCOUNTADMIN', '—', 'Nov 12', { badge: ['Neutral', 'Protected'] }, { menu: true }]], { rowH: 52, footer: 'Showing 1–6 of 42' });
}

export function userDetail() {
  const { content } = screen('41 User · Detail', { area: 'access', title: 'Users', crumbs: ['Users', 'sara'], navActive: 'Users', role: 'USER_ADMIN' });
  header(content, { back: true, title: 'sara', badge: ['Success', 'Active'], desc: 'Sara Mendes · signed in today at 07:58', actions: [['Reset password', 'Secondary', 'key-round'], ['Grant role', 'Primary', 'plus']] });
  const b = body(content, { dir: 'h', g: 16 });
  const l = col(b, { w: 340 });
  const c = card(l, { title: 'Profile' });
  props(c, [['Login name', 'sara'], ['Display name', 'Sara Mendes'], ['Default role', 'FINANCE'], ['Created', 'Mar 02, 2025'], ['Studio News', { badge: ['Success', 'On'] }]], { kw: 110 });
  const d = card(l, { title: 'Danger zone', desc: 'Locking stops sign-in right away.' }); const dr = row(d, { g: 8 }); btn(dr, ['Lock user', 'Secondary', 'lock', 'sm']); btn(dr, ['Delete user', 'Danger', 'trash', 'sm']);
  const r = col(b, { g: 10 });
  section(r, 'Roles', { count: 3, desc: 'Only the default role is active at sign-in. Others are switched to from the role menu.' });
  table(r, [{ l: 'Role', strong: true }, { l: 'Granted', w: 140 }, { l: 'By', w: 140 }, { l: 'Default', w: 100 }, { l: '', w: 52 }], [
    [{ icon: 'user-cog', t: 'FINANCE' }, 'Mar 02, 2025', 'jon', { badge: ['Info', 'Default'] }, { menu: true }],
    [{ icon: 'user-cog', t: 'FINANCE_STEWARD' }, 'Jun 18, 2025', 'jon', '—', { menu: true }],
    [{ icon: 'user-cog', t: 'PUBLIC' }, 'Inherited', '—', '—', { menu: true }]]);
  section(r, 'Recent activity');
  for (const [t, m] of [['Ran 14 queries on finance_db', 'Today'], ['Viewed dashboard Close variance', 'Today 08:02'], ['Signed in as FINANCE', 'Today 07:58']]) {
    const it = row(r, { g: 10, ai: 'center' }); R(it, { type: 'ellipse', w: 6, h: 6, fill: 'border/strong' }); T(it, t, 'Body', { W: 'fill' }); T(it, m, 'Caption', { c: 'text/muted' });
  }
}

export function roles() {
  const { content } = screen('42 Roles', { area: 'access', title: 'Roles', role: 'USER_ADMIN', counts: { Users: 42, Roles: 18 } });
  header(content, { title: 'Roles', desc: 'Groups of privileges. People switch between the roles they hold.', actions: [['Ask Astro', 'Secondary', 'message-square'], ['Create role', 'Primary', 'plus']] });
  const b = body(content);
  toolbar(b, { search: 'Search roles', seg: [['All', 18], ['Custom', 15], ['Built-in', 3]] });
  list(b, [
    { tile: ['amber', 'shield'], name: 'ACCOUNTADMIN', desc: 'Full control. Cannot be changed or dropped.', chip: ['lock', 'Type', 'Protected'], stats: [['Members', '1'], ['Privileges', 'All'], ['Nested', '—']], status: ['Neutral', 'Built-in'], menu: false },
    { tile: ['lake', 'user-cog'], name: 'ANALYST', desc: 'Read sales and finance marts', chip: [null, 'Type', 'Custom'], stats: [['Members', '24'], ['Privileges', '38'], ['Nested', '1']], status: ['Success', 'In use'] },
    { tile: ['green', 'user-cog'], name: 'FINANCE', desc: 'Finance marts and budgets', chip: [null, 'Type', 'Custom'], stats: [['Members', '6'], ['Privileges', '22'], ['Nested', '—']], status: ['Success', 'In use'] },
    { tile: ['rose', 'user-cog'], name: 'ML_ENG', desc: 'Train and serve models', chip: [null, 'Type', 'Custom'], stats: [['Members', '4'], ['Privileges', '15'], ['Nested', '1']], status: ['Success', 'In use'] },
    { tile: ['slate', 'user-cog'], name: 'SALES_EU', desc: 'European sales, row filtered', chip: [null, 'Type', 'Custom'], stats: [['Members', '0'], ['Privileges', '4'], ['Nested', '—']], status: ['Neutral', 'Unused'] },
  ]);
}

export function roleDetail() {
  const { content } = screen('43 Role · Detail', { area: 'access', title: 'Roles', crumbs: ['Roles', 'ANALYST'], navActive: 'Roles', role: 'USER_ADMIN' });
  header(content, { back: true, title: 'ANALYST', badge: ['Success', 'In use'], desc: 'Custom role · 24 members · created by jon', actions: [['Ask Astro', 'Secondary', 'message-square'], ['Add privilege', 'Primary', 'plus']],
    tabs: [['Privileges', 38], ['Members', 24], ['Nested roles', 1]], active: 0 });
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search objects', seg: [['All', 38], ['Tables', 24], ['Databases', 6], ['Stages', 4], ['Other', 4]] });
  table(b, [{ l: 'Object', strong: true, mono: true }, { l: 'Kind', w: 120 }, { l: 'Privilege', w: 140 }, { l: 'Catalog', w: 170, mono: true }, { l: 'Can grant', w: 110 }, { l: '', w: 52 }], [
    ['sales_db.orders', 'Table', 'SELECT', 'default_catalog', 'No', { menu: true }], ['sales_db.customers', 'Table', 'SELECT', 'default_catalog', 'No', { menu: true }],
    ['finance_db.*', 'Database', 'SELECT', 'default_catalog', 'No', { menu: true }], ['@raw_stage', 'Stage', 'USAGE', 'default_catalog', 'No', { menu: true }],
    ['snowflake_prod', 'Catalog', 'USAGE', '—', 'No', { menu: true }], ['sales_analytics', 'Semantic view', 'SELECT', 'default_catalog', 'Yes', { menu: true }]], { footer: 'Showing 1–6 of 38' });
}

export function dataAccess() {
  const { content, inspector } = screen('44 Data Access', { area: 'access', title: 'Data Access', role: 'SECURITY_ADMIN', inspector: true, inspectorW: 360 });
  header(content, { title: 'Data Access', badge: ['Success', 'Enforcing'], desc: 'Who can see which data. Every rule applies to every query, agent and dashboard.',
    actions: [['New rule', 'Primary', 'plus']], tabs: [['Rules', 31], 'Check access', 'History'], active: 0 });
  const b = body(content, { p: [16, 24] });
  const rr = row(b, { g: 12 });
  for (const [t, d, i, tone] of [['Let a role use a table', 'Read or write one table', 'table', 'lake'], ['Show only some rows', 'Filter by a column value', 'rows-3', 'teal'], ['Hide a sensitive column', 'Mask, hash or blank it', 'eye-off', 'amber']]) {
    const c = card(rr, { dir: 'h', g: 10, p: [12, 14], ai: 'center' }); U(c, 'Icon tile', { Tone: tone, Size: '28', Icon: i }); const cc = col(c, { g: 0 }); T(cc, t, 'Body/Medium'); T(cc, d, 'Caption', { c: 'text/muted' });
  }
  toolbar(b, { search: 'Search rules', seg: [['All', 31], ['Allow', 18], ['Row filters', 7], ['Masks', 6]], filters: [['Database', 'sales_db']] });
  table(b, [{ l: 'Rule', strong: true, mono: true }, { l: 'Kind', w: 120 }, { l: 'Applies to', w: 200, mono: true }, { l: 'Roles', w: 200 }, { l: '', w: 52 }], [
    ['orders_email_mask', { badge: ['Warning', 'Mask'] }, 'orders.email', { tags: ['ANALYST', 'SALES_READ'] }, { menu: true }],
    ['orders_region_eu', { badge: ['Info', 'Row filter'] }, 'region_id IN (1, 2)', { tags: ['SALES_EU'] }, { menu: true }],
    ['orders_read', { badge: ['Success', 'Allow'] }, 'orders · SELECT', { tags: ['ANALYST', 'FINANCE'] }, { menu: true }],
    ['customers_phone_mask', { badge: ['Warning', 'Mask'] }, 'customers.phone', { tags: ['ANALYST'] }, { menu: true }]], { selected: 0 });
  panelHeader(inspector, 'orders_email_mask', { eyebrow: 'Mask · sales_db.orders', tile: ['amber', 'eye-off'], tabs: ['Rule', 'Preview'] });
  const ib = col(inspector, { p: 16, g: 14 });
  selectF(ib, 'Column', 'email'); selectF(ib, 'For roles', 'ANALYST, SALES_READ'); selectF(ib, 'Show values as', 'xxxx (fully hidden)'); selectF(ib, 'Except roles', 'FINANCE_STEWARD');
  T(ib, 'Preview as ANALYST', 'Title/Section');
  table(ib, [{ l: 'order_id', w: 90, mono: true }, { l: 'email', mono: true }, { l: 'amount', w: 80, num: true }], [['48211', { t: 'xxxx', c: 'status/warning' }, '264.00'], ['48212', { t: 'xxxx', c: 'status/warning' }, '81.50']], { rowH: 32 });
  callout(ib, 'Info', 'Changes apply to new queries within a minute.');
}

export function audit() {
  const { content } = screen('45 Audit', { area: 'access', title: 'Audit', role: 'SECURITY_ADMIN' });
  header(content, { title: 'Audit', desc: 'Every governed action and refusal, with who ran it and as which role.', actions: [['Export', 'Secondary', 'download']] });
  const b = body(content);
  toolbar(b, { search: 'Search SQL, user or object', seg: [['All'], ['Allowed'], ['Masked'], ['Refused']], filters: [['Period', 'Last 24 hours'], 'User'], result: '12,480 events' });
  table(b, [{ l: 'Time', w: 130, mono: true }, { l: 'User', w: 170 }, { l: 'Role', w: 130 }, { l: 'Action', mono: true }, { l: 'Result', w: 110 }, { l: 'Rows', w: 90, num: true }], [
    ['09:12:04', { av: ['DF', 'Lake'], t: 'dwicky' }, 'ANALYST', 'SELECT … FROM sales_db.orders', { badge: ['Success', 'Allowed'] }, '12'],
    ['09:11:51', { av: ['PR', 'Rose'], t: 'priya' }, 'ML_ENG', 'SELECT email FROM crm_db.customers', { badge: ['Warning', 'Masked'] }, '500'],
    ['09:10:22', { av: ['JD', 'Amber'], t: 'jon' }, 'SALES_ADMIN', 'GRANT SELECT ON finance_db.* TO ROLE …', { badge: ['Danger', 'Refused'] }, '—'],
    ['09:08:10', { av: ['RA', 'Lake'], t: 'Revenue Analyst' }, 'ANALYST', 'Query semantic view sales_analytics', { badge: ['Success', 'Allowed'] }, '6'],
    ['09:05:44', { av: ['SM', 'Green'], t: 'sara' }, 'FINANCE', 'Sign in', { badge: ['Success', 'Allowed'] }, '—'],
    ['09:01:03', { av: ['NS', 'Slate'], t: 'lakespace_svc' }, 'SERVICE', 'Task daily_revenue_rollup · extract_orders', { badge: ['Success', 'Allowed'] }, '48,210']], { selected: 2, footer: 'Showing 1–6 of 12,480' });
}

// ---------------- Operations ----------------
export function aiMonitoring() {
  const { content } = screen('50 AI Monitoring', { area: 'ops', title: 'AI Monitoring', role: 'OPS_ADMIN' });
  header(content, { title: 'AI Monitoring', desc: 'Token use by model, action and person.', actions: [(r) => set(U(r, 'Select', { Value: 'Last 7 days' }), { width: 140, height: 28 }), ['Export', 'Secondary', 'download']] });
  const b = body(content);
  metrics(b, [['Tokens', '18.4M', '+12%', 'Input 14.1M · output 4.3M', ['lake', 'cpu']], ['Activities', '9,812', '+6%', 'Agent, SQL and embeddings', ['green', 'activity']], ['Token coverage', '98.6%', '+0.3%', 'Activities with usage', ['teal', 'circle-check']]]);
  const r = row(b, { g: 16 });
  const c = card(r, { title: 'Daily tokens', right: (h) => legend(h, [['Input', C['chart/1']], ['Output', C['chart/2']]]) });
  lineChart(c, [{ data: [1.8, 2.1, 1.9, 2.6, 2.4, 2.9, 2.4], color: C['chart/1'] }, { data: [0.5, 0.6, 0.55, 0.8, 0.7, 0.9, 0.7], color: C['chart/2'] }], { w: 600, h: 150, labels: ['Nov 24', 'Nov 26', 'Nov 28', 'Nov 30'] });
  const t = card(r, { title: 'By model', w: 360 });
  for (const [n, v, p] of [['claude-sonnet-5-5', '9.8M', 1], ['claude-haiku-5-5', '5.1M', 0.52], ['embed-v3', '2.6M', 0.27], ['Other', '0.9M', 0.09]]) {
    const rr = col(t, { g: 4 }); const h = row(rr, { ai: 'center' }); T(h, n, 'Mono', { c: 'text/primary', W: 'fill' }); T(h, v, 'Body', { tnum: true });
    const tr = F(rr, { name: 'Track', w: 100, h: 6, W: 'fill', fill: 'bg/muted', r: 3 }); R(tr, { w: 320 * p, h: 6, fill: 'chart/1', r: 3 });
  }
  section(b, 'By action');
  table(b, [{ l: 'Action', strong: true }, { l: 'Activities', w: 120, num: true }, { l: 'Input', w: 120, num: true }, { l: 'Output', w: 120, num: true }, { l: 'Total', w: 120, num: true }], [
    ['Agent chat', '4,210', '8.2M', '2.9M', '11.1M'], ['Semantic view questions', '2,880', '3.4M', '0.8M', '4.2M'], ['SQL help from Astro', '1,402', '1.6M', '0.4M', '2.0M'], ['Embeddings', '1,320', '0.9M', '—', '0.9M']]);
}

export function queries() {
  const { content } = screen('51 Queries', { area: 'ops', title: 'Queries', role: 'OPS_ADMIN' });
  header(content, { title: 'Queries', desc: 'Running queries, history, cost and Autopilot advice.', actions: [['Ask Astro', 'Secondary', 'message-square']], tabs: [['Running now', 7], 'History', 'Cost', ['Autopilot', 3]], active: 0 });
  const b = body(content, { p: [16, 24] });
  stats(b, [['Running', '7'], ['Queued', '2'], ['Slower than 30 s', '1', 'needs a look', 'status/warning'], ['Connections', '64', 'of 512']]);
  toolbar(b, { search: 'Search SQL', filters: ['User', 'Database'], result: 'Refreshes every 5 s' });
  table(b, [{ l: 'User', w: 180 }, { l: 'Database', w: 120, mono: true }, { l: 'Query', mono: true }, { l: 'State', w: 110 }, { l: 'Time', w: 90, num: true }, { l: '', w: 80 }], [
    [{ av: ['NS', 'Slate'], t: 'lakespace_svc' }, 'finance_db', 'INSERT INTO daily_revenue SELECT …', { badge: ['Info', 'Running'] }, '1m 54s', { link: 'Stop', lc: 'status/danger' }],
    [{ av: ['PR', 'Rose'], t: 'priya' }, 'ml_db', 'SELECT * FROM churn_inputs_v4 …', { badge: ['Warning', 'Slow'] }, '42s', { link: 'Stop', lc: 'status/danger' }],
    [{ av: ['DF', 'Lake'], t: 'dwicky' }, 'sales_db', 'SELECT region_name, SUM(amount) …', { badge: ['Info', 'Running'] }, '3s', { link: 'Stop', lc: 'status/danger' }],
    [{ av: ['RA', 'Lake'], t: 'Revenue Analyst' }, 'sales_db', 'SELECT … FROM sales_analytics', { badge: ['Info', 'Running'] }, '1s', { link: 'Stop', lc: 'status/danger' }],
    [{ av: ['SM', 'Green'], t: 'sara' }, 'finance_db', 'SELECT cost_center, budget …', { badge: ['Neutral', 'Queued'] }, '—', { link: 'Cancel', lc: 'text/secondary' }]]);
}

export function loads() {
  const { content } = screen('52 Data Loads', { area: 'ops', title: 'Data Loads', role: 'OPS_ADMIN' });
  header(content, { title: 'Data Loads', desc: 'Stream, broker and stage loads with progress and errors.', actions: [['Refresh', 'Secondary', 'refresh-cw']] });
  const b = body(content);
  toolbar(b, { search: 'Search label or table', seg: [['All', 86], ['Loading', 3], ['Finished', 82], ['Failed', 1]], result: 'Today' });
  table(b, [{ l: 'Label', strong: true, mono: true }, { l: 'Target', w: 180, mono: true }, { l: 'Type', w: 90 }, { l: 'Status', w: 110 }, { l: 'Progress', w: 150 }, { l: 'Rows', w: 100, num: true }, { l: 'Duration', w: 90, num: true }], [
    ['orders_2026_11_load', 'sales_db.orders', 'Stage', { badge: ['Info', 'Loading'] }, { bar: 0.64, bt: '64%' }, '30.8M', '6m 12s'],
    ['events_stream_eu', 'events_db.events', 'Stream', { badge: ['Success', 'Finished'] }, { bar: 1, bt: '100%', barC: 'status/success' }, '2.1M', '48s'],
    ['crm_sync_1500', 'crm_db.accounts', 'Broker', { badge: ['Success', 'Finished'] }, { bar: 1, bt: '100%', barC: 'status/success' }, '18,204', '12s'],
    ['returns_backfill', 'sales_db.returns', 'Stage', { badge: ['Danger', 'Failed'] }, { bar: 0.12, bt: '12%', barC: 'status/danger' }, '41,002', '1m 03s']], { selected: 3 });
  const err = card(b, { g: 8, fill: 'status/danger-bg', stroke: null });
  const er = row(err, { ai: 'center', g: 8 }); I(er, 'circle-x', 'status/danger', 16); T(er, 'returns_backfill stopped at row 41,002', 'Body/Medium');
  T(err, 'Column return_reason has a value longer than 64 characters. Shorten it in the source file or widen the column, then retry.', 'Body', { c: 'text/secondary' });
  const ea = row(err, { g: 8 }); btn(ea, ['Retry load', 'Secondary', 'refresh-cw', 'sm']); btn(ea, ['Fix with Astro', 'Ghost', 'message-square', 'sm']);
}

export function cluster() {
  const { content } = screen('53 Cluster Monitor', { area: 'ops', title: 'Cluster Monitor', role: 'OPS_ADMIN' });
  header(content, { title: 'Cluster Monitor', badge: ['Warning', '1 warning'], desc: 'Services, query health and nodes.', actions: [['Refresh', 'Secondary', 'refresh-cw']] });
  const b = body(content);
  const sv = row(b, { g: 12 });
  for (const [n, d, tone] of [['Session store', 'p99 2 ms · 41% memory', 'Success'], ['Scheduler', '18 tasks queued', 'Success'], ['Workers', '4 of 4 ready', 'Success'], ['Notebook sandbox', '3 runtimes active', 'Success']]) {
    const c = card(sv, { g: 4, p: [12, 14] }); const h = row(c, { ai: 'center' }); T(h, n, 'Body/Medium', { W: 'fill' }); U(h, 'Badge', { Tone: tone, Label: 'Healthy' }); T(c, d, 'Caption', { c: 'text/muted' });
  }
  section(b, 'Query health', { desc: 'Last hour' });
  stats(b, [['Success rate', '99.4%'], ['Failed', '41'], ['Slow', '6'], ['Average', '212 ms'], ['p95', '1.4 s'], ['p99', '3.8 s']]);
  const r = row(b, { g: 16 });
  const fe = col(r, { g: 10 }); section(fe, 'Frontends', { count: 3 });
  table(fe, [{ l: 'Host', strong: true, mono: true }, { l: 'Role', w: 100 }, { l: 'Heartbeat', w: 110 }, { l: 'State', w: 100 }], [
    ['fe-1:9030', 'Leader', '2 s ago', { badge: ['Success', 'Alive'] }], ['fe-2:9030', 'Follower', '2 s ago', { badge: ['Success', 'Alive'] }], ['fe-3:9030', 'Follower', '3 s ago', { badge: ['Success', 'Alive'] }]]);
  const be = col(r, { g: 10 }); section(be, 'Backends', { count: 3 });
  table(be, [{ l: 'Host', strong: true, mono: true }, { l: 'Disk', w: 130 }, { l: 'Heartbeat', w: 100 }, { l: 'State', w: 110 }], [
    ['be-1:9060', { bar: 0.62, bt: '62%' }, '1 s ago', { badge: ['Success', 'Alive'] }], ['be-2:9060', { bar: 0.58, bt: '58%' }, '1 s ago', { badge: ['Success', 'Alive'] }],
    ['be-3:9060', { bar: 0.87, bt: '87%', barC: 'status/warning' }, '2 s ago', { badge: ['Warning', 'Disk high'] }]]);
}

export function health() {
  const { content } = screen('54 Production Health', { area: 'ops', title: 'Production Health', role: 'OPS_ADMIN' });
  header(content, { title: 'Production Health', badge: ['Warning', 'Degraded'], desc: 'Alert rules and the production readiness audit.', actions: [['Refresh', 'Secondary', 'refresh-cw']] });
  const b = body(content);
  stats(b, [['Critical', '0'], ['Warnings', '2', '', 'status/warning'], ['No data', '1'], ['Rules', '9']]);
  section(b, 'Alert rules', { count: 9 });
  table(b, [{ l: 'Rule', strong: true }, { l: 'Signal', w: 240, mono: true }, { l: 'Threshold', w: 120 }, { l: 'Now', w: 100, num: true }, { l: 'State', w: 120 }], [
    ['Backend disk usage', 'be.disk_used_pct', 'Above 85%', '87%', { badge: ['Warning', 'Warning'] }], ['Freshness of orders', 'freshness.orders_minutes', 'Above 60 min', '74 min', { badge: ['Warning', 'Warning'] }],
    ['Task failure rate', 'tasks.failed_ratio_1h', 'Above 5%', '2.8%', { badge: ['Success', 'OK'] }], ['Session store latency', 'redis.p99_ms', 'Above 20 ms', '2 ms', { badge: ['Success', 'OK'] }],
    ['Model endpoint errors', 'ai.provider_error_rate', 'Above 2%', '—', { badge: ['Neutral', 'No data'] }]]);
  section(b, 'Readiness audit', { desc: 'Read only. Checked every hour.' });
  const a = col(b, { g: 8 });
  callout(a, 'Success', 'Backups ran in the last 24 hours and were restored in a drill on Nov 28.');
  callout(a, 'Warning', 'The TLS certificate for the console expires in 21 days. Renew it before Dec 21.');
}

export function migration() {
  const { content } = screen('55 Migration', { area: 'ops', title: 'Migration', role: 'OPS_ADMIN' });
  header(content, { title: 'Migrate databases', desc: 'Copy databases from another StarRocks cluster into this one.' });
  const b = body(content, { dir: 'h', g: 28, p: [8, 24, 24, 24] });
  const st = col(b, { w: 220, g: 4 });
  [['Source connection', 'done'], ['Choose databases', 'active'], ['Review and run', ''], ['Job status', '']].forEach(([l, s], i) => {
    const r = F(st, { name: l, w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 10], r: 8, fill: s === 'active' ? 'bg/emphasis' : null });
    const d = F(r, { name: 'Marker', w: 20, h: 20, r: 10, dir: 'h', ai: 'center', jc: 'center', fill: s === 'done' ? 'status/success-bg' : s === 'active' ? 'action/primary' : 'bg/muted' });
    if (s === 'done') I(d, 'check', 'status/success', 12); else T(d, String(i + 1), 'Caption/Medium', { c: s === 'active' ? 'text/inverse' : 'text/muted' });
    T(r, l, s === 'active' ? 'Body/Medium' : 'Body', { c: s ? 'text/primary' : 'text/muted' });
  });
  const f = col(b, { g: 14 });
  const src = card(f, { dir: 'h', g: 10, p: [12, 14], ai: 'center' }); U(src, 'Icon tile', { Tone: 'slate', Size: '28', Icon: 'server' });
  const sc = col(src, { g: 0 }); T(sc, 'legacy_cluster', 'Body/Medium'); T(sc, 'Signed in as migrator · 9 databases', 'Caption', { c: 'text/muted' }); btn(src, ['Change', 'Ghost', null, 'sm']);
  section(f, 'Choose databases', { desc: '3 of 9 selected · 66 GB', right: (r) => { btn(r, ['Select all', 'Ghost', null, 'sm']); btn(r, ['Clear', 'Ghost', null, 'sm']); } });
  table(f, [{ l: '', w: 44 }, { l: 'Database', strong: true, mono: true }, { l: 'Tables', w: 90, num: true }, { l: 'Size', w: 100, num: true }, { l: 'Needs attention', w: 240 }], [
    [{ check: true }, 'sales_db', '14', '42 GB', '—'], [{ check: true }, 'finance_db', '22', '18 GB', { badge: ['Warning', '2 views use old syntax'] }],
    [{ check: true }, 'crm_db', '9', '6 GB', '—'], [{ check: false }, 'scratch_db', '61', '3 GB', '—'], [{ check: false }, 'archive_2019', '4', '210 GB', '—']]);
  const fa = row(f, { g: 8, jc: 'max' }); btn(fa, ['Back', 'Ghost']); btn(fa, ['Continue to review', 'Primary']);
}

// ---------------- Admin ----------------
export function aiProviders() {
  const { content } = screen('60 AI Providers', { area: 'admin', title: 'AI Providers', role: 'ACCOUNTADMIN' });
  header(content, { title: 'AI Providers', desc: 'Model providers, keys and the default assistant model.', actions: [['Add provider', 'Primary', 'plus']], tabs: [['Providers', 3], ['SQL AI functions', 8]], active: 0 });
  const b = body(content, { p: [16, 24] });
  const r = row(b, { g: 12 });
  const d = card(r, { title: 'Default assistant model', desc: 'Used by Astro and agents without their own model.' }); const dr = row(d, { ai: 'center', g: 8 }); set(U(dr, 'Select', { Value: 'claude-sonnet-5-5 · anthropic_main' }), { sizingH: 'fill' }); btn(dr, ['Save', 'Secondary']);
  const k = card(r, { title: 'Web search key', desc: 'Stored encrypted. It is never shown again.', right: (h) => U(h, 'Badge', { Tone: 'Success', Label: 'Set' }) }); const kr = row(k, { g: 8 }); btn(kr, ['Replace key', 'Secondary', 'key-round']); btn(kr, ['Remove', 'Ghost']);
  list(b, [
    { tile: ['lake', 'cpu'], name: 'anthropic_main', desc: 'Anthropic · key stored', chip: [null, 'Models', 'Sonnet 5.5, Haiku 5.5'], stats: [['Calls · 7 d', '8,412'], ['Errors', '0.1%'], ['p50', '1.9 s']], status: ['Success', 'Active'], toggle: true, statW: 72, selected: true },
    { tile: ['teal', 'cpu'], name: 'openai_compat_local', desc: 'OpenAI compatible · no key needed', chip: [null, 'Models', 'embed-v3'], stats: [['Calls · 7 d', '1,320'], ['Errors', '0%'], ['p50', '84 ms']], status: ['Success', 'Active'], toggle: true, statW: 72 },
    { tile: ['slate', 'cpu'], name: 'openai_legacy', desc: 'OpenAI · key stored', chip: [null, 'Models', '1 model'], stats: [['Calls · 7 d', '—'], ['Errors', '—'], ['p50', '—']], status: ['Neutral', 'Off'], toggle: false, statW: 72 },
  ]);
  section(b, 'Models on anthropic_main', { count: 3 });
  table(b, [{ l: 'Model', strong: true, mono: true }, { l: 'Display name', w: 180 }, { l: 'Max tokens', w: 120, num: true }, { l: 'Enabled', w: 100 }], [
    ['claude-sonnet-5-5', 'Sonnet 5.5', '64,000', { sw: true }], ['claude-haiku-5-5', 'Haiku 5.5', '64,000', { sw: true }], ['claude-opus-5-5', 'Opus 5.5', '64,000', { sw: false }]], { rowH: 40 });
}

export function adminSettings() {
  const { content } = screen('61 Admin Settings', { area: 'admin', title: 'Admin Settings', role: 'ACCOUNTADMIN' });
  header(content, { title: 'Admin Settings', desc: 'Engine variables for your session or for everyone.', tabs: ['Session', 'Global'], active: 1 });
  const b = body(content, { p: [16, 24] });
  toolbar(b, { search: 'Search variables', searchW: 300, seg: [['All', 312], ['Changed', 2]] });
  table(b, [{ l: 'Variable', strong: true, mono: true }, { l: 'Value', w: 220, mono: true }, { l: 'Default', w: 220, mono: true }, { l: '', w: 120 }, { l: '', w: 56 }], [
    ['query_timeout', '600', { t: '300', c: 'text/muted' }, { badge: ['Warning', 'Changed'] }, { menu: true }], ['enable_spill', 'true', { t: 'false', c: 'text/muted' }, { badge: ['Warning', 'Changed'] }, { menu: true }],
    ['pipeline_dop', '0', { t: '0', c: 'text/muted' }, '', { menu: true }], ['max_user_connections', '100', { t: '100', c: 'text/muted' }, '', { menu: true }],
    ['sql_mode', 'ONLY_FULL_GROUP_BY', { t: 'ONLY_FULL_GROUP_BY', c: 'text/muted' }, '', { menu: true }]], { footer: 'Showing 1–5 of 312' });
}

export function profile() {
  const { content } = screen('62 Profile', { area: 'profile', title: 'Profile', crumbs: ['LakeSpace', 'Profile'] });
  header(content, { title: 'Profile', desc: 'Your details and preferences.' });
  const b = body(content, { p: [4, 24, 24, 24] });
  const c = card(b, { w: 640, g: 16, p: [18, 20] });
  const r = row(c, { ai: 'center', g: 12 }); U(r, 'Avatar', { Size: '32', Tone: 'Lake', Initials: 'DF' }); const rc = col(r, { g: 0 }); T(rc, 'Photo', 'Body/Medium'); T(rc, 'PNG or JPG, up to 2 MB', 'Caption', { c: 'text/muted' }); btn(r, ['Upload', 'Secondary', 'upload', 'sm']);
  divider(c);
  const fr = row(c, { g: 12 }); field(fr, 'Username', 'dwicky'); field(fr, 'Display name', 'Dwicky Feriansyah');
  selectF(c, 'Default role', 'ANALYST');
  const ap = col(c, { g: 6 }); T(ap, 'Appearance', 'Caption', { c: 'text/secondary' }); segmented(ap, [['Light'], ['Dark'], ['System']], 2);
  divider(c);
  toggleRow(c, 'Studio News', 'A daily edition of what moved in your data', true); toggleRow(c, 'Email me when a task fails', null, false);
  const fa = row(c, { g: 8, jc: 'max' }); btn(fa, ['Cancel', 'Ghost']); btn(fa, ['Save', 'Primary']);
}

// ---------------- Sign in, docs ----------------
export function signIn() {
  const s = F(null, { name: '00 Sign in', w: SCREEN_W, h: 900, x: 0, y: 0, dir: 'v', ai: 'center', jc: 'center', clipC: true });
  wallpaper(s);
  const f = F(s, { name: 'Card', w: 380, h: 100, H: 'hug', dir: 'v', g: 16, p: [28, 28, 24, 28], fill: 'bg/surface', stroke: 'border/default', r: 16 });
  U(f, 'Logo mark');
  const t = col(f, { g: 2 }); T(t, 'Sign in to LakeSpace', 'Title/Page'); T(t, 'Use your LakeSpace username and password.', 'Caption', { c: 'text/muted' });
  field(f, 'Username', 'dwicky'); field(f, 'Password', '••••••••••••');
  set(U(f, 'Button', { Kind: 'Primary', Size: 'md', Label: 'Sign in', 'Show icon': false }), { sizingH: 'fill', height: 32 });
  T(s, 'Trouble signing in? Ask your administrator to reset your password.', 'Caption', { c: 'text/muted' });
  return s;
}

export function docs() {
  const s = F(null, { name: '70 Docs · Article', w: SCREEN_W, h: 900, x: SCREEN_W + 120, y: 0, dir: 'h', clipC: true });
  wallpaper(s);
  const nav = F(s, { name: 'Docs nav', w: 260, h: 100, H: 'fill', dir: 'v', g: 1, p: [14, 12] });
  const lr = row(nav, { ai: 'center', p: [0, 0, 10, 6] }); U(lr, 'Logo'); U(lr, 'Tag', { Label: 'Docs' });
  for (const [sec, items] of [['Getting started', ['Docs home', 'Sign in and roles']], ['SQL', ['Write a query', 'Read files from a stage', 'Functions']], ['Notebooks', ['Python', 'Write back to tables']],
    ['AI and ML', ['Agents', 'Semantic views', 'AI functions in SQL']], ['Access', ['Roles', 'Row filters and masks']]]) {
    F(nav, { name: 'gap', w: 4, h: 10 }); T(nav, sec, 'Caption', { c: 'text/muted', name: 'Section label' }); F(nav, { name: 'gap', w: 4, h: 4 });
    for (const it of items) { const a = it === 'Read files from a stage'; const n = F(nav, { name: it, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [0, 10], r: 8, fill: a ? 'bg/emphasis' : null }); T(n, it, a ? 'Body/Medium' : 'Body', { c: a ? 'text/primary' : 'text/secondary' }); }
  }
  const right = F(s, { name: 'Main column', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', p: [0, 10, 10, 0] });
  const tb = F(right, { name: 'Top bar', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  const bc = row(tb, { ai: 'center', g: 6, W: 'hug' }); T(bc, 'SQL', 'Body', { c: 'text/muted' }); I(bc, 'chevron-right', 'text/muted', 12); T(bc, 'Read files from a stage', 'Body/Medium');
  spacer(tb); U(tb, 'Search field', { Placeholder: 'Search docs' }); btn(tb, ['Back to LakeSpace', 'Secondary', 'arrow-left-right']);
  const surf = F(right, { name: 'Content surface', w: 100, h: 100, W: 'fill', H: 'fill', fill: 'bg/surface', stroke: 'border/default', r: 16, dir: 'h', clipC: true });
  const art = F(surf, { name: 'Article', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', p: [36, 0] });
  const a = F(art, { name: 'Prose', w: 680, h: 100, H: 'hug', dir: 'v', g: 14 });
  T(a, 'Read files from a stage', 'Title/Page');
  T(a, 'A stage is a named folder of files your role can read. Query a CSV, JSON or Parquet file directly, without loading it first.', 'Body', { c: 'text/secondary', w: 680 });
  T(a, 'Query a file', 'Title/Section');
  const cc = card(a, { p: 0, fill: 'bg/subtle' }); code(cc, ['SELECT region, SUM(amount) AS revenue', 'FROM @raw_stage.crm.orders_2026_11.csv', 'GROUP BY region;']);
  callout(a, 'Info', 'Your active role decides which stages you can see. Switch roles from the role menu in the top bar.');
  T(a, 'Supported formats', 'Title/Section');
  table(a, [{ l: 'Format', strong: true, w: 140 }, { l: 'Extension', w: 140, mono: true }, { l: 'Notes' }], [['CSV', '.csv', 'Header row read automatically'], ['Parquet', '.parquet', 'Fastest for large files'], ['JSON', '.json', 'One object per line']], { rowH: 40 });
  const toc = F(surf, { name: 'On this page', w: 220, h: 100, H: 'fill', dir: 'v', g: 8, p: [36, 16] });
  T(toc, 'On this page', 'Caption', { c: 'text/muted' });
  for (const t of ['Query a file', 'Supported formats', 'Load into a table', 'Permissions']) T(toc, t, 'Caption', { c: t === 'Query a file' ? 'text/primary' : 'text/secondary' });
}

// ---------------- Overlays ----------------
const scrim = (s) => R(s, { w: SCREEN_W, h: 900, x: 0, y: 0, fill: '#18181B52', absolute: true, name: 'Scrim' });
const ghostApp = (s) => {
  // quiet backdrop that reads as the app behind an overlay
  const sb = F(s, { name: 'Backdrop sidebar', w: 232, h: 900, x: 0, y: 0, absolute: true, dir: 'v', g: 10, p: [16, 18] });
  U(sb, 'Logo'); for (let i = 0; i < 9; i++) R(sb, { w: 120 + (i % 3) * 30, h: 10, r: 5, fill: 'bg/emphasis' });
  const m = F(s, { name: 'Backdrop surface', w: SCREEN_W - 242, h: 838, x: 232, y: 52, fill: 'bg/surface', stroke: 'border/default', r: 16, absolute: true, dir: 'v', g: 14, p: 24 });
  R(m, { w: 220, h: 14, r: 7, fill: 'bg/emphasis' }); R(m, { w: 360, h: 10, r: 5, fill: 'bg/muted' });
  for (let i = 0; i < 6; i++) R(m, { w: SCREEN_W - 290, h: 52, r: 12, fill: 'bg/subtle', stroke: 'border/default' });
};
export function commandMenu() {
  const s = F(null, { name: '80 Command menu', w: SCREEN_W, h: 900, x: (SCREEN_W + 120) * 2, y: 0, clipC: true });
  wallpaper(s);
  ghostApp(s); scrim(s);
  const cm = floating(s, { name: 'Command menu', w: 600, x: 420, y: 120, p: 0, g: 0, r: 16, dialog: true });
  const ci = F(cm, { name: 'Input', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 16], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  I(ci, 'search', 'text/muted', 16); T(ci, 'orders', 'Body', { W: 'fill' }); U(ci, 'Kbd', { Keys: 'esc' });
  const cl = F(cm, { name: 'Results', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1, p: 6 });
  const grp = (t) => { const g = F(cl, { name: t, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [0, 10] }); T(g, t, 'Caption', { c: 'text/muted' }); };
  grp('Tables');
  for (const [l, a] of [['sales_db.orders', 1], ['sales_db.orders_archive', 0]]) set(U(cl, 'Menu item', { State: a ? 'Hover' : 'Default', Label: l, Icon: 'table', 'Show shortcut': !!a, Shortcut: '↵' }), { sizingH: 'fill' });
  grp('Files'); set(U(cl, 'Menu item', { State: 'Default', Label: 'orders_by_region.sql', Icon: 'file-code', 'Show shortcut': false }), { sizingH: 'fill' });
  grp('Actions');
  for (const [l, d, i, k] of [['Ask Astro about orders', 'Opens Astro with this table in context', 'message-square', 'N'], ['New query on orders', 'Opens the SQL editor', 'terminal', 'Q']])
    set(U(cl, 'Menu item / described', { State: 'Default', Label: l, Description: d, Icon: i, Key: k }), { sizingH: 'fill' });
  const cf = F(cm, { name: 'Footer', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 14, p: [0, 16], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  for (const [k, t] of [['↑↓', 'Move'], ['↵', 'Open'], ['⌘↵', 'Open in new tab']]) { const r = row(cf, { W: 'hug', ai: 'center', g: 6 }); U(r, 'Kbd', { Keys: k }); T(r, t, 'Caption', { c: 'text/muted' }); }
}

export function dialogs() {
  const s = F(null, { name: '81 Dialogs', w: SCREEN_W, h: 900, x: 0, y: 1160, clipC: true });
  wallpaper(s);
  ghostApp(s); scrim(s);
  const d = floating(s, { name: 'Dialog · Create user', w: 480, x: 220, y: 160, p: 0, g: 0, r: 16, dialog: true });
  const dh = F(d, { name: 'Header', w: 100, h: 64, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12, 0, 20] });
  const dc = col(dh, { g: 2 }); T(dc, 'Create user', 'Title/Section'); T(dc, 'They sign in with this name and password.', 'Caption', { c: 'text/muted' }); iconBtn(dh, 'x', 'Ghost', 'sm');
  const db = F(d, { name: 'Body', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 14, p: [4, 20, 20, 20] });
  field(db, 'User name', 'maya'); selectF(db, 'Default role', 'ANALYST');
  const pr = row(db, { g: 12 }); field(pr, 'Password', '••••••••••••'); field(pr, 'Confirm password', '••••••••••••');
  const hint = row(db, { ai: 'center', g: 6 }); I(hint, 'circle-check', 'status/success', 14); T(hint, 'At least 12 characters with a number', 'Caption', { c: 'text/muted' });
  const df = F(d, { name: 'Footer', w: 100, h: 56, W: 'fill', dir: 'h', ai: 'center', jc: 'max', g: 8, p: [0, 20], stroke: 'border/default', strokeSides: [1, 0, 0, 0] }); btn(df, ['Cancel', 'Ghost']); btn(df, ['Create user', 'Primary']);
  // decision dialog (reference: Pause Welcome series?)
  const p = floating(s, { name: 'Dialog · Pause task', w: 440, x: 760, y: 200, p: 0, g: 0, r: 16, dialog: true });
  const ph = F(p, { name: 'Header', w: 100, h: 64, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12, 0, 20] });
  U(ph, 'Icon tile', { Tone: 'amber', Size: '28', Icon: 'circle-pause' }); const pc = col(ph, { g: 2 }); T(pc, 'Pause daily_revenue_rollup?', 'Title/Section'); T(pc, 'One run is part-way through.', 'Caption', { c: 'text/muted' }); iconBtn(ph, 'x', 'Ghost', 'sm');
  const pb = F(p, { name: 'Body', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [0, 20, 16, 20] });
  T(pb, 'What should happen to the current run?', 'Body');
  const opt = (sel, t, d2) => { const o = F(pb, { name: t, w: 100, h: 52, W: 'fill', H: 'hug', dir: 'h', g: 10, p: [10, 12], r: 10, stroke: sel ? 'accent/lake' : 'border/default', sw: sel ? 1.5 : 1, fill: sel ? 'bg/selected' : null });
    U(o, 'Radio', { Selected: sel ? 'On' : 'Off' }); const c = col(o, { g: 0 }); T(c, t, 'Body/Medium'); T(c, d2, 'Caption', { c: 'text/muted' }); };
  opt(true, 'Let it finish', 'The next run will not start until you resume.'); opt(false, 'Stop it now', 'Rows written so far are kept.');
  const pf = F(p, { name: 'Footer', w: 100, h: 56, W: 'fill', dir: 'h', ai: 'center', jc: 'max', g: 8, p: [0, 20], stroke: 'border/default', strokeSides: [1, 0, 0, 0] }); btn(pf, ['Cancel', 'Ghost']); btn(pf, ['Pause task', 'Primary']);
  // destructive confirm
  const c = floating(s, { name: 'Dialog · Delete role', w: 400, x: 760, y: 560, p: [18, 20], g: 8, r: 16, dialog: true });
  T(c, 'Delete role SALES_EU?', 'Title/Section'); T(c, '3 people lose access to European sales data. This cannot be undone.', 'Body', { c: 'text/secondary', w: 360 });
  const cr = row(c, { g: 8, jc: 'max', p: [8, 0, 0, 0] }); btn(cr, ['Cancel', 'Ghost']); btn(cr, ['Delete role', 'Danger', 'trash']);
}

export function accountAstro() {
  const s = F(null, { name: '82 Account menu · Astro', w: SCREEN_W, h: 900, x: SCREEN_W + 120, y: 1160, clipC: true });
  wallpaper(s);
  ghostApp(s);
  const am = floating(s, { name: 'Account menu', w: 240, x: 12, y: 590, r: 12 });
  const ah = row(am, { ai: 'center', g: 10, p: [8, 8] }); U(ah, 'Avatar', { Size: '32', Tone: 'Lake', Initials: 'DF' }); const ac = col(ah, { g: 0 }); T(ac, 'Dwicky F.', 'Body/Medium'); T(ac, 'Role ANALYST', 'Caption', { c: 'text/muted' });
  divider(am, { c: 'border/default' });
  for (const [l, i, k] of [['Switch role', 'key-round', '⌘R'], ['Appearance', 'sun', ''], ['Docs', 'book-open', ''], ['Settings', 'settings', '']]) set(U(am, 'Menu item', { State: l === 'Switch role' ? 'Hover' : 'Default', Label: l, Icon: i, 'Show shortcut': !!k, Shortcut: k || ' ' }), { sizingH: 'fill' });
  divider(am, { c: 'border/default' }); set(U(am, 'Menu item', { State: 'Danger', Label: 'Sign out', Icon: 'log-out', 'Show shortcut': false }), { sizingH: 'fill' });
  const sub = floating(s, { name: 'Role menu', w: 220, x: 258, y: 640, r: 12 });
  set(U(sub, 'Input', { State: 'Default', Value: 'Find a role' }), { sizingH: 'fill' });
  T(sub, '  Your roles', 'Caption', { c: 'text/muted' });
  for (const [r2, a] of [['ANALYST', 1], ['SALES_READ', 0], ['ML_ENG', 0], ['PUBLIC', 0]]) {
    const it = F(sub, { name: r2, w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6, fill: a ? 'bg/muted' : null }); T(it, r2, 'Body', { W: 'fill' }); if (a) I(it, 'check', 'accent/lake', 14);
  }
  const nv = F(s, { name: 'Astro panel', w: 400, h: 880, x: 1030, y: 10, fill: 'bg/surface', r: 16, stroke: 'border/default', dir: 'v', absolute: true, clipC: true, effects: [{ type: 'dropShadow', color: '#18181B1A', offset: [0, 8], radius: 24 }] });
  panelHeader(nv, 'Astro', { eyebrow: 'Sees this page · as ANALYST', tile: ['lake', 'message-square'], icons: ['plus', 'x'] });
  const nb = F(nv, { name: 'Thread', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: 16, fill: 'bg/subtle' });
  const nq = row(nb, { jc: 'max' }); const nqb = F(nq, { name: 'Bubble', w: 100, h: 36, W: 'hug', H: 'hug', fill: 'action/primary', r: 12, p: [8, 12] }); T(nqb, 'Why is my query slow?', 'Body', { c: 'text/inverse' });
  const na = card(nb, { g: 10 }); T(na, 'The join scans 48M orders because there is no filter on order_date, the partition column. Add one:', 'Body', { w: 330 });
  const ncode = card(na, { p: 0, fill: 'bg/subtle' }); code(ncode, ["WHERE o.order_date >= '2026-09-01'"], { numbers: false, p: [8, 10] });
  const nr = row(na, { g: 8 }); btn(nr, ['Apply to editor', 'Secondary', 'check', 'sm']); btn(nr, ['Run', 'Ghost', 'play', 'sm']);
  const cons = card(nb, { g: 10, stroke: 'status/warning' });
  const ch = row(cons, { ai: 'center', g: 8 }); U(ch, 'Icon tile', { Tone: 'amber', Size: '24', Icon: 'lock' }); T(ch, 'Astro wants to run a query', 'Body/Medium');
  T(cons, 'It will run as ANALYST and only read data.', 'Caption', { c: 'text/muted' });
  const cq = card(cons, { p: 0, fill: 'bg/subtle' }); code(cq, ['EXPLAIN SELECT … FROM sales_db.orders'], { numbers: false, p: [8, 10] });
  const cr = row(cons, { g: 8 }); btn(cr, ['Allow once', 'Primary', null, 'sm']); btn(cr, ['Always allow reads', 'Secondary', null, 'sm']); btn(cr, ['Deny', 'Ghost', null, 'sm']);
  const nc = F(nv, { name: 'Composer', w: 100, h: 88, W: 'fill', dir: 'v', g: 8, p: 12, stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  const nbx = F(nc, { name: 'Box', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 12], r: 10, stroke: 'border/strong' });
  T(nbx, 'Ask about this page', 'Body', { c: 'text/muted', W: 'fill' }); U(nbx, 'Icon button', { Kind: 'Secondary', Size: 'sm', Icon: 'send' });
  T(nc, 'Astro can make mistakes. Check important details.', 'Caption', { c: 'text/muted' });
}

// ---------------- States ----------------
export function states() {
  const { content } = screen('83 States · Empty, loading, error', { area: 'intel', title: 'Agents', x: (SCREEN_W + 120) * 2, y: 1160 });
  header(content, { title: 'Agents', desc: 'Empty, loading and error states use the same frame as the filled page.', actions: [['New agent', 'Primary', 'plus']] });
  const b = body(content, { dir: 'h', g: 16 });
  const st = (t) => { const c = card(b, { g: 12, p: [14, 16], H: 'fill', fill: 'bg/subtle' }); T(c, t, 'Caption', { c: 'text/muted' }); return c; };
  const e = st('Empty'); const ew = col(e, { H: 'fill', ai: 'center', p: [80, 0] });
  set(U(ew, 'Empty state', { Title: 'No agents yet', Body: 'Create one to answer questions with your data.', Action: 'Create agent', Icon: 'message-square' }), { sizingH: 'fill' });
  const l = st('Loading'); for (let i = 0; i < 6; i++) set(U(l, 'Skeleton row'), { sizingH: 'fill' });
  const er = st('Error');
  const box = card(er, { g: 8, fill: 'status/danger-bg', stroke: null });
  const h = row(box, { ai: 'center', g: 8 }); I(h, 'circle-x', 'status/danger', 16); T(h, 'Agents could not load', 'Body/Medium');
  T(box, 'The service did not answer within 10 seconds. Your agents are safe. Try again, or check Production Health.', 'Body', { c: 'text/secondary', w: 300 });
  const a = row(box, { g: 8 }); btn(a, ['Try again', 'Secondary', 'refresh-cw', 'sm']); btn(a, ['Production Health', 'Ghost', 'gauge', 'sm']);
}
