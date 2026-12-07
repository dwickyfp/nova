import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { columnName, safeSheetNames, xlsxBlob } from "@/lib/xlsx-writer";

async function reopen(blob: Blob) {
  return XLSX.read(new Uint8Array(await blob.arrayBuffer()), { type: "array", cellStyles: true });
}

describe("workspace Excel export", () => {
  it("preserves column names, Unicode, exact numeric text and worksheet order", async () => {
    const rows = [
      { city: "Jakarta", amount: 12.5, account: "9223372036854775807", note: "日本語" },
      { city: "Bandung", amount: 0, account: "00123", note: "résumé" },
    ];
    const headers = Object.keys(rows[0]);
    const book = await reopen(
      await xlsxBlob([
        { name: "Sales", rows: [headers, ...rows.map((row) => Object.values(row))] },
        { name: "Empty result", rows: [] },
      ]),
    );
    expect(book.SheetNames).toEqual(["Sales", "Empty result"]);
    expect(XLSX.utils.sheet_to_json(book.Sheets.Sales)).toEqual(rows);
    expect(XLSX.utils.sheet_to_json(book.Sheets["Empty result"])).toEqual([]);
  });

  it("keeps formula-shaped user content as text in the saved workbook", async () => {
    const inputs = ["=1+1", "+SUM(1,1)", "-1+2", "@SUM(1,1)", "=HYPERLINK(\"https://example.invalid\")"];
    const book = await reopen(
      await xlsxBlob([{ name: "Query results", rows: [["text"], ...inputs.map((text) => [text])] }]),
    );
    inputs.forEach((value, index) => {
      const cell = book.Sheets["Query results"][`A${index + 2}`];
      expect(cell.t).toBe("s");
      expect(cell.v).toBe(value);
      expect(cell.f).toBeUndefined();
      expect(cell.l).toBeUndefined();
    });
  });

  it("writes booleans, empty cells, XML-special text and wide sheets", async () => {
    const wide = Array.from({ length: 30 }, (_, index) => `c${index}`);
    const book = await reopen(
      await xlsxBlob([
        {
          name: "Mixed <&>",
          rows: [["flag", "gap", "markup"], [true, null, '<a href="x">&amp;</a>\u0001'], wide],
          widths: [10, 10, 40],
        },
      ]),
    );
    const sheet = book.Sheets["Mixed <&>"];
    expect(sheet.A2).toMatchObject({ t: "b", v: true });
    expect(sheet.B2).toBeUndefined();
    expect(sheet.C2.v).toBe('<a href="x">&amp;</a>');
    expect(sheet.AD3.v).toBe("c29");
    expect(sheet["!cols"]?.[2]?.width).toBe(40);
  });

  it("names columns and sheets the way Excel expects", () => {
    expect([0, 25, 26, 51, 52, 701, 702].map(columnName)).toEqual(["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"]);
    expect(safeSheetNames(["Query: a/b", "Query: a/b", ""])).toEqual(["Query a b", "Query a b (2)", "Sheet"]);
  });
});
