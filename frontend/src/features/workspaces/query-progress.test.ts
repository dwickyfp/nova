import { describe, expect, it } from "vitest";

import { compactBytes, compactCount, progressLine, runningProgress, statisticTiles } from "./query-progress";

describe("query counters (02n, 02o)", () => {
  it("formats counts and bytes the way the frames show them", () => {
    expect(compactCount(4_900_000)).toBe("4.9M");
    expect(compactCount(2_100_000)).toBe("2.1M");
    expect(compactCount(980)).toBe("980");
    expect(compactBytes(312_000_000)).toBe("312 MB");
    expect(compactBytes(134_000_000)).toBe("134 MB");
    expect(compactBytes(512)).toBe("512 B");
  });

  it("writes the running line from the counters it has", () => {
    expect(
      progressLine({ rows_scanned: 2_100_000, estimated_rows: 4_900_000, bytes_read: 134_000_000 }),
    ).toEqual({ text: "2.1M of about 4.9M rows scanned · 134 MB read", share: 2_100_000 / 4_900_000 });
    expect(progressLine({ rows_scanned: 12_000 })).toEqual({ text: "12K rows scanned", share: null });
  });

  it("shows only the tiles the engine reported, and never a cache figure", () => {
    expect(statisticTiles(null)).toEqual([]);
    expect(statisticTiles({ rows_scanned: 4_900_000, bytes_read: 312_000_000, peak_memory_bytes: 96_000_000 })).toEqual([
      ["Rows scanned", "4.9M"],
      ["Data read", "312 MB"],
      ["Peak memory", "96 MB"],
    ]);
    expect(statisticTiles({ rows_scanned: 10, bytes_read: null })).toEqual([["Rows scanned", "10"]]);
  });

  it("takes only the caller's one statement under the running role", () => {
    const progress = { rows_scanned: 5, estimated_rows: 10 };
    expect(runningProgress([{ user: "alice", role: "ANALYST", progress }], "alice", "ANALYST")).toBe(progress);
    expect(runningProgress([{ user: "bob", role: "ANALYST", progress }], "alice", "ANALYST")).toBeNull();
    expect(runningProgress([{ user: "alice", role: "FINANCE", progress }], "alice", "ANALYST")).toBeNull();
    expect(runningProgress([{ user: "alice", role: "ANALYST", progress: null }], "alice", "ANALYST")).toBeNull();
    expect(
      runningProgress(
        [
          { user: "alice", role: "ANALYST", progress },
          { user: "alice", role: "ANALYST", progress },
        ],
        "alice",
        "ANALYST",
      ),
    ).toBeNull();
  });
});
