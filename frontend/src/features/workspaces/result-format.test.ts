import { describe, expect, it } from "vitest";
import { columnDistribution, columnKind, formatHistoryTime, formatNumber } from "./result-format";

describe("columnKind", () => {
  it("reads the kind from the first value that is not null", () => {
    const rows = [
      [null, null, null, null],
      ["North", 12, "2026-07-01", true],
    ];
    expect(columnKind(rows, 0)).toBe("text");
    expect(columnKind(rows, 1)).toBe("number");
    expect(columnKind(rows, 2)).toBe("date");
    expect(columnKind(rows, 3)).toBe("boolean");
    // DECIMAL values arrive as text and still count as numbers.
    expect(columnKind([["4812330.25"]], 0)).toBe("number");
    expect(columnKind([[null]], 0)).toBe("text");
  });
});

describe("formatNumber", () => {
  it("groups digits without losing DECIMAL precision", () => {
    expect(formatNumber(4812330)).toBe("4,812,330");
    expect(formatNumber("12345678901234567890.123456789")).toBe("12,345,678,901,234,567,890.123456789");
    expect(formatNumber(-1200.5)).toBe("-1,200.5");
    expect(formatNumber("n/a")).toBe("n/a");
  });
});

describe("columnDistribution", () => {
  it("puts both ends of a large range in the larger end's unit", () => {
    const rows = [[402880.1], [4812330]];
    const strip = columnDistribution(rows, 0, "number");
    expect(strip.note).toBe("0.40M – 4.81M");
    expect(strip.bins).toHaveLength(6);
    expect(strip.bins?.reduce((sum, count) => sum + count, 0)).toBe(2);
  });

  it("keeps small fractions readable", () => {
    const strip = columnDistribution([[0.012], [0.084]], 0, "number");
    expect(strip.note).toBe("0.012 – 0.084");
    expect(columnDistribution([[183.46], [270.14]], 0, "number").note).toBe("183 – 270");
  });

  it("describes dates by range and text by distinct values", () => {
    const dates = columnDistribution([["2026-07-01"], ["2026-07-02"], ["2026-07-02"]], 0, "date");
    expect(dates.note).toBe("Jul 1 – Jul 2");
    expect(columnDistribution([["a"], ["b"], ["a"]], 0, "text")).toEqual({ bins: null, note: "2 unique" });
    expect(columnDistribution([[null]], 0, "text")).toEqual({ bins: null, note: "All null" });
  });
});

describe("formatHistoryTime", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  it("says how long ago a query ran", () => {
    expect(formatHistoryTime("2026-12-01T11:59:40Z", now)).toBe("Just now");
    expect(formatHistoryTime("2026-12-01T11:51:00Z", now)).toBe("9 min ago");
    expect(formatHistoryTime("2026-12-01T09:00:00Z", now)).toBe("3 h ago");
    expect(formatHistoryTime("", now)).toBe("");
    expect(formatHistoryTime("2026-11-20T09:00:00Z", now)).not.toContain("ago");
  });
});
