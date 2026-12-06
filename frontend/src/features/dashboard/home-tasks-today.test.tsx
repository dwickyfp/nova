import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TasksTodayCard } from "./home-tasks-today";

const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

const NOW = new Date(2026, 11, 5, 8, 12, 0);
const at = (hours: number, minutes: number, dayOffset = 0) =>
  new Date(2026, 11, 5 - dayOffset, hours, minutes).toISOString();

const graph = (name: string, state: string, startedAt: string | null, runs: number, failed: number) => ({
  graph_id: `sales_db.default.${name}`,
  root_task: name,
  database_name: "sales_db",
  schema_name: "default",
  node_count: 2,
  schedule_kind: "cron",
  schedule_expr: "0 6 * * *",
  timezone: null,
  overlap_policy: "skip",
  last_run: startedAt ? { id: `r-${name}`, state, trigger_type: "schedule", overlap_policy: "skip", started_at: startedAt, finished_at: null } : null,
  run_counts: { total: 10, success: 9, failed: 1, runs_day: runs, failed_day: failed },
  created_at: null,
});

describe("Tasks today", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lists the graphs that ran today and totals today's runs and failures", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/task-orchestration/graphs")) {
        return new Response(
          JSON.stringify({
            graphs: [
              graph("daily_revenue_rollup", "success", at(6, 1), 1, 0),
              graph("load_crm_orders", "failed", at(7, 30), 4, 3),
              graph("old_backfill", "success", at(23, 0, 1), 0, 0),
              graph("never_run", "", null, 0, 0),
            ],
            count: 4,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(null, { status: 204 });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const screen = await render(
      <QueryClientProvider client={client}>
        <TasksTodayCard now={NOW} />
      </QueryClientProvider>,
    );
    await expect.element(screen.getByText("5 runs · 3 failed")).toBeVisible();
    await expect.element(screen.getByText("daily_revenue_rollup")).toBeVisible();
    await expect.element(screen.getByText("Daily 06:00").first()).toBeVisible();
    await expect.element(screen.getByText("Failed", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("old_backfill")).not.toBeInTheDocument();
    await expect.element(screen.getByText("never_run")).not.toBeInTheDocument();
    await screen.getByText("load_crm_orders").click();
    expect(navigate).toHaveBeenCalledWith({ to: "/tasks/$graphId", params: { graphId: "sales_db.default.load_crm_orders" } });
  });
});
