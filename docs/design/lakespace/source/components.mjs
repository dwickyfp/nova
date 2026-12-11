// LakeSpace v2 component library. Built from scratch on the v2 rules:
// Geist, two weights (Regular / Medium), colour carries hierarchy, no bold anywhere.
import { cmd, ref, F, T, R, V, I, ICON, COMP, OV, C, hex, set } from './lib.mjs';

let cx = 0, cy = 0, rowH = 0, PAGE;
const GAPX = 32, GAPY = 40, MAXW = 1840;
function place(w, h) {
  if (cx + w > MAXW) { cx = 0; cy += rowH + GAPY; rowH = 0; }
  const p = { x: cx, y: cy }; cx += w + GAPX; rowH = Math.max(rowH, h); return p;
}
function newRow(label, note) {
  cx = 0; cy += rowH + GAPY + 84; rowH = 0;
  T(PAGE, label, 'Title/Section', { x: 0, y: cy - 84, name: 'Group label' });
  if (note) T(PAGE, note, 'Caption', { c: 'text/muted', x: 0, y: cy - 62, name: 'Group note' });
}
function single(name, w, h, frameOpts, build) {
  const pos = place(w, h);
  const f = F(PAGE, { name, w, h, ...pos, ...frameOpts });
  const b = build(f) || {};
  cmd('component.create', { ids: [ref(f)] });
  addProps(f, [b]);
  COMP[name] = { as: f, w, h };
  return f;
}
function variants(name, list, after) {
  const items = [];
  const startX = cx, startY = cy;
  let x = 0, y = 0, maxH = 0;
  const perRow = Math.max(1, Math.min(list.length, Math.floor(1700 / (list[0].w + 16))));
  list.forEach((it, i) => {
    if (i && i % perRow === 0) { x = 0; y += maxH + 16; maxH = 0; }
    const vname = Object.entries(it.v).map(([k, v]) => `${k}=${v}`).join(', ');
    const f = F(PAGE, { name: vname, w: it.w, h: it.h, x: startX + x, y: startY + y, ...it.opts });
    const b = it.build(f, it.v) || {};
    cmd('component.create', { ids: [ref(f)] });
    items.push({ f, b });
    x += it.w + 16; maxH = Math.max(maxH, it.h);
  });
  const setAs = cmd('component.combineVariants', { ids: items.map((i) => ref(i.f)) }); // rebrand-r8: keep (FigCraft command name)
  set(setAs, { name });
  cx = 0; cy = startY + y + maxH + 60 + GAPY; rowH = 0;
  addProps(setAs, items.map((i) => i.b));
  COMP[name] = { as: setAs, after, w: list[0].w, h: list[0].h };
  return setAs;
}
function addProps(target, builds) {
  const first = builds[0];
  for (const kind of ['texts', 'swaps', 'bools']) {
    const type = { texts: 'text', swaps: 'instanceSwap', bools: 'boolean' }[kind];
    for (const [prop, layer] of Object.entries(first[kind] || {})) {
      const p = { id: ref(target), name: prop, type, layer: ref(layer) };
      if (type === 'boolean') p.default = first.boolDefaults?.[prop] ?? true;
      cmd('component.addProperty', p);
      builds.slice(1).forEach((b) => {
        const l = b[kind]?.[prop];
        if (l) cmd('component.bindProperty', { layer: ref(l), property: prop, field: { texts: 'characters', swaps: 'mainComponent', bools: 'visible' }[kind] });
      });
    }
  }
}
const glyph = (as, token) => OV.push({ ref: as, select: 'glyph', props: { strokes: [hex(token)] } });

export const TONES = { Neutral: 'status/neutral', Success: 'status/success', Warning: 'status/warning', Danger: 'status/danger', Info: 'status/info' };
export const TILES = ['lake', 'green', 'amber', 'rose', 'teal', 'slate'];
const POP = [{ type: 'dropShadow', color: '#18181B1A', offset: [0, 8], radius: 24 }];

export function buildComponents(page) {
  PAGE = page; cx = 0; cy = 40; rowH = 0;

  // ---------------- Actions ----------------
  newRow('Buttons', 'Label is Medium. One Primary (lake) per view.');
  const BK = {
    Primary: { fill: 'action/primary', c: 'text/inverse', stroke: null, ic: 'text/inverse' },
    Secondary: { fill: 'bg/surface', c: 'text/primary', stroke: 'border/strong', ic: 'text/secondary' },
    Ghost: { fill: null, c: 'text/secondary', stroke: null, ic: 'text/secondary' },
    Danger: { fill: 'status/danger', c: 'text/inverse', stroke: null, ic: 'text/inverse' },
  };
  const btn = [];
  for (const size of ['md', 'sm']) for (const [kind, k] of Object.entries(BK)) {
    const md = size === 'md';
    btn.push({ v: { Kind: kind, Size: size }, w: 96, h: md ? 26 : 22, opts: { fill: k.fill, stroke: k.stroke, dir: 'h', g: md ? 5 : 4,
      p: md ? [0, 10, 0, 8] : [0, 8, 0, 6], ai: 'center', jc: 'center', r: 8, W: 'hug' },
    build: (f) => {
      const ic = I(f, 'plus', k.ic, md ? 14 : 12);
      const t = T(f, kind === 'Danger' ? 'Delete' : 'Button', md ? 'Body/Medium' : 'Caption/Medium', { c: k.c, name: 'Label' });
      return { texts: { Label: t }, swaps: { Icon: ic }, bools: { 'Show icon': ic } };
    } });
  }
  variants('Button', btn, (as, props) => { const k = BK[props.Kind || 'Primary']; if (k.ic !== 'text/secondary') glyph(as, k.ic); });

  const ib = [];
  for (const size of ['md', 'sm']) for (const kind of ['Secondary', 'Ghost']) {
    const s = size === 'md' ? 26 : 22;
    ib.push({ v: { Kind: kind, Size: size }, w: s, h: s, opts: { fill: kind === 'Secondary' ? 'bg/surface' : null,
      stroke: kind === 'Secondary' ? 'border/strong' : null, dir: 'h', ai: 'center', jc: 'center', r: 8 },
    build: (f) => ({ swaps: { Icon: I(f, 'ellipsis', 'text/secondary', size === 'md' ? 14 : 13) } }) });
  }
  variants('Icon button', ib);

  // ---------------- Inputs ----------------
  newRow('Inputs', 'Labels are Caption Regular in the secondary colour. Values are Body. Focus is a lake ring.');
  const inp = [];
  for (const st of ['Default', 'Filled', 'Focus', 'Error', 'Disabled']) inp.push({ v: { State: st }, w: 240, h: 26,
    opts: { fill: st === 'Disabled' ? 'bg/muted' : 'bg/surface', stroke: st === 'Focus' ? 'accent/lake' : st === 'Error' ? 'status/danger' : 'border/strong',
      dir: 'h', g: 6, p: [0, 8], ai: 'center', r: 8,
      effects: st === 'Focus' ? [{ type: 'dropShadow', color: '#1A66CC2E', offset: [0, 0], radius: 0, spread: 3 }] : undefined },
    build: (f) => {
      const ic = I(f, 'search', 'text/muted', 13);
      const filled = st === 'Focus' || st === 'Filled';
      const t = T(f, filled ? 'orders_2026' : 'Search', 'Body', { c: filled ? 'text/primary' : st === 'Disabled' ? 'text/disabled' : 'text/muted', name: 'Value', W: 'fill' });
      return { texts: { Value: t }, swaps: { Icon: ic }, bools: { 'Show icon': ic } };
    } });
  variants('Input', inp);

  single('Search field', 220, 26, { fill: 'bg/surface', stroke: 'border/shell', dir: 'h', g: 6, p: [0, 5, 0, 8], ai: 'center', r: 7 }, (f) => {
    I(f, 'search', 'text/muted', 13);
    const t = T(f, 'Search', 'Body', { c: 'text/muted', name: 'Placeholder', W: 'fill' });
    const k = F(f, { name: 'Kbd', w: 24, h: 16, fill: 'bg/muted', r: 4, dir: 'h', ai: 'center', jc: 'center', p: [0, 5], W: 'hug' });
    T(k, '⌘K', 'Caption', { c: 'text/muted' });
    return { texts: { Placeholder: t } };
  });
  single('Select', 200, 28, { fill: 'bg/surface', stroke: 'border/strong', dir: 'h', g: 6, p: [0, 8, 0, 10], ai: 'center', r: 8 }, (f) => {
    const t = T(f, 'Welcome · single column', 'Body', { name: 'Value', W: 'fill', trunc: true });
    I(f, 'chevron-down', 'text/muted', 14);
    return { texts: { Value: t } };
  });
  single('Field', 280, 48, { dir: 'v', g: 6 }, (f) => {
    const l = T(f, 'Subject line', 'Caption', { c: 'text/secondary', name: 'Label' });
    const i = F(f, { name: 'Control', w: 280, h: 28, W: 'fill', fill: 'bg/surface', stroke: 'border/strong', r: 8, dir: 'h', p: [0, 10], ai: 'center' });
    const v = T(i, "You're in. Here's what to read first", 'Body', { name: 'Value', W: 'fill', trunc: true });
    return { texts: { Label: l, Value: v } };
  });
  single('Textarea', 320, 68, { fill: 'bg/surface', stroke: 'border/strong', dir: 'v', p: [8, 10], r: 8 }, (f) => {
    const t = T(f, 'Describe what this agent should answer', 'Body', { c: 'text/muted', name: 'Value', w: 300 });
    return { texts: { Value: t } };
  });
  const cb = [];
  for (const st of ['Off', 'On', 'Mixed']) cb.push({ v: { Checked: st }, w: 16, h: 16,
    opts: { fill: st === 'Off' ? 'bg/surface' : 'action/primary', stroke: st === 'Off' ? 'border/strong' : null, r: 4, dir: 'h', ai: 'center', jc: 'center' },
    build: (f) => { if (st !== 'Off') { const i = I(f, st === 'On' ? 'check' : 'minus', 'text/inverse', 12); } } });
  variants('Checkbox', cb, (as, p) => { if (p.Checked && p.Checked !== 'Off') glyph(as, 'text/inverse'); });
  const rd = [];
  for (const st of ['Off', 'On']) rd.push({ v: { Selected: st }, w: 16, h: 16,
    opts: { fill: st === 'On' ? 'action/primary' : 'bg/surface', stroke: st === 'On' ? null : 'border/strong', r: 8, dir: 'h', ai: 'center', jc: 'center' },
    build: (f) => { if (st === 'On') R(f, { type: 'ellipse', w: 6, h: 6, fill: 'bg/surface', name: 'Dot' }); } });
  variants('Radio', rd);
  const sw = [];
  for (const st of ['Off', 'On']) sw.push({ v: { On: st }, w: 30, h: 18,
    opts: { fill: st === 'On' ? 'accent/lake' : 'border/strong', r: 9, dir: 'h', p: 2, ai: 'center', jc: st === 'On' ? 'max' : 'min' },
    build: (f) => { R(f, { type: 'ellipse', w: 14, h: 14, fill: 'bg/surface', name: 'Knob' }); } });
  variants('Switch', sw);

  // ---------------- Status and labels ----------------
  newRow('Status, chips and identity', 'Status pills are a dot and a Regular label. Colour is never the only signal.');
  const bd = [];
  const bl = { Neutral: 'Draft', Success: 'Active', Warning: 'Paused', Danger: 'Failed', Info: 'Running' };
  for (const [tone, tk] of Object.entries(TONES)) bd.push({ v: { Tone: tone }, w: 70, h: 18,
    opts: { fill: tk + '-bg', dir: 'h', g: 5, p: [0, 8, 0, 7], ai: 'center', r: 10, W: 'hug' },
    build: (f) => {
      const d = R(f, { type: 'ellipse', w: 6, h: 6, fill: tk, name: 'Dot' });
      const t = T(f, bl[tone], 'Caption', { c: tk, name: 'Label' });
      return { texts: { Label: t }, bools: { 'Show dot': d } };
    } });
  variants('Badge', bd);

  const tr = [];
  for (const [d, tk, ic] of [['Up', 'status/success', 'arrow-up-right'], ['Down', 'status/danger', 'arrow-down-right'], ['Flat', 'status/neutral', 'minus']])
    tr.push({ v: { Direction: d }, w: 64, h: 18, opts: { fill: tk + '-bg', dir: 'h', g: 2, p: [0, 6, 0, 4], ai: 'center', r: 6, W: 'hug' },
      build: (f) => { I(f, ic, tk, 12); return { texts: { Value: T(f, d === 'Down' ? '−2.1%' : d === 'Up' ? '+18.4%' : '0%', 'Caption/Medium', { c: tk, name: 'Value', tnum: true }) } }; } });
  variants('Trend', tr, (as, p) => glyph(as, { Up: 'status/success', Down: 'status/danger', Flat: 'status/neutral' }[p.Direction || 'Up']));

  single('Chip', 160, 20, { fill: 'bg/surface', stroke: 'border/default', dir: 'h', g: 5, p: [0, 8, 0, 6], ai: 'center', r: 6, W: 'hug' }, (f) => {
    const ic = I(f, 'zap', 'text/muted', 12);
    const k = T(f, 'Trigger', 'Caption', { c: 'text/muted', name: 'Key' });
    const v = T(f, 'Joins your list', 'Caption', { c: 'text/primary', name: 'Value' });
    return { texts: { Key: k, Value: v }, swaps: { Icon: ic }, bools: { 'Show icon': ic } };
  });
  single('Tag', 64, 18, { fill: 'bg/muted', dir: 'h', p: [0, 6], ai: 'center', r: 6, W: 'hug' }, (f) => {
    return { texts: { Label: T(f, 'ANALYST', 'Caption', { c: 'text/secondary', name: 'Label' }) } };
  });
  single('Count', 20, 16, { fill: 'bg/muted', dir: 'h', p: [0, 6], ai: 'center', jc: 'center', r: 9, W: 'hug' }, (f) => {
    return { texts: { Value: T(f, '12', 'Caption', { c: 'text/secondary', name: 'Value', tnum: true }) } };
  });
  single('Kbd', 20, 16, { fill: 'bg/muted', dir: 'h', p: [0, 5], ai: 'center', jc: 'center', r: 5, W: 'hug' }, (f) => {
    return { texts: { Keys: T(f, '⌘K', 'Caption', { c: 'text/muted', name: 'Keys' }) } };
  });
  const avT = { Lake: ['#E2ECFA', '#1553A8'], Green: ['#E3F5EA', '#15803D'], Amber: ['#FDEFD9', '#B45309'], Rose: ['#FCE7F1', '#BE185D'], Slate: ['#ECECEF', '#52525B'] };
  const av = [];
  for (const size of [20, 24, 32]) for (const [tone, [bg, fg]] of Object.entries(avT)) av.push({ v: { Size: String(size), Tone: tone }, w: size, h: size,
    opts: { fill: bg, r: size / 2, dir: 'h', ai: 'center', jc: 'center' },
    build: (f) => ({ texts: { Initials: T(f, 'AM', 'Caption/Medium', { c: fg, name: 'Initials' }) } }) });
  variants('Avatar', av);

  const tiles = [];
  for (const size of [28, 32, 24]) for (const t of TILES) tiles.push({ v: { Tone: t, Size: String(size) }, w: size, h: size,
    opts: { fill: `tile/${t}-bg`, r: size === 24 ? 6 : 8, dir: 'h', ai: 'center', jc: 'center' },
    build: (f) => ({ swaps: { Icon: I(f, 'database', `tile/${t}`, size === 24 ? 14 : 16) } }) });
  variants('Icon tile', tiles, (as, p) => glyph(as, `tile/${(p.Tone || 'lake')}`));

  // ---------------- Navigation ----------------
  newRow('Navigation', 'Active item: primary Medium on a white pill, lake icon. Inactive: secondary Regular. Tabs: Medium + ink underline when active. Editor tabs: open files, raised white when active, dot when unsaved.');
  const nav = [];
  for (const st of ['Default', 'Active']) nav.push({ v: { State: st }, w: 196, h: 26,
    opts: { fill: st === 'Active' ? 'bg/surface' : null, r: 7, dir: 'h', g: 8, p: [0, 8, 0, 8], ai: 'center',
      effects: st === 'Active' ? [{ type: 'dropShadow', color: '#1B2A4514', offset: [0, 1], radius: 2 }] : undefined },
    build: (f) => {
      const ic = I(f, 'file-code', st === 'Active' ? 'accent/lake' : 'text/muted', 14);
      const t = T(f, 'Workspaces', st === 'Active' ? 'Body/Medium' : 'Body', { c: st === 'Active' ? 'text/primary' : 'text/secondary', name: 'Label', W: 'fill' });
      const n = T(f, '18.4k', 'Caption', { c: 'text/muted', name: 'Count', tnum: true });
      return { texts: { Label: t, Count: n }, swaps: { Icon: ic }, bools: { 'Show count': n }, boolDefaults: { 'Show count': false } };
    } });
  variants('Nav item', nav, (as, p) => glyph(as, p.State === 'Active' ? 'accent/lake' : 'text/muted'));

  const ng = [];
  for (const st of ['Open', 'Closed']) ng.push({ v: { State: st }, w: 196, h: 26,
    opts: { r: 7, dir: 'h', g: 8, p: [0, 8, 0, 8], ai: 'center' },
    build: (f) => {
      const ic = I(f, 'database', 'text/muted', 14);
      const t = T(f, 'Data', 'Body', { c: 'text/secondary', name: 'Label', W: 'fill' });
      I(f, st === 'Open' ? 'chevron-down' : 'chevron-right', 'text/muted', 12);
      return { texts: { Label: t }, swaps: { Icon: ic } };
    } });
  variants('Nav group', ng, (as) => glyph(as, 'text/muted'));

  const tab = [];
  for (const st of ['Default', 'Active']) tab.push({ v: { State: st }, w: 80, h: 32,
    opts: { dir: 'h', g: 5, p: [0, 0], ai: 'center', W: 'hug', stroke: st === 'Active' ? 'ink' : null, sw: 2, strokeSides: [0, 0, 2, 0] },
    build: (f) => {
      const t = T(f, 'Content', st === 'Active' ? 'Body/Medium' : 'Body', { c: st === 'Active' ? 'text/primary' : 'text/secondary', name: 'Label' });
      const n = T(f, '24', 'Caption', { c: 'text/muted', name: 'Count', tnum: true });
      return { texts: { Label: t, Count: n }, bools: { 'Show count': n }, boolDefaults: { 'Show count': false } };
    } });
  variants('Tab', tab);

  const et = [];
  for (const st of ['Default', 'Active']) et.push({ v: { State: st }, w: 150, h: 24,
    opts: { dir: 'h', g: 4, p: [0, 6, 0, 10], ai: 'center', r: 8, fill: st === 'Active' ? 'bg/surface' : null, stroke: st === 'Active' ? 'border/default' : null,
      effects: st === 'Active' ? [{ type: 'dropShadow', color: '#18181B0D', offset: [0, 1], radius: 2 }] : undefined },
    build: (f) => {
      const ic = I(f, 'file-code', st === 'Active' ? 'text/secondary' : 'text/muted', 13);
      const t = T(f, 'orders_by_region.sql', st === 'Active' ? 'Body/Medium' : 'Body', { c: st === 'Active' ? 'text/primary' : 'text/secondary', name: 'Label', W: 'fill', trunc: true });
      const d = R(f, { w: 6, h: 6, r: 3, fill: 'text/muted', name: 'Unsaved' });
      const m = I(f, 'ellipsis-vertical', 'text/muted', 12);
      const x = I(f, 'x', 'text/muted', 12);
      return { texts: { Label: t }, swaps: { Icon: ic }, bools: { Unsaved: d, 'Show menu': m, 'Show close': x }, boolDefaults: { Unsaved: false, 'Show menu': false, 'Show close': true } };
    } });
  variants('Editor tab', et, (as, p) => glyph(as, p.State === 'Active' ? 'text/secondary' : 'text/muted'));

  const seg = [];
  for (const st of ['Default', 'Active']) seg.push({ v: { State: st }, w: 72, h: 22,
    opts: { fill: st === 'Active' ? 'bg/surface' : null, r: 6, dir: 'h', g: 5, p: [0, 8], ai: 'center', jc: 'center', W: 'hug',
      effects: st === 'Active' ? [{ type: 'dropShadow', color: '#18181B14', offset: [0, 1], radius: 2 }] : undefined },
    build: (f) => {
      const t = T(f, 'Active', st === 'Active' ? 'Caption/Medium' : 'Caption', { c: st === 'Active' ? 'text/primary' : 'text/secondary', name: 'Label' });
      const n = T(f, '4', 'Caption', { c: 'text/muted', name: 'Count', tnum: true });
      return { texts: { Label: t, Count: n }, bools: { 'Show count': n } };
    } });
  variants('Segment', seg);

  single('Breadcrumb', 220, 20, { dir: 'h', g: 6, ai: 'center', W: 'hug' }, (f) => {
    I(f, 'layout-grid', 'text/muted', 14);
    const a = T(f, 'Workspace', 'Body', { c: 'text/muted', name: 'Parent' });
    I(f, 'chevron-right', 'text/muted', 12);
    const b = T(f, 'Automations', 'Body/Medium', { name: 'Current' });
    return { texts: { Parent: a, Current: b } };
  });
  single('Filter chip', 96, 22, { fill: 'bg/surface', stroke: 'border/strong', dir: 'h', g: 4, p: [0, 8, 0, 6], ai: 'center', r: 6, W: 'hug', dashes: [3, 2] }, (f) => {
    const ic = I(f, 'plus', 'text/muted', 12);
    return { texts: { Label: T(f, 'Owner', 'Caption', { c: 'text/secondary', name: 'Label' }) }, swaps: { Icon: ic } };
  });
  single('Filter chip / applied', 120, 22, { fill: 'bg/surface', stroke: 'border/default', dir: 'h', g: 4, p: [0, 4, 0, 8], ai: 'center', r: 6, W: 'hug' }, (f) => {
    const k = T(f, 'Status', 'Caption', { c: 'text/muted', name: 'Key' });
    const v = T(f, 'Active', 'Caption', { c: 'text/primary', name: 'Value' });
    I(f, 'x', 'text/muted', 12);
    return { texts: { Key: k, Value: v } };
  });

  // ---------------- Menus and feedback ----------------
  newRow('Menus and feedback', 'Floating layers are the only things with shadows.');
  const mi = [];
  for (const st of ['Default', 'Hover', 'Danger']) mi.push({ v: { State: st }, w: 220, h: 28,
    opts: { fill: st === 'Hover' ? 'bg/muted' : null, r: 6, dir: 'h', g: 8, p: [0, 8], ai: 'center' },
    build: (f) => {
      const c = st === 'Danger' ? 'status/danger' : 'text/primary';
      const ic = I(f, st === 'Danger' ? 'trash' : 'copy', st === 'Danger' ? 'status/danger' : 'text/muted', 14);
      const t = T(f, st === 'Danger' ? 'Delete' : 'Duplicate', 'Body', { c, name: 'Label', W: 'fill' });
      const k = T(f, '⌘D', 'Caption', { c: 'text/muted', name: 'Shortcut' });
      return { texts: { Label: t, Shortcut: k }, swaps: { Icon: ic }, bools: { 'Show shortcut': k } };
    } });
  variants('Menu item', mi, (as, p) => glyph(as, p.State === 'Danger' ? 'status/danger' : 'text/muted'));

  const md = [];
  for (const st of ['Default', 'Hover']) md.push({ v: { State: st }, w: 260, h: 40,
    opts: { fill: st === 'Hover' ? 'bg/muted' : null, r: 6, dir: 'h', g: 10, p: [0, 8], ai: 'center' },
    build: (f) => {
      const tile = F(f, { name: 'Tile', w: 26, h: 26, r: 7, fill: 'bg/surface', stroke: 'border/default', dir: 'h', ai: 'center', jc: 'center' });
      const ic = I(tile, 'mail', 'text/secondary', 14);
      const col = F(f, { name: 'Text', w: 100, h: 34, W: 'fill', H: 'hug', dir: 'v' });
      const t = T(col, 'Send email', 'Body/Medium', { name: 'Label' });
      const d = T(col, 'Pick a template or write one', 'Caption', { c: 'text/muted', name: 'Description' });
      const k = F(f, { name: 'Kbd', w: 18, h: 18, fill: 'bg/muted', r: 5, dir: 'h', ai: 'center', jc: 'center' });
      const kt = T(k, 'E', 'Caption', { c: 'text/muted', name: 'Key' });
      return { texts: { Label: t, Description: d, Key: kt }, swaps: { Icon: ic }, bools: { 'Show key': k } };
    } });
  variants('Menu item / described', md);

  single('Tooltip', 120, 24, { fill: 'ink', r: 8, dir: 'h', p: [0, 8], ai: 'center', W: 'hug' }, (f) => {
    return { texts: { Text: T(f, 'Copy query', 'Caption', { c: 'text/inverse', name: 'Text' }) } };
  });
  single('Toast', 340, 50, { fill: 'bg/surface', stroke: 'border/default', r: 12, dir: 'h', g: 10, p: [0, 10, 0, 14], ai: 'center', effects: POP }, (f) => {
    const ic = I(f, 'circle-check', 'status/success', 16);
    const col = F(f, { name: 'Text', dir: 'v', W: 'fill', H: 'hug', w: 200, h: 36 });
    const a = T(col, 'Changes saved', 'Body/Medium', { name: 'Title' });
    const b = T(col, 'Welcome series is live again', 'Caption', { c: 'text/muted', name: 'Body' });
    I(f, 'x', 'text/muted', 14);
    return { texts: { Title: a, Body: b }, swaps: { Icon: ic } };
  });
  COMP['Toast'].after = (as) => glyph(as, 'status/success');
  const co = [];
  for (const [tone, tk, ic] of [['Info', 'status/info', 'info'], ['Success', 'status/success', 'circle-check'], ['Warning', 'status/warning', 'triangle-alert'], ['Danger', 'status/danger', 'circle-x']])
    co.push({ v: { Tone: tone }, w: 420, h: 40, opts: { fill: tk + '-bg', r: 10, dir: 'h', g: 8, p: [10, 12], ai: 'min', H: 'hug' },
      build: (f) => { I(f, ic, tk, 16); return { texts: { Text: T(f, 'Live flow. Edits apply to readers who have not reached that step.', 'Body', { c: 'text/secondary', name: 'Text', W: 'fill' }) } }; } });
  variants('Callout', co, (as, p) => glyph(as, TONES[p.Tone || 'Info']));

  // ---------------- Data display ----------------
  newRow('Data display', 'Tables: Caption headers, Body cells, only the entity column is Medium, tabular numbers right-aligned.');
  single('Metric card', 280, 108, { fill: 'bg/surface', stroke: 'border/default', r: 12, dir: 'v', g: 8, p: [12, 14, 10, 14] }, (f) => {
    const top = F(f, { name: 'Top', w: 100, h: 24, W: 'fill', H: 'hug', dir: 'h', g: 8, ai: 'center' });
    const tile = F(top, { name: 'Tile', w: 22, h: 22, r: 6, fill: 'tile/lake-bg', dir: 'h', ai: 'center', jc: 'center' });
    const ic = I(tile, 'mail', 'tile/lake', 13);
    const t = T(top, 'Emails sent', 'Body/Medium', { name: 'Title', W: 'fill' });
    I(top, 'ellipsis', 'text/muted', 14);
    const mid = F(f, { name: 'Value row', w: 100, h: 28, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 8 });
    const v = T(mid, '12,840', 'Figure/Large', { name: 'Value', W: 'fill' });
    const trend = F(mid, { name: 'Trend', w: 60, h: 18, fill: 'status/success-bg', r: 6, dir: 'h', g: 2, p: [0, 6, 0, 4], ai: 'center', W: 'hug' });
    I(trend, 'arrow-up-right', 'status/success', 12);
    const d = T(trend, '+18.4%', 'Caption/Medium', { c: 'status/success', name: 'Delta' });
    R(f, { w: 10, h: 1, W: 'fill', fill: 'border/subtle', name: 'Divider' });
    const foot = T(f, 'Last 30 days', 'Caption', { c: 'text/muted', name: 'Footer' });
    return { texts: { Title: t, Value: v, Delta: d, Footer: foot }, swaps: { Icon: ic }, bools: { 'Show trend': trend } };
  });
  single('Table header cell', 160, 30, { dir: 'h', g: 4, p: [0, 10], ai: 'center', stroke: 'border/default', strokeSides: [0, 0, 1, 0] }, (f) => {
    const t = T(f, 'Name', 'Caption', { c: 'text/muted', name: 'Label', W: 'fill' });
    const s = I(f, 'arrow-down', 'text/muted', 12);
    return { texts: { Label: t }, bools: { 'Show sort': s }, boolDefaults: { 'Show sort': false } };
  });
  single('Table cell', 160, 34, { dir: 'h', g: 6, p: [0, 10], ai: 'center', stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] }, (f) => {
    return { texts: { Text: T(f, 'sales_db', 'Body', { name: 'Text', W: 'fill', trunc: true }) } };
  });
  single('Property row', 320, 24, { dir: 'h', g: 12, ai: 'center' }, (f) => {
    const k = T(f, 'Owner', 'Body', { c: 'text/muted', name: 'Key', w: 112 });
    const v = T(f, 'ANALYST', 'Body', { name: 'Value', W: 'fill' });
    return { texts: { Key: k, Value: v } };
  });
  single('Inline stat', 64, 30, { dir: 'v', g: 0, W: 'hug' }, (f) => {
    const l = T(f, 'Entered', 'Caption', { c: 'text/muted', name: 'Label' });
    const v = T(f, '2,140', 'Figure/Small', { name: 'Value' });
    return { texts: { Label: l, Value: v } };
  });
  single('Progress', 160, 6, { fill: 'bg/muted', r: 3, dir: 'h' }, (f) => { R(f, { w: 100, h: 6, fill: 'accent/lake', r: 3, name: 'Bar' }); });
  single('Step dots', 64, 8, { dir: 'h', g: 4, ai: 'center', W: 'hug' }, (f) => {
    for (let i = 0; i < 5; i++) R(f, { type: 'ellipse', w: 6, h: 6, fill: i < 4 ? 'accent/lake' : 'border/strong', name: 'Dot' });
  });
  single('Empty state', 360, 176, { dir: 'v', g: 10, ai: 'center', p: [24, 16] }, (f) => {
    const tile = F(f, { name: 'Tile', w: 36, h: 36, r: 10, fill: 'bg/muted', dir: 'h', ai: 'center', jc: 'center' });
    const ic = I(tile, 'inbox', 'text/secondary', 18);
    const c = F(f, { name: 'Text', w: 280, h: 40, H: 'hug', dir: 'v', g: 2, ai: 'center' });
    const t = T(c, 'No automations yet', 'Title/Section', { name: 'Title' });
    const b = T(c, 'Start from a template or build a flow from scratch.', 'Caption', { c: 'text/muted', name: 'Body', align: 'center', w: 260 });
    const bt = F(f, { name: 'Action', w: 100, h: 26, W: 'hug', fill: 'bg/surface', stroke: 'border/strong', r: 8, dir: 'h', p: [0, 10], ai: 'center' });
    const btt = T(bt, 'Browse templates', 'Body/Medium', { name: 'Action label' });
    return { texts: { Title: t, Body: b, Action: btt }, swaps: { Icon: ic } };
  });
  single('Skeleton row', 520, 52, { fill: 'bg/surface', stroke: 'border/default', r: 12, dir: 'h', g: 12, p: [0, 14], ai: 'center' }, (f) => {
    R(f, { w: 28, h: 28, r: 8, fill: 'bg/muted' });
    const c = F(f, { name: 'Lines', w: 200, h: 30, dir: 'v', g: 8 });
    R(c, { w: 140, h: 10, r: 5, fill: 'bg/emphasis' }); R(c, { w: 200, h: 8, r: 4, fill: 'bg/muted' });
    F(f, { name: 'sp', w: 10, h: 10, W: 'fill' });
    R(f, { w: 56, h: 18, r: 9, fill: 'bg/muted' });
  });
  single('Activity item', 360, 40, { dir: 'h', g: 10, ai: 'min', p: [4, 0] }, (f) => {
    const a = F(f, { name: 'Avatar', w: 22, h: 22, r: 11, fill: '#E2ECFA', dir: 'h', ai: 'center', jc: 'center' });
    const ai = T(a, 'AM', 'Caption/Medium', { c: '#1553A8', name: 'Initials' });
    const col = F(f, { name: 'Text', dir: 'v', W: 'fill', H: 'hug', w: 300, h: 34 });
    const t = T(col, 'Alex paused Win-back cancelled members', 'Body', { name: 'Title', W: 'fill' });
    const m = T(col, '12 min ago', 'Caption', { c: 'text/muted', name: 'Meta' });
    return { texts: { Initials: ai, Title: t, Meta: m } };
  });

  // ---------------- Brand ----------------
  newRow('Brand');
  single('Logo mark', 24, 24, { fill: 'ink', r: 7 }, (f) => {
    V(f, 'M5.5 10C7.2 8.7 8.8 8.7 10.5 10C12.2 11.3 13.8 11.3 15.5 10C17.2 8.7 18.5 8.7 18.5 8.7', { stroke: '#FFFFFF', sw: 1.75 });
    V(f, 'M5.5 15C7.2 13.7 8.8 13.7 10.5 15C12.2 16.3 13.8 16.3 15.5 15C17.2 13.7 18.5 13.7 18.5 13.7', { stroke: '#5B9BFF', sw: 1.75 });
  });
  single('Logo', 120, 24, { dir: 'h', g: 8, ai: 'center', W: 'hug' }, (f) => {
    cmd('instance.create', { component: ref(COMP['Logo mark'].as), parent: ref(f) });
    T(f, 'LakeSpace', 'Title/Section', { name: 'Wordmark' });
  });
}
