import { describe, expect, it } from "vitest";
import { keywordCompletions, SQL_KEYWORDS } from "./sql-keywords";

describe("SQL keywords", () => {
  it("lists each keyword once", () => {
    expect(new Set(SQL_KEYWORDS).size).toBe(SQL_KEYWORDS.length);
    expect(keywordCompletions("DESC").map((item) => item.label)).toEqual([
      "DESC",
      "DESCRIBE TABLE",
      "DESCRIBE VIEW",
      "DESCRIBE QUERY",
      "DESCRIBE SESSION",
    ]);
  });

  // D8: the engine is the LakeSpace engine; StarRocks-only statements are not offered.
  it("offers only statements the LakeSpace engine parses", () => {
    for (const starrocks of ["SHOW CATALOGS", "SHOW BACKENDS", "SHOW FRONTENDS", "SHOW PROCESSLIST", "LOAD LABEL", "ADMIN SET", "BITMAP_UNION", "CREATE MATERIALIZED VIEW"])
      expect(SQL_KEYWORDS).not.toContain(starrocks);
    expect(SQL_KEYWORDS).toEqual(expect.arrayContaining(["SHOW TABLES", "SHOW DYNAMIC TABLES", "CREATE DYNAMIC TABLE", "USE ROLE", "ORDER BY"]));
    expect(keywordCompletions("show c").map((item) => item.label)).toEqual(["SHOW CONNECTIONS", "SHOW COLUMNS"]);
  });
});
