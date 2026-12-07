// Responsive shells: phone (compact) and tablet (medium) frames, bottom tab bar, navigation rail, sheets.
// Breakpoints follow where the content stops working, not device names:
//   Compact  < 640   one column, bottom tab bar, inspectors and menus become sheets
//   Medium   640–1023 navigation rail, two columns, inspectors become sheets or drawers
//   Expanded 1024–1279 sidebar collapsed to the rail, inspectors open as drawers over content
//   Wide     ≥ 1280  the desktop layout as drawn on the Screens pages
import { F, T, I, U, R, set, cmd, ref } from './lib.mjs';

/** Compact type: the desktop scale is dense (body 12); phones read at 14/20, captions 12/16, titles 16/22. */
export const MTY = { title: [16, 22, 'Medium'], body: [14, 20, 'Regular'], bodyM: [14, 20, 'Medium'], cap: [12, 16, 'Regular'], capM: [12, 16, 'Medium'] };
export function MT(parent, text, kind = 'body', o = {}) {
  const base = kind.startsWith('cap') ? (kind === 'capM' ? 'Caption/Medium' : 'Caption') : (kind === 'title' || kind === 'bodyM' ? 'Body/Medium' : 'Body');
  const t = T(parent, text, base, o);
  const [size, lh, fs] = MTY[kind];
  cmd('node.set', { ids: [ref(t)], props: { fontSize: size, lineHeight: lh, fontStyle: fs, ...(o.trunc ? { height: lh } : {}) } });
  return t;
}

export const PHONE = { w: 390, h: 844 };
export const TABLET = { w: 820, h: 1180 };
export const TAP = 44; // minimum touch target

// ---------- board placement: rows of frames with a caption ----------
let cx = 0, cy = 0, rowH = 0;
export function reset() { cx = 0; cy = 0; rowH = 0; }
/** Start a new row on the board with a title and a one-line note. */
export function boardRow(title, note) {
  if (rowH) { cy += rowH + 120; }
  cx = 0; rowH = 0;
  const c = F(null, { name: 'Row · ' + title, x: 0, y: cy, w: 1200, h: 40, dir: 'v', g: 4, H: 'hug' });
  T(c, title, 'Title/Page', { c: 'text/primary' });
  if (note) T(c, note, 'Body', { c: 'text/secondary', w: 1200 });
  cy += 72;
}
function place(w, h) { const p = { x: cx, y: cy }; cx += w + 80; rowH = Math.max(rowH, h); return p; }

// ---------- small parts ----------
function statusBar(parent, h = 44) {
  const b = F(parent, { name: 'Status bar', w: 100, h, W: 'fill', dir: 'h', ai: 'center', p: [0, 24, 0, 28] });
  T(b, '9:41', 'Body/Medium', { tnum: true });
  F(b, { name: 'spacer', w: 1, h: 1, W: 'fill' });
  const r = F(b, { name: 'System', w: 60, h: 16, W: 'hug', dir: 'h', g: 6, ai: 'center' });
  I(r, 'signal', 'text/primary', 14); I(r, 'wifi', 'text/primary', 14); I(r, 'battery-full', 'text/primary', 16);
  return b;
}
/** A 44×44 touch target around an icon. */
export function tapIcon(parent, icon, o = {}) {
  const t = F(parent, { name: 'Tap · ' + (o.label || icon), w: TAP, h: TAP, r: 10, dir: 'h', ai: 'center', jc: 'center', fill: o.fill || null, stroke: o.stroke || null });
  I(t, icon, o.c || 'text/secondary', o.size || 20);
  return t;
}
/** Labelled touch button (min height 44). kind: 'primary'|'secondary'|'ghost'|'danger' */
export function tapBtn(parent, label, o = {}) {
  const kind = o.kind || 'secondary';
  const fill = kind === 'primary' ? 'action/primary' : kind === 'danger' ? 'status/danger' : kind === 'ghost' ? null : 'bg/surface';
  const c = kind === 'primary' || kind === 'danger' ? 'text/inverse' : 'text/primary';
  const b = F(parent, { name: 'Button · ' + label, w: o.w || 100, h: TAP, W: o.W || 'hug', dir: 'h', g: 8, ai: 'center', jc: 'center', p: [0, 16], r: 10, fill,
    stroke: kind === 'secondary' ? 'border/strong' : null });
  if (o.icon) I(b, o.icon, c, 18);
  MT(b, label, 'bodyM', { c });
  return b;
}

/** App bar: leading (back or menu), title + subtitle, trailing actions. */
function appBar(parent, o) {
  const lead = o.back || o.menu !== false;
  const b = F(parent, { name: 'App bar', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 4, p: [0, 8, 0, lead ? 4 : 16], stroke: o.flat ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
  if (o.back) tapIcon(b, 'chevron-left', { label: 'Back', c: 'text/primary', size: 22 });
  else if (o.menu !== false) tapIcon(b, 'menu', { label: 'Menu', c: 'text/primary', size: 22 });
  const t = F(b, { name: 'Title', w: 100, h: 40, W: 'fill', dir: 'v', jc: 'center', g: 0 });
  MT(t, o.title || '', 'title', { trunc: true });
  if (o.subtitle) MT(t, o.subtitle, 'cap', { c: 'text/muted', trunc: true });
  for (const a of o.actions || []) Array.isArray(a) ? tapIcon(b, a[0], { label: a[0], c: a[1] }) : tapIcon(b, a, { label: a });
  return b;
}

/** Bottom tab bar: 56 px of tabs over the 34 px home-indicator safe area. tabs: [[label, icon]], active: label */
function tabBar(parent, tabs, active) {
  const bar = F(parent, { name: 'Tab bar', w: 100, h: 90, W: 'fill', dir: 'v', fill: 'bg/surface', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
  const row = F(bar, { name: 'Tabs', w: 100, h: 56, W: 'fill', dir: 'h', ai: 'center', p: [4, 4, 0, 4] });
  for (const [label, icon, badge] of tabs) {
    const on = label === active;
    const t = F(row, { name: 'Tab · ' + label, w: 60, h: 52, W: 'fill', dir: 'v', ai: 'center', jc: 'center', g: 3 });
    const pill = F(t, { name: 'Indicator', w: 52, h: 26, r: 13, fill: on ? 'accent/lake-subtle' : null, dir: 'h', ai: 'center', jc: 'center' });
    I(pill, icon, on ? 'accent/lake' : 'text/muted', 20);
    if (badge) { const d = F(pill, { name: 'Badge', w: 16, h: 16, r: 8, fill: 'status/danger', dir: 'h', ai: 'center', jc: 'center', x: 32, y: -2, absolute: true }); T(d, String(badge), 'Caption/Medium', { c: 'text/inverse' }); }
    MT(t, label, on ? 'capM' : 'cap', { c: on ? 'text/primary' : 'text/muted' });
  }
  homeIndicator(bar);
  return bar;
}
function homeIndicator(parent) {
  const h = F(parent, { name: 'Home indicator', w: 100, h: 34, W: 'fill', dir: 'h', ai: 'center', jc: 'center' });
  R(h, { w: 134, h: 5, r: 3, fill: 'text/primary', name: 'Handle' });
}

export const SPACE_TABS = [['Home', 'house'], ['Data', 'database'], ['Monitor', 'activity'], ['Astro', 'sparkles'], ['Menu', 'menu']];
export const STUDIO_TABS = [['Chat', 'message-square'], ['News', 'newspaper'], ['Dashboards', 'layout-dashboard'], ['Files', 'folder'], ['More', 'ellipsis']];

/**
 * Phone screen 390×844. o: { app: 'space'|'studio', title, subtitle, back, menu, actions:[icons], tab (active tab label),
 *   tabs (override), noTabs, flat, bg, noAppBar, footer (fn(footerFrame) for a pinned composer/action bar instead of tabs) }
 * Returns { s, content, bar, footer }.
 */
export function phone(name, o = {}) {
  const p = place(PHONE.w, PHONE.h);
  const s = F(null, { name, x: p.x, y: p.y, w: PHONE.w, h: PHONE.h, r: 28, fill: o.bg || 'bg/surface', stroke: 'border/strong', dir: 'v', clipC: true });
  statusBar(s);
  if (!o.noAppBar) appBar(s, o);
  const content = F(s, { name: 'Content', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: o.g ?? 12, p: o.p ?? [12, 16, 16, 16], clipC: true, fill: o.contentBg || null });
  let footer = null, bar = null;
  if (o.footer) {
    footer = F(s, { name: 'Footer', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'v', g: 8, p: [8, 12, 0, 12], fill: 'bg/surface', stroke: 'border/default', strokeSides: [1, 0, 0, 0] });
    o.footer(footer); homeIndicator(footer);
  } else if (!o.noTabs) bar = tabBar(s, o.tabs || (o.app === 'studio' ? STUDIO_TABS : SPACE_TABS), o.tab);
  else homeIndicator(s);
  return { s, content, bar, footer };
}

export const SPACE_RAIL = [['Home', 'house'], ['Workspaces', 'file-code'], ['Explorer', 'database'], ['Agents', 'brain-circuit'], ['Semantics', 'shapes'], ['Monitor', 'activity'], ['Govern', 'shield'], ['Admin', 'settings']];
export const STUDIO_RAIL = [['New chat', 'square-pen'], ['News', 'newspaper'], ['Dashboards', 'layout-dashboard'], ['Artifacts', 'library-big'], ['My files', 'folder'], ['Capabilities', 'blocks']];

/**
 * Tablet screen 820×1180 (medium): navigation rail 76 px with labels, top bar, one content surface.
 * o: { app, title, crumbs, active (rail label), actions: fn(bar), astro } Returns { s, content, top, main }.
 */
export function tablet(name, o = {}) {
  const p = place(TABLET.w, TABLET.h);
  const s = F(null, { name, x: p.x, y: p.y, w: TABLET.w, h: TABLET.h, r: 24, fill: 'bg/canvas', stroke: 'border/strong', dir: 'v', clipC: true });
  const sb = F(s, { name: 'Status bar', w: 100, h: 28, W: 'fill', dir: 'h', ai: 'center', p: [0, 24] });
  T(sb, '9:41  Tue 1 Dec', 'Caption/Medium', { tnum: true }); F(sb, { name: 'spacer', w: 1, h: 1, W: 'fill' });
  const sy = F(sb, { name: 'System', w: 60, h: 14, W: 'hug', dir: 'h', g: 6, ai: 'center' }); I(sy, 'wifi', 'text/primary', 13); I(sy, 'battery-full', 'text/primary', 15);
  const body = F(s, { name: 'Body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'h', p: [0, 8, 8, 0], g: 0 });
  const rail = F(body, { name: 'Navigation rail', w: 76, h: 100, H: 'fill', dir: 'v', ai: 'center', g: 4, p: [8, 0, 12, 0] });
  const logo = F(rail, { name: 'Logo', w: 44, h: 44, dir: 'h', ai: 'center', jc: 'center' }); U(logo, 'Logo mark');
  F(rail, { name: 'gap', w: 4, h: 8 });
  for (const [label, icon] of (o.app === 'studio' ? STUDIO_RAIL : SPACE_RAIL)) {
    const on = label === o.active;
    const it = F(rail, { name: 'Rail · ' + label, w: 72, h: 56, dir: 'v', ai: 'center', jc: 'center', g: 4 });
    const pill = F(it, { name: 'Indicator', w: 52, h: 30, r: 15, fill: on ? 'bg/surface' : null, stroke: on ? 'border/default' : null, dir: 'h', ai: 'center', jc: 'center' });
    I(pill, icon, on ? 'accent/lake' : 'text/secondary', 20);
    T(it, label, on ? 'Caption/Medium' : 'Caption', { c: on ? 'text/primary' : 'text/muted' });
  }
  F(rail, { name: 'spacer', w: 1, h: 1, H: 'fill' });
  U(rail, 'Avatar', { Size: '32', Tone: 'Lake', Initials: 'DF' });
  const main = F(body, { name: 'Main column', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: 0 });
  const top = F(main, { name: 'Top bar', w: 100, h: 52, W: 'fill', dir: 'h', ai: 'center', g: 8, p: [0, 4, 0, 8] });
  const tt = F(top, { name: 'Title', w: 100, h: 40, W: 'fill', dir: 'v', jc: 'center' });
  if (o.crumbs) T(tt, o.crumbs.join(' › '), 'Caption', { c: 'text/muted', trunc: true });
  T(tt, o.title || '', 'Title/Section', { trunc: true });
  if (o.actions) o.actions(top);
  tapIcon(top, 'search', { label: 'Search' });
  if (o.app !== 'studio') tapIcon(top, 'sparkles', { label: 'Astro', c: o.astro ? 'accent/lake' : 'text/secondary', fill: o.astro ? 'accent/lake-subtle' : null });
  const surface = F(main, { name: 'Content surface', w: 100, h: 100, W: 'fill', H: 'fill', fill: 'bg/surface', stroke: 'border/shell', r: 14, dir: 'h', clipC: true });
  const content = F(surface, { name: 'Content', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: o.g ?? 12, p: o.p ?? [16, 20], clipC: true });
  return { s, content, top, main, surface };
}

/** Bottom sheet over a phone or tablet frame: scrim, grabber, title. Returns the sheet body. */
export function sheet(frame, o = {}) {
  const W = o.W || PHONE.w, H = o.H || PHONE.h, h = o.h || 420;
  R(frame, { name: 'Scrim', w: W, h: H, x: 0, y: 0, fill: '#18181B52', absolute: true });
  const sh = F(frame, { name: 'Sheet · ' + (o.title || ''), x: o.x ?? 0, y: H - h, w: o.w || W, h, absolute: true, fill: 'bg/surface', r: 20, dir: 'v', clipC: true,
    effects: [{ type: 'dropShadow', color: '#18181B29', offset: [0, -4], radius: 24 }] });
  const g = F(sh, { name: 'Grabber', w: 100, h: 20, W: 'fill', dir: 'h', ai: 'center', jc: 'center' }); R(g, { w: 36, h: 5, r: 3, fill: 'border/strong', name: 'Handle' });
  if (o.title) {
    const hd = F(sh, { name: 'Sheet header', w: 100, h: 44, W: 'fill', dir: 'h', ai: 'center', p: [0, 8, 0, 20] });
    MT(hd, o.title, 'title'); F(hd, { name: 'spacer', w: 1, h: 1, W: 'fill' }); tapIcon(hd, 'x', { label: 'Close' });
  }
  const body = F(sh, { name: 'Sheet body', w: 100, h: 100, W: 'fill', H: 'fill', dir: 'v', g: o.g ?? 4, p: o.p ?? [4, 12, 34, 12] });
  return body;
}

/** A list row sized for touch (min 52). */
export function touchRow(parent, o) {
  const r = F(parent, { name: 'Row · ' + o.title, w: 100, h: o.h || 56, W: 'fill', dir: 'h', ai: 'center', g: 12, p: [0, 4], stroke: o.last ? null : 'border/subtle', strokeSides: [0, 0, 1, 0] });
  if (o.icon) U(r, 'Icon tile', { Tone: o.tone || 'lake', Size: '32', Icon: o.icon });
  if (o.avatar) U(r, 'Avatar', { Size: '32', Tone: o.avatar[1], Initials: o.avatar[0] });
  const t = F(r, { name: 'Text', w: 100, h: 40, W: 'fill', dir: 'v', jc: 'center', g: 1 });
  MT(t, o.title, 'bodyM', { trunc: true });
  if (o.sub) MT(t, o.sub, 'cap', { c: 'text/muted', trunc: true });
  if (o.right) o.right(r);
  else if (o.chevron !== false) I(r, 'chevron-right', 'text/muted', 16);
  return r;
}
