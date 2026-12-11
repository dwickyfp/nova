import { useState, type ReactNode } from "react";
import { Download } from "lucide-react";
import { api } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Callout,
  IconTile,
  Segmented,
} from "@/features/monitoring/components/lake-kit";
import { DialogTitleRow } from "@/features/monitoring/components/lake-overlays";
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
          <Button variant="outline">
            <Download />
            Export
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-[480px]">
        <DialogTitleRow
          tile={<IconTile icon={Download} tone="lake" />}
          title="Export token use"
          description="A file of token counts. Prompts and answers are never included."
        />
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
            <label key={field} className="flex items-center gap-2 type-body">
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
          <Segmented
            label="Format"
            value={format}
            onChange={setFormat}
            items={[
              { value: "csv", label: "CSV" },
              { value: "json", label: "JSON" },
              { value: "parquet", label: "Parquet" },
            ]}
          />
        </fieldset>
        <Callout tone="info">
          {days === String(data.days)
            ? `Based on ${number(data.total)} activities. `
            : ""}
          {fields.includes("person")
            ? "The file includes user names, so share it only with people who can see this page."
            : "The file contains aggregated token counts."}
        </Callout>
        {error && (
          <p role="alert" className="type-body text-destructive">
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
