import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import { ASK_ASTRO_EVENT } from "@/features/assistant/assistant-provider";
import { MonitoringDataLoads } from "./index";
import "@/styles/index.css";

const NOW = new Date("2026-12-05T01:12:00Z").getTime();
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

function load(
  label: string,
  state: string,
  rows: number,
  seconds: number,
  error: string | null = null,
) {
  const running = state === "LOADING";
  return {
    label,
    db_name: "sales_db",
    table_name: label,
    load_type: "STAGE",
    state,
    progress: running ? 0.64 : 1,
    create_time: ago(running ? seconds : seconds + 60),
    load_start_time: ago(running ? seconds : seconds + 60),
    load_commit_time: null,
    load_finish_time: running ? null : ago(60),
    error_msg: error,
    sink_rows: rows,
    scan_rows: rows,
  };
}

const items = [
  load("orders_load", "LOADING", 30_800_000, 372),
  load("crm_sync", "FINISHED", 18_204, 12),
  load("returns_backfill", "CANCELLED", 41_002, 63, "Column too long."),
];

let client: QueryClient;
let canRetry = true;
beforeEach(async () => {
  await page.viewport(1280, 800);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  canRetry = true;
  vi.spyOn(api, "get").mockImplementation(async (path: string) =>
    path.startsWith("/monitoring/loads/stats")
      ? { total: 86, finished: 82, cancelled: 1, loading: 3, other: 0 }
      : { items, total: 3 },
  );
  vi.spyOn(api, "request").mockImplementation(async (path: string) =>
    path.startsWith("/monitoring/loads/recovery")
      ? { can_retry: canRetry }
      : undefined,
  );
});
afterEach(() => {
  client.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const mount = () =>
  render(
    <QueryClientProvider client={client}>
      <MonitoringDataLoads />
    </QueryClientProvider>,
  );

it("counts loads by state and calls a stopped load Failed (frame 52)", async () => {
  const view = await mount();
  const states = view.getByRole("radiogroup", { name: "Load state" });
  await expect.element(states.getByText("86")).toBeVisible();
  await expect.element(states.getByText("Failed")).toBeVisible();
  await expect
    .element(view.getByRole("row", { name: /returns_backfill/ }))
    .toHaveTextContent(/Failed.*41,002.*1m 03s/);
  await expect
    .element(view.getByRole("row", { name: /orders_load/ }))
    .toHaveTextContent(/Loading.*30\.8M.*6m 12s/);
  await expect
    .element(view.getByRole("row", { name: /crm_sync/ }))
    .toHaveTextContent(/18,204.*12 s/);
});

it("offers Retry load and Fix with Astro for the failed load", async () => {
  const asked = vi.fn();
  const listener = (event: Event) => asked((event as CustomEvent).detail);
  window.addEventListener(ASK_ASTRO_EVENT, listener);
  const view = await mount();
  const card = view.getByRole("region", { name: "returns_backfill failed" });
  await expect
    .element(card.getByText("returns_backfill stopped at row 41,002"))
    .toBeVisible();
  await card.getByRole("button", { name: "Retry load" }).click();
  await vi.waitFor(() =>
    expect(api.request).toHaveBeenCalledWith(
      "/monitoring/loads/retry",
      expect.objectContaining({ method: "POST" }),
    ),
  );
  await card.getByRole("button", { name: "Fix with Astro" }).click();
  window.removeEventListener(ASK_ASTRO_EVENT, listener);
  expect(asked).toHaveBeenCalledWith(
    expect.stringContaining(
      "returns_backfill into sales_db.returns_backfill failed: Column too long.",
    ),
  );
});

it("hides Retry load when the load cannot be queued again", async () => {
  canRetry = false;
  const view = await mount();
  const card = view.getByRole("region", { name: "returns_backfill failed" });
  await expect.element(card.getByText("Column too long.")).toBeVisible();
  await expect
    .element(card.getByRole("button", { name: "Fix with Astro" }))
    .toBeVisible();
  expect(card.getByRole("button", { name: "Retry load" }).query()).toBeNull();
});
const partialLoad = {
  label: "7f0c2c4e-0000-4000-8000-000000000001",
  db_name: "sales",
  table_name: "orders",
  load_type: "PIPE",
  state: "PARTIALLY_LOADED",
  progress: 1,
  create_time: "2026-12-06T08:00:00Z",
  load_start_time: "2026-12-06T08:00:00Z",
  load_commit_time: "2026-12-06T08:00:02Z",
  load_finish_time: "2026-12-06T08:00:02Z",
  error_msg: null,
  sink_rows: 98,
  scan_rows: 100,
  rows_rejected: 2,
  first_rejected: {
    file: "daily/orders-01.csv",
    row: 17,
    column: "amount",
    reason: "does not cast to DECIMAL(10,2)",
  },
  load_log: [
    {
      file: "daily/orders-01.csv",
      status: "PARTIALLY_LOADED",
      rows_loaded: 48,
      rows_rejected: 2,
      note: null,
    },
    {
      file: "daily/orders-02.csv",
      status: "LOADED",
      rows_loaded: 50,
      rows_rejected: 0,
      note: null,
    },
  ],
  pipe_name: "orders_pipe",
  stage_name: "raw.landing",
  user_name: "alice",
  role_name: "ANALYST",
};

it("shows a LakeSpace load's rejected rows, first rejected row and load log", async () => {
  vi.spyOn(api, "get").mockImplementation(async (path: string) =>
    path.startsWith("/monitoring/loads/stats")
      ? { total: 1, finished: 1, cancelled: 0, loading: 0, other: 0 }
      : { items: [partialLoad], total: 1 },
  );
  const view = await mount();
  const row = view.getByRole("row", { name: /orders/ });
  await expect.element(row.getByText("Partially loaded")).toBeVisible();
  await row.click();
  const sheet = view.getByRole("dialog");
  await expect.element(sheet.getByText("Rows rejected")).toBeVisible();
  await expect.element(sheet.getByText("First rejected row")).toBeVisible();
  await expect.element(sheet.getByText("amount", { exact: true })).toBeVisible();
  await expect
    .element(sheet.getByText("does not cast to DECIMAL(10,2)"))
    .toBeVisible();
  await expect.element(sheet.getByText("Load log")).toBeVisible();
  await expect
    .element(sheet.getByText("daily/orders-02.csv", { exact: true }))
    .toBeVisible();
  await expect.element(sheet.getByText("orders_pipe")).toBeVisible();
  expect(sheet.getByText("Recover").query()).toBeNull();
});
