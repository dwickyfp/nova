import { describe, expect, it } from "vitest";
import { dateFilterLabel } from "./result-toolbar";

const weeks = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => {
    const day = new Date(Date.UTC(2026, 0, 5 + 7 * (from + i)));
    return day.toISOString().slice(0, 10);
  });

describe("dateFilterLabel", () => {
  it("names the quarter when every returned week of it is kept (02h)", () => {
    const q3 = weeks(26, 38).filter((d) => d >= "2026-07-01" && d < "2026-10-01");
    const all = new Set([...weeks(20, 25), ...q3]);
    expect(dateFilterLabel(new Set(q3), all)).toBe("Q3 2026");
  });

  it("falls back when part of the quarter is left out or another quarter is kept", () => {
    const q3 = weeks(26, 38).filter((d) => d >= "2026-07-01" && d < "2026-10-01");
    expect(dateFilterLabel(new Set(q3.slice(1)), new Set(q3))).toBeNull();
    expect(dateFilterLabel(new Set([...q3, "2026-06-29"]), new Set([...q3, "2026-06-29"]))).toBeNull();
    expect(dateFilterLabel(new Set(["North America", "Europe"]), new Set(["North America", "Europe"]))).toBeNull();
  });
});
