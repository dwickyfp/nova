import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import "@/styles/index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  buildRecentAgentItems,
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
import { activitySentence } from "./home-api";
import { QueryRunsTable, RecentWorkList } from "./recent-work";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, search: _search, ...props }: React.ComponentProps<"a"> & { to: string; search?: unknown }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));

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
    // Astro's welcome rule: nobody is wished a good morning at 4 a.m.
    expect(greeting(new Date(2026, 11, 1, 4, 39))).toBe("Good evening");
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

  const summary = {
    period: "today",
    compare: "previous",
    window_start: "2026-12-01T00:00:00Z",
    window_end: "2026-12-01T10:30:00Z",
    queries: { value: 120, previous: 100 },
    rows: { value: 4200, previous: null },
    failed_tasks: { value: 1, previous: 3 },
    ai_tokens: { value: 1840000, previous: 1640000 },
  };

  it("shows the four figures from the home summary with their trends", async () => {
    // Frame 01 is the desktop card; below 1024 px the compact card applies.
    await page.viewport(1440, 900);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(JSON.stringify(summary), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const onViewQueries = vi.fn();
    const onHide = vi.fn();
    await render(
      <QueryClientProvider client={client()}>
        <HomeMetrics
          period="today"
          compare="previous"
          hidden={[]}
          onCompare={() => {}}
          onHide={onHide}
          onViewQueries={onViewQueries}
        />
      </QueryClientProvider>,
    );
    await expect.element(page.getByText("120", { exact: true })).toBeVisible();
    await expect.element(page.getByText("+20%")).toBeVisible();
    await expect.element(page.getByText("Rows scanned")).toBeVisible();
    // Frame 01: a failed-task drop is shown as a count, coloured by direction.
    await expect.element(page.getByText("−2", { exact: true })).toBeVisible();
    await expect.element(page.getByText("AI tokens")).toBeVisible();
    expect(String(fetchMock.mock.calls[0][0])).toContain("/home/summary?period=today&compare=previous");

    // A metric card is 108 px high (SPEC "Metric card").
    const card = document.querySelector<HTMLElement>("[data-slot=home-metric]")!;
    expect(Math.round(card.getBoundingClientRect().height)).toBe(108);

    await userEvent.click(page.getByRole("button", { name: "Figure options" }).first());
    await userEvent.click(page.getByRole("menuitem", { name: "View queries" }));
    expect(onViewQueries).toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Figure options" }).first());
    await userEvent.click(page.getByRole("menuitem", { name: "Hide from Home" }));
    expect(onHide).toHaveBeenCalledWith("queries");
  });

  it("words the trend under the value on a phone (frame P1)", async () => {
    await page.viewport(390, 844);
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(JSON.stringify(summary), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await render(
      <QueryClientProvider client={client()}>
        <HomeMetrics period="today" compare="previous" hidden={[]} onCompare={() => {}} onHide={() => {}} onViewQueries={() => {}} />
      </QueryClientProvider>,
    );
    // A drop in failed tasks is good news: "2 fewer" in green, no chip and no menu.
    const fewer = page.getByText("2 fewer", { exact: true });
    await expect.element(fewer).toBeVisible();
    expect(fewer.element().className).toContain("text-status-success");
    expect(document.body.textContent).not.toContain("−2");
    await expect.element(page.getByText("+20%", { exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: "Figure options" }).elements()).toHaveLength(0);
    await page.viewport(1440, 900);
  });

  it("leaves out hidden figures and says so when the summary cannot be read", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ detail: "nope" }), { status: 500, headers: { "Content-Type": "application/json" } }),
    );
    await render(
      <QueryClientProvider client={client()}>
        <HomeMetrics
          period="7d"
          compare="previous"
          hidden={["ai_tokens"]}
          onCompare={() => {}}
          onHide={() => {}}
          onViewQueries={() => {}}
        />
      </QueryClientProvider>,
    );
    await expect.element(page.getByText("Could not load this figure").first()).toBeVisible();
    await expect.element(page.getByText("Queries, 7 days")).toBeVisible();
    expect(document.querySelectorAll("[data-slot=home-metric]").length).toBe(3);
  });
});

describe("activitySentence", () => {
  it("names who acted, and a task run by its task", () => {
    expect(
      activitySentence({ id: "1", user_name: "sara", text: "granted FINANCE to maya", kind: "security_admin", event_time: "" }),
    ).toBe("Sara granted FINANCE to maya");
    expect(
      activitySentence({ id: "2", user_name: "svc", text: "daily_revenue_rollup finished", kind: "task_graph_run", event_time: "" }),
    ).toBe("daily_revenue_rollup finished");
  });
});

const EMPTY = { title: "Nothing yet", body: "Work you open shows here." };

describe("QueryRunsTable", () => {
  it("marks failed runs and opens a run", async () => {
    const onSelect = vi.fn();
    await render(
      <QueryRunsTable
        loading={false}
        hasError={false}
        empty={EMPTY}
        onRetry={vi.fn()}
        onSelect={onSelect}
        runs={[
          { log_id: "1", query_id: "1", event_time: new Date().toISOString(), sql_text: "SELECT 1", status: "ERROR", duration_ms: 53, rows_affected: null, database_name: "sales_db", schema_name: null, file_id: null, active_role: "ANALYST" },
        ]}
      />,
    );
    await expect.element(page.getByText("Failed")).toBeVisible();
    await expect.element(page.getByText("ANALYST")).toBeVisible();
    await userEvent.click(page.getByText("SELECT 1"));
    expect(onSelect).toHaveBeenCalled();
  });
});

describe("RecentWorkList", () => {
  it("lists recent work as phone rows with type, folder and time (frame P1b)", async () => {
    await page.viewport(390, 844);
    const onSelect = vi.fn();
    const item = { id: "1", title: "orders_by_region.sql", type: "query" as const, location: "Shared/Sales", edited: "2 h ago", sortTime: 1, fileId: "f1", sql: null };
    const next = { ...item, id: "2", title: "margin_by_plan.sql", fileId: "f2" };
    const screen = await render(<RecentWorkList items={[item, next]} loading={false} hasError={false} empty={EMPTY} onRetry={vi.fn()} onSelect={onSelect} />);
    const row = screen.getByRole("button", { name: /orders_by_region\.sql/ });
    await expect.element(row).toHaveTextContent("orders_by_region.sqlSQL · Shared / Sales2 h ago");
    // P1b: rows sit on a 64 px pitch, the divider included.
    const second = screen.getByRole("button", { name: /margin_by_plan\.sql/ });
    const pitch = second.element().getBoundingClientRect().top - row.element().getBoundingClientRect().top;
    expect(pitch).toBe(64);
    await row.click();
    expect(onSelect).toHaveBeenCalledWith(item);
  });

  it("lists the agents you can open, newest first, as Studio rows (frame P1b)", async () => {
    await page.viewport(390, 844);
    const now = NOW.getTime();
    const items = buildRecentAgentItems(
      [
        { agent_id: "a1", name: "Revenue Analyst", updated_at: new Date(now - 3 * 3600e3).toISOString() },
        { agent_id: "a2", name: "Churn Coach", updated_at: new Date(now - 10 * 60e3).toISOString() },
      ],
      now,
    );
    expect(items.map((item) => [item.title, item.agent, item.edited])).toEqual([
      ["Churn Coach", "a2", "10 min ago"],
      ["Revenue Analyst", "a1", "3 h ago"],
    ]);
    const onSelect = vi.fn();
    const screen = await render(<RecentWorkList items={items} loading={false} hasError={false} empty={EMPTY} onRetry={vi.fn()} onSelect={onSelect} />);
    await expect.element(screen.getByRole("button", { name: /Churn Coach/ })).toHaveTextContent("Churn CoachAgent · Studio10 min ago");
    await screen.getByRole("button", { name: /Revenue Analyst/ }).click();
    expect(onSelect).toHaveBeenCalledWith(items[1]);
  });

  it("says so when there is nothing or it could not load", async () => {
    const empty = await render(<RecentWorkList items={[]} loading={false} hasError={false} empty={EMPTY} onRetry={vi.fn()} onSelect={vi.fn()} />);
    await expect.element(empty.getByText("Nothing yet")).toBeVisible();
    await expect.element(empty.getByText("Work you open shows here.")).toBeVisible();
    const onRetry = vi.fn();
    const failed = await render(<RecentWorkList items={[]} loading={false} hasError empty={EMPTY} onRetry={onRetry} onSelect={vi.fn()} />);
    // Frame 83: a load failure is an error card with Try again, not the empty state.
    await expect.element(failed.getByRole("alert")).toHaveTextContent("Recent work could not load");
    await failed.getByRole("button", { name: "Try again" }).click();
    expect(onRetry).toHaveBeenCalled();
  });
});
