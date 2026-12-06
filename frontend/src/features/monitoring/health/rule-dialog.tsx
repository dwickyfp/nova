import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Gauge, Trash2 } from "lucide-react";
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
import {
  deleteRule,
  saveRule,
  previewRule,
  type RuleDefinition,
  type RuleRevision,
} from "./api";

const initial: RuleDefinition = {
  name: "",
  signal: "be.disk_used_pct",
  direction: "above",
  threshold: 85,
  duration_minutes: 10,
  severity: "warning",
};
const signals: Record<RuleDefinition["signal"], string> = {
  "be.disk_used_pct": "Backend disk usage",
  "query.latency_p95_ms": "Query latency (p95)",
  "query.error_ratio": "Query error ratio",
  "job.compaction_failures": "Compaction job failures",
};
export function RuleDialog({
  rule,
  close,
  saved,
}: {
  rule?: RuleRevision;
  close: () => void;
  saved: () => void;
}) {
  const [id] = useState(() => rule?.rule_id ?? crypto.randomUUID());
  const [definition, setDefinition] = useState(rule?.definition ?? initial);
  const [deleting, setDeleting] = useState(false);
  const [previewInput, setPreviewInput] = useState(definition);
  useEffect(() => {
    const timer = setTimeout(() => setPreviewInput(definition), 250);
    return () => clearTimeout(timer);
  }, [definition]);
  const preview = useQuery({
    queryKey: ["operational-rule-preview", id, previewInput],
    queryFn: () => previewRule(previewInput),
    enabled:
      !deleting &&
      Boolean(previewInput.name.trim()) &&
      Number.isFinite(previewInput.threshold),
    retry: false,
  });
  const update = useMutation({
    mutationFn: () =>
      deleting && rule
        ? deleteRule(rule)
        : saveRule(id, rule?.revision ?? 0, definition),
    onSuccess: () => {
      saved();
      close();
    },
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!update.isPending) update.mutate();
  }
  const select =
    "border-input bg-background h-8 w-full rounded-md border px-2 text-sm";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !update.isPending) close();
      }}
    >
      <DialogContent placement="anchored" className="sm:top-[100px] sm:max-w-[520px]">
        <DialogHeader className="grid grid-cols-[32px_1fr] items-center gap-x-2 gap-y-0 text-left">
          <span className="bg-status-warning-bg text-status-warning row-span-2 grid size-8 place-items-center rounded-lg"><Gauge size={16} /></span>
          <DialogTitle>
            {deleting
              ? "Delete alert rule"
              : rule
                ? "Edit alert rule"
                : "Create alert rule"}
          </DialogTitle>
          <DialogDescription>
            {rule?.definition?.name ??
              "Monitor a resource, query or job health signal."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="grid gap-4">
          {deleting ? (
            <p>
              Delete this rule? An administrator can restore its previous
              definition.
            </p>
          ) : (
            <>
              <label className="grid gap-1">
                Name
                <Input
                  required
                  maxLength={128}
                  value={definition.name}
                  onChange={(e) =>
                    setDefinition({ ...definition, name: e.target.value })
                  }
                />
              </label>
              <label className="grid gap-1">
                Signal
                <select
                  className={select}
                  value={definition.signal}
                  onChange={(e) =>
                    setDefinition({
                      ...definition,
                      signal: e.target.value as RuleDefinition["signal"],
                    })
                  }
                >
                  {Object.entries(signals).map(([value, label]) => (
                    <option key={value} value={value}>
                      {value} · {label}
                    </option>
                  ))}
                </select>
              </label>
              <fieldset>
                <legend>Warn when</legend>
                <div className="flex items-center gap-2">
                  <select
                    aria-label="Threshold direction"
                    className={select}
                    value={definition.direction}
                    onChange={(e) =>
                      setDefinition({
                        ...definition,
                        direction: e.target
                          .value as RuleDefinition["direction"],
                      })
                    }
                  >
                    <option value="above">Above</option>
                    <option value="below">Below</option>
                  </select>
                  <Input
                    aria-label="Threshold"
                    type="number"
                    required
                    min="0"
                    max={
                      definition.signal === "be.disk_used_pct"
                        ? 100
                        : definition.signal === "query.error_ratio"
                          ? 1
                          : 1e9
                    }
                    step="any"
                    value={
                      Number.isNaN(definition.threshold)
                        ? ""
                        : definition.threshold
                    }
                    onChange={(e) =>
                      setDefinition({
                        ...definition,
                        threshold: e.target.valueAsNumber,
                      })
                    }
                  />
                  <span className="shrink-0 text-sm">for at least</span>
                  <select
                    className={select}
                    aria-label="Minimum duration"
                    value={definition.duration_minutes ?? 0}
                    onChange={(e) =>
                      setDefinition({
                        ...definition,
                        duration_minutes: Number(e.target.value),
                      })
                    }
                  >
                    {[0, 5, 10, 15, 30, 60].map((n) => (
                      <option key={n} value={n}>
                        {n ? `${n} minutes` : "Immediately"}
                      </option>
                    ))}
                  </select>
                </div>
              </fieldset>
              <div className="grid grid-cols-[auto_1fr] items-start gap-3">
                <fieldset>
                  <legend>Severity</legend>
                  <div className="flex gap-1">
                    {(["warning", "critical"] as const).map((value) => (
                      <Button
                        key={value}
                        type="button"
                        size="sm"
                        aria-pressed={definition.severity === value}
                        variant={
                          definition.severity === value ? "secondary" : "ghost"
                        }
                        onClick={() =>
                          setDefinition({ ...definition, severity: value })
                        }
                      >
                        {value === "warning" ? "Warning" : "Critical"}
                      </Button>
                    ))}
                  </div>
                </fieldset>
                <div>
                  <label className="grid gap-1">
                    Notify
                    <select
                      disabled
                      className={select}
                      aria-describedby="alert-channel-note"
                      defaultValue="email"
                    >
                      <option value="email">OPS_ADMIN role · email</option>
                    </select>
                  </label>
                  <p
                    id="alert-channel-note"
                    className="type-caption text-muted-foreground"
                  >
                    Email unavailable. Alerts appear in the OPS_ADMIN in-app
                    feed.
                  </p>
                </div>
              </div>
              <div className="bg-muted rounded-lg border p-3">
                <div className="flex justify-between gap-2 text-sm">
                  <strong>Preview on the last 7 days</strong>
                  {preview.data?.value != null && (
                    <span>
                      Now {preview.data.value}
                      {definition.signal === "be.disk_used_pct" ? "%" : ""}
                    </span>
                  )}
                </div>
                <p className="type-caption text-muted-foreground">
                  {preview.isError
                    ? "Preview unavailable."
                    : preview.data?.samples
                      ? `This rule would have warned ${preview.data.warnings} times. The longest observed stretch was ${preview.data.longest_minutes} minutes.`
                      : preview.isFetching
                        ? "Loading observations…"
                        : "No observations available."}
                </p>
              </div>
            </>
          )}
          {update.error && (
            <p role="alert" className="text-destructive">
              {update.error.message}
            </p>
          )}
          <DialogFooter>
            {rule && !deleting && (
              <Button
                className="mr-auto"
                type="button"
                variant="ghost"
                onClick={() => setDeleting(true)}
              >
                <Trash2 />
                Delete rule
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              onClick={close}
              disabled={update.isPending}
            >
              Cancel
            </Button>
            <Button
              variant={deleting ? "destructive" : "default"}
              disabled={update.isPending}
            >
              {deleting ? "Delete rule" : "Save rule"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
