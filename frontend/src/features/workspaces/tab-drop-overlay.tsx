import { createPortal } from "react-dom";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, FileCode, NotebookPen, Square } from "./icons";
import { cn } from "@/lib/utils";

/** Where a tab dragged over the editor goes (frame 02u). */
export type TabDropTarget = "up" | "left" | "here" | "right" | "down";

type Box = { left: number; top: number; width: number; height: number };

const PAD = 106;
const CELL = 26;
const GAP = 4;
const PAD_INSET = 8;

/** The pad's cells, row by row: Split up; Split left, Open here, Split right; Split down. */
const CELLS: { target: TabDropTarget; row: number; col: number; label: string }[] = [
  { target: "up", row: 0, col: 1, label: "Split up" },
  { target: "left", row: 1, col: 0, label: "Split left" },
  { target: "here", row: 1, col: 1, label: "Open here" },
  { target: "right", row: 1, col: 2, label: "Split right" },
  { target: "down", row: 2, col: 1, label: "Split down" },
];

/**
 * The target under the pointer: a pad cell when the pointer is on one,
 * otherwise the half of the editor it is in. Outside the editor, none.
 */
export function dropTargetAt(box: Box, x: number, y: number): TabDropTarget | null {
  if (x < box.left || x > box.left + box.width || y < box.top || y > box.top + box.height) return null;
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  const origin = { x: cx - PAD / 2 + PAD_INSET, y: cy - PAD / 2 + PAD_INSET };
  for (const cell of CELLS) {
    const left = origin.x + cell.col * (CELL + GAP);
    const top = origin.y + cell.row * (CELL + GAP);
    if (x >= left && x <= left + CELL && y >= top && y <= top + CELL) return cell.target;
  }
  const dx = (x - cx) / box.width;
  const dy = (y - cy) / box.height;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left";
  return dy >= 0 ? "down" : "up";
}

/** The drop zone a target highlights, inset from the editor's edges. */
function zoneFor(box: Box, target: TabDropTarget): Box {
  const midX = Math.round(box.left + box.width / 2);
  const midY = Math.round(box.top + box.height / 2);
  const right = box.left + box.width;
  const bottom = box.top + box.height;
  switch (target) {
    case "right":
      return { left: midX + 2, top: box.top + 4, width: right - midX - 8, height: box.height - 8 };
    case "left":
      return { left: box.left + 6, top: box.top + 4, width: midX - box.left - 8, height: box.height - 8 };
    case "up":
      return { left: box.left + 6, top: box.top + 4, width: box.width - 12, height: midY - box.top - 6 };
    case "down":
      return { left: box.left + 6, top: midY + 2, width: box.width - 12, height: bottom - midY - 6 };
    case "here":
      return { left: box.left + 6, top: box.top + 4, width: box.width - 12, height: box.height - 8 };
  }
}

function labelFor(target: TabDropTarget, name: string): [string, string] {
  switch (target) {
    case "right":
      return ["Split right", `Opens ${name} beside this file`];
    case "left":
      return ["Split left", `Opens ${name} beside this file`];
    case "up":
      return ["Split up", `Opens ${name} above this file`];
    case "down":
      return ["Split down", `Opens ${name} below this file`];
    case "here":
      return ["Open here", `Shows ${name} in this group`];
  }
}

const ICONS = { up: ArrowUp, left: ArrowLeft, here: Square, right: ArrowRight, down: ArrowDown };

/**
 * A tab dragged over the editor (frame 02u): the target pad in the middle,
 * the highlighted half with what happens on drop, and the tab under the pointer.
 */
export function TabDropOverlay({
  box,
  x,
  y,
  name,
  grab,
}: {
  /** The editor's rectangle on screen. */
  box: Box;
  x: number;
  y: number;
  /** The dragged file's name. */
  name: string;
  /** Where the tab was held, from its top-left corner. */
  grab: { x: number; y: number };
}) {
  const target = dropTargetAt(box, x, y);
  const zone = target ? zoneFor(box, target) : null;
  const [title, detail] = target ? labelFor(target, name) : ["", ""];
  const cx = Math.round(box.left + box.width / 2);
  const cy = Math.round(box.top + box.height / 2);
  const Icon = name.toLowerCase().endsWith(".ipynb") ? NotebookPen : FileCode;
  return createPortal(
    <div className="pointer-events-none fixed inset-0 z-50" data-tab-drop-overlay>
      {zone ? (
        <>
          <svg
            aria-hidden
            className="absolute overflow-visible text-lake"
            style={{ left: zone.left, top: zone.top, width: zone.width, height: zone.height }}
          >
            <rect
              x={0.75}
              y={0.75}
              width={Math.max(0, zone.width - 1.5)}
              height={Math.max(0, zone.height - 1.5)}
              rx={8}
              className="fill-lake/10"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeDasharray="5 4"
            />
          </svg>
          <div
            role="status"
            className="absolute flex w-[260px] flex-col items-center gap-0.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 shadow-[0_8px_24px_rgb(24_24_27/0.1)]"
            style={{ left: Math.round(zone.left + zone.width / 2) - 130, top: zone.top + 20 }}
          >
            <span className="type-body-medium text-foreground">{title}</span>
            <span className="max-w-full truncate type-caption text-muted-foreground">{detail}</span>
          </div>
        </>
      ) : null}
      <div
        aria-hidden
        className="absolute rounded-xl border border-border bg-surface shadow-[0_8px_24px_rgb(24_24_27/0.1)]"
        style={{ left: cx - PAD / 2, top: cy - PAD / 2, width: PAD, height: PAD, padding: PAD_INSET - 1 }}
      >
        <div className="grid grid-cols-3 gap-1">
          {[0, 1, 2].flatMap((row) =>
            [0, 1, 2].map((col) => {
              const cell = CELLS.find((item) => item.row === row && item.col === col);
              if (!cell) return <span key={`${row}-${col}`} className="size-[26px]" />;
              const CellIcon = ICONS[cell.target];
              const on = cell.target === target;
              return (
                <span
                  key={cell.target}
                  title={cell.label}
                  className={cn(
                    "flex size-[26px] items-center justify-center rounded-md",
                    on ? "bg-lake text-[var(--text-inverse)]" : "border border-border bg-muted text-muted-foreground",
                  )}
                >
                  <CellIcon className="size-[13px]" />
                </span>
              );
            }),
          )}
        </div>
      </div>
      <div
        aria-hidden
        className="absolute flex h-6 w-[156px] items-center gap-1 rounded-lg border border-border bg-surface pr-1.5 pl-2.5 shadow-[0_8px_24px_rgb(24_24_27/0.1)]"
        style={{ left: x - grab.x, top: y - grab.y }}
      >
        <Icon className="size-[13px] shrink-0 text-foreground" />
        <span className="truncate type-body-medium text-foreground">{name}</span>
      </div>
    </div>,
    document.body,
  );
}
