import { afterEach, describe, expect, it } from "vitest";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { useState } from "react";
import { Minus } from "lucide-react";
import { DatabaseExplorerBar, SidebarSplitHandle } from "./sidebar-split";
import {
  DATABASES_MIN_HEIGHT,
  FILES_MIN_HEIGHT,
  SPLIT_KEY_STEP,
  filesSectionStyle,
  readSidebarSplit,
  sidebarSplitKey,
  useSidebarSplit,
} from "./sidebar-split-state";
import "@/styles/index.css";

const PANEL_HEIGHT = 600;

/** The workspace panel's two sections as the SQL Workspace wires them. */
function Panel({ user }: { user: string }) {
  const { split, setFilesHeight, setDatabasesMinimized } = useSidebarSplit(user);
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const [files, setFiles] = useState<HTMLElement | null>(null);
  return (
    <aside ref={setPanel} aria-label="Workspace panel" className="flex flex-col" style={{ height: PANEL_HEIGHT, width: 244 }}>
      <section
        ref={setFiles}
        aria-label="Workspace files"
        className={split.databasesMinimized ? "min-h-0 flex-1" : "min-h-0 shrink-0"}
        style={split.databasesMinimized ? undefined : (filesSectionStyle(split.filesHeight) ?? { height: 200 })}
      />
      {split.databasesMinimized ? (
        <DatabaseExplorerBar onExpand={() => setDatabasesMinimized(false)} />
      ) : (
        <>
          <SidebarSplitHandle files={files} panel={panel} onHeight={setFilesHeight} />
          <section aria-label="Database explorer" className="flex min-h-0 flex-1 flex-col">
            <button type="button" aria-label="Minimize database explorer" onClick={() => setDatabasesMinimized(true)}>
              <Minus />
            </button>
          </section>
        </>
      )}
    </aside>
  );
}

const height = (element: Element) => Math.round(element.getBoundingClientRect().height);

afterEach(() => localStorage.clear());

describe("workspace panel split", () => {
  it("resizes Workspace files from the keyboard within both minimums and keeps the size per person", async () => {
    const screen = await render(<Panel user="priya" />);
    const handle = screen.getByRole("separator", { name: "Resize workspace files and database explorer" });
    await expect.element(handle).toHaveAttribute("aria-orientation", "horizontal");
    await expect.element(handle).toHaveAttribute("aria-valuenow", "200");
    await expect.element(handle).toHaveAttribute("aria-valuemin", String(FILES_MIN_HEIGHT));
    await expect.element(handle).toHaveAttribute("aria-valuemax", String(PANEL_HEIGHT - DATABASES_MIN_HEIGHT - 1));

    await userEvent.click(handle);
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(handle).toHaveAttribute("aria-valuenow", String(200 + SPLIT_KEY_STEP));
    await userEvent.keyboard("{Shift>}{ArrowUp}{/Shift}");
    await expect.element(handle).toHaveAttribute("aria-valuenow", String(200 + SPLIT_KEY_STEP - SPLIT_KEY_STEP * 4));
    expect(readSidebarSplit("priya").filesHeight).toBe(200 + SPLIT_KEY_STEP - SPLIT_KEY_STEP * 4);

    await userEvent.keyboard("{Home}");
    await expect.element(handle).toHaveAttribute("aria-valuenow", String(FILES_MIN_HEIGHT));
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(handle).toHaveAttribute("aria-valuenow", String(FILES_MIN_HEIGHT));
    await userEvent.keyboard("{End}");
    const max = PANEL_HEIGHT - DATABASES_MIN_HEIGHT - 1;
    await expect.element(handle).toHaveAttribute("aria-valuenow", String(max));
    expect(height(screen.getByRole("region", { name: "Database explorer" }).element())).toBe(DATABASES_MIN_HEIGHT);

    // Someone else signing in to this browser keeps their own split.
    expect(readSidebarSplit("ana").filesHeight).toBeNull();
    expect(localStorage.getItem(sidebarSplitKey("priya"))).toContain(String(max));
  });

  it("follows a drag of the line and returns to the natural height on double-click", async () => {
    const screen = await render(<Panel user="priya" />);
    const handle = screen.getByRole("separator").element() as HTMLElement;
    const files = screen.getByRole("region", { name: "Workspace files" }).element();
    const box = handle.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const fire = (type: string, clientY: number) =>
      handle.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY }));
    fire("pointerdown", y);
    fire("pointermove", y + 90);
    fire("pointerup", y + 90);
    await expect.poll(() => height(files)).toBe(290);
    expect(readSidebarSplit("priya").filesHeight).toBe(290);

    // Dragging past Database explorer's minimum stops at it.
    fire("pointerdown", y + 90);
    fire("pointermove", y + 900);
    fire("pointerup", y + 900);
    await expect.poll(() => height(files)).toBe(PANEL_HEIGHT - DATABASES_MIN_HEIGHT - 1);

    await userEvent.dblClick(handle);
    expect(readSidebarSplit("priya").filesHeight).toBeNull();
  });

  it("minimizes Database explorer to a label bar at the bottom and restores its last size", async () => {
    localStorage.setItem(sidebarSplitKey("priya"), JSON.stringify({ filesHeight: 260, databasesMinimized: false }));
    const screen = await render(<Panel user="priya" />);
    const files = screen.getByRole("region", { name: "Workspace files" });
    await expect.poll(() => height(files.element())).toBe(260);

    await userEvent.click(screen.getByRole("button", { name: "Minimize database explorer" }));
    const bar = screen.getByRole("button", { name: "Expand database explorer" });
    await expect.element(bar).toHaveTextContent("Database explorer");
    await expect.element(bar).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByRole("region", { name: "Database explorer" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("separator")).not.toBeInTheDocument();
    // The bar is pinned to the bottom and the files take the freed height.
    const panel = screen.getByRole("complementary", { name: "Workspace panel" }).element().getBoundingClientRect();
    expect(Math.round(bar.element().getBoundingClientRect().bottom)).toBe(Math.round(panel.bottom));
    expect(height(files.element()) + height(bar.element())).toBe(PANEL_HEIGHT);
    expect(readSidebarSplit("priya").databasesMinimized).toBe(true);

    await userEvent.click(bar);
    await expect.element(screen.getByRole("region", { name: "Database explorer" })).toBeVisible();
    await expect.poll(() => height(files.element())).toBe(260);
    expect(readSidebarSplit("priya")).toEqual({ filesHeight: 260, databasesMinimized: false });
  });

  it("opens minimized when the person left it minimized", async () => {
    localStorage.setItem(sidebarSplitKey("priya"), JSON.stringify({ filesHeight: 260, databasesMinimized: true }));
    const screen = await render(<Panel user="priya" />);
    await expect.element(screen.getByRole("button", { name: "Expand database explorer" })).toBeVisible();
  });

  it("ignores a stored split it cannot read", () => {
    localStorage.setItem(sidebarSplitKey("priya"), "{not json");
    expect(readSidebarSplit("priya")).toEqual({ filesHeight: null, databasesMinimized: false });
    localStorage.setItem(sidebarSplitKey("priya"), JSON.stringify({ filesHeight: 4 }));
    expect(readSidebarSplit("priya").filesHeight).toBe(FILES_MIN_HEIGHT);
  });
});
