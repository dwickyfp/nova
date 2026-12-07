import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cdp, page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { ThemeProvider } from "@/context/theme-provider";
import { setCookie } from "@/lib/cookies";
import { api } from "@/lib/api-client";
import { clearCookies } from "@/test-utils/cookies";
import { useAuthStore } from "@/stores/auth-store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthenticatedLayout } from "./authenticated-layout";
import "@/styles/index.css";

/** A fixed-layout page with more rows than the surface can show. */
function Page() {
  return (
    <main data-layout="fixed" className="flex min-h-0 flex-1 flex-col overflow-auto p-4">
      <h1>Workspaces</h1>
      {Array.from({ length: 80 }, (_, index) => (
        <p key={index}>Workspace row {index + 1}</p>
      ))}
    </main>
  );
}

function shell(initialPath = "/workspaces", theme: "light" | "dark" = "light") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <ThemeProvider defaultTheme={theme}>
          <TooltipProvider>
            <AuthenticatedLayout>
              <Page />
            </AuthenticatedLayout>
          </TooltipProvider>
        </ThemeProvider>
      </QueryClientProvider>
    ),
  });
  const paths = ["/", "/workspaces", "/agents", "/agents/tools", "/agents/$agentId", "/users", "/settings/profile", "/monitoring", "/database-explorer"];
  const router = createRouter({
    routeTree: root.addChildren(paths.map((path) => createRoute({ getParentRoute: () => root, path }))),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  return { router, client };
}

const box = (el: Element) => el.getBoundingClientRect();
const sidebarNav = () => document.querySelector<HTMLElement>('nav[aria-label="Main"]')!;
const surface = () => document.querySelector<HTMLElement>('[data-slot="content-surface"]')!;

beforeEach(async () => {
  clearCookies();
  await page.viewport(1440, 900);
  useAuthStore.setState((state) => ({
    ...state,
    auth: {
      ...state.auth,
      accessToken: "test-token",
      // Governance and Admin need an administration role (S4).
      user: { username: "dwicky", roles: ["ACCOUNTADMIN", "ANALYST"], activeRole: "ACCOUNTADMIN" },
    },
  }));
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    if (path.startsWith("/assistant/threads")) return { threads: [], count: 0 };
    throw new Error(`Unexpected shell test request: ${path}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearCookies();
  document.documentElement.classList.remove("dark", "light");
});

describe("LakeSpace app shell (SPEC shell, RULES §9)", () => {
  it.each(["light", "dark"] as const)(
    "lays out the 212 px sidebar, 44 px top bar and one surface on the canvas in %s",
    async (theme) => {
      setCookie("vite-ui-theme", theme);
      const { router } = shell("/workspaces", theme);
      const screen = await render(<RouterProvider router={router} />);
      await expect.element(screen.getByRole("link", { name: "Workspaces", exact: true })).toBeVisible();

      const nav = box(sidebarNav());
      expect([nav.x, nav.y, nav.width, nav.height]).toEqual([8, 8, 212, 884]);
      const header = box(screen.getByRole("banner").element());
      expect([header.x, header.y, header.height]).toEqual([228, 8, 44]);
      const s = box(surface());
      expect([s.x, s.y, s.width, s.height]).toEqual([228, 52, 1204, 840]);

      // The sidebar sits on the canvas: no panel, border, blur or gradient.
      const canvas = getComputedStyle(document.querySelector('[data-slot="sidebar-inset"]')!).backgroundColor;
      for (let el: HTMLElement | null = sidebarNav(); el && el !== document.body; el = el.parentElement) {
        const style = getComputedStyle(el);
        expect(style.backgroundImage).toBe("none");
        expect(style.backdropFilter).toBe("none");
        if (style.backgroundColor !== "rgba(0, 0, 0, 0)") expect(style.backgroundColor).toBe(canvas);
      }
      expect(getComputedStyle(surface()).backgroundColor).not.toBe(canvas);
      expect(getComputedStyle(surface()).borderRadius).toBe("12px");
      expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(window.innerHeight);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    },
  );

  it("marks only the current page as a white pill with a lake icon", async () => {
    const { router } = shell("/agents/tools");
    const screen = await render(<RouterProvider router={router} />);
    const tools = screen.getByRole("link", { name: "Tools", exact: true }).element();
    await expect.element(tools).toBeVisible();
    expect(tools.getAttribute("aria-current")).toBe("page");
    expect(box(tools).height).toBe(26);
    const agents = screen.getByRole("link", { name: "Agents", exact: true }).element();
    expect(agents.getAttribute("aria-current")).toBeNull();
    const surfaceColor = getComputedStyle(surface()).backgroundColor;
    await expect.poll(() => getComputedStyle(tools).backgroundColor).toBe(surfaceColor);
    const lake = getComputedStyle(document.documentElement).getPropertyValue("--accent-lake").trim();
    const probe = document.createElement("span");
    probe.style.color = lake;
    document.body.append(probe);
    expect(getComputedStyle(tools.querySelector("svg")!).color).toBe(getComputedStyle(probe).color);
    probe.remove();
    // A detail page keeps its section item selected.
    await router.navigate({ to: "/agents/$agentId", params: { agentId: "a1" } });
    await expect.poll(() => agents.getAttribute("aria-current")).toBe("page");
  });

  it("opens Develop, AI and the current section; others show only their label", async () => {
    const { router } = shell("/users");
    const screen = await render(<RouterProvider router={router} />);
    await expect.element(screen.getByRole("link", { name: "Users", exact: true })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Workspaces", exact: true })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Agents", exact: true })).toBeVisible();
    expect(screen.getByRole("link", { name: "Entities", exact: true }).query()).toBeNull();
    await screen.getByRole("button", { name: "Machine learning" }).click();
    await expect.element(screen.getByRole("link", { name: "Entities", exact: true })).toBeVisible();
  });

  it("shows the breadcrumb for the current page", async () => {
    const { router } = shell("/agents/tools");
    const screen = await render(<RouterProvider router={router} />);
    const crumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    await expect.element(crumb).toHaveTextContent("AITools");
  });

  it("collapses to a 44 px rail with section flyouts, and expands again", async () => {
    const { router } = shell("/agents/tools");
    const screen = await render(<RouterProvider router={router} />);
    await screen.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect.element(screen.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
    await expect.poll(() => box(sidebarNav()).width).toBe(44);
    const ai = screen.getByRole("button", { name: "AI", exact: true });
    expect(ai.element().getAttribute("data-active")).toBe("true");
    await ai.click();
    const tools = screen.getByRole("menuitem", { name: "Tools" });
    await expect.element(tools).toBeVisible();
    expect(tools.element().getAttribute("aria-current")).toBe("page");
    await userEvent.keyboard("{Escape}");
    await screen.getByRole("button", { name: "Expand sidebar" }).click();
    await expect.element(screen.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
  });

  it("switches appearance from the account menu", async () => {
    const { router } = shell();
    const screen = await render(<RouterProvider router={router} />);
    await screen.getByRole("button", { name: /dwicky/ }).click();
    await screen.getByRole("menuitem", { name: "Appearance" }).click();
    await screen.getByRole("menuitem", { name: "Dark" }).click();
    await expect.poll(() => document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("lists the user's roles with a check on the active one in the top bar", async () => {
    const { router } = shell();
    const screen = await render(<RouterProvider router={router} />);
    await screen.getByRole("button", { name: "Active role ACCOUNTADMIN. Switch role" }).click();
    await expect.element(screen.getByRole("menuitem", { name: /ANALYST/ })).toBeVisible();
    await expect.element(screen.getByLabelText("Active role", { exact: true })).toBeVisible();
    await screen.getByRole("textbox", { name: "Find a role" }).fill("ANALY");
    expect(screen.getByRole("menuitem", { name: /ACCOUNTADMIN/ }).query()).toBeNull();
  });

  it("opens Astro inside the surface and keeps the page bounded", async () => {
    await page.viewport(1440, 900);
    const { router } = shell();
    const screen = await render(<RouterProvider router={router} />);
    const astro = screen.getByRole("button", { name: "Ask Astro" });
    await astro.click();
    await expect.element(astro).toHaveAttribute("aria-expanded", "true");
    const panel = document.querySelector("#assistant-panel")!;
    await expect.poll(() => box(panel).width).toBeGreaterThan(0);
    await expect.poll(() => box(panel).right).toBeLessThanOrEqual(box(surface()).right);
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(window.innerHeight);
    const main = screen.getByRole("main").element();
    main.scrollTop = 200;
    expect(main.scrollTop).toBe(200);
  });

  it.each([320, 600])("opens the Menu page at %i px and closes it on navigation (P12)", async (width) => {
    await page.viewport(width, 800);
    const { router } = shell();
    const screen = await render(<RouterProvider router={router} />);
    await screen.getByRole("button", { name: "Open menu" }).click();
    const menu = screen.getByRole("navigation", { name: "Menu" });
    await expect.element(menu).toBeVisible();
    await expect.element(menu.getByRole("heading", { name: "More sections" })).toBeVisible();
    await menu.getByRole("link", { name: "Workspaces", exact: true }).click();
    await expect.poll(() => router.state.location.pathname).toBe("/workspaces");
    await expect.element(screen.getByRole("navigation", { name: "Menu" })).not.toBeInTheDocument();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    expect(box(screen.getByRole("button", { name: "Open menu" }).element()).width).toBeGreaterThanOrEqual(44);
  });

  it("shows the Compact tab bar with 44 px targets and keeps the page above it", async () => {
    await page.viewport(390, 844);
    const { router } = shell("/workspaces");
    const screen = await render(<RouterProvider router={router} />);
    const tabs = screen.getByRole("navigation", { name: "Main tabs" });
    await expect.element(tabs).toBeVisible();
    const bar = box(tabs.element());
    expect(bar.height).toBe(56);
    expect(bar.bottom).toBe(844);
    for (const name of ["Home", "Data", "Monitor"]) {
      const tab = tabs.getByRole("link", { name });
      const r = box(tab.element());
      expect(r.width).toBeGreaterThanOrEqual(44);
      expect(r.height).toBeGreaterThanOrEqual(44);
    }
    await expect.element(tabs.getByRole("link", { name: "Data" })).toHaveAttribute("aria-current", "page");
    expect(box(surface()).bottom).toBeLessThanOrEqual(bar.top);
    await tabs.getByRole("link", { name: "Monitor" }).click();
    await expect.poll(() => router.state.location.pathname).toBe("/monitoring");
  });

  it("hides the tab bar from 640 px and shows a labelled 76 px rail on Medium", async () => {
    await page.viewport(820, 1180);
    const { router } = shell("/workspaces");
    const screen = await render(<RouterProvider router={router} />);
    expect(box(document.querySelector('[data-slot="bottom-tab-bar"]')!).height).toBe(0);
    await expect.poll(() => box(sidebarNav()).width).toBe(76);
    await expect.element(screen.getByRole("link", { name: "Home", exact: true })).toHaveTextContent("Home");
    expect(screen.getByRole("button", { name: "Expand sidebar" }).query()).toBeNull();
  });

  it("follows the T3 rail on Medium: eight destinations, every page one menu away", async () => {
    await page.viewport(820, 1180);
    const { router } = shell("/workspaces");
    const screen = await render(<RouterProvider router={router} />);
    await expect.poll(() => box(sidebarNav()).width).toBe(76);
    const labels = [...sidebarNav().querySelectorAll<HTMLElement>("a, button")]
      .map((item) => item.textContent?.trim())
      .filter(Boolean);
    expect(labels.slice(0, 8)).toEqual([
      "Home", "Workspaces", "Explorer", "Agents", "Semantics", "Monitor", "Govern", "Admin",
    ]);
    await expect.element(screen.getByRole("link", { name: "Workspaces", exact: true })).toHaveAttribute("aria-current", "page");
    await screen.getByRole("button", { name: "Agents", exact: true }).click();
    await expect.element(screen.getByRole("menuitem", { name: "Studio (opens in a new tab)" })).toBeInTheDocument();
    await expect.element(screen.getByRole("menuitem", { name: "AI Search" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await screen.getByRole("button", { name: "Explorer", exact: true }).click();
    await screen.getByRole("menuitem", { name: "Connections" }).click();
    await expect.poll(() => router.state.location.pathname).toBe("/connections");
  });

  it("collapses to the 44 px rail on Expanded and restores the sidebar on Wide", async () => {
    await page.viewport(1100, 800);
    const { router } = shell("/workspaces");
    await render(<RouterProvider router={router} />);
    await expect.poll(() => box(sidebarNav()).width).toBe(44);
    await page.viewport(1440, 900);
    await expect.poll(() => box(sidebarNav()).width).toBe(212);
  });
});

describe("Sidebar groups: tree guide and open/close motion", () => {
  // The Playwright provider's CDP session; its typing lives in that provider's package.
  const session = () => cdp() as unknown as { send(method: string, params?: object): Promise<unknown> };
  const motion = (value: "reduce" | "no-preference") =>
    session().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
  afterEach(async () => {
    await motion("no-preference");
  });

  const groupOf = (href: string) =>
    sidebarNav().querySelector(`a[href="${href}"]`)?.closest<HTMLElement>('[data-slot="collapsible"]') ?? null;
  const resolve = (cssColor: string) => {
    const probe = document.createElement("span");
    probe.style.color = cssColor;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  };

  it.each(["light", "dark"] as const)(
    "draws a 1 px border-strong guide under the group label, spanning the child list, in %s",
    async (theme) => {
      setCookie("vite-ui-theme", theme);
      const { router } = shell("/workspaces", theme);
      const screen = await render(<RouterProvider router={router} />);
      await expect.element(screen.getByRole("link", { name: "Workspaces", exact: true })).toBeVisible();
      const develop = groupOf("/workspaces")!;
      const list = develop.querySelector<HTMLElement>('[data-slot="nav-group-items"]')!;
      const guide = getComputedStyle(list, "::before");
      expect(guide.content).not.toBe("none");
      expect(guide.width).toBe("1px");
      expect(guide.position).toBe("absolute");
      // The guide spans every child row.
      expect(parseFloat(guide.height)).toBe(box(list).height);
      const items = list.querySelectorAll("a");
      expect(box(items[0]).top).toBe(box(list).top);
      expect(box(items[items.length - 1]).bottom).toBe(box(list).bottom);
      // It is the subtle border token in both themes, not a hard-coded colour.
      const strong = getComputedStyle(document.documentElement).getPropertyValue("--border-strong").trim();
      expect(guide.backgroundColor).toBe(resolve(strong));
      // It sits under the start of the group label, and the child rows indent past it.
      const label = develop.querySelector("button span")!;
      expect(box(list).left).toBe(box(label).left);
      expect(box(items[0]).left).toBe(box(list).left + 10);
      // Rows keep the SPEC 26 px height.
      expect(box(items[0]).height).toBe(26);
    },
  );

  it("eases the group open and closed over 180 ms and turns the chevron with it", async () => {
    const { router } = shell("/workspaces");
    const screen = await render(<RouterProvider router={router} />);
    const trigger = screen.getByRole("button", { name: "Machine learning" });
    await expect.element(trigger).toBeVisible();
    const chevron = trigger.element().querySelector<SVGElement>('[data-slot="nav-group-chevron"]')!;
    expect(getComputedStyle(chevron).transitionDuration).toBe("0.18s");
    expect(getComputedStyle(chevron).transitionTimingFunction).toBe("ease-out");
    expect(getComputedStyle(chevron).transitionProperty).toBe("rotate");
    expect(getComputedStyle(chevron).rotate).toBe("none");

    await trigger.click();
    const content = document.getElementById(trigger.element().getAttribute("aria-controls")!)!;
    expect(content.getAttribute("data-state")).toBe("open");
    const opening = getComputedStyle(content);
    expect(opening.animationName).toBe("lakespace-nav-group-open");
    expect(opening.animationDuration).toBe("0.18s");
    expect(opening.animationTimingFunction).toBe("ease-out");
    expect(opening.overflow).toBe("hidden");
    // A quarter turn, so the chevron points down at the open list.
    await expect.poll(() => getComputedStyle(chevron).rotate).toBe("90deg");
    await expect.poll(() => box(content).height).toBeGreaterThan(80);
    await expect.element(screen.getByRole("link", { name: "Entities", exact: true })).toBeVisible();

    // Click in-page and hold the close animation, so a slow runner cannot
    // finish 180 ms before the assertions read it.
    (trigger.element() as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const closing = content.getAnimations();
    closing.forEach((animation) => animation.pause());
    // The closing list stays drawn while it animates, then hides.
    expect(content.getAttribute("data-state")).toBe("closed");
    expect(closing.map((animation) => (animation as CSSAnimation).animationName)).toEqual(["lakespace-nav-group-close"]);
    expect(content.hidden).toBe(false);
    expect(content.querySelector('a[href="/entities"]')).not.toBeNull();
    closing.forEach((animation) => animation.play());
    await expect.poll(() => content.hidden).toBe(true);
    expect(screen.getByRole("link", { name: "Entities", exact: true }).query()).toBeNull();
    await expect.poll(() => getComputedStyle(chevron).rotate).toBe("none");
  });

  it("opens and closes at once with reduced motion", async () => {
    await motion("reduce");
    const { router } = shell("/workspaces");
    const screen = await render(<RouterProvider router={router} />);
    const trigger = screen.getByRole("button", { name: "Machine learning" });
    await trigger.click();
    const content = document.getElementById(trigger.element().getAttribute("aria-controls")!)!;
    expect(getComputedStyle(content).animationName).toBe("none");
    const chevron = trigger.element().querySelector<SVGElement>('[data-slot="nav-group-chevron"]')!;
    expect(parseFloat(getComputedStyle(chevron).transitionDuration)).toBe(0);
    await trigger.click();
    // Nothing animates, so the list hides without waiting.
    await expect.poll(() => content.hidden, { timeout: 100, interval: 10 }).toBe(true);
    expect(content.querySelector('a[href="/entities"]')).toBeNull();
  });

  it("leaves the collapsed rail without guides or group content", async () => {
    const { router } = shell("/agents/tools");
    const screen = await render(<RouterProvider router={router} />);
    await screen.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect.poll(() => box(sidebarNav()).width).toBe(44);
    expect(sidebarNav().querySelector('[data-slot="nav-group-items"]')).toBeNull();
    expect(sidebarNav().querySelector(".lakespace-nav-group")).toBeNull();
  });
});
