// Builds pass1.json (+ overrides.json) for the LakeSpace v2 design file.
import { writeFileSync } from 'node:fs';
import { S, OV, cmd, ref, foundations, textStyles, buildIcons, F, T, R, C, TY, set, U, I } from './lib.mjs';
import { buildComponents } from './components.mjs';
import * as K from './kit.mjs';
import * as MK from './mkit.mjs';
import * as MSP from './mob_space.mjs';
import * as MST from './mob_studio.mjs';
import * as SC from './screens.mjs';
import * as EXP from './explorer.mjs';
import * as STD from './st_data.mjs';
import * as STI from './st_intel.mjs';
import * as STS from './st_studio_access.mjs';
import * as STO from './st_ops_admin.mjs';
import * as WSA from './ws_astro.mjs';
import * as LSC from './studio_chat.mjs';
import * as LSA from './studio_art.mjs';
import * as LSN from './news.mjs';
import * as LSD from './dash.mjs';
import * as AOB from './agent_obs.mjs';

// ONLY='a|b' builds just Icons, Components, Foundations and the named pages (for quick, isolated checks).
const ONLY = process.env.ONLY ? process.env.ONLY.split('|').map((x) => x.trim()) : null;
const OUTTAG = process.env.TAG ? '.' + process.env.TAG : '';

const PAGES = [];
const PAGE_AS = {};
// Every screen page is drawn a second time on a "Dark · …" page; that page runs the Dark mode of "LakeSpace color".
const DARK = [];
function page(name, fn, o = {}) {
  if (ONLY && !['Icons', 'Components', 'Foundations'].includes(name) && !ONLY.includes(name) && !ONLY.includes('Dark · ' + name)) return;
  if (o.dark) DARK.push([name, fn]);
  if (ONLY && !['Icons', 'Components', 'Foundations'].includes(name) && !ONLY.includes(name)) return;
  const as = PAGES.length === 0 ? null : cmd('page.add', { name });
  if (as) cmd('page.select', { id: ref(as) }); else cmd('page.rename', { name });
  PAGE_AS[name] = as;
  cmd('page.setBackground', { color: '#E2E2E5' });
  K.resetX(); fn(); PAGES.push(name);
}

foundations();

page('Icons', () => { textStyles(F(null, { name: 'Text style sources', w: 10, h: 10, x: -400, y: 0 })); const box = F(null, { name: 'Icons', w: 520, h: 340, x: 0, y: 0, fill: 'bg/surface', r: 12 }); buildIcons(box); });
page('Components', () => buildComponents(null));
// ---------------- Foundations: rules, type, colour ----------------
page('Foundations', () => {
  const doc = F(null, { name: 'Typography rules', w: 920, h: 400, x: 0, y: 0, H: 'hug', dir: 'v', g: 20, p: 32, fill: 'bg/surface', r: 16 });
  T(doc, 'Typography', 'Title/Page');
  T(doc, 'Geist for interface, Geist Mono for code and identifiers. Two weights only: Regular 400 and Medium 500. SemiBold and Bold are not used. Hierarchy comes from size and colour.', 'Body', { c: 'text/secondary', w: 820 });
  const spec = F(doc, { name: 'Scale', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 0, stroke: 'border/default', r: 12, clipC: true });
  const use = { 'Title/Document': 'Document titles: notebooks, docs', 'Body/Prose': 'Reading text in notebooks and docs', 'Title/Page': 'One per page', 'Title/Section': 'Section, card, dialog titles', 'Body': 'Default text, table cells', 'Body/Medium': 'Row name, button, active nav and tab',
    'Caption': 'Descriptions, meta, table headers, labels, badges', 'Caption/Medium': 'Small buttons, small figures', 'Figure/Large': 'Metric values', 'Figure/Small': 'Inline stats', 'Mono': 'Code, SQL, identifiers',
    'Display/Large': 'News masthead and the one lead figure', 'Display': 'Lead story headline', 'Display/Small': 'Story headlines, section names in News',
    'Reading/Lead': 'Standfirst under a headline', 'Reading': 'Story text in News and long reads', 'Reading/Medium': 'Short headlines and live numbers inside reading text' };
  for (const [name, [size, lh, fs, fam]] of Object.entries(TY)) {
    const r = F(spec, { name, w: 100, h: 56, W: 'fill', H: 'hug', dir: 'h', ai: 'center', g: 16, p: [12, 16], stroke: 'border/subtle', strokeSides: [0, 0, 1, 0] });
    T(r, name.startsWith('Figure') ? '12,840' : name === 'Mono' ? 'sales_db.orders' : 'Welcome series', name, { w: 280 });
    T(r, name, 'Body', { w: 140 });
    T(r, `${fam} ${fs} · ${size}/${lh}`, 'Caption', { c: 'text/muted', w: 180 });
    T(r, use[name], 'Caption', { c: 'text/secondary', W: 'fill' });
  }
  T(doc, 'Do and don’t', 'Title/Section');
  const dd = F(doc, { name: 'Do and dont', w: 100, h: 100, W: 'fill', H: 'hug', dir: 'h', g: 16 });
  const mk = (title, ok, build) => {
    const c = F(dd, { name: title, w: 100, h: 100, W: 'fill', H: 'hug', dir: 'v', g: 10, p: 16, r: 12, stroke: ok ? 'status/success' : 'status/danger', fill: 'bg/surface' });
    const h = F(c, { name: 'h', w: 100, h: 20, W: 'fill', dir: 'h', g: 6, ai: 'center' });
    I(h, ok ? 'circle-check' : 'circle-x', ok ? 'status/success' : 'status/danger', 14); T(h, title, 'Caption', { c: ok ? 'status/success' : 'status/danger' });
    build(c);
  };
  mk('Do · one Medium per row, the rest Regular', true, (c) => {
    const r = F(c, { name: 'row', w: 100, h: 40, W: 'fill', dir: 'h', g: 16, ai: 'center' });
    const a = F(r, { name: 'a', w: 160, h: 36, dir: 'v' }); T(a, 'Welcome series', 'Body/Medium'); T(a, 'Greets new readers', 'Caption', { c: 'text/muted' });
    const b = F(r, { name: 'b', w: 60, h: 36, dir: 'v' }); T(b, 'Entered', 'Caption', { c: 'text/muted' }); T(b, '2,140', 'Figure/Small');
    U(r, 'Badge', { Tone: 'Success', Label: 'Active' });
  });
  mk('Don’t · bold everywhere, uppercase headers', false, (c) => {
    const r = F(c, { name: 'row', w: 100, h: 40, W: 'fill', dir: 'h', g: 16, ai: 'center' });
    T(r, 'WELCOME SERIES', 'Caption/Medium', { c: 'text/secondary' });
    const t = T(r, 'sales_db.orders', 'Body/Medium'); set(t, { fontStyle: 'Bold' });
    const t2 = T(r, '2,140', 'Body/Medium'); set(t2, { fontStyle: 'Bold' });
  });

  // colour
  const col = F(null, { name: 'Colour', w: 960, h: 400, x: 960, y: 0, H: 'hug', dir: 'v', g: 16, p: 32, fill: 'bg/surface', r: 16 });
  T(col, 'Colour', 'Title/Page');
  T(col, 'Three text colours with one job each. Lake #1A66CC is the primary: buttons, selection, focus and links. The shell sits on a quiet neutral grey canvas. Status only as dot + label.', 'Body', { c: 'text/secondary', w: 880 });
  const groups = {};
  for (const k of Object.keys(C)) { const g = k.split('/')[0]; (groups[g] = groups[g] || []).push(k); }
  for (const [g, keys] of Object.entries(groups)) {
    T(col, g, 'Caption', { c: 'text/muted' });
    const w = F(col, { name: g, w: 100, h: 60, W: 'fill', H: 'hug', dir: 'h', wrap: true, g: 10 });
    for (const k of keys) {
      const c = F(w, { name: k, w: 104, h: 76, dir: 'v', g: 4 });
      R(c, { w: 104, h: 40, fill: k, r: 8, stroke: 'border/default', name: 'Swatch' });
      T(c, k.split('/')[1] ?? k, 'Caption'); T(c, C[k], 'Mono', { c: 'text/muted' });
    }
  }
  // spacing and radius
  const sp = F(null, { name: 'Spacing, radius, elevation', w: 920, h: 300, x: 0, y: 1240, H: 'hug', dir: 'v', g: 16, p: 32, fill: 'bg/surface', r: 16 });
  T(sp, 'Spacing, size, radius, elevation', 'Title/Page');
  const sr = F(sp, { name: 'Spacing', w: 100, h: 60, W: 'fill', H: 'hug', dir: 'h', g: 20, ai: 'max' });
  T(sp, 'Layout steps (padding, sections). Inside controls gaps are 2, 4, 5, 6 and 8: see SPEC.md for each component.', 'Body', { c: 'text/secondary' });
  for (const v of [4, 8, 12, 16, 20, 24]) { const c = F(sr, { name: `space ${v}`, w: 40, h: 60, H: 'hug', dir: 'v', g: 6, ai: 'center' }); R(c, { w: v, h: v, fill: 'accent/lake', r: 2 }); T(c, String(v), 'Caption', { c: 'text/muted' }); }
  const rr = F(sp, { name: 'Radius', w: 100, h: 80, W: 'fill', H: 'hug', dir: 'h', g: 20 });
  for (const [l, v] of [['Small 4', 4], ['Chip 6', 6], ['Nav 7', 7], ['Control 8', 8], ['Menu 10', 10], ['Card / surface 12', 12], ['Dialog 14', 14]]) {
    const c = F(rr, { name: l, w: 96, h: 80, H: 'hug', dir: 'v', g: 6 }); R(c, { w: 96, h: 56, r: v, fill: 'bg/subtle', stroke: 'border/strong' }); T(c, l, 'Caption', { c: 'text/secondary' });
  }
  const hr = F(sp, { name: 'Heights', w: 100, h: 40, W: 'fill', H: 'hug', dir: 'v', g: 4 });
  for (const t of ['Controls 26 · small 22 · fields and selects 28', 'List row 52 · table row 34 (compact 28, header 30) · nav 26 · menu 28 (described 40)', 'Icons 14 in nav, buttons and rows · 12–13 in small controls · 16 in tiles · stroke 1.33',
    'Shadows only on floating layers: popover 0 8 24 /10% · dialog 0 16 48 /16%']) T(hr, t, 'Body', { c: 'text/secondary' });
});

page('Patterns', () => SC.patterns(), { dark: true });
page('Screens · Home & Data', () => { for (const f of ['home', 'workspaces', 'workspacesAstro', 'workspaceSwitcher', 'createWorkspace', 'tabRename', 'tabContextMenu', 'workspaceHistory', 'resultsChart', 'notebook', 'explorer']) SC[f](); for (const f of ['exSchema', 'exTablesGroup', 'exView', 'exMV', 'exStream', 'exPipe', 'exRoutine', 'exTask', 'exFunction', 'exSemantic', 'exCatalog']) EXP[f](); for (const f of ['stages', 'functions', 'connections', 'tasks', 'taskGraph']) SC[f](); }, { dark: true });
page('Screens · Intelligence', () => { for (const f of ['agents', 'agentDetail', 'skills', 'tools', 'semanticViews', 'semanticDetail', 'ontology', 'aiSearch', 'entities', 'featureStore', 'mlModels']) SC[f](); }, { dark: true });
page('Screens · Agent debugging', () => { for (const f of AOB.LIST) AOB[f](); }, { dark: true });
page('Screens · Access', () => { for (const f of ['users', 'userDetail', 'roles', 'roleDetail', 'dataAccess', 'audit']) SC[f](); }, { dark: true });
page('Screens · Operations', () => { for (const f of ['aiMonitoring', 'queries', 'loads', 'cluster', 'health', 'migration']) SC[f](); }, { dark: true });
page('Screens · Admin', () => { for (const f of ['aiProviders', 'adminSettings', 'profile']) SC[f](); }, { dark: true });
page('Screens · Sign in, Docs, Overlays, States', () => { for (const f of ['signIn', 'docs', 'commandMenu', 'dialogs', 'accountAstro', 'states']) SC[f](); }, { dark: true });
page('Screens · Workspace split & Astro', () => { for (const f of WSA.LIST) WSA[f](); }, { dark: true });
page('LakeStudio · Chat', () => { for (const f of LSC.LIST) LSC[f](); }, { dark: true });
page('LakeStudio · Artifacts', () => { for (const f of LSA.LIST) LSA[f](); }, { dark: true });
page('LakeStudio · News', () => { for (const f of LSN.LIST) LSN[f](); }, { dark: true });
page('LakeStudio · Dashboards', () => { for (const f of LSD.LIST) LSD[f](); }, { dark: true });
page('Responsive · LakeSpace', () => { MK.reset(); MSP.resetRows(); for (const f of MSP.LIST) MSP[f](); }, { dark: true });
page('Responsive · LakeStudio', () => { MK.reset(); for (const f of MST.LIST) MST[f](); }, { dark: true });
page('States · Home & Data', () => { for (const f of STD.LIST) STD[f](); }, { dark: true });
page('States · Intelligence', () => { for (const f of STI.LIST) STI[f](); }, { dark: true });
page('States · Access', () => { for (const f of STS.LIST) STS[f](); }, { dark: true });
page('States · Operations, Admin & Shell', () => { for (const f of STO.LIST) STO[f](); }, { dark: true });

for (const [name, fn] of DARK) page('Dark · ' + name, () => {
  cmd('page.setBackground', { color: '#050506' });
  fn();
  cmd('variable.setMode', { ids: [ref(PAGE_AS['Dark · ' + name])], collection: 'LakeSpace color', mode: 'Dark' });
});

cmd('page.move', { id: ref(PAGE_AS['Foundations']), index: 0 });
cmd('page.setOpening', { id: ref(PAGE_AS['Foundations']) });
writeFileSync(new URL(`./pass1${OUTTAG}.json`, import.meta.url), JSON.stringify(S));
writeFileSync(new URL(`./overrides${OUTTAG}.json`, import.meta.url), JSON.stringify(OV));
console.log(`steps ${S.length}, overrides ${OV.length}, pages ${PAGES.join(' | ')}`);
