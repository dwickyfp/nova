import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";
import { page } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/styles/index.css";
import { AccessControlPage } from "./index";

vi.mock("@/components/layout/header", () => ({
  Header: ({ children }: { children?: React.ReactNode }) => <header>{children}</header>,
}));
vi.mock("@/components/search", () => ({ Search: () => null }));

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  api: mocks,
}));

const DATA: Record<string, unknown> = {
  "/access-control/health": { healthy: true, pending_propagation: 3, drift_count: 0 },
  "/access-control/roles": {
    roles: [
      { id: 1, name: "SALES_JAKARTA", description: "Sales team in Jakarta", users: [{ name: "ana" }] },
      { id: 2, name: "FINANCE", users: [] },
    ],
  },
  "/access-control/policies": {
    policies: [
      { id: 1, name: "sales_orders", policyType: 0,
        resources: { database: { values: ["RETAIL"] }, table: { values: ["orders"] } },
        policyItems: [{ roles: ["SALES_JAKARTA"], accesses: [{ type: "select" }] }] },
      { id: 2, name: "mask_phone", policyType: 1,
        resources: { column: { values: ["phone"] } },
        dataMaskPolicyItems: [{ roles: ["SALES_JAKARTA"] }] },
    ],
  },
  "/users": { users: [{ username: "ana" }] },
  "/users/databases": { databases: ["RETAIL"] },
};

function mount() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AccessControlPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.get.mockImplementation(async (path: string) => DATA[path] ?? {});
});

afterEach(async () => {
  await cleanup();
  vi.clearAllMocks();
});

describe("Access Control", () => {
  it("keeps the policy store status with the page, not with one tab", async () => {
    const screen = await mount();
    const status = screen.getByLabelText("Authorization status");
    await expect.element(status).toHaveTextContent("Enforcing");
    await expect.element(status).toHaveTextContent("3 changes syncing");
    // The status sits before the tabs and stays put when a tab changes.
    const tabs = screen.getByRole("tablist").element();
    expect(
      status.element().compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await screen.getByRole("tab", { name: "Check access" }).click();
    await expect.element(status).toBeVisible();
  });

  it("names the policy store, not Ranger, when access rules are unavailable", async () => {
    mocks.get.mockImplementation(async (path: string) =>
      path === "/access-control/health"
        ? { healthy: false, reason: "unreachable", pending_propagation: 0, drift_count: 0 }
        : DATA[path] ?? {},
    );
    const screen = await mount();
    const status = screen.getByLabelText("Authorization status");
    await expect.element(status).toHaveTextContent("Policy store unreachable");
    expect(document.body.textContent ?? "").not.toMatch(/Ranger/);
  });

  it("lists rules by kind and opens a new rule from its card", async () => {
    const screen = await mount();
    // Rules is the first tab: each rule shows its kind as a dot and label.
    await expect.element(screen.getByRole("button", { name: "sales_orders" })).toBeVisible();
    await expect.element(screen.getByText("Allow", { exact: true }).first()).toBeVisible();
    await expect.element(screen.getByText("Mask", { exact: true }).first()).toBeVisible();

    // Selecting a rule opens its details beside the list.
    await screen.getByRole("button", { name: "mask_phone" }).click();
    await expect
      .element(screen.getByRole("complementary", { name: "Rule mask_phone" }))
      .toBeVisible();

    // The kind filter narrows the list.
    await screen.getByRole("radio", { name: /Masks/ }).click();
    await expect.element(screen.getByText("sales_orders")).not.toBeInTheDocument();

    // Each kind card opens step 2 of the New rule dialog with that kind's form.
    await screen.getByRole("button", { name: /Let a role use a table/ }).click();
    await expect
      .element(screen.getByRole("heading", { name: "Let a role use a table" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("listitem").filter({ hasText: "Target and roles" }))
      .toHaveAttribute("aria-current", "step");
    await expect.element(screen.getByRole("combobox", { name: "Allowed to" })).toHaveTextContent("Read");
    // Review stays closed until the form names a role and a table.
    await expect.element(screen.getByRole("button", { name: "Review" })).toBeDisabled();
    await screen.getByRole("button", { name: "Back" }).click();
    await expect.element(screen.getByRole("radio", { name: /Let a role use a table/ })).toBeChecked();
    await screen.getByRole("button", { name: "Cancel" }).click();

    await screen.getByRole("button", { name: /Show only some rows/ }).click();
    await expect
      .element(screen.getByRole("heading", { name: "Show only some rows" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Review" })).toBeVisible();
    await screen.getByRole("button", { name: "Cancel" }).click();

    // New rule starts at the Kind step.
    await screen.getByRole("button", { name: "New rule" }).click();
    await expect.element(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    await screen.getByRole("radio", { name: /Hide a sensitive column/ }).click();
    await screen.getByRole("button", { name: "Next" }).click();
    await expect
      .element(screen.getByRole("heading", { name: "Hide a sensitive column" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Cancel" }).click();

    await screen.getByRole("tab", { name: /Roles/ }).click();
    await expect.element(screen.getByText(/A role is a group of people/)).toBeVisible();
    await expect.element(screen.getByText("Sales team in Jakarta")).toBeVisible();
  });

  it("reads a checked result in words", async () => {
    mocks.post.mockResolvedValue({
      principal: "ana",
      active_role: "SALES_JAKARTA",
      resource: "RETAIL.orders",
      authorization_provider: "LakeSpace",
      policy_health: "healthy",
      policies: [],
      object_access: ["SELECT"],
      row_restrictions: [],
      column_restrictions: { phone: "MASK" },
    });
    const screen = await mount();
    await screen.getByRole("tab", { name: "Check access" }).click();
    // A list that is still closing hands focus back to its own field; opening
    // the next one before that closes it again. Wait for each pick to settle.
    const pick = async (label: string, option: string) => {
      const field = screen.getByRole("button", { name: label, exact: true });
      await expect.element(field).toBeEnabled();
      await field.click();
      const choice = screen.getByRole("button", { name: option, exact: true });
      await expect.element(choice).toBeVisible();
      await choice.click();
      await expect.element(choice).not.toBeInTheDocument();
      await expect.element(field).toHaveTextContent(option);
    };
    await screen.getByRole("radio", { name: "User", exact: true }).click();
    await pick("Person", "ana");
    await pick("Role", "SALES_JAKARTA");
    mocks.get.mockImplementation(async (path: string) =>
      path.endsWith("/schemas") ? { schemas: [{ name: "sales" }] }
        : path.endsWith("/tables?schema=sales") ? { tables: ["orders"] }
          : DATA[path] ?? {});
    await pick("Database", "RETAIL");
    // A table is chosen within a schema, so the check names all three parts.
    await expect.element(screen.getByRole("button", { name: "Table", exact: true })).toBeDisabled();
    await pick("Schema", "sales");
    await pick("Table", "orders");
    await screen.getByRole("button", { name: "Check", exact: true }).click();
    expect(mocks.post).toHaveBeenCalledWith("/access-control/effective-access", {
      principal: "ana",
      active_role: "SALES_JAKARTA",
      resource: "RETAIL.sales.orders",
    });
    await expect.element(screen.getByText("Read", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("All rows")).toBeVisible();
    await expect.element(screen.getByText("phone (show as xxxx)")).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: "SALES_JAKARTA can read RETAIL.orders" }))
      .toBeVisible();
    for (const width of [1280, 390]) {
      await page.viewport(width, 900);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    }
    await page.viewport(1280, 720);
  });
});
