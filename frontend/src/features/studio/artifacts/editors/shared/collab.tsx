/**
 * The collaboration language every artifact editor draws (AR0 §1–4): Astro's
 * pointer, name tag, motion trail and caret, people's cursors, and inline
 * pending text. Astro is always lake; people take avatar tones.
 *
 * Geometry follows `docs/design/lakespace/source/studio_art.mjs`: a 14 × 19
 * pointer with a 1.2 px white edge, an 18 px tag offset 11, 16 from the tip,
 * a dotted 1.5 px trail at 40 % and ghost pointers at 14 % to 30 %.
 */
import { Sparkle } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { Actor, ArtifactCursor, ChangeRun } from "../../editor-contract";

/** Tone classes per collaborator: index 0 is the first other person. Astro is never in this list. */
const PEOPLE = [
  { bg: "bg-tile-rose", fill: "fill-tile-rose", text: "text-tile-rose", border: "border-tile-rose", stroke: "stroke-tile-rose" },
  { bg: "bg-tile-teal", fill: "fill-tile-teal", text: "text-tile-teal", border: "border-tile-teal", stroke: "stroke-tile-teal" },
  { bg: "bg-tile-amber", fill: "fill-tile-amber", text: "text-tile-amber", border: "border-tile-amber", stroke: "stroke-tile-amber" },
  { bg: "bg-tile-green", fill: "fill-tile-green", text: "text-tile-green", border: "border-tile-green", stroke: "stroke-tile-green" },
  { bg: "bg-tile-slate", fill: "fill-tile-slate", text: "text-tile-slate", border: "border-tile-slate", stroke: "stroke-tile-slate" },
] as const;
const ASTRO = { bg: "bg-lake", fill: "fill-lake", text: "text-lake", border: "border-lake", stroke: "stroke-lake" } as const;

export type CursorTone = (typeof PEOPLE)[number] | typeof ASTRO;

export function toneOf(actor: Actor, tone: number | null): CursorTone {
  if (actor.type === "astro") return ASTRO;
  return PEOPLE[Math.abs(tone ?? 0) % PEOPLE.length];
}

export const isAstro = (cursor: Pick<ArtifactCursor, "actor">) => cursor.actor.type === "astro";

const POINTER = "M0 0L0 15.5L4.2 11.6L7 17.8L9.6 16.6L6.9 10.6L12.4 10.4Z";

/** The arrow pointer, its tip at (x, y). */
export function Pointer({ x, y, tone, opacity }: { x: number; y: number; tone: CursorTone; opacity?: number }) {
  return (
    <svg aria-hidden width={14} height={19} viewBox="-0.6 -0.6 14 19" className="pointer-events-none absolute overflow-visible"
      style={{ left: x, top: y, opacity }}>
      <path d={POINTER} className={cn(tone.fill, "stroke-white")} strokeWidth={1.2} strokeLinejoin="round" />
    </svg>
  );
}

/** Name tag that follows a cursor. Astro's tag says what it is doing and carries the sparkle. */
export function NameTag({ x, y, tone, label, astro, className }: {
  x: number; y: number; tone: CursorTone; label: string; astro: boolean; className?: string;
}) {
  return (
    <span className={cn("pointer-events-none absolute z-10 inline-flex h-[18px] items-center gap-1 whitespace-nowrap rounded-[6px] py-0.5 pr-1.5 type-caption-medium text-[var(--text-inverse)]",
      astro ? "pl-[5px]" : "pl-1.5", tone.bg, className)} style={{ left: x, top: y }}>
      {astro && <Sparkle aria-hidden className="size-2.5" strokeWidth={2} />}
      {label}
    </span>
  );
}

export type Point = readonly [number, number];

/**
 * A live cursor: the pointer, the tag at (11, 16) from the tip and, for Astro,
 * the dotted trail through its last positions with fading ghost pointers.
 */
export function LiveCursor({ at, tone, label, astro, trail = [] }: {
  at: Point; tone: CursorTone; label: string; astro: boolean; trail?: readonly Point[];
}) {
  const points = [...trail, at];
  return (
    <>
      {trail.length > 0 && (
        <svg aria-hidden className="pointer-events-none absolute top-0 left-0 overflow-visible" width={1} height={1}>
          <path d={points.map((p, i) => `${i ? "L" : "M"}${p[0] + 1} ${p[1] + 1}`).join("")} fill="none"
            className={tone.stroke} strokeOpacity={0.4} strokeWidth={1.5} strokeDasharray="2 3" />
        </svg>
      )}
      {trail.map((p, i) => (
        <Pointer key={i} x={p[0]} y={p[1]} tone={tone} opacity={0.14 + (0.16 * i) / Math.max(1, trail.length - 1)} />
      ))}
      <Pointer x={at[0]} y={at[1]} tone={tone} />
      <NameTag x={at[0] + 11} y={at[1] + 16} tone={tone} label={label} astro={astro} />
    </>
  );
}

/** A 2 px text caret with the tag on top, the cursor variant inside text. */
export function Caret({ x, y, height, tone, label, astro }: {
  x: number; y: number; height: number; tone: CursorTone; label: string; astro: boolean;
}) {
  return (
    <>
      <span aria-hidden className={cn("pointer-events-none absolute w-0.5", tone.bg)} style={{ left: x, top: y, height }} />
      <NameTag x={x} y={y - 18} tone={tone} label={label} astro={astro} />
    </>
  );
}

/** Astro's own avatar: a lake disc with the sparkle (55 % of the disc). */
export function AstroMark({ size = 20, className }: { size?: number; className?: string }) {
  const glyph = Math.round(size * 0.55);
  return (
    <span aria-hidden className={cn("inline-flex shrink-0 items-center justify-center rounded-full bg-lake text-[var(--text-inverse)]", className)}
      style={{ width: size, height: size }}>
      <Sparkle style={{ width: glyph, height: glyph }} strokeWidth={2} />
    </span>
  );
}

/** A small lake tag with the sparkle: "Inserted by Astro", "Astro is rewriting this section". */
export function AstroTag({ children, solid = false, className, style }: {
  children: ReactNode; solid?: boolean; className?: string; style?: CSSProperties;
}) {
  return (
    <span style={style} className={cn("inline-flex h-[18px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] px-1.5",
      solid ? "h-5 bg-lake type-caption-medium text-[var(--text-inverse)]" : "bg-lake-subtle type-caption text-lake-strong", className)}>
      <Sparkle aria-hidden className={cn("size-2.5", !solid && "text-lake")} strokeWidth={2} />
      {children}
    </span>
  );
}

/** Text with pending marks: inserted text is lake and underlined, deleted text red and struck. */
export function Runs({ runs, plainClass }: { runs: readonly ChangeRun[]; plainClass?: string }) {
  return (
    <>
      {runs.map((run, i) => (
        <span key={i} className={cn(
          run.mark === "insert" && "text-lake-strong underline decoration-1 underline-offset-2",
          run.mark === "delete" && "text-status-danger line-through",
          run.mark === "plain" && plainClass,
        )}>
          {run.mark === "insert" && <span className="sr-only">Inserted: </span>}
          {run.mark === "delete" && <span className="sr-only">Deleted: </span>}
          {run.text}
        </span>
      ))}
    </>
  );
}

/**
 * A dashed outline drawn inside its box, as the design's dashed strokes are:
 * `dash` is [on, off] in px. The class sets the stroke colour (`stroke-lake`).
 */
export function DashedBox({ x, y, width, height, dash, strokeWidth = 1, radius = 0, className, fillClass, style }: {
  x: number; y: number; width: number; height: number; dash: readonly [number, number];
  strokeWidth?: number; radius?: number; className?: string; fillClass?: string; style?: CSSProperties;
}) {
  const half = strokeWidth / 2;
  return (
    <svg aria-hidden className="pointer-events-none absolute overflow-visible" style={{ left: x, top: y, ...style }} width={width} height={height}>
      <rect x={half} y={half} width={Math.max(0, width - strokeWidth)} height={Math.max(0, height - strokeWidth)} rx={Math.max(0, radius - half)}
        className={cn(className ?? "stroke-lake", fillClass ?? "fill-none")} strokeWidth={strokeWidth} strokeDasharray={dash.join(" ")} />
    </svg>
  );
}
