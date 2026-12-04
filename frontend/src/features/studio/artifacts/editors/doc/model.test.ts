import { describe, expect, it } from "vitest";
import { diffWords, marksAt, normalize, retext, setLink, splitAt, toggleMark } from "./model";

describe("doc model", () => {
  it("reads a rewritten clause as one deletion then one insertion", () => {
    const runs = diffWords(
      "Refunds in Surabaya rose sharply in the last two weeks of November, mostly because of damaged goods.",
      "Refunds in Surabaya rose 18% week over week in the last two weeks of November, driven by late deliveries from one supplier, PT Sinar Logistik. Damaged goods stayed flat at 2.1% of orders.",
    );
    expect(runs).toEqual([
      { text: "Refunds in Surabaya rose ", mark: "plain" },
      { text: "sharply", mark: "delete" },
      { text: " ", mark: "plain" },
      { text: "18% week over week", mark: "insert" },
      { text: " in the last two weeks of November, ", mark: "plain" },
      { text: "mostly because of damaged goods.", mark: "delete" },
      { text: " ", mark: "plain" },
      { text: "driven by late deliveries from one supplier, PT Sinar Logistik. Damaged goods stayed flat at 2.1% of orders.", mark: "insert" },
    ]);
  });

  it("returns plain text when nothing changed", () => {
    expect(diffWords("Same words here.", "Same words here.")).toEqual([{ text: "Same words here.", mark: "plain" }]);
  });

  it("toggles a mark over a range and back", () => {
    const bold = toggleMark([{ text: "Hello world" }], 6, 11, "bold");
    expect(bold).toEqual([{ text: "Hello " }, { text: "world", marks: ["bold"] }]);
    expect(marksAt(bold, 6, 11).has("bold")).toBe(true);
    expect(toggleMark(bold, 6, 11, "bold")).toEqual([{ text: "Hello world" }]);
  });

  it("keeps marks outside an edit and links a range", () => {
    const spans = [{ text: "Hello " }, { text: "world", marks: ["bold" as const] }];
    expect(retext(spans, "Hello big world")).toEqual([{ text: "Hello big " }, { text: "world", marks: ["bold"] }]);
    expect(retext(spans, "Hello worlds")).toEqual([{ text: "Hello " }, { text: "worlds", marks: ["bold"] }]);
    expect(setLink([{ text: "see the sheet" }], 8, 13, "https://example.test")).toEqual([{ text: "see the " }, { text: "sheet", link: "https://example.test" }]);
  });

  it("splits a block at the caret", () => {
    expect(splitAt([{ text: "One two" }], 3)).toEqual([[{ text: "One" }], [{ text: " two" }]]);
    expect(normalize([{ text: "" }])).toEqual([{ text: "" }]);
  });
});
