import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/auth-store";
import { ThemeProvider } from "@/context/theme-provider";
import { Main } from "@/components/layout/main";
import { autopilot, type Overview, type RecordItem } from "./api";
import { QueryAutopilot } from "./index";
import "@/styles/index.css";
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  autopilot: {
    overview: vi.fn(),
    list: vi.fn(),
    detail: vi.fn(),
    related: vi.fn(),
    mutate: vi.fn(),
    send: vi.fn(),
    policy: vi.fn(),
    enroll: vi.fn(),
  },
}));
const overview: Overview = {
  policy: {
    id: "default",
    version: 3,
    mode: "GOVERNED",
    collection_enabled: true,
    profile_sample_rate: 0.01,
    regression_ratio: 1.5,
    regression_absolute_ms: 100,
    absolute_slow_ms: 5000,
    high_frequency: 100,
    minimum_gain: 0.1,
    observations_days: 7,
    payload_hours: 24,
    history_days: 90,
    max_statistics_tables: 1,
  },
  counts: {
    families: 2,
    incidents: 1,
    opportunities: 1,
    experiments: 1,
    actions: 0,
  },
  collection: {
    enabled: true,
    queued: 0,
    capacity: 2048,
    dropped: 0,
    persisted: 100,
    failed_batches: 0,
  },
  latency_basis: "lakespace_total_ms",
};
const candidate: RecordItem = {
  id: "candidate-1",
  family_id: "family-1",
  cohort_id: "cohort-1",
  kind: "HISTOGRAM",
  state: "READY_APPROVAL",
  version: 4,
  policy_version: 3,
  targets: ["retail.orders"],
  parameters: { columns: ["customer_id"], buckets: 64 },
  priority: {
    score: 67,
    contributions: { workload_impact: 20, risk: -10 },
    estimated_gain: 0.3,
    estimate_source: "heuristic",
    historical_outcomes: 0,
  },
};
let client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  useAuthStore.getState().auth.setUser({
    username: "admin",
    roles: ["ACCOUNTADMIN"],
    activeRole: "ACCOUNTADMIN",
    securityContextVersion: 1,
  });
  vi.mocked(autopilot.overview).mockResolvedValue(overview);
  vi.mocked(autopilot.list).mockResolvedValue({
    items: [candidate],
    next_cursor: null,
  });
  vi.mocked(autopilot.detail).mockResolvedValue(candidate);
  vi.mocked(autopilot.related).mockResolvedValue({
    items: [
      {
        id: "e1",
        kind: "profile",
        availability: "expired",
        reason: "retention_expired",
      },
    ],
    next_cursor: null,
  });
  vi.mocked(autopilot.mutate).mockResolvedValue({
    id: "operation-1",
    state: "QUEUED",
  });
});
afterEach(async () => {
  client.clear();
  document.documentElement.classList.remove("dark");
  await page.viewport(1280, 800);
});
async function mount(dark = false, assistant = false, suggestion?: string) {
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider
        defaultTheme={dark ? "dark" : "light"}
        storageKey="autopilot-test-theme"
      >
        <div
          style={{ height: "100dvh" }}
          className="flex min-h-0 min-w-0 bg-background text-foreground"
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <Main fixed fluid className="min-h-0 p-0">
              <div className="minimal-scrollbar min-h-0 w-full flex-1 overflow-y-auto">
                <QueryAutopilot suggestion={suggestion} />
              </div>
            </Main>
          </div>
          {assistant && (
            <aside style={{ width: "35%" }} className="shrink-0 border-l p-3">
              Assistant
            </aside>
          )}
        </div>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}
async function openCandidate() {
  await page.getByRole("button", { name: "Review change" }).click();
}
it("binds approval to the displayed version and distinguishes estimates from evidence", async () => {
  const view = await mount();
  await openCandidate();
  await expect
    .element(view.getByText("Candidate version 4 · Policy version 3"))
    .toBeVisible();
  await expect
    .element(view.getByText(/Expected gain is an estimate/))
    .toBeVisible();
  await expect
    .element(view.getByText("Expired", { exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Approve this version" }).click();
  expect(autopilot.mutate).toHaveBeenCalledWith(
    "candidate-1",
    "approve",
    4,
    expect.any(String),
  );
});
it("blocks expired approvals and hides mutations after role switch", async () => {
  vi.mocked(autopilot.detail).mockResolvedValue({
    ...candidate,
    state: "APPROVED",
    approval_expires_at: "2020-01-01T00:00:00Z",
  });
  const view = await mount();
  await openCandidate();
  await expect
    .element(page.getByRole("button", { name: "Apply validated change" }))
    .toBeDisabled();
  await expect.element(view.getByText(/Approval expired/)).toBeVisible();
  useAuthStore.getState().auth.setUser({
    username: "admin",
    roles: ["MONITORADMIN"],
    activeRole: "MONITORADMIN",
    securityContextVersion: 2,
  });
  await expect
    .element(page.getByRole("button", { name: "Apply validated change" }))
    .not.toBeInTheDocument();
  await expect
    .poll(() =>
      client
        .getQueryCache()
        .getAll()
        .some(
          (q) => q.queryKey.includes("MONITORADMIN") && q.queryKey.includes(2),
        ),
    )
    .toBe(true);
});
it("supports keyboard navigation, empty and error states", async () => {
  vi.mocked(autopilot.list).mockResolvedValue({ items: [], next_cursor: null });
  const view = await mount();
  await expect
    .element(view.getByText("No suggestions right now"))
    .toBeVisible();
  await expect
    .element(view.getByRole("tab", { name: "Overview", exact: true }))
    .toBeVisible();
  const tab = view.container.querySelector(
    '[role="tab"][data-state="active"]',
  ) as HTMLElement;
  tab.focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(view.getByRole("tab", { name: "Families", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(view.getByText(/No families/i)).toBeVisible();
  vi.mocked(autopilot.overview).mockRejectedValue(
    new Error("Monitoring access unavailable"),
  );
  await page.getByRole("button", { name: "Refresh Autopilot" }).click();
  await expect
    .element(view.getByText("Autopilot is unavailable"))
    .toBeVisible();
});
it.each([false, true])(
  "fits mobile and assistant layouts in dark=%s",
  async (dark) => {
    await page.viewport(390, 844);
    const view = await mount(dark);
    await expect
      .element(view.getByRole("heading", { name: "Query Autopilot" }))
      .toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      window.innerWidth + 1,
    );
    await openCandidate();
    await expect
      .element(view.getByRole("heading", { name: "Proposed change" }))
      .toBeVisible();
    await expect
      .element(view.getByRole("button", { name: "Back to suggestions" }))
      .toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      window.innerWidth + 1,
    );
    await view.unmount();
    await page.viewport(1280, 800);
    const wide = await mount(dark, true);
    await expect
      .element(wide.getByRole("heading", { name: "Query Autopilot" }))
      .toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      window.innerWidth + 1,
    );
  },
);

it("shows structural plan changes with planner estimates and measured outcomes", async () => {
  const before = {
    ordinal: 0,
    operator: "OlapScanNode",
    estimates: { cardinality: 50000 },
    attributes: { rollup: "orders" },
  };
  const after = {
    ordinal: 0,
    operator: "OlapScanNode",
    estimates: { cardinality: 30 },
    attributes: { rollup: "lakespace_ap_trial" },
  };
  vi.mocked(autopilot.detail).mockResolvedValue({
    ...candidate,
    plans: { before: { operators: [before] }, after: { operators: [after] } },
    plan_diff: [{ ordinal: 0, before, after }],
    result: {
      status: "INCONCLUSIVE",
      correctness: "EQUIVALENT",
      improvement: null,
      reason: "materialized_view_rewrite_or_freshness_unproven",
      repetitions: 30,
      before: { count: 30, mean_ms: 100, stddev_ms: 5 },
      after: { count: 30, mean_ms: 50, stddev_ms: 3 },
      controls: {
        before: { count: 30, mean_ms: 20 },
        after: { count: 30, mean_ms: 20 },
      },
    },
  });
  const view = await mount();
  await openCandidate();
  await expect
    .element(view.getByText(/1 operator positions changed/))
    .toBeVisible();
  await expect.element(view.getByText("rollup: lakespace_ap_trial")).toBeVisible();
  await expect.element(view.getByText(/30 measured repetitions/)).toBeVisible();
  expect(view.container.textContent).toContain("planner estimates");
  expect(view.container.textContent).toContain(
    "Measured improvement: Unavailable",
  );
});

it("saves the collection setting from the policy checkbox", async () => {
  vi.mocked(autopilot.policy).mockResolvedValue(overview.policy);
  const view = await mount();
  await view.getByRole("button", { name: "Policies" }).click();
  const checkbox = page.getByRole("checkbox", {
    name: "Collect workload observations",
  });
  await expect.element(checkbox).toBeChecked();
  await page.getByText("Collect workload observations").click();
  await expect.element(checkbox).not.toBeChecked();
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect
    .poll(() => vi.mocked(autopilot.policy).mock.lastCall?.[0])
    .toMatchObject({ mode: "GOVERNED", collection_enabled: false });
});

const record = (id: string, state: string, extra: Partial<RecordItem> = {}) => ({
  ...candidate,
  id,
  state,
  priority: undefined,
  evidence_ids: ["e1", "e2"],
  proposed_at: "2026-12-10T08:00:00Z",
  scope: {
    principal: "priya",
    active_role: "DATA_SCIENTIST",
    security_context_version: 1,
    catalog: "lakespace",
    database: "ml_db",
    policy_revision: null,
    settings_hash: "h",
  },
  ...extra,
});

it("leads with suggestion cards and filters open, applied and dismissed", async () => {
  const all = [
    record("s1", "READY_APPROVAL", { kind: "MATERIALIZED_VIEW", targets: ["sales_db.orders"] }),
    record("s2", "BLOCKED", { kind: "TABLE_OPTIMIZE", targets: ["events_db.events"], reason: "owner_role_cannot_run" }),
    record("s3", "SUCCESS", { kind: "STATISTICS" }),
    record("s4", "REJECTED", { kind: "PARTITION" }),
  ];
  // The server filters by state and counts every page; the tab shows its counts.
  vi.mocked(autopilot.list).mockImplementation(async (_c, _a, _s, _l, states = []) => ({
    items: all.filter((item) => states.includes(item.state)),
    next_cursor: null,
  }));
  vi.mocked(autopilot.overview).mockResolvedValue({
    ...overview,
    opportunity_states: { READY_APPROVAL: 1, BLOCKED: 1, SUCCESS: 1, REJECTED: 1, APPLIED: 0 },
  });
  const view = await mount();
  const cards = view.getByRole("article");
  await expect.element(cards.first()).toBeVisible();
  expect(cards.all()).toHaveLength(2);
  await expect
    .element(view.getByRole("heading", { name: "Add a materialized view over sales_db.orders" }))
    .toBeVisible();
  await expect
    .element(view.getByText("ml_db · runs as priya, DATA_SCIENTIST").first())
    .toBeVisible();
  await expect.element(view.getByText("Needs review")).toBeVisible();
  await expect.element(view.getByText("Why: Owner role cannot run")).toBeVisible();
  await expect.element(view.getByText("2 records").first()).toBeVisible();
  // One primary per view: only the first open card's Review change is Lake.
  const reviews = view.getByRole("button", { name: "Review change" }).all();
  expect(reviews).toHaveLength(2);
  expect(reviews[0].element().className).toContain("bg-primary");
  expect(reviews[1].element().className).not.toContain("bg-primary");
  await expect
    .element(view.getByRole("radio", { name: /Open\s*2/ }))
    .toHaveAttribute("aria-checked", "true");
  await view.getByRole("radio", { name: /Applied\s*1/ }).click();
  await expect.element(view.getByText("Faster after the change")).toBeVisible();
  expect(view.getByRole("button", { name: "Dismiss" }).all()).toHaveLength(0);
  await expect.element(view.getByRole("button", { name: "View details" })).toBeVisible();
  await view.getByRole("radio", { name: /Dismissed\s*1/ }).click();
  await expect.element(view.getByText("Dismissed", { exact: true }).last()).toBeVisible();
  expect(view.getByRole("article").all()).toHaveLength(1);
  const asked = vi.mocked(autopilot.list).mock.calls.map((call) => call[4]);
  expect(asked).toContainEqual(["REJECTED"]);
  expect(asked).toContainEqual(expect.arrayContaining(["APPLIED", "SUCCESS", "FAILED"]));
  expect(asked[0]).toEqual(expect.arrayContaining(["PROPOSED", "BLOCKED", "READY_APPROVAL"]));
});

it("shows the query and measured figures from the suggestion's family", async () => {
  vi.mocked(autopilot.list).mockResolvedValue({
    items: [
      record("s1", "READY_AUTO", {
        kind: "MATERIALIZED_VIEW",
        targets: ["sales_db.orders"],
        family: {
          canonical: "SELECT region, sum(amount)\nFROM sales_db.orders\nGROUP BY region",
          classified: true,
          tables: ["sales_db.orders"],
          runs: 1284,
          median_ms: 240,
          p95_ms: 1900,
          baseline_window: "14_days",
          last_observed_at: "2026-12-11T08:00:00Z",
        },
        experiment_result: { status: "SUCCESS", improvement: 0.42, repetitions: 30 },
      }),
      record("s2", "BLOCKED", { kind: "TABLE_OPTIMIZE" }),
    ],
    next_cursor: null,
  });
  const view = await mount();
  const first = view.getByRole("article").first();
  await expect.element(first.getByText("FROM sales_db.orders")).toBeVisible();
  await expect.element(first.getByText("Runs · 14 d")).toBeVisible();
  await expect.element(first.getByText("1,284")).toBeVisible();
  await expect.element(first.getByText("Median time")).toBeVisible();
  await expect.element(first.getByText("240 ms")).toBeVisible();
  await expect.element(first.getByText("42% faster")).toBeVisible();
  // No record holds CPU, storage or scanned bytes: the card never shows them.
  expect(view.container.textContent).not.toMatch(/CPU|storage|scanned/i);
  // Without a family record the card keeps what the suggestion itself holds.
  const second = view.getByRole("article").nth(1);
  await expect.element(second.getByText("Tables affected")).toBeVisible();
  expect(second.element().querySelector("[data-slot=sql-box]")).toBeNull();
});

it("sends an open suggestion to the person it runs as, after confirmation", async () => {
  const open = record("s1", "BLOCKED", { version: 5, reason: "owner_role_cannot_run" });
  vi.mocked(autopilot.list).mockResolvedValue({ items: [open], next_cursor: null });
  vi.mocked(autopilot.send).mockResolvedValue({
    opportunity_id: "s1",
    recipient: "priya",
    sent_by: "admin",
    sent_at: "2026-12-12T09:00:00Z",
    candidate_version: 5,
  });
  const view = await mount();
  await view.getByRole("button", { name: "Send to priya" }).click();
  await expect
    .element(page.getByRole("dialog", { name: "Send to priya?" }))
    .toBeVisible();
  await expect.element(page.getByText(/Recorded in Audit as you, ACCOUNTADMIN/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(autopilot.send).not.toHaveBeenCalled();
  vi.mocked(autopilot.list).mockResolvedValue({
    items: [{ ...open, sent: { recipient: "priya", sent_by: "admin", sent_at: "2026-12-12T09:00:00Z", candidate_version: 5 } }],
    next_cursor: null,
  });
  await view.getByRole("button", { name: "Send to priya" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Send to priya" }).click();
  await expect
    .poll(() => vi.mocked(autopilot.send).mock.lastCall)
    .toEqual(["s1", 5, expect.any(String)]);
  await expect.element(view.getByText("Sent to priya")).toBeVisible();
  expect(view.getByRole("button", { name: "Send to priya" }).all()).toHaveLength(0);
});

it("offers Send only to an administrator, for someone else's open suggestion", async () => {
  vi.mocked(autopilot.list).mockResolvedValue({
    items: [
      record("s1", "PROPOSED"),
      record("s2", "PROPOSED", { scope: { ...record("x", "PROPOSED").scope!, principal: "admin" } }),
    ],
    next_cursor: null,
  });
  const view = await mount();
  await expect.element(view.getByRole("button", { name: "Send to priya" })).toBeVisible();
  expect(view.getByRole("button", { name: "Send to admin" }).all()).toHaveLength(0);
  useAuthStore.getState().auth.setUser({
    username: "ops",
    roles: ["OPS_ADMIN"],
    activeRole: "OPS_ADMIN",
    securityContextVersion: 1,
  });
  await expect
    .element(view.getByRole("button", { name: "Send to priya" }))
    .not.toBeInTheDocument();
});

it("opens the suggestion a notification names", async () => {
  await mount(false, false, "candidate-1");
  await expect
    .element(page.getByRole("button", { name: "Back to suggestions" }))
    .toBeVisible();
  expect(autopilot.detail).toHaveBeenCalledWith("opportunities", "candidate-1", expect.anything());
});

it("dismisses only after confirmation, bound to the card's version", async () => {
  vi.mocked(autopilot.list).mockResolvedValue({
    items: [record("s1", "PROPOSED", { version: 7 })],
    next_cursor: null,
  });
  const view = await mount();
  await view.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect
    .element(page.getByRole("dialog", { name: "Dismiss this suggestion?" }))
    .toBeVisible();
  await expect.element(page.getByText(/Recorded in Audit as you, ACCOUNTADMIN/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(autopilot.mutate).not.toHaveBeenCalled();
  await view.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("button", { name: "Dismiss suggestion" }).click();
  await expect
    .poll(() => vi.mocked(autopilot.mutate).mock.lastCall)
    .toEqual(["s1", "reject", 7, expect.any(String)]);
});

it("keeps the dialog open with a plain message when the version changed", async () => {
  vi.mocked(autopilot.list).mockResolvedValue({
    items: [record("s1", "PROPOSED")],
    next_cursor: null,
  });
  vi.mocked(autopilot.mutate).mockRejectedValue(new Error("candidate_version_changed"));
  const view = await mount();
  await view.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("button", { name: "Dismiss suggestion" }).click();
  await expect
    .element(page.getByText(/This suggestion changed after you opened it/))
    .toBeVisible();
  await expect.element(page.getByRole("dialog")).toBeVisible();
});

it("asks before applying a validated change", async () => {
  vi.mocked(autopilot.detail).mockResolvedValue({
    ...candidate,
    state: "READY_AUTO",
  });
  await mount();
  await openCandidate();
  await page.getByRole("button", { name: "Apply validated change" }).click();
  await expect
    .element(page.getByRole("dialog", { name: "Apply this change?" }))
    .toBeVisible();
  expect(autopilot.mutate).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(autopilot.mutate).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Apply validated change" }).click();
  await page.getByRole("button", { name: "Apply change" }).click();
  await expect
    .poll(() => vi.mocked(autopilot.mutate).mock.lastCall)
    .toEqual(["candidate-1", "apply", 4, expect.any(String)]);
});

it("hides lifecycle actions from roles that cannot change suggestions", async () => {
  useAuthStore.getState().auth.setUser({
    username: "ops",
    roles: ["OPS_ADMIN"],
    activeRole: "OPS_ADMIN",
    securityContextVersion: 1,
  });
  vi.mocked(autopilot.list).mockResolvedValue({
    items: [record("s1", "READY_APPROVAL")],
    next_cursor: null,
  });
  const view = await mount();
  await expect.element(view.getByRole("button", { name: "Review change" })).toBeVisible();
  expect(view.getByRole("button", { name: "Dismiss" }).all()).toHaveLength(0);
  expect(view.getByRole("button", { name: "Policies" }).all()).toHaveLength(0);
  await openCandidate();
  await expect
    .element(view.getByRole("heading", { name: "Proposed change" }))
    .toBeVisible();
  expect(view.getByRole("button", { name: "Approve this version" }).all()).toHaveLength(0);
});

it("shows a danger callout when suggestions fail and keeps the workload", async () => {
  vi.mocked(autopilot.list).mockRejectedValue(new Error("Monitoring access unavailable"));
  const view = await mount();
  await expect.element(view.getByText("Suggestions didn't load")).toBeVisible();
  await expect.element(view.getByText("Workload evidence")).toBeVisible();
});
