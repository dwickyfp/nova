import { afterEach, describe, expect, it } from "vitest";
import { renderHook } from "vitest-browser-react";
import { maxRowsFor, rowLimitLabel, useRowLimit } from "./row-limit";

afterEach(() => localStorage.clear());

describe("row limit", () => {
  it("starts at 1,000 rows and remembers the choice in this browser", async () => {
    const first = await renderHook(() => useRowLimit());
    expect(first.result.current[0]).toBe(1_000);
    await first.act(() => first.result.current[1](null));
    expect(first.result.current[0]).toBeNull();
    expect((await renderHook(() => useRowLimit())).result.current[0]).toBeNull();
    await first.act(() => first.result.current[1](100));
    expect((await renderHook(() => useRowLimit())).result.current[0]).toBe(100);
  });

  it("ignores a stored value that is not a menu choice", async () => {
    localStorage.setItem("lakespace.workspaces.row-limit", "777");
    expect((await renderHook(() => useRowLimit())).result.current[0]).toBe(1_000);
  });

  it("asks the server for its ceiling when there is no limit", () => {
    expect(maxRowsFor(null)).toBe(10_000);
    expect(maxRowsFor(100)).toBe(100);
    expect(rowLimitLabel(10_000)).toBe("10,000 rows");
    expect(rowLimitLabel(null)).toBe("No limit");
  });
});
