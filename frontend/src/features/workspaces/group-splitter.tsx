import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { clampRatio, minGroupSize, type GroupDirection } from "./editor-groups";

/** Width of the splitter itself (02s): 7 px with a border on each side. */
export const SPLITTER_SIZE = 7;

/**
 * The splitter between two editor groups. Hover shows how to use it (02s);
 * dragging shows a lake line, both groups' shares and sizes, and where each
 * group's minimum stops it (02t). Double-click makes the groups equal.
 */
export function GroupSplitter({
  direction,
  ratio,
  total,
  onRatio,
}: {
  direction: GroupDirection;
  ratio: number;
  /** Size of the groups' box along the split, in px. */
  total: number;
  onRatio: (ratio: number) => void;
}) {
  const row = direction === "row";
  const min = minGroupSize(direction);
  const [drag, setDrag] = useState<number | null>(null);
  // 02s: the hint sits beside the pointer along the splitter, not at its centre.
  const [pointerAt, setPointerAt] = useState<number | null>(null);
  const startRef = useRef<{ pointer: number; ratio: number } | null>(null);
  const space = Math.max(0, total - SPLITTER_SIZE);
  const at = drag ?? ratio;
  const first = Math.round(space * at);
  const second = space - first;

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    startRef.current = { pointer: row ? event.clientX : event.clientY, ratio };
    setDrag(ratio);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setPointerAt(row ? event.clientY - rect.top : event.clientX - rect.left);
    const start = startRef.current;
    if (!start || !space) return;
    const delta = (row ? event.clientX : event.clientY) - start.pointer;
    setDrag(clampRatio(start.ratio + delta / space, space, min));
  };
  const finish = () => {
    if (startRef.current && drag !== null) onRatio(drag);
    startRef.current = null;
    setDrag(null);
  };
  const share = (value: number) => `${Math.round((value / Math.max(1, space)) * 100)}%`;
  const lowGuard = Math.min(space / 2, min);

  return (
    <>
      <Tooltip open={drag !== null ? false : undefined}>
        <TooltipTrigger asChild>
          <div
            role="separator"
            aria-orientation={row ? "vertical" : "horizontal"}
            aria-label="Resize editor groups"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(at * 100)}
            tabIndex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={finish}
            onPointerLeave={() => setPointerAt(null)}
            onPointerCancel={finish}
            onDoubleClick={() => onRatio(0.5)}
            onKeyDown={(event) => {
              const step = event.shiftKey ? 0.1 : 0.02;
              const back = row ? "ArrowLeft" : "ArrowUp";
              const forward = row ? "ArrowRight" : "ArrowDown";
              if (event.key === back || event.key === forward) {
                event.preventDefault();
                onRatio(clampRatio(ratio + (event.key === forward ? step : -step), space, min));
              } else if (event.key === "Enter") {
                event.preventDefault();
                onRatio(0.5);
              }
            }}
            className={cn(
              "group/splitter flex shrink-0 items-center justify-center border-border bg-subtle outline-none hover:bg-lake-subtle focus-visible:bg-lake-subtle",
              row ? "w-[7px] cursor-col-resize border-x" : "h-[7px] cursor-row-resize border-y",
              drag !== null && "bg-lake-subtle",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "rounded-[2px] bg-input group-hover/splitter:bg-lake group-focus-visible/splitter:bg-lake",
                row ? "h-7 w-[3px]" : "h-[3px] w-7",
                drag !== null && "bg-lake",
              )}
            />
          </div>
        </TooltipTrigger>
        <TooltipContent
          side={row ? "right" : "bottom"}
          sideOffset={8}
          align={pointerAt === null ? "center" : "start"}
          // Centre the 24 px tall (or about 260 px wide) hint on the pointer.
          alignOffset={pointerAt === null ? 0 : Math.max(0, pointerAt - (row ? 12 : 130))}
        >
          Drag to resize · Double-click to make equal
        </TooltipContent>
      </Tooltip>
      {drag !== null ? (
        // 02t: the line follows the pointer; the guards mark each group's minimum.
        <div aria-hidden className="pointer-events-none absolute inset-0 z-30">
          {[lowGuard, space - lowGuard].map((offset, index) => (
            <div
              key={index}
              className={cn("absolute bg-lake/30", row ? "top-0 bottom-0 w-px" : "right-0 left-0 h-px")}
              style={row ? { left: offset } : { top: offset }}
            >
              <span
                className={cn(
                  "absolute rounded-md border border-border bg-surface px-1.5 py-0.5 type-caption whitespace-nowrap text-lake shadow-[var(--shadow-popover)]",
                  row ? "-top-2.5 left-0 -translate-x-1/2" : "top-0 left-4 -translate-y-1/2",
                )}
              >
                Min {min} px
              </span>
            </div>
          ))}
          <div
            className={cn("absolute bg-lake", row ? "top-0 bottom-0 w-0.5" : "right-0 left-0 h-0.5")}
            style={row ? { left: first + 2 } : { top: first + 2 }}
          />
          <div
            role="status"
            className={cn(
              "absolute flex items-center gap-[5px] rounded-lg border border-border bg-surface px-2.5 py-[5px] whitespace-nowrap shadow-[var(--shadow-popover)] tabular-nums",
              row ? "top-[328px] -translate-x-1/2" : "left-1/2 -translate-x-1/2 -translate-y-1/2",
            )}
            style={row ? { left: first + 3 } : { top: first + 3 }}
          >
            <span className="type-caption-medium text-foreground">{share(first)}</span>
            <span className="type-caption text-muted-foreground">{first} px</span>
            <span className="type-caption text-muted-foreground">·</span>
            <span className="type-caption-medium text-foreground">{share(second)}</span>
            <span className="type-caption text-muted-foreground">{second} px</span>
          </div>
        </div>
      ) : null}
    </>
  );
}
