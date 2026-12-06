// LakeSpace v2 app shell and page patterns. Built only from v2 components and rules.
import { cmd, ref, F, T, R, V, I, U, set, C, hex, OV, VAR } from './lib.mjs';

// ---------------- information architecture ----------------
export const AREAS = {
  data: { icon: 'database', label: 'Data', groups: [
    [['Workspaces', 'file-code'], ['Database Explorer', 'folder-tree'], ['Tasks', 'workflow']],
    [['Connections', 'plug']],
  ] },
  intel: { icon: 'waypoints', label: 'Intelligence', groups: [
    [['Agents', 'message-square'], ['Skills', 'book'], ['Tools', 'wrench']],
    [['Semantic Views', 'layers'], ['Business Ontology', 'network'], ['AI Search', 'scan-search']],
    [['Entities', 'fingerprint-pattern'], ['Feature Store', 'boxes'], ['ML Models', 'brain']],
  ] },
  access: { icon: 'shield', label: 'Access', groups: [
    [['Users', 'users'], ['Roles', 'user-cog']], [['Data Access', 'shield-check'], ['Audit', 'scroll-text']],
  ] },
  ops: { icon: 'activity', label: 'Operations', groups: [
    [['AI Monitoring', 'chart-line'], ['Queries', 'terminal'], ['Data Loads', 'cloud-upload'], ['Cluster Monitor', 'server'], ['Production Health', 'gauge']],
    [['Migration', 'arrow-left-right']],
  ] },
  admin: { icon: 'settings', label: 'Admin', groups: [
    [['AI Providers', 'cpu'], ['Admin Settings', 'sliders-horizontal']],
  ] },
};
const AREA_ORDER = ['data', 'intel', 'access', 'ops', 'admin'];

export const SCREEN_W = 1440;
let screenIdx = 0;
export function resetX() { screenIdx = 0; }
function nextPos() { const i = screenIdx++; return { x: (i % 3) * (SCREEN_W + 120), y: Math.floor(i / 3) * 1160 }; }

/** Full app screen: sidebar + top bar on canvas, one white content surface. */
/** Options forced onto the next screens (used by stateOf to redraw a base page collapsed or for another role). */
export const FORCE = {};
export function screen(name, o) {
  o = { ...o, ...FORCE };
  const pos = nextPos();
  const s = F(null, { name, w: SCREEN_W, h: o.h || 900, x: o.x ?? pos.x, y: o.y ?? pos.y, dir: 'h', clipC: true, p: 8, g: 8 });
  wallpaper(s);
  sidebar(s, o);
  const right = F(s, { name: 'Main column', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v' });
  topbar(right, o);
  const surface = F(right, { name: 'Content surface', w: 100, h: 100, W: 'fill', H: 'fill', fill: 'bg/surface', stroke: 'border/shell', r: 12, dir: 'h', clipC: true, effects: SURFACE_FX });
  if (o.customSidebar) o.customSidebar(surface);
  const content = F(surface, { name: 'Content', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  let inspector = null;
  if (o.inspector) inspector = F(surface, { name: 'Inspector', w: o.inspectorW || 360, h: 100, H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [0, 0, 0, 1], clipC: true });
  LAST = { content, inspector, screen: s, surface };
  return LAST;
}

/** Shell: one quiet neutral grey canvas (no gradient, no glass). The sidebar sits on it; content is a white surface. */
export const SURFACE_FX = [{ type: 'dropShadow', color: '#18181B12', offset: [0, 1], radius: 3 }];
export function wallpaper(s) {
  cmd('node.set', { ids: [ref(s)], props: { fills: [hex('bg/canvas')] } });
  cmd('variable.bind', { ids: [ref(s)], field: 'fill', variable: ref(VAR['bg/canvas']) });
}
/** Sidebar sections. Each one can be hidden for a role; a section the role cannot use is not drawn. */
export const NAV = [
  { key: 'develop', label: 'Develop', icon: 'file-code', items: [['Workspaces', 'file-code'], ['Database Explorer', 'folder-tree'], ['Tasks', 'workflow'], ['Connections', 'plug']] },
  { key: 'ai', label: 'AI', icon: 'sparkles', items: [['Agents', 'brain-circuit'], ['Skills', 'book'], ['Tools', 'wrench'], ['AI Search', 'scan-search']] },
  { key: 'semantics', label: 'Semantics', icon: 'layers', items: [['Semantic Views', 'layers'], ['Business Ontology', 'network']] },
  { key: 'ml', label: 'Machine learning', icon: 'brain', items: [['Entities', 'fingerprint-pattern'], ['Feature Store', 'boxes'], ['ML Models', 'brain']] },
  { key: 'gov', label: 'Governance', icon: 'shield', items: [['Users', 'users'], ['Roles', 'user-cog'], ['Data Access', 'shield-check'], ['Audit', 'scroll-text']] },
  { key: 'monitor', label: 'Monitor', icon: 'activity', items: [['Queries', 'terminal'], ['Data Loads', 'cloud-upload'], ['AI Monitoring', 'chart-line'], ['Cluster Monitor', 'server'], ['Production Health', 'gauge']] },
  { key: 'admin', label: 'Admin', icon: 'settings', items: [['AI Providers', 'cpu'], ['Admin Settings', 'sliders-horizontal'], ['Migration', 'arrow-left-right']] },
];
/** Sections an ANALYST can open. Everything else is hidden for that role. */
export const ROLE_SECTIONS = { ANALYST: ['develop', 'ai', 'semantics', 'ml', 'monitor'] };
export function navSectionOf(label) { return NAV.find((n) => n.items.some((i) => i[0] === label)); }
const DEFAULT_OPEN = ['develop', 'ai'];
function sectionLabel(sb, text, open) {
  const f = F(sb, { name: `Section · ${text}`, w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', g: 4, p: [0, 8, 0, 8] });
  T(f, text, 'Caption', { c: 'text/muted', W: 'fill' });
  I(f, open ? 'chevron-down' : 'chevron-right', 'text/disabled', 11);
  return f;
}
function sidebar(s, o) {
  if (o.collapsed) return railSidebar(s, o);
  const sb = F(s, { name: 'Sidebar', w: 212, h: 100, H: 'fill', dir: 'v', g: 1, p: [10, 4, 4, 4] });
  const lr = F(sb, { name: 'Logo row', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [0, 0, 0, 6] });
  U(lr, 'Logo'); spacer(lr); iconBtn(lr, 'panel-left', 'Ghost', 'sm');
  F(sb, { name: 'gap', w: 4, h: 8 });
  for (const [label, icon, key] of [['Home', 'house', 'home'], ['Studio', 'sparkles', 'studio']])
    set(U(sb, 'Nav item', { State: o.area === key && !o.navActive ? 'Active' : 'Default', Label: label, Icon: icon }), { sizingH: 'fill' });
  const active = o.navActive || o.title;
  const cur = navSectionOf(active);
  const allowed = ROLE_SECTIONS[o.navRole] || NAV.map((n) => n.key);
  const openSet = o.navOpen || [...DEFAULT_OPEN, cur?.key];
  for (const sec of NAV) {
    if (!allowed.includes(sec.key)) continue;
    const open = openSet.includes(sec.key);
    F(sb, { name: 'gap', w: 4, h: 6 });
    sectionLabel(sb, sec.label, open);
    if (!open) continue;
    for (const [label, icon] of sec.items) {
      const count = o.counts?.[label];
      const p = { State: label === active ? 'Active' : 'Default', Label: label, Icon: icon, 'Show count': !!count };
      if (count) p.Count = String(count);
      set(U(sb, 'Nav item', p), { sizingH: 'fill' });
    }
  }
  spacer(sb, 'v');
  set(U(sb, 'Nav item', { State: 'Default', Label: 'Docs', Icon: 'book-open' }), { sizingH: 'fill' });
  F(sb, { name: 'gap', w: 4, h: 6 });
  const me = F(sb, { name: 'Account', w: 100, h: 38, W: 'fill', dir: 'h', g: 8, ai: 'center', p: [0, 8], r: 9, fill: o.area === 'profile' ? 'bg/surface' : null, stroke: 'border/shell' });
  U(me, 'Avatar', { Size: '24', Tone: 'Lake', Initials: 'DF' });
  const mc = F(me, { name: 'Who', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' });
  T(mc, 'Dwicky F.', 'Body/Medium'); T(mc, o.navRole || 'ACCOUNTADMIN', 'Caption', { c: 'text/muted' });
  I(me, 'chevron-down', 'text/muted', 12);
}
/** Collapsed sidebar: a 48 px rail with one icon per section; hovering or clicking a section opens its flyout. */
function railSidebar(s, o) {
  const r = F(s, { name: 'Sidebar · collapsed', w: 44, h: 100, H: 'fill', dir: 'v', ai: 'center', g: 2, p: [10, 0, 4, 0] });
  const active = o.navActive || o.title, cur = navSectionOf(active);
  const allowed = ROLE_SECTIONS[o.navRole] || NAV.map((n) => n.key);
  const item = (icon, label, on, name) => {
    const b = F(r, { name: name || label, w: 32, h: 28, dir: 'h', ai: 'center', jc: 'center', r: 7, fill: on ? 'bg/surface' : null, effects: on ? SURFACE_FX : undefined });
    I(b, icon, on ? 'accent/lake' : 'text/secondary', 15); return b;
  };
  const lg = F(r, { name: 'Logo', w: 32, h: 28, dir: 'h', ai: 'center', jc: 'center' }); U(lg, 'Logo mark');
  item('panel-left-open', 'Expand sidebar');
  F(r, { name: 'gap', w: 4, h: 8 });
  item('house', 'Home', o.area === 'home'); item('sparkles', 'Studio', o.area === 'studio');
  F(r, { name: 'gap', w: 4, h: 4 }); R(r, { w: 20, h: 1, fill: 'border/strong', name: 'Divider' }); F(r, { name: 'gap', w: 4, h: 4 });
  for (const sec of NAV) if (allowed.includes(sec.key)) item(sec.icon, sec.label, cur?.key === sec.key, `Section · ${sec.label}`);
  spacer(r, 'v');
  item('book-open', 'Docs');
  F(r, { name: 'gap', w: 4, h: 6 });
  U(r, 'Avatar', { Size: '24', Tone: 'Lake', Initials: 'DF' });
}

function topbar(main, o) {
  const bar = F(main, { name: 'Top bar', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 2, 0, 6] });
  const crumbs = o.crumbs || [o.crumbParent || navSectionOf(o.navActive || o.title)?.label || AREAS[o.area]?.label || 'LakeSpace', o.crumb || o.title];
  const bc = F(bar, { name: 'Breadcrumb', w: 100, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 6 });
  I(bc, 'layout-grid', 'text/muted', 13);
  crumbs.forEach((c, i) => {
    if (i) I(bc, 'chevron-right', 'text/muted', 11);
    T(bc, c, i === crumbs.length - 1 ? 'Body/Medium' : 'Body', { c: i === crumbs.length - 1 ? 'text/primary' : 'text/muted' });
  });
  spacer(bar);
  U(bar, 'Search field', { Placeholder: 'Search' });
  rolePill(bar, o.role || 'ANALYST');
  const n = F(bar, { name: 'Ask Astro', w: 60, h: 26, W: 'hug', r: 7, dir: 'h', g: 5, p: [0, 8, 0, 6], ai: 'center', fill: o.astroOpen ? 'bg/surface' : null, stroke: o.astroOpen ? 'border/shell' : null });
  I(n, 'sparkle', o.astroOpen ? 'accent/lake' : 'text/secondary', 13); T(n, 'Astro', 'Caption', { c: o.astroOpen ? 'text/primary' : 'text/secondary' });
  const b = F(bar, { name: 'Notifications', w: 26, h: 26, r: 7, dir: 'h', ai: 'center', jc: 'center' }); I(b, 'bell', 'text/secondary', 14);
}
/** Role switcher: quiet glass control, Caption Regular. The role name is the only content. */
export function rolePill(p, role, o = {}) {
  const f = F(p, { name: 'Role switcher', w: 100, h: 26, W: 'hug', fill: 'bg/surface', stroke: o.solid ? 'border/default' : 'border/shell', r: 7, dir: 'h', g: 5, p: [0, 6, 0, 8], ai: 'center' });
  R(f, { type: 'ellipse', w: 6, h: 6, fill: 'status/success', name: 'Active dot' });
  T(f, role, 'Caption', { c: 'text/secondary' });
  I(f, 'chevron-down', 'text/muted', 11);
  return f;
}
/** a: 'Label' | [label, kind, icon, size] */
export function btn(p, a) {
  if (typeof a === 'string') a = [a, 'Secondary'];
  const [label, kind = 'Secondary', icon, size = 'md'] = a;
  const props = { Kind: kind, Size: size, Label: label, 'Show icon': !!icon };
  if (icon) props.Icon = icon;
  return U(p, 'Button', props);
}
export function iconBtn(p, icon, kind = 'Ghost', size = 'md') { return U(p, 'Icon button', { Kind: kind, Size: size, Icon: icon }); }

// ---------------- layout ----------------
export function spacer(parent, dir = 'h') { return F(parent, { name: 'Spacer', w: 1, h: 1, [dir === 'h' ? 'W' : 'H']: 'fill' }); }
export function row(parent, o = {}) {
  return F(parent, { name: o.name || 'Row', w: o.w || 100, h: o.h || 40, W: o.W || (o.w ? 'fixed' : 'fill'), H: o.H || 'hug', dir: 'h', g: o.g ?? 12, ai: o.ai || 'min', jc: o.jc, p: o.p, wrap: o.wrap, fill: o.fill, r: o.r });
}
export function col(parent, o = {}) {
  return F(parent, { name: o.name || 'Column', w: o.w || 100, h: o.h || 40, W: o.W || (o.w ? 'fixed' : 'fill'), H: o.H || 'hug', dir: 'v', g: o.g ?? 12, p: o.p, ai: o.ai, fill: o.fill });
}
export function body(content, o = {}) {
  return F(content, { name: o.name || 'Page body', w: 100, h: 100, W: 'fill', H: 'fill', dir: o.dir || 'v', g: o.g ?? 16, p: o.p ?? [4, 20, 20, 20], clipC: true, fill: o.fill });
}
export function divider(parent, o = {}) { return R(parent, { w: 10, h: 1, fill: o.c || 'border/subtle', W: 'fill', name: 'Divider' }); }

/** Page header: title (+badge) and description, right-aligned actions, optional tabs. */
export function header(content, o) {
  const h = F(content, { name: 'Page header', w: 100, h: 52, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 10, p: [16, 20, o.tabs ? 10 : 14, 20] });
  if (o.back) iconBtn(h, 'chevron-left', 'Secondary', 'sm');
  if (o.tile) U(h, 'Icon tile', { Tone: o.tile[0], Size: '28', Icon: o.tile[1] });
  const c = F(h, { name: 'Title', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 2 });
  const tr = F(c, { name: 'Title row', w: 100, h: 26, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 8 });
  T(tr, o.title, 'Title/Page');
  if (o.badge) U(tr, 'Badge', { Tone: o.badge[0], Label: o.badge[1] });
  if (o.desc) T(c, o.desc, 'Caption', { c: 'text/muted' });
  const r = F(h, { name: 'Actions', w: 100, h: 28, W: 'hug', dir: 'h', ai: 'center', g: 8 });
  for (const a of o.actions || []) typeof a === 'function' ? a(r) : btn(r, a);
  if (o.tabs) tabs(content, o.tabs, o.active ?? 0, o.tabsRight);
  return h;
}
/** Underline tabs. items: ['Label' | ['Label', count]] */
export function tabs(parent, items, active = 0, right, o = {}) {
  const r = F(parent, { name: 'Tabs', w: 100, h: 32, W: 'fill', dir: 'h', ai: 'center', g: 18, p: o.p ?? [0, 20], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  items.forEach((it, i) => {
    const [label, count] = Array.isArray(it) ? it : [it];
    const p = { State: i === active ? 'Active' : 'Default', Label: label, 'Show count': count !== undefined };
    if (count !== undefined) p.Count = String(count);
    U(r, 'Tab', p);
  });
  if (right) { spacer(r); right(r); }
  return r;
}
/** Section heading: title + optional caption below, right content. */
export function section(parent, title, o = {}) {
  const r = F(parent, { name: `Section · ${title}`, w: 100, h: 28, W: 'fill', H: 'hug', dir: 'h', ai: o.desc ? 'max' : 'center', g: 8 });
  const c = F(r, { name: 'Heading', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 2 });
  const tr = F(c, { name: 'Title row', w: 100, h: 20, W: 'hug', H: 'hug', dir: 'h', ai: 'center', g: 6 });
  T(tr, title, 'Title/Section');
  if (o.count !== undefined) U(tr, 'Count', { Value: String(o.count) });
  if (o.desc) T(c, o.desc, 'Caption', { c: 'text/muted' });
  if (o.right) { const rr = F(r, { name: 'Right', w: 10, h: 28, W: 'hug', dir: 'h', ai: 'center', g: 8 }); o.right(rr); }
  return r;
}
/** Card. o: {title, desc, right, p, g, w, dir, fill} */
export function card(parent, o = {}) {
  const c = F(parent, { name: o.name || 'Card', w: o.w || 100, h: o.h || 100, W: o.W || (o.w ? 'fixed' : 'fill'), H: o.H || 'hug', dir: o.dir || 'v', g: o.g ?? 12,
    p: o.p ?? [14, 16], fill: o.fill || 'bg/surface', stroke: o.stroke === null ? null : (o.stroke || 'border/default'), r: o.r ?? 12, clipC: !!o.clip, ai: o.ai });
  if (o.title) {
    const h = F(c, { name: 'Card header', w: 100, h: 24, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 8 });
    const t = F(h, { name: 'Heading', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 2 });
    T(t, o.title, 'Title/Section');
    if (o.desc) T(t, o.desc, 'Caption', { c: 'text/muted' });
    if (o.right) o.right(h);
  }
  return c;
}
/** Metric cards row. items: [title, value, delta?, footer, [tone, icon], dir?] */
export function metrics(parent, items) {
  const r = row(parent, { name: 'Metrics', g: 12 });
  for (const [title, value, delta, footer, tile, dir] of items) {
    const p = { Title: title, Value: value, Footer: footer || '', 'Show trend': !!delta, Icon: tile?.[1] || 'activity' };
    if (delta) p.Delta = delta;
    const m = U(r, 'Metric card', p);
    set(m, { sizingH: 'fill' });
    const tone = tile?.[0] || 'lake';
    OV.push({ ref: m, select: 'Top/Tile', props: { fills: [hex(`tile/${tone}-bg`)] } });
    OV.push({ ref: m, select: 'Top/Tile/*/glyph', props: { strokes: [hex(`tile/${tone}`)] } });
    if (dir === 'down') {
      OV.push({ ref: m, select: 'Value row/Trend', props: { fills: [hex('status/danger-bg')] } });
      OV.push({ ref: m, select: 'Value row/Trend/Delta', props: { fills: [hex('status/danger')] } });
      OV.push({ ref: m, select: 'Value row/Trend/*/glyph', props: { strokes: [hex('status/danger')] } });
    }
  }
  return r;
}
/** Dense stat strip. items: [label, value, note?, noteTone?] */
export function stats(parent, items) {
  const r = F(parent, { name: 'Stats', w: 100, h: 64, W: 'fill', H: 'hug', dir: 'h', stroke: 'border/default', r: 12, fill: 'bg/surface', clipC: true });
  items.forEach(([label, value, note, tone], i) => {
    const c = F(r, { name: label, w: 100, h: 60, W: 'fill', H: 'hug', dir: 'v', g: 2, p: [12, 16], stroke: i ? 'border/subtle' : null, strokeSides: [0, 0, 0, 1] });
    T(c, label, 'Caption', { c: 'text/muted' });
    const vr = F(c, { name: 'Value', w: 100, h: 26, W: 'fill', H: 'hug', dir: 'h', ai: 'baseline', g: 6 });
    T(vr, value, 'Title/Page', { tnum: true, c: tone && !note ? tone : 'text/primary' });
    if (note) T(vr, note, 'Caption', { c: tone || 'text/muted' });
  });
  return r;
}
/** Segmented filter. items: [['All', 6], ['Active', 4]] */
export function segmented(parent, items, active = 0) {
  const s = F(parent, { name: 'Segmented', w: 100, h: 26, W: 'hug', fill: 'bg/muted', r: 7, dir: 'h', p: 2, g: 2, ai: 'center' });
  items.forEach((it, i) => {
    const [label, count] = Array.isArray(it) ? it : [it];
    const p = { State: i === active ? 'Active' : 'Default', Label: label, 'Show count': count !== undefined };
    if (count !== undefined) p.Count = String(count);
    U(s, 'Segment', p);
  });
  return s;
}
/** Toolbar: search, segmented, filter chips, right info and actions. */
export function toolbar(parent, o = {}) {
  const r = F(parent, { name: 'Toolbar', w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 8 });
  if (o.search !== false) set(U(r, 'Input', { State: 'Default', Value: o.search || 'Search' }), { width: o.searchW || 220 });
  if (o.seg) segmented(r, o.seg, o.segActive || 0);
  for (const f of o.filters || []) Array.isArray(f) ? U(r, 'Filter chip / applied', { Key: f[0], Value: f[1] }) : U(r, 'Filter chip', { Label: f, Icon: 'plus' });
  spacer(r);
  if (o.result) T(r, o.result, 'Caption', { c: 'text/muted' });
  for (const a of o.actions || []) typeof a === 'function' ? a(r) : btn(r, a);
  return r;
}

// ---------------- collections ----------------
/**
 * List row (collections with status and actions).
 * o: {tile:[tone,icon], name, desc, chip:[icon,key,value], dots:[n,of], stats:[[label,value,note?]], status:[tone,label], toggle:bool, menu}
 */
export function listRow(parent, o) {
  const r = F(parent, { name: o.name, w: 100, h: 52, W: 'fill', dir: 'h', g: 14, ai: 'center', p: [0, 10, 0, 12], fill: o.selected ? 'bg/selected' : 'bg/surface', stroke: o.selected ? 'accent/lake' : 'border/default', r: 12 });
  if (o.tile) U(r, 'Icon tile', { Tone: o.tile[0], Size: '28', Icon: o.tile[1] });
  const t = F(r, { name: 'Identity', w: o.nameW || 280, h: 36, W: o.nameW === 'fill' ? 'fill' : 'fixed', H: 'hug', dir: 'v' });
  T(t, o.name, 'Body/Medium', { trunc: true, W: 'fill' });
  if (o.desc) T(t, o.desc, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  const mid = F(r, { name: 'Context', w: o.chipW || 220, h: 24, dir: 'h', ai: 'center' });
  if (o.chip) U(mid, 'Chip', { Key: o.chip[1], Value: o.chip[2], Icon: o.chip[0] || 'zap', 'Show icon': !!o.chip[0] });
  if (o.dots) {
    const d = F(r, { name: 'Steps', w: 96, h: 36, dir: 'v', g: 4, jc: 'center' });
    const dr = F(d, { name: 'Dots', w: 60, h: 8, W: 'hug', dir: 'h', g: 4, ai: 'center' });
    for (let i = 0; i < o.dots[0]; i++) R(dr, { type: 'ellipse', w: 6, h: 6, fill: i < o.dots[1] ? 'accent/lake' : 'border/strong', name: 'Dot' });
    T(d, o.dots[2], 'Caption', { c: 'text/muted' });
  }
  const st = F(r, { name: 'Stats', w: 100, h: 36, W: 'fill', dir: 'h', g: 20, ai: 'center' });
  for (const [label, value, note] of o.stats || []) {
    const c = F(st, { name: label, w: o.statW || 72, h: 36, dir: 'v' });
    T(c, label, 'Caption', { c: 'text/muted' });
    const vr = F(c, { name: 'Value', w: 10, h: 20, W: 'hug', dir: 'h', g: 4, ai: 'baseline' });
    T(vr, value, 'Figure/Small', { c: value === '—' ? 'text/muted' : 'text/primary' });
    if (note) T(vr, note, 'Caption', { c: 'text/muted' });
  }
  const end = F(r, { name: 'End', w: o.endW || 150, h: 28, dir: 'h', ai: 'center', jc: 'max', g: 12 });
  if (o.status) U(end, 'Badge', { Tone: o.status[0], Label: o.status[1] });
  if (o.toggle !== undefined) U(end, 'Switch', { On: o.toggle ? 'On' : 'Off' });
  if (o.right) o.right(end);
  if (o.menu !== false) iconBtn(end, 'ellipsis', 'Ghost', 'sm');
  return r;
}
export function list(parent, rows, o = {}) {
  const l = F(parent, { name: o.name || 'List', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 6 });
  for (const r of rows) listRow(l, { ...o.defaults, ...r });
  return l;
}

/**
 * Data table. cols: [{l, w?, num?, mono?, sort?}] ; rows: arrays of cells.
 * cell: string | {t, c, mono, strong, sub} | {badge:[tone,label]} | {av:[initials,tone], t} | {tags} | {icon, t} | {bar, t} | {menu} | {check} | {tile:[tone,icon], t, sub}
 */
export function table(parent, cols, rows, o = {}) {
  const t = F(parent, { name: o.name || 'Table', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', stroke: o.bare ? null : 'border/default', r: o.bare ? 0 : 12, clipC: true, fill: 'bg/surface' });
  const hr = F(t, { name: 'Header', w: 100, h: 30, W: 'fill', dir: 'h' });
  cols.forEach((c) => {
    const h = U(hr, 'Table header cell', { Label: c.l, 'Show sort': !!c.sort }, c.num ? [{ select: 'Label', props: { textAlign: 'right' } }] : []);
    set(h, c.w ? { width: c.w } : { sizingH: 'fill' });
  });
  const rh = o.rowH || 34;
  rows.forEach((cells, ri) => {
    const r = F(t, { name: `Row ${ri + 1}`, w: 100, h: rh, W: 'fill', dir: 'h', fill: o.selected === ri ? 'bg/selected' : null });
    cells.forEach((cell, ci) => {
      const c = cols[ci];
      const last = ri === rows.length - 1 && !o.footer;
      if (typeof cell === 'string' && !c.mono && !c.num && !c.strong) {
        const u = U(r, 'Table cell', { Text: cell });
        set(u, c.w ? { width: c.w, height: rh } : { sizingH: 'fill', height: rh });
        if (last) set(u, { strokeWeight: 0 });
        return;
      }
      const f = F(r, { name: 'Cell', w: c.w || 100, h: rh, W: c.w ? 'fixed' : 'fill', dir: 'h', ai: 'center', jc: c.num ? 'max' : 'min', g: 8, p: [0, 10], stroke: last ? null : 'border/subtle', strokeSides: [0, 0, 1, 0], clipC: true });
      const v = typeof cell === 'string' ? { t: cell } : cell;
      cellContent(f, { num: c.num, mono: c.mono && v.mono !== false, strong: c.strong, ...v });
    });
  });
  if (o.footer) {
    const fr = F(t, { name: 'Footer', w: 100, h: 36, W: 'fill', dir: 'h', ai: 'center', p: [0, 10, 0, 12], g: 8, stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    T(fr, o.footer, 'Caption', { c: 'text/muted' }); spacer(fr);
    T(fr, 'Rows per page', 'Caption', { c: 'text/muted' });
    set(U(fr, 'Select', { Value: '50' }), { width: 60, height: 22 });
    if (o.pageText) T(fr, o.pageText, 'Caption', { c: 'text/secondary', tnum: true });
    iconBtn(fr, 'chevron-left', 'Secondary', 'sm'); iconBtn(fr, 'chevron-right', 'Secondary', 'sm');
  }
  return t;
}
export function cellContent(f, cell) {
  if (cell.check !== undefined) U(f, 'Checkbox', { Checked: cell.check ? 'On' : 'Off' });
  if (cell.tile) U(f, 'Icon tile', { Tone: cell.tile[0], Size: '24', Icon: cell.tile[1] });
  if (cell.icon) I(f, cell.icon, cell.ic || 'text/muted', 14);
  if (cell.av) U(f, 'Avatar', { Size: '20', Tone: cell.av[1] || 'Lake', Initials: cell.av[0] });
  if (cell.badge) U(f, 'Badge', { Tone: cell.badge[0], Label: cell.badge[1] });
  if (cell.t !== undefined) {
    const stack = cell.sub ? F(f, { name: 'Stack', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' }) : f;
    const style = cell.mono ? 'Mono' : cell.strong ? 'Body/Medium' : 'Body';
    const c = cell.c || (cell.mono ? 'text/secondary' : 'text/primary');
    T(stack, cell.t, style, { c: cell.t === '—' ? 'text/muted' : c, trunc: !cell.num, W: cell.num ? 'hug' : 'fill', tnum: cell.num, align: cell.num ? 'right' : undefined });
    if (cell.sub) T(stack, cell.sub, 'Caption', { c: 'text/muted', trunc: true, W: 'fill' });
  }
  if (cell.tags) for (const tg of cell.tags) U(f, 'Tag', { Label: tg });
  if (cell.bar !== undefined) {
    const b = F(f, { name: 'Bar', w: 64, h: 4, fill: 'bg/muted', r: 2 });
    R(b, { w: Math.max(2, 64 * cell.bar), h: 4, fill: cell.barC || 'accent/lake', r: 2 });
    if (cell.bt) T(f, cell.bt, 'Caption', { c: 'text/muted', tnum: true });
  }
  if (cell.sw !== undefined) U(f, 'Switch', { On: cell.sw ? 'On' : 'Off' });
  if (cell.link) T(f, cell.link, 'Body', { c: cell.lc || 'accent/lake' });
  if (cell.menu) { spacer(f); iconBtn(f, 'ellipsis', 'Ghost', 'sm'); }
}

// ---------------- forms and details ----------------
export function props(parent, pairs, o = {}) {
  const c = F(parent, { name: 'Properties', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 0 });
  for (const [k, v] of pairs) {
    const r = F(c, { name: k, w: 100, h: o.rowH || 28, W: 'fill', dir: 'h', ai: 'center', g: 12 });
    T(r, k, 'Body', { c: 'text/muted', w: o.kw || 112 });
    if (typeof v === 'string') T(r, v, o.mono?.includes(k) ? 'Mono' : 'Body', { W: 'fill', trunc: true });
    else { const f = F(r, { name: 'Value', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 6 }); cellContent(f, v); }
  }
  return c;
}
export function field(parent, label, value, w) {
  const f = U(parent, 'Field', { Label: label, Value: value });
  set(f, w ? { width: w } : { sizingH: 'fill' });
  return f;
}
export function selectF(parent, label, value, w) {
  const c = F(parent, { name: label, w: w || 100, h: 48, W: w ? 'fixed' : 'fill', H: 'hug', dir: 'v', g: 6 });
  T(c, label, 'Caption', { c: 'text/secondary' });
  set(U(c, 'Select', { Value: value }), { sizingH: 'fill' });
  return c;
}
/** Toggle setting row: label + caption + switch */
export function toggleRow(parent, label, desc, on) {
  const r = F(parent, { name: label, w: 100, h: 36, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 12 });
  const c = F(r, { name: 'Text', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v' });
  T(c, label, 'Body'); if (desc) T(c, desc, 'Caption', { c: 'text/muted' });
  U(r, 'Switch', { On: on ? 'On' : 'Off' });
  return r;
}
export function callout(parent, tone, text) {
  const c = U(parent, 'Callout', { Tone: tone, Text: text }); set(c, { sizingH: 'fill' }); return c;
}

// ---------------- charts ----------------
export function barChart(parent, data, o = {}) {
  const W = o.w || 400, Hh = o.h || 140;
  const f = F(parent, { name: 'Bar chart', w: W, h: Hh + 20 });
  const max = o.max || Math.max(...data) * 1.15;
  for (let i = 0; i <= 3; i++) R(f, { w: W, h: 1, x: 0, y: Math.round(Hh - (Hh * i) / 3), fill: i === 0 ? 'border/default' : 'border/subtle', name: 'Grid', absolute: true });
  const n = data.length, slot = W / n, bw = Math.min(o.bw || 20, slot * 0.56);
  data.forEach((v, i) => {
    const h = Math.max(2, (v / max) * Hh); const hl = o.highlight === i;
    R(f, { w: bw, h, x: i * slot + (slot - bw) / 2, y: Hh - h, fill: o.highlight === undefined || hl ? (o.color || 'chart/1') : 'chart/7', r: 4, absolute: true, name: 'Bar' });
  });
  (o.labels || []).forEach((l, i) => T(f, l, 'Caption', { c: 'text/muted', x: i * slot + slot / 2 - l.length * 3.2, y: Hh + 4, absolute: true }));
  return f;
}
export function lineChart(parent, series, o = {}) {
  const W = o.w || 400, Hh = o.h || 140;
  const f = F(parent, { name: 'Line chart', w: W, h: Hh + 20 });
  for (let i = 0; i <= 3; i++) R(f, { w: W, h: 1, x: 0, y: Math.round(Hh - (Hh * i) / 3), fill: i === 0 ? 'border/default' : 'border/subtle', absolute: true, name: 'Grid' });
  const max = o.max || Math.max(...series.flatMap((s) => s.data)) * 1.15;
  for (const s of series) {
    const n = s.data.length;
    const pts = s.data.map((v, i) => [(i * W) / (n - 1), Hh - (v / max) * Hh]);
    if (s.area) V(f, `M${pts[0][0]} ${Hh}` + pts.map((p) => `L${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join('') + `L${W} ${Hh}Z`, { fill: s.area, stroke: null, sw: 0, name: 'Area' });
    V(f, pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(''), { stroke: s.color || C['chart/1'], sw: 1.75, dashes: s.dash, name: 'Line' });
  }
  (o.labels || []).forEach((l, i, a) => T(f, l, 'Caption', { c: 'text/muted', x: (i * W) / (a.length - 1) - (i === a.length - 1 ? 34 : 0), y: Hh + 4, absolute: true }));
  return f;
}
export function legend(parent, items) {
  const r = F(parent, { name: 'Legend', w: 100, h: 16, W: 'hug', dir: 'h', g: 12, ai: 'center' });
  for (const [label, color] of items) {
    const it = F(r, { name: label, w: 10, h: 16, W: 'hug', dir: 'h', g: 6, ai: 'center' });
    R(it, { w: 8, h: 8, r: 2, fill: color });
    T(it, label, 'Caption', { c: 'text/secondary' });
  }
  return r;
}

// ---------------- code ----------------
const KW = /\b(SELECT|FROM|WHERE|GROUP|BY|ORDER|LIMIT|JOIN|ON|AS|AND|OR|SUM|COUNT|AVG|DATE_TRUNC|WITH|DESC|ASC|LEFT|INTERVAL|import|from|def|return|for|in|CREATE|TABLE|INSERT|INTO|VALUES|CURRENT_DATE|EXPLAIN|DISTINCT|IN)\b/;
export function code(parent, lines, o = {}) {
  const f = F(parent, { name: 'Code', w: 100, h: 100, W: 'fill', H: o.H || 'hug', dir: 'v', g: 0, p: o.p ?? [10, 0], fill: o.fill });
  lines.forEach((line, i) => {
    const r = F(f, { name: `L${i + 1}`, w: 100, h: 18, W: 'fill', dir: 'h', ai: 'center', fill: o.hl === i ? 'accent/lake-subtle' : null });
    if (o.numbers !== false) {
      T(r, String(i + 1), 'Mono', { c: 'text/disabled', w: 36, align: 'right' });
      if (o.gutterLine) { F(r, { name: 'gutter', w: 8, h: 4 }); R(r, { w: 2, h: 18, fill: o.gutterLine, name: 'Run state' }); F(r, { name: 'gutter', w: 10, h: 4 }); }
      else F(r, { name: 'gutter', w: 16, h: 4 });
    }
    const parts = line.split(/(\s+|,|\(|\)|'[^']*'|--.*$)/).filter((x) => x !== undefined && x !== '');
    const t = T(r, line || ' ', 'Mono', { c: 'text/primary', name: 'code' });
    let pos = 0;
    for (const p of parts) {
      const c = p.startsWith('--') || p.startsWith('#') ? 'code/comment' : p.startsWith("'") ? 'code/string' : KW.test(p) && p.match(KW)[0] === p ? 'code/keyword' : /^\d+(\.\d+)?$/.test(p) ? 'code/number' : null;
      if (c) cmd('text.style', { id: ref(t), start: pos, end: pos + p.length, textFills: [hex(c)] });
      pos += p.length;
    }
  });
  return f;
}

/** Tree list. items: [depth, icon, label, {active, leaf, open, right, muted, ic}] */
export function tree(parent, items) {
  const f = F(parent, { name: 'Tree', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 1 });
  for (const [d, icon, label, o = {}] of items) {
    const r = F(f, { name: label, w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8, 0, 6 + d * 14], r: 6, fill: o.active ? 'bg/selected' : null });
    if (o.leaf) F(r, { name: 'indent', w: 12, h: 12 }); else I(r, o.open ? 'chevron-down' : 'chevron-right', 'text/muted', 12);
    if (icon) I(r, icon, o.ic || 'text/muted', 14);
    T(r, label, o.active ? 'Body/Medium' : 'Body', { c: o.muted ? 'text/muted' : o.active ? 'text/primary' : 'text/secondary', W: 'fill', trunc: true });
    if (o.right) T(r, o.right, 'Caption', { c: 'text/muted', tnum: true });
  }
  return f;
}
/** Overlapping avatars, at most three. With more than three people, the front (rightmost) badge counts the rest: "3+". */
export function avatarStack(parent, list, o = {}) {
  const size = o.size || 20, d = size + 4, step = Math.round(d * 0.65);
  const shown = list.length > 3 ? list.slice(0, 2) : list;
  const n = shown.length + (list.length > 3 ? 1 : 0);
  const r = F(parent, { name: 'Avatars', w: d + step * (n - 1), h: d });
  const ring = (k) => F(r, { name: 'Ring', x: k * step, y: 0, w: d, h: d, r: d / 2, fill: 'bg/surface', dir: 'h', ai: 'center', jc: 'center' });
  shown.forEach(([i, t], k) => U(ring(k), 'Avatar', { Size: String(size), Tone: t, Initials: i }));
  if (list.length > 3) { const m = F(ring(n - 1), { name: 'More', w: size, h: size, r: size / 2, fill: 'bg/muted', dir: 'h', ai: 'center', jc: 'center' });
    T(m, `${list.length - 2}+`, 'Caption/Medium', { c: 'text/secondary', tnum: true }); }
  return r;
}
/** Panel header for inspectors / drawers (reference: Step 2 · Email / Welcome to …). */
export function panelHeader(parent, title, o = {}) {
  const h = F(parent, { name: 'Panel header', w: 100, h: 50, W: 'fill', dir: 'h', ai: 'center', g: 10, p: [0, 12, 0, 16], stroke: o.tabs ? null : 'border/default', strokeSides: [0, 0, 1, 0] });
  if (o.tile) U(h, 'Icon tile', { Tone: o.tile[0], Size: '28', Icon: o.tile[1] });
  const c = F(h, { name: 'Title', w: 100, h: 36, W: 'fill', H: 'hug', dir: 'v' });
  if (o.eyebrow) T(c, o.eyebrow, 'Caption', { c: 'text/muted' });
  T(c, title, 'Body/Medium');
  for (const i of o.icons || ['x']) iconBtn(h, i, 'Ghost', 'sm');
  if (o.tabs) tabs(parent, o.tabs, o.active || 0, null, { p: [0, 16] });
  return h;
}
/** Floating container (menu, popover, dialog). */
export function floating(parent, o) {
  return F(parent, { name: o.name || 'Popover', w: o.w, h: o.h || 100, x: o.x, y: o.y, H: 'hug', fill: 'bg/surface', r: o.r || 12, stroke: 'border/default', dir: 'v', p: o.p ?? 6, g: o.g ?? 1, absolute: true, clipC: true,
    effects: [{ type: 'dropShadow', color: o.dialog ? '#18181B29' : '#18181B1A', offset: [0, o.dialog ? 16 : 8], radius: o.dialog ? 48 : 24 }] });
}


// ---------------- workspace: result grid and diff ----------------
/**
 * Result grid (query output). Unlike a table it keeps a row index, column type glyphs,
 * light column dividers and an optional distribution strip under each header.
 * cols: [{l, t:'text'|'num'|'date', w?, hist?:[..], note?}]
 */
export function resultGrid(parent, cols, rows, o = {}) {
  const g = F(parent, { name: 'Result grid', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', clipC: true });
  const cellBox = (r, c, h, extra = {}) => F(r, { name: c.l, w: c.w || 100, h, W: c.w ? 'fixed' : 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], stroke: 'border/subtle', strokeSides: [0, 1, 0, 0], clipC: true, ...extra });
  const idx = (r, h, build) => { const f = F(r, { name: '#', w: 40, h, dir: 'h', ai: 'center', jc: 'max', p: [0, 8], stroke: 'border/subtle', strokeSides: [0, 1, 0, 0] }); build && build(f); return f; };
  const hr = F(g, { name: 'Header', w: 100, h: 30, W: 'fill', dir: 'h', stroke: 'border/default', strokeSides: [0, 0, o.hist ? 0 : 1, 0], fill: 'bg/subtle' });
  idx(hr, 30, (f) => I(f, 'chart-column', 'text/muted', 12));
  for (const c of cols) {
    const f = cellBox(hr, c, 30, { jc: 'min' });
    if (c.t === 'date') I(f, 'calendar', 'text/muted', 12); else T(f, c.t === 'num' ? '#' : 'Aa', 'Caption', { c: 'text/muted' });
    T(f, c.l, 'Caption', { c: 'text/secondary', W: 'fill', trunc: true });
    I(f, 'ellipsis', 'text/muted', 12);
  }
  if (o.hist) {
    const hs = F(g, { name: 'Distribution', w: 100, h: 40, W: 'fill', dir: 'h', stroke: 'border/default', strokeSides: [0, 0, 1, 0], fill: 'bg/subtle' });
    idx(hs, 40);
    for (const c of cols) {
      const f = cellBox(hs, c, 40, { dir: 'v', g: 3, p: [5, 8, 4, 8], ai: 'min' });
      if (c.hist) {
        const bars = F(f, { name: 'Bars', w: 100, h: 18, W: 'fill', dir: 'h', g: 2, ai: 'max' });
        const mx = Math.max(...c.hist);
        for (const v of c.hist) R(bars, { w: 6, h: Math.max(2, (v / mx) * 18), W: 'fill', fill: '#1A66CC52', r: 1, name: 'Bin' });
      } else F(f, { name: 'Bars', w: 10, h: 18 });
      T(f, c.note || '', 'Caption', { c: 'text/muted', W: 'fill', trunc: true });
    }
  }
  rows.forEach((cells, ri) => {
    const r = F(g, { name: `Row ${ri + 1}`, w: 100, h: o.rowH || 28, W: 'fill', dir: 'h', stroke: 'border/subtle', strokeSides: [0, 0, 1, 0], fill: o.selected === ri ? 'bg/selected' : null });
    idx(r, o.rowH || 28, (f) => T(f, String(ri + 1), 'Caption', { c: 'text/muted', tnum: true }));
    cells.forEach((v, ci) => {
      const c = cols[ci];
      const f = cellBox(r, c, o.rowH || 28, { jc: c.t === 'num' ? 'max' : 'min' });
      T(f, v, 'Body', { c: v === 'NULL' ? 'text/disabled' : 'text/primary', tnum: c.t === 'num', W: c.t === 'num' ? 'hug' : 'fill', trunc: c.t !== 'num' });
    });
  });
  return g;
}

const CW = 6.6; // Geist Mono advance at 11 px
/**
 * GitHub-style inline diff for agent edits.
 * lines: [kind ' '|'+'|'-', oldNo, newNo, text, hl?:[start,end], hunk?:true]
 */
export function diffBlock(parent, lines, o = {}) {
  const f = F(parent, { name: 'Diff', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', p: [6, 0] });
  const K = { '+': { bg: '#EAF1FB', bar: 'accent/lake', hl: '#C6DAF5', sign: 'accent/lake' }, '-': { bg: '#FDEDED', bar: 'status/danger', hl: '#F7C6C6', sign: 'status/danger' } };
  const X0 = 3 + 34 + 34 + 16;
  for (const [kind, a, b, text, hl, hunk] of lines) {
    const k = K[kind];
    const r = F(f, { name: kind === '+' ? 'Added' : kind === '-' ? 'Removed' : 'Line', w: 100, h: 18, W: 'fill', dir: 'h', ai: 'center', fill: k ? k.bg : null });
    if (hl) R(r, { w: (hl[1] - hl[0]) * CW, h: 16, x: X0 + hl[0] * CW, y: 1, r: 3, fill: k.hl, absolute: true, name: 'Changed text' });
    R(r, { w: 3, h: 18, fill: k ? k.bar : null, name: 'Bar' });
    T(r, a ?? '', 'Mono', { c: 'text/disabled', w: 30, align: 'right' }); F(r, { name: 'g', w: 4, h: 4 });
    T(r, b ?? '', 'Mono', { c: 'text/disabled', w: 30, align: 'right' }); F(r, { name: 'g', w: 4, h: 4 });
    T(r, kind === ' ' ? '' : kind === '-' ? '−' : '+', 'Mono', { c: k ? k.sign : 'text/muted', w: 16, align: 'center' });
    const t = T(r, text || ' ', 'Mono', { c: 'text/primary', name: 'code', W: 'fill' });
    let pos = 0;
    for (const p of text.split(/(\s+|,|\(|\)|'[^']*'|--.*$)/).filter((x) => x)) {
      const c = p.startsWith('--') ? 'code/comment' : p.startsWith("'") ? 'code/string' : KW.test(p) && p.match(KW)[0] === p ? 'code/keyword' : /^\d+(\.\d+)?$/.test(p) ? 'code/number' : null;
      if (c) cmd('text.style', { id: ref(t), start: pos, end: pos + p.length, textFills: [hex(c)] });
      pos += p.length;
    }
    if (hunk) {
      const h = F(r, { name: 'Hunk actions', w: 60, h: 16, W: 'hug', dir: 'h', g: 2, p: [0, 8, 0, 0] });
      for (const [l, c] of [['Reject', 'text/secondary'], ['Accept', 'status/success']]) {
        const bt = F(h, { name: l, w: 40, h: 16, W: 'hug', dir: 'h', ai: 'center', p: [0, 6], r: 4, fill: 'bg/surface', stroke: 'border/default' });
        T(bt, l, 'Caption', { c });
      }
    }
  }
  return f;
}


/** Plain menu list for popovers. items: [label, icon?, shortcut?, {danger, check, sub}] | '-' | ['#', 'Section label'] */
export function menuList(parent, items, o = {}) {
  for (const it of items) {
    if (it === '-') { const sp = F(parent, { name: 'Separator', w: 100, h: 9, W: 'fill', dir: 'v', jc: 'center', p: [0, 4] }); R(sp, { w: 10, h: 1, W: 'fill', fill: 'border/default', name: 'Line' }); continue; }
    if (it[0] === '#') { const h = F(parent, { name: 'Section', w: 100, h: 24, W: 'fill', dir: 'h', ai: 'center', p: [4, 8, 0, 8] }); T(h, it[1], 'Caption', { c: 'text/muted' }); continue; }
    const [label, icon, key, x = {}] = it;
    const r = F(parent, { name: label, w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 6, fill: x.hover ? 'bg/muted' : null });
    if (icon) I(r, icon, x.danger ? 'status/danger' : 'text/muted', 14); else if (o.indent) F(r, { name: 'indent', w: 14, h: 14 });
    T(r, label, 'Body', { c: x.danger ? 'status/danger' : x.muted ? 'text/disabled' : 'text/primary', W: 'fill' });
    if (key) T(r, key, 'Caption', { c: 'text/muted' });
    if (x.check) I(r, 'check', 'accent/lake', 14);
  }
}

// ---------------- State screens: overlays drawn on top of a real page ----------------
let LAST = null;
/** The most recent screen() result: { content, inspector, screen, surface }. */
export function lastScreen() { return LAST; }
/** Draw a base page again under a new name, so an open menu, dialog or drawer sits on the real page. */
export function stateOf(baseFn, name, force) {
  if (force) Object.assign(FORCE, force);
  try { baseFn(); } finally { for (const k of Object.keys(FORCE)) delete FORCE[k]; }
  cmd('node.set', { ids: [ref(LAST.screen)], props: { name } });
  return LAST;
}
/** Dim the whole screen behind a dialog or drawer. */
export function dim(sc, h = 900) {
  // The engine draws a screen-level scrim under the inspector panel, so the inspector gets its own scrim.
  if (LAST && LAST.screen === sc && LAST.inspector) R(LAST.inspector, { w: 600, h: 1200, x: 0, y: 0, fill: '#18181B47', absolute: true, name: 'Scrim' });
  return R(sc, { w: SCREEN_W, h, x: 0, y: 0, fill: '#18181B47', absolute: true, name: 'Scrim' });
}
/** Modal dialog. o: { title, desc, tile:[tone,icon], w, x, y, body(fn), footer:[btn specs], footLeft(fn), steps:[labels], step } */
export function dialog(sc, o) {
  const w = o.w || 480;
  const d = floating(sc, { name: 'Dialog · ' + o.title, w, x: o.x ?? Math.round((SCREEN_W - w) / 2), y: o.y ?? 120, p: 0, g: 0, r: 14, dialog: true });
  const dh = F(d, { name: 'Header', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 10, p: [16, 12, o.steps ? 10 : 14, 20] });
  if (o.tile) U(dh, 'Icon tile', { Tone: o.tile[0], Size: '28', Icon: o.tile[1] });
  const dc = F(dh, { name: 'Title', w: 100, h: 20, W: 'fill', H: 'hug', dir: 'v', g: 2 });
  T(dc, o.title, 'Title/Section'); if (o.desc) T(dc, o.desc, 'Caption', { c: 'text/muted', w: w - (o.tile ? 112 : 74) });
  iconBtn(dh, 'x', 'Ghost', 'sm');
  if (o.steps) {
    const st = F(d, { name: 'Steps', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 20, 8, 20] });
    o.steps.forEach((s, i) => {
      const on = i === (o.step || 0), done = i < (o.step || 0);
      const n = F(st, { name: 'Step ' + (i + 1), w: 18, h: 18, dir: 'h', ai: 'center', jc: 'center', r: 9, fill: on ? 'accent/lake' : done ? 'accent/lake-subtle' : 'bg/muted' });
      if (done) I(n, 'check', 'accent/lake', 11); else T(n, String(i + 1), 'Caption', { c: on ? 'text/inverse' : 'text/muted' });
      T(st, s, 'Caption', { c: on ? 'text/primary' : 'text/muted' });
      if (i < o.steps.length - 1) R(st, { w: 16, h: 1, fill: 'border/default', name: 'Join' });
    });
  }
  const db = F(d, { name: 'Body', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 14, p: [4, 20, 18, 20] });
  if (o.body) o.body(db);
  if (o.footer) {
    const df = F(d, { name: 'Footer', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 16, 0, 20], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    if (o.footLeft) o.footLeft(df);
    spacer(df);
    for (const b of o.footer) btn(df, b);
  }
  return { dialog: d, body: db };
}
/** Right-hand sheet over the page. o: { title, desc, eyebrow, tile, w, tabs, active, body(fn), footer } */
export function drawer(sc, o) {
  const w = o.w || 440, h = o.h || 900;
  const d = F(sc, { name: 'Drawer · ' + o.title, w, h: h - 16, x: SCREEN_W - w - 8, y: 8, fill: 'bg/surface', r: 14, stroke: 'border/default', dir: 'v', absolute: true, clipC: true,
    effects: [{ type: 'dropShadow', color: '#18181B29', offset: [0, 16], radius: 48 }] });
  panelHeader(d, o.title, { eyebrow: o.eyebrow, tile: o.tile, tabs: o.tabs, active: o.active, icons: o.icons || ['x'] });
  const b = F(d, { name: 'Body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 14, p: [16, 18], clipC: true });
  if (o.body) o.body(b);
  if (o.footer) {
    const df = F(d, { name: 'Footer', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 16, 0, 18], stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    if (o.footLeft) o.footLeft(df);
    spacer(df); for (const bb of o.footer) btn(df, bb);
  }
  return { drawer: d, body: b };
}
/** Dropdown or context menu at a screen position. items as menuList; o.head(fn) draws a search or title row first. */
export function popMenu(sc, o) {
  const m = floating(sc, { name: o.name || 'Menu', w: o.w || 220, x: o.x, y: o.y, p: o.p ?? 4, g: 1, r: o.r || 10 });
  if (o.head) o.head(m);
  menuList(m, o.items, { indent: o.indent });
  if (o.foot) o.foot(m);
  return m;
}
/** Search row used at the top of pickers. */
export function menuSearch(m, ph) {
  const s = F(m, { name: 'Search', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 8], stroke: 'border/default', strokeSides: [0, 0, 1, 0] });
  I(s, 'search', 'text/muted', 13); T(s, ph, 'Body', { c: 'text/muted', W: 'fill' });
  return s;
}
/** Marks the control that opened an overlay with the focus ring (drawn around a rect in screen coordinates). */
export function focusRing(sc, x, y, w, h, r = 8) {
  return R(sc, { w: w + 4, h: h + 4, x: x - 2, y: y - 2, r: r + 2, fill: null, stroke: 'accent/lake', sw: 2, absolute: true, name: 'Opened from' });
}

// ---------------- LakeStudio: its own app, opened from Studio in the sidebar ----------------
export const STUDIO_THREADS = ['Why did refunds rise in Surabaya?', 'Q4 board pack, revenue slides', 'Churn drivers for Gold members', 'Weekly sales memo', 'Compare Jakarta vs Bandung margin', 'Supplier delay root cause', 'Draft pricing test plan'];
/** LakeStudio screen. o: { nav: 'chat'|'news'|'dashboards'|'artifacts'|'files'|'capabilities', thread, title, crumbs, actions(fn on top bar), right, rightW, noTop, h } */
export function studioScreen(name, o = {}) {
  const pos = nextPos();
  const s = F(null, { name, w: SCREEN_W, h: o.h || 900, x: pos.x, y: pos.y, dir: 'h', clipC: true, p: 8, g: 8 });
  wallpaper(s);
  const sb = F(s, { name: 'Studio sidebar', w: 224, h: 100, H: 'fill', dir: 'v', g: 1, p: [10, 4, 4, 4] });
  const lr = F(sb, { name: 'Logo row', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 0, 0, 6] });
  U(lr, 'Logo mark'); T(lr, 'LakeStudio', 'Body/Medium'); spacer(lr); iconBtn(lr, 'panel-left', 'Ghost', 'sm');
  F(sb, { name: 'gap', w: 4, h: 8 });
  const nc = F(sb, { name: 'New chat', w: 100, h: 30, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8], r: 8, fill: 'bg/surface', stroke: 'border/shell', effects: SURFACE_FX });
  I(nc, 'square-pen', 'text/secondary', 14); T(nc, 'New chat', 'Body/Medium', { W: 'fill' }); U(nc, 'Kbd', { Keys: '⌘K' });
  F(sb, { name: 'gap', w: 4, h: 8 });
  for (const [label, icon, key] of [['News', 'newspaper', 'news'], ['Dashboards', 'layout-dashboard', 'dashboards'], ['Artifacts', 'library-big', 'artifacts'], ['My files', 'folder', 'files'], ['Capabilities', 'blocks', 'capabilities']])
    set(U(sb, 'Nav item', { State: (o.nav === 'config' ? 'capabilities' : o.nav) === key ? 'Active' : 'Default', Label: label, Icon: icon }), { sizingH: 'fill' });
  F(sb, { name: 'gap', w: 4, h: 10 });
  T(F(sb, { name: 'Section · Recent', w: 100, h: 22, W: 'fill', dir: 'h', ai: 'center', p: [0, 8] }), 'Recent', 'Caption', { c: 'text/muted' });
  for (const t of STUDIO_THREADS) {
    const on = t === o.thread;
    const r = F(sb, { name: t, w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', p: [0, 8], r: 7, fill: on ? 'bg/surface' : null, effects: on ? SURFACE_FX : undefined });
    T(r, t, on ? 'Body/Medium' : 'Body', { c: on ? 'text/primary' : 'text/secondary', W: 'fill', trunc: true });
  }
  spacer(sb, 'v');
  const back = F(sb, { name: 'Back to LakeSpace', w: 100, h: 26, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 8] });
  I(back, 'arrow-left', 'text/muted', 14); T(back, 'Back to LakeSpace', 'Body', { c: 'text/secondary' });
  F(sb, { name: 'gap', w: 4, h: 6 });
  const me = F(sb, { name: 'Account', w: 100, h: 38, W: 'fill', dir: 'h', g: 8, ai: 'center', p: [0, 8], r: 9, stroke: 'border/shell' });
  U(me, 'Avatar', { Size: '24', Tone: 'Lake', Initials: 'DF' });
  const mc = F(me, { name: 'Who', w: 100, h: 32, W: 'fill', H: 'hug', dir: 'v' });
  T(mc, 'Dwicky F.', 'Body/Medium'); T(mc, o.role || 'ANALYST', 'Caption', { c: 'text/muted' });
  I(me, 'chevron-down', 'text/muted', 12);
  const right = F(s, { name: 'Main column', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v' });
  let bar = null;
  if (!o.noTop) {
    bar = F(right, { name: 'Top bar', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', g: 6, p: [0, 2, 0, 6] });
    const crumbs = o.crumbs || [o.title || 'New chat'];
    const bc = F(bar, { name: 'Breadcrumb', w: 100, h: 20, W: 'hug', dir: 'h', ai: 'center', g: 6 });
    crumbs.forEach((c, i) => { if (i) I(bc, 'chevron-right', 'text/muted', 11); T(bc, c, i === crumbs.length - 1 ? 'Body/Medium' : 'Body', { c: i === crumbs.length - 1 ? 'text/primary' : 'text/muted' }); });
    spacer(bar);
    if (o.actions) o.actions(bar);
    rolePill(bar, o.role || 'ANALYST');
  }
  const surface = F(right, { name: 'Content surface', w: 100, h: 100, W: 'fill', H: 'fill', fill: 'bg/surface', stroke: 'border/shell', r: 12, dir: 'h', clipC: true, effects: SURFACE_FX });
  const content = F(surface, { name: 'Content', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', clipC: true });
  let panel = null;
  if (o.right) panel = F(surface, { name: 'Right panel', w: o.rightW || 520, h: 100, H: 'fill', dir: 'v', stroke: 'border/default', strokeSides: [0, 0, 0, 1], clipC: true });
  LAST = { content, inspector: panel, panel, screen: s, surface, bar };
  return LAST;
}
