import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Check, MessageSquare } from "./icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ProposedRewrite } from "@/features/assistant/query-attach";
import { reviewLines, type HunkDecision, type ReviewLine } from "./rewrite-blocks";

const KEYWORD =
  /^(select|from|where|and|or|not|join|left|right|inner|outer|full|on|group|by|order|having|limit|as|distinct|count|sum|avg|min|max|case|when|then|else|end|in|is|null|union|all|with|insert|into|update|delete|set|values|desc|asc|between|like)$/i;

/** SQL colours for one line, as the editor paints them. */
function highlight(text: string): ReactNode[] {
  const parts = text.split(/(--.*$|'[^']*'|\s+|,|\(|\)|;)/).filter(Boolean);
  return parts.map((part, index) => {
    const tone = part.startsWith("--")
      ? "text-code-comment"
      : part.startsWith("'")
        ? "text-code-string"
        : KEYWORD.test(part)
          ? "text-code-keyword"
          : /^\d+(\.\d+)?$/.test(part)
            ? "text-code-number"
            : null;
    return tone ? (
      <span key={index} className={tone}>
        {part}
      </span>
    ) : (
      part
    );
  });
}

function Code({ row }: { row: ReviewLine }) {
  if (!row.changed) return <>{highlight(row.text)}</>;
  const [start, end] = row.changed;
  return (
    <>
      {highlight(row.text.slice(0, start))}
      <span className="rounded-[3px] bg-diff-removed-strong">{highlight(row.text.slice(start, end))}</span>
      {highlight(row.text.slice(end))}
    </>
  );
}

/**
 * Astro's suggestion reviewed in the file itself (frame 02b): a review bar
 * with the counts, the changes one after another, Reject all and Accept all;
 * then every line of the file, each change with its own Reject and Accept.
 * When every change is decided, the accepted ones go into the file.
 */
export function InlineRewriteReview({
  rewrite,
  onRejectAll,
  onAccept,
}: {
  rewrite: ProposedRewrite;
  /** Nothing of the suggestion goes into the file. */
  onRejectAll: () => void;
  /** These changes (indexes into rewrite.hunks) go into the file. */
  onAccept: (hunks: number[]) => void;
}) {
  const [decisions, setDecisions] = useState<Record<number, HunkDecision>>({});
  const [focus, setFocus] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setDecisions({});
    setFocus(0);
  }, [rewrite]);

  const rows = useMemo(() => reviewLines(rewrite, decisions), [rewrite, decisions]);
  const all = reviewLines(rewrite);
  const addedCount = all.filter((row) => row.kind === "added").length;
  const removedCount = all.filter((row) => row.kind === "removed").length;
  const total = rewrite.hunks.length;
  const pending = rewrite.hunks.map((_, index) => index).filter((index) => !decisions[index]);
  const at = Math.min(focus, Math.max(0, pending.length - 1));

  const accepted = (next: Record<number, HunkDecision>) =>
    Object.entries(next)
      .filter(([, value]) => value === "accepted")
      .map(([index]) => Number(index));
  const decide = (index: number, decision: HunkDecision) => {
    const next = { ...decisions, [index]: decision };
    if (rewrite.hunks.every((_, hunk) => next[hunk])) {
      const keep = accepted(next);
      if (keep.length) onAccept(keep);
      else onRejectAll();
      return;
    }
    setDecisions(next);
  };
  const go = (step: number) => {
    const target = Math.max(0, Math.min(pending.length - 1, at + step));
    setFocus(target);
    listRef.current
      ?.querySelector(`[data-hunk-start="${pending[target]}"]`)
      ?.scrollIntoView({ block: "nearest" });
  };

  return (
    <section aria-label="Suggested changes from Astro" className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex h-9 shrink-0 items-center gap-2 border-y border-border bg-lake-subtle pr-2 pl-3">
        <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-md bg-tile-lake-bg text-tile-lake">
          <MessageSquare className="size-3.5" />
        </span>
        <p className="type-body-medium text-foreground">
          Astro suggested {total} {total === 1 ? "change" : "changes"}
        </p>
        <span className="type-caption text-status-success tabular-nums">+{addedCount}</span>
        <span className="type-caption text-status-danger tabular-nums">−{removedCount}</span>
        <span className="flex-1" />
        {pending.length ? (
          <span className="type-caption text-muted-foreground tabular-nums">
            {total - pending.length + at + 1} of {total}
          </span>
        ) : null}
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Previous change" disabled={at <= 0} onClick={() => go(-1)}>
          <ArrowUp />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="Next change"
          disabled={at >= pending.length - 1}
          onClick={() => go(1)}
        >
          <ArrowDown />
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => {
            const keep = accepted(decisions);
            if (keep.length) onAccept(keep);
            else onRejectAll();
          }}
        >
          Reject all
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={() => onAccept(rewrite.hunks.map((_, index) => index).filter((index) => decisions[index] !== "rejected"))}
        >
          <Check />
          Accept all
        </Button>
      </div>

      <div ref={listRef} role="list" aria-label="Changes in the file" className="min-h-0 flex-1 overflow-auto py-1.5 font-mono text-[11px] leading-[18px] [font-variant-ligatures:none]">
        {rows.map((row, index) => (
          <div
            key={`${row.kind}-${row.old ?? ""}-${row.new ?? ""}-${index}`}
            role="listitem"
            data-hunk-start={row.first ? row.hunk : undefined}
            className={cn(
              "flex h-[18px] w-max min-w-full items-center",
              row.kind === "removed" && "bg-status-danger-bg",
              row.kind === "added" && "bg-lake-subtle",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "h-full w-[3px] shrink-0",
                row.kind === "removed" && "bg-status-danger",
                row.kind === "added" && "bg-lake",
              )}
            />
            <span aria-hidden className="w-[30px] shrink-0 text-right text-disabled tabular-nums">{row.old}</span>
            <span aria-hidden className="w-[34px] shrink-0 text-right text-disabled tabular-nums">{row.new}</span>
            <span
              aria-hidden
              className={cn(
                "ml-1 w-4 shrink-0 text-center",
                row.kind === "removed" && "text-status-danger",
                row.kind === "added" && "text-lake",
              )}
            >
              {row.kind === "removed" ? "−" : row.kind === "added" ? "+" : ""}
            </span>
            <span className="flex-1 whitespace-pre pr-3 text-foreground">
              {row.kind === "context" ? null : (
                <span className="sr-only">{row.kind === "removed" ? "Removed: " : "Added: "}</span>
              )}
              <Code row={row} />
            </span>
            {row.first && row.hunk !== undefined ? (
              <span className="sticky right-0 flex shrink-0 gap-0.5 pr-2 font-sans">
                <button
                  type="button"
                  aria-label={`Reject change ${row.hunk + 1}`}
                  onClick={() => decide(row.hunk!, "rejected")}
                  className="flex h-4 items-center rounded-[4px] border border-border bg-surface px-1.5 type-caption text-ink-secondary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Reject
                </button>
                <button
                  type="button"
                  aria-label={`Accept change ${row.hunk + 1}`}
                  onClick={() => decide(row.hunk!, "accepted")}
                  className="flex h-4 items-center rounded-[4px] border border-border bg-surface px-1.5 type-caption text-status-success outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Accept
                </button>
              </span>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}
