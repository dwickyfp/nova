import { useId, useState, type ReactNode } from "react";
import { CalendarIcon, ChevronDown, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { answerValues, formErrors, initialValues } from "./form-values";
import type { HitlBodyProps } from "./registry";
import type { FormField, FormRequest, FormValues } from "./types";

type FieldProps = {
  field: FormField;
  value: unknown;
  error?: string;
  required: boolean;
  disabled: boolean;
  onChange: (value: unknown) => void;
};

/** A select whose values each carry a sentence is drawn as described radio rows (L8). */
function isDescribedChoice(field: FormField): boolean {
  return field.widget === "select" && Boolean(field.valueDescriptions?.some(Boolean));
}

/** "Dec 31, 2026" for a stored `2026-12-31`. */
function dateLabel(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function toIso(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** SPEC date picker: a 28 px control with a calendar mark that opens a month. */
function DatePicker({ id, value, onChange, disabled, ...aria }: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  "aria-invalid": boolean;
  "aria-describedby"?: string;
}) {
  const [open, setOpen] = useState(false);
  const selected = value ? new Date(`${value}T00:00:00`) : undefined;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          disabled={disabled}
          {...aria}
          className="flex h-7 w-full items-center gap-1.5 rounded-(--radius-control) border border-input bg-surface px-2.5 text-start type-body text-foreground outline-none focus-visible:border-lake focus-visible:ring-[3px] focus-visible:ring-lake/18 disabled:bg-muted disabled:text-disabled aria-invalid:border-destructive"
        >
          <CalendarIcon aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
          <span className={cn("min-w-0 flex-1 truncate", !value && "text-muted-foreground")}>{value ? dateLabel(value) : "Pick a date"}</span>
          <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-0">
        <Calendar
          mode="single"
          selected={selected}
          defaultMonth={selected}
          onSelect={(date) => {
            if (!date) return;
            onChange(toIso(date));
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** L8 "Revenue definition": one bordered row per value, its sentence under it. */
function DescribedChoice({ field, value, disabled, onChange, error }: FieldProps) {
  const labelId = useId();
  const errorId = `${labelId}-error`;
  const values = field.values ?? [];
  return (
    <div className="flex flex-col gap-3">
      <p id={labelId} className="type-body-medium text-foreground">{field.title}</p>
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        aria-describedby={error ? errorId : undefined}
        className="flex flex-col gap-3"
      >
        {values.map((item, index) => {
          const on = value === item;
          const description = field.valueDescriptions?.[index];
          return (
            <button
              key={item}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on || (!value && index === 0) ? 0 : -1}
              disabled={disabled}
              onClick={() => onChange(item)}
              onKeyDown={(event) => {
                const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1
                  : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
                if (!step) return;
                event.preventDefault();
                const next = (index + step + values.length) % values.length;
                onChange(values[next]);
                const group = event.currentTarget.parentElement;
                group?.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
              }}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-(--radius-control) border px-2.5 py-2 text-start transition-colors",
                "focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-60",
                on ? "border-lake bg-selected" : "border-border hover:bg-subtle",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded-full",
                  on ? "bg-primary" : "border border-input bg-surface",
                )}
              >
                {on ? <span className="size-1.5 rounded-full bg-surface" /> : null}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="type-body text-foreground break-words">{item}</span>
                {description ? <span className="type-caption text-muted-foreground break-words">{description}</span> : null}
              </span>
            </button>
          );
        })}
      </div>
      {error ? <p id={errorId} className="type-caption text-destructive">{error}</p> : null}
    </div>
  );
}

function FieldControl({ field, value, error, required, disabled, onChange }: FieldProps) {
  const id = useId();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const described = [field.description ? hintId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined;
  const common = { "aria-invalid": Boolean(error), "aria-describedby": described, "aria-required": required || undefined, disabled };
  const label = (
    <Label htmlFor={field.widget === "date_range" ? `${id}-start` : id} className="type-caption font-normal text-ink-secondary">
      {field.title}
    </Label>
  );

  let control;
  switch (field.widget) {
    case "select":
      control = (
        <Select value={typeof value === "string" ? value : ""} onValueChange={onChange} disabled={disabled}>
          <SelectTrigger id={id} className="w-full" {...common}>
            <SelectValue placeholder="Choose a value" />
          </SelectTrigger>
          <SelectContent>
            {field.values?.map((item) => (
              <SelectItem key={item} value={item}>
                {item}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
      break;
    case "date":
      control = (
        <DatePicker
          id={id}
          value={typeof value === "string" ? value : ""}
          onChange={onChange}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          aria-describedby={described}
        />
      );
      break;
    case "toggle":
      control = (
        <Switch id={id} checked={value === true} onCheckedChange={(checked) => onChange(checked)} {...common} />
      );
      break;
    case "date_range": {
      const range = (value ?? {}) as { start?: string; end?: string };
      control = (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={`${id}-start`}
            type="date"
            aria-label={`${field.title} start`}
            value={range.start ?? ""}
            onChange={(event) => onChange({ ...range, start: event.target.value })}
            className="w-auto min-w-0 flex-1"
            {...common}
          />
          <span aria-hidden="true" className="text-muted-foreground">to</span>
          <Input
            type="date"
            aria-label={`${field.title} end`}
            value={range.end ?? ""}
            onChange={(event) => onChange({ ...range, end: event.target.value })}
            className="w-auto min-w-0 flex-1"
            {...common}
          />
        </div>
      );
      break;
    }
    default:
      control = (
        <Input
          id={id}
          type={field.widget === "text" ? "text" : "number"}
          inputMode={field.widget === "integer" ? "numeric" : field.widget === "number" ? "decimal" : undefined}
          step={field.widget === "integer" ? 1 : field.widget === "number" ? "any" : undefined}
          min={field.minimum}
          max={field.maximum}
          maxLength={field.widget === "text" ? field.maxLength : undefined}
          value={value === undefined || value === null ? "" : String(value)}
          onChange={(event) => onChange(event.target.value)}
          {...common}
        />
      );
  }

  return (
    <div className={field.widget === "toggle" ? "flex items-center justify-between gap-3" : "flex flex-col gap-1.5"}>
      {label}
      {control}
      {field.description ? (
        <p id={hintId} className="type-caption text-muted-foreground">
          {field.description}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="type-caption text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The actions every answerable card ends with (L8): a note, Skip and the answer button. */
export function HitlActions({ onSkip, busy, children }: { onSkip?: () => void; busy: boolean; children: ReactNode }) {
  return (
    <div className="flex min-h-7 flex-wrap items-center gap-2">
      <p className="min-w-0 flex-1 type-caption text-muted-foreground">Your answer is saved with this chat.</p>
      {onSkip ? (
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onSkip}>
          Skip
        </Button>
      ) : null}
      {children}
    </div>
  );
}

/**
 * A small form generated from the schema the agent supplied (L8): described
 * choices as radio rows across the card, other fields two to a row.
 */
export function FormBody({ request, submit, busy, titleId, onSkip }: HitlBodyProps<FormRequest>) {
  const [values, setValues] = useState<FormValues>(() => initialValues(request));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [tried, setTried] = useState(false);
  const [sending, setSending] = useState(false);

  const change = (name: string, value: unknown) => {
    const next = { ...values, [name]: value };
    setValues(next);
    if (tried) setErrors(formErrors(request, next));
  };
  const plain = request.fields.filter((field) => !isDescribedChoice(field));
  const props = (field: FormField) => ({
    field,
    value: values[field.name],
    error: errors[field.name],
    required: request.required.includes(field.name),
    disabled: busy,
    onChange: (value: unknown) => change(field.name, value),
  });

  return (
    <form
      aria-labelledby={titleId}
      className="flex flex-col gap-3"
      noValidate
      onSubmit={async (event) => {
        event.preventDefault();
        setTried(true);
        const found = formErrors(request, values);
        setErrors(found);
        if (Object.keys(found).length || busy) return;
        setSending(true);
        try {
          await submit({ action: "answer", answer: { values: answerValues(request, values) } });
        } finally {
          setSending(false);
        }
      }}
    >
      {request.fields.filter(isDescribedChoice).map((field) => (
        <DescribedChoice key={field.name} {...props(field)} />
      ))}
      {plain.length ? (
      <div className="grid gap-3 sm:grid-cols-2">
        {plain.map((field) => (
          <div key={field.name} className={field.widget === "date_range" || field.widget === "text" ? "sm:col-span-2" : undefined}>
            <FieldControl {...props(field)} />
          </div>
        ))}
      </div>
      ) : null}
      <HitlActions onSkip={onSkip} busy={busy}>
        <Button type="submit" size="sm" disabled={busy}>
          {sending ? <Loader2 aria-hidden="true" className="size-3.5 animate-spin" /> : null}
          {request.submitLabel ?? "Continue"}
        </Button>
      </HitlActions>
    </form>
  );
}
