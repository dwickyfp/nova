// Extract Lucide icon nodes into one SVG path per icon (24x24 grid).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
// The LakeSpace checkout whose frontend has lucide-react installed (LAKESPACE_REPO, or its usual checkout).
const REPO = process.env.LAKESPACE_REPO || `${homedir()}/Public/Research/nova`; // rebrand-r8: keep (the owner's local checkout folder)
const DIR = `${REPO}/frontend/node_modules/lucide-react/dist/esm/icons/`;
const names = process.argv.slice(2);
const n = (v) => Number(v);
function toPath(tag, a) {
  switch (tag) {
    case 'path': return a.d;
    case 'line': return `M${a.x1} ${a.y1}L${a.x2} ${a.y2}`;
    case 'polyline': case 'polygon': {
      const p = a.points.trim().split(/[\s,]+/).map(Number); let d = `M${p[0]} ${p[1]}`;
      for (let i = 2; i < p.length; i += 2) d += `L${p[i]} ${p[i + 1]}`; return d + (tag === 'polygon' ? 'Z' : '');
    }
    case 'circle': { const cx = n(a.cx), cy = n(a.cy), r = n(a.r);
      return `M${cx - r} ${cy}A${r} ${r} 0 1 0 ${cx + r} ${cy}A${r} ${r} 0 1 0 ${cx - r} ${cy}Z`; }
    case 'ellipse': { const cx = n(a.cx), cy = n(a.cy), rx = n(a.rx), ry = n(a.ry);
      return `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`; }
    case 'rect': { const x = n(a.x), y = n(a.y), w = n(a.width), h = n(a.height), r = n(a.rx ?? a.ry ?? 0);
      if (!r) return `M${x} ${y}h${w}v${h}h${-w}Z`;
      return `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`; }
  }
  throw new Error('tag ' + tag);
}
const out = {};
for (const name of names) {
  const f = DIR + name + '.mjs';
  if (!existsSync(f)) { console.error('missing', name); continue; }
  const m = await import(f); const d = m.__iconData; if (!d) { console.error("noData", name, Object.keys(m)); continue; } const node = d.node;
  out[name] = node.map(([t, a]) => toPath(t, a));
}
writeFileSync('icons.json', JSON.stringify(out, null, 0));
console.log(Object.keys(out).length, 'icons');
