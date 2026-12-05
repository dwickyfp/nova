/**
 * Doc artifact editor (AR3). Geometry follows `studio_art.mjs` `arDoc` /
 * `docPage`: a bg/muted canvas, a 600 px page at (24, 20) with padding 36 44
 * and 12 px between blocks, and 228 px suggestion cards in the margin at
 * (638, 100). Astro's changes are drawn as tracked changes (inserted words in
 * lake and underlined, deleted words red and struck) until the person
 * accepts or rejects them.
 */
import {
  Bold, ChartColumn, Check, ChevronDown, Eye, Highlighter, Image, Italic, Link, List, ListOrdered, MessageSquare, Pencil,
  Quote, Redo2, Strikethrough, Table, Underline, Undo2, X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { NativeChart } from "@/features/native-dataviz/charts/native-chart";
import { cn } from "@/lib/utils";
import type { ArtifactChange, ArtifactEditorProps, ArtifactRegion, BodyPatch, ChangeRun } from "../../editor-contract";
import { AstroMark, AstroTag, Caret, toneOf } from "../shared/collab";
import { MarkedWords } from "./marked-words";
import { pendingViews, pointer } from "../shared/patch";
import { EditorToolbar, ToolButton, ToolDivider, ToolSelect } from "../shared/toolbar";
import { useEdits } from "../shared/use-edits";
import {
  diffWords, docBody, isText, marksAt, newBlockId, plain, retext, setLink, splitAt, toggleMark,
  type DocBlock, type DocMark, type DocSpan, type TableBlock, type TextBlock, type TextBlockType,
} from "./model";

type Props = ArtifactEditorProps<"doc">;
type View = "suggesting" | "final" | "original";
type Shown = { block: DocBlock; status: "same" | "changed" | "inserted" | "deleted"; runs: ChangeRun[] | null; index: number };
type Caret = { block: string; start: number; end: number };

const PAGE_X = 24;
const PAGE_Y = 20;
const PAGE_W = 600;
const MARGIN_X = 638;
const MARGIN_Y = 100;

const STYLES: { value: TextBlockType; label: string }[] = [
  { value: "paragraph", label: "Normal text" },
  { value: "title", label: "Title" },
  { value: "heading", label: "Heading" },
  { value: "meta", label: "Small text" },
];

/** "now", "4 s", "3 min" for a margin card. */
function since(iso: string | undefined, now = Date.now()) {
  if (!iso) return null;
  const s = Math.round((now - Date.parse(iso)) / 1000);
  if (s < 2) return "now";
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  return min < 60 ? `${min} min` : `${Math.round(min / 60)} h`;
}

function SpanText({ spans }: { spans: readonly DocSpan[] }) {
  return (
    <>
      {spans.map((span, i) => {
        const marks = new Set(span.marks ?? []);
        const cls = cn(marks.has("bold") && "font-medium", marks.has("italic") && "italic",
          (marks.has("underline") || span.link) && "underline decoration-1 underline-offset-2",
          marks.has("strike") && "line-through", marks.has("highlight") && "rounded-[2px] bg-tile-amber-bg",
          span.link && "text-lake-strong");
        if (span.link) return <a key={i} href={span.link} target="_blank" rel="noreferrer noopener" className={cls}>{span.text}</a>;
        return cls ? <span key={i} className={cls}>{span.text}</span> : <span key={i}>{span.text}</span>;
      })}
    </>
  );
}

const BLOCK_TEXT: Record<TextBlockType, string> = {
  title: "type-title-document text-foreground",
  meta: "type-caption text-muted-foreground",
  heading: "type-title-section text-foreground",
  paragraph: "type-body-prose text-foreground",
  bullet: "type-body-prose text-foreground",
  numbered: "type-body-prose text-foreground",
  quote: "type-body-prose text-ink-secondary",
};

/** Character offset of (node, offset) inside a block element, skipping screen-reader-only text. */
function offsetIn(root: HTMLElement, node: Node, offset: number) {
  const range = document.createRange();
  range.selectNodeContents(root);
  range.setEnd(node, offset);
  const frag = range.cloneContents();
  frag.querySelectorAll(".sr-only,[data-change=delete]").forEach((el) => el.remove());
  return frag.textContent?.length ?? 0;
}

/** The DOM position of a character offset, for placing a caret or the selection. */
function positionAt(root: HTMLElement, offset: number): { node: Node; offset: number } | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(".sr-only,[data-change=delete]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  let left = offset;
  let last: Text | null = null;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    last = n;
    if (left <= n.length) return { node: n, offset: left };
    left -= n.length;
  }
  return last ? { node: last, offset: last.length } : { node: root, offset: 0 };
}

function changeTitle(change: ArtifactChange, after: DocBlock[]) {
  const inserted = change.operations.flatMap((op) => ("patches" in op.args ? op.args.patches : []))
    .filter((p) => p.op === "insert").map((p) => (p as { value: unknown }).value as DocBlock | undefined);
  if (inserted.some((b) => b?.type === "chart" || after.find((x) => x.block_id === b?.block_id)?.type === "chart")) return "Insert chart";
  const del = change.runs.some((r) => r.mark === "delete");
  const ins = change.runs.some((r) => r.mark === "insert");
  return del && ins ? "Replace" : ins ? "Insert" : del ? "Delete" : "Edit";
}

function SuggestionCard({ change, title, active, onReview, onShow }: {
  change: ArtifactChange; title: string; active: boolean; onReview?: Props["onReview"]; onShow: () => void;
}) {
  const time = since(change.created_at);
  return (
    <section aria-label={`${title}, change ${change.index}`} onClick={onShow}
      className={cn("flex w-[228px] flex-col gap-1.5 rounded-[10px] border bg-surface p-2.5",
        active ? "border-lake shadow-(--shadow-popover)" : "border-border")}>
      <div className="flex items-center gap-1.5">
        <AstroMark size={16} />
        <span className="min-w-0 flex-1 truncate type-caption-medium text-foreground">{title}</span>
        {time && <span className="type-caption text-muted-foreground tabular-nums">{time}</span>}
      </div>
      <p className="w-[208px] type-caption text-foreground">
        {change.runs.map((run, i) => <MarkedWords key={i} text={run.text} mark={run.mark} />)}
      </p>
      {change.reason && <p className="type-caption text-muted-foreground">{change.reason}</p>}
      {onReview && (
        <div className="flex gap-1.5">
          <Button type="button" variant="secondary" size="sm" onClick={(e) => { e.stopPropagation(); onReview("accept", [change.change_id]); }}>
            <Check />Accept
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={(e) => { e.stopPropagation(); onReview("reject", [change.change_id]); }}>
            <X />Reject
          </Button>
        </div>
      )}
    </section>
  );
}

function ModeChip({ view, onChange }: { view: View; onChange: (view: View) => void }) {
  const label = view === "suggesting" ? "Suggesting" : view === "final" ? "Showing accepted" : "Showing original";
  const Icon = view === "suggesting" ? Pencil : Eye;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={`Changes view: ${label}`}
          className="inline-flex h-[26px] shrink-0 items-center gap-[5px] rounded-[6px] bg-lake-subtle px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Icon aria-hidden className="size-3 text-lake" />
          <span className="type-caption-medium text-lake-strong">{label}</span>
          <ChevronDown aria-hidden className="size-[11px] text-lake" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={view} onValueChange={(v) => onChange(v as View)}>
          <DropdownMenuRadioItem value="suggesting">Suggesting: show each change</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="final">Show as if accepted</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="original">Show the original</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function DocEditor(props: Props) {
  const { revision, readOnly, region, onSelectionChange, onProposeChange, changes, cursors, following, onStopFollowing } = props;
  const body = useMemo(() => docBody(revision.content), [revision.content]);
  const { before, after } = useMemo(() => {
    const views = pendingViews(revision.content.body, changes);
    return { before: docBody({ body: views.before }).blocks, after: docBody({ body: views.after }).blocks };
  }, [revision.content.body, changes]);
  const pending = changes.filter((c) => c.status === "pending");
  const [view, setView] = useState<View>("suggesting");
  const [showMargin, setShowMargin] = useState(true);
  const [caret, setCaret] = useState<Caret | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkDraft, setLinkDraft] = useState("");
  const edits = useEdits("doc", revision.content.body, onProposeChange);
  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const blockEls = useRef(new Map<string, HTMLElement>());
  const focusNext = useRef<{ block: string; at: number } | null>(null);
  const editable = !readOnly;

  // Blocks as shown: the stored order with Astro's insertions and deletions marked.
  const shown = useMemo<Shown[]>(() => {
    if (view === "original" || !pending.length) return (view === "original" ? before : after).map((block, index) => ({ block, status: "same", runs: null, index }));
    if (view === "final") return after.map((block, index) => ({ block, status: "same", runs: null, index }));
    const prev = new Map(before.map((b) => [b.block_id, b]));
    const next = new Set(after.map((b) => b.block_id));
    const out: Shown[] = [];
    let bi = 0;
    after.forEach((block, index) => {
      while (bi < before.length && !next.has(before[bi].block_id)) { out.push({ block: before[bi], status: "deleted", runs: null, index: -1 }); bi++; }
      if (before[bi]?.block_id === block.block_id) bi++;
      const old = prev.get(block.block_id);
      if (!old) out.push({ block, status: "inserted", runs: null, index });
      else if (isText(old) && isText(block) && plain(old.spans) !== plain(block.spans)) out.push({ block, status: "changed", runs: diffWords(plain(old.spans), plain(block.spans)), index });
      else out.push({ block, status: "same", runs: null, index });
    });
    while (bi < before.length) { out.push({ block: before[bi], status: "deleted", runs: null, index: -1 }); bi++; }
    return out;
  }, [view, pending.length, before, after]);

  const blockIndex = useCallback((id: string) => body.blocks.findIndex((b) => b.block_id === id), [body.blocks]);
  const currentBlock = caret ? body.blocks[blockIndex(caret.block)] : undefined;
  const currentText = currentBlock && isText(currentBlock) ? currentBlock : undefined;
  // Text typed into a block and not yet sent: the block's spans with that text.
  const liveSpans = useCallback((block: TextBlock) => {
    const el = blockEls.current.get(block.block_id);
    if (!el) return block.spans;
    return retext(block.spans, el.textContent ?? "");
  }, []);
  const active = currentText ? marksAt(liveSpans(currentText), caret!.start, caret!.end) : new Set<DocMark>();

  // Track the person's caret and selection inside the page.
  useEffect(() => {
    const onChange = () => {
      const sel = document.getSelection();
      if (!sel || !sel.rangeCount || !root.current) return;
      const anchor = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
      const el = anchor?.closest<HTMLElement>("[data-block-id]");
      if (!el || !root.current.contains(el)) return;
      const a = offsetIn(el, sel.anchorNode!, sel.anchorOffset);
      const f = el.contains(sel.focusNode) ? offsetIn(el, sel.focusNode!, sel.focusOffset) : a;
      setCaret({ block: el.dataset.blockId!, start: Math.min(a, f), end: Math.max(a, f) });
    };
    document.addEventListener("selectionchange", onChange);
    return () => document.removeEventListener("selectionchange", onChange);
  }, []);

  // Report the selection for the composer chip: the section it sits in and its words.
  useEffect(() => {
    if (!caret || !root.current) { onSelectionChange(null); return; }
    const index = blockIndex(caret.block);
    const heading = [...body.blocks.slice(0, index + 1)].reverse().find((b) => b.type === "heading" || b.type === "title");
    const el = blockEls.current.get(caret.block);
    if (!el) return;
    const box = el.getBoundingClientRect();
    const origin = root.current.getBoundingClientRect();
    const block = body.blocks[index];
    const text = block && isText(block) ? plain(block.spans).slice(caret.start, caret.end) : "";
    const words = text.trim() ? text.trim().split(/\s+/).length : 0;
    const label = heading && isText(heading) ? plain(heading.spans) : "Doc";
    onSelectionChange({
      region: { anchor: { type: "text", block_ids: [caret.block], start: caret.start, end: caret.end }, label, detail: words ? `${words} words` : null,
        icon: "text-cursor", rect: { x: box.left - origin.left, y: box.top - origin.top, width: box.width, height: box.height } },
      summary: words ? `${words} words` : null,
    });
  }, [caret, body.blocks, blockIndex, onSelectionChange]);

  // Put the caret back after a block was split, merged or restyled.
  useLayoutEffect(() => {
    const want = focusNext.current;
    if (!want) return;
    const el = blockEls.current.get(want.block);
    if (!el) return;
    focusNext.current = null;
    el.focus();
    const pos = positionAt(el, want.at);
    if (pos) document.getSelection()?.collapse(pos.node, pos.offset);
  });

  const send = useCallback((patches: BodyPatch[], target: string, summary: string, refocus?: { block: string; at: number }) => {
    if (refocus) focusNext.current = refocus;
    return edits.edit(patches, target, summary);
  }, [edits]);

  const commitText = (block: TextBlock) => {
    const el = blockEls.current.get(block.block_id);
    if (!el) return;
    const spans = retext(block.spans, el.textContent ?? "");
    if (JSON.stringify(spans) === JSON.stringify(block.spans)) return;
    void send([{ op: "set", path: pointer("blocks", blockIndex(block.block_id), "spans"), value: spans }], "Text", "Edited the text");
  };

  const applyMark = (mark: DocMark) => {
    if (!currentText || !caret || caret.end <= caret.start) return;
    const spans = toggleMark(liveSpans(currentText), caret.start, caret.end, mark);
    void send([{ op: "set", path: pointer("blocks", blockIndex(currentText.block_id), "spans"), value: spans }], "Text", `Changed ${mark}`,
      { block: currentText.block_id, at: caret.end });
  };

  const setType = (type: TextBlockType) => {
    if (!currentText) return;
    const i = blockIndex(currentText.block_id);
    void send([
      { op: "set", path: pointer("blocks", i, "spans"), value: liveSpans(currentText) },
      { op: "set", path: pointer("blocks", i, "type"), value: currentText.type === type && type !== "paragraph" ? "paragraph" : type },
    ], "Text", "Changed the paragraph style", { block: currentText.block_id, at: caret?.end ?? 0 });
  };

  const insertBlock = (block: DocBlock) => {
    const at = currentBlock ? blockIndex(currentBlock.block_id) + 1 : body.blocks.length;
    void send([{ op: "insert", path: pointer("blocks", at), value: block }], "Doc", block.type === "table" ? "Inserted a table" : "Inserted a paragraph");
  };

  const askAt = (icon: string, label: string) => {
    const el = caret ? blockEls.current.get(caret.block) : null;
    const origin = root.current?.getBoundingClientRect();
    const box = el?.getBoundingClientRect();
    const r: ArtifactRegion = {
      anchor: { type: "text", block_ids: caret ? [caret.block] : [], start: caret?.start, end: caret?.end },
      label, detail: null, icon,
      rect: box && origin ? { x: box.left - origin.left, y: box.top - origin.top, width: box.width, height: box.height } : { x: PAGE_X, y: PAGE_Y, width: PAGE_W, height: 40 },
    };
    region.ask(r);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>, block: TextBlock) => {
    const sel = document.getSelection();
    const el = event.currentTarget;
    if (!sel || !sel.rangeCount) return;
    const at = offsetIn(el, sel.anchorNode!, sel.anchorOffset);
    const i = blockIndex(block.block_id);
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.shiftKey && ["b", "i", "u"].includes(event.key.toLowerCase())) {
      event.preventDefault();
      applyMark(({ b: "bold", i: "italic", u: "underline" } as const)[event.key.toLowerCase() as "b" | "i" | "u"]);
      return;
    }
    if (mod && event.key.toLowerCase() === "z") {
      event.preventDefault();
      void (event.shiftKey ? edits.redo() : edits.undo());
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      const [head, tail] = splitAt(liveSpans(block), at);
      const list = block.type === "bullet" || block.type === "numbered";
      // Enter on an empty list item ends the list.
      if (list && !plain(head).trim() && !plain(tail).trim()) {
        void send([{ op: "set", path: pointer("blocks", i, "type"), value: "paragraph" }], "Text", "Ended the list", { block: block.block_id, at: 0 });
        return;
      }
      const id = newBlockId();
      void send([
        { op: "set", path: pointer("blocks", i, "spans"), value: head },
        { op: "insert", path: pointer("blocks", i + 1), value: { block_id: id, type: list ? block.type : "paragraph", spans: tail } },
      ], "Text", "New paragraph", { block: id, at: 0 });
      return;
    }
    if (event.key === "Backspace" && at === 0 && sel.isCollapsed && i > 0) {
      const prev = body.blocks[i - 1];
      if (!isText(prev)) return;
      event.preventDefault();
      const joinAt = plain(prev.spans).length;
      void send([
        { op: "set", path: pointer("blocks", i - 1, "spans"), value: [...prev.spans, ...liveSpans(block)].filter((s, _k, all) => s.text || all.length === 1) },
        { op: "remove", path: pointer("blocks", i) },
      ], "Text", "Joined paragraphs", { block: prev.block_id, at: joinAt });
    }
  };

  // Astro's caret inside text, measured once the page is laid out.
  const [carets, setCarets] = useState<{ key: string; x: number; y: number; label: string; tone: ReturnType<typeof toneOf>; astro: boolean }[]>([]);
  const caretCursors = cursors.filter((c) => c.shape === "caret" && c.anchor.type === "text");
  const caretKey = JSON.stringify(caretCursors.map((c) => [c.label, c.anchor])) + view + JSON.stringify(shown.map((s) => s.status));
  useLayoutEffect(() => {
    const page = canvas.current?.querySelector<HTMLElement>("[data-doc-content]");
    if (!page) return;
    const origin = page.getBoundingClientRect();
    const next = caretCursors.flatMap((cursor, n) => {
      if (cursor.anchor.type !== "text") return [];
      const el = blockEls.current.get(cursor.anchor.block_ids[0]);
      if (!el) return [];
      const text = el.textContent ?? "";
      const at = Math.min(cursor.anchor.start ?? text.length, text.length);
      const pos = positionAt(el, at);
      if (!pos) return [];
      const range = document.createRange();
      // Measure the character before the caret so a caret at a line end sits after it.
      if (pos.node.nodeType === Node.TEXT_NODE && pos.offset > 0) { range.setStart(pos.node, pos.offset - 1); range.setEnd(pos.node, pos.offset); }
      else range.setStart(pos.node, pos.offset);
      const rects = range.getClientRects();
      const r = rects[rects.length - 1] ?? el.getBoundingClientRect();
      const x = (pos.offset > 0 ? r.right : r.left) - origin.left;
      const line = parseFloat(getComputedStyle(el).lineHeight) || r.height;
      const y = r.top + r.height / 2 - line / 2 - origin.top;
      return [{ key: `${n}`, x: Math.round(x), y: Math.round(y), label: cursor.label, tone: toneOf(cursor.actor, cursor.tone), astro: cursor.actor.type === "astro" }];
    });
    setCarets((prev) => (JSON.stringify(prev.map((c) => [c.x, c.y, c.label])) === JSON.stringify(next.map((c) => [c.x, c.y, c.label])) ? prev : next));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- caretKey covers the cursors and the layout they depend on.
  }, [caretKey]);

  // Following Astro keeps its caret in view.
  useEffect(() => {
    if (!following || !carets[0] || !canvas.current) return;
    const c = canvas.current;
    const top = carets[0].y + PAGE_Y;
    if (top < c.scrollTop || top > c.scrollTop + c.clientHeight - 40) c.scrollTo({ top: Math.max(0, top - c.clientHeight / 3) });
  }, [following, carets]);

  // Show the change the review panel points at.
  useEffect(() => {
    const change = pending.find((c) => c.change_id === props.focusedChange);
    if (!change || change.anchor.type !== "text") return;
    blockEls.current.get(change.anchor.block_ids[0])?.scrollIntoView({ block: "center" });
  }, [props.focusedChange, pending]);

  const refFor = (id: string) => (el: HTMLElement | null) => { if (el) blockEls.current.set(id, el); else blockEls.current.delete(id); };
  let number = 0;

  const textBlock = (item: Shown, block: TextBlock) => {
    const canEdit = editable && item.status === "same";
    const content: ReactNode = item.runs
      ? item.runs.map((run, i) => <MarkedWords key={i} text={run.text} mark={run.mark} />)
      : item.status === "inserted" || item.status === "deleted"
        ? <MarkedWords text={plain(block.spans)} mark={item.status === "inserted" ? "insert" : "delete"} />
        : <SpanText spans={block.spans} />;
    const Tag = block.type === "title" ? "h1" : block.type === "heading" ? "h2" : block.type === "quote" ? "blockquote" : "p";
    const text = (
      <Tag
        key={`${block.block_id}:${JSON.stringify(block.spans)}:${item.status}`}
        ref={refFor(block.block_id) as never}
        data-block-id={block.block_id}
        contentEditable={canEdit}
        suppressContentEditableWarning
        spellCheck={canEdit}
        aria-label={canEdit ? `${STYLES.find((s) => s.value === block.type)?.label ?? "Paragraph"} text` : undefined}
        onBlur={canEdit ? () => commitText(block) : undefined}
        onKeyDown={canEdit ? (e) => onKeyDown(e, block) : undefined}
        className={cn("min-w-0 whitespace-pre-wrap break-words outline-none", BLOCK_TEXT[block.type],
          block.type === "quote" && "border-l-2 border-border pl-3",
          (block.type === "bullet" || block.type === "numbered") && "w-[496px]",
          !plain(block.spans) && canEdit && "empty:before:text-disabled empty:before:content-['Type_here']")}
      >
        {content}
      </Tag>
    );
    if (block.type === "bullet" || block.type === "numbered") {
      number = block.type === "numbered" ? number + 1 : 0;
      return (
        <div key={block.block_id} className="flex w-[512px] items-start gap-2">
          <span aria-hidden className="type-body-prose text-muted-foreground">{block.type === "bullet" ? "•" : `${number}.`}</span>
          {text}
        </div>
      );
    }
    number = 0;
    return text;
  };

  const tableBlock = (item: Shown, block: TableBlock) => {
    const i = blockIndex(block.block_id);
    return (
      <table key={block.block_id} ref={refFor(block.block_id) as never} className={cn("w-[512px] border-collapse type-body", item.status === "deleted" && "line-through opacity-60")}>
        <tbody>
          {block.rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => (
                <td key={`${c}:${cell}`} contentEditable={editable && item.status === "same"} suppressContentEditableWarning
                  aria-label={`Row ${r + 1}, column ${c + 1}`}
                  onBlur={(e) => {
                    const text = e.currentTarget.textContent ?? "";
                    if (text !== cell) void send([{ op: "set", path: pointer("blocks", i, "rows", r, c), value: text }], "Table", "Edited a table cell");
                  }}
                  className={cn("h-7 border border-border px-2 align-middle outline-none focus:bg-subtle", r === 0 && "type-body-medium bg-subtle")}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    );
  };

  const chartBlock = (item: Shown, block: Extract<DocBlock, { type: "chart" }>) => {
    const added = item.status === "inserted";
    return (
      <figure key={block.block_id} ref={refFor(block.block_id) as never} data-block-id={block.block_id}
        className={cn("relative flex h-[150px] w-[512px] flex-col gap-1.5 rounded-[6px] p-2.5", !added && "border border-border",
          added && "bg-lake/[0.03]", item.status === "deleted" && "opacity-60")}>
        {added && <svg aria-hidden className="pointer-events-none absolute inset-0 overflow-visible" width="100%" height="100%">
          <rect x={0.5} y={0.5} width="calc(100% - 1px)" height="calc(100% - 1px)" rx={5.5} className="fill-none stroke-lake" strokeDasharray="4 3" />
        </svg>}
        <figcaption className="flex h-[18px] items-center gap-1.5">
          <span className={cn("min-w-0 flex-1 truncate type-caption-medium text-foreground", item.status === "deleted" && "line-through")}>{block.chart.title}</span>
          {added && <AstroTag>Inserted by Astro</AstroTag>}
        </figcaption>
        <div className="flex min-h-0 flex-1 flex-col">
          <NativeChart chart={block.chart} draft={false} />
        </div>
      </figure>
    );
  };

  const marginChanges = view === "suggesting" && showMargin ? pending : [];
  const activeChange = props.focusedChange ?? pending[0]?.change_id ?? null;

  return (
    <div ref={root} className="relative flex min-h-0 flex-1 flex-col" data-artifact-editor="doc">
      {!readOnly && (
        <EditorToolbar
          className="[&_button]:select-none"
          right={<><ModeChip view={view} onChange={setView} /><ToolButton icon={MessageSquare} label={showMargin ? "Hide suggestions" : "Show suggestions"} pressed={showMargin} onClick={() => setShowMargin(!showMargin)} /></>}
        >
          <div className="contents" onMouseDown={(e) => { if ((e.target as HTMLElement).closest("button")) e.preventDefault(); }}>
            <ToolButton icon={Undo2} label="Undo" onClick={() => void edits.undo()} />
            <ToolButton icon={Redo2} label="Redo" onClick={() => void edits.redo()} />
            <ToolDivider />
            <ToolSelect label="Paragraph style" value={currentText && STYLES.some((s) => s.value === currentText.type) ? currentText.type : "paragraph"}
              options={STYLES} onChange={setType} />
            <ToolDivider />
            <ToolButton icon={Bold} label="Bold" pressed={active.has("bold")} active={active.has("bold")} onClick={() => applyMark("bold")} />
            <ToolButton icon={Italic} label="Italic" pressed={active.has("italic")} active={active.has("italic")} onClick={() => applyMark("italic")} />
            <ToolButton icon={Underline} label="Underline" pressed={active.has("underline")} active={active.has("underline")} onClick={() => applyMark("underline")} />
            <ToolButton icon={Strikethrough} label="Strikethrough" pressed={active.has("strike")} active={active.has("strike")} onClick={() => applyMark("strike")} />
            <ToolButton icon={Highlighter} label="Highlight" pressed={active.has("highlight")} active={active.has("highlight")} onClick={() => applyMark("highlight")} />
            <ToolDivider />
            <ToolButton icon={List} label="Bulleted list" pressed={currentText?.type === "bullet"} active={currentText?.type === "bullet"} onClick={() => setType("bullet")} />
            <ToolButton icon={ListOrdered} label="Numbered list" pressed={currentText?.type === "numbered"} active={currentText?.type === "numbered"} onClick={() => setType("numbered")} />
            <ToolButton icon={Quote} label="Quote" pressed={currentText?.type === "quote"} active={currentText?.type === "quote"} onClick={() => setType("quote")} />
            <ToolDivider />
            <Popover open={linkOpen} onOpenChange={setLinkOpen}>
              <PopoverAnchor asChild>
                <span className="inline-flex">
                  <ToolButton icon={Link} label="Link" onClick={() => {
                    if (!currentText || !caret || caret.end <= caret.start) return;
                    setLinkDraft(liveSpans(currentText).find((s) => s.link)?.link ?? "");
                    setLinkOpen(true);
                  }} />
                </span>
              </PopoverAnchor>
              <PopoverContent align="start" className="w-64 p-2">
                <form className="flex gap-1.5" onSubmit={(e) => {
                  e.preventDefault();
                  if (!currentText || !caret) return;
                  const href = linkDraft.trim();
                  if (href && !/^(https?:|mailto:)/i.test(href)) return;
                  void send([{ op: "set", path: pointer("blocks", blockIndex(currentText.block_id), "spans"), value: setLink(liveSpans(currentText), caret.start, caret.end, href || null) }], "Text", href ? "Added a link" : "Removed a link");
                  setLinkOpen(false);
                }}>
                  <input aria-label="Link address" placeholder="https://" value={linkDraft} onChange={(e) => setLinkDraft(e.target.value)} autoFocus
                    className="h-7 min-w-0 flex-1 rounded-[7px] border border-border bg-surface px-2 type-body text-foreground outline-none placeholder:text-disabled focus-visible:border-lake" />
                  <Button type="submit" size="sm">Apply</Button>
                </form>
              </PopoverContent>
            </Popover>
            <ToolButton icon={Table} label="Insert table" onClick={() => insertBlock({ block_id: newBlockId(), type: "table", rows: [["", ""], ["", ""], ["", ""]] })} />
            <ToolButton icon={ChartColumn} label="Ask Astro for a chart here" onClick={() => askAt("chart-column", "Chart here")} />
            <ToolButton icon={Image} label="Ask Astro for an image here" onClick={() => askAt("image", "Image here")} />
          </div>
        </EditorToolbar>
      )}
      <div ref={canvas} className="relative min-h-0 flex-1 overflow-auto bg-muted"
        onWheel={following ? onStopFollowing : undefined} onPointerDown={following ? onStopFollowing : undefined}>
        <div className="relative pb-5" style={{ width: MARGIN_X + 228 + 14, paddingLeft: PAGE_X, paddingTop: PAGE_Y }}>
          <article aria-label={props.artifact.title} data-doc-content
            className="relative flex min-h-[900px] flex-col gap-3 rounded-[4px] border border-border bg-surface px-11 py-9"
            style={{ width: PAGE_W }}>
            {shown.map((item) => (item.block.type === "chart" ? chartBlock(item, item.block)
              : item.block.type === "table" ? tableBlock(item, item.block) : textBlock(item, item.block)))}
            {carets.map((c) => <Caret key={c.key} x={c.x} y={c.y} height={20} tone={c.tone} label={c.label} astro={c.astro} />)}
          </article>
          {marginChanges.length > 0 && (
            <aside aria-label="Suggestions" className="absolute flex flex-col gap-2" style={{ left: MARGIN_X, top: MARGIN_Y }}>
              {marginChanges.map((change) => (
                <SuggestionCard key={change.change_id} change={change} title={changeTitle(change, after)} active={change.change_id === activeChange}
                  onReview={readOnly ? undefined : props.onReview}
                  onShow={() => { if (change.anchor.type === "text") blockEls.current.get(change.anchor.block_ids[0])?.scrollIntoView({ block: "center", behavior: "smooth" }); }} />
              ))}
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
