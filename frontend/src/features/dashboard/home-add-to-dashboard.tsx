import { useState } from "react";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/auth-store";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import type { DashboardDefinition } from "@/features/native-dataviz/contracts";
import { nativeDocuments } from "@/features/native-dataviz/documents";
import { useDashboards } from "@/features/native-dataviz/dashboard/hooks";
import { slotOnPage, type Widget } from "@/features/native-dataviz/dashboard/layout";

/** What a Home figure carries onto a dashboard: a text card with its value. */
export type FigureSnapshot = {
  title: string;
  value: string;
  /** "+3.1% vs yesterday", when the figure has a comparison. */
  change?: string;
  /** The window the figure covers, such as "Since 00:00". */
  window: string;
};

/** The card text: value, change, window and when it was taken. */
export function figureText(figure: FigureSnapshot, now: Date): string {
  const taken = now.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const head = figure.change ? `${figure.value} · ${figure.change}` : figure.value;
  return `${head}\n${figure.window} · as of ${taken}`;
}

/**
 * Adds the figure to the first page of a dashboard draft as a text widget,
 * through the dashboard's own operations API (the same `widget.add` the editor
 * sends). Home figures come from your own activity, not from a dataset, so the
 * card holds the value at the time it was added.
 */
export async function addFigureToDashboard(epoch: number, dashboardId: string, figure: FigureSnapshot, now = new Date()) {
  const documents = nativeDocuments(epoch);
  const draft = await documents.read("dashboards", dashboardId, { draft: true });
  const definition = draft.definition as DashboardDefinition;
  const page = definition.pages[0];
  if (!page) throw new Error("This dashboard has no page to add to.");
  const widget = {
    kind: "text",
    widget_id: crypto.randomUUID(),
    title: figure.title,
    locked: false,
    text: figureText(figure, now),
    style: "body",
    layout: slotOnPage(page, 3, 2),
  } as Widget;
  const operationId = crypto.randomUUID();
  return documents.apply(dashboardId, {
    operation_id: operationId,
    expected_revision: draft.revision,
    changes: [{ op: "widget.add", page_id: page.page_id, widget }],
  });
}

/** Frame 01d "Add to a dashboard": choose one of the dashboards you can edit. */
export function AddToDashboardDialog({
  figure,
  open,
  onOpenChange,
}: {
  figure: FigureSnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const epoch = useAuthStore((state) => state.securityEpoch);
  const dashboards = useDashboards();
  const editable = dashboards.entries.filter((entry) => entry.editable);
  const [chosen, setChosen] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const target = editable.find((entry) => entry.resource_id === chosen);

  const add = async () => {
    if (!target) return;
    setSaving(true);
    try {
      await addFigureToDashboard(epoch, target.resource_id, figure);
      toast.success(`Added ${figure.title} to ${target.title}.`);
      onOpenChange(false);
      setChosen("");
    } catch (error) {
      toast.error(`The figure was not added. ${error instanceof Error ? error.message : "Try again later."}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>Add to a dashboard</DialogTitle>
          <DialogDescription>
            {figure.title} goes on the first page as a text card with today’s value. It does not update after that.
          </DialogDescription>
        </DialogHeader>
        {dashboards.pending ? (
          <p className="type-caption text-muted-foreground">Loading your dashboards…</p>
        ) : editable.length === 0 ? (
          <p className="type-caption text-muted-foreground">You have no dashboards you can edit. Create one in Studio first.</p>
        ) : (
          <RadioGroup
            aria-label="Dashboard"
            value={chosen}
            onValueChange={setChosen}
            className="flex max-h-[260px] flex-col gap-1 overflow-y-auto"
          >
            {editable.map((entry) => (
              <label
                key={entry.resource_id}
                className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 hover:bg-subtle"
              >
                <RadioGroupItem value={entry.resource_id} />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate type-body text-foreground">{entry.title}</span>
                  <span className="truncate type-caption text-muted-foreground">{entry.space.name}</span>
                </span>
              </label>
            ))}
          </RadioGroup>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!target || saving} onClick={() => void add()}>
            {saving ? "Adding…" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
