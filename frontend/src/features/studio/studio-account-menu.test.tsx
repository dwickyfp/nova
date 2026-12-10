import { describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render as renderElement } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { capabilitiesApi } from "./capabilities-api";
import { StudioAccountMenu } from "./studio-account-menu";
import "@/styles/index.css";

vi.mock("@/components/sign-out-dialog", () => ({ SignOutDialog: () => null }));
vi.mock("@/context/theme-provider", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn() }),
}));

// The menu's Memory row reads the memory summary; the role tests do not need it.
vi.spyOn(capabilitiesApi, "memorySummary").mockResolvedValue({ enabled: true, count: 0 });

function render(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderElement(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

const LONG_ROLE = "LAKESPACE_TASK_DEMO_RUNTIME_ANALYST_WITH_A_VERY_LONG_NAME";

describe("StudioAccountMenu role switcher", () => {
  it("shows the active role in the menu and every role in its submenu", async () => {
    await render(<StudioAccountMenu
      identity={{
        username: "alice",
        roles: ["finance", "marketing", "regional_manager"],
        active_role: "marketing",
        warehouses: [],
        active_warehouse: null,
      }}
      onIdentityChange={() => {}}
    />);

    await page.getByRole("button", { name: /alice/ }).click();
    const roleRow = page.getByRole("menuitem", { name: /^Role/ });
    await expect.element(roleRow).toHaveTextContent("marketing");
    await roleRow.click();
    for (const role of ["finance", "marketing", "regional_manager"]) {
      await expect.element(page.getByRole("menuitem", { name: role, exact: true })).toBeVisible();
    }
    await expect.element(page.getByRole("menuitem", { name: "marketing", exact: true })).toHaveAttribute("aria-current", "true");
    await page.getByRole("textbox", { name: "Search roles" }).fill("fin");
    await expect.element(page.getByRole("menuitem", { name: "finance", exact: true })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "marketing", exact: true })).not.toBeInTheDocument();
  });

  it("keeps long role names inside the menu and exposes the full name", async () => {
    await render(<StudioAccountMenu
      identity={{
        username: "role_owner",
        roles: ["ACCOUNTADMIN", "FINANCE", "MARKETING", "OPS", "SALES", LONG_ROLE],
        active_role: LONG_ROLE,
        warehouses: [],
        active_warehouse: null,
      }}
      onIdentityChange={() => {}}
    />);

    await page.getByRole("button", { name: /role_owner/ }).click();
    const trigger = page.getByRole("menuitem", { name: /^Role/ });
    await expect.element(trigger).toHaveAttribute("title", LONG_ROLE);
    await trigger.click();

    const option = page.getByRole("menuitem", { name: LONG_ROLE, exact: true });
    await expect.element(option).toHaveAttribute("title", LONG_ROLE);

    const labels = [
      [trigger.element(), trigger.element().querySelector<HTMLElement>("span:last-of-type")!],
      [option.element(), option.element().querySelector<HTMLElement>("span")!],
    ] as const;
    for (const [item, label] of labels) {
      const menu = item.closest<HTMLElement>("[role='menu']")!;
      expect(label.textContent).toBe(LONG_ROLE);
      expect(item.getBoundingClientRect().right).toBeLessThanOrEqual(menu.getBoundingClientRect().right);
      expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
      expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
    }
  });
});
