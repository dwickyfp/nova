import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/styles/index.css";
import { ApiError } from "@/lib/api-client";
import { AccessHistoryTab } from "./history-tab";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  api: mocks,
}));

function mount() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AccessHistoryTab />
    </QueryClientProvider>,
  );
}

afterEach(async () => {
  await cleanup();
  vi.clearAllMocks();
});

describe("Data Access history", () => {
  it("lists access changes of every kind, named in words", async () => {
    mocks.get.mockResolvedValue({
      total: 2,
      people: [{ user_name: "sara", count: 2 }],
      items: [
        { log_id: 2, event_type: "metadata", event_time: "2026-12-11T10:05:00Z", user_name: "sara",
          object_type: "lakespace_privilege", object_name: "0b6d6f1e-6a43-4d2b-9a59-6b3c2c1d1e0f",
          object_label: "qa_ui_role on a table", action: "GRANT_PRIVILEGE",
          change_summary: "Granted SELECT on a table to qa_ui_role" },
        { log_id: 1, event_type: "metadata", event_time: "2026-12-11T10:00:00Z", user_name: "sara",
          object_type: "lakespace_role", object_name: "qa_ui_role", object_label: "qa_ui_role",
          action: "CREATE_ROLE", change_summary: "Created role qa_ui_role" },
      ],
    });
    const screen = await mount();
    await expect.element(screen.getByText("qa_ui_role on a table")).toBeVisible();
    await expect.element(screen.getByText("Granted SELECT on a table to qa_ui_role")).toBeVisible();
    await expect.element(screen.getByText("Created role qa_ui_role")).toBeVisible();
    // The raw object ID is never the rule's name.
    expect(document.body.textContent ?? "").not.toContain("0b6d6f1e");
    await expect.element(screen.getByRole("table").getByText("Created", { exact: true })).toBeVisible();
    const query = new URLSearchParams(String(mocks.get.mock.calls[0][0]).split("?")[1]);
    // The server picks access changes of every kind; one event type would hide SQL grants.
    expect(query.get("rule_changes_only")).toBe("true");
    expect(query.has("event_type")).toBe(false);
    // The last 30 days by default.
    const days = (Date.parse(query.get("date_to")!) - Date.parse(query.get("date_from")!)) / 86_400_000;
    expect(Math.round(days)).toBeGreaterThanOrEqual(29);
    expect(Math.round(days)).toBeLessThanOrEqual(31);
  });

  it("says when the role may not read Audit instead of retrying", async () => {
    mocks.get.mockRejectedValue(new ApiError(403, "Forbidden"));
    const screen = await mount();
    await expect.element(screen.getByText("Your role cannot read the history")).toBeVisible();
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });
});
