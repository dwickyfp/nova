/**
 * Sheet content (`sheet/1`) and the small formula language a sheet artifact
 * understands. Values typed by people live in `cells`; values that come from
 * data are never stored: a `ranges` entry binds a block of cells to a
 * governed dataset, read with the viewer's role when the sheet is drawn.
 */
import type { ArtifactChange, ArtifactContent, BodyPatch, Person } from "../../editor-contract";
import { pendingPatches, pointer, segments } from "../shared/patch";

export const SHEET_SCHEMA = "sheet/1";

export type CellFormat = "text" | "number" | "percent";

export type SheetCell = {
  /** A typed value. A formula wins over it. */
  value?: string | number | null;
  /** "=IFERROR(E2/C2, 0)" */
  formula?: string;
  format?: CellFormat;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
};

/** A block of cells filled from a governed dataset; `fields` maps each column of the block to a result column. */
export type SheetRange = {
  range: string;
  binding_id: string;
  fields: string[];
  query: {
    /** The dataset revision the range was built on. */
    revision: number;
    dimensions: { field_id: string }[];
    measures: { field_id: string; aggregation: string }[];
    sort?: { column: string; direction: "asc" | "desc" }[];
  };
  formats?: CellFormat[];
};

export type ConditionalRule = { range: string; equals: string; tone: "danger" | "success" | "warning" };

export type SheetComment = {
  comment_id: string;
  cell: string;
  author: Person | "astro";
  created_at: string;
  body: string;
  replies: { author: Person | "astro"; created_at: string; body: string }[];
  resolved: boolean;
};

export type SheetTab = {
  sheet_id: string;
  name: string;
  /** Column widths in px at panel width, from A. */
  columns: number[];
  row_count: number;
  /** Columns kept in view when scrolling sideways. */
  frozen_columns?: number;
  /** Rows (1-based) drawn as header or total bands. */
  header_rows: number[];
  total_rows: number[];
  cells: Record<string, SheetCell>;
  ranges: SheetRange[];
  rules: ConditionalRule[];
  comments: SheetComment[];
};

export type SheetBody = {
  sheets: SheetTab[];
  /** "Rp million": the unit every number in the sheet is shown in. */
  unit: string;
  decimals: number;
};

export function sheetBody(content: ArtifactContent<"sheet">): SheetBody {
  const body = content.body as Partial<SheetBody>;
  return {
    sheets: (body.sheets ?? []).map((sheet) => ({
      ...sheet,
      header_rows: sheet.header_rows ?? [1],
      total_rows: sheet.total_rows ?? [],
      cells: sheet.cells ?? {},
      ranges: sheet.ranges ?? [],
      rules: sheet.rules ?? [],
      comments: sheet.comments ?? [],
    })),
    unit: body.unit ?? "",
    decimals: body.decimals ?? 1,
  };
}

export function emptySheet(): ArtifactContent<"sheet"> {
  const body: SheetBody = {
    unit: "", decimals: 1,
    sheets: [{ sheet_id: "sheet-1", name: "Sheet 1", columns: Array(10).fill(92), row_count: 40, header_rows: [], total_rows: [], cells: {}, ranges: [], rules: [], comments: [] }],
  };
  return { kind: "sheet", schema: SHEET_SCHEMA, body, bindings: [] };
}

// ---------------------------------------------------------------------------
// References

export function columnLetter(index: number): string {
  let s = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

export function columnIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export type CellRef = { col: number; row: number };
export type CellBox = { c0: number; r0: number; c1: number; r1: number };

export function parseCell(ref: string): CellRef | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,6})$/.exec(ref.trim());
  return m ? { col: columnIndex(m[1]), row: Number(m[2]) - 1 } : null;
}

export function cellName(col: number, row: number) {
  return `${columnLetter(col)}${row + 1}`;
}

export function parseRange(range: string): CellBox | null {
  const [a, b = a] = range.split(":");
  const p = parseCell(a), q = parseCell(b);
  if (!p || !q) return null;
  return { c0: Math.min(p.col, q.col), r0: Math.min(p.row, q.row), c1: Math.max(p.col, q.col), r1: Math.max(p.row, q.row) };
}

export function rangeName(box: CellBox) {
  const a = cellName(box.c0, box.r0), b = cellName(box.c1, box.r1);
  return a === b ? a : `${a}:${b}`;
}

export function inBox(box: CellBox | null, col: number, row: number) {
  return !!box && col >= box.c0 && col <= box.c1 && row >= box.r0 && row <= box.r1;
}

// ---------------------------------------------------------------------------
// Formulas: numbers, strings, references, ranges, + − × ÷, comparisons,
// IFERROR, IF, SUM, AVERAGE, COUNT, SUMIFS.

export type Value = number | string | null | FormulaError;
export class FormulaError {
  constructor(readonly code: "#DIV/0!" | "#VALUE!" | "#REF!" | "#NAME?" | "#CYCLE!") {}
  toString() { return this.code; }
}

type Token = { t: "num" | "str" | "ref" | "range" | "name" | "op" | "(" | ")" | ","; v: string };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  const re = /\s*(?:(\d+(?:\.\d+)?)|"([^"]*)"|(\$?[A-Za-z]{1,3}\$?\d+:\$?[A-Za-z]{1,3}\$?\d+)|(\$?[A-Za-z]{1,3}\$?\d+)|([A-Za-z_][A-Za-z0-9_.]*)|(<>|<=|>=|[-+*/<>=&])|([(),]))/y;
  let pos = 0;
  while (pos < src.length) {
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) break;
    if (m[1] !== undefined) out.push({ t: "num", v: m[1] });
    else if (m[2] !== undefined) out.push({ t: "str", v: m[2] });
    else if (m[3] !== undefined) out.push({ t: "range", v: m[3] });
    else if (m[4] !== undefined) out.push({ t: "ref", v: m[4] });
    else if (m[5] !== undefined) out.push({ t: "name", v: m[5].toUpperCase() });
    else if (m[6] !== undefined) out.push({ t: "op", v: m[6] });
    else out.push({ t: m[7] as "(" | ")" | ",", v: m[7] });
    pos = re.lastIndex;
    if (/^\s*$/.test(src.slice(pos))) break;
  }
  if (pos < src.length && !/^\s*$/.test(src.slice(pos))) throw new FormulaError("#VALUE!");
  return out;
}

type Node =
  | { k: "lit"; v: number | string }
  | { k: "ref"; ref: CellRef }
  | { k: "range"; box: CellBox }
  | { k: "neg"; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "call"; name: string; args: Node[] };

function parse(tokens: Token[]): Node {
  let i = 0;
  const peek = () => tokens[i];
  const take = () => tokens[i++];
  const PREC: Record<string, number> = { "=": 1, "<>": 1, "<": 1, ">": 1, "<=": 1, ">=": 1, "&": 2, "+": 3, "-": 3, "*": 4, "/": 4 };
  function primary(): Node {
    const tok = take();
    if (!tok) throw new FormulaError("#VALUE!");
    if (tok.t === "num") return { k: "lit", v: Number(tok.v) };
    if (tok.t === "str") return { k: "lit", v: tok.v };
    if (tok.t === "op" && tok.v === "-") return { k: "neg", a: primary() };
    if (tok.t === "op" && tok.v === "+") return primary();
    if (tok.t === "(") { const n = expr(0); if (take()?.t !== ")") throw new FormulaError("#VALUE!"); return n; }
    if (tok.t === "ref") { const ref = parseCell(tok.v); if (!ref) throw new FormulaError("#REF!"); return { k: "ref", ref }; }
    if (tok.t === "range") { const box = parseRange(tok.v); if (!box) throw new FormulaError("#REF!"); return { k: "range", box }; }
    if (tok.t === "name") {
      if (peek()?.t !== "(") throw new FormulaError("#NAME?");
      take();
      const args: Node[] = [];
      if (peek()?.t !== ")") {
        do { args.push(expr(0)); } while (peek()?.t === "," && take());
      }
      if (take()?.t !== ")") throw new FormulaError("#VALUE!");
      return { k: "call", name: tok.v, args };
    }
    throw new FormulaError("#VALUE!");
  }
  function expr(min: number): Node {
    let left = primary();
    for (;;) {
      const tok = peek();
      if (!tok || tok.t !== "op" || PREC[tok.v] === undefined || PREC[tok.v] < min) break;
      take();
      const right = expr(PREC[tok.v] + 1);
      left = { k: "bin", op: tok.v, a: left, b: right };
    }
    return left;
  }
  const node = expr(0);
  if (i !== tokens.length) throw new FormulaError("#VALUE!");
  return node;
}

export type Lookup = (col: number, row: number) => Value;

const num = (v: Value): number | FormulaError => {
  if (v instanceof FormulaError) return v;
  if (v === null || v === "") return 0;
  if (typeof v === "number") return v;
  const n = Number(v.replace(/,/g, ""));
  return Number.isFinite(n) ? n : new FormulaError("#VALUE!");
};

function cells(box: CellBox, get: Lookup): Value[] {
  const out: Value[] = [];
  for (let r = box.r0; r <= box.r1; r++) for (let c = box.c0; c <= box.c1; c++) out.push(get(c, r));
  return out;
}

function evaluate(node: Node, get: Lookup): Value {
  switch (node.k) {
    case "lit": return node.v;
    case "ref": return get(node.ref.col, node.ref.row);
    case "range": return new FormulaError("#VALUE!");
    case "neg": { const a = num(evaluate(node.a, get)); return a instanceof FormulaError ? a : -a; }
    case "bin": {
      const av = evaluate(node.a, get), bv = evaluate(node.b, get);
      if (av instanceof FormulaError) return av;
      if (bv instanceof FormulaError) return bv;
      if (node.op === "&") return `${av ?? ""}${bv ?? ""}`;
      if (["=", "<>", "<", ">", "<=", ">="].includes(node.op)) {
        const a = typeof av === "string" && typeof bv === "string" ? av : num(av);
        const b = typeof av === "string" && typeof bv === "string" ? bv : num(bv);
        if (a instanceof FormulaError) return a;
        if (b instanceof FormulaError) return b;
        const r = node.op === "=" ? a === b : node.op === "<>" ? a !== b : node.op === "<" ? a < b : node.op === ">" ? a > b : node.op === "<=" ? a <= b : a >= b;
        return r ? 1 : 0;
      }
      const a = num(av), b = num(bv);
      if (a instanceof FormulaError) return a;
      if (b instanceof FormulaError) return b;
      if (node.op === "/") return b === 0 ? new FormulaError("#DIV/0!") : a / b;
      return node.op === "+" ? a + b : node.op === "-" ? a - b : a * b;
    }
    case "call": {
      const { name, args } = node;
      const flat = (list: Node[]) => list.flatMap((a) => (a.k === "range" ? cells(a.box, get) : [evaluate(a, get)]));
      if (name === "IFERROR") {
        const v = evaluate(args[0], get);
        return v instanceof FormulaError ? (args[1] ? evaluate(args[1], get) : "") : v;
      }
      if (name === "IF") {
        const c = num(evaluate(args[0], get));
        if (c instanceof FormulaError) return c;
        return c ? (args[1] ? evaluate(args[1], get) : 1) : (args[2] ? evaluate(args[2], get) : 0);
      }
      if (name === "SUM" || name === "AVERAGE" || name === "COUNT") {
        const values = flat(args).filter((v) => v !== null && v !== "");
        const err = values.find((v) => v instanceof FormulaError);
        if (err && name !== "COUNT") return err;
        const nums = values.map(num).filter((v): v is number => typeof v === "number");
        if (name === "COUNT") return nums.length;
        const total = nums.reduce((s, v) => s + v, 0);
        if (name === "SUM") return total;
        return nums.length ? total / nums.length : new FormulaError("#DIV/0!");
      }
      if (name === "SUMIFS") {
        const [sumNode, ...pairs] = args;
        if (sumNode?.k !== "range" || pairs.length % 2) return new FormulaError("#VALUE!");
        const sums = cells(sumNode.box, get);
        const tests: { values: Value[]; want: Value }[] = [];
        for (let p = 0; p < pairs.length; p += 2) {
          const r = pairs[p];
          if (r.k !== "range") return new FormulaError("#VALUE!");
          tests.push({ values: cells(r.box, get), want: evaluate(pairs[p + 1], get) });
        }
        let total = 0;
        for (let i = 0; i < sums.length; i++) {
          if (!tests.every((t) => String(t.values[i] ?? "") === String(t.want ?? ""))) continue;
          const v = num(sums[i]);
          if (v instanceof FormulaError) return v;
          total += v;
        }
        return total;
      }
      return new FormulaError("#NAME?");
    }
  }
}

export function evaluateFormula(formula: string, get: Lookup): Value {
  try {
    return evaluate(parse(tokenize(formula.replace(/^=/, ""))), get);
  } catch (error) {
    return error instanceof FormulaError ? error : new FormulaError("#VALUE!");
  }
}

/** Formula tokens for colouring: functions, references (by order), numbers, strings and the rest. */
export function formulaParts(formula: string): { text: string; kind: "fn" | "ref" | "num" | "str" | "plain"; refIndex?: number }[] {
  const out: { text: string; kind: "fn" | "ref" | "num" | "str" | "plain"; refIndex?: number }[] = [];
  const re = /([A-Za-z_][A-Za-z0-9_.]*\()|(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)|(\d+(?:\.\d+)?)|("[^"]*")|(\))|([^A-Za-z0-9_"$)]+)/g;
  let m: RegExpExecArray | null;
  let refs = 0;
  // The leading "=" reads as part of the first function.
  const lead = formula.startsWith("=") ? "=" : "";
  re.lastIndex = lead.length;
  let first = true;
  while ((m = re.exec(formula))) {
    if (first && lead && m[1]) { out.push({ text: lead + m[1], kind: "fn" }); first = false; continue; }
    if (first && lead) out.push({ text: lead, kind: "plain" });
    first = false;
    if (m[1]) out.push({ text: m[1], kind: "fn" });
    else if (m[2]) out.push({ text: m[2], kind: "ref", refIndex: refs++ });
    else if (m[3]) out.push({ text: m[3], kind: "num" });
    else if (m[4]) out.push({ text: m[4], kind: "str" });
    else if (m[5]) out.push({ text: m[5], kind: "fn" });
    else out.push({ text: m[0], kind: "plain" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Display

export function formatValue(value: Value, format: CellFormat | undefined, decimals: number): string {
  if (value instanceof FormulaError) return value.code;
  if (value === null || value === "") return "";
  if (typeof value === "string") return value;
  if (format === "percent") return `${(value * 100).toFixed(decimals)}%`;
  if (format === "number") return value.toLocaleString("en-US", { maximumFractionDigits: 0 });
  return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

export const isNumeric = (value: Value) => typeof value === "number";

// ---------------------------------------------------------------------------
// Pending changes: Astro's proposed cells, drawn on top of the stored content

export type PendingCells = {
  /** Cells a pending change writes, with their pending content. */
  cells: Map<string, SheetCell>;
  /** Each pending change's full target (dashed), even where Astro has not written yet. */
  targets: { box: CellBox; change: ArtifactChange }[];
};

export function pendingCells(changes: readonly ArtifactChange[], body: SheetBody, sheetId: string): PendingCells {
  const cells = new Map<string, SheetCell>();
  const targets: PendingCells["targets"] = [];
  const index = body.sheets.findIndex((s) => s.sheet_id === sheetId);
  const prefix = `/sheets/${index}/cells/`;
  const seen = new Set<string>();
  for (const { patch, change } of pendingPatches(changes)) {
    if (patch.op === "remove" || !patch.path.startsWith(prefix)) continue;
    cells.set(segments(patch.path)[3].toUpperCase(), patch.value as SheetCell);
    if (!seen.has(change.change_id) && change.anchor.type === "cells" && (change.anchor.sheet === sheetId || !change.anchor.sheet)) {
      const box = parseRange(change.anchor.range);
      if (box) targets.push({ box, change });
      seen.add(change.change_id);
    }
  }
  return { cells, targets };
}

/** Patches that write cells of one tab. */
export function cellPatches(body: SheetBody, sheetId: string, cells: Record<string, SheetCell | null>): BodyPatch[] {
  const index = body.sheets.findIndex((s) => s.sheet_id === sheetId);
  return Object.entries(cells).map(([name, cell]) => cell
    ? { op: "set" as const, path: pointer("sheets", index, "cells", name), value: cell }
    : { op: "remove" as const, path: pointer("sheets", index, "cells", name) });
}

// ---------------------------------------------------------------------------
// Inserting and deleting rows or columns

export type Shift = { axis: "row" | "col"; at: number; count: number };

/**
 * One reference after a shift: rows or columns at and after `at` move by
 * `count` (negative deletes `-count` of them from `at`). A reference into a
 * deleted band becomes null.
 */
function shiftIndex(index: number, { at, count }: Shift): number | null {
  if (index < at) return index;
  if (count < 0 && index < at - count) return null;
  return index + count;
}

function shiftRef(ref: string, shift: Shift): string | null {
  const m = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,6})$/.exec(ref);
  if (!m) return ref;
  const col = columnIndex(m[2]), row = Number(m[4]) - 1;
  const moved = shiftIndex(shift.axis === "row" ? row : col, shift);
  if (moved === null) return null;
  return shift.axis === "row" ? `${m[1]}${m[2]}${m[3]}${moved + 1}` : `${m[1]}${columnLetter(moved)}${m[3]}${m[4]}`;
}

/** A range after a shift; a deleted band shrinks it, and null when nothing is left. */
function shiftBox(box: CellBox, shift: Shift): CellBox | null {
  const [lo, hi] = shift.axis === "row" ? [box.r0, box.r1] : [box.c0, box.c1];
  let a: number, b: number;
  if (shift.count >= 0) {
    a = lo >= shift.at ? lo + shift.count : lo;
    b = hi >= shift.at ? hi + shift.count : hi;
  } else {
    const end = shift.at - shift.count;
    const keep = (i: number) => (i < shift.at ? i : i >= end ? i + shift.count : null);
    const first = keep(lo) ?? (hi >= end ? shift.at : null);
    const last = keep(hi) ?? (lo < shift.at ? shift.at - 1 : null);
    if (first === null || last === null || last < first) return null;
    a = first; b = last;
  }
  return shift.axis === "row" ? { ...box, r0: a, r1: b } : { ...box, c0: a, c1: b };
}

function shiftFormula(formula: string, shift: Shift): string {
  return formulaParts(formula).map((part) => {
    if (part.kind !== "ref") return part.text;
    const [a, b] = part.text.split(":");
    if (!b) return shiftRef(a, shift) ?? "#REF!";
    const box = parseRange(part.text);
    const moved = box && shiftBox(box, shift);
    return moved ? rangeName(moved) : "#REF!";
  }).join("");
}

/**
 * Why a shift is refused, or null. A block filled from governed data keeps
 * its shape, so rows or columns cannot be inserted into or deleted from it;
 * moving the whole block is allowed.
 */
export function shiftBlocked(tab: SheetTab, shift: Shift): string | null {
  for (const range of tab.ranges) {
    const box = parseRange(range.range);
    if (!box) continue;
    const [lo, hi] = shift.axis === "row" ? [box.r0, box.r1] : [box.c0, box.c1];
    const inside = shift.count >= 0 ? shift.at > lo && shift.at <= hi : shift.at <= hi && shift.at - shift.count > lo;
    if (inside) return `${range.range} comes from data`;
  }
  return null;
}

/** The tab with rows or columns inserted or deleted: cells, formulas, bands, ranges, rules and comments move with them. */
export function shiftTab(tab: SheetTab, shift: Shift): SheetTab {
  const cells: Record<string, SheetCell> = {};
  for (const [name, cell] of Object.entries(tab.cells)) {
    const moved = shiftRef(name, shift);
    if (moved === null) continue;
    cells[moved.replace(/\$/g, "").toUpperCase()] = cell.formula ? { ...cell, formula: shiftFormula(cell.formula, shift) } : cell;
  }
  const rows = (list: number[]) => shift.axis === "col" ? list
    : list.map((r) => shiftIndex(r - 1, shift)).filter((r): r is number => r !== null).map((r) => r + 1);
  const range = (text: string) => { const box = parseRange(text); const moved = box && shiftBox(box, shift); return moved ? rangeName(moved) : null; };
  const width = tab.columns[Math.min(Math.max(shift.at - 1, 0), tab.columns.length - 1)] ?? 92;
  return {
    ...tab,
    cells,
    row_count: shift.axis === "row" ? Math.max(1, tab.row_count + shift.count) : tab.row_count,
    columns: shift.axis === "row" ? tab.columns
      : shift.count >= 0 ? [...tab.columns.slice(0, shift.at), ...Array(shift.count).fill(width), ...tab.columns.slice(shift.at)]
        : [...tab.columns.slice(0, shift.at), ...tab.columns.slice(shift.at - shift.count)],
    header_rows: rows(tab.header_rows),
    total_rows: rows(tab.total_rows),
    ranges: tab.ranges.flatMap((r) => { const moved = range(r.range); return moved ? [{ ...r, range: moved }] : []; }),
    rules: tab.rules.flatMap((r) => { const moved = range(r.range); return moved ? [{ ...r, range: moved }] : []; }),
    comments: tab.comments.flatMap((c) => { const moved = shiftRef(c.cell, shift); return moved ? [{ ...c, cell: moved }] : []; }),
  };
}

/** Tab-separated text of a block, the way spreadsheets put it on the clipboard. */
export function toTsv(box: CellBox, text: (col: number, row: number) => string): string {
  const lines: string[] = [];
  for (let r = box.r0; r <= box.r1; r++) {
    const row: string[] = [];
    for (let c = box.c0; c <= box.c1; c++) row.push(text(c, r).replace(/[\t\n]/g, " "));
    lines.push(row.join("\t"));
  }
  return lines.join("\n");
}

/** Cells for pasted tab-separated text, starting at a corner: formulas stay formulas, numbers become numbers. */
export function fromTsv(text: string, at: CellRef): Record<string, SheetCell> {
  const cells: Record<string, SheetCell> = {};
  text.replace(/\r/g, "").replace(/\n$/, "").split("\n").forEach((line, r) => line.split("\t").forEach((raw, c) => {
    const value = raw.trim();
    const number = value !== "" && Number.isFinite(Number(value.replace(/,/g, ""))) ? Number(value.replace(/,/g, "")) : null;
    cells[cellName(at.col + c, at.row + r)] = value.startsWith("=") ? { formula: value } : { value: number ?? (value || null) };
  }));
  return cells;
}
