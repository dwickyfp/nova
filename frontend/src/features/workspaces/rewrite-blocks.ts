import type { ProposedRewrite } from "@/features/assistant/query-attach";

export type DiffLine = {
  kind: "removed" | "added" | "context";
  /** Line number in the current SQL; absent for an added line. */
  old?: number;
  /** Line number in the suggested SQL; absent for a removed line. */
  new?: number;
  text: string;
};

export type DiffBlock = { key: string; line: number; rows: DiffLine[] };

/**
 * Unified rows per change, as a code review shows them: one unchanged line
 * above, the lines it replaces, the lines it adds, one unchanged line below.
 * An unchanged line already shown below the previous change is not repeated,
 * and each block is labelled with its line in the suggested SQL.
 */
export function rewriteBlocks(rewrite: ProposedRewrite): DiffBlock[] {
  const source = rewrite.sourceContent.split("\n");
  let offset = 0;
  let lastShown = 0;
  return rewrite.hunks.map((hunk, index) => {
    const inserting = hunk.kind === "insert";
    // Last unchanged line before the change and first one after it (1-based).
    const before = inserting ? hunk.startLine : hunk.startLine - 1;
    const after = inserting ? hunk.startLine + 1 : hunk.endLine + 1;
    const removed: DiffLine[] = inserting
      ? []
      : source.slice(hunk.startLine - 1, hunk.endLine).map((text, line) => ({
          kind: "removed",
          old: hunk.startLine + line,
          text,
        }));
    const added: DiffLine[] = hunk.lines.map((text, line) => ({
      kind: "added",
      new: before + 1 + offset + line,
      text,
    }));
    const firstNew = before + 1 + offset;
    const rows: DiffLine[] = [];
    if (before >= 1 && before <= source.length && before !== lastShown)
      rows.push({ kind: "context", old: before, new: before + offset, text: source[before - 1] });
    rows.push(...removed, ...added);
    offset += added.length - removed.length;
    if (after >= 1 && after <= source.length) {
      rows.push({ kind: "context", old: after, new: after + offset, text: source[after - 1] });
      lastShown = after;
    }
    return { key: `${hunk.startLine}-${index}`, line: Math.max(1, firstNew), rows };
  });
}

/** What the person decided for one change of a suggestion. */
export type HunkDecision = "accepted" | "rejected";

export type ReviewLine = DiffLine & {
  /** The change this line belongs to, for removed and added lines still undecided. */
  hunk?: number;
  /** First line of an undecided change: it carries Reject and Accept. */
  first?: boolean;
  /** Characters of a one-line replacement that changed, on its removed line. */
  changed?: [number, number];
};

/** Start and end of the part of `before` that differs from `after`. */
function changedRange(before: string, after: string): [number, number] | undefined {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  return start < before.length - end ? [start, before.length - end] : undefined;
}

/**
 * The whole file as the inline review shows it (frame 02b): unchanged lines
 * with both line numbers, and each undecided change as its removed lines over
 * its added ones. A rejected change shows the current lines, an accepted one
 * the suggested lines.
 */
export function reviewLines(
  rewrite: ProposedRewrite,
  decisions: Record<number, HunkDecision> = {},
): ReviewLine[] {
  const source = rewrite.sourceContent.split("\n");
  const order = rewrite.hunks.map((hunk, index) => ({ hunk, index })).sort((a, b) => a.hunk.startLine - b.hunk.startLine);
  const rows: ReviewLine[] = [];
  let next = 1;
  const added = (lines: string[], index: number | undefined, first: boolean) =>
    lines.forEach((text, at) => rows.push({ kind: index === undefined ? "context" : "added", new: next++, text, hunk: index, first: first && at === 0 }));
  const inserts = (after: number) => {
    for (const { hunk, index } of order) {
      if (hunk.kind !== "insert" || hunk.startLine !== after) continue;
      if (decisions[index] === "rejected") continue;
      added(hunk.lines, decisions[index] ? undefined : index, true);
    }
  };
  inserts(0);
  for (let line = 1; line <= source.length; line++) {
    const found = order.find(({ hunk }) => hunk.kind !== "insert" && hunk.startLine === line);
    if (!found) {
      rows.push({ kind: "context", old: line, new: next++, text: source[line - 1] });
      inserts(line);
      continue;
    }
    const { hunk, index } = found;
    const decision = decisions[index];
    const removed = source.slice(hunk.startLine - 1, hunk.endLine);
    if (decision === "rejected") {
      removed.forEach((text, at) => rows.push({ kind: "context", old: line + at, new: next++, text }));
    } else if (decision === "accepted") {
      added(hunk.lines, undefined, false);
    } else {
      const oneLine = removed.length === 1 && hunk.lines.length === 1;
      removed.forEach((text, at) =>
        rows.push({
          kind: "removed",
          old: line + at,
          text,
          hunk: index,
          first: at === 0,
          changed: oneLine ? changedRange(text, hunk.lines[0]) : undefined,
        }),
      );
      added(hunk.lines, index, removed.length === 0);
    }
    line = hunk.endLine;
    inserts(line);
  }
  return rows;
}
