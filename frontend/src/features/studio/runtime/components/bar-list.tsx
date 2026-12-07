/**
 * A ranked horizontal bar chart drawn as a list (phone frame P8b): each row
 * is a name, a track with its bar and the value. Bars scale to the largest
 * magnitude (the largest fills 90% of its track); a negative value is drawn and written in the danger colour.
 */
import { useMemo, type ReactNode } from "react";
import type { SpecChart } from "./spec-chart";

type Plan = Extract<SpecChart, { kind: "chart" }>;

/** Horizontal single-measure bars short enough to read as a list. */
export const BAR_LIST_MAX_ROWS = 12;

export function isBarList(plan: Plan): boolean {
  return plan.type === "bar" && plan.horizontal === true
    && plan.series.length === 1 && plan.rows.length > 0 && plan.rows.length <= BAR_LIST_MAX_ROWS;
}

/**
 * A formatter for the measure. Understands the Vega format strings answers
 * use for a change (`+.1%`, `.0%`, `,.2f`); anything else reads compactly.
 */
export function barValueFormat(format: string | undefined): (value: number) => string {
  const match = /^(\+)?,?\.(\d)([%f])$/.exec(format ?? "");
  const formatter = match
    ? new Intl.NumberFormat("en", {
        style: match[3] === "%" ? "percent" : "decimal",
        minimumFractionDigits: Number(match[2]),
        maximumFractionDigits: Number(match[2]),
        signDisplay: match[1] ? "exceptZero" : "auto",
      })
    : new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
  // A true minus sign, so signed values line up with the plus sign.
  return (value) => formatter.format(value).replace("-", "−");
}

export function BarList({ plan, action }: { plan: Plan; /** The header action, such as Add to Dataviz. */ action?: ReactNode }) {
  const measure = plan.series[0];
  const rows = useMemo(
    () =>
      plan.rows.map((row) => ({ name: String(row[plan.x] ?? "—"), value: Number(row[measure]) })),
    [plan.rows, plan.x, measure],
  );
  const largest = Math.max(...rows.map((row) => (Number.isFinite(row.value) ? Math.abs(row.value) : 0)), 0);
  const format = barValueFormat(plan.format);
  return (
    <figure
      data-slot="bar-list"
      aria-label={plan.title || "Chart"}
      className="lakespace-chat-item flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3 max-sm:[--bar-scale:190px]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <p className="min-w-0 flex-1 truncate type-caption font-medium text-muted-foreground">
          {plan.title || "Chart"}
        </p>
        {action}
      </div>
      <ul className="flex flex-col gap-2">
        {rows.map((row, index) => {
          const known = Number.isFinite(row.value);
          const negative = known && row.value < 0;
          // The largest bar fills 90% of its track, so it never meets the value.
          const share = known && largest > 0 ? (Math.abs(row.value) / largest) * 0.9 : 0;
          return (
            <li key={`${row.name}-${index}`} className="flex min-w-0 items-center gap-2">
              <span className="w-[70px] shrink-0 truncate type-caption text-foreground">{row.name}</span>
              <span aria-hidden="true" className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                <span
                  className={negative ? "block h-full rounded-full bg-status-danger" : "block h-full rounded-full bg-[var(--chart-1)]"}
                  style={{ width: `min(${share * 100}%, calc(var(--bar-scale, 100%) * ${share}))` }}
                />
              </span>
              <span
                className={
                  negative
                    ? "shrink-0 type-caption font-medium text-status-danger tabular-nums"
                    : "shrink-0 type-caption font-medium text-foreground tabular-nums"
                }
              >
                {known ? format(row.value) : "—"}
              </span>
            </li>
          );
        })}
      </ul>
    </figure>
  );
}
