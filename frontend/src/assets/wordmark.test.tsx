import { beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { StudioSidebar } from "@/features/studio/studio-sidebar";
import { Wordmark } from "./wordmark";
import "@/styles/index.css";

function consoleSidebar(open: boolean) {
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <SidebarProvider defaultOpen={open}>
          <AppSidebar />
        </SidebarProvider>
      </TooltipProvider>
    ),
  });
  return createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

function studioSidebar(open: boolean) {
  return (
    <TooltipProvider>
      <StudioSidebar
        view="chat"
        onView={() => {}}
        threads={[]}
        activeThreadId={null}
        onOpenThread={() => {}}
        onNewChat={() => {}}
        open={open}
        onToggle={() => {}}
      />
    </TooltipProvider>
  );
}

describe("Wordmark", () => {
  it("shows the mark and the product name", async () => {
    const screen = await render(<Wordmark name="LakeStudio" />);
    expect(screen.container.querySelectorAll("svg")).toHaveLength(1);
    await expect.element(screen.getByText("LakeStudio")).toBeVisible();
  });

  it("names LakeSpace by default, 24 px mark 8 px from the name (SPEC Logo)", async () => {
    const screen = await render(<Wordmark />);
    await expect.element(screen.getByText("LakeSpace")).toBeVisible();
    const mark = screen.container.querySelector(
      "[data-slot=logo-mark]",
    ) as SVGElement;
    const name = screen.getByText("LakeSpace").element();
    const m = mark.getBoundingClientRect();
    expect(m.width).toBe(24);
    expect(m.height).toBe(24);
    expect(name.getBoundingClientRect().left - m.right).toBe(8);
  });

  it("fills the mark with the logo-mark token, with no tile", async () => {
    const screen = await render(<Wordmark />);
    const mark = screen.container.querySelector(
      "[data-slot=logo-mark]",
    ) as SVGElement;
    expect(mark.querySelector("rect[width='24']")).toBeNull();
    const shape = mark.querySelector("path") as SVGPathElement;
    const color = getComputedStyle(document.documentElement)
      .getPropertyValue("--logo-mark")
      .trim();
    expect(color).not.toBe("");
    const probe = document.createElement("span");
    probe.style.color = color;
    document.body.append(probe);
    expect(getComputedStyle(shape).fill).toBe(getComputedStyle(probe).color);
    probe.remove();
  });
});

describe("Wordmark in the sidebars", () => {
  beforeEach(async () => {
    await page.viewport(1280, 800);
  });

  it("shows LakeSpace next to the mark in the expanded Console sidebar", async () => {
    const screen = await render(<RouterProvider router={consoleSidebar(true)} />);
    await expect.element(screen.getByText("LakeSpace")).toBeVisible();
  });

  it("shows only the mark in the collapsed Console sidebar", async () => {
    const screen = await render(<RouterProvider router={consoleSidebar(false)} />);
    const link = screen.getByRole("link", { name: "LakeSpace home" });
    await expect.element(link).toBeVisible();
    expect(screen.container.querySelector("[data-slot=wordmark]")).toBeNull();
    const mark = screen.container.querySelector(
      "[data-slot=logo-mark]",
    ) as SVGElement;
    expect(mark.checkVisibility()).toBe(true);
  });

  it("shows LakeStudio in the expanded Studio sidebar", async () => {
    const screen = await render(studioSidebar(true));
    await expect.element(screen.getByText("LakeStudio")).toBeVisible();
  });

  it("shows only the mark in the collapsed Studio sidebar", async () => {
    const screen = await render(studioSidebar(false));
    await expect
      .element(screen.getByRole("button", { name: "Expand sidebar" }))
      .toBeVisible();
    expect(
      screen.container.querySelector("[data-slot=wordmark]"),
    ).toBeNull();
  });
});
