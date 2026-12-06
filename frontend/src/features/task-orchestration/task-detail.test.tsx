import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { render, type RenderResult } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import "@/styles/index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SidebarProvider } from "@/components/ui/sidebar";
import type { GraphDetailResponse, GraphRunResponse } from "./api";
import TaskDetail from "./task-detail";

const navigate = vi.fn();

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@tanstack/react-router")>();
  return { ...actual, useNavigate: () => navigate };
});

const detail: GraphDetailResponse = {
  graph_id: "db1.default.g1",
  node_count: 2,
  nodes: [
    {
      name: "extract",
      task_id: "id_extract",
      schedule_kind: "cron",
      schedule_expr: "0 2 * * *",
      timezone: "UTC",
      overlap_policy: "skip",
      when_expr: null,
      created_by: "alice",
      is_finalizer: false,
      last_state: "success",
    },
    {
      name: "load",
      task_id: "id_load",
      schedule_kind: "manual",
      schedule_expr: null,
      timezone: "UTC",
      overlap_policy: "skip",
      when_expr: null,
      created_by: "alice",
      is_finalizer: false,
      last_state: null,
    },
  ],
  edges: [{ parent_task: "extract", child_task: "load", edge_kind: "after" }],
};

function run(index: number): GraphRunResponse {
  return {
    id: `run${index}`,
    graph_id: "db1.default.g1",
    trigger_type: "schedule",
    state: index % 2 === 0 ? "success" : "failed",
    overlap_policy: "skip",
    started_at: `2026-09-18T0${index}:00:00Z`,
    execution_user: "dwicky.f.putra",
    execution_role: "ACCOUNTADMIN",
    heartbeat_at: null,
    finished_at: `2026-09-18T0${index}:01:00Z`,
  };
}

const requestedUrls: string[] = [];
let totalRuns = 12;

function mockApi() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes("/nodes/") && url.endsWith("/sql")) {
      const name = url.includes("id_extract") ? "extract" : "load";
      return new Response(
        JSON.stringify({
          task_id: `id_${name}`,
          name,
          sql: `INSERT INTO ${name}_target SELECT * FROM source_table`,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    if (url.includes("/task-orchestration/runs/")) {
      return new Response(
        JSON.stringify({
          run: run(1),
          node_runs: [
            {
              id: "node-failed",
              task_id: "id_load",
              state: "failed",
              attempt: 1,
              error_message: "INSERT failed: target table does not exist",
            },
            {
              id: "node-script",
              task_id: "id_extract",
              state: "success",
              attempt: 1,
              error_message: null,
              output: "2 statements ran; 7 rows affected",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/runs?")) {
      const params = new URL(url, "http://localhost").searchParams;
      const limit = Number(params.get("limit"));
      const offset = Number(params.get("offset"));
      const runs = Array.from({ length: Math.max(0, totalRuns - offset) })
        .slice(0, limit)
        .map((_, i) => run(offset + i));
      return new Response(JSON.stringify({ runs, count: totalRuns }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/task-orchestration/graphs/")) {
      return new Response(JSON.stringify(detail), {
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

async function renderDetail(
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
): Promise<RenderResult> {
  return render(
    <QueryClientProvider client={client}>
      {/* The page owns its own header, which needs the sidebar context. */}
      <SidebarProvider className="h-dvh min-h-0 overflow-hidden">
        <div className="min-w-0 flex-1">
          <TaskDetail graphId="db1.default.g1" />
        </div>
      </SidebarProvider>
    </QueryClientProvider>,
  );
}

/** Run history opens from the selected step's Runs tab (frame 09b). */
async function openHistory(screen: RenderResult) {
  const inspector = screen.getByRole("complementary", { name: /^Step / });
  await userEvent.click(inspector.getByRole("tab", { name: "Runs" }));
  await userEvent.click(
    inspector.getByRole("button", { name: "Open all runs" }),
  );
  await expect.element(screen.getByText("Run history")).toBeInTheDocument();
}

/** A step on the canvas; the open inspector repeats the selected name. */
const stepNode = (screen: RenderResult, name: string) =>
  screen.getByText(name, { exact: true }).first();

describe("TaskDetail", () => {
  it("shows the persisted execution identity when a run is expanded", async () => {
    totalRuns = 2;
    const screen = await renderDetail();
    await openHistory(screen);
    // The table scrolls sideways inside a narrow drawer, so the row's center
    // can sit outside the visible area. Click its first cell, as a user would.
    await userEvent.click(
      screen
        .getByRole("row")
        .filter({ hasText: "success" })
        .getByRole("cell")
        .first(),
    );
    await expect
      .element(screen.getByText("Executed as dwicky.f.putra · ACCOUNTADMIN"))
      .toBeVisible();
    await expect
      .element(screen.getByText("2 statements ran; 7 rows affected"))
      .toBeVisible();
    // Node runs are labelled with the task name, not its internal id.
    const failedNode = screen
      .getByRole("listitem")
      .filter({ hasText: "INSERT failed" });
    await expect.element(failedNode).toHaveTextContent(/^load/);
    await expect.element(failedNode).not.toHaveTextContent("id_load");
  });

  it("keeps the step SQL open when a node run state refreshes", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    totalRuns = 0;
    const screen = await renderDetail(client);
    // The page opens on the first step.
    const sql = screen.getByLabelText("Task SQL syntax highlighted code");
    await expect.element(sql).toBeVisible();
    await expect.element(sql).toHaveTextContent(/INSERT INTO\s+extract_target/);
    await expect.element(sql).toHaveTextContent(/FROM\s+source_table/);
    client.setQueryData(["task-orchestration", "graph", detail.graph_id], {
      ...detail,
      nodes: detail.nodes.map((node) => ({ ...node, last_state: "running" })),
    });
    await expect
      .element(screen.getByText("SQL · Running").first())
      .toBeVisible();
    await expect.element(sql).toBeVisible();
    await expect.element(sql).toHaveTextContent(/extract_target/);
  });

  it.each([1280, 320])(
    "shows the selected step SQL in the inspector at %ipx",
    async (width) => {
      await page.viewport(width, 800);
      totalRuns = 0;
      const screen = await renderDetail();
      // The page opens on the first step, as frame 09 does.
      const inspector = screen.getByRole("complementary", {
        name: "Step extract",
      });
      await expect.element(inspector).toBeVisible();
      const bounds = inspector.element().getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(width);
      if (width >= 1024) {
        // Beside the canvas on a wide screen, not over it.
        const pane = screen.container
          .querySelector(".react-flow")!
          .getBoundingClientRect();
        expect(bounds.left).toBeGreaterThanOrEqual(pane.right - 1);
      }
      await expect
        .element(inspector.getByLabelText("Task SQL syntax highlighted code"))
        .toHaveTextContent(/INSERT INTO\s+extract_target/);
      await userEvent.click(
        inspector.getByRole("button", { name: "Close step" }),
      );
      await expect.element(inspector).not.toBeInTheDocument();
      await userEvent.click(stepNode(screen, "load"));
      const load = screen.getByRole("complementary", { name: "Step load" });
      await expect
        .element(load.getByLabelText("Task SQL syntax highlighted code"))
        .toHaveTextContent(/INSERT INTO\s+load_target/);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await page.screenshot();
      await page.viewport(1280, 800);
    },
  );

  it("shows what the selected step did in its latest run", async () => {
    totalRuns = 2;
    const screen = await renderDetail();
    await userEvent.click(stepNode(screen, "load"));
    const inspector = screen.getByRole("complementary", { name: "Step load" });
    await userEvent.click(inspector.getByRole("tab", { name: "Runs" }));
    await expect
      .element(inspector.getByText("1 succeeded · 1 failed"))
      .toBeVisible();
    // A run opens when it is chosen.
    await userEvent.click(
      inspector
        .getByRole("list", { name: "Recent runs" })
        .getByRole("button")
        .first(),
    );
    await expect
      .element(
        inspector
          .getByRole("alert")
          .getByText("INSERT failed: target table does not exist"),
      )
      .toBeVisible();
    await userEvent.click(inspector.getByRole("tab", { name: "Settings" }));
    await expect.element(inspector.getByText("Manual")).toBeVisible();
    await expect.element(inspector.getByText("alice")).toBeVisible();
  });

  it("opens an error directly from a failed run in history", async () => {
    totalRuns = 2;
    const screen = await renderDetail();
    await openHistory(screen);
    await userEvent.click(screen.getByRole("button", { name: "View error" }));
    await expect
      .element(
        page
          .getByRole("dialog", { name: "Run error" })
          .getByText("INSERT failed: target table does not exist"),
      )
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([
    [1280, "light", 0],
    [1280, "dark", 12],
    [320, "light", 12],
    [320, "dark", 0],
  ] as const)(
    "keeps the graph centred across and above history at %ipx in %s with %i runs",
    async (width, theme, count) => {
      await page.viewport(width, 800);
      document.documentElement.classList.toggle("dark", theme === "dark");
      totalRuns = count;
      const screen = await renderDetail();
      await expect.element(stepNode(screen, "extract")).toBeInTheDocument();
      if (count > 0) await openHistory(screen);
      await userEvent.click(screen.getByRole("button", { name: "Close step" }));
      const checkCentre = async () => {
        await vi.waitFor(() => {
          const pane = screen.container
            .querySelector(".react-flow")!
            .getBoundingClientRect();
          // Without runs there is no history to open, so the whole pane counts.
          const drawer =
            count > 0
              ? screen
                  .getByText("Run history")
                  .element()
                  .parentElement!.parentElement!.getBoundingClientRect()
              : { top: pane.bottom };
          const nodes = [
            ...screen.container.querySelectorAll(".react-flow__node"),
          ].map((node) => node.getBoundingClientRect());
          const top = Math.min(...nodes.map((node) => node.top));
          const bottom = Math.max(...nodes.map((node) => node.bottom));
          const left = Math.min(...nodes.map((node) => node.left));
          const right = Math.max(...nodes.map((node) => node.right));
          // Centred across; it hangs from the top when it fits at 100% and
          // zooms out to fit above history when it does not (frame 09).
          expect(
            Math.abs((left + right) / 2 - (pane.left + pane.right) / 2),
          ).toBeLessThan(3);
          expect(top).toBeGreaterThan(pane.top);
          expect(bottom).toBeLessThan(drawer.top);
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
            width,
          );
          expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(
            800,
          );
        });
      };
      await checkCentre();
      if (count > 0) {
        await userEvent.click(
          screen.getByRole("button", { name: "Collapse run history" }),
        );
        await checkCentre();
        await userEvent.click(
          screen.getByRole("button", { name: "Expand run history" }),
        );
        await checkCentre();
      }
      await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      await userEvent.click(screen.getByRole("button", { name: "Fit view" }));
      await checkCentre();
      await page.screenshot();
      document.documentElement.classList.remove("dark");
      await page.viewport(1280, 800);
    },
  );

  it("renders the flow full-bleed with the run history as a bottom drawer", async () => {
    requestedUrls.length = 0;
    totalRuns = 12;
    const screen = await renderDetail();

    // The flow renders the schedule and both steps; history waits to be opened.
    await expect.element(screen.getByText("Daily 02:00")).toBeInTheDocument();
    await expect.element(stepNode(screen, "extract")).toBeInTheDocument();
    await expect.element(stepNode(screen, "load")).toBeInTheDocument();
    await expect
      .element(screen.getByText("Run history"))
      .not.toBeInTheDocument();
    await openHistory(screen);
    // The drawer's resize handle and heading.
    await expect
      .element(screen.getByRole("separator", { name: "Resize run history" }))
      .toBeInTheDocument();
    await expect.element(screen.getByText("Run history")).toBeInTheDocument();
  });

  it("collapses and expands the run history drawer", async () => {
    requestedUrls.length = 0;
    totalRuns = 12;
    const screen = await renderDetail();
    await openHistory(screen);

    await userEvent.click(
      screen.getByRole("button", { name: "Collapse run history" }),
    );

    // Collapsed: the handle is gone and the control flips to expand.
    await expect
      .element(screen.getByRole("button", { name: "Expand run history" }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("separator", { name: "Resize run history" }))
      .not.toBeInTheDocument();
  });

  it("requests the first page of runs with a limit and a zero offset", async () => {
    requestedUrls.length = 0;
    totalRuns = 12;
    const screen = await renderDetail();
    await openHistory(screen);

    await expect.element(screen.getByText("run9")).not.toBeInTheDocument();
    expect(
      requestedUrls.some(
        (url) => url.includes("limit=10") && url.includes("offset=0"),
      ),
    ).toBe(true);
  });

  it("advances the offset when the next page is chosen", async () => {
    requestedUrls.length = 0;
    totalRuns = 12;
    const screen = await renderDetail();

    await openHistory(screen);
    await vi.waitFor(() =>
      expect(requestedUrls.some((url) => url.includes("offset=0"))).toBe(true),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Go to next page" }),
    );

    await vi.waitFor(() =>
      expect(requestedUrls.some((url) => url.includes("offset=10"))).toBe(true),
    );
  });

  it("says when the task has not run, with no history to open", async () => {
    requestedUrls.length = 0;
    totalRuns = 0;
    const screen = await renderDetail();
    const inspector = screen.getByRole("complementary", { name: /^Step / });
    await userEvent.click(inspector.getByRole("tab", { name: "Runs" }));

    await expect
      .element(inspector.getByText("This task has not run yet."))
      .toBeVisible();
    expect(
      inspector.getByRole("button", { name: "Open all runs" }).query(),
    ).toBeNull();
  });
});
