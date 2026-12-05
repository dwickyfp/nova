import { describe, expect, it } from "vitest";
import { valueAxis } from "./chart-visualization";

describe("valueAxis", () => {
  it("reads 0, 100k … 400k with room to 450k for frame 02h's 421k peak", () => {
    expect(valueAxis([338_000, 421_000, 282_000])).toEqual({
      ticks: [0, 100_000, 200_000, 300_000, 400_000],
      domain: [0, 450_000],
    });
  });

  it("keeps at most five steps and uses 2.5 steps when they fit", () => {
    expect(valueAxis([3])).toEqual({ ticks: [0, 1, 2, 3], domain: [0, 3] });
    expect(valueAxis([11])?.ticks).toEqual([0, 2.5, 5, 7.5, 10]);
    expect(valueAxis([0.42])?.ticks).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
  });

  it("leaves negative or empty data to the chart library", () => {
    expect(valueAxis([-1, 4])).toBeNull();
    expect(valueAxis([])).toBeNull();
    expect(valueAxis([0, 0])).toBeNull();
  });
});
