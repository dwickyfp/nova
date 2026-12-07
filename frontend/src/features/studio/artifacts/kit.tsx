/**
 * The pieces every artifact screen shares (studio_art.mjs): the kind tile,
 * avatars and Astro's avatar, the presence row, the version chip and the
 * area and mention chips. Colours are roles; Astro is always lake.
 */
import type { ReactNode } from "react";
import {
  ChartLine,
  FileText,
  History,
  LayoutTemplate,
  PenTool,
  Presentation,
  Sheet,
  Sparkle,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { Actor, ArtifactKind, Person } from "./editor-contract";

export type Tone = "lake" | "slate" | "amber" | "teal" | "green" | "rose";

export const KIND_LOOK: Record<ArtifactKind, { label: string; plural: string; icon: LucideIcon; tone: Tone }> = {
  sheet: { label: "Sheet", plural: "Sheets", icon: Sheet, tone: "lake" },
  doc: { label: "Doc", plural: "Docs", icon: FileText, tone: "slate" },
  slides: { label: "Slides", plural: "Slides", icon: Presentation, tone: "amber" },
  canvas: { label: "Canvas", plural: "Canvas", icon: LayoutTemplate, tone: "teal" },
  whiteboard: { label: "Whiteboard", plural: "Whiteboards", icon: PenTool, tone: "green" },
  chart: { label: "Chart", plural: "Charts", icon: ChartLine, tone: "lake" },
};

const TILE: Record<Tone, string> = {
  lake: "bg-tile-lake-bg text-tile-lake",
  slate: "bg-tile-slate-bg text-tile-slate",
  amber: "bg-tile-amber-bg text-tile-amber",
  teal: "bg-tile-teal-bg text-tile-teal",
  green: "bg-tile-green-bg text-tile-green",
  rose: "bg-tile-rose-bg text-tile-rose",
};

/** SPEC "Icon tile": 24 (radius 6, 14 icon), 28 (radius 8, 16 icon), 32 (radius 8, 18 icon). */
export function KindTile({ kind, size = 28, className }: { kind: ArtifactKind; size?: 24 | 28 | 32; className?: string }) {
  const look = KIND_LOOK[kind];
  const Icon = look.icon;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center",
        size === 24 ? "size-6 rounded-md [&_svg]:size-3.5" : size === 28 ? "size-7 rounded-lg [&_svg]:size-4" : "size-8 rounded-lg [&_svg]:size-[18px]",
        TILE[look.tone],
        // The phone and tablet frames (mob_studio M3–M21) draw sheets green; desktop keeps lake.
        kind === "sheet" && "max-lg:bg-tile-green-bg max-lg:text-tile-green",
        // M17 draws docs lake on a phone.
        kind === "doc" && "max-sm:bg-tile-lake-bg max-sm:text-tile-lake",
        className,
      )}
    >
      <Icon />
    </span>
  );
}

export function ToneTile({ tone, size = 28, children }: { tone: Tone; size?: 28 | 32; children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg",
        size === 28 ? "size-7 [&_svg]:size-4" : "size-8 [&_svg]:size-[18px]",
        TILE[tone],
      )}
    >
      {children}
    </span>
  );
}

/** People take avatar tones in a fixed order, so two people never share one in an artifact. */
const PERSON_TONES: Tone[] = ["lake", "rose", "green", "amber", "teal", "slate"];

export function toneOf(index: number): Tone {
  return PERSON_TONES[index % PERSON_TONES.length];
}

/** SPEC Avatar: initials in Caption/Medium on a tone tint, 20, 24 or 32. */
export function PersonAvatar({
  person,
  tone,
  size = 20,
  ring = false,
}: {
  person: Pick<Person, "initials" | "display_name">;
  tone: Tone;
  size?: 20 | 24 | 32;
  ring?: boolean;
}) {
  return (
    <span
      title={person.display_name}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full type-caption-medium",
        size === 20 ? "size-5" : size === 24 ? "size-6" : "size-8",
        ring && "ring-2 ring-surface",
        TILE[tone],
      )}
    >
      <span aria-hidden="true">{person.initials}</span>
      <span className="sr-only">{person.display_name}</span>
    </span>
  );
}

/** Astro's own avatar: a lake disc with the sparkle (icon 55% of the disc). */
export function AstroAvatar({ size = 20, className }: { size?: 16 | 18 | 20 | 28; className?: string }) {
  const icon = { 16: "size-[9px]", 18: "size-2.5", 20: "size-[11px]", 28: "size-[15px]" }[size];
  return (
    <span
      aria-label="Astro"
      role="img"
      className={cn("inline-flex shrink-0 items-center justify-center rounded-full bg-lake text-primary-foreground", className)}
      style={{ width: size, height: size }}
    >
      <Sparkle aria-hidden="true" className={cn(icon, "fill-current")} />
    </span>
  );
}

/**
 * RULES "Avatar stacks": overlap by about 35%, at most three badges, and the
 * front badge counts the rest ("2+").
 */
export function AvatarStack({ people, size = 20 }: { people: Person[]; size?: 20 | 24 }) {
  const shown = people.length > 3 ? people.slice(0, 2) : people;
  const rest = people.length - shown.length;
  const overlap = size === 20 ? "-ms-[7px]" : "-ms-2";
  return (
    <span className="flex items-center" aria-label={`${people.length} people here`}>
      {shown.map((person, index) => (
        <span key={person.principal} className={index ? overlap : undefined}>
          <PersonAvatar person={person} tone={toneOf(index)} size={size} ring />
        </span>
      ))}
      {rest > 0 ? (
        <span
          className={cn(
            overlap,
            "inline-flex items-center justify-center rounded-full bg-emphasis type-caption-medium text-ink-secondary ring-2 ring-surface",
            size === 20 ? "size-5" : "size-6",
          )}
        >
          {rest}+
        </span>
      ) : null}
    </span>
  );
}

/** The presence row: everyone here, then Astro when it works in the artifact. */
export function Presence({ people, astro = true }: { people: Person[]; astro?: boolean }) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {people.length ? <AvatarStack people={people} /> : null}
      {astro ? <AstroAvatar size={20} /> : null}
    </span>
  );
}

/** The version chip: 22 high, padding 0 8, gap 5, radius 6, 12 px history icon. */
export function VersionChip({ children, onClick, pressed }: { children: ReactNode; onClick?: () => void; pressed?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      aria-label={`Version history, ${typeof children === "string" ? children : ""}`.trim()}
      className="inline-flex h-[22px] shrink-0 items-center gap-[5px] rounded-md border border-border px-2 type-caption text-ink-secondary outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-muted"
    >
      <History aria-hidden="true" className="size-3 text-muted-foreground" />
      {children}
    </button>
  );
}

/** The marked area as a chip: 22 high, padding 0 7, gap 5, radius 6. */
export function AreaChip({ icon: Icon, label, onSurface = false }: { icon: LucideIcon; label: string; onSurface?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex h-[22px] w-fit max-w-full shrink-0 items-center gap-[5px] rounded-md px-[7px] type-caption-medium text-lake-strong",
        onSurface ? "border border-border bg-surface" : "bg-lake-subtle",
      )}
    >
      <Icon aria-hidden="true" className="size-3 shrink-0 text-lake" />
      <span className="truncate">{label}</span>
    </span>
  );
}

/** An @ mention: 22 high, padding 0 7 0 5, gap 4, radius 6, muted with a border. */
export function MentionChip({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <span className="inline-flex h-[22px] max-w-full shrink-0 items-center gap-1 rounded-md border border-border bg-muted ps-[5px] pe-[7px] type-caption-medium text-foreground">
      <Icon aria-hidden="true" className="size-3 shrink-0 text-ink-secondary" />
      <span className="truncate">{label}</span>
    </span>
  );
}

export function actorPerson(actor: Actor): Person {
  return actor.type === "astro" ? actor.on_behalf_of : actor.person;
}

/** "2 min ago", "yesterday", "Nov 28". */
export function editedWhen(iso: string, now = Date.now()): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const minutes = Math.round((now - then) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  const today = new Date(now);
  const date = new Date(then);
  if (date.toDateString() === today.toDateString()) return `${hours} h ago`;
  const yesterday = new Date(now - 86_400_000);
  if (date.toDateString() === yesterday.toDateString()) return "yesterday";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** "Sara M.": the first name and the last name's initial, as history and cards show people. */
export function shortName(name: string): string {
  const parts = name.trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : name;
}
