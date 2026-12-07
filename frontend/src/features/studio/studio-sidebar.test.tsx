import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { TooltipProvider } from "@/components/ui/tooltip";
import { StudioSidebar } from "./studio-sidebar";
import { relativeUpdatedAt } from "./thread-time";
import type { AgentThread } from "@/features/agents/api";
import "@/styles/index.css";

function thread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    thread_id: "t1",
    title: "What was total revenue?",
    workspace_file_id: null,
    agent_id: "a1",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    message_count: 2,
    ...overrides,
  };
}

function renderSidebar(props: {
  threads: AgentThread[];
  onDeleteThread?: (id: string) => void;
  onRenameThread?: (id: string, title: string) => void;
  onOpenThread?: (id: string) => void;
  threadsError?: boolean;
  onRetryThreads?: () => void;
}) {
  return render(
    <TooltipProvider>
      <StudioSidebar
        view="chat"
        onView={() => {}}
        threads={props.threads}
        activeThreadId={null}
        onOpenThread={props.onOpenThread ?? (() => {})}
        onNewChat={() => {}}
        onDeleteThread={props.onDeleteThread}
        onRenameThread={props.onRenameThread}
        threadsError={props.threadsError}
        onRetryThreads={props.onRetryThreads}
        open
        onToggle={() => {}}
      />
    </TooltipProvider>,
  );
}

describe("StudioSidebar", () => {
  it("offers history retry without presenting a failed request as empty", async () => {
    const retry = vi.fn();
    const screen = await renderSidebar({ threads: [], threadsError: true, onRetryThreads: retry });
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Could not load conversations.");
    await expect.element(screen.getByText("No conversations yet.", { exact: false })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry history" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("always lists News and never Shared with me", async () => {
    const screen = await render(
      <TooltipProvider>
        <StudioSidebar
          view="chat"
          onView={() => {}}
          threads={[]}
          activeThreadId={null}
          onOpenThread={() => {}}
          onNewChat={() => {}}
          open
          onToggle={() => {}}
        />
      </TooltipProvider>,
    );
    await expect.element(screen.getByRole("button", { name: "News" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Dashboards" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Capabilities" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Shared with me" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Decisions" }).query()).toBeNull();
  });

  it("treats New chat as an action and never as the active view", async () => {
    const onNewChat = vi.fn();
    const onView = vi.fn();
    const screen = await render(
      <TooltipProvider>
        <StudioSidebar
          view="chat"
          onView={onView}
          threads={[]}
          activeThreadId={null}
          onOpenThread={() => {}}
          onNewChat={onNewChat}
          open
          onToggle={() => {}}
        />
      </TooltipProvider>,
    );

    const button = screen.getByRole("button", { name: "New chat" }).first();
    await expect
      .element(screen.getByText("LakeStudio", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText("Enterprise Intelligence OS"))
      .not.toBeInTheDocument();
    await expect.element(button).not.toHaveAttribute("aria-current");
    await userEvent.click(button);

    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onView).not.toHaveBeenCalled();
  });

  it("shows the full title in a tooltip when the row truncates it", async () => {
    const title = "Show revenue by product category for the last twelve months";
    const screen = await renderSidebar({
      threads: [thread({ title })],
      onRenameThread: vi.fn(),
      onDeleteThread: vi.fn(),
    });
    const titleElement = screen.getByText(title).element() as HTMLElement;
    const actions = screen.getByRole("button", { name: `Actions for ${title}` });
    const row = titleElement.closest("li")!;
    const sidebar = row.closest("aside")!;

    // The actions show on hover (L1 rows use the full width at rest), so the
    // title must clear them while they are visible.
    await userEvent.hover(screen.getByText(title));
    expect(titleElement.scrollWidth).toBeGreaterThan(titleElement.clientWidth);
    expect(getComputedStyle(titleElement).textOverflow).toBe("ellipsis");
    expect(titleElement.getBoundingClientRect().right).toBeLessThanOrEqual(
      actions.element().getBoundingClientRect().left,
    );
    expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(
      sidebar.getBoundingClientRect().right,
    );
    expect(actions.element().getBoundingClientRect().right).toBeLessThanOrEqual(
      row.getBoundingClientRect().right,
    );
    await expect
      .element(screen.getByRole("tooltip"))
      .toHaveTextContent(title);
    const tooltip = screen.getByRole("tooltip").element()
      .closest('[data-slot="tooltip-content"]')!;
    await expect.poll(() => {
      const tooltipBounds = tooltip.getBoundingClientRect();
      const actionBounds = actions.element().getBoundingClientRect();
      return tooltipBounds.bottom <= actionBounds.top ||
        tooltipBounds.top >= actionBounds.bottom ||
        tooltipBounds.right <= actionBounds.left ||
        tooltipBounds.left >= actionBounds.right;
    }).toBe(true);

    await userEvent.click(actions);
    await expect.element(screen.getByRole("tooltip")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("menuitem", { name: "Rename" })).toBeVisible();
    await expect.element(screen.getByRole("menuitem", { name: "Delete" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(actions).toHaveFocus();
    await expect.element(screen.getByRole("tooltip")).not.toBeInTheDocument();
  });

  it("renders the conversation as a one-line row with its relative date in the tooltip", async () => {
    const screen = await renderSidebar({ threads: [thread()] });

    const recent = screen.getByRole("region", { name: "Recent chats" });
    await expect.element(recent.getByText("Recent", { exact: true })).toBeVisible();
    const title = screen.getByText("What was total revenue?");
    await expect.element(title).toBeVisible();
    expect((title.element() as HTMLElement).closest("li")!.getBoundingClientRect().height).toBe(26);
    await userEvent.hover(title);
    await expect.element(screen.getByRole("tooltip")).toHaveTextContent("What was total revenue? · now");
  });

  it("exposes rename and delete only when the host can manage threads", async () => {
    const screen = await renderSidebar({ threads: [thread()] });

    await expect
      .element(
        screen.getByRole("button", {
          name: "Actions for What was total revenue?",
        }),
      )
      .not.toBeInTheDocument();
  });

  it("renames in place and reports the trimmed title", async () => {
    const onRenameThread = vi.fn();
    const screen = await renderSidebar({
      threads: [thread()],
      onRenameThread,
    });

    await userEvent.click(
      screen.getByRole("button", { name: "Actions for What was total revenue?" }),
    );
    await expect
      .element(screen.getByRole("menuitem", { name: "Delete" }))
      .not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Conversation title" });
    await expect.element(input).toHaveFocus();
    await userEvent.clear(input);
    await userEvent.type(input, "  Revenue check  ");
    await userEvent.keyboard("{Enter}");

    expect(onRenameThread).toHaveBeenCalledWith("t1", "Revenue check");
  });

  it("deletes from the row action", async () => {
    const onDeleteThread = vi.fn();
    const onOpenThread = vi.fn();
    const screen = await renderSidebar({
      threads: [thread()],
      onDeleteThread,
      onOpenThread,
    });

    await userEvent.click(
      screen.getByRole("button", { name: "Actions for What was total revenue?" }),
    );
    await expect
      .element(screen.getByRole("menuitem", { name: "Rename" }))
      .not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

    expect(onDeleteThread).toHaveBeenCalledWith("t1");
    expect(onOpenThread).not.toHaveBeenCalled();
  });
});

describe("relativeUpdatedAt", () => {
  it("prefers a clock time within today and a short date beyond it", () => {
    const now = new Date();
    expect(relativeUpdatedAt(now.toISOString())).not.toBe("");

    const old = new Date(now.getTime() - 5 * 86_400_000);
    expect(relativeUpdatedAt(old.toISOString())).toMatch(/[A-Za-z]{3}/);
  });

  it("returns an empty string for an unparseable timestamp", () => {
    expect(relativeUpdatedAt("not-a-date")).toBe("");
  });
});
