import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkspaceTreeResponse } from "@/features/workspaces/types";
import { AssistantProvider, useAssistant } from "./assistant-provider";
import { AssistantDock } from "./assistant-dock";

const GRANT_PROMPT = "Grant SELECT on LAKESPACE_SALES.fact_sales to ACCOUNTADMIN";

/** Mirrors the top bar's "Astro" control (components/layout/top-bar.tsx). */
function AstroToggle() {
  const { open, toggle } = useAssistant();
  return (
    <button
      type="button"
      aria-label="Ask Astro"
      aria-expanded={open}
      aria-controls="assistant-panel"
      onClick={toggle}
    >
      Astro
    </button>
  );
}

function GrantLaunch() {
  const { newChatAndSend } = useAssistant();
  return (
    <button type="button" onClick={() => newChatAndSend(GRANT_PROMPT)}>
      Submit grant request
    </button>
  );
}

function makeTree(
  overrides: Partial<WorkspaceTreeResponse> = {},
): WorkspaceTreeResponse {
  return {
    root_name: "workspace",
    entries: [],
    open_tabs: [],
    active_tab: null,
    sidebar_collapsed: false,
    assistant_collapsed: false,
    defaults: { database: "analytics", schema: "public", role: "ACCOUNTADMIN" },
    ...overrides,
  };
}

function mockTree(tree: WorkspaceTreeResponse) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      if (String(input).includes("/workspaces/tree")) {
        return new Response(JSON.stringify(tree), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // The panel's empty state reads the recent-threads list; answer it with an
      // empty list so the query resolves instead of logging a shape error.
      if (
        String(input).endsWith("/assistant/threads") &&
        init?.method === "POST"
      ) {
        return new Response(JSON.stringify({ thread_id: "grant-thread" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (String(input).endsWith("/assistant/threads/grant-thread/messages")) {
        return new Response("", { status: 200 });
      }
      if (String(input).includes("/assistant/threads")) {
        return new Response(JSON.stringify({ threads: [], count: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(null, { status: 204 });
    });
}

/**
 * Mirrors the layout's structure: the provider wraps the route slot, so a route
 * change swaps the slot contents without remounting the assistant. This is the
 * production shape with no WorkspacesPage in the tree.
 */
function LayoutHarness({ route }: { route: string }) {
  return (
    <div className="flex h-svh">
      <div data-testid="route">{route}</div>
      <AstroToggle />
      <GrantLaunch />
      <AssistantDock />
    </div>
  );
}

function renderLayout(tree: WorkspaceTreeResponse, route = "dashboard") {
  mockTree(tree);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AssistantProvider>
        <LayoutHarness route={route} />
      </AssistantProvider>
    </QueryClientProvider>,
  );
}

describe("AssistantDock", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("opens a fresh chat and submits the access grant request", async () => {
    await page.viewport(1440, 900);
    try {
      const { getByRole, getByPlaceholder, getByText } = await renderLayout(
        makeTree({ assistant_collapsed: true }),
        "agents",
      );

      await getByRole("button", { name: "Submit grant request" }).click();

      await expect
        .element(getByRole("button", { name: "Close assistant" }))
        .toBeInTheDocument();
      await expect
        .element(getByPlaceholder("Ask about this page, your data or SQL"))
        .toHaveValue("");
      // The request is sent as the first message, which also titles the chat.
      await expect
        .element(getByRole("heading", { name: GRANT_PROMPT }))
        .toBeInTheDocument();
      await expect.element(getByText(GRANT_PROMPT).last()).toBeInTheDocument();
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("starts closed even when the saved panel preference is open", async () => {
    await page.viewport(1440, 900);
    try {
      const { getByRole, container } = await renderLayout(
        makeTree({ assistant_collapsed: false }),
      );

      await expect
        .element(getByRole("button", { name: "Ask Astro" }))
        .toBeInTheDocument();
      await expect
        .poll(() =>
          container.querySelector("#assistant-panel")?.hasAttribute("inert"),
        )
        .toBe(true);
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("renders a collapsed panel when the tree says it is collapsed", async () => {
    await page.viewport(1440, 900);
    try {
      const { getByRole, container } = await renderLayout(
        makeTree({ assistant_collapsed: true }),
      );

      await expect
        .element(getByRole("button", { name: "Ask Astro" }))
        .toBeInTheDocument();
      expect(
        container.querySelector("#assistant-panel")?.hasAttribute("inert"),
      ).toBe(true);
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("opens from the Astro control and closes from the header control", async () => {
    await page.viewport(1440, 900);
    try {
      const { getByRole, container } = await renderLayout(
        makeTree({ assistant_collapsed: true }),
      );

      await getByRole("button", { name: "Ask Astro" }).click();
      await expect
        .element(getByRole("button", { name: "Close assistant" }))
        .toBeInTheDocument();
      expect(
        container.querySelector("#assistant-panel")?.hasAttribute("inert"),
      ).toBe(false);

      await getByRole("button", { name: "Close assistant" }).click();
      await expect
        .element(getByRole("button", { name: "Ask Astro" }))
        .toBeInTheDocument();
      expect(
        container.querySelector("#assistant-panel")?.hasAttribute("inert"),
      ).toBe(true);
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("keeps the open state across a route change", async () => {
    await page.viewport(1440, 900);
    try {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      mockTree(makeTree({ assistant_collapsed: true }));
      const { getByRole, rerender } = await render(
        <QueryClientProvider client={client}>
          <AssistantProvider>
            <LayoutHarness route="dashboard" />
          </AssistantProvider>
        </QueryClientProvider>,
      );

      await getByRole("button", { name: "Ask Astro" }).click();
      await expect
        .element(getByRole("button", { name: "Close assistant" }))
        .toBeInTheDocument();

      // A route change swaps the slot but keeps the provider, so the assistant
      // (and its open state) is not remounted.
      await rerender(
        <QueryClientProvider client={client}>
          <AssistantProvider>
            <LayoutHarness route="database-explorer" />
          </AssistantProvider>
        </QueryClientProvider>,
      );

      await expect
        .element(getByRole("button", { name: "Close assistant" }))
        .toBeInTheDocument();
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("guards the panel transition against reduced motion", async () => {
    await page.viewport(1440, 900);
    try {
      const { container } = await renderLayout(
        makeTree({ assistant_collapsed: false }),
      );

      const aside = container.querySelector("#assistant-panel");
      expect(aside?.parentElement?.className).toContain(
        "motion-reduce:transition-none",
      );
      expect(aside?.parentElement?.className).toContain("transition-[width]");
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("has no floating toggle and reflects the open state on the Astro control", async () => {
    await page.viewport(1440, 900);
    try {
      const { getByRole, container } = await renderLayout(
        makeTree({ assistant_collapsed: true }),
      );

      const toggle = getByRole("button", { name: "Ask Astro" });
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      await expect.element(toggle).toHaveAttribute("aria-controls", "assistant-panel");

      await toggle.click();
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      // The panel opens as a column of the content surface; the only open
      // control is the top bar's, so nothing floats over the page.
      expect(
        container.querySelectorAll('button[aria-controls="assistant-panel"]').length,
      ).toBe(1);
      expect(container.querySelector("#assistant-panel [class*='fixed']")).toBeNull();
      await expect
        .element(getByRole("button", { name: "Close assistant" }))
        .toBeInTheDocument();
    } finally {
      await page.viewport(375, 800);
    }
  });

  it("ladders the panel inline at 1024px and as a Sheet just below it", async () => {
    try {
      await page.viewport(1024, 900);
      const wide = await renderLayout(
        makeTree({ assistant_collapsed: false }),
        "database-explorer",
      );
      await wide.getByRole("button", { name: "Ask Astro" }).click();
      await expect
        .element(wide.getByRole("complementary", { name: "Astro" }))
        .toBeInTheDocument();
      await expect
        .element(wide.getByRole("button", { name: "Close assistant" }))
        .toBeInTheDocument();
      wide.unmount();

      await page.viewport(1023, 900);
      const narrow = await renderLayout(
        makeTree({ assistant_collapsed: false }),
        "database-explorer",
      );
      await expect.element(narrow.getByRole("dialog")).not.toBeInTheDocument();
      await narrow.getByRole("button", { name: "Ask Astro" }).click();
      // Below lg the panel is a Sheet overlay with its own close control; the
      // top bar control that opened it is inert behind the overlay.
      const dialog = narrow.getByRole("dialog");
      await expect.element(dialog).toBeInTheDocument();
      await expect
        .element(narrow.getByRole("button", { name: "Close assistant" }))
        .toBeInTheDocument();
      narrow.unmount();
    } finally {
      await page.viewport(375, 800);
    }
  });
});
