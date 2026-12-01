import { useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  Download,
  Eye,
  FileCode,
  FileCode2,
  FileSpreadsheet,
  FolderInput,
  FolderPlus,
  Minus,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Share2,
  Trash2,
  User,
  Users,
} from "lucide-react";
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
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { isEditableName, isNotebookName } from "../notebook/names";
import type { WorkspaceEntry } from "../types";
import { canEditSpace, downloadEntry, workspaceApi, type WorkspaceSpace } from "./api";
import type { ExplorerController, Place } from "./controller";
import { ShareDialog } from "./share-dialog";
import { childrenOf, filterEntries, moveTargets, subtree } from "./tree-data";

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

/** One menu, shown on right-click and from the row's "⋯" button. */
function RowMenu({ items, children }: { items: MenuItem[]; children: ReactNode }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-56">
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
function SpaceTile({ space }: { space: WorkspaceSpace }) {
  const Icon = space.kind === "personal" ? User : Users;
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-sm [&>svg]:size-3.5",
        space.kind === "personal" ? "bg-tile-lake-bg text-tile-lake" : "bg-tile-green-bg text-tile-green",
      )}
    >
      <Icon />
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
}: {
  current: WorkspaceSpace;
  spaces: WorkspaceSpace[];
  onSwitch: (space: WorkspaceSpace) => void;
  onCreate: () => void;
}) {
  const [find, setFind] = useState("");
  const query = find.trim().toLowerCase();
  const visible = spaces.filter((space) => !query || spaceLabel(space).toLowerCase().includes(query));
  const yours = visible.filter((space) => space.kind === "personal");
  const shared = visible.filter((space) => space.kind === "shared");
  const item = (space: WorkspaceSpace) => {
    const on = space.id === current.id;
    return (
      <DropdownMenuItem
        key={space.id}
        onSelect={() => onSwitch(space)}
        className={cn("h-10 gap-2.5 rounded-[7px] px-2", on && "bg-selected")}
      >
        <SpaceTile space={space} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate type-body-medium text-foreground">{spaceLabel(space)}</span>
          <span className="truncate type-caption text-muted-foreground">
            {space.kind === "personal"
              ? "Private · default"
              : space.permission === "owner"
                ? "You own it"
                : `Shared by ${space.owner}`}
          </span>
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
    <DropdownMenu onOpenChange={(open) => !open && setFind("")}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Switch workspace, current ${spaceLabel(current)}`}
          className="flex h-6 min-w-0 items-center gap-1 rounded-sm pr-1.5 pl-1 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-emphasis"
        >
          <span className="truncate type-title-section text-foreground">{spaceLabel(current)}</span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="w-[300px] p-1.5">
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
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onCreate}>
          <Plus className="size-3.5" />
          Create workspace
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
}: {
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
    const changes: MenuItem[] = [
      { kind: "item", label: "Rename", icon: Pencil, disabled: !writable,
        onSelect: () => controller.open({ kind: "rename", space, entry }) },
      { kind: "item", label: "Move to…", icon: FolderInput, disabled: !writable,
        onSelect: () => controller.open({ kind: "move", space, entry }) },
      { kind: "item", label: "Delete", icon: Trash2, destructive: true, disabled: !writable,
        onSelect: () => controller.open({ kind: "delete", space, entry }) },
    ];
    if (entry.entry_type === "folder") {
      return [...createItems({ space, parentPath: entry.path }), { kind: "separator" }, ...changes];
    }
    return [
      { kind: "item", label: "Open", icon: FileCode, onSelect: () => onOpenFile(entry, space) },
      { kind: "item", label: "Download", icon: Download,
        onSelect: () => void downloadEntry(entry).catch((error: Error) => toast.error(error.message)) },
      { kind: "separator" },
      ...changes,
    ];
  };

  const renderEntries = (space: WorkspaceSpace, parentPath: string): ReactNode =>
    childrenOf(entries, parentPath).map((entry) => {
      const key = entryKey(space, entry.path);
      const items = entryItems(space, entry);
      if (entry.entry_type === "folder") {
        return (
          <RowMenu key={entry.id} items={items}>
            <div>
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
        <RowMenu key={entry.id} items={items}>
          <div>
            <FileTreeFile
              path={key}
              name={entry.name}
              icon={entryIcon(entry, open)}
              className={open ? "[&>button]:bg-selected [&>button]:type-body-medium [&>button]:text-foreground" : undefined}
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

  const items = sectionItems(current);
  const loading = current.kind === "shared" && sharedTreeQuery.isLoading;

  return (
    <section
      aria-label="Workspace files"
      className={cn(
        "flex min-h-0 shrink-0 flex-col gap-1.5 border-b border-border px-2 pt-2 pb-2.5",
        !collapsed && "max-h-[58%]",
      )}
    >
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
        />
        {current.kind === "shared" && current.permission === "view" ? (
          <span className="shrink-0 type-caption text-muted-foreground">View only</span>
        ) : null}
        <span className="flex-1" />
        <RowMenuButton items={items} label={`Actions for ${spaceLabel(current)}`} />
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={collapsed ? "Expand workspace files" : "Collapse workspace files"}
          aria-expanded={!collapsed}
          onClick={() => onCollapsedChange?.(!collapsed)}
        >
          {collapsed ? <Plus /> : <Minus />}
        </Button>
      </div>
      {collapsed ? null : (
        <>
          <div className="flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-input bg-surface px-2 focus-within:border-lake focus-within:ring-[3px] focus-within:ring-lake/20">
            <Search aria-hidden className="size-[13px] shrink-0 text-muted-foreground" />
            <input
              aria-label="Search files"
              placeholder="Search files"
              value={search}
              onChange={(event) => onSearchChange?.(event.target.value)}
              className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
          {addNew}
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
            </div>
          </RowMenu>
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

      <NameDialog
        open={dialog?.kind === "new-workspace"}
        title="New shared workspace"
        description="A place for files you share with roles. You own it; next, choose who sees it."
        initial=""
        action="Create workspace"
        onOpenChange={onOpenChange}
        onSubmit={async (name) => {
          const { space } = await workspaceApi.createSpace(name);
          await spacesChanged();
          onExpand(`root:${space.id}`);
          // Straight on to sharing: a workspace no role sees is only the owner's.
          setTimeout(() => controller.open({ kind: "share", space }), 0);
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
