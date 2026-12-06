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
    .toHaveTextContent(/18,204.*12s/);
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
