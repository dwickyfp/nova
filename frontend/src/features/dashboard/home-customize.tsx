import { useState } from "react";
import { GripVertical, RotateCcw, SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DEFAULT_LAYOUT, useSaveLayout, type HomeLayout, type Period, type SectionId } from "./home-api";

const SECTION_META: Record<SectionId, { title: string; description: string }> = {
  metrics: { title: "Metrics", description: "Four headline figures for your role" },
  query_volume: { title: "Query volume", description: "Queries per hour, today vs last week" },
  pinned: { title: "Pinned", description: "Files, dashboards and agents you pinned" },
  recent_work: { title: "Recent work", description: "Files, notebooks and dashboards" },
  activity: { title: "Activity", description: "Grants, runs and model changes you can see" },
  suggestions: { title: "Start with a template", description: "Editable SQL with sample data" },
};

const periods: { value: Period; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
];

/** Frame 01b: show, hide and reorder Home sections, and pick the metric period. */
export function CustomizeHome({ layout }: { layout: HomeLayout }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<HomeLayout>(layout);
  const [dragging, setDragging] = useState<SectionId | null>(null);
  const save = useSaveLayout();

  const toggle = (id: SectionId, shown: boolean) =>
    setDraft((current) => ({
      ...current,
      hidden: shown ? current.hidden.filter((item) => item !== id) : [...current.hidden, id],
    }));

  const move = (id: SectionId, to: number) =>
    setDraft((current) => {
      const order = current.order.filter((item) => item !== id);
      order.splice(Math.max(0, Math.min(to, order.length)), 0, id);
      return { ...current, order };
    });

  const onSave = () =>
    save.mutate(draft, {
      onSuccess: () => setOpen(false),
      onError: () => toast.error("Your Home layout could not be saved. Try again later."),
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setDraft(layout);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <SlidersHorizontal />
          Customize
        </Button>
      </DialogTrigger>
      <DialogContent className="gap-0 sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>Customize Home</DialogTitle>
          <DialogDescription>Choose what shows on your Home page. Only you see these changes.</DialogDescription>
        </DialogHeader>
        <ul aria-label="Home sections" className="mt-3 flex flex-col border-b border-divider pb-2">
          {draft.order.map((id, index) => {
            const meta = SECTION_META[id];
            const shown = !draft.hidden.includes(id);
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
                className="flex min-h-[46px] items-center gap-2"
              >
                <button
                  type="button"
                  aria-label={`Move ${meta.title}. Use the arrow keys to reorder.`}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowUp") {
                      event.preventDefault();
                      move(id, index - 1);
                    } else if (event.key === "ArrowDown") {
                      event.preventDefault();
                      move(id, index + 1);
                    }
                  }}
                  className="flex size-4 cursor-grab items-center justify-center rounded-xs text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <GripVertical aria-hidden="true" className="size-3.5" />
                </button>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="type-body text-foreground">{meta.title}</span>
                  <span className="truncate type-caption text-muted-foreground">{meta.description}</span>
                </span>
                <Switch
                  checked={shown}
                  onCheckedChange={(value) => toggle(id, value)}
                  aria-label={`Show ${meta.title}`}
                />
              </li>
            );
          })}
        </ul>
        <div className="flex flex-col gap-2 pt-3.5 pb-4">
          <p className="type-caption text-muted-foreground">Metric period</p>
          <Tabs value={draft.period} onValueChange={(value) => setDraft({ ...draft, period: value as Period })}>
            <TabsList indicatorVariant="pill" aria-label="Metric period" className="self-start">
              {periods.map((item) => (
                <TabsTrigger key={item.value} value={item.value}>
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
        <DialogFooter className="items-center sm:justify-between">
          <Button variant="ghost" onClick={() => setDraft(DEFAULT_LAYOUT)}>
            <RotateCcw />
            Reset to default
          </Button>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={onSave} disabled={save.isPending}>
              Save
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
