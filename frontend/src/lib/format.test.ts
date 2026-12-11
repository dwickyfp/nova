import { describe, expect, it } from "vitest";
import { formatDuration } from "./format";

// The frames print durations as "48s", "1.4s", "1m 03s" (52 Data Loads, Astro tool calls).
describe("formatDuration", () => {
  it("keeps milliseconds under a second", () => {
    expect(formatDuration(850)).toBe("850ms");
  });

  it("shows one decimal under ten seconds and whole seconds after", () => {
    expect(formatDuration(1_400)).toBe("1.4s");
    expect(formatDuration(2_000)).toBe("2s");
    expect(formatDuration(48_000)).toBe("48s");
    expect(formatDuration(48_004)).toBe("48s");
  });

  it("keeps two-digit seconds and minutes once a larger unit shows", () => {
    expect(formatDuration(63_000)).toBe("1m 03s");
    expect(formatDuration(59_700)).toBe("1m 00s");
    expect(formatDuration(3_900_000)).toBe("1h 05m");
  });

  it("shows a dash with no value", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(Number.NaN)).toBe("—");
  });
});
