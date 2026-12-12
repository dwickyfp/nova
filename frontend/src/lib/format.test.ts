import { describe, expect, it } from "vitest";
import { formatDuration, formatSeconds } from "./format";

// The frames print durations as "212 ms", "1.4 s", "1m 03s" (01 Home, 51 Queries, 52 Data Loads).
describe("formatDuration", () => {
  it("keeps milliseconds under a second, with a space before the unit", () => {
    expect(formatDuration(0)).toBe("0 ms");
    expect(formatDuration(850)).toBe("850 ms");
    expect(formatDuration(434.8)).toBe("435 ms");
  });

  it("rounds into seconds rather than printing 1000 ms", () => {
    expect(formatDuration(999.6)).toBe("1 s");
  });

  it("shows seconds with one decimal under a minute", () => {
    expect(formatDuration(1_400)).toBe("1.4 s");
    expect(formatDuration(2_000)).toBe("2 s");
    expect(formatDuration(48_000)).toBe("48 s");
    expect(formatDuration(48_520)).toBe("48.5 s");
    expect(formatDuration(59_700)).toBe("59.7 s");
  });

  it("keeps two-digit seconds and minutes once a larger unit shows", () => {
    expect(formatDuration(59_960)).toBe("1m 00s");
    expect(formatDuration(63_000)).toBe("1m 03s");
    expect(formatDuration(3_900_000)).toBe("1h 05m");
  });

  it("shows a dash with no value or a negative span", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(undefined)).toBe("—");
    expect(formatDuration(Number.NaN)).toBe("—");
    expect(formatDuration(-5)).toBe("—");
  });
});

describe("formatSeconds", () => {
  it("prints a span in seconds in the same format", () => {
    expect(formatSeconds(0.25)).toBe("250 ms");
    expect(formatSeconds(45)).toBe("45 s");
    expect(formatSeconds(125)).toBe("2m 05s");
    expect(formatSeconds(null)).toBe("—");
  });
});
