// LakeSpace's fields on each Monaco suggestion, read by SqlCompletionPopover (02r).

/** What a suggestion is, for its glyph and the caption on the right. */
export type CompletionKind =
  | "table"
  | "view"
  | "materialized view"
  | "function"
  | "column"
  | "keyword"
  | "database"
  | "schema"
  | "stage"
  | "folder"
  | "file";

/** Fields LakeSpace adds to each Monaco suggestion; Monaco keeps them on the item. */
export type LakeSpaceCompletionFields = {
  lakespaceKind?: CompletionKind;
  /** The caption on the right: the object kind, a column type, "function". */
  lakespaceHint?: string;
  /** A table or view: where it lives, so the details pane can list its columns. */
  lakespaceRelation?: { catalog: string; database: string; table: string };
  /** A function: its signature and one line on what it does. */
  lakespaceFunction?: { signature: string; description: string };
};

const STAGE_KINDS: Record<string, CompletionKind> = { stage: "stage", stage_folder: "folder", stage_file: "file" };

/** LakeSpace's fields for one completion item: its kind, caption and, for a table, where it lives. */
export function lakespaceCompletionFields(
  item: { label: string; type: string; detail?: string; description?: string },
  where: { catalog: string; database: string },
): LakeSpaceCompletionFields {
  if (item.type === "object") {
    const kind: CompletionKind = item.detail === "view" ? "view" : item.detail === "materialized view" ? "materialized view" : "table";
    return {
      lakespaceKind: kind,
      lakespaceHint: item.detail ?? "table",
      ...(where.database ? { lakespaceRelation: { catalog: where.catalog, database: where.database, table: item.label } } : {}),
    };
  }
  if (item.type === "function")
    return { lakespaceKind: "function", lakespaceHint: "function", lakespaceFunction: { signature: item.detail ?? item.label, description: item.description ?? "" } };
  if (item.type === "column") return { lakespaceKind: "column", lakespaceHint: item.detail ?? "column" };
  if (item.type === "keyword") return { lakespaceKind: "keyword", lakespaceHint: "keyword" };
  if (item.type === "database") return { lakespaceKind: "database", lakespaceHint: "database" };
  if (item.type === "schema") return { lakespaceKind: "schema", lakespaceHint: "database" };
  const stage = STAGE_KINDS[item.type];
  if (stage) return { lakespaceKind: stage };
  return {};
}
