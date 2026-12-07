import { beforeEach, describe, expect, it } from "vitest";

import { readColumnFormats, withFormat, writeColumnFormat } from "./column-format";
import { profileRows } from "./query-progress";

describe("column formats (02h, 02q)", () => {
  beforeEach(() => localStorage.clear());

  it("dresses a number as money or a percent", () => {
    expect(withFormat("100k", { kind: "currency", currency: "USD" })).toBe("$100k");
    expect(withFormat("-412.4k", { kind: "currency", currency: "USD" })).toBe("−$412.4k");
    expect(withFormat("8.4", { kind: "percent" })).toBe("8.4%");
    expect(withFormat("12", undefined)).toBe("12");
    expect(withFormat("12", { kind: "number" })).toBe("12");
  });

  it("keeps a file's formats per column and drops Number as the default", () => {
    writeColumnFormat("f-orders", "REVENUE", { kind: "currency", currency: "USD" });
    expect(readColumnFormats("f-orders")).toEqual({ REVENUE: { kind: "currency", currency: "USD" } });
    expect(readColumnFormats("f-other")).toEqual({});
    writeColumnFormat("f-orders", "REVENUE", { kind: "number" });
    expect(readColumnFormats("f-orders")).toEqual({});
  });

  it("ignores stored values it does not know", () => {
    localStorage.setItem(
      "lakespace.workspaces.column-formats.f-orders",
      JSON.stringify({ A: { kind: "currency", currency: "XXX" }, B: { kind: "percent" }, C: "bad" }),
    );
    expect(readColumnFormats("f-orders")).toEqual({ B: { kind: "percent" } });
  });
});

describe("query profile (02n)", () => {
  it("lists only the fields the engine recorded", () => {
    expect(profileRows(null)).toEqual([]);
    expect(profileRows({ state: "succeeded", pool: "default", rows_scanned: 4_900_000, bytes_read: 312_000_000 })).toEqual([
      ["State", "Succeeded"],
      ["Pool", "default"],
      ["Rows scanned", (4_900_000).toLocaleString()],
      ["Data read", "312 MB"],
    ]);
  });
});
