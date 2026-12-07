import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";
import { page } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/styles/index.css";
import { api } from "@/lib/api-client";
import { StudioTabBar } from "./studio-phone-shell";

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
});

const identity = { username: "dwicky", roles: ["ANALYST", "FINANCE"], active_role: "ANALYST", warehouses: [], active_warehouse: null };

it("draws the LakeStudio tabs at 56 px and opens the More page (M7, M24)", async () => {
  await page.viewport(390, 766);
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    if (path === "/studio/artifacts") return { artifacts: [{ kind: "sheet" }, { kind: "doc" }, { kind: "slides" }] };
    if (path === "/agents/studio/memories/summary") return { count: 12, enabled: true };
    if (path === "/auth/profile") return { username: "dwicky", first_name: "Dwicky", last_name: "Fadli" };
    throw new Error(`unexpected ${path}`);
  });
  const onView = vi.fn();
  const onMemory = vi.fn();
  const screen = await render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <div className="flex h-dvh flex-col justify-end">
        <StudioTabBar view="news" onView={onView} onMemory={onMemory} identity={identity} />
      </div>
    </QueryClientProvider>,
  );
  const bar = screen.getByRole("navigation", { name: "LakeStudio tabs" });
  expect(bar.element().getBoundingClientRect().height).toBe(57);
  await expect.element(screen.getByRole("button", { name: "News" })).toHaveAttribute("aria-current", "page");
  for (const tab of ["Chat", "News", "Dashboards", "Files", "More"])
    expect(screen.getByRole("button", { name: tab }).element().getBoundingClientRect().height).toBe(52);
  await screen.getByRole("button", { name: "Files" }).click();
  expect(onView).toHaveBeenLastCalledWith("files");

  await screen.getByRole("button", { name: "More" }).click();
  await expect.element(screen.getByRole("heading", { name: "More" })).toBeVisible();
  await expect.element(screen.getByText("3 sheets, slides and docs")).toBeVisible();
  await expect.element(screen.getByText("12 saved")).toBeVisible();
  await expect.element(screen.getByText("Dwicky F.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Role ANALYST. Switch role" })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /Back to LakeSpace/ })).toHaveAttribute("href", "/");
  await screen.getByRole("button", { name: /Memory/ }).click();
  expect(onMemory).toHaveBeenCalled();
  await expect.element(screen.getByRole("heading", { name: "More" })).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "More" }).click();
  await screen.getByRole("button", { name: /Capabilities/ }).click();
  expect(onView).toHaveBeenLastCalledWith("capabilities");
});

it("reopens the More page when a page pushed from it goes back (M17)", async () => {
  await page.viewport(390, 766);
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    if (path === "/studio/artifacts") return { artifacts: [] };
    if (path === "/agents/studio/memories/summary") return { count: 0, enabled: true };
    if (path === "/auth/profile") return { username: "dwicky" };
    throw new Error(`unexpected ${path}`);
  });
  const { openPhoneMore } = await import("./studio-phone-shell");
  const screen = await render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <div className="flex h-dvh flex-col justify-end">
        <StudioTabBar view="artifacts" onView={vi.fn()} identity={identity} />
      </div>
    </QueryClientProvider>,
  );
  await expect.element(screen.getByRole("heading", { name: "More" })).not.toBeInTheDocument();
  openPhoneMore();
  await expect.element(screen.getByRole("heading", { name: "More" })).toBeVisible();
});
