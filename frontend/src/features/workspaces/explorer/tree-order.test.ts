import { describe, expect, it } from "vitest";
import type { WorkspaceEntry } from "../types";
import { childrenOf } from "./tree-data";
import { moveAmong, stepAmong } from "./tree-order";

const entry = (id: string, name: string, parent: string, type: "file" | "folder" = "file") =>
  ({ id, name, parent_path: parent, path: parent ? `${parent}/${name}` : name, entry_type: type }) as WorkspaceEntry;

const ENTRIES = [
  entry("fin", "Finance", "", "folder"),
  entry("ml", "ML", "", "folder"),
  entry("sales", "Sales", "", "folder"),
  entry("notes", "notes.sql", ""),
];

describe("tree order", () => {
  it("keeps folders first, then names, when nothing was arranged", () => {
    expect(childrenOf(ENTRIES, "").map((item) => item.name)).toEqual(["Finance", "ML", "Sales", "notes.sql"]);
  });

  it("follows the arranged order and puts entries it does not list after it", () => {
    const order = ["sales", "ml", "gone"];
    expect(childrenOf(ENTRIES, "", order).map((item) => item.name)).toEqual(["Sales", "ML", "Finance", "notes.sql"]);
  });

  it("moves an entry before or after another", () => {
    expect(moveAmong(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(moveAmong(["a", "b", "c"], "a", "b", "after")).toEqual(["b", "a", "c"]);
    expect(moveAmong(["a", "b"], "a", "missing", "after")).toEqual(["a", "b"]);
  });

  it("steps an entry one place and stops at either end", () => {
    expect(stepAmong(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(stepAmong(["a", "b", "c"], "c", 1)).toEqual(["a", "b", "c"]);
  });
});
