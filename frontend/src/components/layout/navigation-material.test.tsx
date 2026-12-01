import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { LayoutProvider } from "@/context/layout-provider";
import { ThemeProvider } from "@/context/theme-provider";
import { getCookie, setCookie } from "@/lib/cookies";
import { api } from "@/lib/api-client";
import { clearCookies } from "@/test-utils/cookies";
import { useAuthStore } from "@/stores/auth-store";
import {
  Sidebar,
  SidebarContent,
  SidebarInset,
  SidebarMenuButton,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { AppSidebar } from "./app-sidebar";
import { AuthenticatedLayout } from "./authenticated-layout";
import "@/styles/index.css";

function consoleRouter(initialPath = "/workspaces") {
  const root = createRootRoute({
    component: () => (
      <ThemeProvider defaultTheme="light">
        <LayoutProvider>
          <SidebarProvider defaultOpen={getCookie("sidebar_state") !== "false"}>
            <AppSidebar />
            <SidebarInset className="min-w-0 h-svh overflow-hidden md:peer-data-[variant=inset]:h-[calc(100svh-1rem)]">
              <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4">
                <SidebarTrigger />
                Nova workspace
              </header>
              <main className="min-h-0 flex-1 overflow-auto bg-background p-4">
                <h1 className="text-lg font-medium">Workspaces</h1>
                <div className="mt-4 rounded-lg border bg-card p-4">
                  Solid data workspace
                </div>
                {Array.from({ length: 50 }, (_, index) => (
                  <p key={index}>Workspace row {index + 1}</p>
                ))}
              </main>
            </SidebarInset>
          </SidebarProvider>
        </LayoutProvider>
      </ThemeProvider>
    ),
  });
  const paths = [
    "/",
    "/workspaces",
    "/agents",
    "/agents/tools",
    "/agents/$agentId",
    "/settings/profile",
  ] as const;
  const routeTree = root.addChildren(
    paths.map((path) => createRoute({ getParentRoute: () => root, path })),
  );
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
}

function contrastRatio(foreground: string, background: string) {
  const luminance = (color: string) =>
    rgbChannels(color)
      .map((channel) => channel / 255)
      .map((channel) =>
        channel <= 0.04045
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4,
      )
      .reduce(
        (sum, channel, index) =>
          sum + channel * [0.2126, 0.7152, 0.0722][index],
        0,
      );
  const fg = luminance(foreground);
  const bg = luminance(background);
  return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
}

/** Paints a colour on an opaque pixel and reads it back, so any CSS colour
 * syntax (hex, rgb, color-mix) compares by its rendered value. */
function rgbChannels(color: string) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
}

function rendered(color: string) {
  return rgbChannels(color).join(" ");
}

function token(name: string) {
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  expect(value, `${name} is defined`).not.toBe("");
  return value;
}

function expectOpaque(color: string, label: string) {
  expect(color, label).not.toBe("rgba(0, 0, 0, 0)");
  expect(color, label).not.toMatch(/rgba\([^)]*,\s*0?\.\d+\)|\/\s*0?\.\d/);
}

function materialShell() {
  return document.querySelector<HTMLElement>(".sidebar-navigation-material")!;
}

/** LakeSpace shell (RULES.md 5): the sidebar sits on the grey canvas itself.
 * No panel, border, blur, gradient or pseudo-element layer. */
function expectFlatShell() {
  const shell = materialShell();
  const style = getComputedStyle(shell);
  expectOpaque(style.backgroundColor, "sidebar background");
  expect(rendered(style.backgroundColor)).toBe(rendered(token("--sidebar")));
  expect(rendered(token("--sidebar"))).toBe(rendered(token("--background")));
  expect(style.backgroundImage).toBe("none");
  expect(style.backdropFilter).toBe("none");
  for (const pseudo of ["::before", "::after"])
    expect(getComputedStyle(shell, pseudo).content).toBe("none");
  for (const child of Array.from(shell.querySelectorAll("*"))) {
    const childStyle = getComputedStyle(child);
    expect(childStyle.backdropFilter).toBe("none");
    expect(childStyle.filter).toBe("none");
  }
  const wrapper = document.querySelector('[data-slot="sidebar-wrapper"]');
  if (wrapper) {
    expect(getComputedStyle(wrapper).backgroundImage).toBe("none");
    expect(getComputedStyle(wrapper).backdropFilter).toBe("none");
  }
}

function expectFullDesktopPane() {
  const shell = materialShell();
  const inner = shell.querySelector<HTMLElement>(
    '[data-slot="sidebar-inner"]',
  )!;
  const bounds = shell.getBoundingClientRect();
  expect(bounds.top).toBe(0);
  expect(bounds.left).toBe(0);
  expect(bounds.bottom).toBe(window.innerHeight);
  expect(inner.getBoundingClientRect().top).toBeGreaterThanOrEqual(bounds.top);
  const innerStyle = getComputedStyle(inner);
  // The inner column paints nothing: the canvas shows through unbroken.
  expect(innerStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
  expect(innerStyle.borderTopWidth).toBe("0px");
  expect(innerStyle.borderRadius).toBe("0px");
  expect(innerStyle.boxShadow).toBe("none");
  expectFlatShell();
}

function expectSolidContent() {
  const inset = document.querySelector<HTMLElement>(
    '[data-slot="sidebar-inset"]',
  )!;
  const main = inset.querySelector("main")!;
  for (const element of [inset, main, main.querySelector(".bg-card")!]) {
    const style = getComputedStyle(element);
    expectOpaque(style.backgroundColor, "content background");
    expect(style.backgroundImage).toBe("none");
    expect(style.backdropFilter).toBe("none");
    expect(element.closest(".sidebar-navigation-material")).toBeNull();
  }
  // The workspace pane is the canvas; the page paints its own surface.
  expect(rendered(getComputedStyle(inset).backgroundColor)).toBe(
    rendered(token("--background")),
  );
  expect(rendered(getComputedStyle(main.querySelector(".bg-card")!).backgroundColor)).toBe(
    rendered(token("--card")),
  );
}

/** Inset layout: a bounded pane inside the canvas, with the text inside it
 * readable on the pane. */
function expectInsetPane() {
  const inset = document.querySelector('[data-slot="sidebar-inset"]')!;
  const pane = getComputedStyle(inset);
  expect(
    contrastRatio(pane.color, pane.backgroundColor),
  ).toBeGreaterThanOrEqual(4.5);
  const bounds = inset.getBoundingClientRect();
  expect(bounds.top).toBeGreaterThan(0);
  expect(bounds.bottom).toBeLessThan(window.innerHeight);
  expect(bounds.right).toBeLessThan(window.innerWidth);
}

const restoreRules: (() => void)[] = [];

/** Turns on a real media rule (e.g. forced colours or reduced motion) by
 * rewriting its media list, including rules Tailwind nests in a selector.
 * Mocking matchMedia would not change the cascade. */
function enableMediaRules(condition: string) {
  let changed = 0;
  const visit = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSMediaRule && rule.conditionText.includes(condition)) {
        const original = rule.media.mediaText;
        rule.media.mediaText = "all";
        restoreRules.push(() => {
          rule.media.mediaText = original;
        });
        changed += 1;
      }
      if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules)
        visit((rule as CSSGroupingRule).cssRules);
    }
  };
  for (const sheet of Array.from(document.styleSheets)) visit(sheet.cssRules);
  if (!changed) throw new Error(`No ${condition} rule found`);
}

beforeEach(async () => {
  clearCookies(/^(sidebar_state|layout_|vite-ui-theme)/);
  await page.viewport(1280, 800);
  useAuthStore.getState().auth.setUser({
    username: "navigation-test",
    roles: ["ANALYST"],
    activeRole: "ANALYST",
  });
});

afterEach(async () => {
  restoreRules
    .splice(0)
    .reverse()
    .forEach((restore) => restore());
  clearCookies(/^(sidebar_state|layout_|vite-ui-theme)/);
  document.documentElement.classList.remove("light", "dark");
  useAuthStore.getState().auth.setUser(null);
  await page.viewport(1280, 800);
});

describe("LakeSpace navigation shell", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`keeps the canvas flat and the white active pill through collapse in ${theme}`, async () => {
      setCookie("vite-ui-theme", theme);
      const screen = await render(<RouterProvider router={consoleRouter()} />);
      await expect
        .element(screen.getByRole("link", { name: "Workspaces", exact: true }))
        .toBeVisible();
      const shell = materialShell();
      expectFullDesktopPane();
      expectSolidContent();
      expectInsetPane();
      const selected = screen.getByRole("link", {
        name: "Workspaces",
        exact: true,
      });
      const home = screen.getByRole("link", { name: "Home", exact: true });
      const active = getComputedStyle(selected.element());
      // Active: the solid surface pill with a soft shadow, medium weight, a
      // Lake icon and primary text (RULES.md 5).
      expect(rendered(active.backgroundColor)).toBe(
        rendered(token("--sidebar-active")),
      );
      expectOpaque(active.backgroundColor, "active pill");
      if (theme === "light") expect(active.boxShadow).not.toBe("none");
      expect(active.fontWeight).toBe("500");
      expect(rendered(active.color)).toBe(rendered(token("--foreground")));
      const icon = selected.element().querySelector("svg")!;
      expect(rendered(getComputedStyle(icon).color)).toBe(
        rendered(token("--brand")),
      );
      // Inactive items: secondary text on the canvas, medium-free weight.
      const idle = getComputedStyle(home.element());
      expect(idle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(idle.fontWeight).toBe("400");
      const canvas = getComputedStyle(shell).backgroundColor;
      const hover = token("--sidebar-accent");
      for (const background of [canvas, hover, active.backgroundColor]) {
        expect(contrastRatio(active.color, background)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(idle.color, background)).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(token("--muted-foreground"), background),
        ).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(token("--ring"), background)).toBeGreaterThanOrEqual(3);
      }
      await page.screenshot({
        path: `../../../coverage/navigation/console-${theme}-expanded.png`,
      });
      home.element().focus();
      await userEvent.keyboard("{Tab}{Shift>}{Tab}{/Shift}");
      await expect.element(home).toHaveFocus();
      // Focus (RULES.md 9): a 2px Lake outline with a 2px offset.
      const focused = getComputedStyle(home.element());
      expect(focused.outlineStyle).toBe("solid");
      expect(focused.outlineWidth).toBe("2px");
      expect(focused.outlineOffset).toBe("2px");
      expect(rendered(focused.outlineColor)).toBe(rendered(token("--ring")));
      await userEvent.hover(home);
      expect(rendered(getComputedStyle(home.element()).backgroundColor)).toBe(
        rendered(hover),
      );
      expect(getComputedStyle(home.element()).backgroundColor).not.toBe(
        active.backgroundColor,
      );
      await userEvent.keyboard("{Tab}");
      await screen
        .getByRole("banner")
        .getByRole("button", { name: "Toggle Sidebar", exact: true })
        .click();
      await expect.poll(() => getCookie("sidebar_state")).toBe("false");
      await expect
        .poll(
          () =>
            shell
              .querySelector('[data-slot="sidebar-inner"]')!
              .getBoundingClientRect().width,
        )
        .toBeLessThan(64);
      expectFullDesktopPane();
      expectInsetPane();
      await page.screenshot({
        path: `../../../coverage/navigation/console-${theme}-collapsed.png`,
      });
      await userEvent.hover(selected);
      await expect
        .element(screen.getByRole("tooltip", { name: "Workspaces" }))
        .toBeVisible();
      await userEvent.unhover(selected);
      await screen
        .getByRole("banner")
        .getByRole("button", { name: "Toggle Sidebar", exact: true })
        .click();
      await expect
        .poll(() => shell.getBoundingClientRect().width)
        .toBeGreaterThan(200);
      await screen
        .getByRole("button", { name: "AI & ML", exact: true })
        .click();
      await screen.getByRole("link", { name: "Agent", exact: true }).click();
      await expect
        .element(screen.getByRole("link", { name: "Agent", exact: true }))
        .toHaveAttribute("data-active", "true");
      await page.screenshot({
        path: `../../../coverage/navigation/console-${theme}.png`,
      });
      expectSolidContent();
      const main = screen.getByRole("main").element();
      const header = screen.getByText("Nova workspace").element();
      const headerTop = header.getBoundingClientRect().top;
      main.scrollTop = 200;
      expect(main.scrollTop).toBe(200);
      expect(header.getBoundingClientRect().top).toBe(headerTop);
    });
  }

  it("selects only the most specific AI & ML item for nested paths", async () => {
    const tools = await render(
      <RouterProvider router={consoleRouter("/agents/tools")} />,
    );
    await expect
      .element(tools.getByRole("link", { name: "Tools", exact: true }))
      .toHaveAttribute("data-active", "true");
    await expect
      .element(tools.getByRole("link", { name: "Agent", exact: true }))
      .toHaveAttribute("data-active", "false");
    expect(
      tools
        .getByRole("link", { name: "Agent", exact: true })
        .element()
        .hasAttribute("aria-current"),
    ).toBe(false);
    await tools.unmount();

    const detail = await render(
      <RouterProvider router={consoleRouter("/agents/revenue-analyst")} />,
    );
    await expect
      .element(detail.getByRole("link", { name: "Agent", exact: true }))
      .toHaveAttribute("data-active", "true");
  });

  it("restores persisted icon mode and keeps collapsed menus solid", async () => {
    setCookie("sidebar_state", "false");
    const screen = await render(<RouterProvider router={consoleRouter()} />);
    await expect
      .element(screen.getByRole("button", { name: "AI & ML", exact: true }))
      .toBeVisible();
    await screen.getByRole("button", { name: "AI & ML", exact: true }).click();
    const menu = screen.getByRole("menu").element();
    expect(getComputedStyle(menu).backdropFilter).toBe("none");
    expectOpaque(getComputedStyle(menu).backgroundColor, "collapsed menu");
    expect(menu.closest(".sidebar-navigation-material")).toBeNull();
    await screen.getByRole("menuitem", { name: "Agent", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "AI & ML", exact: true }))
      .toHaveAttribute("data-active", "true");
  });

  it("switches appearance through the account menu and repaints the canvas", async () => {
    const screen = await render(<RouterProvider router={consoleRouter()} />);
    await expect
      .element(screen.getByText("navigation-test").first())
      .toBeVisible();
    const before = getComputedStyle(materialShell()).backgroundColor;
    await screen.getByRole("button", { name: /navigation-test/ }).click();
    await screen.getByRole("menuitem", { name: "Appearance" }).click();
    await page.getByRole("menuitem", { name: /^dark$/i }).click();
    await expect
      .poll(() => document.documentElement.classList.contains("dark"))
      .toBe(true);
    expect(getComputedStyle(materialShell()).backgroundColor).not.toBe(before);
    expectFlatShell();
    expectInsetPane();
    expectSolidContent();
  });

  it.each(
    ["light", "dark"].flatMap((theme) =>
      [320, 600].map((width) => ({ theme, width })),
    ),
  )(
    "opens a solid mobile Sheet and closes on navigation in $theme at $width px",
    async ({ theme, width }) => {
      await page.viewport(width, 800);
      setCookie("vite-ui-theme", theme);
      const router = consoleRouter();
      const screen = await render(<RouterProvider router={router} />);
      await screen
        .getByRole("banner")
        .getByRole("button", { name: "Toggle Sidebar", exact: true })
        .click();
      await expect.element(screen.getByRole("dialog")).toBeVisible();
      const shell = materialShell();
      expect(shell.dataset.mobile).toBe("true");
      expectFlatShell();
      await Promise.all(shell.getAnimations().map((animation) => animation.finished));
      await expect
        .poll(() => Math.round(shell.getBoundingClientRect().left))
        .toBe(0);
      await page.screenshot({
        path: `../../../coverage/navigation/console-mobile-${theme}-${width}.png`,
      });
      screen.getByRole("dialog").element().focus();
      await userEvent.keyboard("{Escape}");
      await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
      await screen
        .getByRole("banner")
        .getByRole("button", { name: "Toggle Sidebar", exact: true })
        .click();
      await screen.getByRole("link", { name: "Home", exact: true }).click();
      await expect.poll(() => router.state.location.pathname).toBe("/");
      await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
      expectSolidContent();
      expect(
        getComputedStyle(
          document.querySelector('[data-slot="sidebar-wrapper"]')!,
        ).backgroundImage,
      ).toBe("none");
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    },
  );

  it.each(["inset", "floating", "sidebar"] as const)(
    "retains %s layout at intermediate width",
    async (variant) => {
      await page.viewport(900, 700);
      setCookie("layout_variant", variant);
      const screen = await render(<RouterProvider router={consoleRouter()} />);
      await expect
        .element(screen.getByRole("link", { name: "Workspaces", exact: true }))
        .toBeVisible();
      const inset = document.querySelector('[data-slot="sidebar-inset"]')!;
      expect(inset.getBoundingClientRect().left).toBeGreaterThanOrEqual(
        materialShell().getBoundingClientRect().right,
      );
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(900);
      expectFullDesktopPane();
      expectSolidContent();
      if (variant === "inset") expectInsetPane();
    },
  );

  it("shows the active item as a system highlight in forced colours", async () => {
    const screen = await render(<RouterProvider router={consoleRouter()} />);
    await expect
      .element(screen.getByRole("link", { name: "Workspaces", exact: true }))
      .toBeVisible();
    const selected = screen
      .getByRole("link", { name: "Workspaces", exact: true })
      .element();
    const before = getComputedStyle(selected).backgroundColor;
    enableMediaRules("forced-colors");
    const style = getComputedStyle(selected);
    expect(style.forcedColorAdjust).toBe("none");
    expect(style.backgroundColor).not.toBe(before);
    expect(contrastRatio(style.color, style.backgroundColor)).toBeGreaterThanOrEqual(4.5);
  });

  it("does not animate the sidebar width when motion is reduced", async () => {
    enableMediaRules("prefers-reduced-motion");
    const screen = await render(<RouterProvider router={consoleRouter()} />);
    await expect
      .element(screen.getByRole("link", { name: "Workspaces", exact: true }))
      .toBeVisible();
    for (const slot of ["sidebar-gap", "sidebar-container"])
      expect(
        getComputedStyle(document.querySelector(`[data-slot="${slot}"]`)!)
          .transitionProperty,
        slot,
      ).toBe("none");
  });

  it("keeps the primitive solid by default and supports a non-collapsible navigation shell", async () => {
    const screen = await render(
      <SidebarProvider>
        <Sidebar collapsible="none">
          <SidebarContent>Solid navigation</SidebarContent>
        </Sidebar>
        <Sidebar material="navigation" collapsible="none">
          <SidebarMenuButton>Navigation material</SidebarMenuButton>
        </Sidebar>
      </SidebarProvider>,
    );
    expect(
      screen
        .getByText("Solid navigation")
        .element()
        .closest(".sidebar-navigation-material"),
    ).toBeNull();
    expect(
      document.querySelectorAll(".sidebar-navigation-material"),
    ).toHaveLength(1);
    expectFlatShell();
  });

  it("retains the opaque provider for a solid inset sidebar", async () => {
    await render(
      <SidebarProvider>
        <Sidebar variant="inset">
          <SidebarContent>Solid navigation</SidebarContent>
        </Sidebar>
        <SidebarInset>Solid workspace</SidebarInset>
      </SidebarProvider>,
    );
    const wrapper = document.querySelector('[data-slot="sidebar-wrapper"]')!;
    const inset = document.querySelector('[data-slot="sidebar-inset"]')!;
    expect(getComputedStyle(wrapper).backgroundImage).toBe("none");
    expect(getComputedStyle(wrapper).backgroundColor).toBe(
      getComputedStyle(inset).backgroundColor,
    );
  });

  it.each(["light", "dark"] as const)(
    "keeps the canvas flat and the workspace bounded with the assistant open in %s",
    async (theme) => {
      setCookie("vite-ui-theme", theme);
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      vi.spyOn(api, "get").mockImplementation(async (path) => {
        if (path === "/workspaces/tree")
          return {
            root_name: "workspace",
            entries: [],
            open_tabs: [],
            active_tab: null,
            sidebar_collapsed: false,
            assistant_collapsed: true,
            defaults: { database: null, schema: null, role: "ANALYST" },
          };
        if (path.startsWith("/assistant/threads"))
          return { threads: [], count: 0 };
        throw new Error(`Unexpected navigation test request: ${path}`);
      });
      const root = createRootRoute({
        component: () => (
          <QueryClientProvider client={client}>
            <ThemeProvider defaultTheme={theme}>
              <AuthenticatedLayout>
                <div
                  data-layout="fixed"
                  className="flex min-h-0 flex-1 flex-col overflow-hidden"
                >
                  <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4">
                    <SidebarTrigger />
                    Nova workspace
                  </header>
                  <main className="min-h-0 flex-1 overflow-auto bg-background p-4">
                    <h1 className="text-lg font-medium">Workspaces</h1>
                    <div className="rounded-lg border bg-card p-4">
                      Solid data workspace
                    </div>
                    {Array.from({ length: 100 }, (_, index) => (
                      <p key={index}>Workspace row {index + 1}</p>
                    ))}
                  </main>
                </div>
              </AuthenticatedLayout>
            </ThemeProvider>
          </QueryClientProvider>
        ),
      });
      const router = createRouter({
        routeTree: root,
        history: createMemoryHistory(),
      });
      const screen = await render(<RouterProvider router={router} />);
      try {
        await screen.getByRole("button", { name: "Ask Neva" }).click();
        await expect
          .element(screen.getByRole("button", { name: "Close assistant" }))
          .toBeVisible();
        expectFlatShell();
        expectInsetPane();
        expectSolidContent();
        const panel = document.querySelector("#assistant-panel")!;
        await expect
          .poll(() =>
            Math.round(panel.parentElement!.getBoundingClientRect().width),
          )
          .toBe(Math.round(panel.getBoundingClientRect().width));
        expect(panel.getBoundingClientRect().right).toBeLessThanOrEqual(
          document
            .querySelector('[data-slot="sidebar-inset"]')!
            .getBoundingClientRect().right,
        );
        expect(getComputedStyle(panel).backgroundColor).toBe(
          getComputedStyle(
            document.querySelector('[data-slot="sidebar-inset"]')!,
          ).backgroundColor,
        );
        expect(getComputedStyle(panel).backdropFilter).toBe("none");
        expect(panel.closest(".sidebar-navigation-material")).toBeNull();
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
          window.innerWidth,
        );
        expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(
          window.innerHeight,
        );
        const main = screen.getByRole("main").element();
        main.scrollTop = 200;
        expect(main.scrollTop).toBe(200);
        const headerTop = screen
          .getByRole("banner")
          .element()
          .getBoundingClientRect().top;
        main.scrollTop = 300;
        expect(
          screen.getByRole("banner").element().getBoundingClientRect().top,
        ).toBe(headerTop);
        main.scrollTop = 0;
        await userEvent.hover(
          screen.getByRole("heading", { name: "Workspaces", exact: true }),
        );
        await page.screenshot({
          path: `../../../coverage/navigation/console-${theme}-assistant.png`,
        });
      } finally {
        await screen.unmount();
        client.clear();
        vi.restoreAllMocks();
      }
    },
  );
});
