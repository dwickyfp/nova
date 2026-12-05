import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { WorkspaceTabStrip } from "./workspace-tab-strip";
import type { WorkspaceTabState } from "./types";
import "@/styles/index.css";

function tab(id: string): WorkspaceTabState {
  return {
    id,
    title: `${id}.sql`,
    content: "SELECT 1",
    savedContent: "SELECT 1",
    database: "default",
    schema: "default",
    role: "",
    loaded: true,
  };
}

function renderTabs(
  overrides: {
    onRename?: (id: string, name: string) => Promise<boolean>;
    onReorder?: (fromId: string, toId: string) => void;
    onClose?: (id: string) => void;
    onCloseMany?: (ids: string[]) => void;
    onMoveToSpace?: (id: string, spaceId: string) => void;
  } = {},
) {
  function TabHarness() {
    const [tabs, setTabs] = useState<Record<string, WorkspaceTabState>>({
      a: tab("a"),
      b: tab("b"),
      c: tab("c"),
    });
    return (
      <WorkspaceTabStrip
        tabs={tabs}
        openTabIds={["a", "b", "c"]}
        activeTabId="a"
        onActivate={() => {}}
        onClose={overrides.onClose ?? (() => {})}
        onCloseMany={overrides.onCloseMany}
        onReorder={overrides.onReorder ?? (() => {})}
        onRename={async (id, name) => {
          const saved = await (overrides.onRename?.(id, name) ??
            Promise.resolve(true));
          if (saved)
            setTabs((current) => ({
              ...current,
              [id]: { ...current[id], title: name },
            }));
          return saved;
        }}
        onNewFile={() => {}}
        moveTargets={overrides.onMoveToSpace ? () => [{ id: "s1", name: "Sales analytics" }] : undefined}
        onMoveToSpace={overrides.onMoveToSpace}
      />
    );
  }
  return render(<TabHarness />);
}

describe("WorkspaceTabStrip", () => {
  it("keeps the tab shell and width while editing its name", async () => {
    const onRename = vi.fn(async () => true);
    const screen = await renderTabs({ onRename });
    const tabButton = screen
      .getByRole("button", { name: "a.sql", exact: true })
      .element();
    const shell = tabButton.parentElement!;
    const width = shell.getBoundingClientRect().width;

    const options = screen.getByRole("button", { name: "Options for a.sql" });
    expect(
      options
        .element()
        .querySelector("svg")
        ?.getAttribute("data-design-icon"),
    ).toBe("ellipsis-vertical");
    const dots = options
      .element()
      .querySelector("svg")!
      .getBoundingClientRect();
    const close = screen
      .getByRole("button", { name: "Close a.sql" })
      .element()
      .querySelector("svg")!
      .getBoundingClientRect();
    expect(
      Math.abs((dots.top + dots.bottom) / 2 - (close.top + close.bottom) / 2),
    ).toBeLessThan(0.5);
    await userEvent.click(options);

    // Frame 02e: a popover edits the name without the extension, so the tab
    // keeps its shell and width while the person types.
    const input = screen.getByRole("textbox", { name: "Rename a.sql" });
    await expect.element(input).toBeVisible();
    await expect.element(input).toHaveValue("a");
    expect(shell.contains(input.element())).toBe(false);
    expect(Math.abs(shell.getBoundingClientRect().width - width)).toBeLessThan(
      1,
    );
    await expect
      .element(screen.getByText("Keeps the .sql extension. Links to this file still work."))
      .toBeVisible();

    await userEvent.clear(input);
    await userEvent.type(input, "report");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(onRename).toHaveBeenCalledOnce());
    expect(onRename).toHaveBeenCalledWith("a", "report.sql");
    await expect
      .element(screen.getByRole("button", { name: "report.sql", exact: true }))
      .toBeVisible();
    await expect.element(input).not.toBeInTheDocument();
  });

  it("does not rename when the name is unchanged or the rename fails", async () => {
    const onRename = vi.fn(async () => false);
    const screen = await renderTabs({ onRename });
    await userEvent.click(screen.getByRole("button", { name: "Options for a.sql" }));
    await userEvent.keyboard("{Enter}");
    expect(onRename).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("textbox", { name: "Rename a.sql" }))
      .not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Options for a.sql" }));
    const input = screen.getByRole("textbox", { name: "Rename a.sql" });
    await userEvent.clear(input);
    await userEvent.type(input, "draft");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(onRename).toHaveBeenCalledWith("a", "draft.sql"));
    // A refused rename keeps the popover open with the typed name.
    await expect.element(input).toHaveValue("draft");
    await expect
      .element(screen.getByRole("button", { name: "a.sql", exact: true }))
      .toBeVisible();
  });

  it("closes tabs from the tab menu", async () => {
    const onClose = vi.fn();
    const onCloseMany = vi.fn();
    const screen = await renderTabs({ onClose, onCloseMany });
    const second = screen.getByRole("button", { name: "b.sql", exact: true });

    await userEvent.click(second, { button: "right" });
    await expect.element(screen.getByRole("menuitem", { name: /^Rename/ })).toBeVisible();
    await userEvent.click(screen.getByRole("menuitem", { name: "Close tabs to the right" }));
    expect(onCloseMany).toHaveBeenCalledWith(["c"]);

    await userEvent.click(second, { button: "right" });
    await userEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    expect(onCloseMany).toHaveBeenLastCalledWith(["a", "c"]);

    await userEvent.click(second, { button: "right" });
    await userEvent.click(screen.getByRole("menuitem", { name: "Close", exact: true }));
    expect(onClose).toHaveBeenCalledWith("b");
  });

  it("moves a tab's file to another workspace from the tab menu", async () => {
    const onMoveToSpace = vi.fn();
    const screen = await renderTabs({ onMoveToSpace });
    await userEvent.click(screen.getByRole("button", { name: "b.sql", exact: true }), { button: "right" });
    await userEvent.hover(screen.getByRole("menuitem", { name: "Move to workspace" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Sales analytics" }));
    expect(onMoveToSpace).toHaveBeenCalledWith("b", "s1");
  });

  it("picks the workspace by keyboard although the item draws no chevron (02f)", async () => {
    const onMoveToSpace = vi.fn();
    const screen = await renderTabs({ onMoveToSpace });
    await userEvent.click(screen.getByRole("button", { name: "b.sql", exact: true }), { button: "right" });
    const move = screen.getByRole("menuitem", { name: "Move to workspace" });
    expect(move.element().getAttribute("aria-haspopup")).toBe("menu");
    expect([...move.element().querySelectorAll("svg")].filter((svg) => getComputedStyle(svg).display !== "none")).toHaveLength(1);
    (move.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(screen.getByRole("menuitem", { name: "Sales analytics" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onMoveToSpace).toHaveBeenCalledWith("b", "s1");
  });

  it("starts a rename with F2 on a tab", async () => {
    const screen = await renderTabs();
    const first = screen.getByRole("button", { name: "a.sql", exact: true });
    (first.element() as HTMLElement).focus();
    await userEvent.keyboard("{F2}");
    await expect
      .element(screen.getByRole("textbox", { name: "Rename a.sql" }))
      .toBeVisible();
  });

  it("moves the dragged tab smoothly before committing the new order", async () => {
    const onReorder = vi.fn();
    const screen = await renderTabs({ onReorder });
    const button = screen
      .getByRole("button", { name: "a.sql", exact: true })
      .element();
    const shell = button.parentElement!;
    const first = shell.getBoundingClientRect();
    const third = screen
      .getByRole("button", { name: "c.sql", exact: true })
      .element()
      .getBoundingClientRect();
    vi.spyOn(button, "setPointerCapture").mockImplementation(() => {});

    button.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: first.left + first.width / 2,
      }),
    );
    button.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        isPrimary: true,
        pointerId: 1,
        clientX: third.right + 20,
      }),
    );
    await vi.waitFor(() =>
      expect(shell.style.transform).toContain("translate3d"),
    );
    expect(onReorder).not.toHaveBeenCalled();

    button.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        isPrimary: true,
        pointerId: 1,
        clientX: third.right + 20,
      }),
    );
    await vi.waitFor(() => expect(onReorder).toHaveBeenCalledWith("a", "c"));
  });

  it("scrolls overflowing tabs inside the strip, not the page around it", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `file-${i}`);
    const screen = await render(
      <div data-testid="frame" style={{ width: 600, overflow: "hidden", display: "flex" }}>
        <WorkspaceTabStrip
          tabs={Object.fromEntries(ids.map((id) => [id, tab(id)]))}
          openTabIds={ids}
          activeTabId="file-11"
          onActivate={() => {}}
          onClose={() => {}}
          onReorder={() => {}}
          onRename={async () => true}
          onNewFile={() => {}}
        />
      </div>,
    );
    const frame = screen.getByTestId("frame").element();
    const active = screen
      .getByRole("button", { name: "file-11.sql", exact: true })
      .element();
    await vi.waitFor(() => {
      const box = active.getBoundingClientRect();
      const bounds = frame.getBoundingClientRect();
      expect(box.right).toBeLessThanOrEqual(bounds.right + 1);
      expect(box.left).toBeGreaterThanOrEqual(bounds.left - 1);
    });
    expect(frame.scrollWidth).toBeLessThanOrEqual(frame.clientWidth);
    expect(frame.scrollLeft).toBe(0);
    // "New file" stays outside the scrolling tabs, inside the frame.
    const add = screen.getByTitle("New file").element().getBoundingClientRect();
    expect(add.width).toBeGreaterThan(0);
    expect(add.right).toBeLessThanOrEqual(frame.getBoundingClientRect().right + 1);
  });

  it("supports keyboard reordering", async () => {
    const onReorder = vi.fn();
    const screen = await renderTabs({ onReorder });
    await userEvent.click(
      screen.getByRole("button", { name: "b.sql", exact: true }),
    );
    await userEvent.keyboard("{Alt>}{ArrowLeft}{/Alt}");
    expect(onReorder).toHaveBeenCalledWith("b", "a");
  });
});

describe("WorkspaceTabStrip with editor groups", () => {
  function renderGroupTabs(split: boolean) {
    const commands = {
      split,
      direction: "row" as const,
      onSplit: vi.fn(),
      onMoveToOtherGroup: vi.fn(),
      onJoinGroups: vi.fn(),
      onCloseGroup: vi.fn(),
    };
    const onClose = vi.fn();
    const screen = render(
      <WorkspaceTabStrip
        tabs={{ a: tab("a"), b: tab("b") }}
        openTabIds={["a", "b"]}
        activeTabId="a"
        onActivate={() => {}}
        onClose={onClose}
        onReorder={() => {}}
        onRename={async () => true}
        onNewFile={() => {}}
        focused
        groupCommands={commands}
      />,
    );
    return { screen, commands, onClose };
  }

  it("marks the focused group's tab and splits the open file to the right", async () => {
    const { screen, commands } = renderGroupTabs(false);
    const rendered = await screen;
    const active = rendered.getByRole("button", { name: "a.sql", exact: true }).element().parentElement!;
    expect(active.querySelector("[data-focused-line]")).not.toBeNull();
    await rendered.getByRole("button", { name: "Split right" }).click();
    expect(commands.onSplit).toHaveBeenCalledWith("row", "a");
  });

  it("opens the editor menu from a tab's ⋮ while two groups are open (02v)", async () => {
    const { screen, commands, onClose } = renderGroupTabs(true);
    const rendered = await screen;
    await userEvent.click(rendered.getByRole("button", { name: "Options for a.sql" }));
    await expect.element(rendered.getByText("Split editor")).toBeVisible();
    await rendered.getByRole("menuitem", { name: /Split down/ }).click();
    expect(commands.onSplit).toHaveBeenCalledWith("column", "a");

    await userEvent.click(rendered.getByRole("button", { name: "Options for a.sql" }));
    await rendered.getByRole("menuitem", { name: /Move to other group/ }).click();
    expect(commands.onMoveToOtherGroup).toHaveBeenCalledWith("a");

    await userEvent.click(rendered.getByRole("button", { name: "Editor menu" }));
    await rendered.getByRole("menuitem", { name: /Join groups/ }).click();
    expect(commands.onJoinGroups).toHaveBeenCalledOnce();

    await userEvent.click(rendered.getByRole("button", { name: "Editor menu" }));
    await rendered.getByRole("menuitem", { name: /Close group/ }).click();
    expect(commands.onCloseGroup).toHaveBeenCalledOnce();

    // Rename from the menu opens the rename field on the tab.
    await userEvent.click(rendered.getByRole("button", { name: "Options for a.sql" }));
    await rendered.getByRole("menuitem", { name: "Rename" }).click();
    await expect.element(rendered.getByRole("textbox", { name: "Rename a.sql" })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(rendered.getByRole("button", { name: "Options for a.sql" }));
    await rendered.getByRole("menuitem", { name: /^Close ⌘W$/ }).click();
    expect(onClose).toHaveBeenCalledWith("a");
  });

  it("keeps the rename popover on ⋮ with one group (02e) and disables group-only commands", async () => {
    const { screen } = renderGroupTabs(false);
    const rendered = await screen;
    await userEvent.click(rendered.getByRole("button", { name: "Options for a.sql" }));
    await expect.element(rendered.getByRole("textbox", { name: "Rename a.sql" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(rendered.getByRole("button", { name: "Editor menu" }));
    await expect.element(rendered.getByRole("menuitem", { name: /Join groups/ })).toHaveAttribute("aria-disabled", "true");
    await expect.element(rendered.getByRole("menuitem", { name: /Close group/ })).toHaveAttribute("aria-disabled", "true");
  });
});
