import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronRight, File, Folder, FolderOpen } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

/**
 * File Tree (AI Elements pattern): folders are Collapsibles, files are Buttons.
 * `FileTree` keeps which folders are open and which item is selected; it can
 * be controlled (`expanded`, `selectedPath`) or left to manage itself.
 * Rows sit in one column with a 16px indent per level. Selection is not
 * painted: it marks where new items go, and the caller highlights what is
 * open (a row's `className`).
 */
type FileTreeContextValue = {
  expanded: Set<string>;
  toggle: (path: string, open?: boolean) => void;
  selectedPath: string | null;
  select: (path: string) => void;
};

const FileTreeContext = createContext<FileTreeContextValue | null>(null);
const DepthContext = createContext(0);

function useFileTree() {
  const value = useContext(FileTreeContext);
  if (!value) throw new Error("FileTree parts must be inside <FileTree>");
  return value;
}

export function FileTree({
  expanded,
  defaultExpanded,
  onExpandedChange,
  selectedPath = null,
  onSelect,
  className,
  children,
  ...props
}: {
  expanded?: Set<string>;
  defaultExpanded?: Set<string>;
  onExpandedChange?: (expanded: Set<string>) => void;
  selectedPath?: string | null;
  onSelect?: (path: string) => void;
  children: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "onSelect">) {
  const [own, setOwn] = useState<Set<string>>(defaultExpanded ?? new Set());
  const current = expanded ?? own;
  const ref = useRef<HTMLDivElement>(null);

  const toggle = useCallback(
    (path: string, open?: boolean) => {
      const next = new Set(current);
      const shouldOpen = open ?? !next.has(path);
      if (shouldOpen) next.add(path);
      else next.delete(path);
      if (!expanded) setOwn(next);
      onExpandedChange?.(next);
    },
    [current, expanded, onExpandedChange],
  );

  const value = useMemo(
    () => ({ expanded: current, toggle, selectedPath, select: (path: string) => onSelect?.(path) }),
    [current, toggle, selectedPath, onSelect],
  );

  // Up/down move between visible rows, like a file explorer.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = Array.from(
      ref.current?.querySelectorAll<HTMLElement>("[data-file-tree-row]") ?? [],
    );
    const index = rows.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (next) {
      event.preventDefault();
      next.focus();
    }
  };

  return (
    <FileTreeContext.Provider value={value}>
      <div
        ref={ref}
        role="tree"
        onKeyDown={onKeyDown}
        className={cn("flex min-w-0 flex-col gap-px", className)}
        {...props}
      >
        {children}
      </div>
    </FileTreeContext.Provider>
  );
}

// LakeSpace tree row (kit `tree`): 24 high, radius 6, gap 6, padding 0 8 0
// 6 + 14 per level, a 12 px chevron and a 14 px icon, Body in the secondary
// colour. The open file is painted by the caller (bg-selected).
// A touch layout (frame T3) sets --tree-row-h, --tree-pad, --tree-indent and
// --tree-file-shift on an ancestor: 44 px rows, 8 + 18 px per level.
const rowClass =
  "flex h-[var(--tree-row-h,24px)] w-full min-w-0 items-center justify-start gap-1.5 rounded-sm pr-2 text-left type-body text-ink-secondary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring";
const INDENT = 14;

export function FileTreeFolder({
  path,
  name,
  icon,
  actions,
  children,
  className,
  rowProps,
}: {
  path: string;
  name: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  rowProps?: HTMLAttributes<HTMLButtonElement>;
}) {
  const { expanded, toggle, selectedPath, select } = useFileTree();
  const depth = useContext(DepthContext);
  const open = expanded.has(path);
  return (
    <Collapsible open={open} onOpenChange={(next) => toggle(path, next)} className={className}>
      <div role="treeitem" aria-expanded={open} aria-selected={selectedPath === path}
           className="group/row relative flex items-center">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            data-file-tree-row=""
            className={cn(rowClass, actions && RESERVE_ACTIONS)}
            style={{ paddingLeft: `calc(var(--tree-pad, 6px) + ${depth} * var(--tree-indent, ${INDENT}px))` }}
            onClick={() => select(path)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" && !open) {
                event.preventDefault();
                toggle(path, true);
              } else if (event.key === "ArrowLeft" && open) {
                event.preventDefault();
                toggle(path, false);
              }
            }}
            {...rowProps}
          >
            <ChevronRight
              aria-hidden
              className={cn("size-3 shrink-0 text-muted-foreground transition-transform",
                open && "rotate-90")}
            />
            {icon ?? <FileTreeIcon>{open ? <FolderOpen /> : <Folder />}</FileTreeIcon>}
            <FileTreeName>{name}</FileTreeName>
          </button>
        </CollapsibleTrigger>
        {actions ? <FileTreeActions>{actions}</FileTreeActions> : null}
      </div>
      {/* The kit tree is one list with 1 px between every row, nested or not. */}
      <CollapsibleContent role="group" className="flex flex-col gap-px pt-px">
        <DepthContext.Provider value={depth + 1}>{children}</DepthContext.Provider>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function FileTreeFile({
  path,
  name,
  icon,
  actions,
  trailing,
  onOpen,
  className,
  rowProps,
}: {
  path: string;
  name: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  /** A short label at the row's end, such as a count; the actions replace it on hover. */
  trailing?: ReactNode;
  onOpen?: () => void;
  className?: string;
  rowProps?: HTMLAttributes<HTMLButtonElement>;
}) {
  const { selectedPath, select } = useFileTree();
  const depth = useContext(DepthContext);
  const selected = selectedPath === path;
  return (
    <div role="treeitem" aria-selected={selected}
         className={cn("group/row relative flex items-center", className)}>
      <button
        type="button"
        data-file-tree-row=""
        className={cn(rowClass, actions && RESERVE_ACTIONS)}
        // Files line up with folder names: chevron (12) + gap (6).
        style={{ paddingLeft: `calc(var(--tree-pad, 6px) + ${depth} * var(--tree-indent, ${INDENT}px) + var(--tree-file-shift, 18px))` }}
        onClick={() => {
          select(path);
          onOpen?.();
        }}
        {...rowProps}
      >
        {icon ?? (
          <FileTreeIcon>
            <File />
          </FileTreeIcon>
        )}
        <FileTreeName>{name}</FileTreeName>
        {trailing ? (
          <span className={cn("ml-auto shrink-0 pl-1.5 type-caption text-muted-foreground tabular-nums", actions && "group-focus-within/row:opacity-0 group-hover/row:opacity-0")}>
            {trailing}
          </span>
        ) : null}
      </button>
      {actions ? <FileTreeActions>{actions}</FileTreeActions> : null}
    </div>
  );
}

export function FileTreeIcon({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("flex size-3.5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-3.5",
        className)}
    >
      {children}
    </span>
  );
}

export function FileTreeName({ children }: { children: ReactNode }) {
  return <span className="min-w-0 truncate">{children}</span>;
}

// The row names use the full width (frame 02y: "orders_by_region.sql" in a
// 220 px panel); room for the actions opens only while they show.
const RESERVE_ACTIONS = "group-focus-within/row:pr-8 group-hover/row:pr-8";

/** Row actions: shown on hover or keyboard focus, aligned to the row's end. */
export function FileTreeActions({ children }: { children: ReactNode }) {
  return (
    <span className="absolute right-0.5 flex items-center opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100">
      {children}
    </span>
  );
}
