import { cn } from "@/lib/utils";
import { formatRelativeTime } from "./home-data";
import { activitySentence, useHomeActivity } from "./home-api";

const avatarTones = [
  "bg-tile-green-bg text-tile-green",
  "bg-tile-rose-bg text-tile-rose",
  "bg-tile-slate-bg text-tile-slate",
  "bg-tile-lake-bg text-tile-lake",
  "bg-tile-amber-bg text-tile-amber",
];

function initials(name: string | null): string {
  const parts = (name ?? "").split(/[\s._-]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const letters = parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts[1][0];
  return letters.toUpperCase();
}

function toneFor(name: string | null): string {
  let hash = 0;
  for (const char of name ?? "") hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return avatarTones[hash % avatarTones.length];
}

/**
 * Frame 01 Activity: grants, model runs and task runs from the audit log that
 * the caller may read. Security and user admins see everyone's; other roles
 * see their own.
 */
export function ActivityCard() {
  const activity = useHomeActivity();
  const items = activity.data?.items ?? [];

  return (
    <section
      aria-labelledby="home-activity-title"
      className="flex w-full shrink-0 flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 pt-3.5 pb-3 lg:w-[360px]"
    >
      <div className="flex min-h-6 flex-col justify-center">
        <h2 id="home-activity-title" className="type-title-section text-foreground">
          Activity
        </h2>
        {activity.data?.scope === "own" ? (
          <p className="type-caption text-muted-foreground">Your grants, model runs and task runs</p>
        ) : null}
      </div>
      {activity.isLoading ? (
        <p className="py-1 type-caption text-muted-foreground">Loading activity…</p>
      ) : activity.isError ? (
        <p className="py-1 type-caption text-muted-foreground">Activity could not be loaded.</p>
      ) : items.length === 0 ? (
        <p className="py-1 type-caption text-muted-foreground">No grants, model runs or task runs yet.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {items.map((item) => (
            <li key={item.id} className="flex items-start gap-2.5">
              <span
                aria-hidden="true"
                className={cn(
                  "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full type-caption-medium",
                  toneFor(item.user_name),
                )}
              >
                {initials(item.user_name)}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate type-body text-foreground">{activitySentence(item)}</span>
                <span className="type-caption text-muted-foreground">{formatRelativeTime(item.event_time)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
