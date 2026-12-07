import { describe, expect, it } from "vitest";
import { render } from "vitest-browser-react";
import { isBlockedCall, RunTrace, toolTitle } from "./run-trace";
import type { RailStep } from "./thought-turn";

const thinking: RailStep = { id: "th1", kind: "thinking", label: "plan", text: "Check the margin definition.", status: "done" };
const query = (id: string, status: RailStep["status"] = "done"): RailStep => ({
  id,
  kind: "tool",
  label: "run_query",
  text: "Ran the query",
  status,
  durationMs: 600,
});
const refused: RailStep = {
  id: "guard-pii_export",
  kind: "note",
  label: "guard",
  text: "Guard blocked a call",
  status: "denied",
  displayName: "Send email",
  reason: "Phone numbers are masked for ANALYST and cannot leave LakeSpace.",
};

describe("RunTrace", () => {
  it("names a trace's query tool as LakeStudio does", () => {
    expect(toolTitle(query("q1"))).toBe("Query data");
    expect(toolTitle({ ...query("f1"), label: "read_attachments" })).toBe("Read file");
  });

  it("times the thought in tenths under ten seconds", async () => {
    const screen = await render(<RunTrace steps={[thinking]} running={false} thoughtMs={1800} />);
    await expect.element(screen.getByRole("button", { name: "Thought for 1.8 s" })).toBeInTheDocument();
  });

  it("outlines the part of the run a picked trace step belongs to", async () => {
    const screen = await render(
      <RunTrace
        steps={[thinking, query("q1", "failed"), query("q2")]}
        running={false}
        linked={{ target: "q1", label: <span>Step 5 · SQL execution</span> }}
      />,
    );
    const linked = screen.getByTestId("run-linked-step");
    await expect.element(linked).toHaveTextContent("Step 5 · SQL execution");
    expect(linked.element().querySelectorAll('[data-testid="tool-card"]')).toHaveLength(1);
    expect(linked.element().querySelector('[data-step-id="q1"]')).not.toBeNull();
  });

  it("opens a finished group when one of its calls is picked", async () => {
    const screen = await render(
      <RunTrace
        steps={[thinking, query("q1"), query("q2")]}
        running={false}
        linked={{ target: "q2", label: <span>Step 4</span> }}
      />,
    );
    await expect.element(screen.getByRole("button", { name: /Ran 2 queries/ })).toHaveAttribute("aria-expanded", "true");
  });

  it("shows a call the guard refused as a card with its reason", async () => {
    expect(isBlockedCall(refused)).toBe(true);
    const screen = await render(<RunTrace steps={[thinking, query("q1"), refused]} running={false} />);
    await expect.element(screen.getByText("Send email")).toBeInTheDocument();
    await expect.element(screen.getByText("Blocked by policy")).toBeInTheDocument();
    await expect.element(screen.getByText(refused.reason!)).toBeVisible();
  });

  it("opens a failed call on why it failed and shows its statement on request", async () => {
    const failed: RailStep = {
      ...query("q1", "failed"),
      preview: "SELECT margin_pct FROM sales_analytics.city_margin",
      reason: "Unknown column 'margin_pct' in sales_analytics.",
    };
    const screen = await render(<RunTrace steps={[thinking, failed]} running={false} />);
    await expect.element(screen.getByText(failed.reason!)).toBeVisible();
    expect(screen.container.textContent).not.toContain("SELECT margin_pct");
    await screen.getByRole("button", { name: "Hide Query data details" }).click();
    await screen.getByRole("button", { name: "Show Query data details" }).click();
    await expect.element(screen.getByText("Input")).toBeVisible();
  });

  it("draws the access card under a call whose table the role cannot read (L9)", async () => {
    const denied: RailStep = {
      ...query("q1", "denied"),
      reason: "The database denied this query for your user.",
      access: { object: "finance_db.gl_adjustments", role: "ANALYST", roles: ["FINANCE"] },
    };
    const screen = await render(<RunTrace steps={[thinking, denied]} running={false} />);
    const card = screen.getByTestId("access-denied-card");
    await expect.element(card).toHaveTextContent("ANALYST can’t read finance_db.gl_adjustments");
    await expect.element(card).toHaveTextContent("FINANCE can read it.");
    await expect.element(screen.getByRole("button", { name: "Switch to FINANCE" })).toBeVisible();
    await expect.element(screen.getByText("Denied")).toBeVisible();
    screen.rerender(<RunTrace steps={[thinking, { ...denied, access: { ...denied.access!, roles: [] } }]} running={false} />);
    await expect.element(screen.getByRole("button", { name: "Switch to FINANCE" })).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("access-denied-card")).toHaveTextContent("Ask your administrator for access to it.");
  });
});
