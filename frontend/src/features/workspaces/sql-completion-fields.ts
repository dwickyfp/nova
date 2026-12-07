// Nova's fields on each Monaco suggestion, read by SqlCompletionPopover (02r).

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

/** Fields Nova adds to each Monaco suggestion; Monaco keeps them on the item. */
export type NovaCompletionFields = {
  novaKind?: CompletionKind;
  /** The caption on the right: the object kind, a column type, "function". */
  novaHint?: string;
  /** A table or view: where it lives, so the details pane can list its columns. */
  novaRelation?: { catalog: string; database: string; table: string };
  /** A function: its signature and one line on what it does. */
  novaFunction?: { signature: string; description: string };
};

const STAGE_KINDS: Record<string, CompletionKind> = { stage: "stage", stage_folder: "folder", stage_file: "file" };

/** Nova's fields for one completion item: its kind, caption and, for a table, where it lives. */
export function novaCompletionFields(
  item: { label: string; type: string; detail?: string; description?: string },
  where: { catalog: string; database: string },
): NovaCompletionFields {
  if (item.type === "object") {
    const kind: CompletionKind = item.detail === "view" ? "view" : item.detail === "materialized view" ? "materialized view" : "table";
    return {
      novaKind: kind,
      novaHint: item.detail ?? "table",
      ...(where.database ? { novaRelation: { catalog: where.catalog, database: where.database, table: item.label } } : {}),
    };
  }
  if (item.type === "function")
    return { novaKind: "function", novaHint: "function", novaFunction: { signature: item.detail ?? item.label, description: item.description ?? "" } };
  if (item.type === "column") return { novaKind: "column", novaHint: item.detail ?? "column" };
  if (item.type === "keyword") return { novaKind: "keyword", novaHint: "keyword" };
  if (item.type === "database") return { novaKind: "database", novaHint: "database" };
  if (item.type === "schema") return { novaKind: "schema", novaHint: "database" };
  const stage = STAGE_KINDS[item.type];
  if (stage) return { novaKind: stage };
  return {};
}
