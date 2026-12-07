import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, renderHook } from "vitest-browser-react";
import { userEvent } from "vitest/browser";
import { clampRatio, MIN_GROUP_SIZE, useEditorGroups } from "./editor-groups";
import { GroupSplitter } from "./group-splitter";
import { dropTargetAt } from "./tab-drop-overlay";
import "@/styles/index.css";

type Slice = { openTabIds: string[]; activeTabId: string | null; running: boolean };
const slice = (patch: Partial<Slice> = {}): Slice => ({ openTabIds: ["a"], activeTabId: "a", running: false, ...patch });

describe("useEditorGroups", () => {
  it("keeps one group's tabs, run and focus apart from the other's", async () => {
    const hook = await renderHook(() => useEditorGroups<Slice>(() => slice()));
    const first = hook.result.current.state.active;
    let second = "";
    await hook.act(() => {
      second = hook.result.current.split("row", slice({ openTabIds: ["b"], activeTabId: "b" }));
    });
    const { state } = hook.result.current;
    expect(state.order).toEqual([first, second]);
    expect(state.active).toBe(second);
    expect(state.direction).toBe("row");

    // A setter is bound to its group: a run that started in the first group
    // finishes there even after the focus moved.
    const [, setRunningFirst] = hook.result.current.field(first, "running");
    await hook.act(() => setRunningFirst(true));
    expect(hook.result.current.state.slices[first].running).toBe(true);
    expect(hook.result.current.state.slices[second].running).toBe(false);
    expect(hook.result.current.field(second, "activeTabId")[0]).toBe("b");

    // Refs (abort, timers) are per group too.
    expect(hook.result.current.refsFor(first)).not.toBe(hook.result.current.refsFor(second));
    expect(hook.result.current.refsFor(first)).toBe(hook.result.current.refsFor(first));
  });

  it("opens at most two groups, drops a file everywhere and closes back to one", async () => {
    const hook = await renderHook(() => useEditorGroups<Slice>(() => slice({ openTabIds: ["a", "c"] })));
    const first = hook.result.current.state.active;
    let second = "";
    await hook.act(() => {
      second = hook.result.current.split("column", slice({ openTabIds: ["c"], activeTabId: "c" }), true);
    });
    // "before" puts the new group above the focused one.
    expect(hook.result.current.state.order).toEqual([second, first]);
    await hook.act(() => {
      hook.result.current.split("row", slice({ openTabIds: ["d"] }));
    });
    expect(hook.result.current.state.order).toHaveLength(2);

    await hook.act(() =>
      hook.result.current.updateAll("openTabIds", (ids) => ids.filter((id) => id !== "c")),
    );
    expect(hook.result.current.state.slices[first].openTabIds).toEqual(["a"]);
    expect(hook.result.current.state.slices[second].openTabIds).toEqual([]);

    await hook.act(() => hook.result.current.focus(first));
    expect(hook.result.current.state.active).toBe(first);
    await hook.act(() => hook.result.current.close(first));
    expect(hook.result.current.state.order).toEqual([second]);
    expect(hook.result.current.state.active).toBe(second);
    // The last group never closes.
    await hook.act(() => hook.result.current.close(second));
    expect(hook.result.current.state.order).toEqual([second]);
  });

  it("keeps each group at least 360 px wide", () => {
    expect(clampRatio(0.1, 1152)).toBeCloseTo(MIN_GROUP_SIZE / 1152);
    expect(clampRatio(0.95, 1152)).toBeCloseTo(1 - MIN_GROUP_SIZE / 1152);
    expect(clampRatio(0.54, 1152)).toBe(0.54);
    // Too narrow for two minimums: both halves stay equal.
    expect(clampRatio(0.2, 600)).toBe(0.5);
  });
});

describe("GroupSplitter", () => {
  function Harness({ onRatio }: { onRatio: (ratio: number) => void }) {
    const [ratio, setRatio] = useState(0.5);
    return (
      <div style={{ width: 1159, height: 400, display: "flex", position: "relative" }}>
        <div style={{ flex: `${ratio} 1 0px` }} />
        <GroupSplitter
          direction="row"
          ratio={ratio}
          total={1152}
          onRatio={(next) => {
            setRatio(next);
            onRatio(next);
          }}
        />
        <div style={{ flex: `${1 - ratio} 1 0px` }} />
      </div>
    );
  }

  it("resizes from the keyboard, never below the minimum, and double-click makes them equal", async () => {
    const onRatio = vi.fn();
    const screen = await render(<Harness onRatio={onRatio} />);
    const separator = screen.getByRole("separator", { name: "Resize editor groups" });
    separator.element().focus();
    for (let i = 0; i < 20; i++) await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    const smallest = onRatio.mock.calls[onRatio.mock.calls.length - 1][0] as number;
    expect(smallest * 1152).toBeGreaterThanOrEqual(MIN_GROUP_SIZE - 0.5);
    await userEvent.dblClick(separator);
    expect(onRatio).toHaveBeenLastCalledWith(0.5);
  });
});

describe("dropTargetAt", () => {
  const box = { left: 280, top: 124, width: 1152, height: 346 };
  it("picks the half the pointer is in, or the pad cell under it", () => {
    // 02u: the tab held right of the middle splits right.
    expect(dropTargetAt(box, 856 + 170, 297 + 40)).toBe("right");
    expect(dropTargetAt(box, 300, 300)).toBe("left");
    expect(dropTargetAt(box, 856, 130)).toBe("up");
    expect(dropTargetAt(box, 856, 465)).toBe("down");
    // The pad's middle cell keeps the tab in its group.
    expect(dropTargetAt(box, 856, 297)).toBe("here");
    // Outside the editor nothing happens.
    expect(dropTargetAt(box, 856, 600)).toBeNull();
  });
});
