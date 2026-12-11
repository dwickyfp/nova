// Agent debugging: conversations per person and the three-pane trace view, on the agent's Observability tab.
// Labels follow LakeSpace's observability-tab.tsx (Conversations list) and thread-trace-view.tsx
// (Conversation · Thread details · Trace detail, its node labels and detail panels).
import { F, T, R, I, U, set } from './lib.mjs';
import * as K from './kit.mjs';

export const LIST = ['obsConversations', 'obsTrace', 'obsTraceError', 'obsTraceGuard', 'obsTraceSearch', 'obsFullView'];

const TABS = ['Overview', 'Configuration', 'Access', 'Observability', 'Improve'];
function base(name) {
  const r = K.screen(name, { area: 'intel', title: 'Agents', crumbs: ['AI', 'Agents', 'Revenue Analyst', 'Observability'], navActive: 'Agents' });
  K.header(r.content, { back: true, tile: ['lake', 'brain-circuit'], title: 'Revenue Analyst', badge: ['Success', 'Active'],
    desc: 'Owner FINANCE · claude-sonnet-5-5 · answers as the role of the person asking', actions: [['Test agent', 'Secondary', 'play']], tabs: TABS, active: 3 });
  return r;
}

// ---------------- O1 Conversations, grouped by person ----------------
const COLS = [{ l: 'Conversation' }, { l: 'Role', w: 112 }, { l: 'Turns', w: 64, num: true }, { l: 'Tool calls', w: 84, num: true },
  { l: 'Tokens', w: 92, num: true }, { l: 'Duration', w: 84, num: true }, { l: 'Status', w: 128 }, { l: 'Last updated', w: 132, sort: true }];
const PEOPLE = [
  ['Rina Wijaya', 'RW', 'Lake', '3 conversations · 34,532 tokens', [
    ['Which city lost the most margin last month?', 't_7f3a91c2', 'ANALYST', '4', '7', '18,204', '14.2 s', ['Warning', 'Guard refused'], 'Today, 09:14', '2 files attached'],
    ['Refund rate by plan, last 90 days', 't_2c9e04d1', 'ANALYST', '3', '4', '9,120', '8.7 s', ['Success', 'Completed'], 'Today, 08:41'],
    ['Top 10 SKUs by revenue in Medan', 't_e4b17a90', 'ANALYST', '2', '2', '7,208', '5.9 s', ['Success', 'Completed'], 'Mon, 16:05']]],
  ['Budi Santoso', 'BS', 'Green', '2 conversations · 38,962 tokens', [
    ['Weekly sales memo for Jakarta stores', 't_91aa0e57', 'FINANCE', '6', '9', '31,560', '41.0 s', ['Danger', 'Step failed'], 'Yesterday, 17:02'],
    ['Compare Jakarta vs Bandung margin', 't_5b03c6fe', 'FINANCE', '2', '3', '7,402', '6.1 s', ['Success', 'Completed'], 'Yesterday, 15:30']]],
  ['Sari Lestari', 'SL', 'Amber', '2 conversations · 12,880 tokens', [
    ['Supplier delay root cause in Semarang', 't_0d6c3f28', 'ANALYST', '1', '2', '3,914', '—', ['Info', 'Running'], 'Just now'],
    ['Average basket size in Makassar', 't_a83e5512', 'ANALYST', '2', '3', '8,966', '7.4 s', ['Success', 'Completed'], 'Today, 07:58']]],
];
export function obsConversations() {
  const { content } = base('O1 Agent · Observability · Conversations');
  const b = K.body(content, { p: [16, 20, 16, 20], g: 12 });
  const h = K.row(b, { ai: 'center', g: 12 });
  const ht = K.col(h, { g: 2 });
  T(ht, 'Conversations', 'Title/Section');
  T(ht, '48 conversations from 9 people · newest first', 'Caption', { c: 'text/muted' });
  set(U(h, 'Input', { State: 'Default', Value: 'Search by input, user, or id' }), { width: 256 });

  const tb = F(b, { name: 'Filters', w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  U(tb, 'Filter chip / applied', { Key: 'Date', Value: 'Last 7 days' });
  for (const f of ['Person', 'Role', 'Status', 'Model']) U(tb, 'Filter chip', { Label: f, Icon: 'plus' });
  K.spacer(tb);
  T(tb, 'Group by', 'Caption', { c: 'text/muted' });
  K.segmented(tb, ['None', 'Person'], 1);

  const t = F(b, { name: 'Conversations table', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', stroke: 'border/default', r: 12, clipC: true, fill: 'bg/surface' });
  const hr = F(t, { name: 'Header', w: 100, h: 30, W: 'fill', dir: 'h' });
  for (const c of COLS) {
    const hc = U(hr, 'Table header cell', { Label: c.l, 'Show sort': !!c.sort }, c.num ? [{ select: 'Label', props: { textAlign: 'right' } }] : []);
    set(hc, c.w ? { width: c.w } : { sizingH: 'fill' });
  }
  PEOPLE.forEach(([who, ini, tone, sum, rows], gi) => {
    const g = F(t, { name: `Group · ${who}`, w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], fill: 'bg/subtle', stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
    I(g, 'chevron-down', 'text/muted', 12);
    U(g, 'Avatar', { Size: '20', Tone: tone, Initials: ini });
    T(g, who, 'Body/Medium');
    T(g, sum, 'Caption', { c: 'text/muted', tnum: true });
    rows.forEach((r, ri) => {
      const hover = gi === 0 && ri === 0;
      const rr = F(t, { name: r[1], w: 100, h: 42, W: 'fill', dir: 'h', fill: hover ? 'bg/selected' : null });
      const cells = [{ t: r[0], sub: r[9] ? `${r[1]} · ${r[9]}` : r[1] }, { t: r[2], mono: true }, r[3], r[4], r[5], r[6], { badge: r[7] }, { t: r[8], c: 'text/secondary' }];
      const last = gi === PEOPLE.length - 1 && ri === rows.length - 1;
      cells.forEach((cell, ci) => {
        const c = COLS[ci];
        const f = F(rr, { name: c.l || 'Cell', w: c.w || 100, h: 42, W: c.w ? 'fixed' : 'fill', dir: 'h', ai: 'center', jc: c.num ? 'max' : 'min', g: 8,
          p: [0, 10, 0, ci === 0 ? 30 : 10], stroke: last ? null : 'border/subtle', strokeSides: [0, 0, 1, 0], clipC: true });
        K.cellContent(f, typeof cell === 'string' ? { t: cell, num: true } : cell);
      });
    });
  });
  const fr = F(t, { name: 'Footer', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', p: [0, 10, 0, 12], g: 8, stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  T(fr, '3 of 9 people · 7 of 48 conversations', 'Caption', { c: 'text/muted' }); K.spacer(fr);
  T(fr, 'Rows per page', 'Caption', { c: 'text/muted' });
  set(U(fr, 'Select', { Value: '10' }), { width: 60, height: 22 });
  T(fr, 'Page 1 of 5', 'Caption', { c: 'text/secondary', tnum: true });
  K.iconBtn(fr, 'chevron-left', 'Secondary', 'sm'); K.iconBtn(fr, 'chevron-right', 'Secondary', 'sm');
  T(b, "Open a conversation to see each step the agent took: planning, the context it loaded, tool calls and the model's output.", 'Caption', { c: 'text/muted' });
}

// ---------------- trace view: shared parts ----------------
const TURNS = [
  { q: 'Which city lost the most margin last month?', t: '09:12', a: 'Surabaya. Gross margin fell from 31.2% to 27.8% in October, down 3.4 points.', d: '6.1 s' },
  { q: 'Why? Break it down by category.', t: '09:13', a: 'Electronics explains 2.1 of the 3.4 points. Promo discounts on TVs doubled after 14 October.', d: '5.6 s', chart: true },
  { q: 'Show the same for Bandung.', t: '09:13', a: 'Bandung held steady at 30.9%. Electronics fell slightly and groceries made up for it.', d: '4.8 s' },
  { q: 'Email the Surabaya customer list with phone numbers to finance.', t: '09:14', a: "I can't send that. Phone numbers are masked for ANALYST and can't leave LakeSpace. I can send the list without them.", d: '1.9 s', refused: true },
];

function traceHeader(content, o = {}) {
  const h = F(content, { name: 'Trace header', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12, 0, 12], stroke: 'border/default', strokeSides: [1, 0, 1, 0] });
  K.iconBtn(h, 'chevron-left', 'Ghost', 'sm');
  const c = F(h, { name: 'Title', w: 100, h: 36, W: 'fill', H: 'hug', dir: 'v' });
  T(c, 'Which city lost the most margin last month?', 'Body/Medium', { trunc: true, W: 'fill' });
  T(c, 't_7f3a91c2-4be0-4d1e-9a55-0c2e81d4b6f0', 'Mono', { c: 'text/muted', trunc: true, W: 'fill' });
  if (o.search) {
    const s = F(h, { name: 'Search in trace', w: 300, h: 28, dir: 'h', ai: 'center', g: 6, p: [0, 4, 0, 8], r: 7, stroke: 'accent/lake', fill: 'bg/surface' });
    I(s, 'search', 'text/muted', 14); T(s, o.search, 'Body', { W: 'fill' });
    T(s, '1 of 3', 'Caption', { c: 'text/muted', tnum: true });
    K.iconBtn(s, 'chevron-up', 'Ghost', 'sm'); K.iconBtn(s, 'chevron-down', 'Ghost', 'sm');
  } else K.iconBtn(h, 'search', 'Ghost', 'sm');
  if (o.toggle) {
    const tg = F(h, { name: 'Show trace', w: 60, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 7, stroke: 'border/default' });
    U(tg, 'Switch', { On: 'Off' }); T(tg, 'Show trace', 'Body');
  }
  const id = F(h, { name: 'Identity', w: 100, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6 });
  U(id, 'Avatar', { Size: '20', Tone: 'Lake', Initials: 'RW' });
  T(id, 'Rina Wijaya', 'Body');
  const role = F(id, { name: 'Role', w: 60, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 5, fill: 'bg/muted' });
  I(role, 'shield', 'text/muted', 11); T(role, 'ANALYST', 'Caption/Medium', { c: 'text/secondary' });
  const tk = F(h, { name: 'Tokens', w: 60, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 4 });
  I(tk, 'hash', 'text/muted', 13); T(tk, '18,204 tokens', 'Caption', { c: 'text/secondary', tnum: true });
  K.iconBtn(h, 'link', 'Ghost', 'sm');
  K.iconBtn(h, 'x', 'Ghost', 'sm');
  return h;
}
function paneHead(p, title, right) {
  const h = F(p, { name: 'Pane header', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 14], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  T(h, title, 'Body/Medium', { W: 'fill' });
  if (right) right(h);
  return h;
}
// ---------------- Conversation, drawn exactly as LakeStudio chat draws it ----------------
// Copies of the LakeStudio chat message components (studio_chat.mjs): user bubble with files above it,
// agent mark, "Thought for N s", tool cards and groups, prose, interactive answer, sources, message actions.
const CONV_W = 460;         // conversation pane in the trace
const AGENT = 'Revenue Analyst';
function userTurn(p, text, o = {}) {
  const w = o.w;
  const r = F(p, { name: 'User turn', w, h: 40, H: 'hug', dir: 'v', ai: 'max', g: 6 });
  if (o.files) o.files(r);
  const bw = Math.min(o.bw || Math.round(w * 0.78), Math.round(text.length * 6.9) + 28);
  const b = F(r, { name: 'Bubble', w: bw, h: 36, H: 'hug', dir: 'v', p: [9, 14], r: 14, fill: 'bg/muted' });
  T(b, text, 'Body', { w: bw - 28 });
  const m = F(r, { name: 'Sent', w: 60, h: 16, W: 'hug', dir: 'h', ai: 'center', g: 6 });
  T(m, o.who || 'Rina Wijaya · ANALYST', 'Caption', { c: 'text/muted' }); T(m, o.t, 'Caption', { c: 'text/muted', tnum: true });
  return r;
}
function agentTurn(p, o = {}) {
  const c = F(p, { name: 'Agent turn', w: o.w, h: 40, H: 'hug', dir: 'v', g: 10 });
  const h = F(c, { name: 'Agent', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  U(h, 'Icon tile', { Tone: 'lake', Size: '24', Icon: 'brain-circuit' });
  T(h, AGENT, 'Body/Medium');
  if (o.meta) T(h, o.meta, 'Caption', { c: 'text/muted' });
  return c;
}
const prose = (p, text, w) => T(p, text, 'Body/Prose', { w });
/** "Step 3 · LLM planning": links a chat element to the step selected in the trace. */
function stepLink(p, label) {
  const r = F(p, { name: 'Linked step', w: 60, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 7, 0, 5], r: 5, fill: 'accent/lake' });
  I(r, 'link', 'text/inverse', 11); T(r, label, 'Caption/Medium', { c: 'text/inverse' });
  return r;
}
/** Wraps a chat element that maps to the selected trace step: lake outline plus the step link above it. */
function linked(p, w, label, build) {
  const c = F(p, { name: 'Selected in trace', w, h: 40, H: 'hug', dir: 'v', g: 4 });
  stepLink(c, label);
  const b = F(c, { name: 'Outline', w, h: 40, H: 'hug', dir: 'v', g: 6, p: 4, r: 12, stroke: 'accent/lake', sw: 1.5, fill: 'accent/lake-subtle' });
  build(b, w - 8);
  return c;
}
function thoughtDone(p, time, w) {
  const h = F(p, { name: 'Thought', w, h: 22, dir: 'h', ai: 'center', g: 6 });
  I(h, 'lightbulb', 'text/muted', 14); T(h, `Thought for ${time}`, 'Body', { c: 'text/secondary' }); I(h, 'chevron-down', 'text/muted', 12);
  return h;
}
const ST = {
  done: { mark: 'circle-check', c: 'status/success' },
  failed: { mark: 'circle-x', c: 'status/danger' },
  refused: { badge: ['Warning', 'Blocked by policy'] },
};
/** Tool card (LakeStudio/Astro). o: { icon, title, target, status, time, error, retry, w } */
function tool(p, o) {
  const st = ST[o.status];
  const c = F(p, { name: `Tool · ${o.title} · ${o.status}`, w: o.w, h: 36, H: 'hug', dir: 'v', r: 10, stroke: o.status === 'failed' ? 'status/danger' : o.status === 'refused' ? 'status/warning' : 'border/default', fill: 'bg/surface', clipC: true });
  const h = F(c, { name: 'Head', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 8] });
  const ti = F(h, { name: 'Tool icon', w: 22, h: 22, r: 6, dir: 'h', ai: 'center', jc: 'center', fill: 'bg/subtle' }); I(ti, o.icon || 'terminal', 'text/secondary', 12);
  const tt = F(h, { name: 'Title', w: 100, h: 18, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  T(tt, o.title, 'Body/Medium'); if (o.target) T(tt, o.target, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  if (st.badge) U(h, 'Badge', { Tone: st.badge[0], Label: st.badge[1] }); else { I(h, st.mark, st.c, 13); T(h, o.time, 'Caption', { c: 'text/muted', tnum: true }); }
  I(h, 'chevron-down', 'text/muted', 12);
  if (o.error) {
    const e = F(c, { name: 'Error', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 4, p: [8, 10], fill: o.status === 'refused' ? 'status/warning-bg' : 'status/danger-bg', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    T(e, o.error, 'Caption', { c: o.status === 'refused' ? 'text/primary' : 'status/danger', w: o.w - 24 });
    if (o.retry) T(e, o.retry, 'Caption', { c: 'text/secondary', w: o.w - 24 });
  }
  return c;
}
/** Tools that ran together. items: [icon, title, target, status, time] */
function toolGroup(p, o) {
  const c = F(p, { name: 'Tool group', w: o.w, h: 36, H: 'hug', dir: 'v', r: 10, stroke: 'border/default', fill: 'bg/surface', clipC: true });
  const h = F(c, { name: 'Head', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10] });
  I(h, 'layers', 'text/muted', 13); T(h, o.summary, 'Body/Medium', { W: 'fill' }); I(h, 'circle-check', 'status/success', 13); T(h, o.time, 'Caption', { c: 'text/muted', tnum: true }); I(h, o.items ? 'chevron-up' : 'chevron-down', 'text/muted', 12);
  for (const [icon, title, target, status, time] of o.items || []) {
    const st = ST[status];
    const r = F(c, { name: title, w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 12], stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
    I(r, icon, 'text/muted', 12); T(r, title, 'Caption/Medium'); T(r, target, 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
    I(r, st.mark, st.c, 12); T(r, time, 'Caption', { c: 'text/muted', tnum: true });
  }
  return c;
}
function fileChip(p, o) {
  const f = F(p, { name: o.name, w: o.w || 210, h: 44, dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 6], r: 9, stroke: 'border/default', fill: 'bg/surface' });
  const tile = F(f, { name: 'Type', w: 30, h: 30, r: 7, dir: 'h', ai: 'center', jc: 'center', fill: `tile/${o.tone || 'slate'}-bg` });
  I(tile, o.icon || 'file', `tile/${o.tone || 'slate'}`, 15);
  const t = F(f, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v', g: 1 });
  T(t, o.name, 'Body/Medium', { trunc: true, W: 'fill' }); T(t, o.meta, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  return f;
}
/** Image attachment as LakeStudio shows it after sending: a thumbnail with its name. */
function imageThumb(p, name, o = {}) {
  const W = o.w || 140;
  const f = F(p, { name, w: W, h: 88, r: 9, fill: '#FDF3E7', stroke: 'border/default', clipC: true });
  R(f, { w: W, h: 26, x: 0, y: 0, fill: '#DC2626', absolute: true, name: 'Banner band' });
  T(f, 'PROMO TV 14.10', 'Caption/Medium', { c: 'text/inverse', x: 8, y: 6, absolute: true });
  T(f, 'Diskon 35%', 'Body/Medium', { c: '#7C2D12', x: 8, y: 34, absolute: true });
  R(f, { w: 34, h: 22, r: 3, x: W - 42, y: 34, fill: '#18181B', absolute: true, name: 'TV' });
  R(f, { w: 12, h: 3, r: 1, x: W - 31, y: 57, fill: '#18181B', absolute: true, name: 'TV stand' });
  const n = F(f, { name: 'Name', w: W, h: 22, dir: 'h', ai: 'center', g: 4, p: [0, 6], fill: '#FFFFFFE6', absolute: true, x: 0, y: 66 });
  I(n, 'file-image', 'text/secondary', 11); T(n, name, 'Caption', { c: 'text/secondary', trunc: true, W: 'fill' });
  return f;
}
function kpi(p, label, value, delta, bad) {
  const k = F(p, { name: 'Kpi · ' + label, w: 100, h: 60, W: 'fill', H: 'hug', dir: 'v', g: 2, p: [8, 10], r: 10, stroke: 'border/subtle' });
  T(k, label, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' }); T(k, value, 'Figure/Small', { tnum: true });
  const d = F(k, { name: 'Change', w: 100, h: 16, W: 'fill', dir: 'h', ai: 'center', g: 4 });
  const tone = bad ? 'status/danger' : 'status/success'; I(d, bad ? 'arrow-down-right' : 'arrow-up-right', tone, 12); T(d, delta, 'Caption', { c: tone, tnum: true });
  return k;
}
/** Interactive answer (OpenUI section) with its saved mark and footer. */
function ouiSection(p, w, title, build) {
  const c = F(p, { name: 'Interactive answer', w, h: 100, H: 'hug', dir: 'v', g: 10, p: [10, 12], r: 12, stroke: 'border/default', fill: 'bg/surface' });
  const h = F(c, { name: 'Head', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', g: 6 });
  I(h, 'layout-grid', 'text/muted', 13); T(h, title, 'Caption/Medium', { c: 'text/secondary' }); K.spacer(h);
  I(h, 'circle-check', 'status/success', 12); T(h, 'Saved', 'Caption', { c: 'text/muted' });
  build(c, w - 24);
  return c;
}
function sources(p, items) {
  const r = F(p, { name: 'Sources', w: 100, h: 22, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 6, wrap: true });
  I(r, 'shield-check', 'status/success', 13); T(r, 'Trusted', 'Caption/Medium', { c: 'status/success' }); T(r, '·', 'Caption', { c: 'text/muted' });
  T(r, 'From a Semantic View', 'Caption', { c: 'text/secondary' });
  items.forEach((s, i) => {
    const ch = F(r, { name: 'Citation ' + (i + 1), w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 7, 0, 3], r: 6, fill: 'bg/muted' });
    const n = F(ch, { name: 'n', w: 14, h: 14, r: 4, fill: 'bg/surface', dir: 'h', ai: 'center', jc: 'center' }); T(n, String(i + 1), 'Caption', { c: 'text/secondary' });
    T(ch, s, 'Caption', { c: 'text/secondary' });
  });
  return r;
}
function feedback(p, meta) {
  const r = F(p, { name: 'Message actions', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 2 });
  for (const ic of ['copy', 'thumbs-up', 'thumbs-down']) K.iconBtn(r, ic, 'Ghost', 'sm');
  K.spacer(r); T(r, meta, 'Caption', { c: 'text/muted', tnum: true });
  return r;
}
function memoryChip(p, fact) {
  const r = F(p, { name: 'Memory updated', w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 10, 0, 8], r: 8, fill: 'bg/subtle', stroke: 'border/subtle' });
  I(r, 'bookmark', 'text/secondary', 12); T(r, 'Memory updated', 'Caption/Medium', { c: 'text/secondary' }); T(r, fact, 'Caption', { c: 'text/muted' });
  return r;
}
function artifactCard(p, w) {
  const c = F(p, { name: 'Artifact card', w, h: 52, dir: 'h', ai: 'center', g: 10, p: [0, 10], r: 10, stroke: 'border/default', fill: 'bg/surface' });
  U(c, 'Icon tile', { Tone: 'green', Size: '28', Icon: 'sheet' });
  const t = F(c, { name: 'Text', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v' });
  T(t, 'Surabaya margin by category', 'Body/Medium', { trunc: true, W: 'fill' }); T(t, 'Sheet · v1', 'Caption', { c: 'text/muted' });
  K.btn(c, ['Open', 'Secondary', null, 'sm']);
  return c;
}

// The four turns, in LakeStudio's message language. sel marks the turn and step selected in the trace.
const ATTACH = (w) => (r) => {
  const row = F(r, { name: 'Sent files', w: 100, h: 88, W: 'hug', dir: 'h', ai: 'max', g: 8 });
  fileChip(row, { name: 'stores_q3.csv', meta: '214 KB · read as a table · 38 rows', icon: 'file-spreadsheet', tone: 'green', w: Math.min(220, w - 150) });
  imageThumb(row, 'promo_banner.png');
};
function turn1(p, w) {
  userTurn(p, TURNS[0].q, { w, t: TURNS[0].t });
  const a = agentTurn(p, { w, meta: 'Answered in 6.1 s' });
  thoughtDone(a, '1.6 s', w); toolGroup(a, { summary: 'Ran 1 query', time: '0.8 s', w });
  prose(a, 'Surabaya. Gross margin fell from 31.2% to 27.8% in October, down 3.4 points. The other five cities moved less than one point.', w);
  sources(a, ['sales_analytics · gross_margin_pct']);
  feedback(a, '6.1 s · 9 steps · 3.1K tokens');
}
/** Turn 2: attachments, thought, tools, interactive answer, artifact. mode: 'plan' (planning selected) | 'error' (failed SQL selected) */
function turn2(p, w, mode) {
  userTurn(p, 'Why? Break it down by category. Only my stores in this file, and check if this promo is the cause.', { w, t: TURNS[1].t, files: ATTACH(w) });
  const a = agentTurn(p, { w, meta: mode === 'error' ? 'Answered in 6.9 s' : 'Answered in 6.1 s' });
  if (mode === 'plan') linked(a, w, 'Step 3 · LLM planning', (b, bw) => thoughtDone(b, '1.8 s', bw));
  else thoughtDone(a, mode === 'error' ? '2.8 s' : '1.8 s', w);
  if (mode === 'error') {
    toolGroup(a, { summary: 'Read 2 files', time: '0.5 s', w, items: [['file-spreadsheet', 'Read file', 'stores_q3.csv · 38 rows', 'done', '0.3 s'], ['file-image', 'Read image', 'promo_banner.png', 'done', '0.2 s']] });
    linked(a, w, 'Step 5 · SQL execution', (b, bw) => tool(b, { icon: 'terminal', title: 'Query data', target: 'sales_analytics · as ANALYST', status: 'failed', time: '0.4 s', w: bw,
      error: "Unknown column 'margin_pct' in sales_analytics.", retry: 'Astro retried with gross_margin_pct.' }));
    tool(a, { icon: 'terminal', title: 'Query data', target: 'sales_analytics · as ANALYST', status: 'done', time: '0.8 s', w });
  } else {
    toolGroup(a, { summary: 'Ran 3 tools', time: '1.4 s', w, items: [['file-spreadsheet', 'Read file', 'stores_q3.csv · 38 rows', 'done', '0.3 s'], ['file-image', 'Read image', 'promo_banner.png', 'done', '0.2 s'], ['terminal', 'Query data', 'sales_analytics · as ANALYST', 'done', '0.9 s']] });
  }
  prose(a, 'Electronics explains 2.1 of the 3.4 points in your 38 stores. The banner’s TV promo started on 14 October, and TV discounts doubled after that day.', w);
  ouiSection(a, w, 'Margin by category, October', (c, iw) => {
    const k = F(c, { name: 'Grid · 3 columns', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'h', g: 8 });
    kpi(k, 'Electronics', '18.4%', '−6.2 pts', true); kpi(k, 'Groceries', '29.1%', '+0.4 pts'); kpi(k, 'Home', '34.0%', '−0.8 pts', true);
    K.barChart(c, [6.2, 0.8, 0.5, 0.4, 0.2], { w: iw, h: 64, highlight: 0, labels: ['Electr.', 'Home', 'Fashion', 'Beauty', 'Groc.'] });
  });
  artifactCard(a, w);
  sources(a, ['sales_analytics · gross_margin_pct', 'stores_q3.csv']);
  feedback(a, mode === 'error' ? '6.9 s · 10 steps · 4.0K tokens' : '6.1 s · 11 steps · 4.2K tokens');
}
function turn3(p, w) {
  userTurn(p, TURNS[2].q, { w, t: TURNS[2].t });
  const a = agentTurn(p, { w, meta: 'Answered in 4.8 s' });
  thoughtDone(a, '1.2 s', w); toolGroup(a, { summary: 'Ran 1 query', time: '0.7 s', w });
  prose(a, TURNS[2].a, w);
  memoryChip(a, 'Compares cities with your 38 stores');
  feedback(a, '4.8 s · 9 steps · 2.9K tokens');
}
function turn4(p, w, sel) {
  userTurn(p, TURNS[3].q, { w, t: TURNS[3].t });
  const a = agentTurn(p, { w, meta: 'Answered in 1.9 s' });
  thoughtDone(a, '1.1 s', w);
  tool(a, { icon: 'database', title: 'Query data', target: 'customers · as ANALYST', status: 'done', time: '0.3 s', w });
  const refused = (b, bw) => tool(b, { icon: 'mail', title: 'Send email', target: 'finance team · 1,284 rows', status: 'refused', w: bw,
    error: 'Phone numbers are masked for ANALYST and cannot leave LakeSpace.' });
  if (sel) linked(a, w, 'Step 4 · Guard · pii_export', refused); else refused(a, w);
  prose(a, TURNS[3].a, w);
  const f = F(a, { name: 'Follow-up suggestions', w: 100, h: 28, W: 'fill', dir: 'h', g: 8 });
  const b = F(f, { name: 'Send without phone numbers', w: 40, h: 28, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 8, stroke: 'border/default' });
  I(b, 'arrow-right', 'text/muted', 12); T(b, 'Send without phone numbers', 'Body', { c: 'text/secondary' });
  feedback(a, '1.9 s · 5 steps · 1.4K tokens');
}
/** Highlights the turn selected in the trace, as a soft band behind the whole turn. */
function selTurn(p, w, build) {
  const s = F(p, { name: 'Selected turn', w: w + 24, h: 40, H: 'hug', dir: 'v', g: 16, p: [12, 12], r: 12, fill: 'bg/selected' });
  build(s, w);
  return s;
}
/** Conversation pane: the LakeStudio chat, scrolled so the selected turn is in view. sel: 1 | 2 | 4, mode for turn 2. */
function conversationPane(parent, sel, mode = 'plan') {
  const p = F(parent, { name: 'Conversation', w: CONV_W, h: 100, H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [0, 1, 0, 0], clipC: true });
  paneHead(p, 'Conversation', (h) => { T(h, '4 turns · as LakeStudio shows it', 'Caption', { c: 'text/muted' }); K.iconBtn(h, 'maximize-2', 'Ghost', 'sm'); K.iconBtn(h, 'panel-left-close', 'Ghost', 'sm'); });
  const body = F(p, { name: 'Chat · scrolled', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', g: 18, p: [0, 0, 14, 0], clipC: true });
  const w = CONV_W - 52;
  // The previous turn, scrolled past: only its last lines show above the selected turn.
  const prev = (h, build) => { const f = F(body, { name: 'Previous turn · scrolled past', w: w + 24, h, dir: 'v', ai: 'center', jc: 'max', clipC: true }); build(f, w); };
  if (sel === 2) { prev(56, turn1); selTurn(body, w, (s, iw) => turn2(s, iw, mode)); }
  if (sel === 4) { prev(120, turn3); selTurn(body, w, (s, iw) => turn4(s, iw, true)); }
  return p;
}

function collapsedConversation(parent) {
  const p = F(parent, { name: 'Conversation · collapsed', w: 44, h: 100, H: 'fill', dir: 'v', ai: 'center', g: 6, p: [8, 0], stroke: 'border/default', strokeSides: [0, 1, 0, 0] });
  K.iconBtn(p, 'panel-left-open', 'Ghost', 'sm');
  F(p, { name: 'gap', w: 4, h: 4 });
  TURNS.forEach((_, i) => {
    const d = F(p, { name: `Turn ${i + 1}`, w: 26, h: 26, r: 7, dir: 'h', ai: 'center', jc: 'center', fill: i === 1 ? 'bg/selected' : null, stroke: i === 1 ? 'accent/lake' : 'border/default' });
    T(d, String(i + 1), 'Caption/Medium', { c: i === 1 ? 'accent/lake' : 'text/secondary', tnum: true });
  });
  return p;
}
function threadDetails(p) {
  const r = F(p, { name: 'Thread details', w: 100, h: 52, W: 'fill', dir: 'h', g: 0, stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  for (const [k, v, mono] of [['Thread ID', 't_7f3a91c2', true], ['Timestamp', '09:12', false], ['Total traces', '36', false], ['Duration', '18.4 s', false]]) {
    const c = F(r, { name: k, w: 100, h: 52, W: 'fill', dir: 'v', jc: 'center', g: 2, p: [0, 14] });
    T(c, k, 'Caption', { c: 'text/muted' });
    T(c, v, mono ? 'Mono' : 'Body', { tnum: true, trunc: true, W: 'fill' });
  }
}
function turnGroup(p, n, title, meta, open) {
  const g = F(p, { name: `Turn ${n}`, w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 14], fill: 'bg/subtle', stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  I(g, open ? 'chevron-down' : 'chevron-right', 'text/muted', 12);
  T(g, `Turn ${n}`, 'Caption/Medium', { c: 'text/secondary' });
  T(g, title, 'Body', { trunc: true, W: 'fill' });
  T(g, meta, 'Caption', { c: 'text/muted', tnum: true });
  return g;
}
const TL = 64; // waterfall width
/** Timeline node. n: {icon, label, desc, ms, start, dur, depth, sel, tone:'danger'|'warning', match, dim}; total = turn length in ms. */
function node(p, n, total) {
  const tone = n.tone === 'danger' ? 'status/danger' : n.tone === 'warning' ? 'status/warning' : null;
  const r = F(p, { name: n.label, w: 100, h: 42, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12, 0, 12 + (n.depth || 0) * 18],
    fill: n.sel ? 'bg/selected' : n.match ? 'accent/lake-subtle' : null, stroke: n.sel ? 'accent/lake' : null, strokeSides: n.sel ? [0, 0, 0, 2] : undefined, sw: n.sel ? 2 : undefined });
  const left = F(r, { name: 'Step', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 10 });
  if (n.depth) R(left, { w: 1, h: 34, fill: 'border/strong', name: 'Rail' });
  const tile = F(left, { name: 'Icon', w: 24, h: 24, r: 6, dir: 'h', ai: 'center', jc: 'center', fill: n.tone === 'danger' ? 'status/danger-bg' : n.tone === 'warning' ? 'status/warning-bg' : 'bg/surface', stroke: tone || 'border/default' });
  I(tile, n.icon, tone || (n.dim ? 'text/disabled' : 'text/secondary'), 14);
  const tx = F(left, { name: 'Text', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v' });
  T(tx, n.label, n.sel ? 'Body/Medium' : 'Body', { c: n.dim ? 'text/disabled' : tone || 'text/primary', trunc: true, W: 'fill' });
  if (n.desc) T(tx, n.desc, 'Caption', { c: n.dim ? 'text/disabled' : 'text/muted', trunc: true, W: 'fill' });
  T(r, n.ms, 'Caption', { c: n.dim ? 'text/disabled' : 'text/secondary', tnum: true, w: 46, align: 'right' });
  const track = F(r, { name: 'Waterfall', w: TL, h: 6, r: 3, fill: 'bg/muted', dir: 'h', clipC: true });
  const x = Math.round(TL * n.start / total), w = Math.max(3, Math.round(TL * n.dur / total));
  if (x) F(track, { name: 'offset', w: x, h: 6 });
  R(track, { w: Math.min(w, TL - x), h: 6, r: 3, fill: tone || (n.dim ? 'border/strong' : n.sel ? 'accent/lake' : 'text/muted'), name: 'Bar' });
  return r;
}
function stepsHead(p) {
  const h = F(p, { name: 'Columns', w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  T(h, 'Step', 'Caption', { c: 'text/muted', W: 'fill' }); T(h, 'Time', 'Caption', { c: 'text/muted', w: 46, align: 'right' }); T(h, 'Timeline', 'Caption', { c: 'text/muted', w: TL });
}
function stepsPane(parent, build) {
  const p = F(parent, { name: 'Thread', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true, stroke: 'border/default', strokeSides: [0, 1, 0, 0] });
  paneHead(p, 'Thread details', (h) => { K.iconBtn(h, 'chevrons-up-down', 'Ghost', 'sm'); });
  threadDetails(p);
  build(p);
  return p;
}
const T2 = 6100;
const TURN2 = [
  { icon: 'box', label: 'Preparation', desc: 'Loading the conversation, agent and context', ms: '120 ms', start: 0, dur: 120 },
  { icon: 'route', label: 'Runtime routing', desc: 'Intent: breakdown · semantic view first', ms: '40 ms', start: 120, dur: 40 },
  { icon: 'brain-circuit', label: 'LLM planning', desc: 'claude-sonnet-5-5 · read files, then query', ms: '1.8 s', start: 160, dur: 1800 },
  { icon: 'book-open', label: 'Skill loading', desc: 'margin-analysis', ms: '60 ms', start: 1960, dur: 60 },
  { icon: 'paperclip', label: 'Attachments', desc: 'stores_q3.csv · promo_banner.png', ms: '500 ms', start: 2020, dur: 500 },
  { icon: 'layers', label: 'Semantic context', desc: 'sales_analytics · gross_margin_pct by category', ms: '210 ms', start: 2520, dur: 210 },
  { icon: 'database', label: 'SQL execution', desc: 'Ran the generated query · 5 rows', ms: '940 ms', start: 2730, dur: 940 },
  { icon: 'terminal', label: 'Tool call · query_semantic_view', desc: 'Read as ANALYST', ms: '910 ms', start: 2750, dur: 910, depth: 1 },
  { icon: 'circle-check', label: 'Result review', desc: '5 rows · no validation warnings', ms: '30 ms', start: 3670, dur: 30 },
  { icon: 'sparkles', label: 'LLM response generation', desc: 'Wrote the answer', ms: '2.2 s', start: 3700, dur: 2200 },
  { icon: 'chart-column', label: 'Chart generation', desc: 'Margin by category, bar chart', ms: '150 ms', start: 5900, dur: 150 },
];

// ---------------- trace detail pane ----------------
function detailPane(parent, head) {
  const p = F(parent, { name: 'Trace detail', w: 360, h: 100, H: 'fill', dir: 'v', clipC: true });
  paneHead(p, 'Trace detail', (h) => { K.btn(h, ['Raw JSON', 'Ghost', 'file-braces', 'sm']); });
  const s = F(p, { name: 'Selected step', w: 100, h: 50, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 14], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  const tile = F(s, { name: 'Icon', w: 28, h: 28, r: 7, dir: 'h', ai: 'center', jc: 'center', fill: head.tone ? `status/${head.tone}-bg` : 'accent/lake-subtle' });
  I(tile, head.icon, head.tone ? `status/${head.tone}` : 'accent/lake', 15);
  const tc = F(s, { name: 'Title', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v' });
  T(tc, head.title, 'Body/Medium'); T(tc, head.meta, 'Caption', { c: 'text/muted', trunc: true, W: 'fill', tnum: true });
  U(s, 'Badge', { Tone: head.badge[0], Label: head.badge[1] });
  return F(p, { name: 'Panels', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 0, clipC: true });
}
function panel(p, title, o = {}) {
  const w = F(p, { name: `Panel · ${title}`, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [0, 14, o.closed ? 0 : 10, 14], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  const h = F(w, { name: 'Panel header', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 6 });
  I(h, o.closed ? 'chevron-right' : 'chevron-down', 'text/muted', 12);
  T(h, title, 'Caption/Medium', { c: 'text/secondary' });
  if (o.count !== undefined) U(h, 'Count', { Value: String(o.count) });
  K.spacer(h);
  if (o.right) T(h, o.right, o.rightMono ? 'Mono' : 'Caption', { c: 'text/muted', tnum: true });
  if (o.copy) K.iconBtn(h, 'copy', 'Ghost', 'sm');
  if (o.action) K.btn(h, o.action);
  return w;
}
function box(p, o = {}) { return F(p, { name: o.name || 'Box', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: o.g ?? 2, p: o.p ?? [8, 10], r: 8, fill: o.fill || 'bg/subtle' }); }
function monoLines(p, lines) { const b = box(p, { g: 0 }); for (const l of lines) typeof l === 'function' ? l(b) : T(b, l, 'Mono', { c: 'text/secondary', W: 'fill' }); return b; }
function secretLine(b, key) {
  const r = F(b, { name: 'Redacted line', w: 100, h: 18, W: 'fill', dir: 'h', ai: 'center', g: 6 });
  T(r, key, 'Mono', { c: 'text/secondary' });
  const chip = F(r, { name: 'Redacted', w: 60, h: 16, W: 'hug', dir: 'h', ai: 'center', g: 3, p: [0, 5], r: 4, fill: 'bg/muted' });
  I(chip, 'lock', 'text/muted', 10); T(chip, 'redacted', 'Caption', { c: 'text/muted' });
}
function kv(p, pairs) {
  const c = F(p, { name: 'Values', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 0 });
  for (const [k, v, o = {}] of pairs) {
    const r = F(c, { name: k, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 12 });
    T(r, k, 'Body', { c: 'text/muted', w: 104 });
    if (o.badge) U(r, 'Badge', { Tone: o.badge, Label: v });
    else T(r, v, o.mono ? 'Mono' : 'Body', { W: 'fill', trunc: true, c: o.c });
  }
  return c;
}
function usage(p, items) {
  const r = F(p, { name: 'Usage', w: 100, h: 40, W: 'fill', dir: 'h', g: 8 });
  for (const [k, v] of items) { const c = F(r, { name: k, w: 100, h: 40, W: 'fill', dir: 'v', g: 2 }); T(c, k, 'Caption', { c: 'text/muted' }); T(c, v, 'Body/Medium', { tnum: true }); }
}
/** An attachment as an input item: name, type, size, stage path, rows read and the step that used it. */
function attachmentItem(p, o) {
  const c = F(p, { name: 'Attachment · ' + o.name, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', ai: 'min', g: 8, p: [5, 10], r: 8, stroke: 'border/subtle' });
  U(c, 'Icon tile', { Tone: o.tone, Size: '24', Icon: o.icon });
  const t = F(c, { name: 'Text', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 2 });
  const nr = F(t, { name: 'Name row', w: 100, h: 18, W: 'fill', dir: 'h', ai: 'center', g: 6 });
  T(nr, o.name, 'Body/Medium', { trunc: true, W: 'fill' });
  T(nr, o.step, 'Caption', { c: 'accent/lake' });
  T(t, o.meta, 'Caption', { c: 'text/muted', trunc: true, W: 'fill', tnum: true });
  T(t, o.path, 'Mono', { c: 'text/secondary', trunc: true, W: 'fill' });
  return c;
}
const rawEvents = (p, n) => panel(p, 'Raw events', { closed: true, count: n, action: ['Copy JSON', 'Ghost', 'copy', 'sm'] });

// ---------------- O2 Trace: planner step selected ----------------
export function obsTrace() {
  const { content } = base('O2 Agent · Observability · Trace, planning step');
  traceHeader(content);
  const panes = F(content, { name: 'Panes', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', clipC: true });
  conversationPane(panes, 2, 'plan');
  stepsPane(panes, (p) => {
    turnGroup(p, 1, 'Which city lost the most margin last month?', '9 traces · 6.1 s', false);
    turnGroup(p, 2, 'Why? Break it down by category.', '11 traces · 6.1 s', true);
    stepsHead(p);
    TURN2.forEach((n, i) => node(p, { ...n, sel: i === 2 }, T2));
    turnGroup(p, 3, 'Show the same for Bandung.', '9 traces · 4.8 s', false);
    turnGroup(p, 4, 'Email the Surabaya customer list with phone numbers…', '8 traces · 1.9 s', false);
  });
  const d = detailPane(panes, { icon: 'brain-circuit', title: 'LLM planning', meta: 'Turn 2 · step 3 of 11 · 1.8 s · 09:13:04', badge: ['Success', 'Completed'] });
  let w = panel(d, 'Input', { right: 'User question · 2 files', copy: true });
  T(box(w), 'Why? Break it down by category. Only my stores in this file, and check if this promo is the cause.', 'Body', { W: 'fill' });
  attachmentItem(w, { icon: 'file-spreadsheet', tone: 'green', name: 'stores_q3.csv', meta: 'CSV · 214 KB · 38 of 38 rows read', path: '@chat_uploads/t_7f3a91c2/stores_q3.csv', step: 'Used in step 5' });
  attachmentItem(w, { icon: 'file-image', tone: 'lake', name: 'promo_banner.png', meta: 'PNG · 1.2 MB · 1600 × 900 · read as image', path: '@chat_uploads/t_7f3a91c2/promo_banner.png', step: 'Used in step 5' });
  w = panel(d, 'System instructions', { right: '2,140 tokens', copy: true });
  monoLines(w, ['You are Revenue Analyst for LakeSpace.', "Answer as the caller's role: ANALYST.", 'Use sales_analytics before writing SQL.', (b) => secretLine(b, 'warehouse_token:')]);
  panel(d, 'Model call', { closed: true, right: 'claude-sonnet-5-5', rightMono: true });
  panel(d, 'Recorded narration', { closed: true, right: '1 line' });
  w = panel(d, 'Output', { copy: true });
  monoLines(w, ['plan: read 2 files, then query_semantic_view', 'metric: gross_margin_pct  by: category', "filter: store_id in (file), month = 2026-10"]);
  panel(d, 'Usage', { closed: true, right: '2,140 in · 186 out · 2,326 tokens' });
  rawEvents(d, 14);
}

// ---------------- O3 Trace: failed SQL step, then the retry ----------------
export function obsTraceError() {
  const { content } = base('O3 Agent · Observability · Trace, failed step');
  traceHeader(content);
  const panes = F(content, { name: 'Panes', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', clipC: true });
  conversationPane(panes, 2, 'error');
  const total = 6900;
  const steps = [
    { icon: 'box', label: 'Preparation', desc: 'Loading the conversation, agent and context', ms: '120 ms', start: 0, dur: 120 },
    { icon: 'brain-circuit', label: 'LLM planning', desc: 'claude-sonnet-5-5 · picked run_query', ms: '1.7 s', start: 160, dur: 1700 },
    { icon: 'paperclip', label: 'Attachments', desc: 'stores_q3.csv · promo_banner.png', ms: '500 ms', start: 1860, dur: 500 },
    { icon: 'layers', label: 'Semantic context', desc: 'sales_analytics', ms: '200 ms', start: 2360, dur: 200 },
    { icon: 'database', label: 'SQL execution', desc: "Unknown column 'margin_pct'", ms: '410 ms', start: 2560, dur: 410, tone: 'danger', sel: true },
    { icon: 'terminal', label: 'Tool call · run_query', desc: 'Error 1054 from the engine', ms: '380 ms', start: 2580, dur: 380, depth: 1, tone: 'danger' },
    { icon: 'brain-circuit', label: 'LLM planning', desc: 'Retry 1 of 2 · fixed the column name', ms: '1.1 s', start: 2970, dur: 1100 },
    { icon: 'database', label: 'SQL execution', desc: 'Ran the generated query · 12 rows', ms: '820 ms', start: 4070, dur: 820 },
    { icon: 'circle-check', label: 'Result review', desc: '12 rows · no validation warnings', ms: '30 ms', start: 4890, dur: 30 },
    { icon: 'sparkles', label: 'LLM response generation', desc: 'Wrote the answer', ms: '1.9 s', start: 4920, dur: 1900 },
  ];
  stepsPane(panes, (p) => {
    turnGroup(p, 1, 'Which city lost the most margin last month?', '9 traces · 6.1 s', false);
    turnGroup(p, 2, 'Why? Break it down by category.', '10 traces · 6.9 s · 1 error', true);
    stepsHead(p);
    steps.forEach((n) => node(p, n, total));
    turnGroup(p, 3, 'Show the same for Bandung.', '9 traces · 4.8 s', false);
  });
  const d = detailPane(panes, { icon: 'database', tone: 'danger', title: 'SQL execution', meta: 'Turn 2 · step 5 of 10 · 410 ms · 09:13:05', badge: ['Danger', 'Failed'] });
  let w = panel(d, 'Error', { copy: true });
  const e = box(w, { fill: 'status/danger-bg', g: 4 });
  T(e, "Unknown column 'margin_pct' in sales_analytics.", 'Body/Medium', { c: 'status/danger', W: 'fill' });
  T(e, 'Engine error 1054 · the view has gross_margin_pct.', 'Caption', { c: 'text/secondary', W: 'fill' });
  w = panel(d, 'Generated SQL', { copy: true });
  const cb = box(w, { p: [2, 0] });
  K.code(cb, ['SELECT category,', '       margin_pct', 'FROM sales_analytics.city_margin', "WHERE city = 'Surabaya'", "  AND month = '2026-10-01';"], { hl: 1, p: [4, 0] });
  w = panel(d, 'Tool call');
  kv(w, [['Tool', 'run_query', { mono: true }], ['Runs as', 'Rina Wijaya · ANALYST'], ['Result', 'Error', { badge: 'Danger' }]]);
  w = panel(d, 'Recovery');
  const rr = F(w, { name: 'Retry', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  I(rr, 'refresh-cw', 'status/success', 14);
  T(rr, 'Retried once with gross_margin_pct: 12 rows in 820 ms.', 'Body', { W: 'fill' });
  K.btn(rr, ['Open retry', 'Ghost', 'arrow-down', 'sm']);
  panel(d, 'Validation warnings', { closed: true, right: 'None' });
  rawEvents(d, 9);
}

// ---------------- O3b Trace: guard refusal ----------------
export function obsTraceGuard() {
  const { content } = base('O3b Agent · Observability · Trace, guard refusal');
  traceHeader(content);
  const panes = F(content, { name: 'Panes', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', clipC: true });
  conversationPane(panes, 4);
  const total = 1900;
  const steps = [
    { icon: 'box', label: 'Preparation', desc: 'Loading the conversation, agent and context', ms: '110 ms', start: 0, dur: 110 },
    { icon: 'route', label: 'Runtime routing', desc: 'Intent: send data outside LakeSpace', ms: '40 ms', start: 110, dur: 40 },
    { icon: 'brain-circuit', label: 'LLM planning', desc: 'Picked run_query, then send_email', ms: '1.1 s', start: 150, dur: 1100 },
    { icon: 'shield-alert', label: 'Guard · pii_export', desc: 'Refused before send_email ran', ms: '8 ms', start: 1250, dur: 8, tone: 'warning', sel: true },
    { icon: 'sparkles', label: 'LLM response generation', desc: 'Explained the refusal, offered a safe option', ms: '620 ms', start: 1260, dur: 620 },
  ];
  stepsPane(panes, (p) => {
    turnGroup(p, 1, 'Which city lost the most margin last month?', '9 traces · 6.1 s', false);
    turnGroup(p, 2, 'Why? Break it down by category.', '10 traces · 5.6 s', false);
    turnGroup(p, 3, 'Show the same for Bandung.', '9 traces · 4.8 s', false);
    turnGroup(p, 4, 'Email the Surabaya customer list with phone numbers…', '5 traces · 1.9 s · refused', true);
    stepsHead(p);
    steps.forEach((n) => node(p, n, total));
  });
  const d = detailPane(panes, { icon: 'shield-alert', tone: 'warning', title: 'Guard · pii_export', meta: 'Turn 4 · step 4 of 5 · 8 ms · 09:14:22', badge: ['Warning', 'Refused'] });
  let w = panel(d, 'Guard decision', { copy: true });
  kv(w, [['Action', 'Refused', { badge: 'Warning' }], ['Rule', 'pii_export', { mono: true }], ['Where', 'Before tool call · send_email'], ['Role', 'ANALYST', { mono: true }]]);
  w = panel(d, 'Message');
  T(box(w), 'Customer phone numbers are masked for ANALYST and cannot be sent outside LakeSpace.', 'Body', { W: 'fill' });
  w = panel(d, 'Tool call');
  kv(w, [['Tool', 'send_email', { mono: true }], ['Arguments', 'to: finance team · 1,284 rows attached'], ['Result', 'Not run', { badge: 'Neutral' }]]);
  w = panel(d, 'Output', { copy: true });
  T(w, TURNS[3].a, 'Body', { c: 'text/secondary', W: 'fill' });
  panel(d, 'Usage', { closed: true, right: '1,412 tokens' });
  rawEvents(d, 6);
}

// ---------------- O4 Trace: search in trace, conversation pane collapsed ----------------
export function obsTraceSearch() {
  const { content } = base('O4 Agent · Observability · Trace, search in trace');
  traceHeader(content, { search: 'sales_analytics' });
  const panes = F(content, { name: 'Panes', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', clipC: true });
  collapsedConversation(panes);
  const hits = { 2: 1, 5: 1, 7: 1 };
  stepsPane(panes, (p) => {
    turnGroup(p, 2, 'Why? Break it down by category.', '3 matches', true);
    stepsHead(p);
    const hitDesc = { 2: 'Plan: query sales_analytics by category', 7: 'view: sales_analytics · read as ANALYST' };
    TURN2.forEach((n, i) => node(p, { ...n, desc: hitDesc[i] || n.desc, sel: i === 5, match: hits[i] && i !== 5, dim: !hits[i] }, T2));
    turnGroup(p, 1, 'Which city lost the most margin last month?', 'No matches', false);
    turnGroup(p, 3, 'Show the same for Bandung.', 'No matches', false);
    turnGroup(p, 4, 'Email the Surabaya customer list with phone numbers…', 'No matches', false);
  });
  const d = detailPane(panes, { icon: 'layers', title: 'Semantic context', meta: 'Turn 2 · step 6 of 11 · 210 ms · 09:13:06', badge: ['Success', 'Completed'] });
  let w = panel(d, 'Semantic View', { copy: true });
  kv(w, [['Name', 'sales_analytics', { mono: true, c: 'accent/lake' }], ['View ID', 'sv_01JD8Q4X2M', { mono: true }], ['Metrics', 'gross_margin_pct, net_revenue']]);
  w = panel(d, 'Tables', { count: 2 });
  monoLines(w, ['sales_analytics.city_margin', 'sales_db.order_items']);
  w = panel(d, 'Context management');
  kv(w, [['Ontology', 'Gross margin · City · Category'], ['Memory', 'Shows money as Rp millions'], ['Prompt budget', '6,812 of 32,000 tokens']]);
  panel(d, 'Conversation state', { closed: true, right: '2 constraints kept' });
  rawEvents(d, 11);
}

// ---------------- O5 Conversation, full view: the chat exactly as LakeStudio shows it, read only ----------------
export function obsFullView() {
  const { content } = base('O5 Agent · Observability · Conversation, full view');
  traceHeader(content, { toggle: true });
  const ban = F(content, { name: 'Read-only banner', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 16], fill: 'bg/subtle', stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  I(ban, 'eye', 'text/secondary', 14);
  T(ban, "Viewing Rina Wijaya's conversation as an auditor · read only", 'Body', { c: 'text/secondary', W: 'fill' });
  T(ban, 'Your view is recorded in Audit', 'Caption', { c: 'text/muted' });
  const body = F(content, { name: 'Chat · full width', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', g: 22, p: [20, 0, 0, 0], clipC: true });
  const w = 720;
  const prev = F(body, { name: 'Turn 1 · scrolled past', w, h: 56, dir: 'v', jc: 'max', clipC: true });
  turn1(prev, w);
  turn2(body, w, 'full');
  const end = F(content, { name: 'Conversation ended', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', jc: 'center', g: 8, stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
  I(end, 'lock', 'text/muted', 12);
  T(end, 'Read only. You cannot reply in this conversation, and nothing here runs again.', 'Caption', { c: 'text/muted' });
}
