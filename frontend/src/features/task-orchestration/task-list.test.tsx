import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { render, type RenderResult } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import "@/styles/index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { GraphSummary, NodeRunResponse } from "./api";
import TaskList from "./task-list";
import { formatTimestamp } from "./presentation";
import { toast } from "sonner";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const navigate = vi.fn();

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@tanstack/react-router")>();
  return { ...actual, useNavigate: () => navigate };
});

function graph(overrides: Partial<GraphSummary> = {}): GraphSummary {
  return {
    graph_id: "db1.default.g1",
    owner_role: "analyst",
    can_run: true,
    root_task: "nightly_load",
    database_name: "db1",
    schema_name: "default",
    node_count: 1,
    schedule_kind: "cron",
    schedule_expr: "0 2 * * *",
    timezone: "UTC",
    overlap_policy: "skip",
    last_run: null,
    run_counts: { total: 7, success: 5, failed: 2 },
    created_at: "2026-09-18T03:00:00Z",
    ...overrides,
  };
}

let graphs: GraphSummary[] = [graph()];
let runStatus = 202;
const runRequests: string[] = [];
let errorNodes: Partial<NodeRunResponse>[] = [];
let detailStatus = 200;
let dropStatus = 200;
const dropRequests: string[] = [];

function mockApi() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/task-orchestration/runs/")) {
        return new Response(
          JSON.stringify(
            detailStatus === 200
              ? {
                  run: {
                    id: "failed-run",
                    state: "failed",
                    started_at: "2026-09-24T08:00:00Z",
                  },
                  node_runs: errorNodes,
                }
              : { detail: "Unavailable" },
          ),
          {
            status: detailStatus,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (init?.method === "POST" && url.endsWith("/drop")) {
        dropRequests.push(url);
        return new Response(
          JSON.stringify(
            dropStatus === 200
              ? { graph_id: "db1.default.g1", dropped: ["nightly_load"] }
              : { detail: "Could not drop nightly_load: Access denied" },
          ),
          {
            status: dropStatus,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (init?.method === "POST") {
        runRequests.push(url);
        return new Response(
          JSON.stringify(
            runStatus === 202
              ? { id: "manual-run", state: "pending" }
              : { detail: "This task already has an active run" },
          ),
          {
            status: runStatus,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (/\/nodes\/[^/]+\/sql/.test(url)) {
        return new Response(
          JSON.stringify({
            task_id: "t1",
            name: "nightly_load",
            sql: "INSERT INTO t SELECT 1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (/\/task-orchestration\/graphs\/[^/?]+$/.test(url)) {
        return new Response(
          JSON.stringify({
            graph_id: "db1.default.g1",
            nodes: [
              { name: "nightly_load", task_id: "t1", is_finalizer: false },
              { name: "notify", task_id: "t2", is_finalizer: true },
            ],
            edges: [],
            node_count: 2,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/task-orchestration/graphs")) {
        return new Response(JSON.stringify({ graphs, count: graphs.length }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
}

beforeAll(() => {
  mockApi();
});

afterAll(() => {
  vi.restoreAllMocks();
});

async function renderList(): Promise<RenderResult> {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <div className="flex h-dvh min-w-0 flex-col overflow-hidden p-4">
        <TaskList />
      </div>
    </QueryClientProvider>,
  );
}

/** Opens the row ⋯ menu (08c) and returns its items. */
async function openActions(screen: RenderResult, task = "nightly_load") {
  await userEvent.click(
    screen.getByRole("button", { name: `Actions for ${task}` }),
  );
  return page.getByRole("menu");
}

describe("TaskList", () => {
  it("shows ownership and prevents Run when another role is active", async () => {
    graphs = [graph({ owner_role: "etl_team", can_run: false })];
    runRequests.length = 0;
    const screen = await renderList();
    await expect
      .element(screen.getByText("etl_team", { exact: true }))
      .toBeVisible();
    const menu = await openActions(screen);
    await expect
      .element(menu.getByRole("menuitem", { name: "Run nightly_load" }))
      .toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");
    expect(runRequests).toEqual([]);
  });

  it.each([1280, 320])(
    "opens failed-run errors without navigating at %ipx",
    async (width) => {
      await page.viewport(width, 800);
      navigate.mockClear();
      detailStatus = 200;
      graphs = [
        graph({
          last_run: {
            id: "failed-run",
            state: "failed",
            trigger_type: "manual",
            overlap_policy: "skip",
            started_at: "2026-09-24T08:00:00Z",
            finished_at: null,
          },
        }),
      ];
      errorNodes = [
        {
          id: "node1",
          task_id: "nightly_load",
          state: "failed",
          attempt: 1,
          error_message: "Table not found: missing_table\n".repeat(60),
        },
      ];
      const screen = await renderList();
      await userEvent.click(
        screen.getByRole("button", { name: "View error for nightly_load" }),
      );
      const dialog = page.getByRole("dialog", { name: "Run error" });
      await expect.element(dialog.getByText(/Table not found/)).toBeVisible();
      expect(navigate).not.toHaveBeenCalled();
      const bounds = dialog.element().getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(width);
      expect(bounds.bottom).toBeLessThanOrEqual(800);
      expect(bounds.top).toBeGreaterThanOrEqual(0);
      await page.screenshot();
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
      expect(navigate).not.toHaveBeenCalled();
      await page.viewport(1280, 800);
    },
  );

  it("retries loading an error and explains when no message was recorded", async () => {
    detailStatus = 503;
    errorNodes = [];
    graphs = [
      graph({
        last_run: {
          id: "failed-run",
          state: "failed",
          trigger_type: "manual",
          overlap_policy: "skip",
          started_at: null,
          finished_at: null,
        },
      }),
    ];
    const screen = await renderList();
    await userEvent.click(
      screen.getByRole("button", { name: "View error for nightly_load" }),
    );
    await expect
      .element(page.getByText("Could not load the error"))
      .toBeVisible();
    detailStatus = 200;
    await userEvent.click(page.getByRole("button", { name: "Retry" }));
    await expect
      .element(
        page.getByText(/This run failed without a recorded error message/),
      )
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
  });

  it.each([
    [1280, "dark", 1],
    [320, "light", 15],
  ] as const)(
    "contains table scrolling at %ipx in %s with %i tasks",
    async (width, theme, count) => {
      await page.viewport(width, 800);
      document.documentElement.classList.toggle("dark", theme === "dark");
      graphs = Array.from({ length: count }, (_, index) =>
        graph({
          graph_id: `db1.default.task${index}`,
          root_task: `task${index}`,
        }),
      );
      const screen = await renderList();
      await expect
        .element(screen.getByText("task0", { exact: true }))
        .toBeInTheDocument();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(800);
      await expect
        .element(screen.getByRole("heading", { name: "Tasks" }))
        .toBeVisible();
      await page.screenshot();
      document.documentElement.classList.remove("dark");
      await page.viewport(1280, 800);
    },
  );
  it("shows the latest run start time", async () => {
    graphs = [
      graph({
        last_run: {
          id: "run1",
          state: "success",
          trigger_type: "manual",
          overlap_policy: "skip",
          started_at: "2026-09-24T08:00:00Z",
          finished_at: "2026-09-24T08:01:00Z",
        },
      }),
    ];
    const screen = await renderList();
    await expect
      .element(screen.getByRole("columnheader", { name: "Last run" }))
      .toBeInTheDocument();
    // The badge reads the state; its tooltip gives the start time (frame 08).
    await expect
      .element(screen.getByText("Succeeded"))
      .toHaveAttribute(
        "title",
        formatTimestamp(graphs[0].last_run!.started_at),
      );
  });

  it.each(["click", "Enter", "Space"])(
    "runs without opening the detail page via %s",
    async (activation) => {
      graphs = [graph()];
      runStatus = 202;
      runRequests.length = 0;
      navigate.mockClear();
      const screen = await renderList();
      const menu = await openActions(screen);
      const item = menu.getByRole("menuitem", { name: "Run nightly_load" });
      await expect.element(item).toBeInTheDocument();
      if (activation === "click") await userEvent.click(item);
      else {
        (item.element() as HTMLElement).focus();
        await userEvent.keyboard(activation === "Enter" ? "{Enter}" : " ");
      }
      await vi.waitFor(() =>
        expect(runRequests).toEqual([
          "/api/v1/task-orchestration/graphs/db1.default.g1/runs",
        ]),
      );
      expect(navigate).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "Run queued for nightly_load",
        ),
      );
      await expect
        .element(screen.getByText("Loading tasks..."))
        .not.toBeInTheDocument();
    },
  );

  it("shows a rejected run and allows retry", async () => {
    graphs = [graph()];
    runStatus = 409;
    const screen = await renderList();
    let menu = await openActions(screen);
    await userEvent.click(
      menu.getByRole("menuitem", { name: "Run nightly_load" }),
    );
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "This task already has an active run",
      ),
    );
    menu = await openActions(screen);
    await expect
      .element(menu.getByRole("menuitem", { name: "Run nightly_load" }))
      .not.toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");
    runStatus = 202;
  });
  it("reads the schedule, success, average time and next run (frame 08)", async () => {
    graphs = [
      graph({
        run_counts: { total: 7, success: 5, failed: 2, avg_duration_ms: 63000 },
        next_run_at: "2099-01-01T02:00:00Z",
      }),
    ];
    const screen = await renderList();

    await expect.element(screen.getByText("nightly_load")).toBeInTheDocument();
    await expect
      .element(screen.getByRole("cell", { name: "Daily 02:00" }))
      .toHaveAttribute("title", "Cron · 0 2 * * *");
    await expect.element(screen.getByText("db1.default")).toBeInTheDocument();
    // 5 of 7 finished runs succeeded; cancelled runs count in neither.
    await expect
      .element(screen.getByRole("cell", { name: "71.4%", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("cell", { name: "1m 03s", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("cell", { name: "Jan 1, 09:00" }))
      .toBeInTheDocument();
  });

  it("sums the figures from the run windows with their change", async () => {
    graphs = [
      graph({
        run_counts: {
          total: 9,
          success: 8,
          failed: 1,
          runs_day: 104,
          runs_prev_day: 100,
          failed_day: 2,
          failed_prev_day: 1,
          success_30d: 98,
          finished_30d: 100,
          success_prev_30d: 97,
          finished_prev_30d: 100,
        },
      }),
      graph({
        graph_id: "db1.default.g2",
        root_task: "other",
        run_counts: { total: 0, success: 0, failed: 0 },
      }),
    ];
    const screen = await renderList();
    const runs = screen.getByRole("region", { name: "Runs today" });
    await expect.element(runs.getByText("104")).toBeVisible();
    await expect.element(runs.getByText("+4.0%")).toBeVisible();
    const rate = screen.getByRole("region", { name: "Success rate" });
    await expect.element(rate.getByText("98.0%")).toBeVisible();
    await expect.element(rate.getByText("+1.0%")).toBeVisible();
    const failed = screen.getByRole("region", { name: "Failed" });
    await expect.element(failed.getByText("+1")).toBeVisible();
  });

  it("deletes a task after confirmation and reports a refusal", async () => {
    graphs = [graph()];
    dropRequests.length = 0;
    dropStatus = 403;
    vi.mocked(toast.error).mockClear();
    const screen = await renderList();
    const menu = await openActions(screen);
    await userEvent.click(menu.getByRole("menuitem", { name: "Delete task…" }));
    const confirm = page.getByRole("alertdialog", {
      name: "Delete nightly_load?",
    });
    await expect.element(confirm).toBeVisible();
    expect(dropRequests).toEqual([]);
    await userEvent.click(confirm.getByRole("button", { name: "Delete task" }));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Could not drop nightly_load: Access denied",
      ),
    );
    expect(dropRequests).toEqual([
      expect.stringContaining("/task-orchestration/graphs/db1.default.g1/drop"),
    ]);
    dropStatus = 200;
  });

  it("duplicates a task into New task with its steps' SQL", async () => {
    graphs = [graph()];
    const screen = await renderList();
    const menu = await openActions(screen);
    await userEvent.click(menu.getByRole("menuitem", { name: "Duplicate" }));
    await expect
      .element(page.getByRole("dialog", { name: /New task/ }))
      .toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Task name" }))
      .toHaveValue("nightly_load_copy");
    await userEvent.keyboard("{Escape}");
  });

  it("navigates to the detail page when a row is clicked", async () => {
    navigate.mockClear();
    graphs = [graph()];
    const screen = await renderList();

    const row = screen.getByText("nightly_load");
    await userEvent.click(row);

    expect(navigate).toHaveBeenCalledWith({
      to: "/tasks/$graphId",
      params: { graphId: "db1.default.g1" },
    });
  });

  it("filters rows by search text", async () => {
    graphs = [
      graph(),
      graph({
        graph_id: "db1.default.other",
        root_task: "other_task",
      }),
    ];
    const screen = await renderList();

    await userEvent.fill(screen.getByPlaceholder("Search tasks"), "other");

    await expect.element(screen.getByText("other_task")).toBeInTheDocument();
    await expect
      .element(screen.getByText("nightly_load"))
      .not.toBeInTheDocument();
  });

  it('shows a "Never run" badge when a task has no runs', async () => {
    graphs = [
      graph({
        last_run: null,
        run_counts: { total: 0, success: 0, failed: 0 },
      }),
    ];
    const screen = await renderList();

    await expect
      .element(screen.getByText("Never run", { exact: true }))
      .toBeInTheDocument();
  });

  it("filters by status and names run states in sentence case", async () => {
    graphs = [
      graph(),
      graph({
        graph_id: "db1.default.g2",
        root_task: "other_task",
        lifecycle_state: "SUSPENDED",
      }),
    ];
    const screen = await renderList();
    await expect.element(screen.getByText("other_task")).toBeVisible();
    await userEvent.click(screen.getByRole("tab", { name: /Paused/ }));
    await expect.element(screen.getByText("other_task")).toBeVisible();
    expect(screen.getByText("nightly_load").query()).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: /Active/ }));
    await expect.element(screen.getByText("nightly_load")).toBeVisible();
    expect(screen.getByText("other_task").query()).toBeNull();
  });

  it("shows an empty state when there are no tasks", async () => {
    graphs = [];
    const screen = await renderList();

    await expect.element(screen.getByText("No tasks yet")).toBeInTheDocument();
  });

  it("resumes a suspended scheduled task", async () => {
    graphs = [graph({ lifecycle_state: "SUSPENDED" })];
    runRequests.length = 0;
    const screen = await renderList();
    await expect
      .element(screen.getByText("Paused", { exact: true }))
      .toBeVisible();
    const toggle = screen.getByRole("switch", { name: "Resume nightly_load" });
    await expect.element(toggle).not.toBeChecked();
    await toggle.click();
    expect(runRequests[runRequests.length - 1]).toContain(
      "/task-orchestration/graphs/db1.default.g1/lifecycle",
    );
    expect(toast.success).toHaveBeenCalledWith("nightly_load resumed");
  });

  it("offers no Resume on a manual task", async () => {
    graphs = [graph({ schedule_kind: "manual", lifecycle_state: "SUSPENDED" })];
    const screen = await renderList();
    const menu = await openActions(screen);
    await expect
      .element(menu.getByRole("menuitem", { name: "Run nightly_load" }))
      .toBeVisible();
    expect(
      menu.getByRole("menuitem", { name: /Resume|Pause/ }).query(),
    ).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(
      screen.getByRole("switch", { name: "Resume nightly_load" }).query(),
    ).toBeNull();
    expect(screen.getByText("Paused", { exact: true }).query()).toBeNull();
  });

  it("filters by owner role on Apply", async () => {
    graphs = [
      graph(),
      graph({ graph_id: "g2", root_task: "other_task", owner_role: "finance" }),
    ];
    const screen = await renderList();
    await expect.element(screen.getByText("other_task")).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Owner: Any role" }),
    );
    const roles = page.getByRole("group", { name: "Owner roles" });
    await userEvent.click(roles.getByText("finance"));
    expect(screen.getByText("nightly_load").query()).not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Apply" }));
    await expect.element(screen.getByText("other_task")).toBeVisible();
    expect(screen.getByText("nightly_load").query()).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Clear owner filter" }),
    );
    await expect.element(screen.getByText("nightly_load")).toBeVisible();
  });

  it("runs the selected tasks from the bulk bar", async () => {
    graphs = [
      graph(),
      graph({ graph_id: "g2", root_task: "other_task", can_run: false }),
    ];
    runStatus = 202;
    runRequests.length = 0;
    const screen = await renderList();
    await userEvent.click(
      screen.getByRole("checkbox", { name: "Select the tasks on this page" }),
    );
    const bar = screen.getByRole("toolbar", { name: "Selected tasks" });
    await expect.element(bar.getByText("2 of 2 selected")).toBeVisible();
    await userEvent.click(bar.getByRole("button", { name: "Run now" }));
    await vi.waitFor(() =>
      expect(runRequests).toEqual([
        "/api/v1/task-orchestration/graphs/db1.default.g1/runs",
      ]),
    );
    await userEvent.click(bar.getByRole("button", { name: "Clear selection" }));
    await expect.element(bar).not.toBeInTheDocument();
  });
});
