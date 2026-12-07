import { useState, type ReactNode } from "react";
import { Download, Info } from "lucide-react";
import { api } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { dayLabel, number, type AIUsage } from "./api";

const dimensions = {
  model: "Model",
  action: "Action",
  person: "Person and role",
  agent: "Agent",
};

export function UsageExportDialog({
  data,
  trigger,
}: {
  data: AIUsage;
  trigger?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(String(data.days));
  const [interval, setInterval] = useState("day");
  const [fields, setFields] = useState(["model", "action", "person"]);
  const [format, setFormat] = useState("csv");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function download() {
    setError("");
    setBusy(true);
    const params = new URLSearchParams({ days, interval, file_format: format });
    for (const field of fields) params.append("dimensions", field);
    try {
      const blob = await api.request<Blob>(
        `/monitoring/ai/usage/export?${params}`,
        { as: "blob" },
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `token-use.${format}`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The export failed.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setDays(String(data.days));
          setError("");
        }
      }}
    >
      <DialogTrigger asChild>
        {trigger ?? (
          <Button variant="outline" size="sm">
            <Download />
            Export
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader className="flex-row items-start gap-3 text-left">
          <span className="bg-primary/10 text-primary flex size-9 shrink-0 items-center justify-center rounded-lg">
            <Download size={18} />
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <DialogTitle>Export token use</DialogTitle>
            <DialogDescription>
              A file of token counts. Prompts and answers are never included.
            </DialogDescription>
          </div>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1.5 type-caption text-muted-foreground">
            Period
            <Select value={days} onValueChange={setDays}>
              <SelectTrigger aria-label="Export period" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[1, 7, 14, 30].map((period) => (
                  <SelectItem key={period} value={String(period)}>
                    {period === 1 ? "Today" : `Last ${period} days`}
                    {period === data.days
                      ? ` · ${dayLabel(data.start)} – ${dayLabel(data.end)}`
                      : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="flex flex-col gap-1.5 type-caption text-muted-foreground">
            One row per
            <Select value={interval} onValueChange={setInterval}>
              <SelectTrigger aria-label="One row per" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="day">Day</SelectItem>
                <SelectItem value="hour">Hour</SelectItem>
              </SelectContent>
            </Select>
          </label>
        </div>
        <fieldset className="space-y-2">
          <legend className="type-caption text-muted-foreground mb-1">
            Break down by
          </legend>
          {Object.entries(dimensions).map(([field, label]) => (
            <label key={field} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={fields.includes(field)}
                onCheckedChange={(on) =>
                  setFields((current) =>
                    on
                      ? [...current, field]
                      : current.filter((item) => item !== field),
                  )
                }
              />
              {label}
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend className="type-caption text-muted-foreground mb-2">
            Format
          </legend>
          <div className="inline-flex gap-1 rounded-lg border p-1">
            {["csv", "json", "parquet"].map((item) => (
              <Button
                key={item}
                size="sm"
                variant={format === item ? "secondary" : "ghost"}
                aria-pressed={format === item}
                onClick={() => setFormat(item)}
              >
                {item === "parquet" ? "Parquet" : item.toUpperCase()}
              </Button>
            ))}
          </div>
        </fieldset>
        <p className="bg-status-info-bg flex gap-2 rounded-lg p-3 text-sm">
          <Info className="text-status-info mt-0.5 size-4 shrink-0" />
          {days === String(data.days)
            ? `Based on ${number(data.total)} activities. `
            : ""}
          {fields.includes("person")
            ? "The file includes user names, so share it only with people who can see this page."
            : "The file contains aggregated token counts."}
        </p>
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button disabled={busy} onClick={() => void download()}>
            <Download />
            Export {format === "parquet" ? "Parquet" : format.toUpperCase()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
