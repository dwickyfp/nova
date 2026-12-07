import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Copy, MessageSquarePlus, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ArtifactEditorProps, ArtifactRegion } from "../../editor-contract";
import { KindTile } from "../../kit";
import { PhoneSheet } from "../../../phone-sheet";
import { pointer } from "../shared/patch";
import { useEdits } from "../shared/use-edits";
import { useSheetData } from "./sheet-editor";
import { cellName, evaluateFormula, formatValue, FormulaError, sheetBody, type SheetComment, type Value } from "./model";

/** How long a finger rests on a row before marking starts (M19). */
const HOLD_MS = 450;

/** "Store" → "stores", for the marked area's chip ("A4:E7 · 4 stores"). */
function plural(noun: string, n: number): string {
  const word = noun.trim().toLowerCase() || "row";
  if (n === 1) return `1 ${word}`;
  return `${n} ${/(s|x|ch|sh)$/.test(word) ? `${word}es` : /[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`}`;
}

/**
 * A sheet read as a table: beside a chat on a tablet (frame M6) and on a
 * phone (M18). A subtle header band in Caption/Medium muted, 40 px rows with
 * a border/subtle hairline, cells padded 0 10 in Body; numbers are tabular.
 * Tapping a row selects it, so Astro is asked about that row. Editing opens
 * the full-width page (tablet) or goes through Edit with AI (phone).
 *
 * On a phone the table sits in a bordered card under a "Sheet · v13 · tab"
 * row, its first column stays put while the grid swipes sideways, and a
 * finger held on a row marks rows (M19): drag to extend, lift to keep the
 * area with Ask Astro and Copy above it.
 */
export function SheetTableView({ revision, layout, onSelectionChange, region, readOnly, viewer, onProposeChange }: ArtifactEditorProps<"sheet">) {
  const phone = layout === "phone";
  const body = useMemo(() => sheetBody(revision.content), [revision.content]);
  const sheet = body.sheets[0];
  const data = useSheetData(sheet, revision.content.bindings);
  const [picked, setPicked] = useState<number | null>(null);

  const valueOf = useMemo(() => {
    const memo = new Map<string, Value>();
    const visiting = new Set<string>();
    const get = (col: number, row: number): Value => {
      const name = cellName(col, row);
      if (memo.has(name)) return memo.get(name)!;
      if (visiting.has(name)) return new FormulaError("#CYCLE!");
      visiting.add(name);
      const cell = sheet?.cells[name];
      const v: Value = cell?.formula
        ? evaluateFormula(cell.formula, get)
        : cell?.value ?? data.values.get(name) ?? null;
      visiting.delete(name);
      memo.set(name, v);
      return v;
    };
    return get;
  }, [sheet, data.values]);

  const columns = sheet?.columns ?? [];
  // header_rows are 1-based; cells are addressed from row 0.
  const head = (sheet?.header_rows[0] ?? 1) - 1;
  const rows = Array.from({ length: Math.max(0, (sheet?.row_count ?? 0) - head - 1) }, (_, i) => head + 1 + i)
    .filter((row) => columns.some((_, col) => valueOf(col, row) !== null && valueOf(col, row) !== ""));
  const text = (col: number, row: number) => {
    const name = cellName(col, row);
    return formatValue(valueOf(col, row), sheet?.cells[name]?.format ?? data.formats.get(name), body.decimals);
  };

  useEffect(() => {
    if (picked === null || !sheet) { onSelectionChange(null); return; }
    const range = `${cellName(0, picked)}:${cellName(columns.length - 1, picked)}`;
    onSelectionChange({
      region: { anchor: { type: "cells", sheet: sheet.sheet_id, range }, label: range, detail: `Row ${picked - head}`, icon: "table", rect: { x: 0, y: 0, width: 0, height: 0 } },
      summary: null,
    });
  }, [picked, sheet, columns.length, head, onSelectionChange]);

  // ---- phone: sideways swipe hint -------------------------------------------
  const card = useRef<HTMLDivElement>(null);
  const [cardWidth, setCardWidth] = useState(0);
  const [scrolled, setScrolled] = useState(0);
  useLayoutEffect(() => {
    const el = card.current;
    if (!phone || !el) return;
    const measure = () => setCardWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [phone]);
  const tableWidth = columns.reduce((sum, width) => sum + width, 0);
  const hidden = useMemo(() => {
    let x = 0;
    const out: string[] = [];
    columns.forEach((width, col) => {
      if (x + width > cardWidth + 1) out.push(text(col, head));
      x += width;
    });
    return out;
  }, [columns, cardWidth, head]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- phone: touch and hold (M19) ------------------------------------------
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const holding = useRef(false);
  const justHeld = useRef(false);
  const rowRefs = useRef(new Map<number, HTMLTableRowElement>());
  const [marking, setMarking] = useState<{ from: number; to: number } | null>(null);
  // The latest rows under the finger, read when it lifts (state may not have rendered yet).
  const marked = useRef<{ from: number; to: number } | null>(null);
  const [held, setHeld] = useState<{ from: number; to: number } | null>(null);
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  const [copied, setCopied] = useState(false);
  const [commenting, setCommenting] = useState<{ range: string; cell: string } | null>(null);
  const [comment, setComment] = useState("");
  const [commentError, setCommentError] = useState<string | null>(null);
  const edits = useEdits("sheet", revision.content.body as Record<string, unknown>, onProposeChange);
  const area = held ?? marking;
  const r0 = area ? Math.min(area.from, area.to) : 0;
  const r1 = area ? Math.max(area.from, area.to) : 0;

  useEffect(() => {
    const el = card.current;
    if (!phone || !el) return;
    // While a finger marks rows the grid must not scroll under it.
    const stop = (event: TouchEvent) => { if (holding.current) event.preventDefault(); };
    el.addEventListener("touchmove", stop, { passive: false });
    return () => el.removeEventListener("touchmove", stop);
  }, [phone]);
  useEffect(() => () => window.clearTimeout(hold.current?.timer), []);
  useLayoutEffect(() => {
    if (!area) { setBox(null); return; }
    const first = rowRefs.current.get(r0);
    const last = rowRefs.current.get(r1);
    if (!first || !last) return;
    setBox({ top: first.offsetTop, height: last.offsetTop + last.offsetHeight - first.offsetTop });
  }, [area, r0, r1]);

  // M19 marks the columns on screen: the sticky first one through the last one fully in view.
  let lastCol = columns.length - 1;
  if (phone && cardWidth) {
    let x = 0;
    lastCol = 0;
    columns.forEach((width, col) => {
      x += width;
      if (x <= scrolled + cardWidth + 1) lastCol = col;
    });
  }
  const areaWidth = Math.min(cardWidth, columns.slice(0, lastCol + 1).reduce((sum, width) => sum + width, 0) - scrolled);
  const markedRegion = (): ArtifactRegion | null => {
    if (!sheet || !area) return null;
    const range = `${cellName(0, r0)}:${cellName(lastCol, r1)}`;
    return { anchor: { type: "cells", sheet: sheet.sheet_id, range }, label: range, detail: plural(text(0, head), r1 - r0 + 1), icon: "table", rect: { x: 0, y: 0, width: 0, height: 0 } };
  };
  const rowAt = (clientX: number, clientY: number): number | null => {
    const target = document.elementFromPoint(clientX, clientY)?.closest("tr[data-row]");
    const row = target ? Number(target.getAttribute("data-row")) : NaN;
    return Number.isFinite(row) ? row : null;
  };
  const onRowPointerDown = (row: number) => (event: ReactPointerEvent<HTMLTableRowElement>) => {
    if (!phone || event.pointerType !== "touch") return;
    setHeld(null);
    window.clearTimeout(hold.current?.timer);
    const target = event.currentTarget;
    const pointerId = event.pointerId;
    hold.current = {
      x: event.clientX,
      y: event.clientY,
      timer: window.setTimeout(() => {
        holding.current = true;
        setPicked(null);
        marked.current = { from: row, to: row };
        setMarking(marked.current);
        try { target.releasePointerCapture(pointerId); } catch { /* not captured */ }
        navigator.vibrate?.(10);
      }, HOLD_MS),
    };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!hold.current) return;
    if (!holding.current) {
      if (Math.hypot(event.clientX - hold.current.x, event.clientY - hold.current.y) > 8) {
        window.clearTimeout(hold.current.timer);
        hold.current = null;
      }
      return;
    }
    const row = rowAt(event.clientX, event.clientY);
    if (row !== null && marked.current && marked.current.to !== row) {
      marked.current = { ...marked.current, to: row };
      setMarking(marked.current);
    }
  };
  const endHold = () => {
    window.clearTimeout(hold.current?.timer);
    hold.current = null;
    if (!holding.current) return;
    holding.current = false;
    justHeld.current = true;
    setHeld(marked.current);
    marked.current = null;
    setMarking(null);
  };
  const copyRows = async () => {
    if (!area) return;
    const lines: string[] = [];
    for (let row = r0; row <= r1; row++) lines.push(columns.slice(0, lastCol + 1).map((_, col) => text(col, row)).join("\t"));
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  if (!sheet) return null;
  const label = markedRegion();
  const table = (
    <table aria-label={sheet.name} className="w-full table-fixed border-collapse" style={phone ? { width: Math.max(tableWidth, cardWidth) } : undefined}>
      <colgroup>
        {columns.map((width, col) => <col key={col} style={{ width }} />)}
      </colgroup>
      <thead>
        <tr className="h-10 border-b border-divider bg-subtle">
          {columns.map((_, col) => (
            <th key={col} scope="col" className={cn("truncate bg-subtle px-2.5 text-start type-caption-medium text-muted-foreground", phone && col === 0 && "sticky left-0 z-10 border-e border-border")}>
              {text(col, head)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const inArea = area !== null && row >= r0 && row <= r1;
          return (
            <tr
              key={row}
              data-row={row}
              ref={(el) => { if (el) rowRefs.current.set(row, el); else rowRefs.current.delete(row); }}
              aria-selected={picked === row || inArea}
              tabIndex={0}
              onPointerDown={onRowPointerDown(row)}
              onContextMenu={phone ? (event) => event.preventDefault() : undefined}
              onClick={() => {
                if (justHeld.current) { justHeld.current = false; return; }
                setHeld(null);
                setPicked(picked === row ? null : row);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setPicked(picked === row ? null : row); }
              }}
              className={cn(
                "h-10 cursor-default border-b border-divider outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                phone && "last:border-b-0",
                picked === row && !inArea && "bg-selected",
              )}
            >
              {columns.map((_, col) => (
                <td key={col} className={cn("truncate px-2.5 type-body text-foreground", col > 0 && "tabular-nums", phone && col === 0 && "sticky left-0 z-10 border-e border-border bg-surface", inArea && col <= lastCol && "bg-[color-mix(in_srgb,var(--lake)_8%,var(--surface))]")}>
                  {text(col, row)}
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );

  if (!phone) {
    return <div className="min-h-0 flex-1 overflow-auto px-3 pt-3">{table}</div>;
  }

  const overflow = tableWidth - cardWidth;
  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-4 [-webkit-touch-callout:none] select-none" onPointerMove={onPointerMove} onPointerUp={endHold} onPointerCancel={endHold}>
      <div className="flex h-9 items-center gap-2.5">
        <KindTile kind="sheet" size={24} />
        <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground">
          Sheet · v{revision.revision} · {sheet.name}
        </span>
      </div>
      <div className="relative mt-3">
        <div
          ref={card}
          className="overflow-x-auto rounded-[10px] border border-border [scrollbar-width:none]"
          onScroll={(event) => setScrolled(event.currentTarget.scrollLeft)}
        >
          {table}
        </div>
        {box && label ? (
          <>
            <div aria-hidden="true" data-testid="held-area" className="pointer-events-none absolute left-0 z-20 border-[1.5px] border-dashed border-lake" style={{ top: box.top, height: box.height, width: areaWidth }} />
            <span aria-hidden="true" className="pointer-events-none absolute -left-2 z-20 size-4 rounded-full border-2 border-lake bg-surface" style={{ top: box.top - 8 }} />
            <span aria-hidden="true" className="pointer-events-none absolute z-20 size-4 rounded-full border-2 border-lake bg-surface" style={{ left: areaWidth - 8, top: box.top + box.height - 8 }} />
            <span className="pointer-events-none absolute z-20 inline-flex h-[22px] -translate-x-full items-center rounded-md bg-lake px-2 type-caption-medium whitespace-nowrap text-primary-foreground" style={{ left: areaWidth, top: box.top + box.height + 6 }}>
              {label.detail ? `${label.label} · ${label.detail}` : label.label}
            </span>
            {held ? (
              <div
                role="toolbar"
                aria-label={`Marked area ${label.label}`}
                className="absolute left-4 z-20 flex h-12 items-center gap-0.5 rounded-xl bg-foreground px-1 text-background shadow-(--shadow-popover)"
                style={{ top: Math.max(0, box.top - 60) }}
              >
                <button
                  type="button"
                  onClick={() => { setHeld(null); region.ask(label); }}
                  className="inline-flex h-11 items-center gap-2 rounded-[10px] px-3 text-[13px] leading-[18px] font-medium outline-none hover:bg-background/10 focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-[18px]"
                >
                  <Sparkles aria-hidden="true" />
                  Ask Astro
                </button>
                <button
                  type="button"
                  onClick={() => void copyRows()}
                  className="inline-flex h-11 items-center gap-2 rounded-[10px] px-3 text-[13px] leading-[18px] font-medium outline-none hover:bg-background/10 focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-[18px]"
                >
                  <Copy aria-hidden="true" />
                  {copied ? "Copied" : "Copy"}
                </button>
                {!readOnly ? (
                  <button
                    type="button"
                    onClick={() => { setHeld(null); setComment(""); setCommentError(null); setCommenting({ range: label.label, cell: cellName(0, r0) }); }}
                    className="inline-flex h-11 items-center gap-2 rounded-[10px] px-3 text-[13px] leading-[18px] font-medium outline-none hover:bg-background/10 focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-[18px]"
                  >
                    <MessageSquarePlus aria-hidden="true" />
                    Comment
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
      {overflow > 1 && hidden.length ? (
        <div className="mt-2.5 flex h-4 items-center gap-2.5" aria-hidden="true">
          <span className="relative h-1 w-[120px] shrink-0 overflow-hidden rounded-full bg-muted">
            <span
              className="absolute inset-y-0 rounded-full bg-[var(--border-strong)]"
              style={{ width: `${Math.max(20, (cardWidth / tableWidth) * 100)}%`, left: `${(scrolled / tableWidth) * 100}%` }}
            />
          </span>
          <span className="min-w-0 truncate type-caption text-muted-foreground">
            Swipe the grid for {hidden.length === 1 ? hidden[0] : `${hidden.slice(0, -1).join(", ")} and ${hidden[hidden.length - 1]}`}
          </span>
        </div>
      ) : null}
      {commenting ? (
        <PhoneSheet open onOpenChange={(open) => { if (!open) setCommenting(null); }} title={`Comment on ${commenting.range}`} description="Your comment is pinned to the first cell of the marked rows.">
          <form
            className="flex flex-col gap-3 pt-1"
            onSubmit={(event) => {
              event.preventDefault();
              const body = comment.trim();
              if (!body || !sheet) return;
              const note: SheetComment = { comment_id: crypto.randomUUID(), cell: commenting.cell, author: viewer, created_at: new Date().toISOString(), body: `${commenting.range}: ${body}`, replies: [], resolved: false };
              const stored = (revision.content.body as { sheets?: { comments?: unknown[] }[] }).sheets?.[0]?.comments;
              const patch = stored
                ? { op: "insert" as const, path: pointer("sheets", 0, "comments", "-"), value: note }
                : { op: "set" as const, path: pointer("sheets", 0, "comments"), value: [note] };
              void edits.edit([patch], commenting.cell, `Commented on ${commenting.range}`).then((result) => {
                if (result?.status === "applied") setCommenting(null);
                else setCommentError("The comment was not saved. Try again.");
              });
            }}
          >
            <label className="sr-only" htmlFor="sheet-comment">Comment</label>
            <textarea id="sheet-comment" autoFocus rows={3} value={comment} onChange={(event) => setComment(event.target.value)} placeholder="Add a comment"
              className="resize-none rounded-xl border border-input bg-surface px-3 py-2.5 text-[16px] leading-[22px] text-foreground outline-none focus-visible:border-lake placeholder:text-muted-foreground" />
            {commentError ? <p role="alert" className="type-caption text-status-danger">{commentError}</p> : null}
            <button type="submit" disabled={!comment.trim()}
              className="inline-flex h-11 items-center justify-center rounded-[10px] bg-primary px-4 text-[16px] font-medium text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
              Comment
            </button>
          </form>
        </PhoneSheet>
      ) : null}
    </div>
  );
}
