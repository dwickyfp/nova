/**
 * AR8 Review Astro's changes and AR8b Version history: one 340 px drawer on
 * the right of the artifact with Changes and History tabs.
 */
import { Check, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/features/native-dataviz/lake-kit";
import { cn } from "@/lib/utils";
import type { LogEntry, StoredChange } from "./api";
import type { ChangeRun } from "./editor-contract";
import { AstroAvatar, PersonAvatar, shortName, toneOf } from "./kit";

export type DrawerTab = "changes" | "history";

/** Inserted text is lake and underlined; deleted text is red and struck. */
export function ChangeText({ runs }: { runs: ChangeRun[] }) {
  return (
    <p className="type-body text-foreground">
      {runs.map((run, index) => (
        <span
          key={index}
          className={cn(
            run.mark === "insert" && "text-lake underline decoration-lake underline-offset-2",
            run.mark === "delete" && "text-status-danger line-through decoration-status-danger",
          )}
        >
          {run.text}
        </span>
      ))}
    </p>
  );
}

function Tabs({ tab, onTab, pending, versions }: { tab: DrawerTab; onTab: (tab: DrawerTab) => void; pending: number; versions: number }) {
  const item = (id: DrawerTab, label: string, count: number | null) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === id}
      onClick={() => onTab(id)}
      className={cn(
        "relative flex h-full items-center gap-1.5 type-body outline-none focus-visible:ring-2 focus-visible:ring-ring",
        tab === id ? "type-body-medium text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-foreground" : "text-ink-secondary",
      )}
    >
      {label}
      {count !== null ? <span className="type-caption text-muted-foreground tabular-nums">{count}</span> : null}
    </button>
  );
  return (
    <div role="tablist" className="flex h-8 shrink-0 items-end gap-5 border-b border-border px-3.5">
      {item("changes", "Changes", tab === "changes" ? pending : null)}
      {item("history", "History", tab === "history" ? versions : null)}
    </div>
  );
}

export function ReviewDrawer({
  tab,
  onTab,
  onClose,
  changes,
  log,
  me,
  revision,
  viewing,
  readOnly,
  busy,
  focused,
  onFocus,
  onDecide,
  onView,
  onRestore,
  noun,
}: {
  tab: DrawerTab;
  onTab: (tab: DrawerTab) => void;
  onClose: () => void;
  changes: StoredChange[];
  log: LogEntry[];
  me: string | null;
  revision: number;
  viewing: number | null;
  readOnly: boolean;
  busy: boolean;
  focused: string | null;
  onFocus: (changeId: string) => void;
  onDecide: (decision: "accept" | "reject", changeIds: string[]) => void;
  onView: (revision: number | null) => void;
  onRestore: (revision: number) => void;
  /** "doc", "sheet", … for "Show in doc". */
  noun: string;
}) {
  const [who, setWho] = useState<"all" | "astro" | "people">("all");
  const pending = changes.filter((c) => c.status === "pending");
  const accepted = changes.filter((c) => c.status === "accepted").length;
  const shown = log.filter((entry) => who === "all" || (who === "astro") === (entry.actor.type === "astro"));
  return (
    <aside
      aria-label={tab === "changes" ? "Review changes" : "Version history"}
      data-testid="review-drawer"
      className="flex h-full w-[340px] shrink-0 flex-col border-s border-border bg-surface"
    >
      <div className="flex h-10 shrink-0 items-center gap-2 ps-3.5 pe-2">
        <h2 className="flex-1 type-title-section">{tab === "changes" ? "Review changes" : "Version history"}</h2>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      </div>
      <Tabs tab={tab} onTab={onTab} pending={changes.length} versions={log.length} />
      {tab === "changes" ? (
        <>
          <ol className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3.5">
            {changes.length === 0 ? (
              <li className="type-caption text-muted-foreground">Astro has no changes waiting here.</li>
            ) : null}
            {changes.map((change) => (
              <li
                key={change.change_id}
                className={cn(
                  "flex flex-col gap-1.5 rounded-[10px] border p-3",
                  change.change_id === (focused ?? pending[0]?.change_id) && change.status === "pending" ? "border-lake" : "border-border",
                  change.status === "accepted" ? "bg-subtle" : "bg-surface",
                )}
              >
                <div className="flex items-center gap-1.5">
                  <span className="type-caption-medium text-muted-foreground">{change.index}</span>
                  <span className="min-w-0 flex-1 truncate type-caption-medium">{change.location}</span>
                  {change.status !== "pending" ? (
                    <span className={cn(
                      "inline-flex h-[18px] items-center gap-[5px] rounded-[10px] ps-[7px] pe-2 type-caption",
                      change.status === "accepted" ? "bg-status-success-bg text-status-success" : "bg-status-neutral-bg text-status-neutral",
                    )}>
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                      {change.status === "accepted" ? "Accepted" : "Rejected"}
                    </span>
                  ) : null}
                </div>
                <ChangeText runs={change.runs} />
                <p className="type-caption text-muted-foreground">{change.reason}</p>
                {change.status === "pending" && !readOnly ? (
                  <div className="flex items-center gap-1.5">
                    <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => onDecide("accept", [change.change_id])}>
                      <Check aria-hidden="true" />
                      Accept
                    </Button>
                    <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onDecide("reject", [change.change_id])}>
                      <X aria-hidden="true" />
                      Reject
                    </Button>
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={() => onFocus(change.change_id)}
                      className="rounded-xs type-caption text-lake outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Show in {noun}
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
          {changes.length ? (
            <div className="flex h-12 shrink-0 items-center gap-2 border-t border-border px-3.5">
              <span className="flex-1 type-caption text-muted-foreground">
                {accepted} of {changes.length} accepted
              </span>
              {pending.length && !readOnly ? (
                <>
                  <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onDecide("reject", [])}>
                    Reject rest
                  </Button>
                  <Button type="button" size="sm" disabled={busy} onClick={() => onDecide("accept", [])}>
                    <Check aria-hidden="true" />
                    Accept rest
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className="flex h-10 shrink-0 items-center gap-1.5 px-3.5 pt-2">
            <Segmented
              label="Show versions by"
              value={who}
              onChange={setWho}
              items={[
                { value: "all", label: "All" },
                { value: "astro", label: "Astro" },
                { value: "people", label: "People" },
              ]}
            />
          </div>
          <ol className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2">
            {shown.map((entry) => {
              const on = (viewing ?? revision) === entry.revision && viewing !== null;
              const latest = entry.revision === revision;
              const pendingRun = latest && pending.length > 0;
              return (
                <li key={entry.revision}>
                  <button
                    type="button"
                    onClick={() => onView(latest ? null : entry.revision)}
                    aria-current={on ? "true" : undefined}
                    className={cn(
                      "flex w-full items-start gap-2.5 rounded-lg px-2 py-2.5 text-start outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring",
                      on && "bg-selected hover:bg-selected",
                    )}
                  >
                    {entry.actor.type === "astro" ? (
                      <AstroAvatar size={20} />
                    ) : (
                      <PersonAvatar person={entry.actor.person} tone={toneOf(entry.actor.person.principal === me ? 0 : 1)} size={20} />
                    )}
                    <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
                      <span className="flex items-center gap-1.5">
                        <span className="type-body-medium">v{entry.revision}</span>
                        <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground">
                          {entry.actor.type === "astro" ? "Astro" : shortName(entry.actor.person.display_name)}
                        </span>
                        <span className="type-caption text-muted-foreground">{when(entry.created_at)}</span>
                      </span>
                      <span className="type-caption text-ink-secondary">{entry.summary}</span>
                    </span>
                  </button>
                  {on || pendingRun ? (
                    <span className={cn("-mt-2 flex items-center gap-1.5 rounded-b-lg ps-[38px] pb-2.5", on && "bg-selected")}>
                      <span className="inline-flex h-[18px] items-center rounded-md bg-muted px-1.5 type-caption text-ink-secondary">
                        {on ? "Viewing" : "Pending"}
                      </span>
                      {on && !readOnly ? (
                        <button
                          type="button"
                          onClick={() => onRestore(entry.revision)}
                          className="rounded-xs type-caption text-lake outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          Restore
                        </button>
                      ) : null}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ol>
        </>
      )}
    </aside>
  );
}

/** "09:31" today, "Yesterday", otherwise "Nov 26". */
export function when(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  }
  const yesterday = new Date(now.getTime() - 86_400_000);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
