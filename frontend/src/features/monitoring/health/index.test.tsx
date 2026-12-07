import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  fetchAlerts,
  fetchReadiness,
  type AlertsResponse,
  type ReadinessResponse,
} from "./api";
import { MonitoringHealth } from "./index";
import "@/styles/index.css";

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  fetchAlerts: vi.fn(),
  fetchReadiness: vi.fn(),
}));

const alerts: AlertsResponse = {
  summary: {
    overall: "warning",
    firing: 1,
    unknown: 0,
    counts: { critical: 0, warning: 1 },
  },
  alerts: [
    {
      id: "lakespace_query_latency_high",
      title: "P95 query latency high",
      category: "query",
      severity: "warning",
      status: "firing",
      value: 6200,
      threshold: "p95 <= 5000 ms",
      description: "The 95th-percentile time until a result is ready exceeds 5 seconds.",
      detail: "query_latency_p95_ms=6200",
    },
  ],
};

const readiness: ReadinessResponse = {
  metadata: {
    cluster_id: null,
    version: null,
    generated_at: "2026-11-09T00:00:00Z",
    engine_reachable: true,
  },
  findings: [
    {
      category: "membership",
      name: "Gateway serving",
      status: "PASS",
      detail: "The LakeSpace gateway answers its readiness check.",
    },
  ],
  counts: { PASS: 1 },
  result: "READY",
};

let client: QueryClient;
beforeEach(async () => {
  await page.viewport(1280, 800);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
});
afterEach(() => {
  client.clear();
  vi.resetAllMocks();
});

// The page draws phone section links, so it renders inside a router as in the app.
function mount() {
  const root = createRootRoute();
  const health = createRoute({
    getParentRoute: () => root,
    path: "/monitoring/health",
    component: MonitoringHealth,
  });
  const router = createRouter({
    routeTree: root.addChildren([health]),
    history: createMemoryHistory({ initialEntries: ["/monitoring/health"] }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

it("shows alert rules while the slower readiness audit is still loading", async () => {
  vi.mocked(fetchAlerts).mockResolvedValue(alerts);
  let finish: (value: ReadinessResponse) => void = () => {};
  vi.mocked(fetchReadiness).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const view = await mount();
  await expect.element(view.getByText("P95 query latency high")).toBeVisible();
  await expect
    .element(view.getByRole("status", { name: "Loading readiness audit" }))
    .toBeInTheDocument();
  expect(view.container.textContent).not.toContain("Refreshing");
  finish(readiness);
  await expect
    .element(view.getByText("The LakeSpace gateway answers its readiness check."))
    .toBeVisible();
  await expect
    .element(view.getByRole("status", { name: "Loading readiness audit" }))
    .not.toBeInTheDocument();
});

it("keeps the readiness audit when alert rules fail to load", async () => {
  vi.mocked(fetchAlerts).mockRejectedValue(new Error("offline"));
  vi.mocked(fetchReadiness).mockResolvedValue(readiness);
  const view = await mount();
  await expect
    .element(view.getByText("Could not load alert rules"))
    .toBeVisible();
  await expect
    .element(view.getByText("The LakeSpace gateway answers its readiness check."))
    .toBeVisible();
  vi.mocked(fetchAlerts).mockResolvedValue(alerts);
  await view.getByRole("button", { name: "Retry" }).click();
  await expect.element(view.getByText("P95 query latency high")).toBeVisible();
});

it("shows the compact Monitor tab with the over-threshold rules on a phone (P10)", async () => {
  await page.viewport(390, 844);
  vi.mocked(fetchAlerts).mockResolvedValue(alerts);
  vi.mocked(fetchReadiness).mockResolvedValue(readiness);
  const view = await mount();
  await expect
    .element(view.getByRole("heading", { name: "Monitor", level: 1 }))
    .toBeVisible();
  await expect
    .element(view.getByRole("link", { name: "Health" }))
    .toHaveAttribute("aria-current", "page");
  await expect.element(view.getByText("P95 query latency high")).toBeVisible();
  await expect
    .element(view.getByText("The LakeSpace gateway answers its readiness check."))
    .toBeVisible();
  expect(view.container.querySelector("table")).toBeNull();
});
