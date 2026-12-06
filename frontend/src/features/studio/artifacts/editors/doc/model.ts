/**
 * The Doc body (`doc/1`): an ordered list of blocks. Text blocks hold spans
 * with marks; a chart block holds a native chart definition that is read with
 * the viewer's role when the doc opens, never its rows.
 */
import type { ChartDefinition } from "@/features/native-dataviz/contracts";
import type { ArtifactContent, ChangeRun } from "../../editor-contract";

export type DocMark = "bold" | "italic" | "underline" | "strike" | "highlight";
export type DocSpan = { text: string; marks?: DocMark[]; link?: string };
export type TextBlockType = "title" | "meta" | "heading" | "paragraph" | "bullet" | "numbered" | "quote";
export type TextBlock = { block_id: string; type: TextBlockType; spans: DocSpan[] };
export type ChartBlock = { block_id: string; type: "chart"; binding_id: string; chart: ChartDefinition };
export type TableBlock = { block_id: string; type: "table"; rows: string[][] };
export type DocBlock = TextBlock | ChartBlock | TableBlock;
export type DocBody = { blocks: DocBlock[] };

export const isText = (block: DocBlock): block is TextBlock => block.type !== "chart" && block.type !== "table";

export function docBody(content: ArtifactContent | { body: Record<string, unknown> }): DocBody {
  const blocks = (content.body as Partial<DocBody>).blocks;
  return { blocks: Array.isArray(blocks) ? blocks : [] };
}

export function newBlockId() {
  return `b-${crypto.randomUUID().slice(0, 8)}`;
}

export function emptyDoc(): ArtifactContent<"doc"> {
  return {
    kind: "doc", schema: "doc/1", bindings: [],
    body: { blocks: [
      { block_id: newBlockId(), type: "title", spans: [{ text: "Untitled doc" }] },
      { block_id: newBlockId(), type: "paragraph", spans: [{ text: "" }] },
    ] },
  };
}

export const plain = (spans: readonly DocSpan[]) => spans.map((s) => s.text).join("");

function same(a: DocSpan, b: DocSpan) {
  return (a.link ?? "") === (b.link ?? "") && [...(a.marks ?? [])].sort().join() === [...(b.marks ?? [])].sort().join();
}

/** Merge neighbouring spans with the same marks and drop empty ones (one empty span stays for an empty block). */
export function normalize(spans: readonly DocSpan[]): DocSpan[] {
  const out: DocSpan[] = [];
  for (const span of spans) {
    if (!span.text) continue;
    const last = out[out.length - 1];
    if (last && same(last, span)) last.text += span.text;
    else out.push({ ...span, marks: span.marks?.length ? [...span.marks] : undefined });
  }
  return out.length ? out.map((s) => (s.marks ? s : { text: s.text, ...(s.link ? { link: s.link } : {}) })) : [{ text: "" }];
}

/** Cut spans at character offsets so [start, end) is covered by whole spans. */
function split(spans: readonly DocSpan[], at: number[]): DocSpan[] {
  const out: DocSpan[] = [];
  let pos = 0;
  for (const span of spans) {
    let rest = span.text;
    let from = pos;
    for (const cut of at) {
      if (cut > from && cut < from + rest.length) {
        out.push({ ...span, text: rest.slice(0, cut - from) });
        rest = rest.slice(cut - from);
        from = cut;
      }
    }
    out.push({ ...span, text: rest });
    pos += span.text.length;
  }
  return out;
}

function eachIn(spans: DocSpan[], start: number, end: number, fn: (span: DocSpan) => DocSpan) {
  let pos = 0;
  return spans.map((span) => {
    const s = pos;
    pos += span.text.length;
    return s >= start && pos <= end && span.text ? fn(span) : span;
  });
}

/** Turn a mark on for [start, end), or off when the whole range already has it. */
export function toggleMark(spans: readonly DocSpan[], start: number, end: number, mark: DocMark): DocSpan[] {
  if (end <= start) return [...spans];
  const parts = split(spans, [start, end]);
  let pos = 0;
  const covered = parts.filter((span) => { const s = pos; pos += span.text.length; return s >= start && pos <= end && span.text; });
  const on = !covered.every((span) => span.marks?.includes(mark));
  return normalize(eachIn(parts, start, end, (span) => ({
    ...span, marks: on ? [...new Set([...(span.marks ?? []), mark])] : (span.marks ?? []).filter((m) => m !== mark),
  })));
}

export function setLink(spans: readonly DocSpan[], start: number, end: number, href: string | null): DocSpan[] {
  if (end <= start) return [...spans];
  return normalize(eachIn(split(spans, [start, end]), start, end, (span) => {
    const { link: _old, ...rest } = span;
    return href ? { ...rest, link: href } : rest;
  }));
}

/** Marks shared by every character in [start, end) (or the character before a collapsed caret). */
export function marksAt(spans: readonly DocSpan[], start: number, end: number): Set<DocMark> {
  let pos = 0;
  let result: Set<DocMark> | null = null;
  const from = end > start ? start : Math.max(0, start - 1);
  const to = end > start ? end : start;
  for (const span of spans) {
    const s = pos;
    pos += span.text.length;
    if (pos <= from || s >= to || !span.text) continue;
    const marks: ReadonlySet<DocMark> = new Set<DocMark>((span.marks ?? []) as DocMark[]);
    const keep: DocMark[] = [];
    if (result) for (const m of result as Set<DocMark>) if (marks.has(m)) keep.push(m);
    result = result ? new Set<DocMark>(keep) : new Set<DocMark>(marks);
  }
  return result ?? new Set();
}

/** Replace the text of a block while keeping the marks of everything outside the edited part. */
export function retext(spans: readonly DocSpan[], next: string): DocSpan[] {
  const old = plain(spans);
  if (old === next) return [...spans];
  let p = 0;
  while (p < old.length && p < next.length && old[p] === next[p]) p++;
  let s = 0;
  while (s < old.length - p && s < next.length - p && old[old.length - 1 - s] === next[next.length - 1 - s]) s++;
  const inserted = next.slice(p, next.length - s);
  const parts = split(spans, [p, old.length - s]);
  const out: DocSpan[] = [];
  let pos = 0;
  let placed = false;
  for (const span of parts) {
    const start = pos;
    pos += span.text.length;
    if (start >= p && pos <= old.length - s && span.text) {
      if (!placed) { out.push({ ...span, text: inserted }); placed = true; }
      continue;
    }
    if (!placed && start === p && pos > start && inserted) {
      // Typing at the start of a span takes the marks of the span before it.
      const prev = out[out.length - 1];
      out.push(prev ? { ...prev, text: inserted } : { ...span, text: inserted });
      placed = true;
    }
    out.push(span);
  }
  if (!placed && inserted) {
    const prev = out[out.length - 1];
    out.push(prev ? { ...prev, text: inserted } : { text: inserted });
  }
  return normalize(out);
}

/** Split a block's spans at a character offset (Enter). */
export function splitAt(spans: readonly DocSpan[], offset: number): [DocSpan[], DocSpan[]] {
  const parts = split(spans, [offset]);
  let pos = 0;
  const head: DocSpan[] = [];
  const tail: DocSpan[] = [];
  for (const span of parts) { (pos < offset ? head : tail).push(span); pos += span.text.length; }
  return [normalize(head), normalize(tail)];
}

/**
 * Word-level difference between two texts, as change runs: the words only in
 * `before` are deleted, the words only in `after` inserted. A lone shared word
 * between two changes ("of") is folded into them, so a rewritten clause reads
 * as one deletion followed by one insertion.
 */
export function diffWords(before: string, after: string): ChangeRun[] {
  const a = before.match(/\S+|\s+/g) ?? [];
  const b = after.match(/\S+|\s+/g) ?? [];
  const n = a.length, m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  type Tok = { t: string; mark: "plain" | "insert" | "delete" | "both" };
  const toks: Tok[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { toks.push({ t: a[i], mark: "plain" }); i++; j++; }
    else if (i < n && (j >= m || lcs[i + 1][j] >= lcs[i][j + 1])) { toks.push({ t: a[i], mark: "delete" }); i++; }
    else { toks.push({ t: b[j], mark: "insert" }); j++; }
  }
  const word = (k: number) => !/^\s+$/.test(toks[k].t);
  const near = (k: number, step: number) => { for (let x = k + step; x >= 0 && x < toks.length; x += step) if (word(x)) return toks[x]; return null; };
  toks.forEach((tok, k) => {
    if (tok.mark !== "plain" || !word(k)) return;
    const prev = near(k, -1), next = near(k, 1);
    if (prev && next && prev.mark !== "plain" && next.mark !== "plain") tok.mark = "both";
  });
  const runs: ChangeRun[] = [];
  const push = (text: string, mark: ChangeRun["mark"]) => {
    if (!text) return;
    const last = runs[runs.length - 1];
    if (last && last.mark === mark) last.text += text; else runs.push({ text, mark });
  };
  let k = 0;
  while (k < toks.length) {
    if (toks[k].mark === "plain" && (word(k) || !toks.slice(k).some((t) => t.mark !== "plain"))) { push(toks[k].t, "plain"); k++; continue; }
    // A changed segment runs to the next shared word.
    let end = k;
    while (end < toks.length && !(toks[end].mark === "plain" && word(end))) end++;
    const seg = toks.slice(k, end);
    if (!seg.some((t) => t.mark !== "plain")) { seg.forEach((t) => push(t.t, "plain")); k = end; continue; }
    const del = seg.filter((t) => t.mark !== "insert").map((t) => t.t).join("");
    const ins = seg.filter((t) => t.mark !== "delete").map((t) => t.t).join("");
    // Spaces at the segment's edges stay plain: from the side that has words, or from both when both do.
    const edge = !del.trim() ? ins : !ins.trim() ? del : del.length <= ins.length ? del : ins;
    const lead = edge.match(/^\s*/)![0];
    const trail = edge.match(/\s*$/)![0];
    const d = del.trim(), s = ins.trim();
    push(lead, "plain");
    push(d, "delete");
    if (d && s) push(" ", "plain");
    push(s, "insert");
    push(trail, "plain");
    k = end;
  }
  return runs;
}
