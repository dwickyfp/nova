import type { ChangeRun } from "../../editor-contract";

/** Words only carry the insert or delete mark; the spaces between them stay plain, as in the design. */
export function MarkedWords({ text, mark }: { text: string; mark: ChangeRun["mark"] }) {
  if (mark === "plain") return <>{text}</>;
  const parts = text.split(/(\s+)/);
  return (
    <span data-change={mark}>
      <span className="sr-only">{mark === "insert" ? "Inserted: " : "Deleted: "}</span>
      {parts.map((part, i) => (/^\s+$/.test(part) || !part ? part : (
        <span key={i} className={mark === "insert" ? "text-lake-strong underline decoration-1 underline-offset-2" : "text-status-danger line-through decoration-1"}>{part}</span>
      )))}
    </span>
  );
}

