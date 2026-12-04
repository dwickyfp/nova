import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Copy,
  FileCode,
  FolderOpen,
  Link,
  MoreVertical,
  NotebookPen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { WorkspaceTabState } from "./types";

type TabGeometry = { id: string; left: number; right: number; width: number };
type PendingDrag = {
  id: string;
  pointerId: number;
  startX: number;
  fromIndex: number;
  geometry: TabGeometry[];
  moved: boolean;
};
type DragPreview = {
  id: string;
  fromIndex: number;
  targetIndex: number;
  width: number;
  offsetX: number;
  settling: boolean;
};

function getTabTargetIndex(
  geometry: TabGeometry[],
  draggedId: string,
  draggedCenterX: number,
) {
  return geometry.filter(
    (tab) =>
      tab.id !== draggedId && draggedCenterX > (tab.left + tab.right) / 2,
  ).length;
}

export function WorkspaceTabStrip({
  tabs,
  openTabIds,
  activeTabId,
  onActivate,
  onClose,
  onCloseMany,
  onCopyLink,
  onReorder,
  onRename,
  onNewFile,
  onDuplicate,
  onReveal,
  pinnedIds,
  onTogglePin,
}: {
  tabs: Record<string, WorkspaceTabState>;
  openTabIds: string[];
  activeTabId: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  /** Closes several tabs at once; falls back to closing them one by one. */
  onCloseMany?: (ids: string[]) => void;
  onCopyLink?: (id: string) => void;
  onReorder: (fromId: string, toId: string) => void;
  onRename: (id: string, name: string) => Promise<boolean>;
  onNewFile: () => void;
  /** Saves a copy beside the file and opens it. */
  onDuplicate?: (id: string) => void;
  /** Shows the file in the workspace panel. */
  onReveal?: (id: string) => void;
  /** Pinned tabs sit first, show a pin instead of ×, and stay open on Close others or Close all. */
  pinnedIds?: ReadonlySet<string>;
  onTogglePin?: (id: string) => void;
}) {
  const tabElements = useRef(new Map<string, HTMLDivElement>());
  const pendingDrag = useRef<PendingDrag | null>(null);
  const frame = useRef<number | null>(null);
  const settleTimer = useRef<number | null>(null);
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState<DragPreview | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const visibleTabIds = openTabIds.filter((id) => tabs[id]);
  const closeMany = (ids: string[]) => {
    const closable = ids.filter((id) => !pinnedIds?.has(id));
    if (onCloseMany) onCloseMany(closable);
    else closable.forEach(onClose);
  };
  const scroller = useRef<HTMLDivElement>(null);

  // Bring the active tab into view inside the strip, also when the strip
  // narrows (a smaller window or the file panel opening).
  useEffect(() => {
    const strip = scroller.current;
    if (!strip) return;
    const reveal = () => {
      const tab = activeTabId ? tabElements.current.get(activeTabId) : null;
      if (!tab) return;
      const left = tab.offsetLeft;
      if (left < strip.scrollLeft) strip.scrollLeft = left;
      else if (left + tab.offsetWidth > strip.scrollLeft + strip.clientWidth)
        strip.scrollLeft = left + tab.offsetWidth - strip.clientWidth;
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [activeTabId, visibleTabIds.length]);

  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      if (settleTimer.current !== null)
        window.clearTimeout(settleTimer.current);
    },
    [],
  );

  function previewAt(drag: PendingDrag, clientX: number): DragPreview {
    const source = drag.geometry[drag.fromIndex];
    const offsetX = clientX - drag.startX;
    return {
      id: drag.id,
      fromIndex: drag.fromIndex,
      targetIndex: getTabTargetIndex(
        drag.geometry,
        drag.id,
        source.left + source.width / 2 + offsetX,
      ),
      width: source.width,
      offsetX,
      settling: false,
    };
  }

  function startDrag(event: ReactPointerEvent<HTMLButtonElement>, id: string) {
    if (!event.isPrimary || event.button !== 0 || preview?.settling)
      return;
    const geometry = visibleTabIds.flatMap((tabId) => {
      const element = tabElements.current.get(tabId);
      if (!element) return [];
      const { left, right, width } = element.getBoundingClientRect();
      return [{ id: tabId, left, right, width }];
    });
    const fromIndex = geometry.findIndex((tab) => tab.id === id);
    if (fromIndex < 0) return;
    pendingDrag.current = {
      id,
      pointerId: event.pointerId,
      startX: event.clientX,
      fromIndex,
      geometry,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = pendingDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.moved && Math.abs(event.clientX - drag.startX) < 5) return;
    drag.moved = true;
    const clientX = event.clientX;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setPreview(previewAt(drag, clientX));
    });
  }

  function finishDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = pendingDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    pendingDrag.current = null;
    if (frame.current !== null) {
      cancelAnimationFrame(frame.current);
      frame.current = null;
    }
    if (!drag.moved) return;
    suppressClick.current = true;
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 0);
    const next = previewAt(drag, event.clientX);
    const target = drag.geometry[next.targetIndex];
    const source = drag.geometry[drag.fromIndex];
    const destinationLeft =
      next.targetIndex > drag.fromIndex
        ? target.right - source.width
        : target.left;
    setPreview({
      ...next,
      offsetX: destinationLeft - source.left,
      settling: true,
    });
    settleTimer.current = window.setTimeout(() => {
      if (next.targetIndex !== drag.fromIndex) onReorder(drag.id, target.id);
      setPreview(null);
      settleTimer.current = null;
    }, 150);
  }

  function cancelDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    if (pendingDrag.current?.pointerId !== event.pointerId) return;
    pendingDrag.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    setPreview(null);
  }

  function startRename(id: string) {
    setRenamingId(id);
  }

  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5">
      {/* Tabs scroll here, not the workspace: an overflowing strip would push
          the whole layout sideways when a tab is focused. */}
      <div
        ref={scroller}
        className="relative flex min-w-0 items-center gap-0.5 overflow-x-auto overflow-y-hidden py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {visibleTabIds.map((id, index) => {
          const tab = tabs[id];
          if (!tab) return null;
          const isActive = activeTabId === id;
          const isDragging = preview?.id === id;
          const unsaved = tab.content !== tab.savedContent;
          const shifted =
            preview &&
            !isDragging &&
            (preview.targetIndex > preview.fromIndex &&
            index > preview.fromIndex &&
            index <= preview.targetIndex
              ? -preview.width
              : preview.targetIndex < preview.fromIndex &&
                  index >= preview.targetIndex &&
                  index < preview.fromIndex
                ? preview.width
                : 0);
          const offsetX = isDragging ? preview.offsetX : shifted || 0;
          const notebook = tab.title.toLowerCase().endsWith(".ipynb");
          const Icon = notebook ? NotebookPen : FileCode;
          const showMenu = isActive || renamingId === id;
          return (
            <ContextMenu key={id}>
              <ContextMenuTrigger asChild>
                <div
                  ref={(element) => {
                    if (element) tabElements.current.set(id, element);
                    else tabElements.current.delete(id);
                  }}
                  data-active={isActive ? "true" : undefined}
                  style={
                    offsetX
                      ? { transform: `translate3d(${offsetX}px, 0, 0)` }
                      : undefined
                  }
                  className={cn(
                    // SPEC "Editor tab": 150 x 24, radius 8, padding 0 6 0 10,
                    // gap 4; the active tab is raised (white, border, 1 px shadow).
                    "group relative flex h-6 w-[150px] shrink-0 items-center rounded-md border",
                    isActive
                      ? "z-10 border-border bg-surface shadow-[0_1px_2px_rgb(24_24_27/0.05)]"
                      : "border-transparent hover:bg-muted",
                    preview && "will-change-transform",
                    preview &&
                      (!isDragging || preview.settling) &&
                      "transition-transform duration-150 ease-out",
                    isDragging && "z-30 shadow-md",
                  )}
                >
                  <button
                    type="button"
                    onPointerDown={(event) => startDrag(event, id)}
                    onPointerMove={moveDrag}
                    onPointerUp={finishDrag}
                    onPointerCancel={cancelDrag}
                    onClick={() => {
                      if (!suppressClick.current) onActivate(id);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "F2") {
                        event.preventDefault();
                        startRename(id);
                        return;
                      }
                      if (
                        !event.altKey ||
                        !["ArrowLeft", "ArrowRight"].includes(event.key)
                      )
                        return;
                      const neighbor =
                        visibleTabIds[
                          index + (event.key === "ArrowLeft" ? -1 : 1)
                        ];
                      if (!neighbor) return;
                      event.preventDefault();
                      onReorder(id, neighbor);
                    }}
                    title={tab.title}
                    className={cn(
                      "flex h-full min-w-0 flex-1 cursor-grab touch-none select-none items-center gap-1 rounded-md pl-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing",
                      isActive
                        ? "type-body-medium text-foreground"
                        : "type-body text-ink-secondary",
                    )}
                  >
                    <Icon
                      aria-hidden
                      className={cn(
                        "size-[13px] shrink-0",
                        isActive ? "text-foreground" : "text-muted-foreground",
                      )}
                    />
                    <span className="truncate">{tab.title}</span>
                  </button>
                  <div className="flex shrink-0 items-center gap-1 pr-1.5 pl-1">
                    <RenamePopover
                      title={tab.title}
                      open={renamingId === id}
                      onOpenChange={(open) => setRenamingId(open ? id : null)}
                      onRename={(name) => onRename(id, name)}
                      triggerClassName={cn(
                        showMenu
                          ? "flex"
                          : "hidden group-hover:flex group-focus-within:flex",
                      )}
                    />
                    {unsaved ? (
                      <span
                        role="img"
                        aria-label="Unsaved changes"
                        className="mx-[3px] size-1.5 rounded-full bg-muted-foreground group-hover:hidden"
                      />
                    ) : null}
                    {pinnedIds?.has(id) ? (
                      <button
                        type="button"
                        aria-label={`Unpin ${tab.title}`}
                        className="flex size-4 items-center justify-center rounded-xs text-muted-foreground outline-none hover:bg-emphasis hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => onTogglePin?.(id)}
                      >
                        <Pin className="size-3" />
                      </button>
                    ) : (
                    <button
                      type="button"
                      aria-label={`Close ${tab.title}`}
                      className={cn(
                        "size-4 items-center justify-center rounded-xs text-muted-foreground outline-none hover:bg-emphasis hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                        unsaved ? "hidden group-hover:flex" : "flex",
                      )}
                      onClick={() => onClose(id)}
                    >
                      <X className="size-3" />
                    </button>
                    )}
                  </div>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="w-[236px]">
                <ContextMenuItem onSelect={() => startRename(id)}>
                  <Pencil className="size-3.5" />
                  Rename
                  <ContextMenuShortcut>F2</ContextMenuShortcut>
                </ContextMenuItem>
                {onDuplicate ? (
                  <ContextMenuItem onSelect={() => onDuplicate(id)}>
                    <Copy className="size-3.5" />
                    Duplicate
                  </ContextMenuItem>
                ) : null}
                {onCopyLink ? (
                  <ContextMenuItem onSelect={() => onCopyLink(id)}>
                    <Link className="size-3.5" />
                    Copy link
                  </ContextMenuItem>
                ) : null}
                <ContextMenuSeparator />
                <ContextMenuItem inset aria-label="Close" aria-keyshortcuts="Meta+W" onSelect={() => onClose(id)}>
                  Close
                  <ContextMenuShortcut>⌘W</ContextMenuShortcut>
                </ContextMenuItem>
                <ContextMenuItem
                  inset
                  disabled={visibleTabIds.length < 2}
                  onSelect={() =>
                    closeMany(visibleTabIds.filter((other) => other !== id))
                  }
                >
                  Close other tabs
                </ContextMenuItem>
                <ContextMenuItem
                  inset
                  disabled={index === visibleTabIds.length - 1}
                  onSelect={() => closeMany(visibleTabIds.slice(index + 1))}
                >
                  Close tabs to the right
                </ContextMenuItem>
                <ContextMenuItem
                  inset
                  onSelect={() =>
                    closeMany(
                      visibleTabIds.filter(
                        (other) =>
                          tabs[other] &&
                          tabs[other].content === tabs[other].savedContent,
                      ),
                    )
                  }
                >
                  Close saved tabs
                </ContextMenuItem>
                <ContextMenuItem inset onSelect={() => closeMany(visibleTabIds)}>
                  Close all tabs
                  <ContextMenuShortcut>⇧⌘W</ContextMenuShortcut>
                </ContextMenuItem>
                {onReveal || onTogglePin ? <ContextMenuSeparator /> : null}
                {onReveal ? (
                  <ContextMenuItem onSelect={() => onReveal(id)}>
                    <FolderOpen className="size-3.5" />
                    Reveal in workspace
                  </ContextMenuItem>
                ) : null}
                {onTogglePin ? (
                  <ContextMenuItem onSelect={() => onTogglePin(id)}>
                    {pinnedIds?.has(id) ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                    {pinnedIds?.has(id) ? "Unpin tab" : "Pin tab"}
                  </ContextMenuItem>
                ) : null}
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </div>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        title="New file"
        aria-label="New file"
        onClick={onNewFile}
      >
        <Plus />
      </Button>
    </div>
  );
}

/**
 * The tab's ⋮ (frame 02e): a small rename popover. The field edits the name
 * without its extension, which is kept; the file keeps its id, so links to it
 * still work.
 */
function RenamePopover({
  title,
  open,
  onOpenChange,
  onRename,
  triggerClassName,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: (name: string) => Promise<boolean>;
  triggerClassName?: string;
}) {
  const dot = title.lastIndexOf(".");
  const stem = dot > 0 ? title.slice(0, dot) : title;
  const extension = dot > 0 ? title.slice(dot) : "";
  const [value, setValue] = useState(stem);
  const [busy, setBusy] = useState(false);
  // Frame 02e: the popover lines up with the tab's left edge, not the ⋮.
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [alignOffset, setAlignOffset] = useState(0);
  useEffect(() => {
    if (open) setValue(stem);
  }, [open, stem]);
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const tab = trigger?.parentElement?.parentElement;
    if (!open || !trigger || !tab) return;
    setAlignOffset(Math.round(tab.getBoundingClientRect().left - trigger.getBoundingClientRect().left) - 1);
  }, [open]);

  async function submit() {
    const next = value.trim();
    if (!next || busy) return;
    const name = `${next}${extension}`;
    if (name === title) {
      onOpenChange(false);
      return;
    }
    setBusy(true);
    const saved = await onRename(name);
    setBusy(false);
    if (saved) onOpenChange(false);
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-label={`Options for ${title}`}
          title="Rename"
          className={cn(
            "size-4 items-center justify-center rounded-xs text-muted-foreground outline-none hover:bg-emphasis hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            triggerClassName,
          )}
        >
          <MoreVertical className="size-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        alignOffset={alignOffset}
        sideOffset={8}
        className="flex w-[280px] flex-col gap-2 p-3"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          const input = (event.currentTarget as HTMLElement).querySelector("input");
          input?.focus();
          input?.select();
        }}
      >
        <h3 className="type-title-section text-foreground">Rename file</h3>
        <Input
          aria-label={`Rename ${title}`}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              if (event.nativeEvent.isComposing) return;
              event.preventDefault();
              void submit();
            }
          }}
        />
        <p className="type-caption text-muted-foreground">
          {extension
            ? `Keeps the ${extension} extension. Links to this file still work.`
            : "Links to this file still work."}
        </p>
        <div className="flex justify-end gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy || !value.trim()} onClick={() => void submit()}>
            Rename
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
