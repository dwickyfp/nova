import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import "@/styles/index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  buildRecentWorkItems,
  formatDuration,
  formatPercent,
  formatRelativeTime,
  greeting,
  hourlyCounts,
  percentChange,
  todayWindow,
  weekWindow,
} from "./home-data";
import { HomeMetrics } from "./home-metrics";
import { QueryRunsTable } from "./recent-work";

const NOW = new Date(2026, 11, 1, 10, 30, 0);

describe("home data", () => {
  it("compares today with the same stretch of an earlier day", () => {
    const today = todayWindow(NOW);
    const yesterday = todayWindow(NOW, 1);
    expect(today.from.getHours()).toBe(0);
    expect(today.to).toEqual(NOW);
    expect(today.to.getTime() - yesterday.to.getTime()).toBe(24 * 3600e3);
    expect(today.from.getTime() - yesterday.from.getTime()).toBe(24 * 3600e3);
    const week = weekWindow(NOW);
    const previous = weekWindow(NOW, true);
    expect(previous.to).toEqual(week.from);
  });

  it("formats changes without inventing a baseline", () => {
    expect(percentChange(12, 0)).toBeNull();
    expect(formatPercent(percentChange(110, 100)!)).toBe("+10%");
    expect(formatPercent(percentChange(97, 100)!)).toBe("−3%");
    expect(formatPercent(0)).toBe("0%");
    expect(formatDuration(184)).toBe("184 ms");
    expect(formatDuration(1520)).toBe("1.5 s");
    expect(formatDuration(null)).toBe("—");
  });

  it("buckets runs by local hour and labels relative time", () => {
    const at = (h: number) => new Date(2026, 11, 1, h, 5).toISOString();
    const counts = hourlyCounts([
      { log_id: "a", query_id: "a", event_time: at(8), sql_text: "", database_name: null, schema_name: null, file_id: null },
      { log_id: "b", query_id: "b", event_time: at(8), sql_text: "", database_name: null, schema_name: null, file_id: null },
      { log_id: "c", query_id: "c", event_time: at(9), sql_text: "", database_name: null, schema_name: null, file_id: null },
    ]);
    expect(counts[8]).toBe(2);
    expect(counts[9]).toBe(1);
    const now = NOW.getTime();
    expect(formatRelativeTime(new Date(now - 12 * 60e3).toISOString(), now)).toBe("12 min ago");
    expect(formatRelativeTime(new Date(now - 2 * 3600e3).toISOString(), now)).toBe("2 h ago");
    expect(formatRelativeTime(new Date(now - 30 * 3600e3).toISOString(), now)).toBe("Yesterday");
    expect(greeting(NOW)).toBe("Good morning");
  });

  it("merges workspace files and saved runs newest first", () => {
    const now = NOW.getTime();
    const items = buildRecentWorkItems({
      now,
      workspace: {
        entries: [
          { id: "1", name: "a.sql", path: "Shared / Sales", entry_type: "file", created_at: null, updated_at: new Date(now - 3600e3).toISOString() },
          { id: "2", name: "b.ipynb", path: "", entry_type: "file", created_at: null, updated_at: new Date(now - 60e3 * 5).toISOString() },
          { id: "3", name: "folder", path: "", entry_type: "folder", created_at: null, updated_at: null },
        ],
      },
    });
    expect(items.map((item) => [item.title, item.type])).toEqual([
      ["b.ipynb", "notebook"],
      ["a.sql", "query"],
    ]);
  });
});

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

describe("HomeMetrics", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows the user's own figures with a trend against yesterday", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), window.location.origin);
      const from = new Date(url.searchParams.get("date_from") ?? "").getTime();
      const isToday = from === todayWindow(NOW).from.getTime();
      const isWeek = from === weekWindow(NOW).from.getTime();
      const body = isToday
        ? { total: 120, avg_duration_ms: 150, error_count: 1, success_count: 119, error_rate: 0.01 }
        : isWeek
          ? { total: 700, avg_duration_ms: 150, error_count: 3, success_count: 697, error_rate: 0 }
          : { total: 100, avg_duration_ms: 200, error_count: 3, success_count: 97, error_rate: 0.03 };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const onViewQueries = vi.fn();
    await render(
      <QueryClientProvider client={client()}>
        <HomeMetrics now={NOW} onViewQueries={onViewQueries} />
      </QueryClientProvider>,
    );
    await expect.element(page.getByText("120", { exact: true })).toBeVisible();
    await expect.element(page.getByText("+20%")).toBeVisible();
    await expect.element(page.getByText("−2", { exact: true })).toBeVisible();
    await expect.element(page.getByText("150 ms")).toBeVisible();
    await expect.element(page.getByText("−25%")).toBeVisible();
    await expect.element(page.getByText("700", { exact: true })).toBeVisible();

    // A metric card is 108 px high (SPEC "Metric card").
    const card = document.querySelector<HTMLElement>("[data-slot=home-metric]")!;
    expect(Math.round(card.getBoundingClientRect().height)).toBe(108);

    await userEvent.click(page.getByRole("button", { name: "Figure options" }).first());
    await userEvent.click(page.getByRole("menuitem", { name: "View queries" }));
    expect(onViewQueries).toHaveBeenCalled();
  });

  it("says so when the history cannot be read", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ detail: "nope" }), { status: 500, headers: { "Content-Type": "application/json" } }),
    );
    await render(
      <QueryClientProvider client={client()}>
        <HomeMetrics now={NOW} onViewQueries={() => {}} />
      </QueryClientProvider>,
    );
    await expect.element(page.getByText("Could not load your query history").first()).toBeVisible();
  });
});

describe("QueryRunsTable", () => {
  it("marks failed runs and opens a run", async () => {
    const onSelect = vi.fn();
    await render(
      <QueryRunsTable
        loading={false}
        hasError={false}
        onSelect={onSelect}
        runs={[
          { log_id: "1", query_id: "1", event_time: new Date().toISOString(), sql_text: "SELECT 1", status: "ERROR", duration_ms: 53, rows_affected: null, database_name: "sales_db", schema_name: null, file_id: null },
        ]}
      />,
    );
    await expect.element(page.getByText("Failed")).toBeVisible();
    await userEvent.click(page.getByText("SELECT 1"));
    expect(onSelect).toHaveBeenCalled();
  });
});
