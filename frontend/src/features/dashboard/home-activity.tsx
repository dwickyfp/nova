import { Link } from "@tanstack/react-router";
import { cn } from "@/lib/utils";
import { LoadErrorCard } from "@/components/ui/load-error-card";
import { formatRelativeTime } from "./home-data";
import { activitySentence, useHomeActivity } from "./home-api";

// Spec "Avatar" tones for people; scheduled runs (no person) use Slate.
const avatarTones = [
  "bg-avatar-lake-bg text-avatar-lake",
  "bg-avatar-green-bg text-avatar-green",
  "bg-avatar-amber-bg text-avatar-amber",
  "bg-avatar-rose-bg text-avatar-rose",
];
const systemTone = "bg-emphasis text-ink-secondary";

function initials(name: string | null): string {
  const parts = (name ?? "").split(/[\s._-]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const letters = parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts[1][0];
  return letters.toUpperCase();
}

function toneFor(name: string | null, kind: string): string {
  if (kind === "task_graph_run" || !name) return systemTone;
  let hash = 0;
  for (const char of name ?? "") hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return avatarTones[hash % avatarTones.length];
}

const RECENT_MS = 3 * 60 * 60 * 1000;

/** Frame 01: "12 min ago" and "1 h ago" for recent events, then the clock time today. */
function activityTime(value: string, now = Date.now()): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "—";
  const date = new Date(time);
  if (now - time < RECENT_MS || date.toDateString() !== new Date(now).toDateString()) {
    return formatRelativeTime(value, now);
  }
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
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
      className="flex w-full shrink-0 flex-col gap-1 rounded-xl border border-border bg-surface px-4 py-3.5 max-sm:px-3.5 max-sm:pt-0 md:w-[296px] lg:w-[360px]"
    >
      <div className="flex items-center gap-2 max-sm:min-h-11">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 id="home-activity-title" className="type-title-section text-foreground max-sm:type-body-medium">
            Activity
          </h2>
          {activity.data?.scope === "own" ? (
            <p className="type-caption text-muted-foreground">Your grants, model runs and task runs</p>
          ) : null}
        </div>
        {/* P1b: the full history is in Audit, for roles that may read everyone's. */}
        {activity.data?.scope === "all" ? (
          <Link to="/monitoring/audit" className="-me-1 flex min-h-11 items-center px-1 type-caption-medium text-lake hover:underline sm:hidden">
            View audit
          </Link>
        ) : null}
      </div>
      {activity.isLoading ? (
        <p className="py-1 type-caption text-muted-foreground">Loading activity…</p>
      ) : activity.isError ? (
        <LoadErrorCard title="Activity could not load" onRetry={() => void activity.refetch()} healthLink={false} className="mt-1">
          Try again in a moment.
        </LoadErrorCard>
      ) : items.length === 0 ? (
        <p className="py-1 type-caption text-muted-foreground">No grants, model runs or task runs yet.</p>
      ) : (
        <ul className="flex flex-col gap-1 max-sm:gap-0 sm:max-lg:gap-4">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex min-h-10 items-start gap-2.5 py-1 max-sm:min-h-16 max-sm:items-center max-sm:gap-3 max-sm:border-b max-sm:border-divider max-sm:px-1 max-sm:last:border-b-0"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-[22px] shrink-0 items-center justify-center rounded-full type-caption-medium max-sm:size-8",
                  toneFor(item.user_name, item.kind),
                )}
              >
                {initials(item.user_name)}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate type-body text-foreground max-sm:type-body-medium">{activitySentence(item)}</span>
                <span className="type-caption text-muted-foreground">{activityTime(item.event_time)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
