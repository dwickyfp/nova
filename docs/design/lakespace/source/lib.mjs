// LakeSpace design system v2 generator: step builder, tokens and primitives.
// Every node is created through these helpers so pages stay on the same tokens.
import { readFileSync } from 'node:fs';

export const S = [];          // pass-1 steps
export const OV = [];         // pass-2 overrides: {ref, select, props}
let seq = 0;
export const ref = (as) => ({ $ref: as });
export function cmd(command, params, as) {
  as = as || `n${seq++}`;
  S.push({ command, as, params });
  if (command === 'node.create' || command === 'node.set') autoBind(command === 'node.create' ? [as] : (params.ids || []).map((r) => r.$ref), params.props, params.type);
  return as;
}

// A raw hex that equals (or sits next to) a light token is bound to that token, so dark mode switches it too.
// White, ink and brand-art colours are left alone: they are meant to stay as they are in both modes.
const AUTO = {
  '#EFEFF1': 'bg/canvas', '#EDEDF0': 'bg/canvas', '#FAFAFA': 'bg/subtle', '#F5F6F8': 'bg/subtle', '#F4F7F6': 'bg/subtle', '#F6F6F7': 'bg/subtle', '#F7F7F8': 'bg/subtle', '#FBF6F9': 'bg/subtle',
  '#F3F3F5': 'bg/muted', '#F0F1F3': 'bg/muted', '#EEF2F6': 'bg/muted', '#EEF2F7': 'bg/muted', '#EEF3F8': 'bg/muted', '#ECECEF': 'bg/emphasis',
  '#EAF1FC': 'bg/selected', '#EAF1FB': 'bg/selected', '#DCE7F7': 'bg/selected', '#CFE0F7': 'bg/selected', '#C9D8EE': 'bg/selected',
  '#E2E2E6': 'border/shell', '#E4E4E8': 'border/shell', '#F0F0F2': 'border/subtle', '#E8E8EB': 'border/default', '#E6E8EC': 'border/default', '#DCDCE0': 'border/strong',
  '#52525B': 'text/secondary', '#6A6A75': 'text/muted', '#A1A1AA': 'text/disabled', '#71717A': 'code/comment', '#D4D4D8': 'chart/7',
  '#ECFDF3': 'status/success-bg', '#FFF7E8': 'status/warning-bg', '#FEF1F1': 'status/danger-bg', '#FDEDED': 'status/danger-bg',
  '#C6DAF5': 'diff/added-strong', '#F7C6C6': 'diff/removed-strong',
  '#EAF7EF': 'tile/green-bg', '#FEF4E4': 'tile/amber-bg', '#FDEEF5': 'tile/rose-bg', '#E7F6F4': 'tile/teal-bg', '#F1F1F3': 'tile/slate-bg',
};
function autoBind(ids, props, type) {
  if (!props || !Object.keys(VAR).length) return;
  for (const [key, field] of [['fills', 'fill'], ['strokes', 'stroke']]) {
    const v = props[key]; if (!Array.isArray(v) || typeof v[0] !== 'string') continue;
    const h = v[0].toUpperCase();
    const tok = AUTO[h] || (type === 'text' && field === 'fill' && h === '#18181B' ? 'text/primary' : null);
    if (tok && VAR[tok]) for (const id of ids) S.push({ command: 'variable.bind', as: `n${seq++}`, params: { ids: [{ $ref: id }], field, variable: { $ref: VAR[tok] } } });
  }
}

// ---------- tokens ----------
export const C = {
  'bg/canvas': '#EFEFF1', 'bg/surface': '#FFFFFF', 'bg/subtle': '#FAFAFA', 'bg/muted': '#F3F3F5',
  'bg/emphasis': '#ECECEF', 'bg/selected': '#EAF1FC',
  'border/shell': '#E2E2E6',
  'border/subtle': '#F0F0F2', 'border/default': '#E8E8EB', 'border/strong': '#DCDCE0',
  'text/primary': '#18181B', 'text/secondary': '#52525B', 'text/muted': '#6A6A75', 'text/disabled': '#A1A1AA', 'text/inverse': '#FFFFFF',
  'accent/lake': '#1A66CC', 'accent/lake-strong': '#1553A8', 'accent/lake-subtle': '#EAF1FC',
  'action/primary': '#1A66CC', 'action/primary-hover': '#1553A8', 'ink': '#18181B',
  'status/success': '#15803D', 'status/success-bg': '#ECFDF3',
  'status/warning': '#B45309', 'status/warning-bg': '#FFF7E8',
  'status/danger': '#DC2626', 'status/danger-bg': '#FEF1F1',
  'status/info': '#1A66CC', 'status/info-bg': '#EAF1FC',
  'status/neutral': '#52525B', 'status/neutral-bg': '#F3F3F5',
  'tile/lake': '#1A66CC', 'tile/lake-bg': '#EAF1FC', 'tile/green': '#15803D', 'tile/green-bg': '#EAF7EF',
  'tile/amber': '#B45309', 'tile/amber-bg': '#FEF4E4', 'tile/rose': '#BE185D', 'tile/rose-bg': '#FDEEF5',
  'tile/teal': '#0F766E', 'tile/teal-bg': '#E7F6F4', 'tile/slate': '#52525B', 'tile/slate-bg': '#F1F1F3',
  'chart/1': '#1A66CC', 'chart/2': '#F59E0B', 'chart/3': '#16A34A', 'chart/4': '#0EA5B7', 'chart/5': '#E11D74',
  'chart/6': '#DC2626', 'chart/7': '#D4D4D8',
  'code/keyword': '#1553A8', 'code/string': '#15803D', 'code/number': '#B45309', 'code/comment': '#71717A',
  'diff/added-strong': '#C6DAF5', 'diff/removed-strong': '#F7C6C6',
};
export const CD = {
  'bg/canvas': '#0E0E10', 'bg/surface': '#141417', 'bg/subtle': '#18181C', 'bg/muted': '#1E1E23', 'bg/emphasis': '#26262C', 'bg/selected': '#13233D',
  'border/shell': '#25252A',
  'border/subtle': '#1F1F24', 'border/default': '#27272D', 'border/strong': '#35353C',
  'text/primary': '#F4F4F5', 'text/secondary': '#C4C4CA', 'text/muted': '#9A9AA3', 'text/disabled': '#62626B', 'text/inverse': '#18181B',
  'accent/lake': '#5B9BFF', 'accent/lake-strong': '#8DB9FF', 'accent/lake-subtle': '#13233D',
  'action/primary': '#2A6CD6', 'action/primary-hover': '#2B6FDB', 'ink': '#F4F4F5',
  'status/success': '#4ADE80', 'status/success-bg': '#0F2A1A', 'status/warning': '#FBBF24', 'status/warning-bg': '#2E2310',
  'status/danger': '#F87171', 'status/danger-bg': '#341515', 'status/info': '#5B9BFF', 'status/info-bg': '#13233D',
  'status/neutral': '#C4C4CA', 'status/neutral-bg': '#1E1E23',
  'tile/lake': '#5B9BFF', 'tile/lake-bg': '#13233D', 'tile/green': '#4ADE80', 'tile/green-bg': '#0F2A1A', 'tile/amber': '#FBBF24', 'tile/amber-bg': '#2E2310',
  'tile/rose': '#F472B6', 'tile/rose-bg': '#33152A', 'tile/teal': '#2DD4BF', 'tile/teal-bg': '#0D2A27', 'tile/slate': '#C4C4CA', 'tile/slate-bg': '#1E1E23',
  'chart/1': '#5B9BFF', 'chart/2': '#FBBF24', 'chart/3': '#4ADE80', 'chart/4': '#22D3EE', 'chart/5': '#F472B6', 'chart/6': '#F87171', 'chart/7': '#3F3F46',
  'code/keyword': '#8DB9FF', 'code/string': '#4ADE80', 'code/number': '#FBBF24', 'code/comment': '#9A9AA3',
  'diff/added-strong': '#1F3F6E', 'diff/removed-strong': '#5C2222',
};
export const VAR = {};
export const hex = (t) => (t && t.startsWith('#') ? t : C[t] || (() => { throw new Error('token ' + t); })());

// Two weights only: Regular (400) and Medium (500).
export const TY = {
  // name: [size, lineHeight, style, family, letterSpacing px, tnum]  (dense scale: body 12)
  'Title/Document': [20, 28, 'Medium', 'Geist', -0.3],
  'Title/Page': [16, 24, 'Medium', 'Geist', -0.2],
  'Title/Section': [13, 18, 'Medium', 'Geist', 0],
  'Body': [12, 18, 'Regular', 'Geist', 0],
  'Body/Medium': [12, 18, 'Medium', 'Geist', 0],
  'Body/Prose': [13, 21, 'Regular', 'Geist', 0],
  'Caption': [11, 14, 'Regular', 'Geist', 0],
  'Caption/Medium': [11, 14, 'Medium', 'Geist', 0],
  'Figure/Large': [20, 28, 'Medium', 'Geist', -0.4, true],
  'Figure/Small': [12, 16, 'Medium', 'Geist', 0, true],
  'Mono': [11, 16, 'Regular', 'Geist Mono', 0],
  // Display and Reading: only for long-form reading surfaces (News, artifact documents, mobile page titles).
  'Display/Large': [36, 40, 'Medium', 'Geist', -1],
  'Display': [28, 34, 'Medium', 'Geist', -0.6],
  'Display/Small': [22, 28, 'Medium', 'Geist', -0.4],
  'Reading/Lead': [17, 26, 'Regular', 'Geist', 0],
  'Reading': [15, 24, 'Regular', 'Geist', 0],
  'Reading/Medium': [15, 22, 'Medium', 'Geist', 0],
};
export const TSTYLE = {};
// Radius by role, as measured in the drawing (SPEC.md): small 4, chip 6, nav 7, control 8, menu 10, card 12, dialog 14.
export const SIZE = { 'radius/small': 4, 'radius/chip': 6, 'radius/nav': 7, 'radius/control': 8, 'radius/menu': 10, 'radius/card': 12, 'radius/surface': 12, 'radius/dialog': 14,
  'space/1': 4, 'space/2': 8, 'space/3': 12, 'space/4': 16, 'space/5': 20, 'space/6': 24,
  'control/sm': 22, 'control/md': 26, 'control/lg': 28, 'row/list': 52, 'row/table': 34, 'row/compact': 28, 'row/nav': 26, 'row/menu': 28 };

export function foundations() {
  const col = cmd('variable.createCollection', { name: 'LakeSpace color', modes: ['Light', 'Dark'] });
  for (const [k, v] of Object.entries(C)) VAR[k] = cmd('variable.create', { collection: ref(col), name: k, type: 'color', values: { Light: v, Dark: CD[k] || v } });
  const num = cmd('variable.createCollection', { name: 'LakeSpace size' });
  for (const [k, v] of Object.entries(SIZE))
    cmd('variable.create', { collection: ref(num), name: k, type: 'number', value: v });
}

// ---------- primitives ----------
function bindColor(as, field, token) {
  if (token && !token.startsWith('#') && VAR[token]) cmd('variable.bind', { ids: [ref(as)], field, variable: ref(VAR[token]) });
}
const LAYOUT_KEYS = { layout: 1, gap: 1, padding: 1, mainAlign: 1, crossAlign: 1, sizingH: 1, sizingV: 1, wrap: 1, clip: 1,
  cornerRadius: 1, opacity: 1, effects: 1, strokeWeight: 1, strokeAlign: 1, strokeSides: 1, minWidth: 1, maxWidth: 1,
  minHeight: 1, maxHeight: 1, absolute: 1, constraints: 1, visible: 1, dashes: 1, rotation: 1, columnTracks: 1, rowTracks: 1 };

/** Frame. o: {name,w,h,x,y,fill,stroke,r,...layout keys, dir:'h'|'v', p:padding, g:gap, ai, jc, sw, sh} */
export function F(parent, o = {}) {
  const props = {};
  props.fills = o.fill ? [hex(o.fill)] : [];
  if (o.stroke) { props.strokes = [hex(o.stroke)]; props.strokeWeight = o.sw ?? 1; props.strokeAlign = o.strokeAlign || 'inside'; }
  if (o.dir) props.layout = o.dir === 'h' ? 'horizontal' : o.dir === 'v' ? 'vertical' : o.dir;
  if (o.p !== undefined) props.padding = o.p;
  if (o.g !== undefined) props.gap = o.g;
  if (o.ai) props.crossAlign = o.ai;
  if (o.jc) props.mainAlign = o.jc;
  if (o.r !== undefined) props.cornerRadius = o.r;
  if (o.W) props.sizingH = o.W;  // fixed|hug|fill
  if (o.H) props.sizingV = o.H;
  for (const k of Object.keys(o)) if (LAYOUT_KEYS[k]) props[k] = o[k];
  if (props.clip === undefined) props.clip = !!o.clipC;
  const as = cmd('node.create', { type: o.type || 'frame', name: o.name || 'Frame', parent: parent ? ref(parent) : undefined,
    x: o.x ?? 0, y: o.y ?? 0, width: o.w ?? 100, height: o.h ?? 100, props, select: false });
  bindColor(as, 'fill', o.fill);
  if (o.stroke) bindColor(as, 'stroke', o.stroke);
  return as;
}
/** Text. style from TY; o: {c: token, w (fixed width -> wraps), name, align, trunc, W} */
export function T(parent, text, style = 'Body', o = {}) {
  if (!TY[style]) throw new Error('type style ' + style);
  const [size, lh, fs, fam, ls, tnum] = TY[style];
  const props = { fontFamily: fam, fontStyle: fs, fontSize: size, lineHeight: lh, letterSpacing: ls, fills: [hex(o.c || 'text/primary')] };
  if (o.align) props.textAlign = o.align;
  if (o.W) props.sizingH = o.W;
  if (o.x !== undefined || o.absolute) props.absolute = !!o.absolute;
  const p = { type: 'text', text: String(text), name: o.name || 'text', parent: parent ? ref(parent) : undefined, props, select: false };
  if (o.w) p.width = o.w;
  if (o.x !== undefined) { p.x = o.x; p.y = o.y; }
  const as = cmd('node.create', p);
  if (TSTYLE[style]) cmd('style.apply', { ids: [ref(as)], style: ref(TSTYLE[style]) });
  if (tnum || o.tnum) cmd('node.set', { ids: [ref(as)], props: { features: { tnum: true } } });
  bindColor(as, 'fill', o.c || 'text/primary');
  if (o.trunc) cmd('node.set', { ids: [ref(as)], props: { textAutoResize: 'truncate', maxLines: 1, height: lh, sizingH: o.W || 'fill' } });
  return as;
}
export function textStyles(parent) {
  let y = 0;
  for (const [name, [size, lh, fs, fam, ls]] of Object.entries(TY)) {
    const t = cmd('node.create', { type: 'text', text: name, name, parent: ref(parent), x: 0, y,
      props: { fontFamily: fam, fontStyle: fs, fontSize: size, lineHeight: lh, letterSpacing: ls, fills: [C['text/primary']] }, select: false });
    TSTYLE[name] = cmd('style.create', { type: 'text', name, from: ref(t) });
    y += lh + 8;
  }
}
/** Rectangle / ellipse helper */
export function R(parent, o = {}) {
  const props = { fills: o.fill ? [hex(o.fill)] : [] };
  if (o.stroke) { props.strokes = [hex(o.stroke)]; props.strokeWeight = o.sw ?? 1; }
  if (o.r !== undefined) props.cornerRadius = o.r;
  if (o.W) props.sizingH = o.W; if (o.H) props.sizingV = o.H;
  if (o.absolute) props.absolute = true;
  if (o.opacity !== undefined) props.opacity = o.opacity;
  if (o.dashes) props.dashes = o.dashes;
  const as = cmd('node.create', { type: o.type || 'rectangle', name: o.name || 'shape', parent: ref(parent), x: o.x ?? 0, y: o.y ?? 0,
    width: o.w ?? 10, height: o.h ?? 10, props, select: false });
  bindColor(as, 'fill', o.fill);
  return as;
}
export function V(parent, path, o = {}) {
  const props = { fills: o.fill ? [hex(o.fill)] : [], strokes: o.stroke ? [hex(o.stroke)] : [], strokeWeight: o.sw ?? 1.5,
    strokeCap: 'round', strokeJoin: 'round' };
  if (o.absolute !== false) props.absolute = true;
  if (o.dashes) props.dashes = o.dashes;
  return cmd('node.create', { type: 'vector', name: o.name || 'vector', parent: ref(parent), path, x: o.x ?? 0, y: o.y ?? 0, props, select: false });
}

// ---------- icons ----------
const ICON_PATHS = JSON.parse(readFileSync(new URL('./icons_abs.json', import.meta.url)));
export const ICON = {};      // name -> component step
function scalePath(d, s) {
  return d.replace(/([MLCSQTA])([^MLCSQTAZ]*)/g, (m, c, args) => {
    const n = args.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (c === 'A') return `A${n[0] * s} ${n[1] * s} ${n[2]} ${n[3]} ${n[4]} ${(n[5] * s).toFixed(3)} ${(n[6] * s).toFixed(3)}`;
    return c + n.map((v) => (v * s).toFixed(3)).join(' ');
  });
}
export function buildIcons(parent) {
  let i = 0;
  for (const [name, d] of Object.entries(ICON_PATHS)) {
    const f = cmd('node.create', { type: 'frame', name: `Icon/${name}`, parent: ref(parent), x: (i % 16) * 32, y: Math.floor(i / 16) * 32,
      width: 16, height: 16, props: { fills: [], clip: false }, select: false });
    const g = cmd('node.create', { type: 'vector', name: 'glyph', parent: ref(f), path: scalePath(d, 16 / 24), x: 0, y: 0,
      props: { fills: [], strokes: [C['text/secondary']], strokeWeight: 1.33, strokeCap: 'round', strokeJoin: 'round',
        constraints: { horizontal: 'scale', vertical: 'scale' } }, select: false });
    bindColor(g, 'stroke', 'text/secondary');
    cmd('component.create', { ids: [ref(f)] });
    ICON[name] = f; i++;
  }
}
/** Icon instance with color token and optional size (14/16/20). */
export function I(parent, name, color = 'text/secondary', size = 16) {
  if (!ICON[name]) throw new Error('icon ' + name);
  const as = cmd('instance.create', { component: ref(ICON[name]), parent: ref(parent) });
  if (size !== 16) cmd('node.set', { ids: [ref(as)], props: { width: size, height: size } });
  if (color !== 'text/secondary') OV.push({ ref: as, select: 'glyph', props: { strokes: [hex(color)] }, token: color, field: 'stroke' });
  return as;
}

// ---------- instances ----------
export const COMP = {};      // component name -> {as, kind, ...}
/** Instance of a library component. props: component properties (variant/text/bool); ov: [{select, props}] */
export function U(parent, name, props = {}, ov = []) {
  const c = COMP[name]; if (!c) throw new Error('component ' + name);
  const as = cmd('instance.create', { component: ref(c.as), parent: parent ? ref(parent) : undefined });
  const p = {};
  for (const [k, v] of Object.entries(props)) {
    if (k === 'Icon' || k === 'Leading' || k === 'Trailing') p[k] = ref(ICON[v] || (() => { throw new Error('icon ' + v); })());
    else p[k] = v;
  }
  if (Object.keys(p).length) cmd('instance.setProperties', { ids: [ref(as)], properties: p });
  if (c.after) c.after(as, props);
  for (const o of ov) OV.push({ ref: as, ...o });
  return as;
}
export function set(as, props) { cmd('node.set', { ids: [ref(as)], props }); return as; }
