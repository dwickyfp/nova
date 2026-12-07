// LakeStudio chat: welcome, composer menus, upload, thinking, OpenUI answers, approvals, errors, artifact panel, Capabilities.
// Grounded in the Studio chat code: greeting, "What would you like to work on?", Suggested questions, agent picker,
// Add file, model picker, consent on the tool call (Allow once / Allow for this chat / Deny), activity trace phases
// (plan, skill, act, observe, answer), OpenUI catalog nova-openui-3 and its renderer footers,
// and studio-capabilities.tsx (Skills, MCP Connectors) plus Memory.
import { F, T, R, I, U, V, set, C, OV } from './lib.mjs';
import * as K from './kit.mjs';
export const LIST = [];

const CW = 720; // answer column width
const AGENT = 'Revenue Analyst';
const topActions = (bar) => { K.btn(bar, ['Share', 'Secondary', 'share-2', 'sm']); K.iconBtn(bar, 'ellipsis', 'Ghost', 'sm'); };

/** Chat page: scrolling conversation over a pinned composer. Returns { sc, scroll, foot, r }. */
function chatPage(name, o = {}) {
  const r = K.studioScreen(name, { nav: o.nav || 'chat', thread: o.thread, title: o.title, crumbs: o.crumbs, actions: o.actions === undefined ? topActions : o.actions, right: o.right, rightW: o.rightW, role: o.role });
  const scroll = F(r.content, { name: 'Conversation', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', jc: o.bottom ? 'max' : undefined, g: 18, p: o.pad || [24, 0, 12, 0], clipC: true });
  const foot = F(r.content, { name: 'Composer area', w: 100, h: 120, W: 'fill', H: 'hug', dir: 'v', ai: 'center', g: 6, p: [0, 0, 12, 0] });
  return { sc: r.screen, scroll, foot, r };
}

// ---------------- turns ----------------
function userTurn(p, text, o = {}) {
  const w = o.w || CW;
  const r = F(p, { name: 'User turn', w, h: 40, H: 'hug', dir: 'v', ai: 'max', g: 6 });
  if (o.files) o.files(r);
  const bw = Math.min(o.bw || 520, Math.round(text.length * 6.9) + 28);
  const b = F(r, { name: 'Bubble', w: bw, h: 36, H: 'hug', dir: 'v', p: [9, 14], r: 14, fill: 'bg/muted' });
  T(b, text, 'Body', { w: bw - 28 });
  return r;
}
function agentHead(p, o = {}) {
  const h = F(p, { name: 'Agent', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  U(h, 'Icon tile', { Tone: 'lake', Size: '24', Icon: 'brain-circuit' });
  T(h, o.agent || AGENT, 'Body/Medium');
  if (o.meta) T(h, o.meta, 'Caption', { c: 'text/muted' });
  return h;
}
function agentTurn(p, o = {}) {
  const c = F(p, { name: 'Agent turn', w: o.w || CW, h: 40, H: 'hug', dir: 'v', g: 12 });
  agentHead(c, o);
  return c;
}
const prose = (p, text, w = CW) => T(p, text, 'Body/Prose', { w });

// ---------------- Astro components: thinking, streaming text, tool calls (same language as the Astro panel) ----------------
/** Thinking. Live: the reasoning streams in, the oldest line fades, the newest ends in a caret.
 * Done: folds to "Thought for N s". o: { state: 'live'|'done', open, time, lines, w } */
function thought(p, o) {
  const w = o.w || CW;
  const t = F(p, { name: o.state === 'live' ? 'Thinking · live' : 'Thought', w, h: 24, H: 'hug', dir: 'v', g: 8 });
  const h = F(t, { name: 'Head', w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 6 });
  if (o.state === 'live') { I(h, 'loader-circle', 'accent/lake', 14); T(h, 'Thinking', 'Body/Medium'); T(h, o.time, 'Caption', { c: 'text/muted', tnum: true }); }
  else { I(h, 'lightbulb', 'text/muted', 14); T(h, `Thought for ${o.time}`, 'Body', { c: 'text/secondary' }); }
  I(h, o.open ? 'chevron-up' : 'chevron-down', 'text/muted', 12);
  if (!o.open) return t;
  const c = F(t, { name: 'Reasoning', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [0, 0, 0, 12], stroke: o.state === 'live' ? 'accent/lake' : 'border/default', sw: 2, strokeSides: [0, 0, 0, 1] });
  o.lines.forEach((l, k) => {
    const last = k === o.lines.length - 1;
    const fade = o.state === 'live' && k === 0 && o.lines.length > 2;
    if (last && o.state === 'live') {
      const r = F(c, { name: 'Streaming', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', ai: 'max', g: 2 });
      T(r, l, 'Caption', l.length * 5.6 < w - 40 ? { c: 'text/secondary' } : { c: 'text/secondary', w: w - 40 });
      R(r, { w: 6, h: 12, r: 1, fill: 'accent/lake', name: 'Caret' });
    } else T(c, l, 'Caption', { c: fade ? 'text/disabled' : 'text/secondary', w: w - 30 });
  });
  return t;
}
/** Answer text while it streams, ending in a lake block caret. */
function streaming(p, text, w = CW) {
  const r = F(p, { name: 'Answer · streaming', w, h: 20, H: 'hug', dir: 'h', ai: 'max', g: 2 });
  T(r, text, 'Body/Prose', { w: w - 12 });
  R(r, { w: 7, h: 14, r: 1, fill: 'accent/lake', name: 'Caret' });
  return r;
}
const ST = {
  queued: { mark: 'circle-dashed', c: 'text/disabled', label: 'Queued' },
  running: { mark: 'loader-circle', c: 'accent/lake', label: 'Running' },
  done: { mark: 'circle-check', c: 'status/success', label: 'Done' },
  failed: { mark: 'circle-x', c: 'status/danger', label: 'Failed' },
  approval: { badge: ['Warning', 'Awaiting approval'] },
  denied: { badge: ['Neutral', 'Denied'] },
  cancelled: { mark: 'circle-stop', c: 'text/muted', label: 'Cancelled' },
};
/** Tool call. o: { icon, title, target, status, time, open, input: [sql], inputText, output: { cols, rows, meta }, outText,
 * error, retry, progress, pct, stop, approve: { question, note, danger, warn } , w } */
function tool(p, o) {
  const w = o.w || CW;
  const st = ST[o.status];
  const warn = o.status === 'approval';
  const danger = o.approve && o.approve.danger;
  const c = F(p, { name: `Tool · ${o.title} · ${o.status}`, w, h: 36, H: 'hug', dir: 'v', r: 10, stroke: danger ? 'status/danger' : warn ? 'status/warning' : o.status === 'failed' ? 'status/danger' : 'border/default', fill: 'bg/surface', clipC: true });
  const h = F(c, { name: 'Head', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 8] });
  const ti = F(h, { name: 'Tool icon', w: 22, h: 22, r: 6, dir: 'h', ai: 'center', jc: 'center', fill: 'bg/subtle' }); I(ti, o.icon || 'terminal', 'text/secondary', 12);
  const tt = F(h, { name: 'Title', w: 100, h: 18, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  T(tt, o.title, 'Body/Medium', { c: o.status === 'cancelled' || o.status === 'denied' ? 'text/muted' : 'text/primary' });
  if (o.target) T(tt, o.target, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  if (st.badge) U(h, 'Badge', { Tone: st.badge[0], Label: st.badge[1] });
  else { I(h, st.mark, st.c, 13); T(h, o.time || st.label, 'Caption', { c: 'text/muted', tnum: true }); }
  if (o.stop) { const sb = F(h, { name: 'Stop tool', w: 22, h: 22, r: 6, dir: 'h', ai: 'center', jc: 'center', stroke: 'border/default' }); R(sb, { w: 8, h: 8, r: 2, fill: 'text/secondary', name: 'Stop' }); }
  I(h, o.open ? 'chevron-up' : 'chevron-down', 'text/muted', 12);
  if (o.progress) {
    const pr = F(c, { name: 'Progress', w: 100, h: 24, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [0, 10, 10, 38] });
    const bar = F(pr, { name: 'Bar', w: 100, h: 4, W: 'fill', r: 2, fill: 'bg/muted', dir: 'h', clipC: true });
    R(bar, { w: o.pct || 240, h: 4, r: 2, fill: 'accent/lake', name: 'Done' });
    T(pr, o.progress, 'Caption', { c: 'text/muted' });
  }
  if (!o.open) return c;
  const sec = (label) => { const r = F(c, { name: label, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], stroke: 'border/default', strokeSides: [1, 0, 0, 0] }); T(r, label, 'Caption/Medium', { c: 'text/muted', W: 'fill' }); return r; };
  if (o.input || o.inputText) {
    const r = sec('Input'); if (o.input) T(r, 'SQL', 'Caption', { c: 'text/muted' });
    if (o.input) { const s = F(c, { name: 'Input SQL', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', fill: 'bg/subtle' }); K.code(s, o.input, { numbers: false, p: [6, 12] }); }
    else T(F(c, { name: 'Input text', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', p: [0, 10, 8, 10] }), o.inputText, 'Caption', { c: 'text/secondary', w: w - 24 });
  }
  if (o.output || o.outText) {
    const r = sec('Output'); if (o.output?.meta) T(r, o.output.meta, 'Caption', { c: 'text/muted', tnum: true });
    if (o.output) K.resultGrid(c, o.output.cols, o.output.rows, { rowH: 24 });
    else T(F(c, { name: 'Output text', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', p: [0, 10, 8, 10] }), o.outText, 'Caption', { c: 'text/secondary', w: w - 24 });
  }
  if (o.error) {
    const e = F(c, { name: 'Error', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 4, p: [8, 10], fill: 'status/danger-bg', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    T(e, o.error, 'Caption', { c: 'status/danger', w: w - 24 });
    if (o.retry) T(e, o.retry, 'Caption', { c: 'text/secondary', w: w - 24 });
  }
  if (o.approve) {
    const ap = o.approve;
    const a = F(c, { name: 'Approval', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [10, 10, 10, 12], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    T(a, ap.question || 'Approve this step before the agent continues?', 'Body/Medium');
    if (ap.warn) K.callout(a, 'Danger', ap.warn);
    if (!ap.danger) { const cb = F(a, { name: 'Always allow', w: 100, h: 18, W: 'fill', dir: 'h', ai: 'center', g: 8 }); U(cb, 'Checkbox', { Checked: 'Off' }); T(cb, 'Always allow read-only queries in this conversation', 'Caption', { c: 'text/secondary' }); }
    const b = F(a, { name: 'Actions', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8 });
    T(b, ap.note || 'Runs as ANALYST. Nothing changes.', 'Caption', { c: 'text/muted', W: 'fill' });
    K.btn(b, ['Deny', 'Ghost', null, 'sm']);
    if (!ap.danger) K.btn(b, ['Allow for this chat', 'Secondary', null, 'sm']);
    K.btn(b, ['Allow once', ap.danger ? 'Danger' : 'Primary', null, 'sm']);
  }
  return c;
}
/** Tools that ran together, folded into one card. items: [icon, title, target, status, time] */
function toolGroup(p, o) {
  const w = o.w || CW;
  const c = F(p, { name: 'Tool group', w, h: 36, H: 'hug', dir: 'v', r: 10, stroke: 'border/default', fill: 'bg/surface', clipC: true });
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
/** A finished run, folded: "Thought for N s" and the tool group. */
function ranFolded(p, think, summary, time, w = CW) {
  thought(p, { state: 'done', time: think, w });
  if (summary) toolGroup(p, { summary, time, w });
}

// ---------------- composer ----------------
function pill(p, icon, label, o = {}) {
  const f = F(p, { name: label, w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, o.chev === false ? 8 : 6, 0, 7], r: 7, stroke: o.on ? 'accent/lake' : 'border/default', fill: o.on ? 'accent/lake-subtle' : 'bg/surface' });
  if (icon) I(f, icon, o.on ? 'accent/lake' : o.ic || 'text/secondary', 13);
  T(f, label, 'Caption', { c: o.on ? 'accent/lake-strong' : 'text/secondary' });
  if (o.chev !== false) I(f, 'chevron-down', 'text/muted', 11);
  return f;
}
/** Multi-row composer: text area on top, toolbar below (Attach, agent, model · memory, Send). o: { w, text, focus, chips(fn), stop, note, compact, memHover, model } */
function composer(p, o = {}) {
  const w = o.w || CW;
  const c = F(p, { name: 'Composer', w, h: 100, H: 'hug', dir: 'v', g: 8, p: [12, 10, 10, 14], r: 14, fill: 'bg/surface', stroke: o.focus ? 'accent/lake' : 'border/strong', sw: o.focus ? 1.5 : 1, effects: K.SURFACE_FX });
  if (o.chips) { const ch = F(c, { name: 'Attachments', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 8, wrap: true }); o.chips(ch); }
  const ta = F(c, { name: 'Text area', w: 100, h: o.compact ? 40 : 48, W: 'fill', dir: 'h', ai: 'min', g: 0, p: [2, 4, 0, 0] });
  T(ta, o.text || 'Ask a question about your data', 'Body', { c: o.text ? 'text/primary' : 'text/muted' });
  if (o.focus) R(ta, { w: 1.5, h: 16, fill: 'accent/lake', name: 'Caret' });
  const b = F(c, { name: 'Toolbar', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 4 });
  const at = F(b, { name: 'Attach', w: 28, h: 28, r: 7, dir: 'h', ai: 'center', jc: 'center' }); I(at, 'paperclip', 'text/secondary', 14);
  pill(b, 'brain-circuit', o.agent || AGENT, { ic: 'accent/lake' });
  pill(b, 'cpu', o.model || 'Default model');
  K.spacer(b);
  const mem = F(b, { name: 'Memory indicator', w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 7], r: 7, fill: o.memHover ? 'bg/muted' : null });
  I(mem, 'bookmark', 'text/muted', 13); T(mem, '12', 'Caption', { c: 'text/muted', tnum: true });
  const s = F(b, { name: o.stop ? 'Stop generating' : 'Send message', w: 28, h: 28, r: 8, dir: 'h', ai: 'center', jc: 'center', fill: o.stop ? 'ink' : o.text && o.text.trim() ? 'action/primary' : 'bg/muted' });
  if (o.stop) R(s, { w: 9, h: 9, r: 2, fill: 'text/inverse', name: 'Stop' }); else I(s, 'arrow-up', o.text && o.text.trim() ? 'text/inverse' : 'text/muted', 15);
  if (o.note !== false) T(p, o.note || 'Astro can make mistakes. Double-check what matters.', 'Caption', { c: 'text/muted' });
  return c;
}
function fileChip(p, o) {
  const f = F(p, { name: o.name, w: 220, h: 44, dir: 'h', ai: 'center', g: 8, p: [0, 4, 0, 6], r: 9, stroke: o.error ? 'status/danger' : 'border/default', fill: o.error ? 'status/danger-bg' : 'bg/surface' });
  const tile = F(f, { name: 'Type', w: 30, h: 30, r: 7, dir: 'h', ai: 'center', jc: 'center', fill: `tile/${o.tone || 'slate'}-bg` });
  I(tile, o.icon || 'file', `tile/${o.tone || 'slate'}`, 15);
  const t = F(f, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v', g: 1 });
  T(t, o.name, 'Body/Medium', { trunc: true, W: 'fill' });
  T(t, o.meta, 'Caption', { c: o.error ? 'status/danger' : 'text/muted', trunc: true, W: 'fill' });
  if (o.progress !== undefined) { const pb = F(t, { name: 'Progress', w: 100, h: 3, W: 'fill', r: 2, fill: 'bg/muted', dir: 'h' }); R(pb, { w: Math.round(140 * o.progress), h: 3, r: 2, fill: 'accent/lake', name: 'Done' }); }
  if (!o.sent) K.iconBtn(f, o.error ? 'refresh-ccw' : 'x', 'Ghost', 'sm');
  return f;
}

// ---------------- OpenUI rendered answer ----------------
function ouiSection(p, o, build) {
  const w = o.w || CW;
  const c = F(p, { name: 'Interactive answer', w, h: 100, H: 'hug', dir: 'v', g: 12, p: [12, 14, 12, 14], r: 12, stroke: 'border/default', fill: 'bg/surface' });
  const h = F(c, { name: 'Head', w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 6 });
  I(h, 'layout-grid', 'text/muted', 13); T(h, o.title || 'Interactive answer', 'Caption/Medium', { c: 'text/secondary' });
  K.spacer(h);
  if (o.saved !== false) { I(h, 'circle-check', 'status/success', 12); T(h, o.saved || 'Saved', 'Caption', { c: 'text/muted' }); }
  build(c, w - 28);
  if (o.footer) { K.divider(c); T(c, o.footer, 'Caption', { c: 'text/muted', w: w - 28 }); }
  return c;
}
function kpi(p, label, value, delta, bad, note) {
  const k = F(p, { name: 'Kpi · ' + label, w: 100, h: 70, W: 'fill', H: 'hug', dir: 'v', g: 4, p: [10, 12], r: 10, stroke: 'border/subtle' });
  T(k, label, 'Caption', { c: 'text/muted' });
  T(k, value, 'Figure/Large', { tnum: true });
  const d = F(k, { name: 'Change', w: 100, h: 16, W: 'fill', dir: 'h', ai: 'center', g: 4 });
  const tone = bad ? 'status/danger' : 'status/success';
  I(d, 'arrow-up-right', tone, 12); T(d, delta, 'Caption', { c: tone, tnum: true }); T(d, note, 'Caption', { c: 'text/muted' });
  return k;
}
function chartBlock(p, w, o = {}) {
  const H = o.h || 150;
  const c = F(p, { name: 'Chart · Refund rate by week', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 8 });
  const h = F(c, { name: 'Chart head', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  const tt = F(h, { name: 'Titles', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v' });
  T(tt, 'Refund rate by week', 'Body/Medium'); T(tt, 'Surabaya vs other cities, last 12 weeks', 'Caption', { c: 'text/muted' });
  K.legend(h, [['Surabaya', C['chart/1']], ['Other cities', '#A1A1AA']]);
  K.btn(h, ['Add to Dataviz', 'Ghost', 'chart-column', 'sm']);
  const cw = w - 6;
  const f = K.lineChart(c, [{ data: [3.1, 3.0, 3.2, 3.1, 3.3, 3.2, 3.4, 4.6, 5.8, 6.1, 6.4, 6.2], color: C['chart/1'] }, { data: [3.0, 3.1, 3.0, 3.1, 3.2, 3.1, 3.1, 3.2, 3.3, 3.2, 3.3, 3.2], color: '#A1A1AA', dash: [4, 3] }],
    { w: cw, h: H, max: 7.5, labels: ['Sep 8', 'Sep 29', 'Oct 20', 'Nov 10', 'Dec 1'] });
  const ax = Math.round((7 * cw) / 11), ay = Math.round(H - (4.6 / 7.5) * H);
  R(f, { w: 1, h: H, x: ax, y: 0, fill: 'border/strong', absolute: true, name: 'Annotation line' });
  R(f, { type: 'ellipse', w: 8, h: 8, x: ax - 4, y: ay - 4, fill: 'accent/lake', absolute: true, name: 'Point' });
  const tag = F(f, { name: 'Annotation', w: 160, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, fill: 'ink', absolute: true, x: ax - 196, y: 4 });
  T(tag, 'Oct 27 · new courier in East Java', 'Caption', { c: 'text/inverse' });
  return c;
}
/** Simplified map of Java with city bubbles (GeoMap point layer). */
function geoMap(p, w, h, o = {}) {
  const m = F(p, { name: 'GeoMap · refunds by city', w, h, r: 10, fill: '#EEF2F6', stroke: 'border/subtle', clipC: true });
  const sx = w / 640, sy = h / 200;
  const pts = [[30, 70], [80, 58], [150, 62], [210, 80], [270, 74], [330, 82], [400, 90], [470, 96], [540, 104], [610, 118], [612, 138], [540, 140], [460, 134], [380, 132], [300, 126], [220, 120], [140, 110], [70, 98], [24, 88]];
  V(m, pts.map((q, i) => `${i ? 'L' : 'M'}${(q[0] * sx).toFixed(1)} ${(q[1] * sy).toFixed(1)}`).join('') + 'Z', { fill: '#FFFFFF', stroke: '#D4D4D8', sw: 1, name: 'Java' });
  const cities = [['Jakarta', 72, 74, 7, '#1A66CC'], ['Bandung', 150, 96, 6, '#1A66CC'], ['Semarang', 300, 92, 6, '#1A66CC'], ['Surabaya', 470, 104, 13, '#DC2626'], ['Malang', 480, 128, 8, '#D97706', true]];
  for (const [n, x, y, r, c, below] of cities) {
    R(m, { type: 'ellipse', w: r * 2, h: r * 2, x: x * sx - r, y: y * sy - r, fill: c + '40', absolute: true, name: n + ' bubble' });
    R(m, { type: 'ellipse', w: 6, h: 6, x: x * sx - 3, y: y * sy - 3, fill: c, absolute: true, name: n + ' point' });
    T(m, n, 'Caption', { c: 'text/secondary', x: x * sx - 20, y: below ? y * sy + r + 2 : y * sy - r - 16, absolute: true });
  }
  const z = F(m, { name: 'Zoom', w: 24, h: 48, dir: 'v', r: 6, fill: 'bg/surface', stroke: 'border/default', absolute: true, x: w - 32, y: 8 });
  for (const ic of ['plus', 'minus']) { const b = F(z, { name: ic, w: 24, h: 24, dir: 'h', ai: 'center', jc: 'center' }); I(b, ic, 'text/secondary', 12); }
  return m;
}
function sources(p, o = {}) {
  const r = F(p, { name: 'Sources', w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 6, wrap: true });
  I(r, 'shield-check', 'status/success', 13); T(r, 'Trusted', 'Caption/Medium', { c: 'status/success' }); T(r, '·', 'Caption', { c: 'text/muted' });
  T(r, o.from || 'From a Semantic View', 'Caption', { c: 'text/secondary' });
  for (const s of (o.items || [['1', 'sales_semantic · refund_rate'], ['2', 'sales_db.returns'], ['3', 'Courier change log, Oct 27']])) {
    const ch = F(r, { name: 'Citation ' + s[0], w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 7, 0, 3], r: 6, fill: 'bg/muted' });
    const n = F(ch, { name: 'n', w: 14, h: 14, r: 4, fill: 'bg/surface', dir: 'h', ai: 'center', jc: 'center' }); T(n, s[0], 'Caption', { c: 'text/secondary' });
    T(ch, s[1], 'Caption', { c: 'text/secondary' });
  }
  return r;
}
function followUps(p, items) {
  const r = F(p, { name: 'Follow-up suggestions', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'h', g: 8, wrap: true });
  for (const t of items) { const b = F(r, { name: t, w: 40, h: 28, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 8, stroke: 'border/default' }); I(b, 'arrow-right', 'text/muted', 12); T(b, t, 'Body', { c: 'text/secondary' }); }
  return r;
}
function feedback(p, meta = '38 s · 4 steps · 12.4K tokens') {
  const r = F(p, { name: 'Message actions', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 2 });
  for (const ic of ['copy', 'thumbs-up', 'thumbs-down', 'refresh-ccw']) K.iconBtn(r, ic, 'Ghost', 'sm');
  K.spacer(r); T(r, meta, 'Caption', { c: 'text/muted' });
  return r;
}
/** Inline chip under an answer when Astro saved a memory. */
function memoryChip(p, fact) {
  const r = F(p, { name: 'Memory updated', w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 10, 0, 8], r: 8, fill: 'bg/subtle', stroke: 'border/subtle' });
  I(r, 'bookmark', 'text/secondary', 12); T(r, 'Memory updated', 'Caption/Medium', { c: 'text/secondary' });
  T(r, fact, 'Caption', { c: 'text/muted' });
  T(r, '·', 'Caption', { c: 'text/muted' }); T(r, 'View', 'Caption/Medium', { c: 'accent/lake' });
  T(r, '·', 'Caption', { c: 'text/muted' }); T(r, 'Undo', 'Caption/Medium', { c: 'accent/lake' });
  return r;
}
const REFUND_SQL = ['SELECT city, week, refund_rate, refunds_idr', 'FROM SEMANTIC_VIEW(sales_semantic', '  METRICS refund_rate, refunds_idr', "  DIMENSIONS city, week) WHERE week >= '2026-09-08'"];

// =====================================================================
// L1 Welcome
export function welcome() {
  const r = K.studioScreen('L1 LakeStudio · Welcome', { nav: 'chat', title: 'New chat', actions: null });
  const b = F(r.content, { name: 'Welcome', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', g: 18, p: [72, 0, 20, 0] });
  const n = F(b, { name: 'Role notice', w: CW, h: 32, dir: 'h', ai: 'center', g: 8, p: [0, 12], r: 9, fill: 'status/info-bg' });
  I(n, 'info', 'status/info', 14); T(n, 'You switched to ANALYST. Answers and suggestions now use the data ANALYST can see.', 'Caption', { c: 'text/secondary', W: 'fill' }); T(n, 'Dismiss', 'Caption/Medium', { c: 'text/secondary' });
  const g = F(b, { name: 'Greeting', w: CW, h: 60, H: 'hug', dir: 'v', g: 4, ai: 'center', p: [24, 0, 4, 0] });
  T(g, 'Good afternoon, Dwicky', 'Title/Document');
  T(g, 'What would you like to work on?', 'Body', { c: 'text/muted' });
  composer(b, { note: false, memHover: true });
  const s = F(b, { name: 'Suggested questions', w: CW, h: 100, H: 'hug', dir: 'v', g: 8 });
  const sh = F(s, { name: 'Head', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center' }); T(sh, 'Suggested questions', 'Caption', { c: 'text/muted' }); K.spacer(sh); T(sh, 'See all', 'Caption/Medium', { c: 'accent/lake' });
  const grid = F(s, { name: 'Grid', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 8 });
  for (const [ic, t, d] of [['chart-line', 'Why did refunds rise in Surabaya last month?', 'sales_semantic · refunds'], ['dollar-sign', 'Which product lines lost margin this quarter?', 'finance_semantic · margin'], ['users', 'Who are the Gold members most likely to churn?', 'ml_db.churn_scores'], ['map-pin', 'Compare same-store sales across Java cities', 'sales_semantic · stores']]) {
    const c = F(grid, { name: t, w: (CW - 8) / 2, h: 64, dir: 'h', g: 10, p: [12, 12], r: 10, stroke: 'border/default', fill: 'bg/surface' });
    I(c, ic, 'text/muted', 15);
    const tx = F(c, { name: 'Text', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 3 });
    T(tx, t, 'Body', { w: (CW - 8) / 2 - 50 }); T(tx, d, 'Caption', { c: 'text/muted' });
  }
  const cw = F(b, { name: 'Continue where you left off', w: CW, h: 100, H: 'hug', dir: 'v', g: 8 });
  T(cw, 'Continue where you left off', 'Caption', { c: 'text/muted' });
  const rr = F(cw, { name: 'Items', w: 100, h: 60, W: 'fill', dir: 'h', g: 8 });
  for (const [tone, ic, t, d] of [['amber', 'presentation', 'Q4 revenue deck', 'Slides · edited 1 h ago'], ['green', 'sheet', 'Refunds by courier', 'Sheet · edited yesterday'], ['lake', 'message-square', 'Churn drivers for Gold members', 'Chat · 2 days ago']]) {
    const c = F(rr, { name: t, w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12], r: 10, stroke: 'border/default' });
    U(c, 'Icon tile', { Tone: tone, Size: '28', Icon: ic });
    const tx = F(c, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(tx, t, 'Body/Medium', { trunc: true, W: 'fill' }); T(tx, d, 'Caption', { c: 'text/muted' });
  }
  // composer memory indicator hover
  const tip = U(r.screen, 'Tooltip', { Text: 'Astro remembers 12 things about you' });
  set(tip, { absolute: true, x: 1023, y: 386 });
}

// L2 "@" mention menu
export function mention() {
  const { sc, scroll, foot } = chatPage('L2 LakeStudio · Mention data with @', { thread: 'Compare Jakarta vs Bandung margin', title: 'Compare Jakarta vs Bandung margin' });
  userTurn(scroll, 'Compare gross margin for Jakarta and Bandung stores this quarter.');
  const a = agentTurn(scroll, { meta: 'Answered in 21 s' });
  ranFolded(a, '5 s', 'Ran 2 queries', '3.4 s');
  prose(a, 'Jakarta stores kept a 31.4% gross margin this quarter, 2.1 points above Bandung at 29.3%. The gap comes mostly from electronics, where Bandung ran deeper promotions in October.');
  composer(foot, { focus: true, text: 'Break this down by category using @fin' });
  K.popMenu(sc, { name: 'Mention menu', x: 476, y: 470, w: 380, items: [
    ['#', 'Semantic views'], ['finance_semantic', 'layers', 'Semantic view', { hover: true }], ['finance_semantic.margin_by_category', 'layers', 'Metric'], ['sales_semantic.gross_margin', 'layers', 'Metric'],
    ['#', 'Files'], ['Finance pack Q3.xlsx', 'sheet', 'In this chat'], ['Margin review notes.pdf', 'file-text', 'Uploaded Nov 28']],
    foot: (mm) => {
      const cap = F(mm, { name: 'Grounding', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'h', g: 6, p: [6, 8], stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
      I(cap, 'network', 'text/muted', 13); T(cap, 'Agents answer from semantic views and the business ontology, so tables are not listed.', 'Caption', { c: 'text/muted', w: 330 });
      const f = F(mm, { name: 'Hint', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] }); U(f, 'Kbd', { Keys: '↑↓' }); T(f, 'move', 'Caption', { c: 'text/muted' }); U(f, 'Kbd', { Keys: '↵' }); T(f, 'attach', 'Caption', { c: 'text/muted' }); K.spacer(f); T(f, 'Only what ANALYST can read', 'Caption', { c: 'text/muted' }); } });
}
// L2b "/" skills menu
export function slashSkills() {
  const { sc, scroll, foot } = chatPage('L2b LakeStudio · Use a skill with /', { thread: 'Weekly sales memo', title: 'Weekly sales memo' });
  userTurn(scroll, 'Summarise last week for the regional managers.');
  const a = agentTurn(scroll, { meta: 'Answered in 34 s' });
  ranFolded(a, '6 s', 'Used weekly-sales-memo, ran 3 queries', '5.1 s');
  prose(a, 'Net sales reached Rp 41.8B last week, up 4.2% on the week before. East Java led growth at 7.9%; Bandung was the only city below plan, at 96%.');
  composer(foot, { focus: true, text: '/' });
  K.popMenu(sc, { name: 'Skills menu', x: 476, y: 452, w: 400, head: (mm) => K.menuSearch(mm, 'Search skills'), items: [
    ['#', 'Your skills'], ['weekly-sales-memo', 'book', 'Mine', { hover: true }], ['retail-refunds', 'book', 'Mine'],
    ['#', 'Shared by your team'], ['board-deck-style', 'presentation', 'Finance'], ['idr-number-format', 'book', 'Data team'],
    ['#', 'Built-in'], ['Make a chart', 'chart-column', 'Built-in']],
    foot: (mm) => { const f = F(mm, { name: 'Manage', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] }); I(f, 'blocks', 'text/muted', 13); T(f, 'Manage skills in Capabilities', 'Caption', { c: 'text/secondary' }); } });
  const tip = F(sc, { name: 'Skill preview', w: 260, h: 80, H: 'hug', dir: 'v', g: 4, p: [10, 12], r: 10, fill: 'bg/surface', stroke: 'border/default', absolute: true, x: 884, y: 512, effects: [{ type: 'dropShadow', color: '#18181B1A', offset: [0, 8], radius: 24 }] });
  T(tip, 'weekly-sales-memo', 'Body/Medium'); T(tip, 'Writes the Monday memo for regional managers: net sales, plan attainment, top and bottom cities, three actions.', 'Caption', { c: 'text/secondary', w: 236 }); T(tip, 'Uses sales_semantic · edited Nov 20', 'Caption', { c: 'text/muted' });
}

// L3 Upload: drag over, then files attached
export function uploadDrag() {
  const { sc, scroll, foot } = chatPage('L3 LakeStudio · Drop files to add', { thread: 'Supplier delay root cause', title: 'Supplier delay root cause' });
  userTurn(scroll, 'Which suppliers caused most of the late deliveries in November?');
  const a = agentTurn(scroll, { meta: 'Answered in 18 s' });
  prose(a, 'Three suppliers account for 64% of late deliveries: PT Sinar Pangan, CV Mitra Plastik and PT Delta Kemas. Most delays started after Nov 11, when the Cikarang hub changed its receiving hours.');
  composer(foot, {});
  const ov = F(sc, { name: 'Drop overlay', w: 1174, h: 824, x: 249, y: 61, r: 11, fill: '#1A66CC0F', stroke: 'accent/lake', sw: 1.5, dashes: [6, 4], absolute: true, dir: 'v', ai: 'center', jc: 'center', g: 8 });
  const t = F(ov, { name: 'Icon', w: 44, h: 44, r: 12, fill: 'bg/surface', stroke: 'border/default', dir: 'h', ai: 'center', jc: 'center' }); I(t, 'file-up', 'accent/lake', 20);
  T(ov, 'Drop to add to this chat', 'Title/Section');
  T(ov, 'CSV, XLSX, PDF, DOCX or images · up to 20 MB each · up to 5 files', 'Caption', { c: 'text/secondary' });
  const g = F(sc, { name: 'Dragged files', w: 170, h: 40, W: 'hug', dir: 'h', ai: 'center', g: 8, p: [0, 12], r: 9, fill: 'bg/surface', stroke: 'border/default', absolute: true, x: 900, y: 560, effects: [{ type: 'dropShadow', color: '#18181B29', offset: [0, 12], radius: 32 }] });
  I(g, 'sheet', 'tile/green', 15); T(g, '2 files', 'Body/Medium'); T(g, 'supplier_sla.xlsx, delivery_log_nov.csv', 'Caption', { c: 'text/muted' });
}
export function uploadAttached() {
  const { scroll, foot } = chatPage('L3b LakeStudio · Files attached', { thread: 'Supplier delay root cause', title: 'Supplier delay root cause' });
  userTurn(scroll, 'Check these against the contract terms.', { files: (r) => {
    const row = F(r, { name: 'Sent files', w: 100, h: 44, W: 'hug', dir: 'h', g: 8 });
    fileChip(row, { name: 'supplier_sla.xlsx', meta: 'Read as a table · 3 sheets', icon: 'sheet', tone: 'green', sent: true });
  } });
  const b = agentTurn(scroll, { meta: 'Working · 4 s' });
  thought(b, { state: 'live', time: '4 s' });
  tool(b, { icon: 'file-spreadsheet', title: 'Read file', target: 'supplier_sla.xlsx · 3 sheets', status: 'running', time: '2 s', stop: true });
  composer(foot, { text: 'Also compare with the PDF contract', chips: (ch) => {
    fileChip(ch, { name: 'delivery_log_nov.csv', meta: 'Will be read as a table · 18,240 rows', icon: 'file-spreadsheet', tone: 'green' });
    fileChip(ch, { name: 'Kontrak Sinar Pangan.pdf', meta: 'Uploading · 6.1 of 9.4 MB', icon: 'file-text', tone: 'rose', progress: 0.65 });
    fileChip(ch, { name: 'Gudang Cikarang.jpg', meta: 'Ready · image', icon: 'file-image', tone: 'lake' });
    fileChip(ch, { name: 'Audit 2025 full.pdf', meta: 'Over 20 MB · not added', icon: 'file-text', error: true, tone: 'rose' });
  }, note: false });
  const n = F(foot, { name: 'Privacy note', w: CW, h: 20, dir: 'h', ai: 'center', g: 6 });
  I(n, 'lock', 'text/muted', 12); T(n, 'Files stay in this chat. They are not added to your data or used to train models.', 'Caption', { c: 'text/muted' });
}

// L4 Thinking: live activity trace
export function thinking() {
  const { scroll, foot } = chatPage('L4 LakeStudio · Thinking', { thread: 'Why did refunds rise in Surabaya?', title: 'Why did refunds rise in Surabaya?' });
  userTurn(scroll, 'Why did refunds rise in Surabaya last month? Compare with other cities.');
  const a = agentTurn(scroll, { meta: 'Working · 14 s' });
  thought(a, { state: 'live', open: true, time: '14 s', lines: [
    'The question compares Surabaya with other cities, so I need the refund rate by city and week, not one total.',
    'The retail-refunds skill defines refund rate as refunded orders over delivered orders, without cancellations before dispatch.',
    'sales_semantic has refund_rate and refunds_idr by city and week. I will read 12 weeks for all cities first.',
    'If Surabaya jumps in one week, I will look at return reasons and couriers around that date',
  ] });
  tool(a, { icon: 'book', title: 'Load skill', target: 'retail-refunds', status: 'done', time: '0.4 s' });
  tool(a, { icon: 'terminal', title: 'Query data', target: 'sales_semantic · as ANALYST', status: 'running', time: '6 s', stop: true, open: true, input: REFUND_SQL, progress: 'Reading 6 cities × 12 weeks', pct: 300 });
  tool(a, { icon: 'chart-line', title: 'Draw a chart', target: 'Refund rate by week', status: 'queued' });
  composer(foot, { stop: true, text: ' ', note: 'Stop keeps what is done so far. Running queries are cancelled.' });
}

// L5 Intelligence answer (OpenUI)
export function answer() {
  const { scroll, foot } = chatPage('L5 LakeStudio · Interactive answer', { thread: 'Why did refunds rise in Surabaya?', title: 'Why did refunds rise in Surabaya?', bottom: true });
  userTurn(scroll, 'Why did refunds rise in Surabaya last month? Compare with other cities.');
  const a = agentTurn(scroll, { meta: 'Answered in 38 s' });
  ranFolded(a, '12 s', 'Ran 2 queries', '4.8 s');
  prose(a, 'Surabaya’s refund rate doubled from 3.1% to 6.2% after Oct 27, when East Java orders moved to a new courier. Damaged-on-arrival returns explain 71% of the increase. Other cities stayed near 3.2%.');
  ouiSection(a, { footer: 'Within these verified result rows. Inputs are assumptions; filters and calculations do not fetch new data.' }, (c, w) => {
    const k = F(c, { name: 'Grid · 3 columns', w: 100, h: 80, W: 'fill', H: 'hug', dir: 'h', g: 10 });
    kpi(k, 'Refund rate, Surabaya', '6.2%', '+3.1 pts', true, 'since Oct 27');
    kpi(k, 'Refunds, last 30 days', 'Rp 1.24B', '+96%', true, 'vs previous 30');
    kpi(k, 'Damaged on arrival', '71%', '+48 pts', true, 'of new refunds');
    chartBlock(c, w, { h: 110 });
    const whatIf = F(c, { name: 'Box · What if', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [10, 12], r: 10, fill: 'bg/subtle' });
    const r1 = F(whatIf, { name: 'Inputs', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 12 });
    T(r1, 'What if', 'Body/Medium'); K.segmented(r1, [['Keep courier'], ['Split 50/50'], ['Switch back']], 1);
    K.spacer(r1); T(r1, 'Orders moved back', 'Caption', { c: 'text/secondary' });
    const sl = F(r1, { name: 'Slider', w: 120, h: 16 });
    R(sl, { w: 120, h: 4, r: 2, fill: 'border/default', absolute: true, x: 0, y: 6, name: 'Track' }); R(sl, { w: 60, h: 4, r: 2, fill: 'accent/lake', absolute: true, x: 0, y: 6, name: 'Value' });
    R(sl, { type: 'ellipse', w: 14, h: 14, x: 53, y: 1, fill: 'bg/surface', stroke: 'accent/lake', sw: 1.5, absolute: true, name: 'Thumb' });
    T(r1, '50%', 'Caption/Medium', { tnum: true });
    const r2 = F(whatIf, { name: 'Result', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'baseline', g: 8 });
    T(r2, 'Projected refund rate', 'Caption', { c: 'text/muted' }); T(r2, '4.7%', 'Figure/Small', { tnum: true }); T(r2, 'Rp 310M less per month', 'Caption', { c: 'status/success' });
    const g2 = F(c, { name: 'Grid · 2 columns', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', g: 10 });
    const tb = F(g2, { name: 'Table', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 0 });
    K.table(tb, [{ l: 'City', strong: true }, { l: 'Rate', w: 56, num: true }, { l: 'Status', w: 86 }], [
      ['Surabaya', '6.2%', { badge: ['Danger', 'Above'] }], ['Malang', '4.4%', { badge: ['Warning', 'Watch'] }], ['Semarang', '3.3%', { badge: ['Success', 'Normal'] }], ['Jakarta', '2.9%', { badge: ['Success', 'Normal'] }]], { rowH: 28 });
    geoMap(g2, 320, 142);
  });
  sources(a);
  followUps(a, ['Which products arrive damaged most?', 'Draft a note to the courier', 'Make this a dashboard']);
  feedback(a);
  memoryChip(a, 'Your stores: Surabaya, Malang, Sidoarjo, Gresik');
  composer(foot, {});
}

// L6 Layout rules for OpenUI inside the answer column (spec board)
export function layoutSpec() {
  const s = K.studioScreen('L6 Spec · Interactive answer layout', { nav: 'chat', crumbs: ['Spec', 'Interactive answer layout'], actions: null });
  const b = F(s.content, { name: 'Spec', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', g: 28, p: [20, 24] });
  const left = F(b, { name: 'Answer column', w: 720, h: 100, H: 'fill', dir: 'v', g: 14 });
  const red = 'accent/lake';
  const dim = (p, label, w) => { const d = F(p, { name: 'Measure · ' + label, w, h: 14, dir: 'h', ai: 'center', g: 6 }); R(d, { w: 1, h: 10, fill: red, name: 'Tick' }); R(d, { w: 10, h: 1, W: 'fill', fill: red, name: 'Line' }); T(d, label, 'Caption/Medium', { c: red }); R(d, { w: 10, h: 1, W: 'fill', fill: red, name: 'Line' }); R(d, { w: 1, h: 10, fill: red, name: 'Tick' }); return d; };
  dim(left, 'Answer column 720 · centred in the chat', 720);
  const box = (p, label, w, h, o = {}) => { const f = F(p, { name: label, w, h, dir: 'v', ai: 'center', jc: 'center', r: o.r ?? 10, fill: o.fill || 'bg/surface', stroke: o.stroke === null ? null : (o.stroke || 'border/default'), dashes: o.dash }); T(f, label, 'Caption', { c: 'text/secondary' }); return f; };
  const sec = F(left, { name: 'Interactive answer frame', w: 720, h: 100, H: 'hug', dir: 'v', g: 12, p: [12, 14], r: 12, stroke: 'border/default', fill: 'bg/surface' });
  const hh = F(sec, { name: 'Head', w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 6 }); I(hh, 'layout-grid', 'text/muted', 13); T(hh, 'Interactive answer', 'Caption/Medium', { c: 'text/secondary' }); K.spacer(hh); T(hh, 'Save state · "Saved"', 'Caption', { c: 'text/muted' });
  const g3 = F(sec, { name: 'Grid 3', w: 100, h: 70, W: 'fill', dir: 'h', g: 10 }); for (const t of ['Kpi · 70 high', 'Kpi', 'Kpi']) set(box(g3, t, 100, 70), { sizingH: 'fill' });
  box(sec, 'Chart · 160 high beside others, 240 when it is the only block · legend and "Add to Dataviz" top-right', 692, 120);
  const g2 = F(sec, { name: 'Grid 2', w: 100, h: 100, W: 'fill', dir: 'h', g: 10 }); set(box(g2, 'Table · at most 8 rows, then "Show all"', 100, 100), { sizingH: 'fill' }); set(box(g2, 'GeoMap · fills its column, 140–200 high', 100, 100), { sizingH: 'fill' });
  box(sec, 'Box · tinted bg/subtle, no border: inputs and what-if', 692, 44, { fill: 'bg/subtle', stroke: null });
  box(sec, 'Card · border and title, no tint: a group the reader acts on', 692, 44);
  T(sec, 'Footer · Caption muted · "Within these verified result rows. Inputs are assumptions…"', 'Caption', { c: 'text/muted' });
  const gl = F(left, { name: 'Gaps', w: 720, h: 22, dir: 'h', g: 8, wrap: true });
  for (const t of ['Padding 12 / 14', 'Gap between blocks 12', 'Gap inside a Grid 10', 'Radius 12 frame, 10 blocks']) { const c = F(gl, { name: t, w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, fill: 'accent/lake-subtle' }); T(c, t, 'Caption', { c: 'accent/lake-strong' }); }
  const right = F(b, { name: 'Rules', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12 });
  T(right, 'Grid columns by available width', 'Title/Section');
  K.table(right, [{ l: 'Answer width', strong: true }, { l: 'Grid 4', w: 62 }, { l: 'Grid 3', w: 62 }, { l: 'Grid 2', w: 62 }], [
    ['720 · chat', '4', '3', '2'], ['500 · artifact open', '2', '2', '1'], ['352 · Astro panel', '1', '1', '1']], { rowH: 30 });
  T(right, 'Rules', 'Title/Section');
  const rl = F(right, { name: 'Rule list', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 8 });
  for (const t of ['The root is one Col. Rows wrap; nothing scrolls sideways.', 'One Interactive answer per turn. Prose comes first and states the finding in two sentences.', 'Kpi values use Figure/Large. A change shows an arrow and words, never colour alone.', 'Charts are at most 240 high.', 'Tables show at most 8 rows. Badges use status tones only.', 'Inputs (SegmentedControl, Slider, Select) sit in a Box and only recompute rows already fetched.', 'Every data block binds to evidence. A block without evidence is not drawn.', 'Without the runtime the same answer falls back to Markdown.']) {
    const r = F(rl, { name: 'Rule', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', g: 8 }); I(r, 'check', 'accent/lake', 13); T(r, t, 'Body', { w: 340 });
  }
}

// L7 Approvals
function consent(p, o) {
  return tool(p, { icon: o.icon, title: o.title, target: o.scope, status: 'approval', open: true, input: o.sql,
    approve: o.danger ? { danger: true, question: 'Approve this step? It changes data.', warn: o.warn, note: 'Completed statements cannot be automatically undone.' } : { question: 'Approve this step before the agent continues?' } });
}
function planCard(p, steps, o = {}) {
  const c = F(p, { name: 'Plan', w: o.w || CW, h: 100, H: 'hug', dir: 'v', g: 6, p: [10, 14], r: 10, fill: 'bg/subtle' });
  T(c, o.title || 'Plan', 'Caption/Medium', { c: 'text/secondary' });
  steps.forEach(([st, t], i) => {
    const r = F(c, { name: t, w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', g: 8 });
    I(r, st === 'done' ? 'circle-check' : st === 'now' ? 'circle-dot' : 'circle-dashed', st === 'done' ? 'status/success' : st === 'now' ? 'status/warning' : 'text/disabled', 13);
    T(r, `${i + 1}. ${t}`, 'Body', { c: st === 'next' ? 'text/muted' : 'text/primary' });
    if (st === 'now') T(r, 'Waiting for you', 'Caption', { c: 'status/warning' });
  });
  return c;
}
export function approvalRead() {
  const { scroll, foot } = chatPage('L7 LakeStudio · Approve a read-only step', { thread: 'Churn drivers for Gold members', title: 'Churn drivers for Gold members' });
  userTurn(scroll, 'Who are the Gold members most likely to churn next month, and why?');
  const a = agentTurn(scroll, { meta: 'Paused · waiting for you' });
  thought(a, { state: 'done', time: '6 s' });
  toolGroup(a, { summary: 'Loaded churn-explainer, ran 1 query', time: '1.9 s', items: [['book', 'Load skill', 'churn-explainer', 'done', '0.3 s'], ['terminal', 'Query data', 'ml_db.churn_scores · Gold members', 'done', '1.6 s']] });
  planCard(a, [['done', 'Read churn scores for Gold members'], ['now', 'Join scores with the last 90 days of purchases'], ['next', 'Explain the top drivers'], ['next', 'List the 20 members to call first']]);
  consent(a, { title: 'Query data', scope: 'ml_db.churn_scores · sales_db.orders · read-only', icon: 'terminal', sql: ['SELECT m.member_id, s.churn_score, COUNT(o.order_id) AS orders_90d', 'FROM ml_db.churn_scores s JOIN crm.members m USING (member_id)', 'LEFT JOIN sales_db.orders o ON o.member_id = m.member_id', "WHERE m.tier = 'Gold' GROUP BY 1, 2 ORDER BY 2 DESC LIMIT 500"] });
  composer(foot, { note: 'The agent is paused. A message you send now is read after you answer the approval.' });
}
export function approvalWrite() {
  const { scroll, foot } = chatPage('L7b LakeStudio · Approve a step that changes data', { thread: 'Draft pricing test plan', title: 'Draft pricing test plan' });
  userTurn(scroll, 'Save the test stores we agreed on into a table so the pricing team can use it.');
  const a = agentTurn(scroll, { meta: 'Paused · waiting for you' });
  ranFolded(a, '5 s', 'Checked the SQL', '0.2 s');
  prose(a, 'I will create sandbox.pricing_test_stores with the 24 stores we picked: 12 test and 12 control, matched on sales and region.');
  consent(a, { danger: true, title: 'Change data', scope: 'sandbox · writes 24 rows', icon: 'pencil', sql: ['CREATE TABLE sandbox.pricing_test_stores AS', 'SELECT store_id, city, arm FROM sandbox.store_matching_v2', "WHERE run_id = 'nov30-a';"], warn: 'This statement changes data. It is never covered by an always-allow grant.' });
  const d = F(a, { name: 'After approval', w: CW, h: 20, dir: 'h', ai: 'center', g: 6 }); I(d, 'info', 'text/muted', 12); T(d, 'After you approve, the step shows the rows written and links to the table in Database Explorer.', 'Caption', { c: 'text/muted' });
  composer(foot, {});
}

// L8 Clarifying question (Form) and Deep research plan
export function clarify() {
  const { scroll, foot } = chatPage('L8 LakeStudio · Agent asks before continuing', { thread: 'Q4 board pack, revenue slides', title: 'Q4 board pack, revenue slides' });
  userTurn(scroll, 'Make the revenue slides for the Q4 board pack.');
  const a = agentTurn(scroll, { meta: 'Needs your answer' });
  ranFolded(a, '4 s', 'Loaded board-deck-style', '0.3 s');
  prose(a, 'Before I build the slides, two choices change the numbers. Pick what the board expects:');
  const f = F(a, { name: 'Form', w: CW, h: 100, H: 'hug', dir: 'v', g: 12, p: [14, 16], r: 12, stroke: 'border/default', fill: 'bg/surface' });
  T(f, 'Revenue definition', 'Body/Medium');
  for (const [on, t, d] of [[true, 'Net revenue', 'After discounts and returns · matches the finance close'], [false, 'Gross merchandise value', 'Before discounts and returns · higher, used in marketing'], [false, 'Both, side by side', 'Adds one slide to explain the gap']]) {
    const r = F(f, { name: t, w: 100, h: 34, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 10, p: [8, 10], r: 8, stroke: on ? 'accent/lake' : 'border/default', fill: on ? 'bg/selected' : null });
    U(r, 'Radio', { Selected: on ? 'On' : 'Off' });
    const tx = F(r, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v' }); T(tx, t, 'Body'); T(tx, d, 'Caption', { c: 'text/muted' });
  }
  const rr = F(f, { name: 'Period', w: 100, h: 48, W: 'fill', H: 'hug', dir: 'h', g: 12 });
  K.selectF(rr, 'Compare with', 'Q4 2025 and plan');
  const dp = F(rr, { name: 'Cut-off date', w: 100, h: 48, W: 'fill', H: 'hug', dir: 'v', g: 6 }); T(dp, 'Data up to', 'Caption', { c: 'text/secondary' });
  const di = F(dp, { name: 'Date picker', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 8, stroke: 'border/strong' }); I(di, 'calendar', 'text/muted', 13); T(di, 'Dec 31, 2026', 'Body', { W: 'fill' }); I(di, 'chevron-down', 'text/muted', 12);
  const ac = F(f, { name: 'Actions', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  T(ac, 'Your answer is saved with this chat.', 'Caption', { c: 'text/muted', W: 'fill' }); K.btn(ac, ['Skip', 'Ghost', null, 'sm']); K.btn(ac, ['Continue', 'Primary', null, 'sm']);
  composer(foot, {});
}
export function researchPlan() {
  const { scroll, foot } = chatPage('L8b LakeStudio · Research plan', { thread: 'Supplier delay root cause', title: 'Supplier delay root cause' });
  userTurn(scroll, 'Find the root cause of supplier delays in Q4 and what it cost us.');
  const a = agentTurn(scroll, { meta: 'Planning the investigations' });
  const c = F(a, { name: 'Research plan card', w: CW, h: 100, H: 'hug', dir: 'v', g: 12, p: [14, 16], r: 12, stroke: 'border/default', fill: 'bg/surface' });
  const h = F(c, { name: 'Head', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 8 }); U(h, 'Icon tile', { Tone: 'teal', Size: '24', Icon: 'scan-search' }); T(h, 'Research plan', 'Body/Medium'); K.spacer(h); T(h, 'About 6 min · up to 40 queries', 'Caption', { c: 'text/muted' });
  const ph = F(c, { name: 'Phases', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 6 });
  ['Planning the investigations', 'Running investigations', 'Writing the report', 'Report ready'].forEach((t, i) => {
    const s = F(ph, { name: t, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 6 });
    const d = F(s, { name: 'n', w: 18, h: 18, r: 9, dir: 'h', ai: 'center', jc: 'center', fill: i === 0 ? 'accent/lake' : 'bg/muted' }); T(d, String(i + 1), 'Caption', { c: i === 0 ? 'text/inverse' : 'text/muted' });
    T(s, t, 'Caption', { c: i === 0 ? 'text/primary' : 'text/muted' });
  });
  K.divider(c);
  T(c, 'Investigations I will run', 'Caption/Medium', { c: 'text/secondary' });
  for (const [t, d, src] of [['Which suppliers were late, and by how much', 'On-time rate by supplier and week, Oct–Dec', 'supply_db.deliveries'], ['What changed at the Cikarang hub', 'Receiving hours, staff rota and dock bookings', 'ops_db.hub_events'], ['What the delays cost', 'Lost sales from stock-outs and rush freight', 'sales_semantic'], ['What the contracts allow', 'Penalty clauses in the uploaded contracts', 'Kontrak Sinar Pangan.pdf']]) {
    const r = F(c, { name: t, w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 10, p: [6, 8], r: 8, stroke: 'border/subtle' });
    I(r, 'grip-vertical', 'text/disabled', 14);
    const tx = F(r, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v' }); T(tx, t, 'Body'); T(tx, d, 'Caption', { c: 'text/muted' });
    U(r, 'Chip', { Key: 'Source', Value: src, Icon: 'database', 'Show icon': false });
    K.iconBtn(r, 'x', 'Ghost', 'sm');
  }
  const add = F(c, { name: 'Add investigation', w: 100, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 5 }); I(add, 'plus', 'accent/lake', 12); T(add, 'Add an investigation', 'Caption/Medium', { c: 'accent/lake' });
  const ac = F(c, { name: 'Actions', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  T(ac, 'Nothing runs until you approve. A step that changes data still asks first.', 'Caption', { c: 'text/muted', W: 'fill' }); K.btn(ac, ['Edit plan', 'Ghost', 'pencil', 'sm']); K.btn(ac, ['Approve plan', 'Primary', null, 'sm']);
  composer(foot, {});
}

// L9 Errors and recovery
export function errors() {
  const { scroll, foot } = chatPage('L9 LakeStudio · Errors and recovery', { thread: 'Compare Jakarta vs Bandung margin', title: 'Compare Jakarta vs Bandung margin', pad: [16, 0, 12, 0] });
  userTurn(scroll, 'Show margin by store for the full year, with GL adjustments.');
  const a = agentTurn(scroll, { meta: 'Answered in 1 min 12 s' });
  thought(a, { state: 'done', time: '3 s' });
  tool(a, { icon: 'terminal', title: 'Query data', target: 'sales_semantic · daily store sales', status: 'failed', time: '60 s', open: true,
    error: 'Timed out after 60 s. It scanned 1.4B rows of daily store sales.', retry: 'Changed the plan: the monthly store rollup has the same totals with 1,200 times fewer rows.' });
  tool(a, { icon: 'terminal', title: 'Query data', target: 'finance_db.store_margin_monthly · as ANALYST', status: 'done', time: '3 s', open: true,
    output: { cols: [{ l: 'CITY', t: 'text' }, { l: 'GROSS_MARGIN', t: 'num', w: 140 }], rows: [['Jakarta', '31.1%'], ['Bandung', '29.0%']], meta: '2 rows · 3 s' } });
  tool(a, { icon: 'terminal', title: 'Query data', target: 'finance_db.gl_adjustments', status: 'denied' });
  tool(a, { icon: 'chart-column', title: 'Draw a chart', target: 'Margin by store', status: 'cancelled' });
  const den = F(a, { name: 'Access denied', w: CW, h: 100, H: 'hug', dir: 'v', g: 8, p: [12, 14], r: 12, stroke: 'border/default', fill: 'bg/surface' });
  const dh = F(den, { name: 'Head', w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 8 }); I(dh, 'lock', 'text/secondary', 15); T(dh, 'ANALYST can’t read finance_db.gl_adjustments', 'Body/Medium');
  T(den, 'The margin below leaves out GL adjustments. FINANCE can read that table. Ask for access, or switch role if you have FINANCE.', 'Caption', { c: 'text/secondary', w: CW - 28 });
  const da = F(den, { name: 'Actions', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8 }); K.btn(da, ['Request access', 'Secondary', 'key-round', 'sm']); K.btn(da, ['Switch to FINANCE', 'Ghost', 'user-cog', 'sm']); K.spacer(da); T(da, 'Switching role starts a new answer', 'Caption', { c: 'text/muted' });
  prose(a, 'Without GL adjustments, Jakarta stores averaged a 31.1% gross margin for the year and Bandung 29.0%.');
  const st = F(a, { name: 'Stopped', w: CW, h: 32, dir: 'h', ai: 'center', g: 8, p: [0, 6, 0, 10], r: 8, fill: 'bg/subtle' });
  I(st, 'circle-pause', 'text/muted', 13); T(st, 'Stopped before the answer finished.', 'Caption', { c: 'text/secondary', W: 'fill' }); K.btn(st, ['Continue', 'Ghost', 'play', 'sm']);
  composer(foot, {});
}

// L10 Chat with the artifact panel open
export function withArtifact() {
  const cw = 500;
  const { scroll, foot, r } = chatPage('L10 LakeStudio · Artifact panel open', { thread: 'Q4 board pack, revenue slides', title: 'Q4 board pack, revenue slides', right: true, rightW: 660, actions: null });
  userTurn(scroll, 'Make the revenue slides for the Q4 board pack. Net revenue, against Q4 2025 and plan.', { w: cw, bw: 420 });
  const a = agentTurn(scroll, { w: cw, meta: 'Answered in 2 min 4 s' });
  ranFolded(a, '9 s', 'Ran 6 queries, made 8 slides', '1 min 48 s', cw);
  T(a, 'Net revenue reached Rp 512B in Q4, 6.8% above Q4 2025 and 1.9% above plan. Slide 3 explains the East Java refund issue.', 'Body/Prose', { w: cw });
  const card = F(a, { name: 'Artifact card', w: cw, h: 56, dir: 'h', ai: 'center', g: 10, p: [0, 12], r: 10, stroke: 'accent/lake', fill: 'bg/selected' });
  U(card, 'Icon tile', { Tone: 'amber', Size: '32', Icon: 'presentation' });
  const tx = F(card, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(tx, 'Q4 revenue deck', 'Body/Medium'); T(tx, 'Created Q4 revenue deck · 8 slides · v3', 'Caption', { c: 'text/muted' });
  T(card, 'Open in the artifact panel', 'Caption', { c: 'accent/lake' });
  followUps(a, ['Shorten to 5 slides', 'Add a cost slide']);
  composer(foot, { w: cw, compact: true, note: 'Edits you ask for here appear in the open artifact.' });
  const p = r.panel;
  const h = F(p, { name: 'Artifact header', w: 100, h: 50, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 14], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  U(h, 'Icon tile', { Tone: 'amber', Size: '28', Icon: 'presentation' });
  const ht = F(h, { name: 'Title', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v' }); T(ht, 'Q4 revenue deck', 'Body/Medium'); T(ht, 'Slides · edited by Revenue Analyst · 1 min ago', 'Caption', { c: 'text/muted' });
  pill(h, 'history', 'v3');
  K.btn(h, ['Share', 'Secondary', 'share-2', 'sm']); K.iconBtn(h, 'download', 'Ghost', 'sm'); K.iconBtn(h, 'x', 'Ghost', 'sm');
  K.tabs(p, ['Slides', 'Outline', 'Data', 'Comments'], 0, null, { p: [0, 14] });
  const bd = F(p, { name: 'Slides body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', g: 12, p: [12, 14], fill: 'bg/subtle' });
  const th = F(bd, { name: 'Thumbnails', w: 96, h: 100, H: 'fill', dir: 'v', g: 8 });
  for (let i = 0; i < 6; i++) { const t = F(th, { name: `Slide ${i + 1}`, w: 96, h: 54, r: 4, fill: 'bg/surface', stroke: i === 2 ? 'accent/lake' : 'border/default', sw: i === 2 ? 1.5 : 1, dir: 'v', g: 4, p: [7, 7] }); R(t, { w: 50, h: 4, r: 2, fill: 'border/strong', name: 'Title' }); R(t, { w: 70, h: 3, r: 2, fill: 'bg/muted', name: 'Line' }); R(t, { w: 60, h: 3, r: 2, fill: 'bg/muted', name: 'Line' }); }
  const sl = F(bd, { name: 'Slide 3', w: 100, h: 300, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [20, 22], r: 6, fill: 'bg/surface', stroke: 'border/default' });
  T(sl, 'East Java refunds cost Rp 1.24B in November', 'Title/Page');
  T(sl, 'Refund rate in Surabaya doubled after the courier change on Oct 27.', 'Body', { c: 'text/secondary' });
  const ch = F(sl, { name: 'Chart', w: 100, h: 140, W: 'fill', dir: 'h', g: 16 });
  K.barChart(ch, [3.1, 3.2, 3.3, 4.6, 6.2, 6.1], { w: 280, h: 120, highlight: 4, labels: ['Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov'] });
  const kk = F(ch, { name: 'Figures', w: 100, h: 120, W: 'fill', dir: 'v', g: 10 });
  for (const [l, v] of [['Refund rate', '6.2%'], ['Extra refunds', 'Rp 610M'], ['Fix in progress', 'Split courier 50/50']]) { const c = F(kk, { name: l, w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v' }); T(c, l, 'Caption', { c: 'text/muted' }); T(c, v, 'Figure/Small'); }
  T(sl, 'Source: sales_semantic · refund_rate, Nov 30', 'Caption', { c: 'text/muted' });
  const pg = F(p, { name: 'Pager', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 14], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  T(pg, 'Slide 3 of 8', 'Caption', { c: 'text/muted' }); K.spacer(pg); K.iconBtn(pg, 'chevron-left', 'Secondary', 'sm'); K.iconBtn(pg, 'chevron-right', 'Secondary', 'sm');
}

// ---------------- Capabilities (studio-capabilities.tsx): Skills, MCP Connectors, Memory ----------------
const CAP_TABS = [['Skills', 7], ['MCP Connectors', 4], ['Memory', 12]];
function capPage(name, active, crumb, o = {}) {
  const r = K.studioScreen(name, { nav: 'capabilities', crumbs: ['Capabilities', crumb], actions: null, right: o.right, rightW: o.rightW });
  K.header(r.content, { title: 'Capabilities', desc: 'What Astro can do and what it knows about you. All three shape every chat.', tabs: CAP_TABS, active });
  return r;
}
export function capSkills() {
  const r = capPage('C1 Capabilities · Skills', 0, 'Skills');
  const b = K.body(r.content, { p: [14, 20, 20, 20], g: 12 });
  K.toolbar(b, { search: 'Search skills', actions: [['Upload a skill', 'Secondary', 'upload', 'sm'], ['Create with chat', 'Primary', 'sparkles', 'sm']] });
  const rows = [
    ['retail-refunds', 'How to count refunds, refund rate and the reasons we track.', 'Mine', '214', true],
    ['weekly-sales-memo', 'Writes the Monday memo for regional managers.', 'Mine', '48', true],
    ['churn-explainer', 'Explains churn scores in plain words, with the top 3 drivers.', 'Mine', '31', true],
    ['draft-store-email', 'Drafts emails to store managers in Bahasa Indonesia.', 'Mine', '—', false],
    ['board-deck-style', 'Board slide rules: one message per slide, IDR in billions.', 'Shared · Finance', '96', true],
    ['idr-number-format', 'Rp, with M and B in English and dots in Indonesian.', 'Shared · Data team', '402', true],
    ['Make a chart', 'Picks a chart type and labels it.', 'Built-in', '1.2K', true],
  ];
  const l = F(b, { name: 'Skills', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 6 });
  for (const [n, d, src, used, on] of rows) K.listRow(l, { tile: [src === 'Mine' ? 'lake' : src === 'Built-in' ? 'slate' : 'teal', src === 'Built-in' ? 'sparkles' : 'book'], name: n, desc: d, nameW: 400, chip: [null, 'Source', src], chipW: 200, stats: [['Used · 30 d', used]], toggle: on, endW: 90 });
  const n = F(b, { name: 'Note', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', g: 6 }); I(n, 'info', 'text/muted', 13); T(n, 'Shared skills are read-only here. Turning one off hides it from your chats only.', 'Caption', { c: 'text/muted' });
}
export function capDeleteSkill() {
  const { screen: sc } = K.stateOf(capSkills, 'C1b Capabilities · Delete skill');
  K.dim(sc);
  K.focusRing(sc, 1377, 391, 22, 22, 6);
  K.dialog(sc, { title: 'Delete skill?', desc: 'draft-store-email will be removed from your chats. Chats that used it keep their answers.', tile: ['rose', 'trash'], w: 460, y: 250, footer: [['Cancel', 'Ghost'], ['Delete skill', 'Danger']] });
}
export function capUpload() {
  const r = capPage('C2 Capabilities · Upload a skill', 0, 'Upload a skill', { right: true, rightW: 400 });
  const b = K.body(r.content, { p: [14, 20, 20, 20], g: 12 });
  const dz = F(b, { name: 'Drop zone', w: 100, h: 84, W: 'fill', dir: 'v', ai: 'center', jc: 'center', g: 4, r: 10, stroke: 'border/strong', dashes: [4, 3], fill: 'bg/subtle' });
  I(dz, 'upload', 'text/muted', 18); T(dz, 'Click to upload or drop SKILL.md', 'Body/Medium'); T(dz, 'A Markdown file, plus any files it refers to, up to 5 MB', 'Caption', { c: 'text/muted' });
  const fr = F(b, { name: 'Uploaded', w: 100, h: 44, W: 'fill', dir: 'h', g: 8 });
  fileChip(fr, { name: 'SKILL.md', meta: 'retail-refunds · 1.8 KB', icon: 'file-text', tone: 'lake' });
  fileChip(fr, { name: 'refund_reasons.csv', meta: '4 rows · reference table', icon: 'file-spreadsheet', tone: 'green' });
  const r1 = F(b, { name: 'Name row', w: 100, h: 48, W: 'fill', H: 'hug', dir: 'h', g: 12 });
  K.field(r1, 'Name', 'retail-refunds'); K.field(r1, 'Description', 'How to count refunds, refund rate and the reasons we track.');
  const ed = K.card(b, { p: 0, fill: 'bg/subtle' });
  K.code(ed, ['# Retail refunds', '## Definitions', '- Refund rate = refunded orders / delivered orders.', '- Exclude orders cancelled before dispatch.', '- Use sales_semantic.refund_rate, never raw returns rows.', '## When answering', '- Compare with the same weeks last year.', '- Name the courier when one city stands out.'], { p: [10, 0] });
  const p = r.panel;
  K.panelHeader(p, 'Verify your skill', { icons: ['refresh-ccw'] });
  const v = F(p, { name: 'Checks', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 10, p: [12, 16] });
  for (const [ok, t, d] of [['ok', 'Name and description', 'Clear enough for Astro to pick it'], ['ok', 'Data it mentions', 'sales_semantic.refund_rate exists and ANALYST can read it'], ['warn', 'Overlap', 'Similar to the built-in "Make a chart" on chart wording'], ['ok', 'Secrets', 'No keys, passwords or tokens found']]) {
    const r2 = F(v, { name: t, w: 100, h: 30, W: 'fill', H: 'hug', dir: 'h', g: 8 }); I(r2, ok === 'ok' ? 'circle-check' : 'triangle-alert', ok === 'ok' ? 'status/success' : 'status/warning', 14);
    const tx = F(r2, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v' }); T(tx, t, 'Body'); T(tx, d, 'Caption', { c: 'text/muted', w: 320 });
  }
  K.divider(p);
  const t = F(p, { name: 'Test run', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 10, p: [12, 16] });
  T(t, 'Try it', 'Title/Section');
  const q = F(t, { name: 'Question', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 8, stroke: 'border/strong' }); T(q, 'Refund rate in Malang last week?', 'Body', { W: 'fill', trunc: true }); I(q, 'play', 'accent/lake', 13);
  const res = F(t, { name: 'Result', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [10, 12], r: 10, fill: 'bg/subtle' });
  const rh = F(res, { name: 'Head', w: 100, h: 18, W: 'fill', dir: 'h', ai: 'center', g: 6 }); I(rh, 'circle-check', 'status/success', 13); T(rh, 'Skill used · 1 query · 6 s', 'Caption', { c: 'text/secondary' });
  T(res, 'Malang’s refund rate was 4.4% last week, against 3.0% a year ago. Damaged on arrival was the top reason.', 'Body', { w: 340 });
  K.spacer(t, 'v');
  const ac = F(t, { name: 'Actions', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8 }); K.spacer(ac); K.btn(ac, ['Cancel', 'Ghost', null, 'sm']); K.btn(ac, ['Save skill', 'Primary', null, 'sm']);
}
export function capConnectors() {
  const r = capPage('C3 Capabilities · MCP Connectors', 1, 'MCP Connectors');
  const b = K.body(r.content, { p: [14, 20, 20, 20], g: 12 });
  K.toolbar(b, { search: 'Search connectors', actions: [['Add connector', 'Primary', 'plus', 'sm']] });
  const c = K.card(b, { p: 0, g: 0, clip: true });
  const head = (n, d, st, tone, ic, open) => {
    const h = F(c, { name: n, w: 100, h: 56, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 14], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0], fill: open ? 'bg/subtle' : null });
    I(h, open ? 'chevron-down' : 'chevron-right', 'text/muted', 12); U(h, 'Icon tile', { Tone: tone, Size: '28', Icon: ic });
    const tx = F(h, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(tx, n, 'Body/Medium'); T(tx, d, 'Caption', { c: 'text/muted' });
    U(h, 'Badge', { Tone: st === 'Listed' ? 'Success' : 'Neutral', Label: st }); U(h, 'Switch', { On: st === 'Listed' ? 'On' : 'Off' }); K.iconBtn(h, 'ellipsis', 'Ghost', 'sm');
  };
  head('Google Drive', 'Read files you choose · connected as you', 'Listed', 'lake', 'hard-drive', true);
  const tools = F(c, { name: 'Tools', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 0, p: [4, 14, 8, 62], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  for (const [t, d, perm] of [['search_files', 'Find files by name or text', 'Allow'], ['read_file', 'Read a file you picked', 'Allow'], ['create_file', 'Create a file in your Drive', 'Ask every time'], ['delete_file', 'Delete a file', 'Never']]) {
    const tr = F(tools, { name: t, w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 10 });
    T(tr, t, 'Mono', { w: 120 }); T(tr, d, 'Caption', { c: 'text/muted', W: 'fill' });
    K.segmented(tr, [['Allow'], ['Ask every time'], ['Never']], ['Allow', 'Ask every time', 'Never'].indexOf(perm));
  }
  head('Slack', 'Post summaries to channels you pick', 'Listed', 'rose', 'message-square');
  head('Jira', 'Create and read issues in DATA and OPS', 'Listed', 'lake', 'list-checks');
  head('Company wiki', 'Turned off by your admin for ANALYST', 'Disabled', 'slate', 'book-open');
  const n = F(b, { name: 'Note', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', g: 6 }); I(n, 'shield', 'text/muted', 13); T(n, 'Connectors act as you. Anything that changes data outside LakeSpace always asks first.', 'Caption', { c: 'text/muted' });
}
export function capMemory() {
  const r = capPage('C4 Capabilities · Memory', 2, 'Memory');
  const b = K.body(r.content, { p: [14, 20, 20, 20], g: 12 });
  const sw = F(b, { name: 'Use memory', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 14], r: 10, stroke: 'border/default' });
  U(sw, 'Icon tile', { Tone: 'slate', Size: '28', Icon: 'bookmark' });
  const st = F(sw, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(st, 'Use memory in chats', 'Body/Medium'); T(st, 'Astro saves facts you tell it and uses them in later chats. Memory never stores passwords or query results.', 'Caption', { c: 'text/muted' });
  U(sw, 'Switch', { On: 'On' });
  K.toolbar(b, { search: 'Search memory', result: '12 memories', actions: [['Add memory', 'Secondary', 'plus', 'sm']] });
  K.table(b, [{ l: 'What Astro remembers', strong: true }, { l: 'Where it came from', w: 290 }, { l: 'Scope', w: 120 }, { l: '', w: 44 }], [
    ['Use net revenue, not GMV, unless I ask.', 'From chat: Q4 board pack · Nov 28', { badge: ['Neutral', 'All chats'] }, { menu: true }],
    ['My stores: Surabaya, Malang, Sidoarjo and Gresik.', 'From chat: Why did refunds rise · Nov 30', { badge: ['Neutral', 'All chats'] }, { menu: true }],
    ['I report to the East Java regional director.', 'From chat: Weekly sales memo · Nov 24', { badge: ['Neutral', 'All chats'] }, { menu: true }],
    ['Show money as Rp with B and M.', 'From chat: Compare Jakarta vs Bandung · Nov 19', { badge: ['Neutral', 'All chats'] }, { menu: true }],
    ['Send drafts to Slack #ej-managers, never post.', 'Added by you · Nov 12', { badge: ['Info', 'This agent'] }, { menu: true }],
    ['Board decks use 16:9 and our blue template.', 'From chat: Q4 board pack · Nov 28', { badge: ['Info', 'This agent'] }, { menu: true }]], { footer: 'Showing 1–6 of 12' });
  const ac = F(b, { name: 'Danger', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8 }); T(ac, 'Memory belongs to you. Other people and roles never see it.', 'Caption', { c: 'text/muted', W: 'fill' }); K.btn(ac, ['Clear all memory', 'Ghost', 'trash', 'sm']);
  K.popMenu(r.screen, { name: 'Row menu', x: 1196, y: 344, w: 170, items: [['Edit', 'pencil'], ['Delete', 'trash', null, { danger: true }]] });
  K.focusRing(r.screen, 1383, 303, 22, 22, 6);
}
export function capClearMemory() {
  const { screen: sc } = K.stateOf(capMemory, 'C4b Capabilities · Clear all memory');
  K.dim(sc);
  K.dialog(sc, { title: 'Clear all memory?', desc: 'Astro forgets all 12 things it remembers about you, in every chat and agent. This cannot be undone.', tile: ['rose', 'trash'], w: 480, y: 260, footer: [['Cancel', 'Ghost'], ['Clear all memory', 'Danger']] });
}

LIST.push('welcome', 'mention', 'slashSkills', 'uploadDrag', 'uploadAttached', 'thinking', 'answer', 'layoutSpec', 'approvalRead', 'approvalWrite', 'clarify', 'researchPlan', 'errors', 'withArtifact', 'capSkills', 'capDeleteSkill', 'capUpload', 'capConnectors', 'capMemory', 'capClearMemory');

/** L11: account menu. One row shows the active role; hovering it opens the role submenu with search, so a long role list never
 * stretches the menu. Memory is a shortcut to Capabilities › Memory. */
export function accountMenu() {
  const { screen: sc } = K.stateOf(welcome, 'L11 LakeStudio · Account menu');
  K.focusRing(sc, 12, 850, 216, 38, 9);
  const MY = 652;
  K.popMenu(sc, { name: 'Account menu', x: 12, y: MY, w: 260, head: (m) => {
    const h = F(m, { name: 'Who', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
    U(h, 'Avatar', { Size: '24', Tone: 'Lake', Initials: 'DF' });
    const c = F(h, { name: 'Text', w: 100, h: 30, W: 'fill', H: 'hug', dir: 'v' }); T(c, 'Dwicky F.', 'Body/Medium'); T(c, 'Signed in as dwicky', 'Caption', { c: 'text/muted' });
    const r = F(m, { name: 'Active role', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6, fill: 'bg/muted' });
    I(r, 'user-cog', 'text/muted', 14); T(r, 'Role', 'Body', { W: 'fill' }); T(r, 'ANALYST', 'Caption/Medium', { c: 'text/secondary' }); I(r, 'chevron-right', 'text/muted', 12);
  }, items: ['-', ['Appearance', 'sun', 'Light'], ['Memory', 'bookmark', '12 saved'], '-', ['Sign out', 'log-out']] });
  // Role submenu opens to the right of the hovered row; it shifts up to stay on screen.
  K.popMenu(sc, { name: 'Role submenu', x: 276, y: 636, w: 236, head: (m) => K.menuSearch(m, 'Search roles...'),
    items: [['ANALYST', null, 'Default', { check: true }], ['FINANCE'], ['SALES_READ'], ['MARKETING'], ['OPS_READ'], ['DATA_STEWARD']],
    foot: (m) => {
      const f = F(m, { name: 'More roles', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], stroke: 'border/subtle', strokeSides: [1, 0, 0, 0] });
      I(f, 'arrow-down', 'text/muted', 12); T(f, '18 more roles · scroll or search', 'Caption', { c: 'text/muted', W: 'fill' });
    } });
  R(sc, { w: 3, h: 60, r: 2, x: 505, y: 676, fill: 'border/strong', absolute: true, name: 'Scrollbar' });
}
LIST.push('accountMenu');

// =====================================================================
// My files: every file attached in a chat, kept for reuse. Beyond today's code: Studio attachments are read per message
// (assistant/attachments.py: up to 3 files, 2 MB binary, PDF up to 20 pages) and are not kept as a library.
// User-facing access goes through the @chat_uploads stage name, never a storage path.
const FILES = [
  ['stores_q3.csv', 'file-spreadsheet', 'green', 'CSV · 18,240 rows', '4.8 MB', 'Why did refunds rise in Surabaya?', '+2', 'Today, 09:12'],
  ['supplier_contract_2026.pdf', 'file-text', 'rose', 'PDF · 14 pages', '9.4 MB', 'Supplier delay root cause', null, 'Yesterday'],
  ['supplier_sla.xlsx', 'sheet', 'green', 'Excel · 3 sheets', '1.4 MB', 'Supplier delay root cause', '+1', 'Nov 30'],
  ['promo_banner.png', 'file-image', 'lake', 'Image · 1600 × 900', '1.1 MB', 'Q4 board pack, revenue slides', null, 'Nov 29'],
  ['field_visits.xlsx', 'sheet', 'green', 'Excel · 2 sheets', '860 KB', 'Weekly sales memo', null, 'Nov 28'],
  ['refund_policy.docx', 'file-text', 'lake', 'Word · 6 pages', '212 KB', 'Why did refunds rise in Surabaya?', '+1', 'Nov 27'],
  ['receipt_scan.jpg', 'file-image', 'lake', 'Image · 1200 × 1800', '640 KB', 'Why did refunds rise in Surabaya?', null, 'Nov 25'],
  ['delivery_log_nov.csv', 'file-spreadsheet', 'green', 'CSV · 9,812 rows', '2.2 MB', 'Supplier delay root cause', null, 'Nov 24'],
  ['pricing_rules.json', 'file-code', 'slate', 'JSON', '18 KB', 'Draft pricing test plan', null, 'Nov 22'],
  ['Gudang Cikarang.jpg', 'file-image', 'lake', 'Image · 4032 × 3024', '3.6 MB', 'Supplier delay root cause', null, 'Nov 20'],
];
let FILE_SEL = null;
function viewToggle(p, grid) {
  const s = F(p, { name: 'View', w: 60, h: 26, W: 'hug', fill: 'bg/muted', r: 7, dir: 'h', p: 2, g: 2, ai: 'center' });
  for (const [ic, on] of [['list', !grid], ['layout-grid', grid]]) {
    const b = F(s, { name: ic, w: 26, h: 22, r: 5, dir: 'h', ai: 'center', jc: 'center', fill: on ? 'bg/surface' : null, effects: on ? K.SURFACE_FX : undefined });
    I(b, ic, on ? 'text/primary' : 'text/muted', 13);
  }
}
function filesPage(name, o = {}) {
  const r = K.studioScreen(name, { nav: 'files', crumbs: ['My files'], actions: null });
  K.header(r.content, { title: 'My files', desc: 'Files you attached in chats. Only you and the chats you add them to can use them.', actions: [['Upload', 'Primary', 'upload', 'sm']] });
  const b = K.body(r.content, { p: [4, 20, 16, 20], g: 12 });
  K.toolbar(b, { search: 'Search files', seg: [['All', 38], ['Spreadsheets', 14], ['Documents', 11], ['Images', 9], ['Other', 4]], segActive: o.empty ? 0 : 0, actions: [
    (t) => K.btn(t, ['Last used', 'Ghost', 'arrow-up-down', 'sm']), (t) => viewToggle(t, false)] });
  return { r, b };
}
function storageLine(b) {
  const s = F(b, { name: 'Storage', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 10 });
  I(s, 'hard-drive', 'text/muted', 13); T(s, '1.2 GB of 5 GB', 'Caption', { c: 'text/secondary', tnum: true });
  const bar = F(s, { name: 'Usage', w: 120, h: 4, r: 2, fill: 'bg/muted', dir: 'h' }); R(bar, { w: 29, h: 4, r: 2, fill: 'accent/lake', name: 'Used' });
  K.spacer(s);
  I(s, 'lock', 'text/muted', 12); T(s, 'Private to you. Removing a file from a chat keeps it here until you delete it.', 'Caption', { c: 'text/muted' });
}
const FILE_COLS = (check) => [...(check ? [{ l: '', w: 40 }] : []), { l: 'Name', strong: true }, { l: 'Type', w: 150 }, { l: 'Size', w: 84, num: true }, { l: 'Used in', w: 330 }, { l: 'Uploaded', w: 110 }, { l: '', w: 44 }];
function fileRows(sel) {
  return FILES.map(([n, ic, tone, type, size, chat, more, up], i) => [...(sel ? [{ check: sel.includes(i) }] : []),
    { tile: [tone, ic], t: n }, { t: type, c: 'text/secondary' }, size, { icon: 'message-square', t: chat, tags: more ? [more] : undefined }, { t: up, c: 'text/secondary' }, { menu: true }]);
}
// F1 My files, list view
export function myFiles() {
  const { b } = filesPage('F1 LakeStudio · My files');
  K.table(b, FILE_COLS(false), fileRows(null), { rowH: 40, footer: '38 files', pageText: '1–38 of 38', selected: FILE_SEL ?? undefined });
  storageLine(b);
}
// F1b no files yet
export function myFilesEmpty() {
  const r = K.studioScreen('F1b LakeStudio · My files, empty', { nav: 'files', crumbs: ['My files'], actions: null });
  K.header(r.content, { title: 'My files', desc: 'Files you attached in chats. Only you and the chats you add them to can use them.', actions: [['Upload', 'Primary', 'upload', 'sm']] });
  const b = K.body(r.content, { p: [4, 20, 20, 20], g: 12, name: 'Empty body' });
  const c = F(b, { name: 'Empty', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', ai: 'center', jc: 'center', g: 10, r: 12, stroke: 'border/strong', dashes: [4, 3], fill: 'bg/subtle' });
  const t = F(c, { name: 'Icon', w: 44, h: 44, r: 12, fill: 'bg/surface', stroke: 'border/default', dir: 'h', ai: 'center', jc: 'center' }); I(t, 'folder-open', 'text/muted', 20);
  T(c, 'No files yet', 'Title/Section');
  T(c, 'Files you attach in a chat appear here, so you can use them again in another chat.', 'Body', { c: 'text/secondary' });
  T(c, 'CSV, XLSX, PDF, DOCX or images · drop them here or upload', 'Caption', { c: 'text/muted' });
  const a = F(c, { name: 'Actions', w: 100, h: 28, W: 'hug', dir: 'h', g: 8 }); K.btn(a, ['Upload', 'Secondary', 'upload', 'sm']); K.btn(a, ['Start a chat', 'Primary', 'square-pen', 'sm']);
}
// F2 Preview drawer for a CSV
export function filePreview() {
  FILE_SEL = 0;
  let sc; try { sc = K.stateOf(myFiles, 'F2 LakeStudio · File preview').screen; } finally { FILE_SEL = null; }
  K.dim(sc);
  K.drawer(sc, { title: 'stores_q3.csv', eyebrow: 'CSV · 4.8 MB', tile: ['green', 'file-spreadsheet'], w: 560, icons: ['download', 'pencil', 'x'], body: (d) => {
    T(d, 'Preview', 'Title/Section');
    const g = F(d, { name: 'Preview', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', r: 10, stroke: 'border/default', clipC: true });
    K.resultGrid(g, [{ l: 'store_id', w: 80 }, { l: 'city', w: 100 }, { l: 'week', t: 'date', w: 104 }, { l: 'net_sales_idr', t: 'num' }, { l: 'refunds', t: 'num', w: 76 }], [
      ['SBY-014', 'Surabaya', '2026-09-07', '412,880,000', '38'], ['SBY-021', 'Surabaya', '2026-09-07', '298,140,500', '29'], ['MLG-003', 'Malang', '2026-09-07', '186,402,000', '11'],
      ['SDA-007', 'Sidoarjo', '2026-09-07', '154,920,750', '9'], ['GRS-002', 'Gresik', '2026-09-07', '98,315,000', '6'], ['SBY-014', 'Surabaya', '2026-09-14', '428,610,200', '41']], { rowH: 28 });
    T(d, 'First 6 of 18,240 rows · 9 columns', 'Caption', { c: 'text/muted' });
    K.divider(d);
    T(d, 'Details', 'Title/Section');
    for (const [k, v] of [['Size', '4.8 MB'], ['Rows', '18,240 · 9 columns'], ['Uploaded', 'Today, 09:12 · in "Why did refunds rise in Surabaya?"'], ['Who can use it', 'Only you, and chats you attach it to']])
      set(U(d, 'Property row', { Key: k, Value: v }), { sizingH: 'fill' });
    const st = F(d, { name: 'Stage', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 12 });
    T(st, 'Stage', 'Body', { c: 'text/muted', w: 112 }); T(st, '@chat_uploads/stores_q3.csv', 'Mono', { W: 'fill' }); K.iconBtn(st, 'copy', 'Ghost', 'sm');
    K.divider(d);
    const uh = F(d, { name: 'Used in head', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', g: 6 }); T(uh, 'Used in', 'Title/Section'); U(uh, 'Count', { Value: '3' });
    for (const [t, when] of [['Why did refunds rise in Surabaya?', 'Today'], ['Compare Jakarta vs Bandung margin', 'Nov 30'], ['Weekly sales memo', 'Nov 24']]) {
      const r = F(d, { name: t, w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 7, stroke: 'border/subtle' });
      I(r, 'message-square', 'text/muted', 13); T(r, t, 'Body', { c: 'accent/lake', W: 'fill', trunc: true }); T(r, when, 'Caption', { c: 'text/muted' }); I(r, 'chevron-right', 'text/muted', 12);
    }
  }, footLeft: (f) => K.btn(f, ['Delete', 'Ghost', 'trash', 'sm']), footer: [['Attach to chat', 'Secondary', 'paperclip', 'sm'], ['Ask in new chat', 'Primary', 'message-square-plus', 'sm']] });
}
// F3 Row menu
export function fileMenu() {
  const { screen: sc } = K.stateOf(myFiles, 'F3 LakeStudio · File menu');
  K.focusRing(sc, 1384, 244, 22, 22, 6);
  K.popMenu(sc, { name: 'File menu', x: 1196, y: 272, w: 210, items: [['Preview', 'eye'], ['Ask in new chat', 'message-square-plus'], ['Attach to chat', 'paperclip'], '-', ['Rename', 'pencil'], ['Download', 'download'], ['Copy stage path', 'copy'], '-', ['Delete', 'trash', null, { danger: true }]] });
}
// F3b Bulk selection and delete confirm
export function filesDelete() {
  const r = K.studioScreen('F3b LakeStudio · Delete files', { nav: 'files', crumbs: ['My files'], actions: null });
  K.header(r.content, { title: 'My files', desc: 'Files you attached in chats. Only you and the chats you add them to can use them.', actions: [['Upload', 'Primary', 'upload', 'sm']] });
  const b = K.body(r.content, { p: [4, 20, 16, 20], g: 12 });
  const bar = F(b, { name: 'Selection bar', w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], r: 8, fill: 'accent/lake-subtle' });
  U(bar, 'Checkbox', { Checked: 'Mixed' }); T(bar, '2 selected', 'Body/Medium', { c: 'accent/lake-strong' }); K.spacer(bar);
  K.btn(bar, ['Attach to chat', 'Ghost', 'paperclip', 'sm']); K.btn(bar, ['Download', 'Ghost', 'download', 'sm']); K.btn(bar, ['Delete', 'Ghost', 'trash', 'sm']); K.iconBtn(bar, 'x', 'Ghost', 'sm');
  K.table(b, FILE_COLS(true), fileRows([6, 9]), { rowH: 40, footer: '38 files', pageText: '1–38 of 38' });
  storageLine(b);
  K.dim(r.screen);
  K.dialog(r.screen, { title: 'Delete 2 files?', desc: 'receipt_scan.jpg and Gudang Cikarang.jpg will be deleted from My files.', tile: ['rose', 'trash'], w: 480, y: 250, body: (d) => {
    const n = F(d, { name: 'Note', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'h', g: 8, p: [10, 12], r: 8, fill: 'bg/subtle' });
    I(n, 'info', 'text/muted', 14);
    T(n, 'Removing a file doesn’t change answers already given. Chats that used it will show “File removed”.', 'Caption', { c: 'text/secondary', w: 400 });
  }, footer: [['Cancel', 'Ghost'], ['Delete 2 files', 'Danger']] });
}
// F4 Attach menu in the composer
function attachBase(name) {
  const { sc, scroll, foot } = chatPage(name, { thread: 'Supplier delay root cause', title: 'Supplier delay root cause' });
  userTurn(scroll, 'Which suppliers caused most of the late deliveries in November?');
  const a = agentTurn(scroll, { meta: 'Answered in 18 s' });
  prose(a, 'Three suppliers account for 64% of late deliveries: PT Sinar Pangan, CV Mitra Plastik and PT Delta Kemas. Most delays started after Nov 11, when the Cikarang hub changed its receiving hours.');
  return { sc, foot };
}
export function attachMenu() {
  const { sc, foot } = attachBase('F4 LakeStudio · Attach from My files');
  composer(foot, { text: 'Check these against the SLA terms', focus: true });
  K.focusRing(sc, 491, 819, 28, 28, 7);
  K.popMenu(sc, { name: 'Attach menu', x: 486, y: 648, w: 236, items: [['Upload from computer', 'upload'], ['From My files', 'folder', '38 files', { hover: true }], ['From a stage', 'database']] });
}
export function attachPicker() {
  const { sc, foot } = attachBase('F4b LakeStudio · Pick from My files');
  composer(foot, { text: 'Check these against the SLA terms', focus: true });
  K.dim(sc);
  K.dialog(sc, { title: 'Attach from My files', desc: 'Pick up to 5 files. The chat can read only the files you attach.', tile: ['slate', 'folder'], w: 600, y: 150, body: (d) => {
    const t = F(d, { name: 'Search row', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8 });
    set(U(t, 'Input', { State: 'Focus', Value: 'Search files' }), { sizingH: 'fill' });
    K.segmented(t, [['Recent'], ['All', 38]], 0);
    const l = F(d, { name: 'Files', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 2 });
    const pick = [0, 2];
    [0, 2, 1, 4, 7, 3].forEach((i) => {
      const [n, ic, tone, type, size, chat, , up] = FILES[i];
      const on = pick.includes(i);
      const r = F(l, { name: n, w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 10], r: 8, fill: on ? 'accent/lake-subtle' : null });
      U(r, 'Checkbox', { Checked: on ? 'On' : 'Off' });
      U(r, 'Icon tile', { Tone: tone, Size: '28', Icon: ic });
      const tx = F(r, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(tx, n, 'Body/Medium', { trunc: true, W: 'fill' }); T(tx, `${type} · ${size} · used in ${chat}`, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
      T(r, up, 'Caption', { c: 'text/muted' });
    });
  }, footLeft: (f) => T(f, '2 selected', 'Caption', { c: 'text/secondary' }), footer: [['Cancel', 'Ghost'], ['Attach 2 files', 'Primary']] });
}
export function attachDone() {
  const { foot } = attachBase('F4c LakeStudio · Attached from My files');
  composer(foot, { text: 'Check these against the SLA terms', focus: true, chips: (ch) => {
    fileChip(ch, { name: 'stores_q3.csv', meta: 'From My files · 18,240 rows', icon: 'file-spreadsheet', tone: 'green' });
    fileChip(ch, { name: 'supplier_sla.xlsx', meta: 'From My files · 3 sheets', icon: 'sheet', tone: 'green' });
  } });
}
LIST.push('myFiles', 'myFilesEmpty', 'filePreview', 'fileMenu', 'filesDelete', 'attachMenu', 'attachPicker', 'attachDone');
