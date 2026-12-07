import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ChevronUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { DATABASES_MIN_HEIGHT, FILES_MIN_HEIGHT, SPLIT_KEY_STEP, clampFilesHeight } from "./sidebar-split-state";

function useHeight(element: HTMLElement | null) {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!element) return;
    const measure = () => setHeight(Math.round(element.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return height;
}

/**
 * The 1 px line between Workspace files and Database explorer, with a 7 px
 * grab area. Drag it, or focus it and press ↑/↓ (Shift for larger steps,
 * Home/End for either end); a double-click returns to the natural height.
 */
export function SidebarSplitHandle({
  files,
  panel,
  onHeight,
}: {
  /** The Workspace files section it resizes. */
  files: HTMLElement | null;
  /** The workspace panel holding both sections. */
  panel: HTMLElement | null;
  onHeight: (height: number | null) => void;
}) {
  const filesHeight = useHeight(files);
  const panelHeight = useHeight(panel);
  const startRef = useRef<{ pointer: number; height: number; panel: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const max = Math.max(FILES_MIN_HEIGHT, panelHeight - DATABASES_MIN_HEIGHT - 1);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !files || !panel) return;
    event.preventDefault();
    // preventDefault keeps the drag from selecting text, and also the focus a press gives.
    event.currentTarget.focus();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer the browser no longer tracks: the drag still follows moves over the line.
    }
    startRef.current = {
      pointer: event.clientY,
      height: files.getBoundingClientRect().height,
      panel: panel.getBoundingClientRect().height,
    };
    setDragging(true);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = startRef.current;
    if (!start) return;
    onHeight(clampFilesHeight(start.height + event.clientY - start.pointer, start.panel));
  };
  const finish = () => {
    startRef.current = null;
    setDragging(false);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const current = files?.getBoundingClientRect().height ?? filesHeight;
    const total = panel?.getBoundingClientRect().height ?? panelHeight;
    const step = event.shiftKey ? SPLIT_KEY_STEP * 4 : SPLIT_KEY_STEP;
    let next: number | null = null;
    if (event.key === "ArrowUp") next = current - step;
    else if (event.key === "ArrowDown") next = current + step;
    else if (event.key === "Home") next = FILES_MIN_HEIGHT;
    else if (event.key === "End") next = total;
    if (next === null) return;
    event.preventDefault();
    onHeight(clampFilesHeight(next, total));
  };

  return (
    <div className="relative h-px shrink-0 bg-border">
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize workspace files and database explorer"
        aria-valuemin={FILES_MIN_HEIGHT}
        aria-valuemax={max}
        aria-valuenow={Math.min(max, Math.max(FILES_MIN_HEIGHT, filesHeight))}
        aria-valuetext={`Workspace files ${filesHeight} px`}
        tabIndex={0}
        title="Drag to resize · Double-click to reset"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
        onDoubleClick={() => onHeight(null)}
        onKeyDown={onKeyDown}
        data-dragging={dragging || undefined}
        className="group/split absolute inset-x-0 -top-[3px] z-10 flex h-[7px] cursor-row-resize touch-none items-center justify-center outline-none"
      >
        <span
          aria-hidden
          className={cn(
            "absolute inset-x-0 top-[3px] h-px bg-transparent group-hover/split:bg-lake group-focus-visible/split:bg-lake",
            dragging && "bg-lake",
          )}
        />
        <span
          aria-hidden
          className={cn(
            "relative h-[3px] w-7 rounded-[2px] bg-transparent group-hover/split:bg-lake group-focus-visible/split:bg-lake",
            dragging && "bg-lake",
          )}
        />
      </div>
    </div>
  );
}

/**
 * Database explorer minimized: only its label stays, pinned to the bottom of
 * the workspace panel. Clicking it brings the section back at its last size.
 */
export function DatabaseExplorerBar({ onExpand }: { onExpand: () => void }) {
  return (
    <button
      type="button"
      aria-label="Expand database explorer"
      aria-expanded={false}
      onClick={onExpand}
      className="mt-auto flex h-9 w-full shrink-0 items-center gap-1 border-t border-border pr-2 pl-3 text-left outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <span className="min-w-0 flex-1 truncate type-title-section text-foreground">Database explorer</span>
      {/* The chevron sits where the header's 22 px "–" button was. */}
      <span aria-hidden className="flex size-[22px] shrink-0 items-center justify-center text-muted-foreground">
        <ChevronUp className="size-3.5" />
      </span>
    </button>
  );
}
