// LakeStudio on tablet and phone. Owned by one worker.
// Compact (phone): bottom tabs Chat · News · Dashboards · Files · More; a chat thread hides the tabs and pins the composer.
// Medium (tablet): navigation rail; a second pane (artifact, story list, inspector) opens beside the content.
// Menus, popovers and right-click become sheets; hover becomes tap or touch and hold. Every target is at least 44 × 44.
import { F, T, I, U, R, V, cmd, ref, hex, VAR } from './lib.mjs';
import * as K from './kit.mjs';
import * as M from './mkit.mjs';
export const LIST = [];

const CW = 358; // phone content width (390 − 2 × 16)
const NAVY = '#0F2A44', PAGE = '#F5F6F8', STAR = '#EAB308';

// ---------------- small helpers ----------------
const vs = (p) => F(p, { name: 'Spacer', w: 1, h: 1, H: 'fill' });
const hs = (p) => F(p, { name: 'Spacer', w: 1, h: 1, W: 'fill' });
const row = (p, o = {}) => F(p, { name: o.name || 'Row', w: 100, h: o.h || 20, W: o.W || 'fill', H: o.h ? undefined : 'hug', dir: 'h', ai: o.ai || 'center', g: o.g ?? 8, p: o.p, jc: o.jc, wrap: o.wrap });
const col = (p, o = {}) => F(p, { name: o.name || 'Column', w: o.w || 100, h: 20, W: o.w ? undefined : (o.W || 'fill'), H: 'hug', dir: 'v', g: o.g ?? 4, p: o.p, ai: o.ai });
const fillW = (as) => cmd('node.set', { ids: [ref(as)], props: { sizingH: 'fill' } });
/** Display and reading text in sizes above the app scale (phone inputs and reading text use 16). */
function D(parent, text, size, o = {}) {
  const lh = o.lh || Math.round(size * (o.weight === 'Regular' ? 1.5 : 1.2));
  const tok = o.c || 'text/primary';
  const props = { fontFamily: 'Geist', fontStyle: o.weight || 'Medium', fontSize: size, lineHeight: lh, letterSpacing: o.ls ?? (o.weight === 'Regular' ? 0 : -Math.round(size * 0.02 * 10) / 10), fills: [hex(tok)] };
  if (o.align) props.textAlign = o.align;
  const p = { type: 'text', text: String(text), name: o.name || 'Text', parent: ref(parent), props, select: false };
  if (o.w) p.width = o.w;
  const as = cmd('node.create', p);
  if (VAR[tok]) cmd('variable.bind', { ids: [ref(as)], field: 'fill', variable: ref(VAR[tok]) });
  if (o.tnum) cmd('node.set', { ids: [ref(as)], props: { features: { tnum: true } } });
  return as;
}
const P = (p, text, o = {}) => D(p, text, o.size || 15, { weight: 'Regular', lh: o.lh || 22, w: o.w || CW, c: o.c });
function chip(p, icon, label, o = {}) {
  const c = F(p, { name: 'Chip · ' + label, w: 60, h: o.h || 32, W: 'hug', dir: 'h', g: 6, ai: 'center', p: [0, 10, 0, 8], r: 8, fill: o.fill || 'bg/muted', stroke: o.stroke || null });
  if (icon) I(c, icon, o.ic || 'text/secondary', 14);
  T(c, label, 'Caption/Medium', { c: o.c || 'text/primary' });
  if (o.x) I(c, 'x', 'text/muted', 12);
  return c;
}
/** Touch pill: 44 tall hit area around a 36 tall visual. */
function pill(p, icon, label, o = {}) {
  const hit = F(p, { name: 'Tap · ' + label, w: 60, h: M.TAP, W: 'hug', dir: 'h', ai: 'center' });
  const c = F(hit, { name: 'Pill', w: 60, h: 36, W: 'hug', dir: 'h', g: 6, ai: 'center', p: [0, 10, 0, 10], r: 18, fill: o.fill || null, stroke: o.stroke === undefined ? 'border/default' : o.stroke });
  if (icon) I(c, icon, o.ic || 'text/secondary', 16);
  T(c, label, 'Body/Medium', { c: o.c || 'text/primary' });
  if (o.chev !== false) I(c, 'chevron-down', 'text/muted', 14);
  return hit;
}
function sendBtn(p, o = {}) {
  const b = F(p, { name: 'Tap · Send', w: M.TAP, h: M.TAP, r: 22, fill: o.off ? 'bg/emphasis' : 'action/primary', dir: 'h', ai: 'center', jc: 'center' });
  I(b, 'arrow-up', o.off ? 'text/disabled' : 'text/inverse', 20);
  return b;
}
/** Phone composer: chips, a 16 px text area (one 44 px row, grows to six lines), toolbar Attach · agent · model · Send. */
function composer(p, o = {}) {
  const c = F(p, { name: 'Composer', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 2, p: [8, 6, 6, 12], r: 20, fill: 'bg/surface', stroke: o.focus ? 'accent/lake' : 'border/strong', sw: o.focus ? 1.5 : 1 });
  if (o.chips) { const r = row(c, { name: 'Attachments', wrap: true, g: 6, p: [4, 6, 2, 0] }); for (const [ic, t] of o.chips) chip(r, ic, t, { x: true }); }
  const tx = F(c, { name: 'Text area', w: 100, h: 44, W: 'fill', H: 'hug', dir: 'v', jc: 'center', p: [6, 6, 6, 0] });
  if (o.text) D(tx, o.text, 16, { weight: 'Regular', lh: 22, w: o.textW || 300 });
  else D(tx, o.placeholder || 'Ask Astro about your data', 16, { weight: 'Regular', lh: 22, c: 'text/muted' });
  const tb = row(c, { name: 'Toolbar', g: 2 });
  M.tapIcon(tb, 'paperclip', { label: 'Attach', c: o.attachOn ? 'accent/lake' : 'text/secondary', fill: o.attachOn ? 'accent/lake-subtle' : null });
  pill(tb, 'brain-circuit', 'Revenue Analyst', { ic: 'accent/lake', stroke: null });
  M.tapIcon(tb, 'cpu', { label: 'Model' });
  hs(tb); sendBtn(tb, { off: !o.text && !o.chips });
  if (o.note !== false) T(p, 'Astro can make mistakes. Double-check what matters.', 'Caption', { c: 'text/muted', align: 'center', W: 'fill' });
  return c;
}
function userBubble(p, text, o = {}) {
  const r = F(p, { name: 'User turn', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', ai: 'max', g: 6 });
  if (o.files) { const fr = row(r, { W: 'hug', g: 6 }); for (const [ic, t] of o.files) chip(fr, ic, t, { fill: 'bg/surface', stroke: 'border/default' }); }
  const b = F(r, { name: 'Bubble', w: 100, h: 20, W: 'hug', H: 'hug', p: [10, 14], r: 18, fill: 'bg/muted', dir: 'v' });
  D(b, text, 15, { weight: 'Regular', lh: 21, w: o.w || 270 });
}
function agentHead(p, meta) {
  const r = row(p, { g: 8 });
  const m = F(r, { name: 'Agent mark', w: 24, h: 24, r: 12, fill: 'accent/lake-subtle', dir: 'h', ai: 'center', jc: 'center' }); I(m, 'brain-circuit', 'accent/lake', 14);
  T(r, 'Revenue Analyst', 'Body/Medium'); if (meta) T(r, meta, 'Caption', { c: 'text/muted' });
}
/** Folded line (Thought / Ran N queries). The whole row is the 44 px tap target. */
function folded(p, icon, label, meta, o = {}) {
  const r = F(p, { name: 'Tap · ' + label, w: 100, h: M.TAP, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12], r: 12, stroke: o.card ? 'border/default' : null, fill: o.card ? 'bg/surface' : null });
  I(r, icon, o.ic || 'text/muted', 16); T(r, label, 'Body/Medium', { c: 'text/secondary' }); if (meta) T(r, meta, 'Caption', { c: 'text/muted' });
  hs(r); I(r, 'chevron-down', 'text/muted', 16);
  return r;
}
function kpi(p, label, value, delta, o = {}) {
  const c = F(p, { name: 'KPI · ' + label, w: o.w || 171, h: 84, dir: 'v', g: 4, p: [12, 12], r: 12, stroke: 'border/default', fill: o.fill || 'bg/surface' });
  T(c, label, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  D(c, value, 22, { tnum: true });
  const d = row(c, { g: 4 }); I(d, o.bad ? 'trending-up' : 'trending-up', o.bad ? 'status/danger' : 'status/success', 13);
  T(d, delta, 'Caption', { c: o.bad ? 'status/danger' : 'status/success', tnum: true, trunc: true, W: 'fill' });
  return c;
}
function kpiGrid(p, items, w = CW) {
  const g = F(p, { name: 'KPI grid · 2 per row', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 8 });
  for (const it of items) kpi(g, it[0], it[1], it[2], { w: Math.floor((w - 10) / 2), bad: it[3] });
  return g;
}
function artifactCard(p, icon, tone, title, meta) {
  const c = F(p, { name: 'Artifact card', w: 100, h: 64, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 4, 0, 12], r: 14, stroke: 'border/default', fill: 'bg/surface' });
  U(c, 'Icon tile', { Tone: tone, Size: '32', Icon: icon });
  const t = col(c, { g: 1 }); T(t, title, 'Body/Medium', { trunc: true, W: 'fill' }); T(t, meta, 'Caption', { c: 'text/muted' });
  const o = F(c, { name: 'Tap · Open', w: 60, h: M.TAP, W: 'hug', dir: 'h', ai: 'center', p: [0, 12], r: 10 }); T(o, 'Open', 'Body/Medium', { c: 'accent/lake' });
  return c;
}
function sectionLabel(p, text, right) {
  const r = row(p, { p: [8, 0, 2, 0] }); T(r, text, 'Caption/Medium', { c: 'text/muted' }); if (right) { hs(r); T(r, right, 'Caption/Medium', { c: 'text/muted' }); }
}
/** Block arrow pointing down: a free shape placed again for the phone layout. */
function downArrow(p, w, h, label) {
  const f = F(p, { name: 'Shape · arrow (phone layout)', w: 100, h, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 0, 0, 40] });
  const box = F(f, { name: 'Arrow', w, h });
  V(box, `M${w * 0.28} 0L${w * 0.72} 0L${w * 0.72} ${h * 0.52}L${w} ${h * 0.52}L${w / 2} ${h}L0 ${h * 0.52}L${w * 0.28} ${h * 0.52}Z`, { fill: 'accent/lake', stroke: null, sw: 0, name: 'Block arrow · down' });
  T(f, label, 'Body/Medium', { c: 'accent/lake' });
  return f;
}
const spread = (labels, n) => {
  if (!labels || labels.length >= n) return labels;
  const out = Array(n).fill('');
  labels.forEach((l, i) => { out[Math.round((i * (n - 1)) / (labels.length - 1))] = l; });
  return out;
};
const bars = (p, data, o = {}) => K.barChart(p, data, { w: o.w || CW - 24, h: o.h || 120, bw: o.bw || 14, labels: spread(o.labels, data.length), highlight: o.highlight, color: o.color });
function card(p, title, sub, o = {}) {
  const c = F(p, { name: 'Card · ' + title, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [8, 4, 12, 12], r: 12, stroke: 'border/default', fill: o.fill || 'bg/surface' });
  const h = row(c, { g: 6 }); const t = col(h, { g: 1 }); T(t, title, 'Body/Medium', { trunc: true, W: 'fill' }); if (sub) T(t, sub, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  if (o.more !== false) M.tapIcon(h, 'ellipsis', { label: 'Visual menu', size: 18 }); else F(h, { name: 'gap', w: 4, h: 44 });
  return c;
}
function searchField(p, text) {
  const s = F(p, { name: 'Search', w: 100, h: M.TAP, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12], r: 12, fill: 'bg/muted' });
  I(s, 'search', 'text/muted', 18); D(s, text, 16, { weight: 'Regular', lh: 22, c: 'text/muted' });
  return s;
}
function segmented(p, items, active, w) {
  const s = F(p, { name: 'Segmented', w: w || 100, h: 40, W: w ? undefined : 'fill', dir: 'h', p: 2, r: 10, fill: 'bg/muted', g: 2 });
  for (const it of items) { const on = it === active; const b = F(s, { name: 'Tap · ' + it, w: 10, h: 36, W: 'fill', dir: 'h', ai: 'center', jc: 'center', r: 8, fill: on ? 'bg/surface' : null, stroke: on ? 'border/default' : null }); T(b, it, on ? 'Body/Medium' : 'Body', { c: on ? 'text/primary' : 'text/secondary' }); }
  return s;
}
const permPill = (p, label) => pill(p, null, label, { stroke: 'border/default' });

/** A data grid; o: { colW, sticky (first column fixed with an edge), hl (row index) } */
function grid(p, cols, rows, o = {}) {
  const g = F(p, { name: o.sticky ? 'Grid · sticky first column' : 'Grid', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', clipC: true });
  const line = (cells, head, hl) => {
    const r = F(g, { name: head ? 'Header' : 'Row', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', fill: head ? 'bg/subtle' : hl ? 'bg/selected' : null, stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
    cells.forEach((c, i) => {
      const st = o.sticky && i === 0;
      const cell = F(r, { name: st ? 'Cell · sticky' : 'Cell', w: o.colW[i], h: 40, dir: 'h', ai: 'center', p: [0, 10], fill: st ? (head ? 'bg/subtle' : hl ? 'bg/selected' : 'bg/surface') : null,
        stroke: st ? 'border/strong' : null, strokeSides: [0, 1, 0, 0] });
      T(cell, c, head ? 'Caption/Medium' : 'Body', { c: head ? 'text/muted' : 'text/primary', tnum: i > 0, trunc: true, W: 'fill' });
    });
  };
  line(cols, true); rows.forEach((r, i) => line(r, false, i === o.hl));
  return g;
}

/** Root screen of a tab: no Back or Menu, so the title keeps the 16 px content inset. Returns { s, content, bar }. */
function rootPhone(name, o = {}) {
  const r = M.phone(name, { ...o, noAppBar: true, p: 0, g: 0 });
  const b = F(r.content, { name: 'App bar', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 4, p: [0, 8, 0, 16], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  const t = F(b, { name: 'Title', w: 100, h: 40, W: 'fill', dir: 'v', jc: 'center' });
  T(t, o.title || '', 'Title/Section', { trunc: true, W: 'fill' }); if (o.subtitle) T(t, o.subtitle, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  for (const a of o.actions || []) M.tapIcon(b, a, { label: a, c: a === 'star' ? STAR : undefined });
  const content = F(r.content, { name: 'Content', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: o.g ?? 12, p: o.ip ?? [12, 16, 16, 16], clipC: true, fill: o.contentBg || null });
  return { ...r, content };
}

// =====================================================================
// Row 1 · Chat
// =====================================================================
function chatWelcome() {
  M.boardRow('Chat', 'Compact: the Chat tab opens on a new chat with suggestions as full-width rows. Inside a thread the tab bar hides and the composer is pinned above the home indicator; Back returns to the tabs. Inputs use 16 px text so phones do not zoom. Medium: an artifact opens beside the chat.');
  const { content } = rootPhone('M1 Phone · Chat · Welcome', { app: 'studio', tab: 'Chat', title: 'New chat', subtitle: 'ANALYST', actions: ['history', 'square-pen'] });
  const g = col(content, { g: 4, p: [16, 0, 4, 0] }); D(g, 'Good afternoon, Dwicky', 24); T(g, 'What would you like to work on?', 'Body', { c: 'text/muted' });
  sectionLabel(content, 'Suggested questions');
  const list = col(content, { g: 0 });
  const sug = [['chart-line', 'Why did refunds rise in Surabaya last month?', 'sales_semantic · refunds'], ['dollar-sign', 'Which product lines lost margin this quarter?', 'finance_semantic · margin'], ['users', 'Which Gold members are most likely to churn?', 'customer_semantic · churn']];
  sug.forEach(([ic, t, d], i) => M.touchRow(list, { title: t, sub: d, icon: ic, tone: 'lake', h: 60, last: i === sug.length - 1 }));
  vs(content);
  composer(content, {});
}
function chatAnswer() {
  const { content } = M.phone('M2 Phone · Chat · Answer', { app: 'studio', back: true, title: 'Why did refunds rise in Surabaya?', subtitle: 'Revenue Analyst · ANALYST', actions: ['share-2'], g: 10,
    footer: (f) => {
      composer(f, { note: false });
      // The answer runs past the screen: a round button above the composer jumps to the end, and hides once the end is on screen.
      const j = F(f, { name: 'Jump to latest', w: 40, h: 40, x: 175, y: -52, absolute: true, dir: 'h', ai: 'center', jc: 'center', r: 20, fill: 'bg/surface', stroke: 'border/strong' });
      I(j, 'arrow-down', 'text/primary', 18);
    } });
  userBubble(content, 'Why did refunds rise in Surabaya last month? Compare with other cities.');
  agentHead(content, 'Answered in 38 s');
  folded(content, 'brain', 'Thought for 12 s');
  folded(content, 'database', 'Ran 2 queries', '3.4 s', { card: true, ic: 'status/success' });
  P(content, 'Surabaya’s refund rate doubled from 3.1% to 6.2% after Oct 27, when East Java orders moved to a new courier. Damaged-on-arrival returns explain 71% of the increase.');
  kpiGrid(content, [['Refund rate, Surabaya', '6.2%', '+3.1 pt', true], ['Refunds, 30 days', '2,314', '+96%', true], ['Damaged on arrival', '71%', 'of new refunds', true], ['Other cities', '3.2%', '+0.1 pt']]);
  const c = card(content, 'Refund rate by week', 'Surabaya vs other cities');
  K.lineChart(c, [{ data: [3.0, 3.1, 3.2, 3.1, 4.9, 5.8, 6.2], color: hex('chart/1') }, { data: [3.1, 3.2, 3.1, 3.2, 3.2, 3.3, 3.2], color: hex('chart/7') }], { w: CW - 24, h: 96, labels: ['W40', 'W43', 'W46'] });
  artifactCard(content, 'sheet', 'green', 'Refunds by courier', 'Sheet · v3');
}
function chatAttach() {
  const { s, content } = M.phone('M3 Phone · Chat · Attach sheet', { app: 'studio', back: true, title: 'Compare Jakarta vs Bandung margin', subtitle: 'Revenue Analyst', footer: (f) => composer(f, { attachOn: true, note: false }) });
  userBubble(content, 'Compare gross margin for Jakarta and Bandung stores this quarter.');
  agentHead(content, 'Answered in 21 s');
  P(content, 'Jakarta stores kept a 31.4% gross margin this quarter, 2.1 points above Bandung at 29.3%.');
  const b = M.sheet(s, { title: 'Add to this chat', h: 410 });
  const items = [['upload', 'Upload from device', 'CSV, Excel, PDF, images · up to 20 MB'], ['image', 'Take a photo', 'Receipts, shelves, whiteboards'], ['folder', 'From My files', '38 files'], ['hard-drive', 'From a stage', '@sales_stage, @finance_stage']];
  items.forEach(([ic, t, d], i) => M.touchRow(b, { title: t, sub: d, icon: ic, tone: 'slate', h: 60, last: i === items.length - 1 }));
  T(b, 'Files stay in this chat and in My files. They are not added to your data.', 'Caption', { c: 'text/muted', w: 340 });
}
function chatMention() {
  const { s, content } = M.phone('M4 Phone · Chat · @ mention sheet', { app: 'studio', back: true, title: 'Compare Jakarta vs Bandung margin', subtitle: 'Revenue Analyst', footer: (f) => composer(f, { focus: true, text: 'Break this down by category using @fin', note: false }) });
  userBubble(content, 'Compare gross margin for Jakarta and Bandung stores this quarter.');
  const b = M.sheet(s, { title: 'Mention', h: 560 });
  searchField(b, 'fin');
  sectionLabel(b, 'Semantic views');
  M.touchRow(b, { title: 'finance_semantic', sub: 'Semantic view · 14 metrics', icon: 'layers', tone: 'lake', chevron: false });
  M.touchRow(b, { title: 'finance_semantic.margin_by_category', sub: 'Metric', icon: 'layers', tone: 'lake', chevron: false });
  M.touchRow(b, { title: 'sales_semantic.gross_margin', sub: 'Metric', icon: 'layers', tone: 'lake', chevron: false, last: true });
  sectionLabel(b, 'Files');
  M.touchRow(b, { title: 'Finance pack Q3.xlsx', sub: 'In this chat', icon: 'sheet', tone: 'green', chevron: false });
  M.touchRow(b, { title: 'Margin review notes.pdf', sub: 'My files · Nov 28', icon: 'file-text', tone: 'rose', chevron: false, last: true });
  T(b, 'Agents answer from semantic views and the business ontology, so tables are not listed.', 'Caption', { c: 'text/muted', w: 340 });
}
function chatList() {
  const { content } = rootPhone('M5 Phone · Chat · Chats', { app: 'studio', tab: 'Chat', title: 'Chats', subtitle: 'Opened from History', actions: ['square-pen'], g: 6 });
  searchField(content, 'Search chats');
  const groups = [['Today', [['Why did refunds rise in Surabaya?', 'Revenue Analyst · 14:20'], ['Q4 board pack, revenue slides', 'Revenue Analyst · 11:02']]],
    ['This week', [['Churn drivers for Gold members', 'Customer Insights · Mon'], ['Weekly sales memo', 'Revenue Analyst · Mon'], ['Compare Jakarta vs Bandung margin', 'Revenue Analyst · Sun']]],
    ['Earlier', [['Supplier delay root cause', 'Supply Analyst · Nov 24'], ['Draft pricing test plan', 'Revenue Analyst · Nov 20']]]];
  for (const [g, items] of groups) {
    sectionLabel(content, g);
    const l = col(content, { g: 0 });
    items.forEach(([t, d], i) => M.touchRow(l, { title: t, sub: d, icon: 'message-square', tone: 'slate', last: i === items.length - 1 }));
  }
}
function chatTablet() {
  const { content } = M.tablet('M6 Tablet · Chat beside an artifact', { app: 'studio', active: 'New chat', title: 'Why did refunds rise in Surabaya?', crumbs: ['Chats'], p: 0, g: 0,
    actions: (b) => M.tapIcon(b, 'share-2', { label: 'Share' }) });
  const split = F(content, { name: 'Split · chat | artifact', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  const chat = F(split, { name: 'Chat column', w: 340, h: 100, H: 'fill', dir: 'v', g: 10, p: [16, 16], stroke: 'border/default', strokeSides: [0, 1, 0, 0], clipC: true });
  userBubble(chat, 'Put the refunds by courier in a sheet I can share.', { w: 240 });
  agentHead(chat, '12 s');
  folded(chat, 'database', 'Ran 1 query', '1.2 s', { card: true, ic: 'status/success' });
  D(chat, 'I made a sheet with refunds by courier and city for the last 60 days. The new courier accounts for 64% of Surabaya refunds.', 15, { weight: 'Regular', lh: 22, w: 300 });
  const ac = F(chat, { name: 'Artifact card · open beside', w: 100, h: 64, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 12], r: 14, stroke: 'accent/lake', sw: 1.5, fill: 'bg/selected' });
  U(ac, 'Icon tile', { Tone: 'green', Size: '32', Icon: 'sheet' }); const at = col(ac, { g: 1 }); T(at, 'Refunds by courier', 'Body/Medium'); T(at, 'Sheet · v3 · open beside', 'Caption', { c: 'text/muted' });
  vs(chat);
  composer(chat, {});
  const art = F(split, { name: 'Artifact pane', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 10, clipC: true });
  const ah = F(art, { name: 'Pane header', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 4, 0, 12], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  U(ah, 'Icon tile', { Tone: 'green', Size: '24', Icon: 'sheet' }); const ht = col(ah, { g: 0 }); T(ht, 'Refunds by courier', 'Body/Medium'); T(ht, 'Sheet · v3', 'Caption', { c: 'text/muted' });
  M.tapIcon(ah, 'maximize-2', { label: 'Full screen' }); M.tapIcon(ah, 'x', { label: 'Close pane' });
  const gw = F(art, { name: 'Grid area', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', p: [0, 12] });
  grid(gw, ['Courier', 'City', 'Orders', 'Refunds', 'Rate'], [['JNE Express', 'Surabaya', '18,420', '1,481', '8.0%'], ['SiCepat', 'Surabaya', '9,880', '402', '4.1%'], ['JNE Express', 'Malang', '6,120', '214', '3.5%'], ['AnterAja', 'Jakarta', '31,240', '962', '3.1%'], ['SiCepat', 'Bandung', '12,060', '371', '3.1%'], ['JNE Express', 'Jakarta', '28,400', '880', '3.1%'], ['AnterAja', 'Bandung', '8,310', '249', '3.0%']], { colW: [104, 84, 64, 64, 48], hl: 0 });
  T(gw, 'On a tablet the artifact opens beside the chat. On a phone it opens full screen with Back to chat.', 'Caption', { c: 'text/muted', w: 340 });
}
LIST.push('chatWelcome', 'chatAnswer', 'chatAttach', 'chatMention', 'chatList', 'chatTablet');

// =====================================================================
// Row 2 · News
// =====================================================================
const NEWS_LINE = [{ data: [5.2, 5.6, 5.4, 5.9, 9.8, 11.2, 11.8] }, { data: [5.1, 5.0, 5.3, 5.2, 5.2, 5.4, 5.2] }];
const newsSeries = () => [{ ...NEWS_LINE[0], color: hex('chart/1') }, { ...NEWS_LINE[1], color: hex('chart/7') }];
function newsFront() {
  M.boardRow('News', 'Compact: one column. The masthead scales down, the live ticker becomes a strip you swipe, the lead story runs full width and In brief stacks below. Reading text is 16/24. Medium: two columns, the lead story beside In brief.');
  const { content } = rootPhone('M7 Phone · News · Front page', { app: 'studio', tab: 'News', title: 'Edition 214', subtitle: 'Monday, 30 November 2026', actions: ['bell'], ip: [0, 0, 16, 0], g: 0 });
  const mast = col(content, { g: 2, p: [12, 16, 10, 16], ai: 'center' });
  D(mast, 'Toko Nusantara Daily', 26, { align: 'center', w: CW });
  T(mast, 'Written by Astro from 41 checks at 06:00', 'Caption', { c: 'text/muted' });
  const tick = F(content, { name: 'Live strip · swipe', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 16, p: [0, 16], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [1, 0, 1, 0], clipC: true });
  const live = row(tick, { W: 'hug', g: 4 }); R(live, { w: 6, h: 6, r: 3, fill: 'status/danger', name: 'Live dot' }); T(live, 'Live', 'Caption/Medium');
  for (const [t, v, bad] of [['Bandung stock-outs', '41 SKUs', true], ['Gold churn', '1.9%', false], ['Jakarta basket', 'Rp 286K', false], ['Card fees', 'Rp 182M', true]]) {
    const it = row(tick, { W: 'hug', g: 4 }); T(it, t, 'Caption', { c: 'text/secondary' }); T(it, v, 'Caption/Medium', { c: bad ? 'status/danger' : 'status/success', tnum: true });
  }
  const st = col(content, { g: 10, p: [14, 16, 0, 16] });
  const tags = row(st, { g: 6 }); U(tags, 'Badge', { Tone: 'Danger', Label: 'Critical' }); T(tags, 'Operations desk · 2 h ago', 'Caption', { c: 'text/muted' });
  D(st, 'Refunds in Surabaya doubled after the courier switch', 24, { w: CW, lh: 29 });
  D(st, 'Since JNE Express took over Surabaya deliveries on 18 November, 11.8% of orders there came back as refunds, against 5.6% the month before.', 16, { weight: 'Regular', lh: 24, w: CW });
  K.legend(st, [['Surabaya', 'chart/1'], ['Other cities', 'chart/7']]);
  K.lineChart(st, newsSeries(), { w: CW, h: 100, labels: ['1 Nov', '15 Nov', '30 Nov'] });
  const ib = col(content, { g: 0, p: [10, 16, 0, 16] });
  sectionLabel(ib, 'In brief', '9 stories');
  const br = [['Sales', 'Jakarta baskets grew for a third week', '+4.2%'], ['Customers', 'Gold members return fewer items', '−41%'], ['Supply', 'Two suppliers missed the Thursday slot', '61 SKUs', true]];
  br.forEach(([d, t, v, bad], i) => M.touchRow(ib, { title: t, sub: d, last: i === br.length - 1, right: (r) => T(r, v, 'Caption/Medium', { c: bad ? 'status/danger' : 'status/success', tnum: true }) }));
}
function newsStory() {
  const { content } = M.phone('M8 Phone · News · Reading a story', { app: 'studio', back: true, title: 'Operations desk', actions: ['bookmark', 'share-2'], g: 14,
    footer: (f) => M.tapBtn(f, 'Ask about this story', { icon: 'sparkles', W: 'fill' }) });
  const tags = row(content, { g: 6 }); U(tags, 'Badge', { Tone: 'Danger', Label: 'Critical' }); T(tags, 'Verified against 3 queries · 06:00', 'Caption', { c: 'text/muted' });
  D(content, 'Refunds in Surabaya doubled after the courier switch', 26, { w: CW, lh: 31 });
  D(content, 'Since JNE Express took over Surabaya deliveries on 18 November, 11.8% of orders there came back as refunds. Damaged parcels explain most of the rise.', 16, { weight: 'Regular', lh: 24, w: CW });
  D(content, 'What happened', 17, { w: CW });
  D(content, '2,914 Surabaya orders were refunded in the 12 days after the switch. 71% were marked “arrived damaged”, a reason that was 22% before.', 16, { weight: 'Regular', lh: 24, w: CW });
  const c = card(content, 'Refund rate by delivery city', 'Last 30 days', { more: false });
  K.lineChart(c, newsSeries(), { w: CW - 24, h: 96, labels: ['1 Nov', '15 Nov', '30 Nov'] });
  T(c, 'Tap a point to see the day. Touch and hold, then slide, to compare days.', 'Caption', { c: 'text/muted' });
  D(content, 'What to check', 17, { w: CW });
  D(content, 'Whether damage is limited to fragile categories, and if Malang, on the same courier since Friday, starts to follow.', 16, { weight: 'Regular', lh: 24, w: CW });
}
function newsTablet() {
  const { content } = M.tablet('M9 Tablet · News · Front page', { app: 'studio', active: 'News', title: 'Toko Nusantara Daily', crumbs: ['Edition 214 · Monday, 30 November 2026'], p: [16, 20], g: 14,
    actions: (b) => M.tapIcon(b, 'bell', { label: 'Alerts' }) });
  const W = 820 - 76 - 8 - 40;
  const k = row(content, { g: 8 });
  for (const [l, v, d, bad] of [['Revenue yesterday', 'Rp 4.82 B', '+6%'], ['Orders', '38,412', '+3.4%'], ['Refund rate', '6.1%', '+0.9 pts', true], ['Stock-outs', '112 SKUs', '+18', true]]) kpi(k, l, v, d, { w: (W - 24) / 4, bad });
  const two = F(content, { name: 'Two columns', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', g: 20 });
  const lead = F(two, { name: 'Lead story', w: 410, h: 100, H: 'fill', dir: 'v', g: 10 });
  const tags = row(lead, { g: 6 }); U(tags, 'Badge', { Tone: 'Danger', Label: 'Critical' }); T(tags, 'Operations desk · 2 h ago', 'Caption', { c: 'text/muted' });
  D(lead, 'Refunds in Surabaya doubled after the courier switch', 28, { w: 410, lh: 34 });
  D(lead, 'Since JNE Express took over Surabaya deliveries on 18 November, 11.8% of orders there came back as refunds, against 5.6% the month before. Damaged parcels explain most of the rise.', 16, { weight: 'Regular', lh: 24, w: 410 });
  K.legend(lead, [['Surabaya', 'chart/1'], ['Other cities', 'chart/7']]);
  K.lineChart(lead, newsSeries(), { w: 410, h: 150, labels: ['1 Nov', '15 Nov', '30 Nov'] });
  D(lead, '2,914 Surabaya orders were refunded in the 12 days after the switch. 71% were marked “arrived damaged”, a reason that was 22% before.', 16, { weight: 'Regular', lh: 24, w: 410 });
  const side = F(two, { name: 'In brief', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 0, stroke: 'border/default', strokeSides: [0, 0, 0, 1], p: [0, 0, 0, 16] });
  sectionLabel(side, 'In brief', '9 stories');
  for (const [d, t, s, v, bad] of [['Sales', 'Jakarta baskets grew for a third week', 'Average basket Rp 286K', '+4.2%'], ['Customers', 'Gold members return fewer items', '41% fewer returns', '−41%'], ['Supply', 'Two suppliers missed the Thursday slot', '61 SKUs at risk in Bandung', '61 SKUs', true], ['Finance', 'Card fees rose with the new acquirer', 'Rp 182 M in November', '+1.2%', true], ['Operations', 'Same-day delivery back above 90%', 'Jakarta 92.4%', '92.4%']]) {
    const it = F(side, { name: 'Brief · ' + t, w: 100, h: 76, W: 'fill', dir: 'v', g: 3, p: [10, 0], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0], jc: 'center' });
    const h = row(it, { g: 6 }); T(h, d, 'Caption/Medium', { c: 'text/muted' }); hs(h); T(h, v, 'Caption/Medium', { c: bad ? 'status/danger' : 'status/success', tnum: true });
    T(it, t, 'Body/Medium', { trunc: true, W: 'fill' }); T(it, s, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  }
}
LIST.push('newsFront', 'newsStory', 'newsTablet');

// =====================================================================
// Row 3 · Dashboards
// =====================================================================
function dashThumb(p, color, w, h) {
  const t = F(p, { name: 'Thumbnail', w, h, r: 8, fill: PAGE, dir: 'v', clipC: true, stroke: 'border/default' });
  R(t, { w, h: 10, fill: color, name: 'Header band' });
  const b = F(t, { name: 'Bars', w, h: h - 10, dir: 'h', ai: 'max', g: 3, p: [6, 8] });
  [10, 14, 12, 18, 16, 22].forEach((v) => R(b, { w: 5, h: v, r: 1, fill: color }));
  return t;
}
function starTap(p, on) {
  const s = F(p, { name: on ? 'Tap · Remove from favorites' : 'Tap · Add to favorites', w: M.TAP, h: M.TAP, dir: 'h', ai: 'center', jc: 'center', r: 10 });
  I(s, 'star', on ? STAR : 'text/muted', 20);
  return s;
}
function dashList() {
  M.boardRow('Dashboards', 'Compact: the report switches to its phone layout, arranged once by the author: KPI cards two per row, each visual full width in the author’s order. Free shapes have a phone layout too: each is hidden or placed again, like the arrow between stacked cards. Filters open in a sheet, and a tap on a bar opens drill to detail in a sheet. Medium: visuals pair up two per row.');
  const { content } = rootPhone('M10 Phone · Dashboards · List with Favorites', { app: 'studio', tab: 'Dashboards', title: 'Dashboards', actions: ['search', 'plus'], g: 6 });
  segmented(content, ['All 9', 'Shared 4', 'Drafts 3'], 'All 9');
  const item = (p, title, meta, color, fav, last) => {
    const r = F(p, { name: 'Dashboard · ' + title, w: 100, h: 72, W: 'fill', dir: 'h', ai: 'center', g: 12, stroke: last ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
    dashThumb(r, color, 64, 48);
    const t = col(r, { g: 2 }); T(t, title, 'Body/Medium', { trunc: true, W: 'fill' }); T(t, meta, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
    starTap(r, fav);
  };
  sectionLabel(content, 'Favorites');
  const f = col(content, { g: 0 });
  item(f, 'Retail performance', 'Sales · edited 4 min ago', NAVY, true); item(f, 'Store operations daily', 'Operations · refreshed 09:40', '#0E7C66', true, true);
  sectionLabel(content, 'All dashboards');
  const a = col(content, { g: 0 });
  item(a, 'Refunds · Surabaya vs Jakarta', 'Personal · draft', '#1A66CC', false); item(a, 'Member growth', 'Marketing · edited yesterday', '#E11D74', false);
  item(a, 'Supplier on-time delivery', 'Supply chain · Nov 26', '#3F3F46', false); item(a, 'Finance close · November', 'Finance · draft', '#1C3D5E', false, true);
}
function reportHeader(p, title, sub) {
  const h = F(p, { name: 'Report header', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], r: 10, fill: NAVY });
  const t = col(h, { g: 1 }); D(t, title, 15, { c: '#FFFFFF' }); T(t, sub, 'Caption', { c: '#A9BBD0' });
  return h;
}
const REV = [8.1, 8.4, 8.2, 8.9, 9.1, 8.8, 9.4, 9.6, 9.3, 9.9, 10.2, 10.6];
function filterChips(p) {
  const fr = F(p, { name: 'Filters · scrolls', w: 100, h: 36, W: 'fill', dir: 'h', g: 6, clipC: true });
  chip(fr, 'funnel', 'Filters (3)', { fill: 'bg/surface', stroke: 'border/default', h: 36 }); chip(fr, null, 'All Java', { fill: 'bg/surface', stroke: 'border/default', h: 36 }); chip(fr, null, 'Last 30 days', { fill: 'bg/surface', stroke: 'border/default', h: 36 }); chip(fr, null, 'All channels', { fill: 'bg/surface', stroke: 'border/default', h: 36 });
}
function pageTabs(p, active) {
  const t = F(p, { name: 'Report pages', w: 100, h: 44, W: 'fill', dir: 'h', g: 4 });
  for (const n of ['Overview', 'Stores', 'Refunds', 'Funnel']) { const on = n === active; const b = F(t, { name: 'Tap · ' + n, w: 40, h: 44, W: 'hug', dir: 'v', jc: 'center', p: [0, 8], stroke: on ? 'text/primary' : null, sw: 2, strokeSides: [0, 0, 2, 0] }); T(b, n, on ? 'Body/Medium' : 'Body', { c: on ? 'text/primary' : 'text/muted' }); }
}
function dashView() {
  const { content } = M.phone('M11 Phone · Dashboards · Phone layout', { app: 'studio', back: true, title: 'Retail performance', subtitle: 'Published · refreshed 09:40', actions: ['share-2', 'ellipsis'], contentBg: PAGE, g: 8, p: [4, 16, 16, 16] });
  pageTabs(content, 'Overview');
  filterChips(content);
  reportHeader(content, 'Retail performance · Java', 'Week 48 · 24–30 Nov 2026');
  kpiGrid(content, [['Net revenue', 'Rp 48.2B', '+6.4% vs LW'], ['Orders', '1.26M', '+3.1% vs LW'], ['Avg basket', 'Rp 182K', '+1.8% vs LW'], ['Refund rate', '4.1%', '+0.8 pt vs LW', true]]);
  const c = card(content, 'Weekly net revenue', 'Last 12 weeks · tap a bar to drill');
  bars(c, REV, { labels: ['W37', 'W42', 'W48'] });
}
function dashFunnel() {
  const { content } = M.phone('M12 Phone · Dashboards · Shapes in the phone layout', { app: 'studio', back: true, title: 'Retail performance', subtitle: 'Published · refreshed 09:40', actions: ['share-2', 'ellipsis'], contentBg: PAGE, g: 8, p: [4, 16, 16, 16] });
  pageTabs(content, 'Funnel');
  reportHeader(content, 'From visit to margin · Java', 'Week 48 · net of refunds');
  kpi(content, 'Orders', '1.26M', '+3.1% vs last week', { w: CW });
  downArrow(content, 52, 48, '+6.4% vs LW');
  kpi(content, 'Net revenue', 'Rp 48.2B', '+6.4% vs last week', { w: CW });
  downArrow(content, 52, 48, '38.6% margin');
  kpi(content, 'Gross margin', 'Rp 18.6B', '+5.2% vs last week', { w: CW });
  const n = F(content, { name: 'Layout note', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 8, p: [10, 12], r: 10, fill: 'bg/surface', stroke: 'border/default' });
  I(n, 'smartphone', 'text/muted', 16); T(n, 'Phone layout: the arrows point down between the stacked cards. The “Promo week” callout is hidden on phones.', 'Caption', { c: 'text/secondary', w: 300 });
}
function dashFilters() {
  const { s, content } = M.phone('M13 Phone · Dashboards · Filters sheet', { app: 'studio', back: true, title: 'Retail performance', subtitle: 'Published · refreshed 09:40', actions: ['share-2', 'ellipsis'], contentBg: PAGE, g: 8, p: [4, 16, 16, 16] });
  pageTabs(content, 'Overview'); filterChips(content);
  reportHeader(content, 'Retail performance · Java', 'Week 48 · 24–30 Nov 2026');
  kpiGrid(content, [['Net revenue', 'Rp 48.2B', '+6.4% vs LW'], ['Orders', '1.26M', '+3.1% vs LW']]);
  const b = M.sheet(s, { title: 'Filters (3)', h: 600, g: 2 });
  const f = (label, value, note, last) => M.touchRow(b, { title: label, sub: note, last, right: (x) => { T(x, value, 'Body', { c: 'text/secondary' }); I(x, 'chevron-right', 'text/muted', 16); } });
  f('Region', 'All Java'); f('City', 'All cities', 'Narrows to the region'); f('Store', 'All stores', 'Narrows to the city'); f('Date', 'Last 30 days'); f('Channel', 'All', null, true);
  const sy = F(b, { name: 'Sync', w: 100, h: 60, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 4] });
  const st = col(sy, { g: 1 }); T(st, 'Same filters on every page', 'Body/Medium'); T(st, 'Overview, Stores, Refunds and Funnel', 'Caption', { c: 'text/muted' }); U(sy, 'Switch', { On: 'On' });
  vs(b);
  const a = row(b, { g: 8 }); M.tapBtn(a, 'Reset', { W: 'fill' }); M.tapBtn(a, 'Show results', { kind: 'primary', W: 'fill' });
}
function dashDrill() {
  const { s, content } = M.phone('M14 Phone · Dashboards · Drill to detail', { app: 'studio', back: true, title: 'Retail performance', subtitle: 'Published · refreshed 09:40', actions: ['share-2', 'ellipsis'], contentBg: PAGE, g: 8, p: [4, 16, 16, 16] });
  pageTabs(content, 'Overview');
  const c = card(content, 'Weekly net revenue', 'Last 12 weeks');
  bars(c, REV, { labels: ['W37', 'W42', 'W48'], highlight: 11 });
  const b = M.sheet(s, { title: 'Week 48 · Surabaya', h: 620, g: 6 });
  const bc = row(b, { g: 0, wrap: true });
  const crumb = (t, on) => { const x = F(bc, { name: 'Tap · ' + t, w: 40, h: M.TAP, W: 'hug', dir: 'h', ai: 'center', p: [0, 6] }); T(x, t, on ? 'Body/Medium' : 'Body', { c: on ? 'text/primary' : 'accent/lake' }); };
  crumb('Surabaya'); T(bc, '›', 'Body', { c: 'text/muted' }); crumb('Tunjungan Plaza'); T(bc, '›', 'Body', { c: 'text/muted' }); crumb('Day', true);
  bars(b, [182, 176, 201, 194, 230, 288, 262], { w: 340, h: 96, bw: 22, labels: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], highlight: 5 });
  sectionLabel(b, 'Orders on Sat 28 Nov', '1,204 rows');
  grid(b, ['Order', 'Time', 'Amount'], [['SBY-881204', '19:42', 'Rp 412K'], ['SBY-881197', '19:38', 'Rp 96K'], ['SBY-881190', '19:31', 'Rp 1.2M'], ['SBY-881176', '19:20', 'Rp 238K']], { colW: [150, 90, 126] });
  vs(b);
  const a = row(b, { g: 8 }); M.tapBtn(a, 'Export CSV', { icon: 'download', W: 'fill' }); M.tapBtn(a, 'Ask Astro', { icon: 'sparkles', W: 'fill' });
}
function dashTablet() {
  const { content } = M.tablet('M15 Tablet · Dashboards · Two-column reflow', { app: 'studio', active: 'Dashboards', title: 'Retail performance', crumbs: ['Dashboards'], p: [12, 16], g: 10,
    actions: (b) => { M.tapIcon(b, 'funnel', { label: 'Filters' }); M.tapIcon(b, 'star', { label: 'Favorite', c: STAR }); M.tapIcon(b, 'share-2', { label: 'Share' }); } });
  const W = 820 - 76 - 8 - 32;
  reportHeader(content, 'Retail performance · Java', 'Week 48 · 24–30 Nov 2026');
  const k = row(content, { g: 8 }); for (const [l, v, d, bad] of [['Net revenue', 'Rp 48.2B', '+6.4% vs LW'], ['Orders', '1.26M', '+3.1% vs LW'], ['Avg basket', 'Rp 182K', '+1.8% vs LW'], ['Refund rate', '4.1%', '+0.8 pt', true]]) kpi(k, l, v, d, { w: (W - 24) / 4, bad });
  const two = F(content, { name: 'Two columns', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', g: 8 });
  const c1 = card(two, 'Revenue by city', 'Bubble size is net revenue'); fillW(c1);
  const map = F(c1, { name: 'Map', w: 100, h: 170, W: 'fill', r: 8, fill: '#EEF2F7' });
  for (const [x, y, r] of [[30, 70, 22], [90, 96, 12], [180, 62, 10], [240, 100, 18], [290, 116, 8]]) R(map, { w: r * 2, h: r * 2, r, x, y, fill: '#1A66CC99', absolute: true, name: 'Bubble' });
  const c2 = card(two, 'Weekly net revenue', 'Last 12 weeks'); fillW(c2);
  bars(c2, REV, { w: 310, h: 150, bw: 14, labels: ['W37', 'W42', 'W48'] });
  const two2 = F(content, { name: 'Two columns', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', g: 8 });
  const c3 = card(two2, 'Top stores', 'Net revenue · vs LW'); fillW(c3);
  for (const [s, v, d] of [['Tunjungan Plaza, Surabaya', 'Rp 1.42B', '+9.2%'], ['Grand Indonesia, Jakarta', 'Rp 1.38B', '+4.0%'], ['Paris Van Java, Bandung', 'Rp 0.96B', '−1.3%']]) { const r = row(c3, { h: 36 }); T(r, s, 'Body', { trunc: true, W: 'fill' }); T(r, v, 'Body/Medium', { tnum: true }); T(r, d, 'Caption', { c: d.startsWith('−') ? 'status/danger' : 'status/success', tnum: true }); }
  const c4 = card(two2, 'Refund reasons', 'Last 30 days'); fillW(c4);
  for (const [l, v] of [['Damaged in delivery', 38], ['Wrong size', 24], ['Late delivery', 17], ['Changed mind', 12]]) { const r = row(c4, { h: 28 }); T(r, l, 'Body', { w: 120 }); const bar = F(r, { name: 'Bar', w: 100, h: 8, W: 'fill', r: 4, fill: 'bg/muted' }); R(bar, { w: v * 3, h: 8, r: 4, fill: '#F59E0B' }); T(r, v + '%', 'Caption', { tnum: true }); }
  T(content, 'Medium (640–1023 px): the KPI cards stay in one row of four and the visuals pair up two per row. Filters open in a sheet from the top bar.', 'Caption', { c: 'text/muted', w: W });
}
function dashMobileEditor() {
  const { content } = M.tablet('M16 Tablet · Dashboards · Phone layout editor', { app: 'studio', active: 'Dashboards', title: 'Retail performance · Phone layout', crumbs: ['Dashboards', 'Edit'], p: 0, g: 0,
    actions: (b) => { segmented(b, ['Web', 'Phone'], 'Phone', 140); M.tapBtn(b, 'Done', { kind: 'primary' }); } });
  const body = F(content, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  const side = F(body, { name: 'Visuals', w: 280, h: 100, H: 'fill', dir: 'v', g: 2, p: [16, 12], stroke: 'border/default', strokeSides: [0, 1, 0, 0] });
  T(side, 'Add to phone layout', 'Title/Section'); T(side, 'Tap + to add, or drag onto the phone. Visuals you leave out stay on the web layout only.', 'Caption', { c: 'text/muted', w: 256 });
  const vrow = (t, ic, on, note, last) => M.touchRow(side, { title: t, sub: note || (on ? 'On phone' : 'Not on phone'), icon: ic, tone: on ? 'lake' : 'slate', last, right: (r) => M.tapIcon(r, on ? 'check' : 'plus', { label: on ? 'On phone' : 'Add', c: on ? 'status/success' : 'accent/lake' }) });
  sectionLabel(side, 'Visuals');
  vrow('KPI · Net revenue', 'gauge', true); vrow('KPI · Orders', 'gauge', true); vrow('Weekly net revenue', 'chart-column', true); vrow('Top stores', 'table', true);
  vrow('Revenue by city', 'map', false); vrow('Refund reasons', 'chart-bar', false, null, true);
  sectionLabel(side, 'Shapes');
  vrow('Arrow · +6.4% vs LW', 'arrow-down', true, 'Turned to point down'); vrow('Callout · Promo week', 'message-square', false, 'Hidden on phone', true);
  const stage = F(body, { name: 'Phone canvas', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', p: [16, 0], g: 10, fill: 'bg/muted' });
  T(stage, 'Phone · one column', 'Caption/Medium', { c: 'text/muted' });
  const ph = F(stage, { name: 'Phone outline', w: 300, h: 900, H: 'fill', r: 28, fill: PAGE, stroke: 'border/strong', dir: 'v', g: 8, p: [24, 12], clipC: true });
  reportHeader(ph, 'Retail performance · Java', 'Week 48');
  const g = F(ph, { name: 'KPI grid', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 8 });
  kpi(g, 'Net revenue', 'Rp 48.2B', '+6.4%', { w: 134 }); kpi(g, 'Orders', '1.26M', '+3.1%', { w: 134 });
  R(ph, { name: 'Insertion line', w: 276, h: 3, r: 2, fill: 'accent/lake' });
  const c = card(ph, 'Weekly net revenue', 'Dragging into place', { more: false });
  cmd('node.set', { ids: [ref(c)], props: { strokes: [hex('accent/lake')], strokeWeight: 1.5, rotation: -1.5, effects: [{ type: 'dropShadow', color: '#18181B29', offset: [0, 8], radius: 20 }] } });
  bars(c, REV, { w: 250, h: 80, bw: 10 });
  const t = card(ph, 'Top stores', 'Net revenue', { more: false }); T(t, 'Tunjungan Plaza, Surabaya · Rp 1.42B', 'Caption', { c: 'text/secondary' });
}
LIST.push('dashList', 'dashView', 'dashFunnel', 'dashFilters', 'dashDrill', 'dashTablet', 'dashMobileEditor');

// =====================================================================
// Row 4 · Artifacts and files
// =====================================================================
const SHEET_ROWS = [['Tunjungan Plaza', 'Rp 1.42B', '30.0%', '32.0%', 'Below'], ['Galaxy Mall', 'Rp 0.88B', '28.0%', '32.0%', 'Below'], ['Grand Indonesia', 'Rp 1.38B', '35.0%', '33.0%', 'On track'],
  ['Kota Kasablanka', 'Rp 1.02B', '33.0%', '33.0%', 'On track'], ['Paris Van Java', 'Rp 0.96B', '31.0%', '33.0%', 'Below'], ['23 Paskal', 'Rp 0.61B', '28.0%', '33.0%', 'Below'],
  ['Sun Plaza', 'Rp 0.74B', '29.0%', '30.0%', 'Below'], ['Malang Town Sq.', 'Rp 0.52B', '33.0%', '32.0%', 'On track'], ['Paragon', 'Rp 0.58B', '30.0%', '30.0%', 'On track']];
function sheetViewer(content) {
  const bar = row(content, { g: 6, h: 44 }); U(bar, 'Icon tile', { Tone: 'green', Size: '24', Icon: 'sheet' }); T(bar, 'Sheet · v13 · Q4 by store', 'Caption', { c: 'text/muted' }); hs(bar);
  K.avatarStack(bar, [['SM', 'Rose'], ['JA', 'Amber'], ['RP', 'Green'], ['AW', 'Slate']], { size: 20 });
  // The Store column stays put; the other columns scroll inside the grid, so the page never scrolls sideways.
  const wrap = F(content, { name: 'Grid · scrolls sideways inside', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', clipC: true });
  grid(wrap, ['Store', 'Revenue', 'Margin %', 'Target', 'Status'], SHEET_ROWS, { colW: [134, 92, 80, 70, 80], sticky: true });
  const sc = row(content, { g: 8 }); const tr = F(sc, { name: 'Scroll track', w: 120, h: 4, r: 2, fill: 'bg/muted' }); R(tr, { w: 64, h: 4, r: 2, fill: 'border/strong', name: 'Thumb' }); T(sc, 'Swipe the grid for Target and Status', 'Caption', { c: 'text/muted' });
  return wrap;
}
function artGallery() {
  M.boardRow('Artifacts and files', 'Compact: artifacts open full screen with Edit with AI pinned at the bottom. Wide grids scroll inside the grid with the first column fixed, never the page. Marking an area is touch and hold, then drag the handles; Ask Astro opens in a sheet. Share is a sheet. My files is a list, and a file opens as its own page.');
  const { content } = M.phone('M17 Phone · Artifacts · Gallery', { app: 'studio', tab: 'More', back: true, title: 'Artifacts', subtitle: '24 artifacts', actions: ['search'] });
  segmented(content, ['All', 'Sheets', 'Slides', 'Docs'], 'All');
  for (const [ic, tone, t, d, color] of [['sheet', 'green', 'Q4 store P&L, East Java', 'Sheet · v13 · edited 2 min ago', '#0E7C66'], ['presentation', 'amber', 'Q4 revenue deck', 'Slides · v8 · 1 h ago', '#B45309'], ['file-text', 'lake', 'Weekly sales memo', 'Doc · v5 · Monday', '#1A66CC']]) {
    const c = F(content, { name: 'Artifact · ' + t, w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', r: 14, stroke: 'border/default', clipC: true });
    const pv = F(c, { name: 'Preview', w: 100, h: 84, W: 'fill', fill: 'bg/subtle', dir: 'v', g: 6, p: [14, 16] });
    for (const w of [220, 300, 180]) R(pv, { w, h: 8, r: 4, fill: 'border/default', name: 'Line' });
    R(pv, { w: 80, h: 8, r: 4, fill: color, name: 'Accent' });
    const m = row(c, { g: 10, p: [6, 4, 6, 12] }); U(m, 'Icon tile', { Tone: tone, Size: '28', Icon: ic }); const tt = col(m, { g: 1 }); T(tt, t, 'Body/Medium', { trunc: true, W: 'fill' }); T(tt, d, 'Caption', { c: 'text/muted' }); M.tapIcon(m, 'ellipsis', { label: 'Artifact menu' });
  }
}
const artBar = (title) => ({ app: 'studio', back: true, title: 'Q4 store P&L, East Java', subtitle: 'FINANCE · Astro edited 2 min ago', actions: ['share-2', 'ellipsis'], g: 8 });
const editBtn = (f) => M.tapBtn(f, 'Edit with AI', { kind: 'primary', icon: 'sparkles', W: 'fill' });
function artSheet() {
  const { content } = M.phone('M18 Phone · Artifacts · Sheet viewer', { ...artBar(), footer: editBtn });
  sheetViewer(content);
}
function artRegionHold() {
  const { s, content } = M.phone('M19 Phone · Artifacts · Mark an area (touch and hold)', { ...artBar(), footer: editBtn });
  sheetViewer(content);
  // grid top = status 44 + app bar 52 + padding 12 + bar 44 + gap 8 = 160; header 40; rows 3–7 selected.
  const y0 = 160 + 40 + 40 * 2, h = 40 * 4, x0 = 17, w = 134 + 92 + 80;
  R(s, { name: 'Marked area', x: x0, y: y0, w, h, fill: '#1A66CC14', stroke: 'accent/lake', sw: 1.5, absolute: true, dashes: [5, 3] });
  for (const [x, y] of [[x0, y0], [x0 + w, y0 + h]]) {
    const hd = F(s, { name: 'Tap · Drag handle', x: x - 22, y: y - 22, w: 44, h: 44, absolute: true, dir: 'h', ai: 'center', jc: 'center' });
    F(hd, { name: 'Handle', w: 18, h: 18, r: 9, fill: 'bg/surface', stroke: 'accent/lake', sw: 2.5 });
  }
  const ab = F(s, { name: 'Selection actions', x: 35, y: y0 - 62, w: 320, h: 48, absolute: true, dir: 'h', ai: 'center', p: [0, 4], r: 14, fill: 'ink', effects: [{ type: 'dropShadow', color: '#18181B33', offset: [0, 6], radius: 16 }] });
  for (const [ic, t] of [['sparkles', 'Ask Astro'], ['copy', 'Copy'], ['message-square-plus', 'Comment']]) {
    const b = F(ab, { name: 'Tap · ' + t, w: 100, h: M.TAP, W: 'fill', dir: 'h', ai: 'center', jc: 'center', g: 6, r: 10 }); I(b, ic, 'text/inverse', 16); T(b, t, 'Body/Medium', { c: 'text/inverse' });
  }
  const tip = F(s, { name: 'Readout', x: x0 + w - 120, y: y0 + h + 8, w: 120, h: 24, absolute: true, r: 6, fill: 'accent/lake', dir: 'h', ai: 'center', jc: 'center' }); T(tip, 'A4:C7 · 4 stores', 'Caption/Medium', { c: 'text/inverse' });
}
function artRegionAsk() {
  const { s, content } = M.phone('M20 Phone · Artifacts · Ask Astro about this area', { ...artBar(), noTabs: true });
  sheetViewer(content);
  const b = M.sheet(s, { title: 'Ask Astro about this area', h: 420, g: 10 });
  const cr = row(b, { g: 6 }); chip(cr, 'square-dashed-mouse-pointer', 'A4:C7 · 4 stores', { fill: 'accent/lake-subtle', ic: 'accent/lake', c: 'accent/lake', h: 32, x: true });
  const q = row(b, { g: 6, wrap: true }); for (const t of ['Rewrite', 'Restyle', 'Explain', 'Fix numbers']) pill(q, null, t, { chev: false });
  const inp = F(b, { name: 'Prompt', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', p: [10, 6, 6, 12], r: 16, stroke: 'accent/lake', sw: 1.5 });
  D(inp, 'Flag stores more than 2 points below target and add a short reason', 16, { weight: 'Regular', lh: 22, w: 320 });
  const tb = row(inp, { g: 2 }); M.tapIcon(tb, 'at-sign', { label: 'Mention' }); hs(tb); sendBtn(tb);
  T(b, 'Astro changes only the marked area. You review the change before it is kept.', 'Caption', { c: 'text/muted', w: 340 });
}
function artShare() {
  const { s, content } = M.phone('M21 Phone · Artifacts · Share sheet', { ...artBar(), noTabs: true });
  sheetViewer(content);
  const b = M.sheet(s, { title: 'Share “Q4 store P&L”', h: 660, g: 2 });
  const add = row(b, { g: 8, p: [0, 0, 4, 0] }); const f = F(add, { name: 'Add people or roles', w: 100, h: M.TAP, W: 'fill', dir: 'h', ai: 'center', p: [0, 12], r: 12, stroke: 'border/strong' }); D(f, 'Add people or roles', 16, { weight: 'Regular', lh: 22, c: 'text/muted' });
  M.tapBtn(add, 'Invite', { kind: 'primary' });
  sectionLabel(b, 'Who has access');
  const who = (ini, tone, name, sub, right) => M.touchRow(b, { title: name, sub, avatar: [ini, tone], right });
  who('DF', 'Lake', 'Dwicky F. (you)', 'FINANCE', (r) => T(r, 'Owner', 'Body', { c: 'text/muted' }));
  who('SM', 'Rose', 'Sara M.', 'FINANCE', (r) => permPill(r, 'Can edit'));
  who('JA', 'Amber', 'Jon A.', 'SALES_READ', (r) => permPill(r, 'Can view'));
  M.touchRow(b, { title: 'FINANCE role', sub: '14 people', icon: 'users', tone: 'slate', last: true, right: (r) => permPill(r, 'Can view') });
  sectionLabel(b, 'General access');
  M.touchRow(b, { title: 'Anyone with the link', sub: 'Your organization, by role', icon: 'globe', tone: 'lake', right: (r) => permPill(r, 'Can view'), h: 60, last: true });
  vs(b);
  const a = row(b, { g: 8 }); M.tapBtn(a, 'Copy link', { icon: 'link', W: 'fill' }); M.tapBtn(a, 'Done', { kind: 'primary', W: 'fill' });
}
function myFiles() {
  const { content } = rootPhone('M22 Phone · My files', { app: 'studio', tab: 'Files', title: 'My files', subtitle: '1.2 GB of 5 GB used', actions: ['search', 'upload'], g: 8 });
  const tabs = F(content, { name: 'Type filter · scrolls', w: 100, h: 36, W: 'fill', dir: 'h', g: 6, clipC: true });
  for (const [t, on] of [['All 38', true], ['Spreadsheets 14', false], ['Documents 11', false], ['Images 9', false]]) chip(tabs, null, t, { fill: on ? 'ink' : 'bg/muted', c: on ? 'text/inverse' : 'text/primary', h: 36 });
  const l = col(content, { g: 0 });
  const files = [['file-spreadsheet', 'green', 'stores_q3.csv', 'CSV · 4.8 MB · 3 chats'], ['file-text', 'rose', 'supplier_contract_2026.pdf', 'PDF · 9.4 MB · 1 chat'], ['sheet', 'green', 'supplier_sla.xlsx', 'Excel · 1.4 MB · 2 chats'],
    ['image', 'lake', 'promo_banner.png', 'Image · 1.1 MB · 1 chat'], ['sheet', 'green', 'field_visits.xlsx', 'Excel · 860 KB · 1 chat'], ['file-text', 'lake', 'refund_policy.docx', 'Word · 212 KB · 2 chats'], ['image', 'lake', 'receipt_scan.jpg', 'Image · 640 KB · 1 chat'], ['file-spreadsheet', 'green', 'delivery_log_nov.csv', 'CSV · 2.2 MB · 1 chat']];
  files.forEach(([ic, tone, t, d], i) => M.touchRow(l, { title: t, sub: d, icon: ic, tone, h: 60, last: i === files.length - 1, right: (r) => M.tapIcon(r, 'ellipsis', { label: 'File menu' }) }));
}
function filePreview() {
  const { content } = M.phone('M23 Phone · My files · File page', { app: 'studio', back: true, title: 'stores_q3.csv', subtitle: 'CSV · 4.8 MB', actions: ['download', 'ellipsis'], g: 8,
    footer: (f) => { const a = row(f, { g: 8 }); M.tapBtn(a, 'Attach to chat', { W: 'fill' }); M.tapBtn(a, 'Ask in new chat', { kind: 'primary', W: 'fill' }); } });
  sectionLabel(content, 'Preview', 'First 6 of 18,240 rows');
  const wrap = F(content, { name: 'Preview · scrolls sideways inside', w: 100, h: 20, W: 'fill', H: 'hug', r: 10, stroke: 'border/default', clipC: true, dir: 'v' });
  grid(wrap, ['store_id', 'city', 'net_sales_idr', 'refunds'], [['SBY-014', 'Surabaya', '412,880,000', '38'], ['SBY-021', 'Surabaya', '298,140,500', '29'], ['MLG-003', 'Malang', '186,402,000', '11'], ['SDA-007', 'Sidoarjo', '154,920,750', '9'], ['GRS-002', 'Gresik', '98,315,000', '6'], ['SBY-014', 'Surabaya', '426,810,200', '41']], { colW: [86, 90, 120, 70], sticky: true });
  const sc = row(content, { g: 8 }); const tr = F(sc, { name: 'Scroll track', w: 120, h: 4, r: 2, fill: 'bg/muted' }); R(tr, { w: 72, h: 4, r: 2, fill: 'border/strong', name: 'Thumb' }); T(sc, 'Swipe the preview for 5 more columns', 'Caption', { c: 'text/muted' });
  sectionLabel(content, 'Details');
  const d = col(content, { g: 0 });
  for (const [k, v] of [['Rows', '18,240 · 9 columns'], ['Uploaded', 'Today, 09:12'], ['Who can use it', 'Only you, and chats you add it to'], ['Stage', '@chat_uploads/stores_q3.csv']]) {
    const r = row(d, { h: 40 }); T(r, k, 'Body', { c: 'text/muted', w: 110 }); T(r, v, k === 'Stage' ? 'Mono' : 'Body', { trunc: true, W: 'fill' });
  }
  sectionLabel(content, 'Used in 3 chats');
  const u = col(content, { g: 0 });
  M.touchRow(u, { title: 'Why did refunds rise in Surabaya?', sub: 'Today', icon: 'message-square', tone: 'slate' });
  M.touchRow(u, { title: 'Compare Jakarta vs Bandung margin', sub: 'Nov 30', icon: 'message-square', tone: 'slate', last: true });
}
LIST.push('artGallery', 'artSheet', 'artRegionHold', 'artRegionAsk', 'artShare', 'myFiles', 'filePreview');

// =====================================================================
// Row 5 · More
// =====================================================================
function moreBase(name) {
  const r = rootPhone(name, { app: 'studio', tab: 'More', title: 'More', g: 4 });
  const acc = row(r.content, { g: 12, h: 64 }); U(acc, 'Avatar', { Size: '32', Tone: 'Lake', Initials: 'DF' }); const at = col(acc, { g: 1 }); T(at, 'Dwicky F.', 'Body/Medium'); T(at, 'dwicky', 'Caption', { c: 'text/muted' });
  const l1 = col(r.content, { g: 0 });
  M.touchRow(l1, { title: 'Artifacts', sub: '24 sheets, slides and docs', icon: 'library-big', tone: 'lake' });
  M.touchRow(l1, { title: 'Capabilities', sub: 'Skills and MCP connectors', icon: 'blocks', tone: 'lake' });
  M.touchRow(l1, { title: 'Memory', sub: '12 saved', icon: 'brain', tone: 'lake', last: true });
  sectionLabel(r.content, 'Account');
  const l2 = col(r.content, { g: 0 });
  M.touchRow(l2, { title: 'Role', sub: 'Sets the data you see', icon: 'shield', tone: 'slate', right: (x) => { U(x, 'Badge', { Tone: 'Info', Label: 'ANALYST' }); I(x, 'chevron-right', 'text/muted', 16); } });
  M.touchRow(l2, { title: 'Appearance', icon: 'sun', tone: 'slate', right: (x) => { T(x, 'System', 'Body', { c: 'text/muted' }); I(x, 'chevron-right', 'text/muted', 16); } });
  M.touchRow(l2, { title: 'Back to LakeSpace', icon: 'arrow-left', tone: 'slate' });
  M.touchRow(l2, { title: 'Sign out', icon: 'log-out', tone: 'slate', chevron: false, last: true });
  return r;
}
function moreTab() {
  M.boardRow('More', 'Compact: the rest of the sidebar and the account menu live in the More tab. The role row shows only the active role; tapping it opens a sheet to switch.');
  moreBase('M24 Phone · More');
}
function roleSheet() {
  const { s } = moreBase('M25 Phone · More · Switch role');
  const b = M.sheet(s, { title: 'Switch role', h: 640, g: 2 });
  searchField(b, 'Search roles...');
  const roles = [['ANALYST', 'Default · sales and finance views', true], ['FINANCE', 'Finance marts and close'], ['SALES_READ', 'Sales views, read only'], ['DATA_ENG', 'Pipelines and staging'], ['MARKETING', 'Campaign and member data'], ['SUPPLY_OPS', 'Suppliers and stock']];
  roles.forEach(([r, d, on], i) => M.touchRow(b, { title: r, sub: d, icon: 'shield', tone: on ? 'lake' : 'slate', last: i === roles.length - 1, right: (x) => { if (on) I(x, 'check', 'accent/lake', 20); } }));
  T(b, '18 more roles. Search to find one.', 'Caption', { c: 'text/muted' });
  T(b, 'New answers use the role you pick. Open chats keep the role they started with.', 'Caption', { c: 'text/muted', w: 340 });
}
LIST.push('moreTab', 'roleSheet');

export { chatWelcome, chatAnswer, chatAttach, chatMention, chatList, chatTablet, newsFront, newsStory, newsTablet, dashList, dashView, dashFunnel, dashFilters, dashDrill, dashTablet, dashMobileEditor,
  artGallery, artSheet, artRegionHold, artRegionAsk, artShare, myFiles, filePreview, moreTab, roleSheet };
