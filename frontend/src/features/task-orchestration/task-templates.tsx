import { useState } from "react";
import {
  Brain,
  CalendarClock,
  CircleCheck,
  Cloud,
  Folder,
  Upload,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type Category = "Loading" | "Transform" | "Quality checks" | "Export" | "ML";
const icons: Record<Category, LucideIcon> = {
  Loading: Folder,
  Transform: CalendarClock,
  "Quality checks": CircleCheck,
  Export: Upload,
  ML: Brain,
};
type Template = {
  title: string;
  category: Category;
  description: string;
  steps: string[];
  icon?: LucideIcon;
};
const templates: Template[] = [
  {
    title: "Daily rollup",
    category: "Transform",
    description: "Sum yesterday’s rows into a summary table",
    steps: [
      "Stage yesterday’s rows",
      "Group the rows and calculate totals",
      "Publish the daily summary",
    ],
  },
  {
    title: "Load new stage files",
    category: "Loading",
    description: "Copy each new file into a table, skip bad rows",
    steps: ["Load new files from the stage", "Record rejected rows for review"],
  },
  {
    title: "Sync from Snowflake",
    category: "Loading",
    icon: Cloud,
    description: "Copy changed rows from a Snowflake table",
    steps: [
      "Read changes from the configured source",
      "Merge the changes into the destination",
    ],
  },
  {
    title: "Data quality checks",
    category: "Quality checks",
    description: "Row counts, nulls and freshness with alerts",
    steps: [
      "Check row counts",
      "Check required fields",
      "Check data freshness",
      "Record failed checks",
    ],
  },
  {
    title: "Export to a partner",
    category: "Export",
    description: "Write a file to a stage on a schedule",
    steps: ["Prepare the partner extract", "Write the extract to a stage"],
  },
  {
    title: "Retrain a model",
    category: "ML",
    description: "Refresh features and retrain when data drifts",
    steps: [
      "Refresh training features",
      "Evaluate drift",
      "Run the approved training procedure",
    ],
  },
  {
    title: "Load a daily snapshot",
    category: "Loading",
    description: "Load and validate a daily extract",
    steps: ["Load the snapshot", "Validate the loaded rows"],
  },
  {
    title: "Load changes",
    category: "Loading",
    description: "Apply new records from an ingestion stream",
    steps: ["Read stream changes and merge them into the destination"],
  },
  {
    title: "Dimension refresh",
    category: "Transform",
    description: "Update dimension rows from source changes",
    steps: ["Identify changed keys", "Merge dimension rows"],
  },
  {
    title: "Rebuild a summary",
    category: "Transform",
    description: "Recalculate an aggregate table",
    steps: ["Calculate the summary", "Publish updated totals"],
  },
  {
    title: "Reconcile totals",
    category: "Quality checks",
    description: "Compare source and destination totals",
    steps: ["Calculate source and destination totals", "Record discrepancies"],
  },
  {
    title: "Archive a partition",
    category: "Export",
    description: "Copy a closed partition to a stage",
    steps: ["Select rows from the closed partition", "Write the archive file"],
  },
];
export type TaskDraft = {
  name: string;
  sql: string[];
  instructions?: string[];
};

export function TaskTemplates({
  close,
  choose,
}: {
  close: () => void;
  choose: (value: TaskDraft) => void;
}) {
  const [category, setCategory] = useState("All templates");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState(templates[0]);
  const visible = templates.filter(
    (t) =>
      (category === "All templates" || t.category === category) &&
      (t.title + " " + t.description)
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
  const picked = visible.includes(selected) ? selected : visible[0];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        placement="anchored"
        className="sm:top-[90px] sm:max-w-[820px]"
      >
        <DialogHeader>
          <DialogTitle>Start from a template</DialogTitle>
          <DialogDescription>
            Templates fill in the steps. You can change everything before
            saving.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 sm:flex-row">
          <nav
            aria-label="Template categories"
            className="flex flex-wrap gap-px sm:w-[168px] sm:shrink-0 sm:flex-col"
          >
            {["All templates", ...Object.keys(icons)].map((key) => (
              <button
                key={key}
                aria-pressed={category === key}
                onClick={() => setCategory(key)}
                className="flex h-7 items-center justify-between gap-2 rounded-md px-2 text-sm aria-pressed:bg-selected"
              >
                {key}
                <small>
                  {key === "All templates"
                    ? templates.length
                    : templates.filter((t) => t.category === key).length}
                </small>
              </button>
            ))}
          </nav>
          <div className="min-w-0 flex-1 space-y-2.5">
            <Input
              aria-label="Search templates"
              placeholder="Search templates"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="grid max-h-[234px] grid-cols-1 gap-2.5 overflow-y-auto sm:grid-cols-3">
              {visible.map((t) => {
                const Icon = t.icon ?? icons[t.category];
                return (
                  <button
                    key={t.title}
                    aria-pressed={picked === t}
                    onClick={() => setSelected(t)}
                    className="flex min-h-28 flex-col items-start gap-1 rounded-lg border p-3 text-left text-xs aria-pressed:border-primary aria-pressed:bg-selected"
                  >
                    <Icon className="size-6 rounded-md bg-muted p-1 text-muted-foreground" />
                    <strong className="text-sm font-medium">{t.title}</strong>
                    <span className="text-muted-foreground">
                      {t.description}
                    </span>
                    <span>
                      {t.steps.length} {t.steps.length === 1 ? "step" : "steps"}
                    </span>
                  </button>
                );
              })}
            </div>
            {!visible.length && <p>No matching templates.</p>}
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            disabled={!picked}
            onClick={() =>
              choose({
                name: picked.title.toLowerCase().replace(/ /g, "_"),
                sql: picked.steps.map(() => ""),
                instructions: picked.steps,
              })
            }
          >
            Use template
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
