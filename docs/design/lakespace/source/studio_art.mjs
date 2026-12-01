// LakeStudio artifacts: sheets, docs, slides, canvas, whiteboards and charts that people edit together with Astro.
// One collaboration language for every artifact type: Astro's cursor, name tag, trail, selection, pending changes and review.
import { F, T, R, I, U, V, set, C, OV, cmd, ref, hex } from './lib.mjs';
import * as K from './kit.mjs';
export const LIST = [];

const { btn, iconBtn, spacer, row, col, segmented } = K;

// ---------------- collaboration language ----------------
const WHO = {
  Astro: { c: 'accent/lake', tint: '#1A66CC14', line: '#1A66CC66' },
  Sara: { c: 'tile/rose', tint: '#BE185D12', line: '#BE185D55' },
  Jon: { c: 'tile/teal', tint: '#0F766E12', line: '#0F766E55' },
  You: { c: 'text/primary', tint: '#18181B0A', line: '#18181B55' },
};
const PTR = 'M0 0L0 15.5L4.2 11.6L7 17.8L9.6 16.6L6.9 10.6L12.4 10.4Z';
const scalePath = (p, s) => p.replace(/[\d.]+/g, (n) => String(+(n * s).toFixed(2)));

function pointerAt(parent, x, y, who, o = {}) {
  const s = o.s || 1;
  const g = F(parent, { name: o.name || `${who} pointer`, w: 14 * s, h: 19 * s, x, y, absolute: true, opacity: o.opacity });
  V(g, s !== 1 ? scalePath(PTR, s) : PTR, { fill: C[WHO[who].c], stroke: '#FFFFFF', sw: 1.2, name: 'Arrow' });
  return g;
}
/** Name tag that follows a cursor. Astro's tag says what it is doing. */
function nameTag(parent, x, y, who, label) {
  const t = F(parent, { name: `${who} tag`, w: 40, h: 18, x, y, absolute: true, W: 'hug', H: 'hug', dir: 'h', ai: 'center', g: 4, p: [2, 6, 2, who === 'Astro' ? 5 : 6], r: 6, fill: WHO[who].c });
  if (who === 'Astro') I(t, 'sparkle', 'text/inverse', 10);
  T(t, label || who, 'Caption/Medium', { c: 'text/inverse' });
  return t;
}
/** A live cursor: pointer, name tag and an optional motion trail of earlier positions. */
function cursor(parent, x, y, who, label, o = {}) {
  if (o.trail?.length) {
    const pts = [...o.trail, [x, y]];
    V(parent, pts.map((p, i) => `${i ? 'L' : 'M'}${p[0] + 1} ${p[1] + 1}`).join(''), { stroke: WHO[who].line, sw: 1.5, dashes: [2, 3], name: 'Motion trail' });
    o.trail.forEach((p, i) => pointerAt(parent, p[0], p[1], who, { opacity: 0.14 + (0.16 * i) / Math.max(1, o.trail.length - 1), name: 'Ghost' }));
  }
  pointerAt(parent, x, y, who);
  nameTag(parent, x + 11, y + 16, who, label);
}
/** Text caret with a flag, the cursor variant inside text. */
function caret(parent, x, y, h, who, label) {
  R(parent, { w: 2, h, x, y, fill: WHO[who].c, absolute: true, name: `${who} caret` });
  nameTag(parent, x, y - 18, who, label);
}
function selBox(parent, x, y, w, h, who, o = {}) {
  return R(parent, { w, h, x, y, r: o.r ?? 3, fill: o.fill === false ? null : WHO[who].tint, stroke: WHO[who].c, sw: o.sw ?? 1.5, dashes: o.dash ? [4, 3] : undefined, absolute: true, name: o.name || `${who} selection` });
}
/** Astro's own avatar: a lake disc with the sparkle. */
function astroAvatar(parent, size = 20) {
  const a = F(parent, { name: 'Astro avatar', w: size, h: size, r: size / 2, fill: 'accent/lake', dir: 'h', ai: 'center', jc: 'center' });
  I(a, 'sparkle', 'text/inverse', Math.round(size * 0.55));
  return a;
}
function presence(parent, people = [['DF', 'Lake'], ['SM', 'Rose']]) {
  const r = F(parent, { name: 'Presence', w: 60, h: 24, W: 'hug', dir: 'h', g: 4, ai: 'center' });
  K.avatarStack(r, people, { size: 20 });
  astroAvatar(r, 20);
  return r;
}
function versionChip(parent, text) {
  const v = F(parent, { name: 'Version', w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, stroke: 'border/default' });
  I(v, 'history', 'text/muted', 12); T(v, text, 'Caption', { c: 'text/secondary' });
  return v;
}
/** Artifact panel header: type tile, title, save state, version, presence, share. */
function artHead(panel, o) {
  const h = F(panel, { name: 'Artifact header', w: 100, h: 48, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 10, 0, 14], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  U(h, 'Icon tile', { Tone: o.tone, Size: '28', Icon: o.icon });
  const t = F(h, { name: 'Title', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v' });
  T(t, o.title, 'Body/Medium'); T(t, o.meta, 'Caption', { c: 'text/muted' });
  if (o.version) versionChip(h, o.version);
  presence(h, o.people);
  btn(h, ['Share', 'Secondary', 'share', 'sm']);
  iconBtn(h, 'ellipsis', 'Ghost', 'sm'); iconBtn(h, 'maximize-2', 'Ghost', 'sm'); iconBtn(h, 'x', 'Ghost', 'sm');
  return h;
}
/** The bar that is visible for as long as Astro is changing the artifact. */
function editingBar(panel, text, progress, o = {}) {
  const b = F(panel, { name: o.paused ? 'Astro paused' : 'Astro is editing', w: o.w || 100, h: 34, W: o.w ? 'fixed' : 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 14], fill: o.paused ? 'status/warning-bg' : 'accent/lake-subtle', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  if (o.paused) I(b, 'circle-pause', 'status/warning', 14); else I(b, 'loader-circle', 'accent/lake', 14);
  T(b, o.paused ? 'Astro paused' : 'Astro is editing', 'Body/Medium', { c: o.paused ? 'status/warning' : 'accent/lake-strong' });
  T(b, text, 'Body', { c: 'text/secondary', W: 'fill', trunc: true });
  if (progress) T(b, progress, 'Caption', { c: 'text/muted', tnum: true });
  const f = F(b, { name: 'Follow', w: 40, h: 24, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, fill: o.follow === false ? null : 'bg/surface', stroke: 'border/default' });
  I(f, o.follow === false ? 'eye-off' : 'eye', 'text/secondary', 12); T(f, o.follow === false ? 'Follow' : 'Following', 'Caption/Medium', { c: 'text/secondary' });
  btn(b, ['Stop', 'Secondary', 'circle-stop', 'sm']);
  return b;
}
/** Bottom bar while suggestions wait for a decision. */
function reviewBar(panel, n, o = {}) {
  const b = F(panel, { name: 'Pending changes', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 14], stroke: 'border/default', strokeSides: [1, 0, 0, 0], fill: 'bg/surface' });
  astroAvatar(b, 18);
  T(b, `${n} pending changes by Astro`, 'Body/Medium');
  T(b, o.note || 'Nothing reaches the shared version until you accept.', 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
  iconBtn(b, 'chevron-left', 'Ghost', 'sm'); T(b, o.pos || `1 of ${n}`, 'Caption', { c: 'text/muted', tnum: true }); iconBtn(b, 'chevron-right', 'Ghost', 'sm');
  btn(b, ['Reject all', 'Ghost', null, 'sm']); btn(b, ['Accept all', 'Primary', 'check', 'sm']);
  return b;
}
function toolbar(panel, groups, right) {
  const t = F(panel, { name: 'Toolbar', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 10], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  groups.forEach((g, i) => {
    if (i) { F(t, { name: 'gap', w: 4, h: 4 }); R(t, { w: 1, h: 18, fill: 'border/default', name: 'Divider' }); F(t, { name: 'gap', w: 4, h: 4 }); }
    for (const it of g) {
      if (typeof it === 'function') { it(t); continue; }
      if (it.startsWith('@')) { const s = F(t, { name: 'Select', w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 6, 0, 8], r: 6, stroke: 'border/default' }); T(s, it.slice(1), 'Caption', { c: 'text/primary' }); I(s, 'chevron-down', 'text/muted', 11); continue; }
      iconBtn(t, it, 'Ghost', 'sm');
    }
  });
  if (right) { spacer(t); right(t); }
  return t;
}
function suggestingChip(parent) {
  const s = F(parent, { name: 'Mode', w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, fill: 'accent/lake-subtle' });
  I(s, 'pencil', 'accent/lake', 12); T(s, 'Suggesting', 'Caption/Medium', { c: 'accent/lake-strong' }); I(s, 'chevron-down', 'accent/lake', 11);
}

// ---------------- conversation column (left of the artifact) ----------------
function chat(content, items, o = {}) {
  const c = F(content, { name: 'Conversation', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 14, p: [16, 16, 12, 16], clipC: true });
  for (const it of items) {
    if (it.user) {
      const r = F(c, { name: 'You', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', jc: 'max' });
      const b = F(r, { name: 'Bubble', w: 230, h: 20, H: 'hug', dir: 'v', g: 6, p: [8, 10], r: 12, fill: 'bg/muted' });
      if (it.chip) areaChip(b, it.chip[0], it.chip[1], { fill: 'bg/surface' });
      T(b, it.user, 'Body', { W: 'fill' });
    } else if (it.astro) {
      const r = F(c, { name: 'Astro', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 6 });
      const h = row(r, { g: 6, ai: 'center' }); astroAvatar(h, 16); T(h, 'Astro', 'Caption/Medium', { c: 'text/secondary' });
      T(r, it.astro, 'Body', { W: 'fill' });
    } else if (it.trace) {
      const r = F(c, { name: 'Activity', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, stroke: 'border/default' });
      I(r, it.live ? 'loader-circle' : 'circle-check', it.live ? 'accent/lake' : 'status/success', 13);
      T(r, it.trace, 'Caption', { c: 'text/secondary', W: 'fill', trunc: true }); T(r, it.time || '', 'Caption', { c: 'text/muted', tnum: true }); I(r, 'chevron-down', 'text/muted', 11);
    } else if (it.art) {
      const r = F(c, { name: 'Artifact card', w: 100, h: 48, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 10], r: 10, stroke: it.open ? 'accent/lake' : 'border/default', fill: it.open ? 'accent/lake-subtle' : 'bg/surface' });
      U(r, 'Icon tile', { Tone: it.art[1], Size: '28', Icon: it.art[0] });
      const t = F(r, { name: 'Text', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(t, it.art[2], 'Body/Medium', { trunc: true }); T(t, it.art[3], 'Caption', { c: 'text/muted', trunc: true });
      if (it.open) btn(r, ['Open', 'Secondary', null, 'sm']); else btn(r, ['Open', 'Ghost', null, 'sm']);
    }
  }
  spacer(c, 'v');
  composer(c, o);
  return c;
}
/** Multi-row composer with the selection or artifact as context, and the reminder under it. */
function composer(c, o = {}) {
  const w = F(c, { name: 'Composer area', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 6 });
  const comp = F(w, { name: 'Composer', w: 100, h: 80, W: 'fill', H: 'hug', dir: 'v', g: 6, p: [10, 10, 8, 12], r: 12, stroke: o.typed ? 'accent/lake' : 'border/strong', fill: 'bg/surface' });
  const txt = F(comp, { name: 'Text', w: 100, h: 60, W: 'fill', H: o.chips ? 'hug' : 'fixed', dir: 'v', g: 6 });
  if (o.chips) { const cr = F(txt, { name: 'Mentions', w: 100, h: 22, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 4 }); for (const [ic, label] of o.chips) mentionChip(cr, ic, label); }
  if (o.typed) { const tr = F(txt, { name: 'Typed', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'h', ai: 'max', g: 1 }); T(tr, o.typed, 'Body', { W: 'fill' }); }
  else T(txt, o.placeholder || 'Reply to Astro, or select something in the artifact', 'Body', { c: 'text/disabled', W: 'fill' });
  const a = row(comp, { g: 4, ai: 'center' }); iconBtn(a, 'paperclip', 'Ghost', 'sm'); iconBtn(a, 'at-sign', 'Ghost', 'sm');
  if (o.ctx !== null) {
    const ctx = F(a, { name: 'Selection context', w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 6, fill: 'bg/muted' });
    I(ctx, 'text-cursor', 'text/muted', 11); T(ctx, o.ctx || 'G2:G13', 'Caption', { c: 'text/secondary' });
  }
  spacer(a);
  const s = F(a, { name: 'Send', w: 26, h: 26, r: 7, fill: o.typed || !o.idle ? 'accent/lake' : 'bg/emphasis', dir: 'h', ai: 'center', jc: 'center' }); I(s, 'arrow-up', 'text/inverse', 14);
  T(w, 'Astro can make mistakes. Double-check what matters.', 'Caption', { c: 'text/muted', W: 'fill', align: 'center' });
  return comp;
}
/** The marked area as a chip: "B7:G13", "Slide 3 · chart and title". */
function areaChip(parent, icon, label, o = {}) {
  const c = F(parent, { name: 'Area chip', w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 7], r: 6, fill: o.fill || 'accent/lake-subtle', stroke: o.fill ? 'border/default' : null });
  I(c, icon, 'accent/lake', 12); T(c, label, 'Caption/Medium', { c: 'accent/lake-strong' });
  return c;
}
/** An @ mention inside a prompt: an artifact, agent or semantic view. */
function mentionChip(parent, icon, label) {
  const c = F(parent, { name: 'Mention · ' + label, w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 7, 0, 5], r: 6, fill: 'bg/muted', stroke: 'border/default' });
  I(c, icon, 'text/secondary', 12); T(c, label, 'Caption/Medium', { c: 'text/primary' });
  return c;
}
function artScreen(name, o) {
  const r = K.studioScreen(name, { nav: 'chat', thread: o.thread, crumbs: [o.thread], right: true, rightW: o.rightW || 880, role: o.role || 'ANALYST' });
  chat(r.content, o.chat, o);
  return r;
}

// ---------------- AR1 gallery ----------------
function thumb(parent, kind) {
  const t = F(parent, { name: 'Thumbnail', w: 100, h: 132, W: 'fill', fill: 'bg/subtle', clipC: true, stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
  if (kind === 'sheet') {
    for (let i = 0; i < 9; i++) R(t, { w: 266, h: 1, x: 0, y: 14 + i * 14, fill: 'border/default' });
    for (let j = 0; j < 6; j++) R(t, { w: 1, h: 132, x: 18 + j * 44, y: 0, fill: 'border/default' });
    R(t, { w: 44, h: 84, x: 150, y: 28, fill: '#1A66CC14', stroke: 'accent/lake' });
    for (let i = 0; i < 7; i++) R(t, { w: 18 + (i * 7) % 14, h: 4, r: 2, x: 24, y: 33 + i * 14, fill: 'bg/emphasis' });
  } else if (kind === 'doc') {
    const p = F(t, { name: 'Page', w: 150, h: 140, x: 58, y: 14, fill: 'bg/surface', stroke: 'border/default', r: 4 });
    R(p, { w: 90, h: 7, r: 3, x: 14, y: 14, fill: 'text/secondary' });
    [118, 110, 122, 84].forEach((w, i) => R(p, { w, h: 4, r: 2, x: 14, y: 32 + i * 10, fill: 'bg/emphasis' }));
    R(p, { w: 60, h: 4, r: 2, x: 14, y: 76, fill: 'accent/lake' });
    [120, 96].forEach((w, i) => R(p, { w, h: 4, r: 2, x: 14, y: 90 + i * 10, fill: 'bg/emphasis' }));
  } else if (kind === 'slides') {
    const s = F(t, { name: 'Slide', w: 180, h: 101, x: 43, y: 16, fill: 'bg/surface', stroke: 'border/default', r: 4 });
    R(s, { w: 90, h: 8, r: 3, x: 12, y: 12, fill: 'text/primary' }); R(s, { w: 60, h: 4, r: 2, x: 12, y: 26, fill: 'bg/emphasis' });
    [30, 44, 26, 52, 38].forEach((h, i) => R(s, { w: 14, h, r: 2, x: 92 + i * 17, y: 88 - h, fill: i === 3 ? 'chart/1' : '#1A66CC55' }));
    R(s, { w: 54, h: 18, r: 2, x: 12, y: 50, fill: 'bg/muted' });
  } else if (kind === 'canvas') {
    const s = F(t, { name: 'App', w: 196, h: 112, x: 35, y: 12, fill: 'bg/surface', stroke: 'border/default', r: 6 });
    for (let i = 0; i < 3; i++) { R(s, { w: 56, h: 28, r: 4, x: 10 + i * 61, y: 12, fill: 'bg/muted' }); R(s, { w: 30, h: 5, r: 2, x: 16 + i * 61, y: 24, fill: 'text/secondary' }); }
    [46, 30, 38, 22, 34, 40].forEach((h, i) => R(s, { w: 18, h, r: 2, x: 14 + i * 29, y: 100 - h, fill: 'chart/1' }));
  } else if (kind === 'board') {
    V(t, 'M44 30L106 28L108 62L42 64Z', { fill: '#FEF4E4', stroke: C['text/secondary'], sw: 1.2 });
    V(t, 'M154 24L214 26L212 58L155 56Z', { fill: '#EAF1FC', stroke: C['text/secondary'], sw: 1.2 });
    V(t, 'M109 46C126 40 138 40 153 42', { stroke: C['text/secondary'], sw: 1.2 }); V(t, 'M147 37L153 42L146 46', { stroke: C['text/secondary'], sw: 1.2 });
    V(t, 'M132 78L162 96L132 114L102 96Z', { fill: '#EAF7EF', stroke: C['text/secondary'], sw: 1.2 });
    R(t, { w: 44, h: 40, x: 184, y: 76, fill: '#FDEFD9' });
  } else if (kind === 'chart') {
    for (let i = 0; i < 4; i++) R(t, { w: 226, h: 1, x: 20, y: 30 + i * 28, fill: 'border/default' });
    const pts = [[20, 96], [64, 84], [108, 88], [152, 60], [196, 66], [240, 40]];
    V(t, pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join(''), { stroke: C['chart/1'], sw: 2 });
    V(t, pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1] + 18}`).join(''), { stroke: C['chart/2'], sw: 2 });
  }
  return t;
}
export function arGallery() {
  const { content } = K.studioScreen('AR1 LakeStudio · Artifacts', { nav: 'artifacts', crumbs: ['Artifacts'], actions: (bar) => btn(bar, ['New artifact', 'Primary', 'plus', 'sm']) });
  const b = K.body(content, { p: [18, 24, 24, 24], g: 14 });
  const ht = col(b, { g: 2 }); T(ht, 'Artifacts', 'Title/Page'); T(ht, 'Sheets, docs, slides and boards you made with Astro, or that people shared with you.', 'Caption', { c: 'text/muted' });
  const tb = row(b, { ai: 'center', g: 10 });
  segmented(tb, [['All', 46], ['Sheets', 12], ['Docs', 14], ['Slides', 7], ['Canvas', 5], ['Whiteboards', 4], ['Charts', 4]], 0);
  spacer(tb);
  set(U(tb, 'Search field', { Placeholder: 'Search artifacts' }), { width: 200 });
  segmented(tb, [['Everyone'], ['Mine']], 0);
  const sort = F(tb, { name: 'Sort', w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, stroke: 'border/default' }); T(sort, 'Last edited', 'Caption'); I(sort, 'chevron-down', 'text/muted', 11);
  const cards = [
    ['sheet', 'Q4 store P&L, East Java', 'Sheet', 'lake', 'sheet', ['SM', 'Rose'], 'Astro edited 2 min ago', 'FINANCE', 'Pending changes'],
    ['doc', 'Refunds memo: Surabaya', 'Doc', 'slate', 'file-text', ['DF', 'Lake'], 'You edited 12 min ago', 'FINANCE'],
    ['slides', 'Q4 board pack', 'Slides', 'amber', 'presentation', ['DF', 'Lake'], 'Edited now', 'LEADERSHIP', 'Astro is editing'],
    ['canvas', 'Store margin explorer', 'Canvas', 'teal', 'layout-template', ['JO', 'Green'], 'Jon edited yesterday', 'ANALYST'],
    ['board', 'Refund process map', 'Whiteboard', 'green', 'pen-tool', ['SM', 'Rose'], 'Sara edited yesterday', 'SUPPORT'],
    ['chart', 'Weekly revenue by city', 'Chart', 'lake', 'chart-line', ['DF', 'Lake'], 'You edited Nov 28', null],
    ['sheet', 'Supplier delay tracker', 'Sheet', 'lake', 'sheet', ['JO', 'Green'], 'Jon edited Nov 27', 'OPS'],
    ['doc', 'Pricing test plan: Gold members', 'Doc', 'slate', 'file-text', ['DF', 'Lake'], 'Astro edited Nov 26', null],
  ];
  const grid = F(b, { name: 'Grid', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 14 });
  for (const [kind, title, type, tone, icon, av, edited, shared, live] of cards) {
    const c = F(grid, { name: title, w: 266, h: 226, dir: 'v', r: 12, stroke: 'border/default', fill: 'bg/surface', clipC: true });
    const th = thumb(c, kind);
    if (live) { const l = F(th, { name: 'Live', w: 40, h: 20, x: 8, y: 8, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 6, fill: 'accent/lake' }); I(l, 'sparkle', 'text/inverse', 10); T(l, live, 'Caption/Medium', { c: 'text/inverse' }); }
    const m = F(c, { name: 'Meta', w: 100, h: 80, W: 'fill', H: 'fill', dir: 'v', g: 6, p: [10, 12] });
    const r1 = row(m, { g: 8, ai: 'center' }); U(r1, 'Icon tile', { Tone: tone, Size: '24', Icon: icon }); T(r1, title, 'Body/Medium', { W: 'fill', trunc: true }); iconBtn(r1, 'ellipsis', 'Ghost', 'sm');
    const r2 = row(m, { g: 6, ai: 'center' }); U(r2, 'Avatar', { Size: '20', Tone: av[1], Initials: av[0] }); T(r2, `${type} · ${edited}`, 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
    const r3 = row(m, { g: 6, ai: 'center' });
    if (shared) { I(r3, 'users', 'text/muted', 12); T(r3, `Shared with ${shared}`, 'Caption', { c: 'text/secondary' }); } else { I(r3, 'lock', 'text/muted', 12); T(r3, 'Only you', 'Caption', { c: 'text/secondary' }); }
  }
}

// ---------------- AR2 sheet ----------------
const SHEET_COLS = [['', 34], ['A', 92], ['B', 112], ['C', 84], ['D', 80], ['E', 84], ['F', 66], ['G', 78], ['H', 64], ['I', 82], ['J', 92]];
const SHEET_ROWS = [
  ['City', 'Store', 'Revenue', 'COGS', 'Gross profit', 'Orders', 'Margin %', 'Target', 'Status', 'Owner'],
  ['Surabaya', 'Tunjungan Plaza', '4,820', '3,374', '1,446', '18,240', '30.0%', '32.0%', 'Below', 'Sara M.'],
  ['Surabaya', 'Galaxy Mall', '3,960', '2,851', '1,109', '15,110', '28.0%', '32.0%', 'Below', 'Sara M.'],
  ['Jakarta', 'Grand Indonesia', '7,410', '4,817', '2,593', '26,880', '35.0%', '33.0%', 'On track', 'Jon A.'],
  ['Jakarta', 'Kota Kasablanka', '5,980', '4,007', '1,973', '22,410', '33.0%', '33.0%', 'On track', 'Jon A.'],
  ['Jakarta', 'Pondok Indah', '6,240', '4,118', '2,122', '21,050', '34.0%', '33.0%', 'On track', 'Jon A.'],
  ['Bandung', 'Paris Van Java', '3,120', '2,153', '967', '12,640', '31.0%', '31.0%', 'On track', 'Rina P.'],
  ['Bandung', '23 Paskal', '2,480', '1,786', '694', '10,220', '28.0%', '31.0%', 'Below', 'Rina P.'],
  ['Medan', 'Sun Plaza', '2,940', '2,087', '853', '11,380', '29.0%', '30.0%', '', 'Agus W.'],
  ['Makassar', 'Trans Studio', '2,210', '1,569', '641', '8,930', '', '30.0%', '', 'Agus W.'],
  ['Semarang', 'Paragon', '2,060', '1,442', '618', '8,410', '', '30.0%', '', 'Rina P.'],
  ['Denpasar', 'Beachwalk', '3,450', '2,277', '1,173', '9,870', '', '33.0%', '', 'Made K.'],
  ['Yogyakarta', 'Ambarrukmo', '2,330', '1,654', '676', '9,560', '', '30.0%', '', 'Rina P.'],
  ['', '', '', '', '', '', '', '', '', ''],
  ['Surabaya', 'Total', '8,780', '6,225', '2,555', '33,350', '29.1%', '', '', ''],
  ['Jakarta', 'Total', '19,630', '12,942', '6,688', '70,340', '34.1%', '', '', ''],
];
function colX(i) { let x = 0; for (let j = 0; j < i; j++) x += SHEET_COLS[j][1]; return x; }
export function arSheet() {
  const { panel } = artScreen('AR2 Artifact · Sheet, Astro filling a column', {
    thread: 'Q4 board pack, revenue slides', ctx: 'G2:G13', chat: [
      { user: 'Add margin % for every store and flag the ones below target.' },
      { trace: 'Read Q4 store P&L · planned 2 edits', time: '4 s' },
      { astro: 'Filling Margin % in column G with =IFERROR(E/C, 0), then Status from Target. 8 of 12 rows done.' },
      { trace: 'Editing G2:G13', time: '12 s', live: true },
      { art: ['sheet', 'lake', 'Q4 store P&L, East Java', 'Sheet · v12 · 2 pending'], open: true },
    ] });
  artHead(panel, { icon: 'sheet', tone: 'lake', title: 'Q4 store P&L, East Java', meta: 'Sheet · Rp million · Saved 3 s ago', version: 'v12 · 2 changes by Astro' });
  editingBar(panel, 'Filling Margin % in G2:G13 from Gross profit ÷ Revenue', '8 of 12 rows');
  toolbar(panel, [['undo-2', 'redo-2'], ['@Rp million'], ['percent', 'hash', '@0.0'], ['bold', 'italic', 'strikethrough'], ['funnel', 'arrow-up-down', 'columns-3'], ['chart-column', 'sigma']]);
  const fb = F(panel, { name: 'Formula bar', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  const ref = F(fb, { name: 'Cell', w: 56, h: 22, dir: 'h', ai: 'center', p: [0, 8], r: 5, stroke: 'border/default' }); T(ref, 'G9', 'Mono');
  I(fb, 'square-function', 'text/muted', 14);
  const fx = F(fb, { name: 'Formula', w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 0 });
  T(fx, '=IFERROR(', 'Mono', { c: 'code/keyword' }); T(fx, 'E9', 'Mono', { c: 'accent/lake' }); T(fx, '/', 'Mono'); T(fx, 'C9', 'Mono', { c: 'status/warning' }); T(fx, ', ', 'Mono'); T(fx, '0', 'Mono', { c: 'code/number' }); T(fx, ')', 'Mono', { c: 'code/keyword' });
  const by = F(fb, { name: 'Written by', w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 4 }); astroAvatar(by, 14); T(by, 'Written by Astro · pending', 'Caption', { c: 'accent/lake' });
  const cv = F(panel, { name: 'Grid', w: 880, h: 500, W: 'fill', H: 'fill', fill: 'bg/surface', clipC: true });
  const RH = 24, TOP = 22;
  R(cv, { w: 880, h: TOP, x: 0, y: 0, fill: 'bg/subtle' });
  SHEET_COLS.forEach(([l, w], i) => {
    const x = colX(i);
    if (i === 7) R(cv, { w, h: TOP, x, y: 0, fill: 'accent/lake-subtle' });
    if (l) T(cv, l, 'Caption', { c: i === 7 ? 'accent/lake-strong' : 'text/muted', x, y: 4, w, align: 'center' });
  });
  const nRows = SHEET_ROWS.length;
  for (let r = 0; r < nRows; r++) {
    const y = TOP + r * RH;
    if (r === 0) R(cv, { w: 880, h: RH, x: 0, y, fill: 'bg/subtle' });
    if (r >= 14) R(cv, { w: 880, h: RH, x: 0, y, fill: 'bg/subtle' });
    R(cv, { w: 34, h: RH, x: 0, y, fill: r === 8 ? 'accent/lake-subtle' : 'bg/subtle' });
    T(cv, String(r + 1), 'Caption', { c: r === 8 ? 'accent/lake-strong' : 'text/muted', x: 0, y: y + 5, w: 28, align: 'right' });
    SHEET_ROWS[r].forEach((v, ci) => {
      if (!v) return;
      const i = ci + 1, x = colX(i), w = SHEET_COLS[i][1];
      const num = /^[\d,.%-]+$/.test(v) && ci > 1;
      const pending = (ci === 6 && r >= 1 && r <= 8) || (ci === 8 && r >= 1 && r <= 7);
      let c = r === 0 ? 'text/secondary' : 'text/primary';
      if (pending) c = 'accent/lake-strong';
      const style = r === 0 || r >= 14 ? 'Caption/Medium' : num ? 'Figure/Small' : 'Body';
      T(cv, v, style, { c, x: x + 6, y: y + (style === 'Caption/Medium' ? 5 : 3), w: w - 12, align: num ? 'right' : 'left' });
    });
  }
  const gh = TOP + nRows * RH;
  for (let i = 0; i <= nRows; i++) R(cv, { w: 880, h: 1, x: 0, y: TOP + i * RH, fill: 'border/default' });
  SHEET_COLS.forEach((_, i) => R(cv, { w: 1, h: gh, x: colX(i + 1), y: 0, fill: 'border/default' }));
  R(cv, { w: 880, h: 2, x: 0, y: TOP + RH - 1, fill: 'border/strong', name: 'Frozen row' });
  const gx = colX(7), gw = SHEET_COLS[7][1];
  R(cv, { w: gw, h: RH * 8, x: gx, y: TOP + RH, fill: '#1A66CC0D', name: 'Pending G2:G9' });
  R(cv, { w: gw - 2, h: RH * 12 - 2, x: gx + 1, y: TOP + RH + 1, stroke: 'accent/lake', sw: 1, dashes: [4, 3], name: 'Pending range G2:G13' });
  const ix = colX(9), iw = SHEET_COLS[9][1];
  R(cv, { w: iw, h: RH * 7, x: ix, y: TOP + RH, fill: '#1A66CC0D', name: 'Pending I2:I8' });
  selBox(cv, gx, TOP + RH * 8, gw, RH, 'Astro', { r: 0, sw: 2, fill: false });
  R(cv, { w: 6, h: 6, x: gx + gw - 4, y: TOP + RH * 9 - 4, fill: 'accent/lake', name: 'Fill handle' });
  cursor(cv, gx + gw - 4, TOP + RH * 8 + 12, 'Astro', 'Astro · writing G9', { trail: [[gx + gw - 4, TOP + RH * 6 + 12], [gx + gw - 4, TOP + RH * 7 + 12]] });
  const cx = colX(3), cw = SHEET_COLS[3][1];
  selBox(cv, cx, TOP + RH * 14, cw, RH, 'Sara', { r: 0, sw: 2, fill: false });
  cursor(cv, cx + 56, TOP + RH * 16 + 6, 'Sara', 'Sara');
  const tip = F(cv, { name: 'Formula hover', w: 40, h: 24, x: cx, y: TOP + RH * 13 + 1, W: 'hug', dir: 'h', ai: 'center', g: 0, p: [0, 8], r: 6, fill: 'ink' });
  T(tip, '=SUMIFS(', 'Mono', { c: 'text/inverse' }); T(tip, 'C$2:C$13', 'Mono', { c: '#8DB9FF' }); T(tip, ', ', 'Mono', { c: 'text/inverse' }); T(tip, '$A$2:$A$13', 'Mono', { c: '#FBBF24' }); T(tip, ', "Surabaya")', 'Mono', { c: 'text/inverse' });
  const th = F(cv, { name: 'Comment thread', w: 236, h: 100, x: 638, y: TOP + RH * 10 + 12, H: 'hug', dir: 'v', g: 8, p: 12, r: 10, fill: 'bg/surface', stroke: 'border/default', effects: [{ type: 'dropShadow', color: '#18181B1A', offset: [0, 8], radius: 24 }] });
  const th1 = row(th, { g: 6, ai: 'center' }); U(th1, 'Avatar', { Size: '20', Tone: 'Rose', Initials: 'SM' }); T(th1, 'Sara M.', 'Caption/Medium'); T(th1, 'on C15 · 6 min', 'Caption', { c: 'text/muted', W: 'fill' }); iconBtn(th1, 'check', 'Ghost', 'sm');
  T(th, '@Astro are both Surabaya stores under target? Check against column H.', 'Body', { W: 'fill' });
  const th2 = row(th, { g: 6, ai: 'center' }); astroAvatar(th2, 20); T(th2, 'Astro', 'Caption/Medium'); T(th2, 'just now', 'Caption', { c: 'text/muted' });
  T(th, 'Yes. Tunjungan Plaza is 2.0 points under and Galaxy Mall 4.0. I am marking both as Below in column I.', 'Body', { W: 'fill' });
  const rp = F(th, { name: 'Reply', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [0, 8], r: 7, stroke: 'border/default' }); T(rp, 'Reply', 'Body', { c: 'text/disabled' });
  const st = F(panel, { name: 'Sheet tabs', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 8], stroke: 'border/default', strokeSides: [1, 0, 0, 0], fill: 'bg/subtle' });
  iconBtn(st, 'plus', 'Ghost', 'sm');
  for (const [n, on] of [['Q4 by store', true], ['Targets', false], ['Refunds', false]]) {
    const t = F(st, { name: n, w: 40, h: 24, W: 'hug', dir: 'h', ai: 'center', p: [0, 10], r: 6, fill: on ? 'bg/surface' : null, stroke: on ? 'border/default' : null }); T(t, n, on ? 'Caption/Medium' : 'Caption', { c: on ? 'text/primary' : 'text/secondary' });
  }
  spacer(st); T(st, 'G2:G9 · Average 30.9% · Count 8', 'Caption', { c: 'text/muted', tnum: true });
  reviewBar(panel, 2, { note: 'Margin % in G2:G9 and Status in I2:I8.' });
}

// ---------------- AR3 doc ----------------
/** Paragraph built from word runs, so insertions and deletions sit inline. runs: [text, kind] kind: '', 'ins', 'del' */
function para(parent, runs, o = {}) {
  const style = o.style || 'Body/Prose';
  const p = F(parent, { name: o.name || 'Paragraph', w: o.w || 520, h: 20, H: 'hug', dir: 'h', wrap: true, g: { 'Body/Prose': 3.6, Body: 3.3, Caption: 3 }[style] || 3.3 });
  set(p, { crossGap: 0 });
  for (const [text, kind] of runs) {
    for (const word of text.split(' ')) {
      if (!word) continue;
      const t = T(p, word, style, { c: kind === 'ins' ? 'accent/lake-strong' : kind === 'del' ? 'status/danger' : (o.c || 'text/primary') });
      if (kind === 'ins') set(t, { textDecoration: 'underline' });
      if (kind === 'del') set(t, { textDecoration: 'strikethrough' });
    }
  }
  return p;
}
function docPage(cv, o = {}) {
  const pg = F(cv, { name: 'Page', w: 600, h: 900, x: o.x ?? 24, y: 20, fill: 'bg/surface', stroke: 'border/default', r: 4, dir: 'v', g: 12, p: [36, 44] });
  T(pg, 'Refunds memo: Surabaya, November', 'Title/Document');
  T(pg, 'For FINANCE and SUPPORT leads · Draft · 28 Nov 2026', 'Caption', { c: 'text/muted' });
  T(pg, 'Summary', 'Title/Section');
  para(pg, o.final ? [['Refunds in Surabaya rose 18% week over week in the last two weeks of November, driven by late deliveries from one supplier, PT Sinar Logistik. Damaged goods stayed flat at 2.1% of orders.', '']] : [
    ['Refunds in Surabaya rose ', ''], ['sharply ', 'del'], ['18% week over week ', 'ins'], ['in the last two weeks of November, ', ''],
    ...(o.acc2 ? [['driven by late deliveries from one supplier, PT Sinar Logistik. Damaged goods stayed flat at 2.1% of orders.', '']] : [['mostly because of damaged goods. ', 'del'], ['driven by late deliveries from one supplier, PT Sinar Logistik. Damaged goods stayed flat at 2.1% of orders.', 'ins']]),
  ], { w: 512, name: 'Summary paragraph' });
  para(pg, [['Refund value reached Rp 412 million, 6.3% of East Java revenue. Tunjungan Plaza and Galaxy Mall account for 71% of it, and most refunds were filed on Mondays after weekend deliveries.', '']], { w: 512 });
  const ch = F(pg, { name: 'Chart block', w: 512, h: 150, dir: 'v', g: 6, p: 10, r: 6, stroke: o.final ? 'border/default' : 'accent/lake', dashes: o.final ? undefined : [4, 3], fill: o.final ? null : '#1A66CC08' });
  const chh = row(ch, { g: 6, ai: 'center' }); T(chh, 'Refunds per week, Surabaya', 'Caption/Medium'); spacer(chh);
  if (!o.final) { const tg = F(chh, { name: 'Inserted', w: 40, h: 18, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 5, fill: 'accent/lake-subtle' }); I(tg, 'sparkle', 'accent/lake', 10); T(tg, 'Inserted by Astro', 'Caption', { c: 'accent/lake-strong' }); }
  K.barChart(ch, [212, 230, 219, 241, 236, 288, 341], { w: 490, h: 92, labels: ['Oct 13', 'Oct 20', 'Oct 27', 'Nov 3', 'Nov 10', 'Nov 17', 'Nov 24'], highlight: 6, bw: 30 });
  T(pg, 'What we recommend', 'Title/Section');
  for (const li of ['Hold the PT Sinar Logistik contract review on 5 December and ask for a 48-hour delivery SLA.', 'Let Surabaya stores offer store credit first for late orders. In Bandung this kept 64% of refund value.', 'Track refunds per store weekly in the Q4 store P&L sheet.']) {
    const r = row(pg, { g: 8, ai: 'min', W: 'fixed', w: 512 }); T(r, '•', 'Body/Prose', { c: 'text/muted' }); para(r, [[li, '']], { w: 496 });
  }
  return pg;
}
export function arDoc() {
  const { panel } = artScreen('AR3 Artifact · Doc, tracked changes', {
    thread: 'Why did refunds rise in Surabaya?', ctx: 'Summary paragraph', chat: [
      { user: 'Rewrite the summary with the real numbers and add the weekly chart.' },
      { trace: 'Queried sales_db.returns · 1,284 rows', time: '6 s' },
      { astro: 'The memo says damaged goods. The data says late deliveries from one supplier. I am rewriting the summary as suggestions so you can check each change.' },
      { trace: 'Suggesting edits in Summary', time: '9 s', live: true },
      { art: ['file-text', 'slate', 'Refunds memo: Surabaya', 'Doc · v7 · 3 suggestions'], open: true },
    ] });
  artHead(panel, { icon: 'file-text', tone: 'slate', title: 'Refunds memo: Surabaya', meta: 'Doc · Saved 2 s ago', version: 'v8 · 3 changes by Astro', people: [['DF', 'Lake']] });
  editingBar(panel, 'Rewriting Summary · sentence 1', '2 of 3 changes');
  toolbar(panel, [['undo-2', 'redo-2'], ['@Normal text'], ['bold', 'italic', 'underline', 'strikethrough', 'highlighter'], ['list', 'list-ordered', 'quote'], ['link', 'table', 'chart-column', 'image']], (t) => { suggestingChip(t); iconBtn(t, 'message-square', 'Ghost', 'sm'); });
  const cv = F(panel, { name: 'Doc canvas', w: 880, h: 600, W: 'fill', H: 'fill', fill: 'bg/muted', clipC: true });
  docPage(cv);
  CARET.push(cv);
  const mg = F(cv, { name: 'Margin', w: 228, h: 300, x: 638, y: 100, H: 'hug', dir: 'v', g: 8 });
  const sug = (title, body, o = {}) => {
    const c = F(mg, { name: title, w: 228, h: 80, H: 'hug', dir: 'v', g: 6, p: 10, r: 10, fill: 'bg/surface', stroke: o.active ? 'accent/lake' : 'border/default', effects: o.active ? [{ type: 'dropShadow', color: '#18181B14', offset: [0, 4], radius: 12 }] : undefined });
    const h = row(c, { g: 6, ai: 'center' }); astroAvatar(h, 16); T(h, title, 'Caption/Medium', { W: 'fill' }); T(h, o.time || 'now', 'Caption', { c: 'text/muted' });
    para(c, body, { w: 208, style: 'Caption' });
    if (o.why) T(c, o.why, 'Caption', { c: 'text/muted', W: 'fill' });
    const a = row(c, { g: 6 }); btn(a, ['Accept', 'Secondary', 'check', 'sm']); btn(a, ['Reject', 'Ghost', 'x', 'sm']);
  };
  sug('Replace', [['sharply', 'del'], [' → ', ''], ['18% week over week', 'ins']], { active: true, why: 'From refunds per week, Nov 17 → Nov 24.' });
  sug('Replace', [['mostly because of damaged goods', 'del'], [' → ', ''], ['late deliveries from PT Sinar Logistik', 'ins']], { why: '62% of refunds cite late delivery. Source: sales_db.returns.', time: '4 s' });
  sug('Insert chart', [['Refunds per week, Surabaya', 'ins']], { why: 'Live from sales_db.returns. Refreshes when the doc opens.', time: '9 s' });
  reviewBar(panel, 3, { note: 'Suggestions are visible to everyone with access.' });
}
// Caret positions are set after the first render check.
const CARET = [];
function placeCarets() { for (const cv of CARET.splice(0)) caret(cv, CARET_X, CARET_Y, 20, 'Astro', 'Astro'); }
const CARET_X = 24 + 44 + 437, CARET_Y = 20 + 36 + 28 + 12 + 14 + 12 + 18 + 12 + 63;

// ---------------- AR4 slides ----------------
export function arSlides() {
  const { panel } = artScreen('AR4 Artifact · Slides, Astro moving a chart', {
    thread: 'Q4 board pack, revenue slides', ctx: 'Slide 3 · chart', chat: [
      { user: 'Slide 3 feels crowded. Put the chart on the right and the number on the left.' },
      { trace: 'Planned layout: Two columns', time: '2 s' },
      { astro: 'Switching slide 3 to Two columns and moving the chart to the right column. The headline number stays on the left.' },
      { trace: 'Moving chart on slide 3', time: '3 s', live: true },
      { art: ['presentation', 'amber', 'Q4 board pack', 'Slides · v21 · 12 slides'], open: true },
    ] });
  artHead(panel, { icon: 'presentation', tone: 'amber', title: 'Q4 board pack', meta: 'Slides · 16:9 · Saved 1 s ago', version: 'v21 · 1 change by Astro' });
  editingBar(panel, 'Moving “Revenue by city” chart to the right column', 'Slide 3');
  toolbar(panel, [['undo-2', 'redo-2'], ['@Two columns'], ['type', 'image-plus', 'shapes', 'chart-column', 'table'], ['bring-to-front', 'send-to-back', 'group']], (t) => { btn(t, ['Present', 'Secondary', 'play', 'sm']); });
  const area = F(panel, { name: 'Slides area', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  const rail = F(area, { name: 'Slide rail', w: 132, h: 100, H: 'fill', dir: 'v', g: 10, p: [12, 12], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 1, 0, 0], clipC: true });
  ['Q4 2026 results', 'Highlights', 'Java drove growth', 'Margin by store', 'Refunds', 'Next quarter'].forEach((t, i) => {
    const r = row(rail, { g: 6, ai: 'min' }); T(r, String(i + 1), 'Caption', { c: i === 2 ? 'accent/lake' : 'text/muted', w: 10 });
    const th = F(r, { name: t, w: 92, h: 52, r: 4, fill: 'bg/surface', stroke: i === 2 ? 'accent/lake' : 'border/default', sw: i === 2 ? 2 : 1, clipC: true });
    R(th, { w: 50, h: 4, r: 2, x: 7, y: 8, fill: 'text/secondary' });
    if (i === 2) { R(th, { w: 24, h: 10, r: 2, x: 7, y: 20, fill: 'bg/emphasis' }); [14, 22, 18, 28].forEach((h, k) => R(th, { w: 6, h, r: 1, x: 50 + k * 9, y: 44 - h, fill: 'chart/1' })); const a = astroAvatar(th, 12); set(a, { x: 74, y: 4 }); }
    else [40, 60, 34].forEach((w, k) => R(th, { w, h: 3, r: 1, x: 7, y: 18 + k * 7, fill: 'bg/emphasis' }));
  });
  const stage = F(area, { name: 'Stage', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', fill: 'bg/muted' });
  const cv = F(stage, { name: 'Slide canvas', w: 560, h: 420, W: 'fill', H: 'fill', clipC: true });
  const SX = 14, SY = 30, SW = 524, SH = 295;
  const sl = F(cv, { name: 'Slide 3', w: SW, h: SH, x: SX, y: SY, fill: 'bg/surface', r: 4, effects: [{ type: 'dropShadow', color: '#18181B14', offset: [0, 2], radius: 8 }] });
  T(sl, 'Java drove Q4 growth', 'Title/Document', { x: 28, y: 26 });
  T(sl, 'Revenue by city, Q4 2026 vs Q4 2025', 'Caption', { c: 'text/muted', x: 28, y: 56 });
  T(sl, 'Rp 52.4 bn', 'Title/Document', { x: 28, y: 104 }); T(sl, 'Q4 revenue, +18% year on year', 'Caption', { c: 'text/secondary', x: 28, y: 132 });
  T(sl, 'Jakarta 37% · Surabaya 17%', 'Caption', { c: 'text/muted', x: 28, y: 150 });
  R(sl, { w: 1, h: SH, x: 270, y: 0, fill: '#E11D74', name: 'Guide' }); R(sl, { w: SW, h: 1, x: 0, y: 92, fill: '#E11D74', name: 'Guide' });
  R(sl, { w: 232, h: 172, x: 272, y: 92, r: 3, stroke: 'accent/lake', sw: 1.5, dashes: [5, 4], name: 'Target position' });
  T(sl, 'Snaps to the right column', 'Caption', { c: 'accent/lake', x: 272, y: 270 });
  const cx = 196, cy = 100;
  const chart = F(sl, { name: 'Chart · moving', w: 232, h: 172, x: cx, y: cy, fill: 'bg/surface', dir: 'v', g: 6, p: 10, opacity: 0.94 });
  T(chart, 'Revenue by city, Rp bn', 'Caption/Medium');
  K.barChart(chart, [19.6, 8.8, 5.6, 2.9, 3.5, 2.2], { w: 210, h: 104, labels: ['JKT', 'SBY', 'BDG', 'MDN', 'DPS', 'MKS'], bw: 22, highlight: 0 });
  selBox(sl, cx, cy, 232, 172, 'Astro', { fill: false, sw: 1.5, r: 0 });
  for (const [hx, hy] of [[0, 0], [232, 0], [0, 172], [232, 172], [116, 0], [116, 172], [0, 86], [232, 86]]) R(sl, { w: 7, h: 7, x: cx + hx - 3.5, y: cy + hy - 3.5, fill: 'bg/surface', stroke: 'accent/lake', name: 'Handle' });
  cursor(cv, SX + cx + 120, SY + cy + 70, 'Astro', 'Astro · moving chart', { trail: [[SX + 60 + 120, SY + cy + 74], [SX + 124 + 120, SY + cy + 71].map((v, i) => i ? v : v - 34)] });
  const nt = F(stage, { name: 'Speaker notes', w: 100, h: 74, W: 'fill', dir: 'v', g: 4, p: [8, 14], fill: 'bg/surface', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  T(nt, 'Speaker notes', 'Caption', { c: 'text/muted' });
  T(nt, 'Lead with the number. Jakarta alone added Rp 3.1 bn. Surabaya grew despite the refund spike in late November.', 'Body', { W: 'fill', c: 'text/secondary' });
  const pr = F(area, { name: 'Properties', w: 196, h: 100, H: 'fill', dir: 'v', g: 12, p: [12, 12], stroke: 'border/default', strokeSides: [0, 0, 0, 1], clipC: true });
  T(pr, 'Layout', 'Caption/Medium');
  const lg = F(pr, { name: 'Layouts', w: 172, h: 80, H: 'hug', dir: 'h', wrap: true, g: 6 });
  ['Title', 'Two columns', 'Big number', 'Chart'].forEach((n, i) => {
    const c = F(lg, { name: n, w: 83, h: 56, dir: 'v', g: 3, p: 5, r: 6, stroke: i === 1 ? 'accent/lake' : 'border/default', sw: i === 1 ? 2 : 1, fill: 'bg/surface' });
    const box = F(c, { name: 'Mini', w: 72, h: 30, fill: 'bg/subtle', r: 3 });
    if (i === 1) { R(box, { w: 30, h: 22, r: 2, x: 4, y: 4, fill: 'bg/emphasis' }); R(box, { w: 30, h: 22, r: 2, x: 38, y: 4, fill: '#1A66CC55' }); }
    else R(box, { w: 50, h: 6, r: 2, x: 4, y: 4, fill: 'bg/emphasis' });
    T(c, n, 'Caption', { c: i === 1 ? 'accent/lake-strong' : 'text/secondary' });
  });
  T(pr, 'Theme', 'Caption/Medium');
  const th = row(pr, { g: 6 });
  for (const [cs, on] of [[['#1A66CC', '#F59E0B'], true], [['#18181B', '#16A34A'], false], [['#0F766E', '#E11D74'], false]]) {
    const s = F(th, { name: 'Theme', w: 50, h: 28, dir: 'h', g: 3, ai: 'center', jc: 'center', r: 6, stroke: on ? 'accent/lake' : 'border/default', sw: on ? 2 : 1 });
    for (const c of cs) R(s, { w: 12, h: 12, r: 6, fill: c });
  }
  T(pr, 'Chart', 'Caption/Medium');
  for (const [k, v] of [['Type', 'Bar'], ['Data', 'v_revenue_daily'], ['Highlight', 'Jakarta'], ['Labels', 'Rp bn, 1 decimal']]) {
    const r = col(pr, { g: 3 }); T(r, k, 'Caption', { c: 'text/muted' });
    const s = F(r, { name: k, w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', p: [0, 8], r: 6, stroke: 'border/default' }); T(s, v, 'Caption', { W: 'fill', trunc: true }); I(s, 'chevron-down', 'text/muted', 11);
  }
  K.btn(pr, ['Refresh data', 'Ghost', 'refresh-cw', 'sm']);
}

// ---------------- AR5 canvas ----------------
export function arCanvas() {
  const { panel } = artScreen('AR5 Artifact · Canvas, Astro rewriting a section', {
    thread: 'Draft pricing test plan', ctx: 'Section · What if', chat: [
      { user: 'Make the explorer show what happens if we cut the discount to 5%.' },
      { trace: 'Ran 3 queries · built 2 views', time: '14 s' },
      { astro: 'Adding a discount slider and rewriting the “What changes” section so it reads from the slider. The numbers stay live on sales_db.' },
      { trace: 'Rewriting section · What changes', time: '6 s', live: true },
      { art: ['layout-template', 'teal', 'Store margin explorer', 'Canvas · v5'], open: true },
    ] });
  artHead(panel, { icon: 'layout-template', tone: 'teal', title: 'Store margin explorer', meta: 'Canvas · runs as each viewer’s role · Saved 4 s ago', version: 'v5 · 1 section' });
  editingBar(panel, 'Rewriting “What changes at 5% discount” from the slider value', 'Section 3 of 3');
  toolbar(panel, [[(t) => segmented(t, [['Preview'], ['Code']], 0)], ['monitor', 'laptop'], ['refresh-cw']], (t) => { T(t, 'Data as of 09:42', 'Caption', { c: 'text/muted' }); btn(t, ['Publish', 'Secondary', 'upload', 'sm']); });
  const cv = F(panel, { name: 'Preview', w: 880, h: 600, W: 'fill', H: 'fill', fill: 'bg/muted', clipC: true });
  const app = F(cv, { name: 'App', w: 820, h: 620, x: 30, y: 18, H: 'hug', fill: 'bg/surface', r: 10, stroke: 'border/default', dir: 'v', g: 14, p: 20 });
  const ah = row(app, { ai: 'center' }); const at = col(ah, { g: 2, W: 'fill' }); T(at, 'Store margin explorer', 'Title/Page'); T(at, 'Q4 2026 · 12 stores · live from sales_db', 'Caption', { c: 'text/muted' });
  segmented(ah, [['All'], ['Jakarta'], ['Surabaya'], ['Bandung']], 0);
  const sl = row(app, { g: 12, ai: 'center' }); T(sl, 'Member discount', 'Body/Medium', { w: 120 });
  const tr = F(sl, { name: 'Slider', w: 420, h: 16 }); R(tr, { w: 420, h: 4, r: 2, x: 0, y: 6, fill: 'bg/emphasis' }); R(tr, { w: 105, h: 4, r: 2, x: 0, y: 6, fill: 'accent/lake' }); R(tr, { type: 'ellipse', w: 16, h: 16, x: 97, y: 0, fill: 'bg/surface', stroke: 'accent/lake', sw: 2 });
  const vv = F(sl, { name: 'Value', w: 50, h: 24, dir: 'h', ai: 'center', jc: 'center', r: 6, stroke: 'border/default' }); T(vv, '5%', 'Figure/Small');
  T(sl, 'today 10%', 'Caption', { c: 'text/muted' });
  const kp = row(app, { g: 10 });
  for (const [k, v, d, tone] of [['Revenue', 'Rp 46.2 bn', '−Rp 0.9 bn', 'status/danger'], ['Gross margin', '31.4%', '+2.6 pts', 'status/success'], ['Members who buy again', '41%', '−3 pts, estimated', 'status/warning']]) {
    const c = K.card(kp, { p: [12, 14], g: 4 }); T(c, k, 'Caption', { c: 'text/muted' }); T(c, v, 'Figure/Large'); T(c, d + ' vs 10%', 'Caption', { c: tone });
  }
  const ch = K.card(app, { p: [12, 14], g: 8, title: 'Gross margin by store', right: (h) => K.legend(h, [['At 5% discount', 'chart/1'], ['Today, 10%', 'chart/7']]) });
  const bars = F(ch, { name: 'Bars', w: 750, h: 110 });
  [33, 31, 37, 35, 36, 33, 30, 31, 31, 32, 36, 31].forEach((v, i) => { const h = v * 2.6, h0 = (v - 2.6) * 2.6; R(bars, { w: 22, h: h0, r: 3, x: i * 62 + 6, y: 104 - h0, fill: 'chart/7' }); R(bars, { w: 22, h, r: 3, x: i * 62 + 30, y: 104 - h, fill: 'chart/1' }); });
  const sec = F(app, { name: 'What changes · rewriting', w: 100, h: 120, W: 'fill', H: 'hug', dir: 'v', g: 8, p: 14, r: 8, stroke: 'accent/lake', dashes: [5, 4], fill: '#1A66CC08' });
  const sh = row(sec, { g: 6, ai: 'center' }); T(sh, 'What changes at 5% discount', 'Title/Section'); spacer(sh);
  const tg = F(sh, { name: 'Rewriting', w: 40, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 5, fill: 'accent/lake' }); I(tg, 'sparkle', 'text/inverse', 10); T(tg, 'Astro is rewriting this section', 'Caption/Medium', { c: 'text/inverse' });
  para(sec, [['Cutting the member discount from 10% to 5% lifts gross margin by 2.6 points, ', ''], ['mostly in Jakarta, where 58% of orders already pay full price. ', 'ins']], { w: 740, style: 'Body/Prose' });
  const sk = col(sec, { g: 6 }); [700, 520].forEach((w) => R(sk, { w, h: 8, r: 4, fill: '#1A66CC1F', name: 'Writing' }));
  CANVAS_CUR.push(cv);
  const note = F(panel, { name: 'Canvas footer', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 14], stroke: 'border/default', strokeSides: [1, 0, 0, 0], fill: 'bg/subtle' });
  I(note, 'shield-check', 'status/success', 12); T(note, 'Every viewer sees only the rows their own role can read.', 'Caption', { c: 'text/secondary', W: 'fill' }); T(note, '3 views · 1 slider · 412 lines', 'Caption', { c: 'text/muted' });
}
const CANVAS_CUR = [];
const CANVAS_XY = [540, 548];
function placeCanvasCursor() { for (const cv of CANVAS_CUR.splice(0)) cursor(cv, CANVAS_XY[0], CANVAS_XY[1], 'Astro', 'Astro · writing', { trail: [[CANVAS_XY[0] - 200, CANVAS_XY[1] - 14], [CANVAS_XY[0] - 100, CANVAS_XY[1] - 6]] }); }


// ---------------- AR5b canvas · Code tab ----------------
const JS_KW = /^(import|from|export|default|function|const|return)$/;
/** Code lines with light JS/TSX colouring. hl: { from, to } lines (1-based) Astro is changing. */
function jsCode(parent, lines, o = {}) {
  const f = F(parent, { name: 'Code', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 0, p: [10, 0], clipC: true });
  lines.forEach((line, i) => {
    const n = i + 1, on = o.hl && n >= o.hl.from && n <= o.hl.to;
    const r = F(f, { name: `L${n}`, w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', fill: on ? 'accent/lake-subtle' : null });
    R(r, { w: 2, h: 20, fill: on ? 'accent/lake' : '#00000000', name: 'Change bar' });
    T(r, String(n), 'Mono', { c: on ? 'accent/lake' : 'text/disabled', w: 30, align: 'right' }); F(r, { name: 'gutter', w: 14, h: 4 });
    const t = T(r, line || ' ', 'Mono', { c: 'text/primary', name: 'code' });
    const re = /(\/\/.*$|'[^']*'|`[^`]*`|<\/?[A-Z][A-Za-z]*|\b\d+\b|\b[A-Za-z_]+\b)/g; let m;
    while ((m = re.exec(line))) {
      const p = m[0];
      const c = p.startsWith('//') ? 'code/comment' : p.startsWith("'") || p.startsWith('`') ? 'code/string' : p.startsWith('<') ? 'accent/lake' : /^\d+$/.test(p) ? 'code/number' : JS_KW.test(p) ? 'code/keyword' : null;
      if (c) cmd('text.style', { id: ref(t), start: m.index, end: m.index + p.length, textFills: [hex(c)] });
    }
    if (on && n === o.hl.from + 1) {
      const tag = F(r, { name: 'Astro editing', w: 40, h: 18, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 5, fill: 'accent/lake', x: o.tagX || 470, y: 1, absolute: true });
      I(tag, 'sparkle', 'text/inverse', 10); T(tag, 'Astro · editing lines ' + o.hl.from + '–' + o.hl.to, 'Caption/Medium', { c: 'text/inverse' });
    }
  });
  return f;
}
export function arCanvasCode() {
  const { panel } = artScreen('AR5b Artifact · Canvas, Code tab', {
    thread: 'Draft pricing test plan', ctx: 'Canvas · App.tsx', chat: [
      { user: 'Show me how the slider feeds the numbers. I want to check the query before we share it.' },
      { trace: 'Read 3 files', time: '2 s' },
      { astro: 'The slider sets the discount parameter. Both queries read it from the sales_analytics semantic view, so the numbers stay live and each viewer sees only their own rows. I’m wiring the “What changes” section to the same value now.' },
      { trace: 'Editing App.tsx · lines 19–21', time: '4 s', live: true },
      { art: ['layout-template', 'teal', 'Store margin explorer', 'Canvas · v5'], open: true },
    ] });
  artHead(panel, { icon: 'layout-template', tone: 'teal', title: 'Store margin explorer', meta: 'Canvas · runs as each viewer’s role · Saved 4 s ago', version: 'v5 · 1 section' });
  editingBar(panel, 'Wiring “What changes” to the discount slider', 'App.tsx · 19–21');
  toolbar(panel, [[(t) => segmented(t, [['Preview'], ['Code']], 1)], ['undo-2', 'redo-2'], ['search']], (t) => { T(t, 'Edits run in a sandbox · no infrastructure access', 'Caption', { c: 'text/muted' }); btn(t, ['Run preview', 'Secondary', 'play', 'sm']); btn(t, ['Publish', 'Secondary', 'upload', 'sm']); });
  const body = F(panel, { name: 'Code body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', g: 0 });
  // file tree
  const ft = F(body, { name: 'Files', w: 196, h: 100, H: 'fill', dir: 'v', g: 6, p: [10, 8], stroke: 'border/default', strokeSides: [0, 1, 0, 0], fill: 'bg/subtle' });
  const fh = row(ft, { ai: 'center', p: [0, 4] }); T(fh, 'Files', 'Caption/Medium', { c: 'text/muted' }); spacer(fh); iconBtn(fh, 'plus', 'Ghost', 'sm');
  K.tree(ft, [
    [0, 'file-code', 'App.tsx', { leaf: true, active: true, ic: 'accent/lake', right: 'edited' }],
    [0, 'folder-open', 'queries', { open: true }],
    [1, 'file-code', 'kpis.sql', { leaf: true }],
    [1, 'file-code', 'margin_by_store.sql', { leaf: true }],
    [0, 'folder-open', 'components', { open: true }],
    [1, 'file-code', 'DiscountSlider.tsx', { leaf: true }],
    [0, 'file-braces', 'canvas.json', { leaf: true }],
  ]);
  spacer(ft);
  const dc = K.card(ft, { p: [10, 10], g: 4 }); T(dc, 'Data', 'Caption/Medium', { c: 'text/muted' });
  T(dc, 'sales_analytics', 'Mono', { c: 'text/primary' }); T(dc, 'Semantic view · 2 queries', 'Caption', { c: 'text/muted' });
  const rr = row(dc, { g: 4, ai: 'center' }); I(rr, 'shield-check', 'status/success', 12); T(rr, 'Runs as the viewer', 'Caption', { c: 'text/secondary' });
  // editor
  const ed = F(body, { name: 'Editor', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 0, clipC: true });
  const tabsRow = F(ed, { name: 'Editor tabs', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'max', p: [0, 6], stroke: 'border/default', strokeSides: [0, 0, 1, 0], fill: 'bg/subtle' });
  U(tabsRow, 'Editor tab', { State: 'Active', Label: 'App.tsx', Icon: 'file-code', Unsaved: true, 'Show menu': false, 'Show close': false }); U(tabsRow, 'Editor tab', { State: 'Default', Label: 'margin_by_store.sql', Icon: 'file-code', Unsaved: false, 'Show menu': false, 'Show close': true });
  jsCode(ed, [
    "import { Page, Segmented, Slider, Metric, BarChart, Section } from '@lakespace/canvas';",
    "import { useQuery, useParam } from '@lakespace/canvas/data';",
    '',
    '// Every query runs as the person viewing the canvas, under their active role.',
    'export default function StoreMarginExplorer() {',
    "  const city = useParam('city', 'All');",
    "  const discount = useParam('discount', 5); // percent, 0 to 15",
    '',
    "  const kpis = useQuery('kpis', { city, discount });",
    "  const stores = useQuery('margin_by_store', { city, discount });",
    '',
    '  return (',
    "    <Page title='Store margin explorer' subtitle='Q4 2026 · 12 stores · live from sales_db'>",
    "      <Segmented param='city' options={['All', 'Jakarta', 'Surabaya', 'Bandung']} />",
    "      <Slider param='discount' label='Member discount' min={0} max={15} unit='%' />",
    "      <Metric label='Revenue' value={kpis.revenue} delta={kpis.revenue_delta} />",
    "      <Metric label='Gross margin' value={kpis.margin} delta={kpis.margin_delta} />",
    "      <BarChart title='Gross margin by store' data={stores} x='store' y='margin' />",
    '      <Section title={`What changes at ${discount}% discount`} source={kpis}>',
    "        {kpis.narrative}",
    '      </Section>',
    '    </Page>',
    '  );',
    '}',
  ], { hl: { from: 19, to: 21 }, tagX: 300 });
  const st = F(ed, { name: 'Status', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 12], stroke: 'border/default', strokeSides: [1, 0, 0, 0], fill: 'bg/subtle' });
  const ok = row(st, { g: 4, ai: 'center' }); I(ok, 'circle-check', 'status/success', 12); T(ok, 'No problems', 'Caption', { c: 'text/secondary' });
  T(st, 'Preview builds in 1.2 s', 'Caption', { c: 'text/muted' }); spacer(st);
  T(st, 'TSX · Ln 20, Col 9', 'Caption', { c: 'text/muted', tnum: true });
}

// ---------------- AR6 whiteboard ----------------
function rough(parent, x, y, w, h, fill, label) {
  V(parent, `M${x + 2} ${y}L${x + w - 1} ${y + 2}L${x + w + 1} ${y + h - 2}L${x - 1} ${y + h + 1}Z`, { fill, stroke: C['text/primary'], sw: 1.4, name: 'Shape' });
  V(parent, `M${x - 2} ${y + 3}L${x + w + 1} ${y - 1}M${x + w - 2} ${y + h + 2}L${x + 3} ${y + h - 1}`, { stroke: C['text/secondary'], sw: 0.8, name: 'Sketch stroke' });
  if (label) T(parent, label, 'Body', { x, y: y + h / 2 - 18, w, align: 'center' });
}
function roughDiamond(parent, cx, cy, w, h, fill, label) {
  V(parent, `M${cx} ${cy - h / 2}L${cx + w / 2 + 2} ${cy + 1}L${cx - 1} ${cy + h / 2 + 1}L${cx - w / 2} ${cy - 1}Z`, { fill, stroke: C['text/primary'], sw: 1.4, name: 'Decision' });
  T(parent, label, 'Body', { x: cx - w / 2 + 10, y: cy - 9, w: w - 20, align: 'center' });
}
function arrow(parent, pts, o = {}) {
  V(parent, pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join(''), { stroke: o.c || C['text/primary'], sw: 1.4, dashes: o.dash, name: 'Arrow' });
  if (o.noHead) return;
  const [a, b] = [pts[pts.length - 2], pts[pts.length - 1]];
  const ang = Math.atan2(b[1] - a[1], b[0] - a[0]), L = 9;
  const p1 = [b[0] - L * Math.cos(ang - 0.45), b[1] - L * Math.sin(ang - 0.45)], p2 = [b[0] - L * Math.cos(ang + 0.45), b[1] - L * Math.sin(ang + 0.45)];
  V(parent, `M${p1[0].toFixed(1)} ${p1[1].toFixed(1)}L${b[0]} ${b[1]}L${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`, { stroke: o.c || C['text/primary'], sw: 1.4, name: 'Head' });
}
function sticky(parent, x, y, text, fill, who) {
  const s = F(parent, { name: 'Sticky note', w: 150, h: 104, x, y, fill, dir: 'v', g: 6, p: 10, effects: [{ type: 'dropShadow', color: '#18181B14', offset: [0, 2], radius: 4 }] });
  T(s, text, 'Body', { W: 'fill' }); spacer(s, 'v'); T(s, who, 'Caption', { c: 'text/muted' });
}
export function arBoard() {
  const { panel } = artScreen('AR6 Artifact · Whiteboard, Astro drawing', {
    thread: 'Supplier delay root cause', ctx: 'Selection · 3 shapes', chat: [
      { user: 'Map how a late delivery turns into a refund. Sara is adding notes from the stores.' },
      { trace: 'Read refund policy · 2 pages', time: '3 s' },
      { astro: 'Drawing the process left to right. I am connecting “Delivery late?” to the store credit path that Bandung already uses.' },
      { trace: 'Drawing arrow · Yes → Offer store credit', time: '1 s', live: true },
      { art: ['pen-tool', 'green', 'Refund process map', 'Whiteboard · v4'], open: true },
    ] });
  artHead(panel, { icon: 'pen-tool', tone: 'green', title: 'Refund process map', meta: 'Whiteboard · Saved now', version: 'v4 · Astro drawing', people: [['DF', 'Lake'], ['SM', 'Rose'], ['JO', 'Green']] });
  editingBar(panel, 'Drawing arrow from “Delivery late?” to “Offer store credit”', '6 of 9 shapes');
  const cv = F(panel, { name: 'Board', w: 880, h: 640, W: 'fill', H: 'fill', fill: 'bg/subtle', clipC: true });
  for (let x = 12; x < 880; x += 32) for (let y = 12; y < 760; y += 32) R(cv, { w: 2, h: 2, r: 1, x, y, fill: 'border/strong', name: 'Dot' });
  const pal = F(cv, { name: 'Tools', w: 40, h: 40, x: 226, y: 14, W: 'hug', dir: 'h', ai: 'center', g: 2, p: 4, r: 10, fill: 'bg/surface', stroke: 'border/default', effects: [{ type: 'dropShadow', color: '#18181B14', offset: [0, 4], radius: 12 }] });
  ['mouse-pointer-2', 'hand', 'square', 'circle', 'diamond', 'arrow-right', 'minus', 'pen-tool', 'type', 'sticky-note', 'image-plus', 'eraser'].forEach((ic, i) => {
    const b = F(pal, { name: ic, w: 30, h: 30, dir: 'h', ai: 'center', jc: 'center', r: 7, fill: i === 5 ? 'accent/lake-subtle' : null }); I(b, ic, i === 5 ? 'accent/lake' : 'text/secondary', 15);
  });
  R(pal, { w: 1, h: 18, fill: 'border/default' }); const lk = F(pal, { name: 'Lock', w: 30, h: 30, dir: 'h', ai: 'center', jc: 'center' }); I(lk, 'lock-open', 'text/muted', 14);
  rough(cv, 40, 140, 140, 60, '#EAF1FC', 'Customer asks\nfor a refund');
  rough(cv, 230, 140, 140, 60, '#EAF1FC', 'Store checks\nthe receipt');
  roughDiamond(cv, 500, 170, 160, 96, '#EAF7EF', 'Delivery late?');
  rough(cv, 650, 140, 150, 60, '#FDEEF5', 'Refund to card\nin 3–5 days');
  rough(cv, 430, 330, 150, 60, '#EAF7EF', 'Offer store credit\nplus 10% value');
  rough(cv, 650, 330, 150, 60, '#F1F1F3', 'Escalate to the\narea manager');
  arrow(cv, [[181, 170], [229, 171]]); arrow(cv, [[371, 170], [419, 170]]);
  arrow(cv, [[581, 169], [649, 170]]); T(cv, 'No', 'Caption', { c: 'text/muted', x: 604, y: 150 });
  arrow(cv, [[730, 201], [726, 329]]); T(cv, 'Customer refuses credit', 'Caption', { c: 'text/muted', x: 736, y: 258 });
  selBox(cv, 416, 118, 168, 106, 'Astro', { fill: false, dash: true, sw: 1 });
  arrow(cv, [[500, 219], [501, 250], [503, 276]], { c: C['accent/lake'], noHead: true });
  R(cv, { type: 'ellipse', w: 8, h: 8, x: 499, y: 272, fill: 'accent/lake', name: 'Pen tip' });
  cursor(cv, 504, 278, 'Astro', 'Astro · drawing arrow', { trail: [[499, 228], [501, 252]] });
  T(cv, 'Yes', 'Caption', { c: 'accent/lake-strong', x: 512, y: 240 });
  sticky(cv, 40, 290, 'Surabaya: 3× more refunds on Mondays, after weekend deliveries.', '#FDEFD9', 'Sara · store visit');
  sticky(cv, 210, 290, 'Bandung already offers credit first. 64% of customers accept.', '#E7F6F4', 'Jon');
  sticky(cv, 40, 420, 'PT Sinar Logistik: 41% of East Java orders late in November.', '#FDEFD9', 'Astro · from sales_db');
  selBox(cv, 206, 286, 158, 112, 'Sara', { fill: false, sw: 1.5 });
  cursor(cv, 330, 380, 'Sara', 'Sara');
  cursor(cv, 760, 450, 'Jon', 'Jon');
  const z = F(cv, { name: 'Zoom', w: 40, h: 30, x: 14, y: 590, W: 'hug', dir: 'h', ai: 'center', g: 2, p: [0, 4], r: 8, fill: 'bg/surface', stroke: 'border/default' });
  iconBtn(z, 'minus', 'Ghost', 'sm'); T(z, '100%', 'Caption', { c: 'text/secondary' }); iconBtn(z, 'plus', 'Ghost', 'sm');
  const fl = F(cv, { name: 'History', w: 40, h: 30, x: 760, y: 590, W: 'hug', dir: 'h', ai: 'center', g: 2, p: [0, 4], r: 8, fill: 'bg/surface', stroke: 'border/default' });
  iconBtn(fl, 'undo-2', 'Ghost', 'sm'); iconBtn(fl, 'redo-2', 'Ghost', 'sm');
}

// ---------------- AR7 chart designer ----------------
export function arChart() {
  const { panel } = artScreen('AR7 Artifact · Chart designer, Astro changing colour', {
    thread: 'Compare Jakarta vs Bandung margin', ctx: 'Color shelf', chat: [
      { user: 'Colour the lines by city instead of channel, and only show Java.' },
      { trace: 'Read chart spec · v_revenue_weekly', time: '1 s' },
      { astro: 'Changing Color from Channel to City and adding the filter Island = Java. The preview already shows the result.' },
      { trace: 'Editing encodings · 2 changes', time: '2 s', live: true },
      { art: ['chart-line', 'lake', 'Weekly revenue by city', 'Chart · v3'], open: true },
    ] });
  artHead(panel, { icon: 'chart-line', tone: 'lake', title: 'Weekly revenue by city', meta: 'Chart · sales_db.v_revenue_weekly · Saved 8 s ago', version: 'v3 · 2 changes by Astro', people: [['DF', 'Lake']] });
  editingBar(panel, 'Setting Color to City and filtering Island = Java', '2 of 2');
  const body = F(panel, { name: 'Designer', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  const fields = F(body, { name: 'Fields', w: 188, h: 100, H: 'fill', dir: 'v', g: 4, p: [12, 10], stroke: 'border/default', strokeSides: [0, 1, 0, 0], fill: 'bg/subtle' });
  set(U(fields, 'Search field', { Placeholder: 'Search fields' }), { sizingH: 'fill' });
  const fld = (name, kind) => { const r = F(fields, { name, w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6], r: 6 }); I(r, 'grip-vertical', 'text/disabled', 12); T(r, kind === 'm' ? '#' : 'Aa', 'Mono', { c: kind === 'm' ? 'status/success' : 'accent/lake', w: 16 }); T(r, name, 'Body', { W: 'fill' }); };
  T(fields, 'Dimensions', 'Caption', { c: 'text/muted' });
  for (const n of ['Week', 'City', 'Island', 'Channel', 'Store']) fld(n, 'd');
  T(fields, 'Measures', 'Caption', { c: 'text/muted' });
  for (const n of ['Revenue', 'Gross margin %', 'Orders', 'Refunds']) fld(n, 'm');
  const fx = F(fields, { name: 'New calculation', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 6], r: 6, stroke: 'border/default', dashes: [3, 3] }); I(fx, 'square-function', 'text/muted', 13); T(fx, 'New calculation', 'Caption', { c: 'text/secondary' });
  const main = F(body, { name: 'Main', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 12, p: [12, 16] });
  const mk = row(main, { g: 8, ai: 'center' }); T(mk, 'Mark', 'Caption', { c: 'text/muted', w: 46 });
  const mt = F(mk, { name: 'Mark type', w: 40, h: 28, W: 'hug', dir: 'h', g: 2, p: 2, r: 7, fill: 'bg/muted' });
  ['chart-column', 'chart-line', 'chart-area', 'chart-scatter', 'chart-pie', 'table'].forEach((ic, i) => { const b = F(mt, { name: ic, w: 28, h: 24, dir: 'h', ai: 'center', jc: 'center', r: 6, fill: i === 1 ? 'bg/surface' : null }); I(b, ic, i === 1 ? 'text/primary' : 'text/muted', 14); });
  spacer(mk); btn(mk, ['Add to Dataviz', 'Secondary', 'layout-dashboard', 'sm']);
  const shelfBox = F(main, { name: 'Shelves', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 6 });
  const shelf = (label, chips, o = {}) => {
    const r = F(shelfBox, { name: label, w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], r: 8, stroke: o.active ? 'accent/lake' : 'border/default', fill: o.active ? '#1A66CC08' : 'bg/surface' });
    T(r, label, 'Caption', { c: 'text/muted', w: 40 });
    for (const [t, kind] of chips) {
      const c = F(r, { name: t, w: 40, h: 22, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 8], r: 6, fill: kind === 'm' ? 'status/success-bg' : kind === 'del' ? 'status/danger-bg' : kind === 'ins' ? 'accent/lake' : 'accent/lake-subtle' });
      if (kind === 'ins') I(c, 'sparkle', 'text/inverse', 10);
      const tt = T(c, t, 'Caption/Medium', { c: kind === 'm' ? 'status/success' : kind === 'del' ? 'status/danger' : kind === 'ins' ? 'text/inverse' : 'accent/lake-strong' });
      if (kind === 'del') set(tt, { textDecoration: 'strikethrough' });
    }
    if (!chips.length) T(r, 'Drop a field here', 'Caption', { c: 'text/disabled' });
    if (o.pending) { spacer(r); btn(r, ['Accept', 'Secondary', 'check', 'sm']); iconBtn(r, 'x', 'Ghost', 'sm'); }
    return r;
  };
  shelf('X', [['Week', 'd']]); shelf('Y', [['SUM(Revenue)', 'm']]);
  shelf('Color', [['Channel', 'del'], ['City', 'ins']], { active: true, pending: true });
  shelf('Size', []); shelf('Filter', [['Year = 2026', 'd'], ['Island = Java', 'ins']], { pending: true });
  const pv = K.card(main, { p: [12, 14], g: 8, title: 'Weekly revenue, Rp bn', desc: 'Preview includes Astro’s pending changes', right: (h) => K.legend(h, [['Jakarta', 'chart/1'], ['Surabaya', 'chart/2'], ['Bandung', 'chart/3'], ['Semarang', 'chart/4']]) });
  K.lineChart(pv, [
    { data: [1.42, 1.48, 1.45, 1.55, 1.6, 1.58, 1.66, 1.71, 1.69, 1.78, 1.84, 1.9], color: C['chart/1'] },
    { data: [0.62, 0.64, 0.66, 0.63, 0.69, 0.7, 0.71, 0.74, 0.73, 0.76, 0.72, 0.68], color: C['chart/2'] },
    { data: [0.41, 0.43, 0.42, 0.45, 0.47, 0.46, 0.49, 0.5, 0.52, 0.51, 0.54, 0.56], color: C['chart/3'] },
    { data: [0.28, 0.29, 0.3, 0.29, 0.31, 0.32, 0.31, 0.33, 0.34, 0.33, 0.35, 0.36], color: C['chart/4'] },
  ], { w: 620, h: 230, labels: ['Sep 1', 'Sep 29', 'Oct 27', 'Nov 24'] });
  CHART_CUR.push(panel);
  reviewBar(panel, 2);
}
const CHART_CUR = [];
const CHART_XY = [392, 226];
function placeChartCursor() { for (const p of CHART_CUR.splice(0)) cursor(p, CHART_XY[0], CHART_XY[1], 'Astro', 'Astro · Color = City', { trail: [[CHART_XY[0] - 70, CHART_XY[1] + 70], [CHART_XY[0] - 36, CHART_XY[1] + 34]] }); }

// ---------------- AR8 review and history ----------------
export function arReview() {
  const { panel } = artScreen('AR8 Artifact · Review Astro’s changes', {
    thread: 'Why did refunds rise in Surabaya?', ctx: 'Refunds memo', chat: [
      { user: 'Rewrite the summary with the real numbers and add the weekly chart.' },
      { trace: 'Worked through the request · 6 steps', time: '31 s' },
      { astro: 'Done. 3 changes in the memo: two text replacements and one live chart. Review them on the right. Nothing is in the shared version yet.' },
      { art: ['file-text', 'slate', 'Refunds memo: Surabaya', 'Doc · v8 · 3 to review'], open: true },
    ] });
  artHead(panel, { icon: 'file-text', tone: 'slate', title: 'Refunds memo: Surabaya', meta: 'Doc · Saved', version: 'v8 · 3 changes by Astro', people: [['DF', 'Lake']] });
  const done = F(panel, { name: 'Astro finished', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 14], fill: 'status/success-bg', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  I(done, 'circle-check', 'status/success', 14); T(done, 'Astro finished', 'Body/Medium', { c: 'status/success' }); T(done, '3 changes in 31 s · 2 replacements, 1 chart', 'Body', { c: 'text/secondary', W: 'fill' });
  btn(done, ['Undo all', 'Ghost', 'rotate-ccw', 'sm']);
  const area = F(panel, { name: 'Area', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  const cv = F(area, { name: 'Doc canvas', w: 540, h: 600, W: 'fill', H: 'fill', fill: 'bg/muted', clipC: true });
  docPage(cv, { x: -30, acc2: true });
  const dr = F(area, { name: 'Review drawer', w: 340, h: 100, H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [0, 0, 0, 1], fill: 'bg/surface' });
  const dh = F(dr, { name: 'Head', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 14] });
  T(dh, 'Review changes', 'Title/Section', { W: 'fill' }); iconBtn(dh, 'x', 'Ghost', 'sm');
  K.tabs(dr, [['Changes', 3], 'History'], 0, null, { p: [0, 14] });
  const list = F(dr, { name: 'List', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 10, p: 14, clipC: true });
  const change = (n, where, runs, why, st) => {
    const c = F(list, { name: `Change ${n}`, w: 100, h: 80, W: 'fill', H: 'hug', dir: 'v', g: 6, p: 12, r: 10, stroke: n === 1 ? 'accent/lake' : 'border/default', fill: st === 'accepted' ? 'bg/subtle' : 'bg/surface' });
    const h = row(c, { g: 6, ai: 'center' }); T(h, `${n}`, 'Caption/Medium', { c: 'text/muted' }); T(h, where, 'Caption/Medium', { W: 'fill' });
    if (st === 'accepted') U(h, 'Badge', { Tone: 'Success', Label: 'Accepted' });
    para(c, runs, { w: 288, style: 'Body' });
    T(c, why, 'Caption', { c: 'text/muted', W: 'fill' });
    if (st !== 'accepted') { const a = row(c, { g: 6, ai: 'center' }); btn(a, ['Accept', 'Secondary', 'check', 'sm']); btn(a, ['Reject', 'Ghost', 'x', 'sm']); spacer(a); T(a, 'Show in doc', 'Caption', { c: 'accent/lake' }); }
  };
  change(1, 'Summary · sentence 1', [['sharply', 'del'], [' ', ''], ['18% week over week', 'ins']], 'Refunds per week went from 288 to 341, Nov 17 to Nov 24.', 'pending');
  change(2, 'Summary · sentence 1', [['mostly because of damaged goods.', 'del'], [' ', ''], ['driven by late deliveries from one supplier, PT Sinar Logistik.', 'ins']], '62% of refunds cite late delivery. sales_db.returns, 1,284 rows.', 'accepted');
  change(3, 'After paragraph 2', [['Chart: Refunds per week, Surabaya', 'ins']], 'Live chart. Viewers see only the rows their role can read.', 'pending');
  const ft = F(dr, { name: 'Footer', w: 100, h: 48, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 14], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  T(ft, '1 of 3 accepted', 'Caption', { c: 'text/muted', W: 'fill' }); btn(ft, ['Reject rest', 'Ghost', null, 'sm']); btn(ft, ['Accept rest', 'Primary', 'check', 'sm']);
}
export function arHistory() {
  const { panel } = artScreen('AR8b Artifact · Version history', {
    thread: 'Q4 board pack, revenue slides', ctx: 'Q4 store P&L', chat: [
      { user: 'Show me what the sheet looked like before Astro’s edits.' },
      { astro: 'Opened version history. v11 is the last version before my edits. Restoring it keeps v12 and v13 in the history, so nothing is lost.' },
      { art: ['sheet', 'lake', 'Q4 store P&L, East Java', 'Sheet · viewing v11'], open: true },
    ] });
  artHead(panel, { icon: 'sheet', tone: 'lake', title: 'Q4 store P&L, East Java', meta: 'Sheet · viewing v11 · read only', version: 'v11 of 13' });
  const vb = F(panel, { name: 'Viewing old version', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 14], fill: 'status/warning-bg', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  I(vb, 'history', 'status/warning', 14); T(vb, 'You are viewing v11 from today 09:12. Editing is off.', 'Body', { c: 'text/secondary', W: 'fill' });
  btn(vb, ['Back to latest', 'Ghost', null, 'sm']); btn(vb, ['Restore v11', 'Primary', 'rotate-ccw', 'sm']);
  const area = F(panel, { name: 'Area', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  const cv = F(area, { name: 'Grid', w: 540, h: 600, W: 'fill', H: 'fill', fill: 'bg/surface', clipC: true });
  const cols = [['', 34], ['A', 92], ['B', 120], ['C', 84], ['E', 92], ['G', 96]];
  let x = 0; const xs = cols.map(([, w]) => { const v = x; x += w; return v; });
  R(cv, { w: 540, h: 22, x: 0, y: 0, fill: 'bg/subtle' });
  cols.forEach(([l, w], i) => { if (l) T(cv, l, 'Caption', { c: i === 5 ? 'status/warning' : 'text/muted', x: xs[i], y: 4, w, align: 'center' }); });
  SHEET_ROWS.slice(0, 13).forEach((r, ri) => {
    const y = 22 + ri * 24;
    if (ri > 0) R(cv, { w: 96, h: 24, x: xs[5], y, fill: 'status/warning-bg', name: 'Empty in v11' });
    T(cv, String(ri + 1), 'Caption', { c: 'text/muted', x: 0, y: y + 5, w: 28, align: 'right' });
    [r[0], r[1], r[2], r[4], ri === 0 ? 'Margin %' : ''].forEach((v, ci) => { if (v) T(cv, v, ri === 0 ? 'Caption/Medium' : ci >= 2 ? 'Figure/Small' : 'Body', { c: ri === 0 ? 'text/secondary' : 'text/primary', x: xs[ci + 1] + 6, y: y + (ri === 0 ? 5 : 3), w: cols[ci + 1][1] - 12, align: ci >= 2 ? 'right' : 'left' }); });
  });
  for (let i = 0; i <= 13; i++) R(cv, { w: 540, h: 1, x: 0, y: 22 + i * 24, fill: 'border/default' });
  cols.forEach((_, i) => R(cv, { w: 1, h: 22 + 13 * 24, x: xs[i] + cols[i][1], y: 0, fill: 'border/default' }));
  T(cv, 'Column G was empty in v11. Astro filled it in v12.', 'Caption', { c: 'status/warning', x: 14, y: 22 + 13 * 24 + 12 });
  const dr = F(area, { name: 'History drawer', w: 340, h: 100, H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [0, 0, 0, 1] });
  const dh = F(dr, { name: 'Head', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8, 0, 14] });
  T(dh, 'Version history', 'Title/Section', { W: 'fill' }); iconBtn(dh, 'x', 'Ghost', 'sm');
  K.tabs(dr, ['Changes', ['History', 13]], 1, null, { p: [0, 14] });
  const fl = F(dr, { name: 'Filter', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [8, 14, 0, 14] }); segmented(fl, [['All'], ['Astro'], ['People']], 0);
  const list = F(dr, { name: 'Versions', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 0, p: [8, 8], clipC: true });
  const ver = (v, who, what, when, o = {}) => {
    const r = F(list, { name: v, w: 100, h: 56, W: 'fill', H: 'hug', dir: 'h', ai: 'min', g: 10, p: [10, 8], r: 8, fill: o.on ? 'bg/selected' : null });
    if (who === 'Astro') astroAvatar(r, 20); else U(r, 'Avatar', { Size: '20', Tone: o.tone || 'Rose', Initials: o.ini || 'SM' });
    const t = col(r, { g: 3, W: 'fill' });
    const h = row(t, { g: 6, ai: 'center' }); T(h, v, 'Body/Medium'); T(h, who, 'Caption', { c: 'text/muted', W: 'fill' }); T(h, when, 'Caption', { c: 'text/muted' });
    T(t, what, 'Caption', { c: 'text/secondary', W: 'fill' });
    if (o.tag) { const tg = row(t, { g: 6, ai: 'center' }); U(tg, 'Tag', { Label: o.tag }); if (o.on) T(tg, 'Restore', 'Caption', { c: 'accent/lake' }); }
  };
  ver('v13', 'Astro', 'Status in I2:I8 · 7 cells, pending', '09:31', { tag: 'Pending' });
  ver('v12', 'Astro', 'Margin % in G2:G9 · 8 cells', '09:30');
  ver('v11', 'Sara M.', 'Added totals for Surabaya and Jakarta', '09:12', { on: true, tag: 'Viewing' });
  ver('v10', 'Dwicky F.', 'Imported Q4 store P&L from sales_db', '08:55', { tone: 'Lake', ini: 'DF' });
  ver('v9', 'Astro', 'Created the sheet from a query result', 'Yesterday');
}

// ---------------- AR9 region edits: mark an area, ask Astro about only that area ----------------
const FULL_ROWS = SHEET_ROWS.map((r, i) => {
  const m = { 8: ['29.0%', 'Below'], 9: ['29.0%', 'Below'], 10: ['30.0%', 'On track'], 11: ['34.0%', 'On track'], 12: ['29.0%', 'Below'] }[i];
  if (!m) return r;
  const c = [...r]; c[6] = m[0]; c[8] = m[1]; return c;
});
/** Plain sheet grid. o.sel = [col0, row0, col1, row1] in grid indices (col 0 is the row header). */
function sheetGrid(cv, o = {}) {
  const cols = o.cols || SHEET_COLS, rows = o.rows || FULL_ROWS, W = o.w || 880, n = o.n || rows.length, RH = 24, TOP = 22;
  const xs = []; let acc = 0; for (const [, w] of cols) { xs.push(acc); acc += w; }
  const inC = (i) => o.sel && i >= o.sel[0] && i <= o.sel[2];
  const inR = (r) => o.sel && r >= o.sel[1] && r <= o.sel[3];
  R(cv, { w: W, h: TOP, x: 0, y: 0, fill: 'bg/subtle' });
  cols.forEach(([l, w], i) => {
    if (inC(i)) R(cv, { w, h: TOP, x: xs[i], y: 0, fill: 'accent/lake-subtle' });
    if (l) T(cv, l, 'Caption', { c: inC(i) ? 'accent/lake-strong' : 'text/muted', x: xs[i], y: 4, w, align: 'center' });
  });
  for (let r = 0; r < n; r++) {
    const y = TOP + r * RH, v = rows[r] || [], total = v[1] === 'Total';
    if (r === 0 || total) R(cv, { w: W, h: RH, x: 0, y, fill: 'bg/subtle' });
    R(cv, { w: 34, h: RH, x: 0, y, fill: inR(r) ? 'accent/lake-subtle' : 'bg/subtle' });
    T(cv, String(r + 1), 'Caption', { c: inR(r) ? 'accent/lake-strong' : 'text/muted', x: 0, y: y + 5, w: 28, align: 'right' });
    v.forEach((val, ci) => {
      const i = ci + 1;
      if (!val || i >= cols.length) return;
      const w = cols[i][1], num = /^[\d,.%-]+$/.test(val) && ci > 1;
      const style = r === 0 || total ? 'Caption/Medium' : num ? 'Figure/Small' : 'Body';
      const c = r === 0 ? 'text/secondary' : val === 'Below' ? 'status/danger' : 'text/primary';
      T(cv, val, style, { c, x: xs[i] + 6, y: y + (style === 'Caption/Medium' ? 5 : 3), w: w - 12, align: num ? 'right' : 'left' });
    });
  }
  for (let i = 0; i <= n; i++) R(cv, { w: W, h: 1, x: 0, y: TOP + i * RH, fill: 'border/default' });
  cols.forEach((_, i) => R(cv, { w: 1, h: TOP + n * RH, x: xs[i] + cols[i][1], y: 0, fill: 'border/default' }));
  R(cv, { w: W, h: 2, x: 0, y: TOP + RH - 1, fill: 'border/strong', name: 'Frozen row' });
  return { x: (i) => (i < xs.length ? xs[i] : acc), y: (r) => TOP + r * RH, RH, TOP };
}
const SHEET_TOOLS = [['undo-2', 'redo-2'], ['@Rp million'], ['percent', 'hash', '@0.0'], ['bold', 'italic', 'strikethrough'], ['funnel', 'arrow-up-down', 'columns-3'], ['chart-column', 'sigma']];
function formulaBar(parent, cell, value) {
  const fb = F(parent, { name: 'Formula bar', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  const ref = F(fb, { name: 'Cell', w: 64, h: 22, dir: 'h', ai: 'center', p: [0, 8], r: 5, stroke: 'border/default' }); T(ref, cell, 'Mono');
  I(fb, 'square-function', 'text/muted', 14); T(fb, value, 'Body', { W: 'fill' });
  return fb;
}
function sheetTabs(parent, right) {
  const st = F(parent, { name: 'Sheet tabs', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 2, p: [0, 8], stroke: 'border/default', strokeSides: [1, 0, 0, 0], fill: 'bg/subtle' });
  iconBtn(st, 'plus', 'Ghost', 'sm');
  for (const [n, on] of [['Q4 by store', true], ['Targets', false], ['Refunds', false]]) {
    const t = F(st, { name: n, w: 40, h: 24, W: 'hug', dir: 'h', ai: 'center', p: [0, 10], r: 6, fill: on ? 'bg/surface' : null, stroke: on ? 'border/default' : null }); T(t, n, on ? 'Caption/Medium' : 'Caption', { c: on ? 'text/primary' : 'text/secondary' });
  }
  spacer(st); if (right) T(st, right, 'Caption', { c: 'text/muted', tnum: true });
}
/** The sheet in the right panel, idle (Astro is not editing). Grid top sits at screen y 170. */
function sheetPanel(panel, o = {}) {
  artHead(panel, { icon: 'sheet', tone: 'lake', title: 'Q4 store P&L, East Java', meta: 'Sheet · Rp million · Saved', version: 'v13', people: o.people });
  toolbar(panel, SHEET_TOOLS);
  formulaBar(panel, o.cell || 'B7', o.fx || 'Paris Van Java');
  const cv = F(panel, { name: 'Grid', w: 880, h: 600, W: 'fill', H: 'fill', fill: 'bg/surface', clipC: true });
  const g = sheetGrid(cv, { sel: o.sel, n: 27 });
  sheetTabs(panel, o.status || 'B7:G13 · 42 cells · Sum 61,834');
  return { cv, g };
}
/** Marquee while the person is still dragging: dashed lake box, size readout, their own pointer. */
function marquee(parent, x, y, w, h, readout) {
  R(parent, { w, h, x, y, fill: '#1A66CC0F', stroke: 'accent/lake', sw: 1.5, dashes: [5, 4], absolute: true, name: 'Marquee' });
  pointerAt(parent, x + w - 1, y + h - 1, 'You', { name: 'Your pointer' });
  const t = F(parent, { name: 'Size readout', w: 40, h: 20, x: x + w + 14, y: y + h + 14, absolute: true, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6], r: 5, fill: 'ink' });
  T(t, readout, 'Mono', { c: 'text/inverse' });
}
/** A settled area selection. */
function areaBox(parent, x, y, w, h, o = {}) {
  R(parent, { w, h, x, y, r: o.r ?? 0, fill: '#1A66CC14', stroke: 'accent/lake', sw: 2, absolute: true, name: 'Marked area' });
  if (o.handle !== false) R(parent, { w: 7, h: 7, x: x + w - 4, y: y + h - 4, fill: 'accent/lake', absolute: true, name: 'Handle' });
}
/** Astro's working boundary: only this area changes while the run lasts. */
function areaOutline(parent, x, y, w, h, label) {
  R(parent, { w, h, x, y, r: 6, stroke: 'accent/lake', sw: 1.5, dashes: [6, 4], absolute: true, name: 'Editing this area' });
  const t = F(parent, { name: 'Area tag', w: 40, h: 22, x, y: y - 26, absolute: true, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8, 0, 6], r: 6, fill: 'accent/lake' });
  I(t, 'sparkle', 'text/inverse', 11); T(t, label, 'Caption/Medium', { c: 'text/inverse' });
}
const QUICK = [['Rewrite', 'pencil'], ['Restyle', 'palette'], ['Explain', 'lightbulb'], ['Fix numbers', 'hash']];
/** Popover at a marked area. typed: words and [icon, label] mentions; the last word may be '@'. */
function regionPopover(sc, x, y, o) {
  const p = K.floating(sc, { name: 'Ask Astro about this area', w: o.w || 376, x, y, p: 0, g: 0, r: 12 });
  const h = F(p, { name: 'Head', w: 100, h: 38, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [8, 6, 0, 10] });
  areaChip(h, o.icon || 'square-dashed-mouse-pointer', o.chip); spacer(h); iconBtn(h, 'x', 'Ghost', 'sm');
  const t = F(p, { name: 'Prompt', w: 100, h: 56, W: 'fill', H: o.typed ? 'hug' : 'fixed', dir: 'h', wrap: true, g: 3.3, p: [8, 12, 6, 12] });
  set(t, { crossGap: 4 });
  if (o.typed) {
    for (const part of o.typed) {
      if (Array.isArray(part)) { mentionChip(t, part[0], part[1]); continue; }
      for (const wd of part.split(' ')) if (wd) T(t, wd, 'Body', { c: wd === '@' ? 'accent/lake' : 'text/primary' });
    }
    R(t, { w: 1.5, h: 18, fill: 'accent/lake', name: 'Caret' });
  } else T(t, 'Ask Astro to change this area…', 'Body', { c: 'text/disabled', W: 'fill' });
  const q = F(p, { name: 'Quick actions', w: 100, h: 26, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 6, p: [4, 12, 10, 12] });
  for (const [l, ic] of QUICK) {
    const b = F(q, { name: l, w: 40, h: 24, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 8], r: 6, stroke: 'border/default', fill: o.hover === l ? 'bg/muted' : null });
    I(b, ic, 'text/muted', 12); T(b, l, 'Caption/Medium', { c: 'text/secondary' });
  }
  const f = F(p, { name: 'Footer', w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 4, p: [0, 8, 0, 6], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  iconBtn(f, 'at-sign', o.mention ? 'Secondary' : 'Ghost', 'sm'); T(f, 'Mention Astro, an agent or a semantic view', 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
  const s = F(f, { name: 'Send', w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 8], r: 7, fill: o.typed ? 'accent/lake' : 'bg/emphasis' });
  T(s, 'Send', 'Caption/Medium', { c: 'text/inverse' }); I(s, 'arrow-up', 'text/inverse', 12);
  return p;
}
function contextMenu(sc, x, y, extra) {
  return K.popMenu(sc, {
    name: 'Context menu', x, y, w: 252, indent: true,
    head: (m) => {
      const r = F(m, { name: 'Ask Astro about this…', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6, fill: 'accent/lake-subtle' });
      I(r, 'sparkle', 'accent/lake', 14); T(r, 'Ask Astro about this…', 'Body/Medium', { c: 'accent/lake-strong', W: 'fill' }); T(r, '⌘I', 'Caption', { c: 'accent/lake' });
    },
    items: ['-', ['Cut', 'scissors', '⌘X'], ['Copy', 'copy', '⌘C'], ['Paste', 'clipboard-paste', '⌘V'], '-', ...extra, '-', ['Add comment', 'message-square-plus', '⌥⌘M'], ['Format cells…', 'palette', '⌘1'], ['Chart this range', 'chart-column']],
  });
}
const REGION_CHAT = [
  { user: 'Fill Margin % and Status for every store.' },
  { trace: 'Filled G2:G13 and I2:I13 · accepted', time: '18 s' },
  { astro: 'Done. All 12 stores have Margin % and Status. 5 stores are below target.' },
  { art: ['sheet', 'lake', 'Q4 store P&L, East Java', 'Sheet · v13'], open: true },
];
// Screen geometry: the right panel starts at x 552, y 52. The sheet grid starts at y 170.
const PX = 552, GY = 170;
export function arRegionDrag() {
  const { panel } = artScreen('AR9 Region edit · Sheet, marking an area', { thread: 'Q4 board pack, revenue slides', ctx: 'B7:G13', chat: REGION_CHAT });
  const { cv, g } = sheetPanel(panel, { sel: [2, 6, 7, 12] });
  const x = g.x(2), y = g.y(6), w = g.x(8) - x, h = 7 * g.RH;
  marquee(cv, x, y, w, h, 'B7:G13 · 6 × 7 cells');
  const hint = F(cv, { name: 'Hint', w: 40, h: 24, x: x + w + 14, y: y + h + 40, absolute: true, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 6, fill: 'bg/surface', stroke: 'border/default' });
  I(hint, 'sparkle', 'accent/lake', 11); T(hint, 'Release to ask Astro about this area', 'Caption', { c: 'text/secondary' });
}
export function arRegionAsk() {
  const { panel, screen } = artScreen('AR9b Region edit · Sheet, ask about this area', { thread: 'Q4 board pack, revenue slides', ctx: 'B7:G13', chat: REGION_CHAT });
  const { cv, g } = sheetPanel(panel, { sel: [2, 6, 7, 12] });
  const x = g.x(2), y = g.y(6), w = g.x(8) - x, h = 7 * g.RH;
  areaBox(cv, x, y, w, h);
  regionPopover(screen, PX + x + 24, GY + y + h + 10, { chip: 'B7:G13 · 7 stores', hover: 'Fix numbers' });
}
export function arRegionMenu() {
  const { panel, screen } = artScreen('AR9c Region edit · Sheet, right-click on a selection', { thread: 'Q4 board pack, revenue slides', ctx: 'B7:G13', chat: REGION_CHAT });
  const { cv, g } = sheetPanel(panel, { sel: [2, 6, 7, 12] });
  const x = g.x(2), y = g.y(6), w = g.x(8) - x, h = 7 * g.RH;
  areaBox(cv, x, y, w, h);
  const px = x + 296, py = y + 86;
  pointerAt(cv, px, py, 'You', { name: 'Your pointer' });
  contextMenu(screen, PX + px + 6, GY + py + 8, [['Insert 7 rows above', 'rows-3'], ['Insert 6 columns left', 'columns-3'], ['Clear contents', null, '⌫'], ['Delete rows 7–13', 'trash', null, { danger: true }]]);
}

// Slides: the stage starts at x 684, y 138; the slide sits 40, 36 inside it.
export function arRegionSlides() {
  const { panel, screen } = artScreen('AR9d Region edit · Slides, asking with a mention', {
    thread: 'Q4 board pack, revenue slides', ctx: 'Slide 3 · chart', chat: [
      { user: 'Build slide 3 from the Q4 numbers.' },
      { astro: 'Slide 3 is ready: the headline number on the left and revenue by city on the right.' },
      { art: ['presentation', 'amber', 'Q4 board pack', 'Slides · v22'], open: true },
    ] });
  artHead(panel, { icon: 'presentation', tone: 'amber', title: 'Q4 board pack', meta: 'Slides · 16:9 · Saved', version: 'v22' });
  toolbar(panel, [['undo-2', 'redo-2'], ['@Two columns'], ['type', 'image-plus', 'shapes', 'chart-column', 'table'], ['bring-to-front', 'send-to-back', 'group']], (t) => { btn(t, ['Present', 'Secondary', 'play', 'sm']); });
  const area = F(panel, { name: 'Slides area', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h' });
  const rail = F(area, { name: 'Slide rail', w: 132, h: 100, H: 'fill', dir: 'v', g: 10, p: [12, 12], fill: 'bg/subtle', stroke: 'border/default', strokeSides: [0, 1, 0, 0], clipC: true });
  ['Q4 2026 results', 'Highlights', 'Java drove growth', 'Margin by store', 'Refunds', 'Next quarter', 'Appendix'].forEach((t, i) => {
    const r = row(rail, { g: 6, ai: 'min' }); T(r, String(i + 1), 'Caption', { c: i === 2 ? 'accent/lake' : 'text/muted', w: 10 });
    const th = F(r, { name: t, w: 92, h: 52, r: 4, fill: 'bg/surface', stroke: i === 2 ? 'accent/lake' : 'border/default', sw: i === 2 ? 2 : 1, clipC: true });
    R(th, { w: 50, h: 4, r: 2, x: 7, y: 8, fill: 'text/secondary' });
    if (i === 2) { R(th, { w: 24, h: 10, r: 2, x: 7, y: 20, fill: 'bg/emphasis' }); [14, 22, 18, 28].forEach((hh, k) => R(th, { w: 6, h: hh, r: 1, x: 50 + k * 9, y: 44 - hh, fill: 'chart/1' })); }
    else [40, 60, 34].forEach((w, k) => R(th, { w, h: 3, r: 1, x: 7, y: 18 + k * 7, fill: 'bg/emphasis' }));
  });
  const stage = F(area, { name: 'Stage', w: 100, h: 100, W: 'fill', H: 'fill', fill: 'bg/muted', clipC: true });
  const SX = 40, SY = 36, SW = 668, SH = 376;
  const sl = F(stage, { name: 'Slide 3', w: SW, h: SH, x: SX, y: SY, fill: 'bg/surface', r: 4, effects: [{ type: 'dropShadow', color: '#18181B14', offset: [0, 2], radius: 8 }] });
  T(sl, 'Java drove Q4 growth', 'Title/Document', { x: 36, y: 32 });
  T(sl, 'Revenue by city, Q4 2026 vs Q4 2025', 'Caption', { c: 'text/muted', x: 36, y: 64 });
  T(sl, 'Rp 52.4 bn', 'Title/Document', { x: 36, y: 140 }); T(sl, 'Q4 revenue, +18% year on year', 'Caption', { c: 'text/secondary', x: 36, y: 170 });
  T(sl, 'Jakarta 37% · Surabaya 17%', 'Caption', { c: 'text/muted', x: 36, y: 190 });
  const cx = 336, cy = 112, cw = 296, ch = 220;
  const chart = F(sl, { name: 'Chart', w: cw, h: ch, x: cx, y: cy, dir: 'v', g: 8, p: 12 });
  T(chart, 'Revenue by city, Rp bn', 'Caption/Medium');
  K.barChart(chart, [19.6, 8.8, 5.6, 2.9, 3.5, 2.2], { w: 270, h: 160, labels: ['JKT', 'SBY', 'BDG', 'MDN', 'DPS', 'MKS'], bw: 26, highlight: 0 });
  const ax = cx - 10, ay = cy - 10, aw = cw + 20, ah = ch + 20;
  areaBox(sl, ax, ay, aw, ah, { r: 4, handle: false });
  for (const [hx, hy] of [[0, 0], [aw, 0], [0, ah], [aw, ah]]) R(sl, { w: 7, h: 7, x: ax + hx - 3.5, y: ay + hy - 3.5, fill: 'bg/surface', stroke: 'accent/lake', name: 'Handle' });
  const nt = F(panel, { name: 'Speaker notes', w: 100, h: 60, W: 'fill', dir: 'v', g: 4, p: [8, 14], fill: 'bg/surface', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  T(nt, 'Speaker notes', 'Caption', { c: 'text/muted' }); T(nt, 'Lead with the number. Jakarta alone added Rp 3.1 bn.', 'Body', { c: 'text/secondary', W: 'fill' });
  const ox = 684 + SX + ax, oy = 138 + SY + ay;
  const pop = regionPopover(screen, ox - 376 - 12, oy, { chip: 'Slide 3 · chart and title', mention: true, typed: ['Use', ['layers', 'Retail sales'], 'for the totals and restyle the bars in the brand colours. Ask', '@'] });
  K.popMenu(screen, {
    name: 'Mention menu', x: ox - 376 + 112, y: oy + 124, w: 264, indent: true,
    head: (m) => K.menuSearch(m, 'Mention'),
    items: [['#', 'Assistant'], ['Astro', 'sparkle', 'Default'], ['#', 'Agents'], ['Finance analyst', 'bot', 'FINANCE', { hover: true }], ['Merchandising planner', 'bot', 'ANALYST'], ['#', 'Semantic views'], ['Retail sales', 'layers', 'Sales'], ['Store margin', 'layers', 'Finance'], ['#', 'Files'], ['Q4 targets.xlsx', 'file-spreadsheet', 'Uploaded']],
    foot: (m) => { const f = F(m, { name: 'Note', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [6, 8], stroke: 'border/default', strokeSides: [1, 0, 0, 0] }); I(f, 'info', 'text/muted', 12); T(f, 'Tables are not listed. Mention a semantic view.', 'Caption', { c: 'text/muted', W: 'fill' }); },
  });
  return pop;
}

// Whiteboard: board frame starts at x 552, y 134 (header 48, editing bar 34).
function boardBase(cv) {
  for (let x = 12; x < 880; x += 32) for (let y = 12; y < 760; y += 32) R(cv, { w: 2, h: 2, r: 1, x, y, fill: 'border/strong', name: 'Dot' });
  rough(cv, 40, 140, 140, 60, '#EAF1FC', 'Customer asks\nfor a refund');
  rough(cv, 230, 140, 140, 60, '#EAF1FC', 'Store checks\nthe receipt');
  roughDiamond(cv, 500, 170, 160, 96, '#EAF7EF', 'Delivery late?');
  rough(cv, 650, 140, 150, 60, '#FDEEF5', 'Refund to card\nin 3–5 days');
  rough(cv, 430, 330, 150, 60, '#EAF7EF', 'Offer store credit\nplus 10% value');
  rough(cv, 650, 330, 150, 60, '#F1F1F3', 'Escalate to the\narea manager');
  arrow(cv, [[181, 170], [229, 171]]); arrow(cv, [[371, 170], [419, 170]]);
  arrow(cv, [[581, 169], [649, 170]]); T(cv, 'No', 'Caption', { c: 'text/muted', x: 604, y: 150 });
  arrow(cv, [[725, 201], [725, 329]]); T(cv, 'Customer refuses', 'Caption', { c: 'text/muted', x: 734, y: 258 });
  sticky(cv, 40, 290, 'Surabaya: 3× more refunds on Mondays, after weekend deliveries.', '#FDEFD9', 'Sara · store visit');
  sticky(cv, 210, 290, 'Bandung already offers credit first. 64% of customers accept.', '#E7F6F4', 'Jon');
  sticky(cv, 40, 420, 'PT Sinar Logistik: 41% of East Java orders late in November.', '#FDEFD9', 'Astro · from sales_db');
}
export function arRegionBoard() {
  const { panel } = artScreen('AR9e Region edit · Whiteboard, Astro works only inside the area', {
    thread: 'Supplier delay root cause', ctx: 'Area · 4 shapes', chat: [
      { user: 'Tidy this part and add the missing Yes path.', chip: ['square-dashed-mouse-pointer', 'Area · 4 shapes'] },
      { trace: 'Read 4 shapes in the area', time: '1 s' },
      { astro: 'Working only inside your area. I am lining up the four shapes and drawing Yes → Offer store credit. Nothing outside the area changes.' },
      { trace: 'Drawing arrow · Yes → Offer store credit', time: '2 s', live: true },
      { art: ['pen-tool', 'green', 'Refund process map', 'Whiteboard · v5'], open: true },
    ] });
  artHead(panel, { icon: 'pen-tool', tone: 'green', title: 'Refund process map', meta: 'Whiteboard · Saved now', version: 'v5 · Astro in an area', people: [['DF', 'Lake'], ['SM', 'Rose'], ['JO', 'Green'], ['RP', 'Amber']] });
  editingBar(panel, 'Working only inside the marked area · drawing the Yes path', '2 of 3 steps');
  const cv = F(panel, { name: 'Board', w: 880, h: 640, W: 'fill', H: 'fill', fill: 'bg/subtle', clipC: true });
  boardBase(cv);
  const AX = 404, AY = 104, AW = 420, AH = 306;
  for (const [x, y, w, h] of [[0, 0, 880, AY], [0, AY + AH, 880, 400], [0, AY, AX, AH], [AX + AW, AY, 880 - AX - AW, AH]]) R(cv, { w, h, x, y, fill: 'bg/surface', opacity: 0.55, name: 'Outside the area' });
  areaOutline(cv, AX, AY, AW, AH, 'Editing this area · 4 shapes');
  R(cv, { w: 150, h: 60, x: 650, y: 330, r: 2, stroke: 'accent/lake', sw: 1, dashes: [3, 3], name: 'Aligned to Offer store credit' });
  arrow(cv, [[500, 219], [502, 256], [504, 300]], { c: C['accent/lake'], noHead: true });
  R(cv, { type: 'ellipse', w: 8, h: 8, x: 500, y: 296, fill: 'accent/lake', name: 'Pen tip' });
  T(cv, 'Yes', 'Caption', { c: 'accent/lake-strong', x: 512, y: 244 });
  cursor(cv, 505, 302, 'Astro', 'Astro · drawing Yes path', { trail: [[499, 236], [502, 270]] });
  cursor(cv, 330, 380, 'Sara', 'Sara');
  const pal = F(cv, { name: 'Tools', w: 40, h: 40, x: 226, y: 14, W: 'hug', dir: 'h', ai: 'center', g: 2, p: 4, r: 10, fill: 'bg/surface', stroke: 'border/default', effects: [{ type: 'dropShadow', color: '#18181B14', offset: [0, 4], radius: 12 }] });
  ['mouse-pointer-2', 'square-dashed-mouse-pointer', 'hand', 'square', 'circle', 'diamond', 'arrow-right', 'pen-tool', 'type', 'sticky-note', 'eraser'].forEach((ic, i) => {
    const b = F(pal, { name: ic, w: 30, h: 30, dir: 'h', ai: 'center', jc: 'center', r: 7, fill: i === 1 ? 'accent/lake-subtle' : null }); I(b, ic, i === 1 ? 'accent/lake' : 'text/secondary', 15);
  });
  const z = F(cv, { name: 'Zoom', w: 40, h: 30, x: 14, y: 590, W: 'hug', dir: 'h', ai: 'center', g: 2, p: [0, 4], r: 8, fill: 'bg/surface', stroke: 'border/default' });
  iconBtn(z, 'minus', 'Ghost', 'sm'); T(z, '100%', 'Caption', { c: 'text/secondary' }); iconBtn(z, 'plus', 'Ghost', 'sm');
}

// ---------------- AR10 artifact full page, Edit with AI, sharing ----------------
const FULL_COLS = SHEET_COLS.map(([l, w], i) => [l, i ? Math.floor((w * 1158) / 834) : 34]);
const PEOPLE = [['DF', 'Lake'], ['SM', 'Rose'], ['JO', 'Green'], ['RP', 'Amber']];
/** Full page with no chat. Opened from the gallery or from an artifact card in chat. */
function fullPage(name, o = {}) {
  const r = K.studioScreen(name, { nav: 'artifacts', crumbs: ['Artifacts', 'Q4 store P&L, East Java'], role: o.role || 'FINANCE' });
  const c = r.content;
  const h = F(c, { name: 'Artifact header', w: 100, h: 58, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12, 0, 16], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  U(h, 'Icon tile', { Tone: 'lake', Size: '32', Icon: 'sheet' });
  const t = F(h, { name: 'Title', w: 100, h: 36, W: 'fill', H: 'hug', dir: 'v', g: 2 });
  T(t, 'Q4 store P&L, East Java', 'Title/Section');
  T(t, 'Sheet · Rp million · Owner Dwicky F. · Astro edited 2 min ago', 'Caption', { c: 'text/muted' });
  versionChip(h, 'v13');
  K.avatarStack(h, PEOPLE, { size: 24 });
  if (o.viewOnly) {
    const d = F(h, { name: 'Edit with AI · not available', w: 40, h: 28, W: 'hug', dir: 'h', ai: 'center', g: 6, p: [0, 10], r: 7, fill: 'bg/muted' });
    I(d, 'sparkles', 'text/disabled', 14); T(d, 'Edit with AI', 'Body/Medium', { c: 'text/disabled' });
  } else btn(h, ['Edit with AI', 'Primary', 'sparkles', 'sm']);
  btn(h, ['Share', 'Secondary', 'share', 'sm']);
  iconBtn(h, 'ellipsis', 'Ghost', 'sm');
  if (o.banner) o.banner(c);
  else toolbar(c, SHEET_TOOLS, (tb) => T(tb, 'Saved', 'Caption', { c: 'text/muted' }));
  formulaBar(c, o.cell || 'G9', o.fx || '=IFERROR(E9/C9, 0)');
  const cv = F(c, { name: 'Grid', w: 1192, h: 600, W: 'fill', H: 'fill', fill: 'bg/surface', clipC: true });
  const g = sheetGrid(cv, { cols: FULL_COLS, w: 1192, n: 28 });
  const gx = g.x(7), gw = FULL_COLS[7][1];
  R(cv, { w: gw, h: g.RH, x: gx, y: g.y(8), fill: o.viewOnly ? null : '#1A66CC0D', stroke: 'accent/lake', sw: 2, name: 'Selected cell' });
  sheetTabs(c, 'G9 · 29.0%');
  return r;
}
export function arFullPage() { fullPage('AR10 Artifact page · Sheet, full width'); }
export function arShare() {
  const r = fullPage('AR10c Artifact page · Share');
  K.dim(r.screen);
  const perm = (p, label, o = {}) => { const s = F(p, { name: 'Access', w: 40, h: 26, W: 'hug', dir: 'h', ai: 'center', g: 4, p: [0, 6, 0, 8], r: 6, stroke: o.box ? 'border/default' : null }); T(s, label, 'Caption', { c: 'text/secondary' }); I(s, 'chevron-down', 'text/muted', 11); return s; };
  const person = (list, av, name, sub, right) => {
    const rr = F(list, { name, w: 100, h: 40, W: 'fill', dir: 'h', ai: 'center', g: 10 });
    if (av[0] === 'role') U(rr, 'Icon tile', { Tone: 'slate', Size: '28', Icon: 'users' }); else U(rr, 'Avatar', { Size: '32', Tone: av[1], Initials: av[0] });
    const tc = F(rr, { name: 'Who', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(tc, name, 'Body/Medium'); T(tc, sub, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
    right(rr);
  };
  K.dialog(r.screen, {
    title: 'Share “Q4 store P&L, East Java”', w: 540, y: 110, tile: ['lake', 'share-2'],
    desc: 'People open it with their own role. They only see the rows that role can read.',
    body: (b) => {
      const ir = row(b, { g: 6, ai: 'center' });
      const inp = F(ir, { name: 'Add people or roles', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 4, 0, 10], r: 7, stroke: 'accent/lake', sw: 1.5 });
      I(inp, 'user-plus', 'text/muted', 14); T(inp, 'Add people or roles', 'Body', { c: 'text/disabled', W: 'fill' }); perm(inp, 'Can edit');
      btn(ir, ['Invite', 'Primary', null, 'sm']);
      T(b, 'Who has access', 'Caption/Medium', { c: 'text/secondary' });
      const list = F(b, { name: 'Access list', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 6 });
      person(list, ['DF', 'Lake'], 'Dwicky F. (you)', 'FINANCE', (x) => T(x, 'Owner', 'Caption', { c: 'text/muted' }));
      person(list, ['SM', 'Rose'], 'Sara M.', 'FINANCE', (x) => perm(x, 'Can edit'));
      person(list, ['JO', 'Green'], 'Jon A.', 'SALES_READ', (x) => perm(x, 'Can view'));
      person(list, ['role'], 'FINANCE role', '14 people', (x) => perm(x, 'Can view'));
      person(list, ['RP', 'Amber'], 'Rina P.', 'Asked for edit access · 5 min ago', (x) => { btn(x, ['Decline', 'Ghost', null, 'sm']); btn(x, ['Allow edit', 'Secondary', 'check', 'sm']); });
      R(b, { w: 500, h: 1, fill: 'border/default', name: 'Divider' });
      T(b, 'General access', 'Caption/Medium', { c: 'text/secondary' });
      const ga = F(b, { name: 'General access', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 10 });
      U(ga, 'Icon tile', { Tone: 'lake', Size: '28', Icon: 'building' });
      const gc = F(ga, { name: 'Who', w: 100, h: 36, W: 'fill', H: 'hug', dir: 'v', g: 2 });
      const sel = row(gc, { g: 4, ai: 'center' }); T(sel, 'Anyone in your organization with the link', 'Body/Medium'); I(sel, 'chevron-down', 'text/muted', 12);
      T(gc, 'Each viewer still sees only the rows their role can read.', 'Caption', { c: 'text/muted' });
      perm(ga, 'Can view', { box: true });
    },
    footLeft: (f) => btn(f, ['Copy link', 'Secondary', 'link', 'sm']),
    footer: [['Done', 'Primary', null, 'sm']],
  });
}
export function arViewOnly() {
  const r = fullPage('AR10d Artifact page · View only', {
    viewOnly: true, role: 'SALES_READ',
    banner: (c) => {
      const b = F(c, { name: 'View only', w: 100, h: 42, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 12, 0, 16], fill: 'status/info-bg', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
      I(b, 'eye', 'status/info', 14); T(b, 'View only · Ask Dwicky for edit access', 'Body/Medium');
      T(b, 'You see the rows SALES_READ can read.', 'Caption', { c: 'text/muted', W: 'fill' });
      btn(b, ['Request edit access', 'Secondary', 'pencil', 'sm']);
    },
  });
  // The viewer here is Jon, so the account row shows Jon.
  const me = F(r.screen, { name: 'Account · Jon', w: 216, h: 38, x: 12, y: 850, absolute: true, dir: 'h', g: 8, ai: 'center', p: [0, 8], r: 9, stroke: 'border/shell', fill: 'bg/canvas' });
  U(me, 'Avatar', { Size: '24', Tone: 'Green', Initials: 'JO' });
  const mc = F(me, { name: 'Who', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }); T(mc, 'Jon A.', 'Body/Medium'); T(mc, 'SALES_READ', 'Caption', { c: 'text/muted' });
  I(me, 'chevron-down', 'text/muted', 12);
}
/** "Edit with AI" opens a new chat with the artifact already mentioned in the composer. */
export function arEditWithAI() {
  const r = K.studioScreen('AR10b Edit with AI · new chat with the artifact mentioned', { nav: 'chat', crumbs: ['New chat'], right: true, rightW: 820, role: 'FINANCE' });
  const c = F(r.content, { name: 'Conversation', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 14, p: [16, 16, 12, 16], clipC: true });
  spacer(c, 'v');
  const w = F(c, { name: 'Welcome', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 8 });
  astroAvatar(w, 28);
  T(w, 'What should change in this sheet?', 'Title/Section');
  T(w, 'Astro writes its edits into Q4 store P&L as suggestions. You accept or reject them in the sheet.', 'Body', { c: 'text/secondary', W: 'fill' });
  const sg = F(c, { name: 'Suggestions', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 6 });
  for (const [ic, t] of [['columns-3', 'Add a Variance column after Target'], ['chart-column', 'Chart margin by city'], ['sigma', 'Check the Surabaya and Jakarta totals']]) {
    const s = F(sg, { name: t, w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10], r: 8, stroke: 'border/default' }); I(s, ic, 'text/muted', 13); T(s, t, 'Body', { c: 'text/secondary', W: 'fill', trunc: true });
  }
  spacer(c, 'v');
  composer(c, { chips: [['sheet', 'Q4 store P&L, East Java']], typed: 'Add a Variance column after Target and flag stores more than 2 points under.', ctx: null });
  const panel = r.panel;
  artHead(panel, { icon: 'sheet', tone: 'lake', title: 'Q4 store P&L, East Java', meta: 'Sheet · Rp million · Saved', version: 'v13', people: [['DF', 'Lake'], ['SM', 'Rose']] });
  const nb = F(panel, { name: 'Mentioned', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 10, 0, 14], fill: 'accent/lake-subtle', stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  I(nb, 'at-sign', 'accent/lake', 13); T(nb, 'Mentioned in this chat. Astro can read and suggest edits here.', 'Body', { c: 'accent/lake-strong', W: 'fill' });
  toolbar(panel, SHEET_TOOLS);
  formulaBar(panel, 'H1', 'Target');
  const cv = F(panel, { name: 'Grid', w: 820, h: 600, W: 'fill', H: 'fill', fill: 'bg/surface', clipC: true });
  sheetGrid(cv, { w: 820, n: 27 });
  sheetTabs(panel, '12 stores');
}

// ---------------- AR0 spec board (drawn below the screens) ----------------
export function arSpec() {
  const b = F(null, { name: 'AR0 Collaboration with Astro · spec', w: 1440, h: 900, x: 0, y: 7 * 1160, fill: 'bg/surface', dir: 'v', g: 18, p: [28, 32], clipC: true, r: 12 });
  const h = row(b, { ai: 'center', g: 12 }); astroAvatar(h, 28);
  const ht = col(h, { g: 2, W: 'fill' }); T(ht, 'Working with Astro in artifacts', 'Title/Document');
  T(ht, 'One language for every artifact: sheets, docs, slides, canvas, whiteboards and charts. Astro is always lake. People take avatar tones.', 'Body', { c: 'text/secondary' });
  const grid = F(b, { name: 'Spec cards', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', wrap: true, g: 16 });
  const cardS = (title, desc) => { const c = F(grid, { name: title, w: 448, h: 374, dir: 'v', g: 10, p: 16, r: 12, stroke: 'border/default' }); T(c, title, 'Title/Section'); T(c, desc, 'Caption', { c: 'text/muted', W: 'fill' }); return c; };
  let c = cardS('1 · Cursor anatomy', 'Pointer, name tag and selection. The tag says what Astro is doing, not only who it is.');
  let st = F(c, { name: 'Stage', w: 416, h: 260, fill: 'bg/subtle', r: 8, clipC: true });
  R(st, { w: 120, h: 34, x: 40, y: 50, fill: '#1A66CC14', stroke: 'accent/lake', sw: 1.5, r: 3 });
  T(st, '30.0%', 'Figure/Small', { x: 52, y: 59, w: 96, align: 'right', c: 'accent/lake-strong' });
  pointerAt(st, 150, 70, 'Astro', { s: 2 });
  nameTag(st, 172, 108, 'Astro', 'Astro · editing B7');
  const lab = (y, t) => { R(st, { w: 6, h: 6, r: 3, x: 40, y, fill: 'text/primary' }); T(st, t, 'Caption', { x: 52, y: y - 4, c: 'text/secondary' }); };
  lab(170, 'Selection: 1.5 px lake outline, 8% lake fill, radius 3'); lab(192, 'Pointer: lake fill, 1.2 px white edge, 14 × 19'); lab(214, 'Tag: Caption Medium on lake, radius 6, offset 11, 16'); lab(236, 'Inside text: a 2 px caret with the tag on top');
  c = cardS('2 · Real-time motion', 'Astro moves between targets in 120–180 ms, eased. The last 3 positions fade over 600 ms so people see where it came from.');
  st = F(c, { name: 'Stage', w: 416, h: 260, fill: 'bg/subtle', r: 8, clipC: true });
  cursor(st, 290, 140, 'Astro', 'Astro · filling G9', { trail: [[60, 50], [140, 80], [215, 110]] });
  T(st, 'Trail: dotted 1.5 px at 40% lake', 'Caption', { c: 'text/muted', x: 24, y: 210 });
  T(st, 'Ghost pointers: 14% to 30% opacity', 'Caption', { c: 'text/muted', x: 24, y: 228 });
  c = cardS('3 · People and Astro', 'Everyone in the artifact is in the presence row. Two people never share a tone in one artifact. Your own cursor is not drawn.');
  st = F(c, { name: 'Stage', w: 416, h: 260, fill: 'bg/subtle', r: 8, clipC: true });
  const pr = F(st, { name: 'Presence sample', w: 40, h: 22, x: 20, y: 20, W: 'hug', dir: 'h', g: 8, ai: 'center' }); presence(pr, [['DF', 'Lake'], ['SM', 'Rose'], ['JO', 'Green']]); T(pr, 'You, Sara, Jon and Astro', 'Caption', { c: 'text/secondary' });
  cursor(st, 60, 80, 'Astro', 'Astro · drawing arrow'); cursor(st, 230, 120, 'Sara', 'Sara'); cursor(st, 120, 170, 'Jon', 'Jon');
  c = cardS('4 · Change states', 'Astro’s edits are suggestions until someone accepts them, unless the owner turned on “Apply Astro’s edits directly”.');
  const cs = col(c, { g: 10 });
  const line = (label, runs, extra) => { const r = row(cs, { g: 10, ai: 'center' }); T(r, label, 'Caption', { c: 'text/muted', w: 84 }); para(r, runs, { w: 160, style: 'Body' }); spacer(r); if (extra) extra(r); };
  line('Pending insert', [['18% week over week', 'ins']], (r) => { btn(r, ['Accept', 'Secondary', 'check', 'sm']); iconBtn(r, 'x', 'Ghost', 'sm'); });
  line('Pending delete', [['damaged goods', 'del']], (r) => { btn(r, ['Accept', 'Secondary', 'check', 'sm']); iconBtn(r, 'x', 'Ghost', 'sm'); });
  line('Pending cell', [['30.0%', 'ins']], (r) => T(r, '5% lake tint, dashed range', 'Caption', { c: 'text/muted' }));
  line('Accepted', [['18% week over week', '']], (r) => U(r, 'Badge', { Tone: 'Success', Label: 'Accepted' }));
  line('Rejected', [['18% week over week', 'del']], (r) => U(r, 'Badge', { Tone: 'Neutral', Label: 'Removed after 2 s' }));
  line('Paused', [['Sara is typing here', '']], (r) => U(r, 'Badge', { Tone: 'Warning', Label: 'Astro paused' }));
  c = cardS('5 · Panel controls', 'Shown only while Astro works or while changes wait. They sit above the artifact and never cover content.');
  const pc = col(c, { g: 10 });
  const s1 = F(pc, { name: 'Editing bar', w: 416, h: 34, dir: 'v', r: 8, clipC: true, stroke: 'border/default' }); editingBar(s1, 'Filling G2:G13', '8 of 12');
  const s2 = F(pc, { name: 'Paused bar', w: 416, h: 34, dir: 'v', r: 8, clipC: true, stroke: 'border/default' }); editingBar(s2, 'Sara is typing in G10', null, { paused: true, follow: false });
  const s3 = row(pc, { g: 8, ai: 'center' }); versionChip(s3, 'v12 · 2 changes by Astro'); presence(s3);
  const s4 = F(pc, { name: 'Off-screen', w: 40, h: 24, W: 'hug', dir: 'h', ai: 'center', g: 5, p: [0, 8], r: 12, fill: 'accent/lake' }); I(s4, 'arrow-down', 'text/inverse', 12); T(s4, 'Astro is editing row 40', 'Caption/Medium', { c: 'text/inverse' });
  T(pc, 'The edge chip appears when Following is off and Astro works out of view. Click it to jump there.', 'Caption', { c: 'text/muted', W: 'fill' });
  c = cardS('6 · Rules', 'These decide behaviour. Build to them.');
  const rl = col(c, { g: 8 });
  ['Astro edits only what was asked. Each run is one version, and Restore undoes it.', 'Following is on by default: the view scrolls with Astro. Any scroll or click by a person turns it off.', 'Astro never edits outside the visible area without scrolling there first. With Following off, the edge chip shows where it works.', 'When a person types in a cell, paragraph or shape, Astro pauses there and shows “Astro paused”. It continues 3 s after typing stops.', 'Stop ends the run at once. Finished edits stay as suggestions.', 'Astro works with the person’s role. It cannot read or show rows that role cannot see.'].forEach((t, i) => {
    const r = row(rl, { g: 8, ai: 'min' }); const n = F(r, { name: 'n', w: 18, h: 18, r: 9, fill: 'bg/muted', dir: 'h', ai: 'center', jc: 'center' }); T(n, String(i + 1), 'Caption/Medium', { c: 'text/secondary' }); T(r, t, 'Caption', { c: 'text/secondary', W: 'fill' });
  });
}
// Cursors that sit over auto-layout content are placed last, so they draw on top.
export function arOverlays() { placeCarets(); placeCanvasCursor(); placeChartCursor(); }

LIST.push('arGallery', 'arSheet', 'arDoc', 'arSlides', 'arCanvas', 'arCanvasCode', 'arBoard', 'arChart', 'arReview', 'arHistory', 'arRegionDrag', 'arRegionAsk', 'arRegionMenu', 'arRegionSlides', 'arRegionBoard', 'arFullPage', 'arEditWithAI', 'arShare', 'arViewOnly', 'arSpec', 'arOverlays');
