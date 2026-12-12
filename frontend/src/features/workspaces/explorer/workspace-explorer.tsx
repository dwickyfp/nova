import { useEffect, useMemo, useState, type ComponentType, type CSSProperties, type DragEvent, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { MembersStrip } from "./members-strip";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  Columns3,
  Copy,
  Download,
  Eye,
  FileCode,
  FileCode2,
  FileSpreadsheet,
  Folder,
  FolderPlus,
  History,
  Link,
  Minus,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  X,
  Settings,
  Share2,
  Trash2,
  User,
  Users,
} from "../icons";
import { toast } from "sonner";
import {
  FileTree,
  FileTreeFile,
  FileTreeFolder,
  FileTreeIcon,
} from "@/components/ai-elements/file-tree";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { isEditableName, isNotebookName } from "../notebook/names";
import type { WorkspaceEntry } from "../types";
import { canEditSpace, downloadEntry, workspaceApi, type WorkspaceSpace } from "./api";
import type { ExplorerController, Place } from "./controller";
import { CreateWorkspaceDialog } from "./create-workspace-dialog";
import { ManageWorkspacesDialog } from "./manage-workspaces-dialog";
import { ShareDialog } from "./share-dialog";
import { childrenOf, filterEntries, moveTargets, subtree } from "./tree-data";
import { moveAmong, stepAmong, useTreeOrder } from "./tree-order";

type MenuItem =
  | { kind: "separator" }
  | { kind: "label"; text: string }
  | {
      kind: "item";
      label: string;
      icon: ComponentType<{ className?: string }>;
      onSelect: () => void;
      disabled?: boolean;
      destructive?: boolean;
      shortcut?: string;
    };

const entryKey = (space: WorkspaceSpace, path: string) => `${space.id}:${path}`;

function entryIcon(entry: WorkspaceEntry, open = false) {
  const Icon = isNotebookName(entry.name)
    ? NotebookPen
    : isEditableName(entry.name)
      ? FileCode
      : FileSpreadsheet;
  return (
    <FileTreeIcon className={open ? "text-lake" : undefined}>
      <Icon />
    </FileTreeIcon>
  );
}

/**
 * One menu, shown on right-click and from the row's "⋯" button. While it is
 * open the right-clicked row keeps a lake ring (frame 02m).
 */
function RowMenu({ items, children, entryId }: { items: MenuItem[]; children: ReactNode; entryId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <ContextMenu onOpenChange={setOpen}>
      <ContextMenuTrigger asChild>
        <div
          data-entry-id={entryId}
          data-menu-open={open ? "" : undefined}
          className="data-[menu-open]:[&>*>[role=treeitem]>button]:ring-[1.5px] data-[menu-open]:[&>*>[role=treeitem]>button]:ring-inset data-[menu-open]:[&>*>[role=treeitem]>button]:ring-lake data-[menu-open]:[&>*>*>[role=treeitem]>button]:ring-[1.5px] data-[menu-open]:[&>*>*>[role=treeitem]>button]:ring-inset data-[menu-open]:[&>*>*>[role=treeitem]>button]:ring-lake"
        >
          {children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-[220px]">
        {items.map((item, index) =>
          item.kind === "separator" ? (
            <ContextMenuSeparator key={index} />
          ) : item.kind === "label" ? (
            <ContextMenuLabel key={index}>
              {item.text}
            </ContextMenuLabel>
          ) : (
            <ContextMenuItem
              key={index}
              disabled={item.disabled}
              onSelect={item.onSelect}
              className={item.destructive ? "text-destructive focus:text-destructive" : undefined}
            >
              <item.icon className="size-3.5" />
              {item.label}
              {item.shortcut ? <ContextMenuShortcut>{item.shortcut}</ContextMenuShortcut> : null}
            </ContextMenuItem>
          ),
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function RowMenuButton({ items, label }: { items: MenuItem[]; label: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={label}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {items.map((item, index) =>
          item.kind === "separator" ? (
            <DropdownMenuSeparator key={index} />
          ) : item.kind === "label" ? (
            <DropdownMenuLabel key={index}>
              {item.text}
            </DropdownMenuLabel>
          ) : (
            <DropdownMenuItem
              key={index}
              disabled={item.disabled}
              onSelect={item.onSelect}
              className={item.destructive ? "text-destructive focus:text-destructive" : undefined}
            >
              <item.icon className="size-3.5" />
              {item.label}
              {item.shortcut ? <DropdownMenuShortcut>{item.shortcut}</DropdownMenuShortcut> : null}
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What the person calls a workspace: their own is always "My workspace". */
export function spaceLabel(space: WorkspaceSpace) {
  return space.kind === "personal" ? "My workspace" : space.name;
}

/** A 24 px icon tile (SPEC Icon tile, size 24). */
/** Shared workspaces take turns through these tones (frame 02c), so neighbours differ. */
const SHARED_TILE_TONES = [
  "bg-tile-green-bg text-tile-green",
  "bg-tile-amber-bg text-tile-amber",
  "bg-tile-teal-bg text-tile-teal",
];

function SpaceTile({ space, index = 0 }: { space: WorkspaceSpace; index?: number }) {
  const Icon = space.kind === "personal" ? User : Users;
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-sm [&>svg]:size-3.5",
        space.kind === "personal"
          ? "bg-tile-lake-bg text-tile-lake"
          : SHARED_TILE_TONES[index % SHARED_TILE_TONES.length],
      )}
    >
      {/* text-current: menu items otherwise grey every icon inside them. */}
      <Icon className="size-3.5 text-current" />
    </span>
  );
}

/**
 * The workspace name at the top of the panel is a switcher (RULES 10, frame
 * 02c): search, "Yours", "Shared with you" with each workspace's access, then
 * Create workspace.
 */
function WorkspaceSwitcher({
  current,
  spaces,
  onSwitch,
  onCreate,
  onManage,
}: {
  current: WorkspaceSpace;
  spaces: WorkspaceSpace[];
  onSwitch: (space: WorkspaceSpace) => void;
  onCreate: () => void;
  onManage: () => void;
}) {
  const [find, setFind] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  // How each shared workspace is shared, read while the menu is open.
  const shareQueries = useQueries({
    queries: spaces
      .filter((space) => space.kind === "shared")
      .map((space) => ({
        queryKey: ["workspace-shares", space.id],
        queryFn: () => workspaceApi.shares(space.id),
        enabled: menuOpen,
        staleTime: 30_000,
      })),
  });
  const sharedIds = spaces.filter((space) => space.kind === "shared").map((space) => space.id);
  const sharesOf = (space: WorkspaceSpace) => shareQueries[sharedIds.indexOf(space.id)]?.data?.shares ?? [];
  const describe = (space: WorkspaceSpace) => {
    if (space.kind === "personal") return "Private · default";
    const shares = sharesOf(space);
    const roles = shares.flatMap((share) => (share.user ? [] : [share.role ?? ""]));
    const people = shares.flatMap((share) => (share.user ? [share.display_name || share.user] : []));
    const owner = shareQueries[sharedIds.indexOf(space.id)]?.data?.owner_display_name || space.owner;
    if (roles.length && people.length)
      return `Roles ${roles.join(", ")} · ${people.length} ${people.length === 1 ? "person" : "people"}`;
    if (people.length)
      return people.length <= 2
        ? people.join(" and ")
        : `${people.slice(0, 2).join(", ")} and ${people.length - 2} ${people.length === 3 ? "other" : "others"}`;
    if (space.permission === "owner") return roles.length ? `Roles ${roles.join(", ")}` : "Not shared yet";
    return roles.length ? `Shared by ${owner} with ${roles.join(", ")}` : `Shared by ${owner}`;
  };
  const query = find.trim().toLowerCase();
  const visible = spaces.filter((space) => !query || spaceLabel(space).toLowerCase().includes(query));
  const yours = visible.filter((space) => space.kind === "personal");
  const shared = visible.filter((space) => space.kind === "shared");
  const item = (space: WorkspaceSpace, index: number) => {
    const on = space.id === current.id;
    return (
      <DropdownMenuItem
        key={space.id}
        onSelect={() => onSwitch(space)}
        className={cn("h-10 gap-2.5 rounded-[7px] px-2", on && "bg-selected")}
      >
        <SpaceTile space={space} index={index} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate type-body-medium text-foreground">{spaceLabel(space)}</span>
          <span className="truncate type-caption text-muted-foreground">{describe(space)}</span>
        </span>
        {space.kind === "shared" && space.permission !== "owner" ? (
          <span className="flex h-[18px] shrink-0 items-center gap-[3px] rounded-full bg-muted px-1.5 type-caption text-ink-secondary">
            {space.permission === "edit" ? <Pencil className="size-[11px] text-muted-foreground" /> : <Eye className="size-[11px] text-muted-foreground" />}
            {space.permission === "edit" ? "Can edit" : "Can view"}
          </span>
        ) : null}
        {on ? <Check className="size-3.5 text-lake" /> : null}
      </DropdownMenuItem>
    );
  };
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        setMenuOpen(open);
        if (!open) setFind("");
      }}
    >
      {/* 02c marks the open switcher with its fill, not the lake ring other triggers get. */}
      <DropdownMenuTrigger asChild className="data-[state=open]:outline-none">
        <button
          type="button"
          aria-label={`Switch workspace, current ${spaceLabel(current)}`}
          className="flex h-6 min-w-0 items-center gap-1 rounded-sm pr-1.5 pl-1 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-emphasis"
        >
          <span className="truncate type-title-section text-foreground">{spaceLabel(current)}</span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      {/* Frame 02c: the menu lines up with the panel edge, 1 px under the switcher. */}
      <DropdownMenuContent align="start" alignOffset={-22} sideOffset={1} className="flex w-[300px] flex-col gap-0.5 p-1.5">
        <div className="flex h-[26px] items-center gap-1.5 rounded-md border border-input bg-surface px-2">
          <Search aria-hidden className="size-[13px] shrink-0 text-muted-foreground" />
          <input
            aria-label="Find a workspace"
            placeholder="Find a workspace"
            value={find}
            onChange={(event) => setFind(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
            className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        {yours.length ? <DropdownMenuLabel>Yours</DropdownMenuLabel> : null}
        {yours.map(item)}
        {shared.length ? <DropdownMenuLabel>Shared with you</DropdownMenuLabel> : null}
        {shared.map(item)}
        {/* 02c: a plain 1 px line between the list and its actions, no extra margin. */}
        <DropdownMenuSeparator className="mx-0 my-0 bg-[var(--border-subtle)]" />
        <DropdownMenuItem onSelect={onCreate}>
          <Plus className="size-3.5" />
          Create workspace
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onManage}>
          <Settings className="size-3.5" />
          Manage workspaces
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The "Workspace files" section of the workspace panel (RULES 10, frame 02):
 * the workspace switcher, search, Add new and the file tree of the workspace
 * that is open. Right-click (or the row's "⋯") creates, renames, moves and
 * deletes; in a shared workspace the owner also shares, renames and deletes
 * it from the section menu.
 */
export function WorkspaceExplorer({
  personal,
  personalEntries,
  search,
  onSearchChange,
  activeEntryId,
  controller,
  onOpenFile,
  onNewSqlFile,
  onNewNotebook,
  onDeleted,
  onRenamed,
  collapsed = false,
  onCollapsedChange,
  addNew,
  onDuplicate,
  onShowHistory,
  onOpenToSide,
  groupBadges,
  onOpenHistory,
  touch = false,
  compact = false,
  onClose,
  className,
  style,
  sectionRef,
}: {
  /** Sizing from the panel's split (Database explorer below). */
  className?: string;
  style?: CSSProperties;
  sectionRef?: Ref<HTMLElement>;
  /** The 220 px panel beside a collapsed app sidebar (ws_astro frames): no collapse control. */
  compact?: boolean;
  /** The tablet drawer (frame T3): 44 px header, search and rows, no section controls. */
  touch?: boolean;
  /** Closes the drawer (its "×"). */
  onClose?: () => void;
  /** Saves a copy beside the file. */
  onDuplicate?: (entry: WorkspaceEntry, space: WorkspaceSpace) => void;
  /** Opens the file's change history. */
  onShowHistory?: (entry: WorkspaceEntry, space: WorkspaceSpace) => void;
  /** Opens the file in the other editor group. */
  onOpenToSide?: (entry: WorkspaceEntry, space: WorkspaceSpace) => void;
  /** With two editor groups (02s): each group's file, marked A or B. */
  groupBadges?: ReadonlyMap<string, string>;
  /** Opens the History panel for the workspace shown (frame 02g). */
  onOpenHistory?: (space: WorkspaceSpace) => void;
  personal: WorkspaceSpace;
  personalEntries: WorkspaceEntry[];
  search: string;
  onSearchChange?: (value: string) => void;
  activeEntryId: string | null;
  controller: ExplorerController;
  onOpenFile: (entry: WorkspaceEntry, space: WorkspaceSpace) => void;
  onNewSqlFile: (place: Place) => void;
  onNewNotebook: (place: Place) => void;
  onDeleted: (entryIds: string[]) => void;
  /** A file kept its id under a new name: open tabs show the new name. */
  onRenamed?: (entryId: string, name: string) => void;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  /** The "Add new" control, rendered under the search field. */
  addNew?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const spacesQuery = useQuery({
    queryKey: ["workspace-spaces"],
    queryFn: workspaceApi.spaces,
    staleTime: 30_000,
  });
  const shared = useMemo(
    () => (spacesQuery.data?.spaces ?? []).filter((space) => space.kind === "shared"),
    [spacesQuery.data],
  );
  const [currentId, setCurrentId] = useState(personal.id);
  const current =
    (currentId === personal.id ? personal : shared.find((space) => space.id === currentId)) ?? personal;
  const sharedTreeQuery = useQuery({
    queryKey: ["workspace-space-tree", current.id],
    queryFn: () => workspaceApi.sharedTree(current.id),
    staleTime: 15_000,
    enabled: current.kind === "shared",
  });
  const sharedEntries = sharedTreeQuery.data?.entries;

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  // Drag a row, or Alt+↑/↓ on it, to arrange a folder; kept in this browser.
  const { order, reorder } = useTreeOrder(current.id);
  const [dragging, setDragging] = useState<{ id: string; parentPath: string } | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; position: "before" | "after" } | null>(null);
  const [moved, setMoved] = useState("");
  const [selected, setSelected] = useState<string | null>(null);

  const entries = useMemo(
    () => (current.kind === "personal" ? personalEntries : filterEntries(sharedEntries ?? [], search)),
    [current.kind, personalEntries, sharedEntries, search],
  );

  // Open the folders that lead to the open file, and while searching every
  // folder, so the file in the editor and every match are visible.
  useEffect(() => {
    const open = new Set<string>();
    if (search.trim()) {
      for (const entry of entries) if (entry.entry_type === "folder") open.add(entryKey(current, entry.path));
    }
    const active = entries.find((entry) => entry.id === activeEntryId);
    let parent = active?.parent_path ?? "";
    while (parent) {
      open.add(entryKey(current, parent));
      parent = entries.find((entry) => entry.path === parent)?.parent_path ?? "";
    }
    if (!open.size) return;
    setExpanded((now) => {
      if ([...open].every((key) => now.has(key))) return now;
      return new Set([...now, ...open]);
    });
  }, [search, entries, activeEntryId, current]);

  const refresh = (space: WorkspaceSpace) =>
    queryClient.invalidateQueries({
      queryKey: space.kind === "personal" ? ["workspace-tree"] : ["workspace-space-tree", space.id],
    });

  const switchTo = (space: WorkspaceSpace) => {
    setCurrentId(space.id);
    controller.setPlace({ space, parentPath: "" });
  };

  const createItems = (place: Place): MenuItem[] => {
    const writable = canEditSpace(place.space);
    return [
      { kind: "item", label: "New SQL file", icon: FileCode2, disabled: !writable,
        onSelect: () => onNewSqlFile(place) },
      { kind: "item", label: "New notebook", icon: NotebookPen, disabled: !writable,
        onSelect: () => onNewNotebook(place) },
      { kind: "item", label: "New folder", icon: FolderPlus, disabled: !writable,
        onSelect: () => controller.open({ kind: "new-folder", place }) },
    ];
  };

  const sectionItems = (space: WorkspaceSpace): MenuItem[] => {
    const items = createItems({ space, parentPath: "" });
    items.push({ kind: "separator" }, { kind: "item", label: "Refresh", icon: RefreshCw, onSelect: () => void refresh(space) });
    if (space.kind === "shared") {
      items.push({ kind: "separator" });
      if (space.permission === "owner") {
        items.push(
          { kind: "item", label: "Share with roles…", icon: Share2,
            onSelect: () => controller.open({ kind: "share", space }) },
          { kind: "item", label: "Rename workspace", icon: Pencil,
            onSelect: () => controller.open({ kind: "rename-workspace", space }) },
          { kind: "item", label: "Delete workspace", icon: Trash2, destructive: true,
            onSelect: () => controller.open({ kind: "delete-workspace", space }) },
        );
      } else {
        items.push({
          kind: "label",
          text: `Shared by ${space.owner}, ${space.permission === "edit" ? "can edit" : "can view"}`,
        });
      }
    }
    return items;
  };

  const entryItems = (space: WorkspaceSpace, entry: WorkspaceEntry): MenuItem[] => {
    const writable = canEditSpace(space);
    const remove: MenuItem = { kind: "item", label: "Delete", icon: Trash2, destructive: true, disabled: !writable,
      shortcut: "⌫", onSelect: () => controller.open({ kind: "delete", space, entry }) };
    const rename: MenuItem = { kind: "item", label: "Rename", icon: Pencil, disabled: !writable, shortcut: "F2",
      onSelect: () => controller.open({ kind: "rename", space, entry }) };
    const move: MenuItem = { kind: "item", label: "Move to…", icon: Folder, disabled: !writable,
      onSelect: () => controller.open({ kind: "move", space, entry }) };
    if (entry.entry_type === "folder") {
      return [...createItems({ space, parentPath: entry.path }), { kind: "separator" }, rename, move,
        { kind: "separator" }, remove];
    }
    const editable = isEditableName(entry.name);
    return [
      { kind: "item", label: "Open", icon: FileCode, shortcut: "↵", onSelect: () => onOpenFile(entry, space) },
      ...(onOpenToSide && editable
        ? [{ kind: "item", label: "Open to the side", icon: Columns3, onSelect: () => onOpenToSide(entry, space) } as MenuItem]
        : []),
      { kind: "separator" },
      rename,
      ...(onDuplicate && editable
        ? [{ kind: "item", label: "Duplicate", icon: Copy, shortcut: "⌘D", disabled: !writable,
            onSelect: () => onDuplicate(entry, space) } as MenuItem]
        : []),
      move,
      { kind: "item", label: "Copy path", icon: Link, onSelect: () => {
        void navigator.clipboard.writeText(`${spaceLabel(space)}/${entry.path}`);
        toast.success("Path copied");
      } },
      { kind: "item", label: "Download", icon: Download,
        onSelect: () => void downloadEntry(entry).catch((error: Error) => toast.error(error.message)) },
      ...(onShowHistory && editable
        ? ([{ kind: "separator" }, { kind: "item", label: "Show history", icon: History,
            onSelect: () => onShowHistory(entry, space) }] as MenuItem[])
        : []),
      { kind: "separator" },
      remove,
    ];
  };

  const arrange = (parentPath: string, entry: WorkspaceEntry) => {
    const siblings = childrenOf(entries, parentPath, order[parentPath]).map((item) => item.id);
    return {
      draggable: !search.trim(),
      onDragStart: (event: DragEvent<HTMLDivElement>) => {
        event.stopPropagation();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", entry.name);
        setDragging({ id: entry.id, parentPath });
      },
      onDragOver: (event: DragEvent<HTMLDivElement>) => {
        if (!dragging || dragging.parentPath !== parentPath) return;
        event.preventDefault();
        event.stopPropagation();
        const row = event.currentTarget.getBoundingClientRect();
        const rowHeight = (event.currentTarget.firstElementChild as HTMLElement | null)?.getBoundingClientRect().height ?? row.height;
        const position = event.clientY - row.top < rowHeight / 2 ? "before" : "after";
        if (dropAt?.id !== entry.id || dropAt.position !== position) setDropAt({ id: entry.id, position });
      },
      onDrop: (event: DragEvent<HTMLDivElement>) => {
        if (!dragging || dragging.parentPath !== parentPath || !dropAt) return;
        event.preventDefault();
        event.stopPropagation();
        reorder(parentPath, moveAmong(siblings, dragging.id, dropAt.id, dropAt.position));
        setDragging(null);
        setDropAt(null);
      },
      onDragEnd: () => {
        setDragging(null);
        setDropAt(null);
      },
      onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
        if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        if (!(event.target as HTMLElement).closest("[data-tree-row]")?.isSameNode(event.currentTarget)) return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.key === "ArrowUp" ? -1 : 1;
        const next = stepAmong(siblings, entry.id, step);
        if (next.join() === siblings.join()) return;
        reorder(parentPath, next);
        setMoved(`${entry.name} moved ${step < 0 ? "up" : "down"}`);
      },
      "data-tree-row": "",
      className: "relative",
    };
  };

  const dropLine = (entry: WorkspaceEntry) =>
    dropAt?.id === entry.id && dragging?.id !== entry.id ? (
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-lake",
          dropAt.position === "before" ? "-top-px" : "-bottom-px",
        )}
      />
    ) : null;

  const renderEntries = (space: WorkspaceSpace, parentPath: string): ReactNode =>
    childrenOf(entries, parentPath, order[parentPath]).map((entry) => {
      const key = entryKey(space, entry.path);
      const items = entryItems(space, entry);
      if (entry.entry_type === "folder") {
        return (
          <RowMenu key={entry.id} items={items} entryId={entry.id}>
            <div {...arrange(parentPath, entry)}>
              {dropLine(entry)}
              <FileTreeFolder
                path={key}
                name={entry.name}
                actions={<RowMenuButton items={items} label={`Actions for ${entry.name}`} />}
                rowProps={{
                  onFocus: () => controller.setPlace({ space, parentPath: entry.path }),
                }}
              >
                {renderEntries(space, entry.path)}
              </FileTreeFolder>
            </div>
          </RowMenu>
        );
      }
      const open = entry.id === activeEntryId;
      return (
        <RowMenu key={entry.id} items={items} entryId={entry.id}>
          <div {...arrange(parentPath, entry)}>
            {dropLine(entry)}
            <FileTreeFile
              path={key}
              name={entry.name}
              icon={entryIcon(entry, open || Boolean(groupBadges?.has(entry.id)))}
              trailing={groupBadges?.get(entry.id)}
              className={open ? cn("[&>button]:bg-selected [&>button]:type-body-medium", touch ? "[&>button[data-file-tree-row]]:text-lake [&>button_svg]:text-lake" : "[&>button]:text-foreground") : undefined}
              actions={<RowMenuButton items={items} label={`Actions for ${entry.name}`} />}
              onOpen={() => {
                controller.setPlace({ space, parentPath: entry.parent_path });
                onOpenFile(entry, space);
              }}
            />
          </div>
        </RowMenu>
      );
    });

  // A shared workspace's header holds History and ⋯ (02g); its collapse moves into ⋯.
  const historyInHeader = Boolean(onOpenHistory && current.kind === "shared");
  const items = historyInHeader && !compact
    ? [
        ...sectionItems(current),
        { kind: "separator" } as MenuItem,
        {
          kind: "item",
          label: collapsed ? "Expand workspace files" : "Collapse workspace files",
          icon: collapsed ? Plus : Minus,
          onSelect: () => onCollapsedChange?.(!collapsed),
        } as MenuItem,
      ]
    : sectionItems(current);
  const loading = current.kind === "shared" && sharedTreeQuery.isLoading;

  return (
    <section
      ref={sectionRef}
      aria-label="Workspace files"
      style={style}
      className={cn(
        "flex min-h-0 shrink-0 flex-col",
        touch
          ? "flex-1 gap-1 [&_[data-file-tree-row]]:text-foreground [--tree-file-shift:0px] [--tree-indent:18px] [--tree-pad:8px] [--tree-row-h:44px] [&_[data-file-tree-row]]:my-[1.5px] [&_[data-file-tree-row]]:gap-2 [&_[data-file-tree-row]]:rounded-lg [&_[data-file-tree-row]_svg]:size-4 [&_[data-file-tree-row]>svg:first-child]:size-3.5"
          : "gap-1.5 border-b border-border px-2 pt-2 pb-2.5",
        !touch && !collapsed && "max-h-[58%]",
        className,
      )}
    >
      {touch ? (
        <div className="flex h-11 shrink-0 items-center gap-1.5 pl-1.5">
          <WorkspaceSwitcher
            current={current}
            spaces={[personal, ...shared]}
            onSwitch={switchTo}
            onCreate={() => controller.open({ kind: "new-workspace" })}
            onManage={() => controller.open({ kind: "manage-workspaces" })}
          />
          <span className="flex-1" />
          {addNew}
          <button
            type="button"
            aria-label="Close files"
            onClick={onClose}
            className="flex size-11 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X size={20} />
          </button>
        </div>
      ) : (
      <div className="flex h-6 shrink-0 items-center gap-1 pl-1">
        {current.kind === "personal" ? (
          <User aria-hidden className="size-[13px] shrink-0 text-muted-foreground" />
        ) : (
          <Users aria-hidden className="size-[13px] shrink-0 text-muted-foreground" />
        )}
        <WorkspaceSwitcher
          current={current}
          spaces={[personal, ...shared]}
          onSwitch={switchTo}
          onCreate={() => controller.open({ kind: "new-workspace" })}
          onManage={() => controller.open({ kind: "manage-workspaces" })}
        />
        {current.kind === "shared" && current.permission === "view" ? (
          <span className="shrink-0 type-caption text-muted-foreground">View only</span>
        ) : null}
        <span className="flex-1" />
        {onOpenHistory && current.kind === "shared" ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`History of ${spaceLabel(current)}`}
            title="History"
            onClick={() => onOpenHistory(current)}
          >
            <History />
          </Button>
        ) : null}
        <RowMenuButton items={items} label={`Actions for ${spaceLabel(current)}`} />
        {compact || historyInHeader ? null : (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={collapsed ? "Expand workspace files" : "Collapse workspace files"}
            aria-expanded={!collapsed}
            onClick={() => onCollapsedChange?.(!collapsed)}
          >
            {collapsed ? <Plus /> : <Minus />}
          </Button>
        )}
      </div>
      )}
      {collapsed && !touch && !compact ? null : (
        <>
          <div
            className={cn(
              "flex shrink-0 items-center border bg-surface focus-within:border-lake focus-within:ring-[3px] focus-within:ring-lake/20",
              touch ? "h-11 gap-2 rounded-[10px] border-input px-2.5" : "h-[26px] gap-1.5 rounded-(--radius-nav) border-shell ps-2 pe-[5px]",
            )}
          >
            <Search aria-hidden className={cn("shrink-0 text-muted-foreground", touch ? "size-4" : "size-[13px]")} />
            <input
              aria-label="Search files"
              placeholder="Search files"
              value={search}
              onChange={(event) => onSearchChange?.(event.target.value)}
              className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
          <MembersStrip space={current} />
          {touch ? null : addNew}
          <RowMenu items={createItems({ space: current, parentPath: "" })}>
            <div className="-mx-0 min-h-0 overflow-y-auto">
              <FileTree
                aria-label={`Files in ${spaceLabel(current)}`}
                expanded={expanded}
                onExpandedChange={setExpanded}
                selectedPath={selected}
                onSelect={setSelected}
              >
                {entries.length ? (
                  renderEntries(current, "")
                ) : (
                  <p className="px-2 py-1.5 type-caption text-muted-foreground">
                    {loading ? "Loading files" : search.trim() ? "No matching files" : "No files yet"}
                  </p>
                )}
              </FileTree>
              <span role="status" className="sr-only">{moved}</span>
            </div>
          </RowMenu>
          {touch ? (
            <p className="w-[290px] type-caption text-muted-foreground">
              Tap a file to open it and the drawer closes. Swipe left or tap outside to close it.
            </p>
          ) : null}
        </>
      )}

      <ExplorerDialogs
        controller={controller}
        entriesOf={(space) =>
          space.kind === "personal" ? personalEntries : space.id === current.id ? (sharedEntries ?? []) : []
        }
        refresh={refresh}
        onExpand={(key) => {
          if (key.startsWith("root:")) {
            // A new shared workspace may not be listed yet; open it by id.
            setCurrentId(key.slice("root:".length));
            return;
          }
          setExpanded((now) => new Set(now).add(key));
        }}
        onDeleted={(ids) => {
          onDeleted(ids);
          if (controller.dialog?.kind === "delete-workspace") setCurrentId(personal.id);
        }}
        onRenamed={onRenamed}
      />
    </section>
  );
}

function NameDialog({
  open,
  title,
  description,
  initial,
  action,
  onSubmit,
  onOpenChange,
}: {
  open: boolean;
  title: string;
  description: string;
  initial: string;
  action: string;
  onSubmit: (name: string) => Promise<void>;
  onOpenChange: (open: boolean) => void;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setName(initial);
  }, [open, initial]);
  const submit = async () => {
    const clean = name.trim();
    if (!clean) return;
    setBusy(true);
    try {
      await onSubmit(clean);
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Could not ${action.toLowerCase()}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <Input
          autoFocus
          aria-label="Name"
          value={name}
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void submit();
          }}
        />
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={busy || !name.trim()} onClick={() => void submit()}>
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ExplorerDialogs({
  controller,
  entriesOf,
  refresh,
  onExpand,
  onDeleted,
  onRenamed,
}: {
  controller: ExplorerController;
  entriesOf: (space: WorkspaceSpace) => WorkspaceEntry[];
  refresh: (space: WorkspaceSpace) => Promise<void>;
  onExpand: (key: string) => void;
  onDeleted: (entryIds: string[]) => void;
  onRenamed?: (entryId: string, name: string) => void;
}) {
  const queryClient = useQueryClient();
  const { dialog, close } = controller;
  const onOpenChange = (open: boolean) => {
    if (!open) close();
  };
  const [target, setTarget] = useState<string>("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (dialog?.kind === "move") setTarget("");
  }, [dialog]);

  const spacesChanged = () => queryClient.invalidateQueries({ queryKey: ["workspace-spaces"] });

  return (
    <>
      <NameDialog
        open={dialog?.kind === "new-folder"}
        title="New folder"
        description={
          dialog?.kind === "new-folder"
            ? `In ${dialog.place.parentPath ? `${dialog.place.space.name} / ${dialog.place.parentPath}` : dialog.place.space.name}`
            : ""
        }
        initial="New folder"
        action="Create folder"
        onOpenChange={onOpenChange}
        onSubmit={async (name) => {
          if (dialog?.kind !== "new-folder") return;
          const { space, parentPath } = dialog.place;
          await workspaceApi.createFolder(space.id, parentPath, name);
          await refresh(space);
          onExpand(parentPath ? `${space.id}:${parentPath}` : `root:${space.id}`);
        }}
      />

      <ManageWorkspacesDialog controller={controller} />

      <CreateWorkspaceDialog
        open={dialog?.kind === "new-workspace"}
        onOpenChange={onOpenChange}
        onCreated={(space) => {
          void spacesChanged();
          onExpand(`root:${space.id}`);
        }}
      />

      <NameDialog
        open={dialog?.kind === "rename"}
        title={dialog?.kind === "rename" ? `Rename ${dialog.entry.name}` : "Rename"}
        description="Open tabs keep working under the new name."
        initial={dialog?.kind === "rename" ? dialog.entry.name : ""}
        action="Rename"
        onOpenChange={onOpenChange}
        onSubmit={async (name) => {
          if (dialog?.kind !== "rename") return;
          const { entry } = await workspaceApi.move(dialog.entry.id, name, dialog.entry.parent_path);
          onRenamed?.(entry.id, entry.name);
          await refresh(dialog.space);
        }}
      />

      <NameDialog
        open={dialog?.kind === "rename-workspace"}
        title="Rename workspace"
        description="Everyone it is shared with sees the new name."
        initial={dialog?.kind === "rename-workspace" ? dialog.space.name : ""}
        action="Rename"
        onOpenChange={onOpenChange}
        onSubmit={async (name) => {
          if (dialog?.kind !== "rename-workspace") return;
          await workspaceApi.renameSpace(dialog.space.id, name);
          await spacesChanged();
        }}
      />

      <Dialog open={dialog?.kind === "move"} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{dialog?.kind === "move" ? `Move ${dialog.entry.name}` : "Move"}</DialogTitle>
            <DialogDescription>
              {dialog?.kind === "move" ? `To another folder in ${dialog.space.name}` : ""}
            </DialogDescription>
          </DialogHeader>
          {dialog?.kind === "move" ? (
            <Select value={target} onValueChange={setTarget}>
              <SelectTrigger aria-label="Destination folder">
                <SelectValue placeholder="Choose a folder" />
              </SelectTrigger>
              <SelectContent>
                {moveTargets(entriesOf(dialog.space), dialog.entry).map((path) => (
                  <SelectItem key={path || "(top)"} value={path || "(top)"}>
                    {path || `${dialog.space.name} (top level)`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button
              disabled={!target || busy}
              onClick={async () => {
                if (dialog?.kind !== "move") return;
                setBusy(true);
                try {
                  const destination = target === "(top)" ? "" : target;
                  await workspaceApi.move(dialog.entry.id, dialog.entry.name, destination);
                  await refresh(dialog.space);
                  if (destination) onExpand(`${dialog.space.id}:${destination}`);
                  close();
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : "Could not move it");
                } finally {
                  setBusy(false);
                }
              }}
            >
              Move
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={dialog?.kind === "delete"}
        onOpenChange={onOpenChange}
        destructive
        isLoading={busy}
        title={dialog?.kind === "delete" ? `Delete ${dialog.entry.name}?` : "Delete?"}
        desc={
          dialog?.kind === "delete"
            ? dialog.entry.entry_type === "folder"
              ? "The folder and everything in it are deleted."
              : dialog.space.kind === "shared"
                ? "It is deleted for everyone this workspace is shared with."
                : "The file is deleted."
            : ""
        }
        confirmText="Delete"
        handleConfirm={async () => {
          if (dialog?.kind !== "delete") return;
          setBusy(true);
          try {
            const removed = subtree(entriesOf(dialog.space), dialog.entry).map((e) => e.id);
            await workspaceApi.remove(dialog.entry.id);
            onDeleted(removed);
            await refresh(dialog.space);
            close();
          } catch (error) {
            toast.error(error instanceof Error ? error.message : "Could not delete it");
          } finally {
            setBusy(false);
          }
        }}
      />

      <ConfirmDialog
        open={dialog?.kind === "delete-workspace"}
        onOpenChange={onOpenChange}
        destructive
        isLoading={busy}
        title={dialog?.kind === "delete-workspace" ? `Delete ${dialog.space.name}?` : "Delete?"}
        desc="The workspace and all its files are deleted for everyone it is shared with."
        confirmText="Delete workspace"
        handleConfirm={async () => {
          if (dialog?.kind !== "delete-workspace") return;
          setBusy(true);
          try {
            const removed = entriesOf(dialog.space).map((e) => e.id);
            await workspaceApi.deleteSpace(dialog.space.id);
            onDeleted(removed);
            controller.setPlace({
              space: (await queryClient.fetchQuery({
                queryKey: ["workspace-spaces"],
                queryFn: workspaceApi.spaces,
              })).spaces[0],
              parentPath: "",
            });
            close();
          } catch (error) {
            toast.error(error instanceof Error ? error.message : "Could not delete the workspace");
          } finally {
            setBusy(false);
          }
        }}
      />

      <ShareDialog
        space={dialog?.kind === "share" ? dialog.space : null}
        onOpenChange={onOpenChange}
      />
    </>
  );
}
