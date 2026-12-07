/**
 * Card previews (studio_art.mjs `thumb`): a quiet schematic of the kind, or
 * the editor's own thumbnail when it registers one. Previews never read data.
 */
import type { ArtifactContent, ArtifactKind } from "./editor-contract";
import { artifactEditor } from "./editor-registry";

function SheetThumb() {
  return (
    <svg aria-hidden="true" viewBox="0 0 266 132" className="size-full" preserveAspectRatio="xMinYMin slice">
      {Array.from({ length: 9 }, (_, i) => <rect key={`h${i}`} x={0} y={14 + i * 14} width={266} height={1} className="fill-border" />)}
      {Array.from({ length: 6 }, (_, j) => <rect key={`v${j}`} x={18 + j * 44} y={0} width={1} height={132} className="fill-border" />)}
      <rect x={150.5} y={28.5} width={43} height={83} className="fill-lake/8 stroke-lake" />
      {Array.from({ length: 7 }, (_, i) => <rect key={`t${i}`} x={24} y={33 + i * 14} width={18 + ((i * 7) % 14)} height={4} rx={2} className="fill-emphasis" />)}
    </svg>
  );
}

function DocThumb() {
  return (
    <svg aria-hidden="true" viewBox="0 0 266 132" className="size-full">
      <rect x={58.5} y={14.5} width={149} height={139} rx={4} className="fill-surface stroke-border" />
      <rect x={72} y={28} width={90} height={7} rx={3} className="fill-ink-secondary" />
      {[118, 110, 122, 84].map((w, i) => <rect key={i} x={72} y={46 + i * 10} width={w} height={4} rx={2} className="fill-emphasis" />)}
      <rect x={72} y={90} width={60} height={4} rx={2} className="fill-lake" />
      {[120, 96].map((w, i) => <rect key={`b${i}`} x={72} y={104 + i * 10} width={w} height={4} rx={2} className="fill-emphasis" />)}
    </svg>
  );
}

function SlidesThumb() {
  return (
    <svg aria-hidden="true" viewBox="0 0 266 132" className="size-full">
      <rect x={43.5} y={16.5} width={179} height={100} rx={4} className="fill-surface stroke-border" />
      <rect x={55} y={28} width={90} height={8} rx={3} className="fill-foreground" />
      <rect x={55} y={42} width={60} height={4} rx={2} className="fill-emphasis" />
      {[30, 44, 26, 52, 38].map((h, i) => (
        <rect key={i} x={135 + i * 17} y={104 - h} width={14} height={h} rx={2} className={i === 3 ? "fill-chart-1" : "fill-lake/35"} />
      ))}
      <rect x={55} y={66} width={54} height={18} rx={2} className="fill-muted" />
    </svg>
  );
}

function CanvasThumb() {
  return (
    <svg aria-hidden="true" viewBox="0 0 266 132" className="size-full">
      <rect x={35.5} y={12.5} width={195} height={111} rx={6} className="fill-surface stroke-border" />
      {[0, 1, 2].map((i) => (
        <g key={i}>
          <rect x={45 + i * 61} y={24} width={56} height={28} rx={4} className="fill-muted" />
          <rect x={51 + i * 61} y={36} width={30} height={5} rx={2} className="fill-ink-secondary" />
        </g>
      ))}
      {[46, 30, 38, 22, 34, 40].map((h, i) => <rect key={`b${i}`} x={49 + i * 29} y={112 - h} width={18} height={h} rx={2} className="fill-chart-1" />)}
    </svg>
  );
}

function BoardThumb() {
  return (
    <svg aria-hidden="true" viewBox="0 0 266 132" className="size-full" fill="none" strokeWidth={1.2}>
      <path d="M44 30L106 28L108 62L42 64Z" className="fill-tile-amber-bg stroke-ink-secondary" />
      <path d="M154 24L214 26L212 58L155 56Z" className="fill-tile-lake-bg stroke-ink-secondary" />
      <path d="M109 46C126 40 138 40 153 42" className="stroke-ink-secondary" />
      <path d="M147 37L153 42L146 46" className="stroke-ink-secondary" />
      <path d="M132 78L162 96L132 114L102 96Z" className="fill-tile-green-bg stroke-ink-secondary" />
      <rect x={184} y={76} width={44} height={40} className="fill-tile-amber-bg" />
    </svg>
  );
}

function ChartThumb() {
  const pts = [[20, 96], [64, 84], [108, 88], [152, 60], [196, 66], [240, 40]];
  const line = (dy: number) => pts.map(([x, y], i) => `${i ? "L" : "M"}${x} ${y + dy}`).join("");
  return (
    <svg aria-hidden="true" viewBox="0 0 266 132" className="size-full" fill="none">
      {[0, 1, 2, 3].map((i) => <rect key={i} x={20} y={30 + i * 28} width={226} height={1} className="fill-border" />)}
      <path d={line(0)} strokeWidth={2} className="stroke-chart-1" />
      <path d={line(18)} strokeWidth={2} className="stroke-chart-2" />
    </svg>
  );
}

const THUMBS: Record<ArtifactKind, () => React.JSX.Element> = {
  sheet: SheetThumb,
  doc: DocThumb,
  slides: SlidesThumb,
  canvas: CanvasThumb,
  whiteboard: BoardThumb,
  chart: ChartThumb,
};

export function Thumbnail({ kind, content }: { kind: ArtifactKind; content: ArtifactContent }) {
  const Own = artifactEditor(kind)?.thumbnail;
  if (Own) return <Own content={content} />;
  const Schematic = THUMBS[kind];
  return <Schematic />;
}
