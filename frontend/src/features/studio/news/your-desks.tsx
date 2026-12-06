import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Clock, GripVertical, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { humanize } from "./format";
import { newspaperApi, type Newspaper, type NewsPreferences } from "./newspaper-api";
import { Segmented } from "./paper-parts";

const DEFAULTS: NewsPreferences = { version: 1, order: [], hidden: [], front_page: "material", learn: true, email_critical: false };

/**
 * SPEC News N6b "Your desks": the reader's own order of desks, which desks are
 * quiet, what may reach the front page and whether reactions reorder the paper.
 * Saved as the reader's own preference; nothing here changes what they can read.
 */
export function YourDesks({
  paper,
  onClose,
  onSaved,
}: {
  paper: Newspaper;
  onClose: () => void;
  onSaved: (preferences: NewsPreferences) => void;
}) {
  const start = paper.preferences ?? DEFAULTS;
  const [order, setOrder] = useState(() => paper.sections.map((section) => section.view_id));
  const [hidden, setHidden] = useState(() => new Set(start.hidden));
  const [front, setFront] = useState(start.front_page);
  const [learn, setLearn] = useState(start.learn);
  const [email, setEmail] = useState(start.email_critical ?? false);
  const times = editionTimes(paper);
  const [dragging, setDragging] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () =>
      newspaperApi.savePreferences({
        version: 1,
        order,
        hidden: order.filter((id) => hidden.has(id)),
        front_page: front,
        learn,
        email_critical: email,
      }),
    onSuccess: (saved) => onSaved(saved),
  });
  const sections = new Map(paper.sections.map((section) => [section.view_id, section]));
  const move = (id: string, to: number) =>
    setOrder((current) => {
      const next = current.filter((item) => item !== id);
      next.splice(Math.max(0, Math.min(next.length, to)), 0, id);
      return next;
    });
  return (
    <aside aria-label="Your desks" data-slot="your-desks" className="flex h-full w-[340px] shrink-0 flex-col border-s border-border bg-surface max-md:absolute max-md:inset-y-0 max-md:end-0 max-md:z-30">
      <div className="flex h-[50px] shrink-0 items-center gap-2.5 border-b border-border ps-4 pe-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <p className="type-caption text-muted-foreground">Personalize this paper</p>
          <h2 className="type-body-medium text-foreground">Your desks</h2>
        </div>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Close your desks" onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-3.5">
        <p className="w-[300px] max-w-full type-caption text-muted-foreground">
          Drag to change the order in the paper. Hidden desks still raise critical stories.
        </p>
        <ul aria-label="Desks in your order" className="flex flex-col">
          {order.map((id, index) => {
            const section = sections.get(id);
            if (!section) return null;
            const on = !hidden.has(id);
            const name = humanize(section.name);
            return (
              <li
                key={id}
                draggable
                onDragStart={() => setDragging(id)}
                onDragEnd={() => setDragging(null)}
                onDragOver={(event) => {
                  event.preventDefault();
                  if (dragging && dragging !== id) move(dragging, index);
                }}
                className={cn("flex h-9 items-center gap-2 border-b border-divider", dragging === id && "opacity-60")}
              >
                <button
                  type="button"
                  aria-label={`Move ${name}. Use the up and down arrow keys`}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                      event.preventDefault();
                      move(id, index + (event.key === "ArrowUp" ? -1 : 1));
                    }
                  }}
                  className="cursor-grab rounded-sm text-disabled focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <GripVertical aria-hidden="true" className="size-3.5" />
                </button>
                <span className={cn("min-w-0 flex-1 truncate type-body", on ? "text-foreground" : "text-muted-foreground")}>{name}</span>
                <span className="shrink-0 type-caption text-muted-foreground tabular-nums">{section.stories.length} today</span>
                <Switch
                  checked={on}
                  aria-label={`Show ${name} in the paper`}
                  onCheckedChange={(checked) =>
                    setHidden((current) => {
                      const next = new Set(current);
                      if (checked) next.delete(id);
                      else next.add(id);
                      return next;
                    })
                  }
                />
              </li>
            );
          })}
        </ul>
        <div className="flex flex-col gap-1.5">
          <p className="type-caption-medium text-ink-secondary">Put a story on the front page when it is</p>
          <Segmented
            label="Front page threshold"
            items={[
              { value: "critical", label: "Critical only" },
              { value: "material", label: "Material and up" },
            ]}
            value={front}
            onChange={setFront}
          />
        </div>
        {times.length ? (
          <div className="flex flex-col gap-1.5">
            <p id="edition-time" className="type-caption-medium text-ink-secondary">Edition time</p>
            <p
              aria-labelledby="edition-time"
              title="Each desk's News settings set when its edition is pressed"
              className="flex h-7 items-center gap-2 rounded-(--radius-control) border border-input px-2.5 type-body text-foreground"
            >
              <Clock aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate tabular-nums">{times.join(", ")}</span>
            </p>
          </div>
        ) : null}
        <div className="flex items-center gap-3">
          <div className="flex min-w-0 flex-1 flex-col">
            <p className="type-body text-foreground">Email me critical stories</p>
            <p className="type-caption text-muted-foreground">As soon as Astro verifies them</p>
          </div>
          <Switch checked={email} aria-label="Email me critical stories" onCheckedChange={setEmail} />
        </div>
        <div className="flex items-center gap-3">
          <div className="flex min-w-0 flex-1 flex-col">
            <p className="type-body text-foreground">Learn from More like this</p>
            <p className="type-caption text-muted-foreground">Stories you mark shape the next edition</p>
          </div>
          <Switch checked={learn} aria-label="Learn from More like this" onCheckedChange={setLearn} />
        </div>
        {save.isError ? (
          <p role="alert" className="type-caption text-destructive">Your desks could not be saved. Try again.</p>
        ) : null}
      </div>
      <div className="flex h-[52px] shrink-0 items-center justify-end gap-2 border-t border-border px-4">
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" size="sm" disabled={save.isPending} onClick={() => save.mutate()}>
          Save
        </Button>
      </div>
    </aside>
  );
}

/** "06:00 · Asia/Jakarta" for each distinct time the reader's desks press their next edition. */
function editionTimes(paper: Newspaper): string[] {
  const times = paper.sections.flatMap((section) => {
    if (!section.next_edition_at || !section.timezone) return [];
    const at = new Date(section.next_edition_at);
    if (Number.isNaN(at.getTime())) return [];
    try {
      const clock = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: section.timezone });
      return [`${clock} · ${section.timezone}`];
    } catch {
      return [];
    }
  });
  return [...new Set(times)];
}
