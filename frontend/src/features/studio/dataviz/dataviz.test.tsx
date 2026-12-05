import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/styles/index.css";
import { ApiError } from "@/lib/api-client";
import { StudioTabSwitch } from "../studio-tabs";
import { AddToDatavizButton } from "./add-to-dataviz";

const dataviz = vi.hoisted(() => ({ check: vi.fn(), dashboards: vi.fn(), publish: vi.fn() }));
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  datavizApi: dataviz,
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigate,
}));

const withQueries = (ui: React.ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);
const LOCATOR = { thread_id: "t1", message_id: "m1", content_id: "content-1" };
const SUPPORTED = {
  preview_ref: "pv1.a.b",
  status: "SUPPORTED",
  reason_code: "OK",
  message: "",
  can_add: true,
  title: "Units by brand",
  concepts: [{ qualified_name: "Sales.Units", label: "Units sold" }],
};

describe("Studio's workspace tabs", () => {
  it("is one tab list that arrow keys move through", async () => {
    const onSelect = vi.fn();
    const screen = await render(<StudioTabSwitch tab="agent" onSelect={onSelect} />);
    const agent = screen.getByRole("tab", { name: "Agent" });
    await expect.element(agent).toHaveAttribute("aria-selected", "true");
    await expect.element(screen.getByRole("tab", { name: "Dataviz" })).toHaveAttribute("tabindex", "-1");
    await userEvent.click(agent);
    await userEvent.keyboard("{ArrowRight}");
    expect(onSelect).toHaveBeenLastCalledWith("dataviz");
  });

  it("is the SPEC segmented control: a 26 px track with 22 px segments, in the flow of the top bar", async () => {
    const screen = await render(
      <header className="flex h-11 items-center gap-2">
        <span>Dashboards</span>
        <StudioTabSwitch tab="dataviz" onSelect={vi.fn()} />
      </header>,
    );
    const track = screen.getByRole("tablist").element() as HTMLElement;
    expect(track.getBoundingClientRect().height).toBe(26);
    expect(getComputedStyle(track).position).toBe("static");
    const dataviz = screen.getByRole("tab", { name: "Dataviz" }).element().getBoundingClientRect();
    expect(dataviz.height).toBe(22);
    await expect.element(screen.getByRole("tab", { name: "Dataviz" })).toHaveAttribute("aria-selected", "true");
  });
});

describe("Add to Dataviz", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dataviz.dashboards.mockResolvedValue({
      dashboards: [{ id: "aaaaaaaa-0000-4000-8000-000000000007", title: "Sales", published: true, own: true, changed: "2026-11-16T00:00:00Z", workspace_id: "personal" }],
      page: 0,
      has_more: false,
    });
  });
  afterEach(() => document.body.querySelectorAll("[role=dialog]").forEach((node) => node.remove()));

  it.each([
    ["UNSUPPORTED", false],
    ["UNKNOWN", false],
    ["SUPPORTED", false],
  ])("shows nothing at all for %s when it cannot be added", async (status, canAdd) => {
    dataviz.check.mockResolvedValue({ results: [{ ...SUPPORTED, status, can_add: canAdd }] });
    const screen = await render(withQueries(<div><AddToDatavizButton locator={LOCATOR} /></div>));
    await vi.waitFor(() => expect(dataviz.check).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.container.textContent).toBe("");
  });

  it("shows nothing when the check itself fails", async () => {
    dataviz.check.mockRejectedValue(new Error("down"));
    const screen = await render(withQueries(<div><AddToDatavizButton locator={LOCATOR} /></div>));
    await vi.waitFor(() => expect(dataviz.check).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.container.querySelector("button")).toBeNull();
  });

  it("adds to a chosen dashboard and retries with the same request id", async () => {
    dataviz.check.mockResolvedValue({ results: [SUPPORTED] });
    dataviz.publish
      .mockRejectedValueOnce(new ApiError(503, "Dataviz is unavailable right now."))
      .mockResolvedValueOnce({
        operation_id: "pub_1", status: "SUCCEEDED", dashboard_id: "aaaaaaaa-0000-4000-8000-000000000007", chart_id: "c1",
        workspace_id: "personal", reused_chart: false, concepts: [],
      });
    const screen = await render(withQueries(<AddToDatavizButton locator={LOCATOR} />));
    await screen.getByRole("button", { name: "Add to Dataviz" }).click();
    await expect.element(screen.getByText("Business meaning: Units sold")).toBeVisible();
    await screen.getByRole("option", { name: /Sales/ }).click();
    await screen.getByRole("button", { name: "Add chart" }).click();
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Dataviz is unavailable right now.");
    await screen.getByRole("button", { name: "Add chart" }).click();
    await vi.waitFor(() => expect(dataviz.publish).toHaveBeenCalledTimes(2));
    const [first, second] = dataviz.publish.mock.calls.map(([body]) => body);
    expect(first.idempotency_key).toBe(second.idempotency_key);
    expect(first).toMatchObject({ preview_ref: "pv1.a.b", target: { mode: "existing", dashboard_id: "aaaaaaaa-0000-4000-8000-000000000007" } });
  });

  it("creates a new dashboard by name, without asking for SQL or a dataset", async () => {
    dataviz.check.mockResolvedValue({ results: [SUPPORTED] });
    dataviz.publish.mockResolvedValue({
      operation_id: "pub_2", status: "SUCCEEDED", dashboard_id: "bbbbbbbb-0000-4000-8000-000000000011", chart_id: "c2",
      workspace_id: "personal", reused_chart: false, concepts: [],
    });
    const screen = await render(withQueries(<AddToDatavizButton locator={LOCATOR} />));
    await screen.getByRole("button", { name: "Add to Dataviz" }).click();
    await screen.getByRole("radio", { name: "New dashboard" }).click();
    await screen.getByRole("button", { name: "Create and add" }).click();
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Name the new dashboard.");
    await screen.getByLabelText("Dashboard name").fill("Overview");
    await screen.getByRole("button", { name: "Create and add" }).click();
    await vi.waitFor(() =>
      expect(dataviz.publish.mock.calls[0][0].target).toEqual({ mode: "new", title: "Overview" }),
    );
    expect(screen.container.textContent).not.toMatch(/SQL|dataset/i);
  });
});

describe("the Dataviz assistant composer", () => {
  it("has no agent picker; the Agent tab keeps it", async () => {
    const { Composer } = await import("../studio-composer");
    const { DATAVIZ_ASSISTANT } = await import("./assistant-agent");
    const props = {
      ref: { current: null }, value: "", onChange: () => {}, onKeyDown: () => {}, onSend: () => {},
      onStop: () => {}, readingFiles: false, attachments: [], onAddFiles: () => {},
      onRemoveAttachment: () => {}, streaming: false, disabled: false,
      agent: DATAVIZ_ASSISTANT, agents: [DATAVIZ_ASSISTANT], onSelectAgent: () => {},
    };
    const panel = await render(withQueries(<Composer {...props} agentPicker={false} />));
    expect(panel.container.textContent).not.toContain("Astro for dashboards");
    await panel.unmount();
    const agentTab = await render(withQueries(<Composer {...props} />));
    await expect.element(agentTab.getByText("Astro for dashboards")).toBeVisible();
  });
});
