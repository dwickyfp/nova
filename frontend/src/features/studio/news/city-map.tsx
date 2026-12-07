import { cn } from "@/lib/utils";
import type { Story } from "./newspaper-api";

const WIDTH = 340;
const HEIGHT = 150;
/** A simplified outline of Java and Bali, drawn in the map's own 340 × 150 box. */
const JAVA = "M14 58L52 46L96 50L140 58L188 62L232 66L276 72L300 84L278 94L230 92L180 88L130 84L82 80L40 76L16 68Z";
const BALI = "M312 86L326 82L334 90L322 96Z";
/** Java and Bali in degrees; inside it the outline above is drawn behind the dots. */
const JAVA_BOUNDS = { west: 105, east: 116, north: -5.5, south: -9 };

type Dot = { name: string; x: number; y: number; size: number; tone: "story" | "above" | "rest" };

function project(lat: number, lon: number, java: boolean, box: { west: number; east: number; north: number; south: number }) {
  if (java) return { x: 44 + (lon - 106.85) * 34.2, y: 56 + (-6.21 - lat) * 15.5 };
  const pad = 24;
  const x = pad + ((lon - box.west) / Math.max(box.east - box.west, 0.01)) * (WIDTH - 2 * pad);
  const y = pad + ((box.north - lat) / Math.max(box.north - box.south, 0.01)) * (HEIGHT - 2 * pad - 20);
  return { x, y };
}

/**
 * SPEC News N2 "Where the refunds moved": each city the story names as a dot
 * sized by its value on the edition day. The story's own city carries its
 * tone; other cities above their baseline are marked, the rest stay grey.
 */
export function CityMap({ story }: { story: Story }) {
  const places = story.places ?? {};
  const values = new Map<string, { after: number; above: boolean }>();
  if (story.slice) values.set(story.slice.value, { after: story.after, above: story.change > 0 });
  for (const peer of story.peers ?? []) {
    values.set(peer.value, { after: peer.after, above: peer.before > 0 && peer.after > peer.before * 1.1 });
  }
  const named = Object.entries(places).filter(([name]) => values.has(name));
  if (named.length < 2) return null;
  const lats = named.map(([, [lat]]) => lat);
  const lons = named.map(([, [, lon]]) => lon);
  const box = { west: Math.min(...lons), east: Math.max(...lons), north: Math.max(...lats), south: Math.min(...lats) };
  const java = box.west >= JAVA_BOUNDS.west && box.east <= JAVA_BOUNDS.east && box.north <= JAVA_BOUNDS.north && box.south >= JAVA_BOUNDS.south;
  const top = Math.max(...named.map(([name]) => Math.abs(values.get(name)!.after)), 1);
  const dots: Dot[] = named.map(([name, [lat, lon]]) => {
    const { x, y } = project(lat, lon, java, box);
    const value = values.get(name)!;
    return {
      name,
      x,
      y,
      size: Math.round(5 + 15 * Math.sqrt(Math.abs(value.after) / top)),
      tone: name === story.slice?.value ? "story" : value.above ? "above" : "rest",
    };
  });
  // The story's city, the cities above baseline and the two largest others carry a name.
  const labelled = new Set([
    ...dots.filter((dot) => dot.tone !== "rest").map((dot) => dot.name),
    ...dots.filter((dot) => dot.tone === "rest").sort((a, b) => b.size - a.size).slice(0, 2).map((dot) => dot.name),
  ]);
  const bad = story.impact !== "favorable";
  const metric = story.metric_label.toLowerCase();
  return (
    <figure
      data-slot="city-map"
      aria-label={`${story.metric_label} by city on the edition day`}
      className="relative h-[150px] w-full max-w-[340px] overflow-hidden rounded-lg bg-subtle"
    >
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} width="100%" height="100%" preserveAspectRatio="xMidYMid meet" aria-hidden="true" className="absolute inset-0">
        {java ? (
          <>
            <path d={JAVA} className="fill-emphasis" />
            <path d={BALI} className="fill-emphasis" />
          </>
        ) : null}
        {dots.map((dot) => (
          <circle
            key={dot.name}
            cx={dot.x}
            cy={dot.y}
            r={dot.size / 2}
            opacity={dot.tone === "rest" ? 1 : 0.9}
            className={cn(
              dot.tone === "story" ? (bad ? "fill-status-danger" : "fill-status-success") : dot.tone === "above" ? "fill-status-warning" : "fill-disabled",
            )}
          />
        ))}
        {dots
          .filter((dot) => labelled.has(dot.name))
          .map((dot) => (
            <text
              key={dot.name}
              x={dot.tone === "story" ? dot.x - dot.size / 2 - 2 : dot.x + 6}
              y={dot.tone === "story" ? dot.y - dot.size / 2 - 6 : dot.y + (dot.y > HEIGHT / 2 ? 14 : -8)}
              textAnchor={dot.tone === "story" ? "end" : "start"}
              className={cn(
                "type-caption",
                dot.tone === "story" ? (bad ? "fill-status-danger font-medium" : "fill-status-success font-medium") : dot.tone === "above" ? "fill-status-warning" : "fill-ink-secondary",
              )}
            >
              {dot.name}
            </text>
          ))}
      </svg>
      <ul className="sr-only">
        {dots.map((dot) => (
          <li key={dot.name}>
            {dot.name}: {dot.tone === "story" ? "this story" : dot.tone === "above" ? "above baseline" : "near baseline"}
          </li>
        ))}
      </ul>
      <figcaption className="absolute bottom-2.5 left-2.5 flex items-center gap-1.5 type-caption text-muted-foreground">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-disabled" />
        Dot size = {metric}
        <span aria-hidden="true" className="ms-1 size-1.5 rounded-full bg-status-danger" />
        Above baseline
      </figcaption>
    </figure>
  );
}
