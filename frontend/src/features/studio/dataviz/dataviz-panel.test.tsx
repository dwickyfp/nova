import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DatavizWorkspace } from "./dataviz-workspace";

vi.mock("../studio-chat", () => ({ StudioChat: () => <p>Assistant transcript</p> }));
vi.mock("@/features/native-dataviz/native-dataviz", () => ({
  NativeDataviz: () => <p>Native dashboards</p>,
}));

async function mount() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
    <TooltipProvider>
      <div style={{ height: 700 }}>
        <DatavizWorkspace
          onContinueInAgent={() => {}}
          currentRole="ANALYST"
          visible
        />
      </div>
    </TooltipProvider>
    </QueryClientProvider>,
  );
}

function slide(container: HTMLElement) {
  const aside = container.querySelector<HTMLElement>("#dataviz-assistant")!;
  return { aside, wrapper: aside.parentElement as HTMLElement };
}

describe("the Dataviz assistant panel", () => {
  beforeEach(() => {
    localStorage.removeItem("lakespace.dataviz.assistant");
  });
  afterEach(() => page.viewport(1280, 900));

  it("slides closed and open, and a closed panel is out of reach", async () => {
    await page.viewport(1440, 900);
    const screen = await mount();
    const { aside, wrapper } = slide(screen.container);
    expect(wrapper.dataset.state).toBe("open");
    expect(wrapper.style.width).toBe("388px");
    expect(wrapper.className).toContain("transition-[width]");
    expect(wrapper.className).toContain("duration-200");
    expect(wrapper.className).toContain("motion-reduce:transition-none");
    expect(aside.inert).toBe(false);

    await screen.getByRole("button", { name: "Close Astro" }).click();
    await vi.waitFor(() => expect(wrapper.dataset.state).toBe("closed"));
    expect(wrapper.style.width).toBe("0px");
    // Still mounted, so the conversation survives; inert keeps it unreachable.
    expect(aside.inert).toBe(true);
    expect(screen.getByText("Assistant transcript").query()).not.toBeNull();

    await screen.getByRole("button", { name: "Astro", exact: true }).click();
    await vi.waitFor(() => expect(wrapper.dataset.state).toBe("open"));
    expect(wrapper.style.width).toBe("388px");
    expect(aside.inert).toBe(false);
  });

  it("slides over the dashboard on a phone", async () => {
    await page.viewport(375, 800);
    const screen = await mount();
    const { wrapper } = slide(screen.container);
    expect(wrapper.className).toContain("transition-transform");
    // The panel would cover the dashboard, so a phone starts with it closed.
    await vi.waitFor(() => expect(wrapper.dataset.state).toBe("closed"));
    await screen.getByRole("button", { name: "Astro", exact: true }).click();
    await vi.waitFor(() => expect(wrapper.dataset.state).toBe("open"));
    expect(wrapper.className).not.toContain("translate-x-full");
    await screen.getByRole("button", { name: "Close Astro" }).last().click();
    await vi.waitFor(() => expect(wrapper.dataset.state).toBe("closed"));
    expect(wrapper.className).toContain("translate-x-full");
  });

  it("opens native dashboards with no embedded BI frame", async () => {
    await page.viewport(1440, 900);
    const screen = await mount();
    await expect.element(screen.getByText("Native dashboards")).toBeVisible();
    expect(screen.container.querySelector("iframe")).toBeNull();
    expect(screen.container.textContent).not.toMatch(/Legacy BI|Superset/);
  });
});
