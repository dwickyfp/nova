import { highlightExplorerSql } from "./sql-highlighter";

export function SqlCodeBlock({
  source,
  label = "SQL",
  inset = false,
  numbers = true,
}: {
  source: string;
  label?: string;
  /** Kit `code` with `p: [10, 12]` (definition cards, 04j/04p); otherwise `[12, 0]` (04e). */
  inset?: boolean;
  /** Kit `code` with `numbers: false` (06's file query) leaves out the number column. */
  numbers?: boolean;
}) {
  const highlighted = highlightExplorerSql(source);
  const lineCount = source.split("\n").length;

  // Line numbers sit in their own gutter so the code keeps exactly the source text.
  // Kit `code`: 18 px rows of Mono, a 36 px number column and a 16 px gutter.
  return (
    <div
      className={`flex overflow-hidden rounded-xl border border-border bg-subtle type-mono leading-[18px] ${inset ? "px-3 py-2.5" : "py-3"}`}
    >
      {numbers ? (
        <div aria-hidden className="w-9 shrink-0 text-right text-disabled select-none">
          {Array.from({ length: lineCount }, (_, i) => (
            <div key={i}>{i + 1}</div>
          ))}
        </div>
      ) : null}
      <pre
        aria-label={`${label} syntax highlighted code`}
        className={`sql-code-block hljs min-w-0 flex-1 overflow-x-auto ${numbers ? "ps-4 pe-4" : ""}`}
      >
        {highlighted ? (
          <code dangerouslySetInnerHTML={{ __html: highlighted }} />
        ) : (
          <code>{source}</code>
        )}
      </pre>
    </div>
  );
}
