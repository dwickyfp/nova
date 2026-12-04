import { useRef, useState, type ComponentType } from "react";
import { FileCode2, Folder, NotebookPen, Plus, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { canEditSpace } from "./api";
import type { ExplorerController, Place } from "./controller";

/** SPEC "Menu item / described": a 26 px outlined tile, a title, a caption and an optional key. */
export function DescribedItem({
  icon: Icon,
  label,
  description,
  shortcut,
  disabled,
  onSelect,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  description: string;
  shortcut?: string;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem disabled={disabled} onSelect={onSelect} className="h-10 gap-2.5">
      <span
        aria-hidden
        className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] border border-border bg-surface text-muted-foreground"
      >
        <Icon className="size-3.5" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate type-body-medium text-foreground">{label}</span>
        <span className="truncate type-caption text-muted-foreground">{description}</span>
      </span>
      {shortcut ? <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut> : null}
    </DropdownMenuItem>
  );
}

/**
 * "Add new" in the workspace panel (frame 02l): a SQL file, a notebook or a
 * folder, created where the person last selected in the tree (a workspace and
 * folder). New workspaces are created from the workspace switcher.
 */
export function NewItemButton({
  controller,
  onSqlFile,
  onNotebook,
  onUpload,
}: {
  controller: ExplorerController;
  onSqlFile: (place: Place) => void;
  onNotebook: (place: Place) => void;
  /** Files picked from the person's computer, stored as they are. */
  onUpload?: (place: Place, files: File[]) => void;
}) {
  const { place } = controller;
  const writable = canEditSpace(place.space);
  const spaceName = place.space.kind === "personal" ? "My workspace" : place.space.name;
  const where = place.parentPath ? `${spaceName} / ${place.parentPath}` : spaceName;
  const picker = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const actions: Record<string, () => void> = {
    s: () => onSqlFile(place),
    n: () => onNotebook(place),
    f: () => controller.open({ kind: "new-folder", place }),
  };
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            size="sm"
            variant="secondary"
            className="w-full shrink-0"
            title={`Add a file or folder in ${where}`}
          >
            <Plus />
            Add new
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={4}
          className="w-[280px]"
          aria-label={`Add new in ${where}`}
          onKeyDown={(event) => {
            // The key hints (S, N, F) create the item directly.
            const action = writable && !event.metaKey && !event.ctrlKey && !event.altKey
              ? actions[event.key.toLowerCase()]
              : undefined;
            if (!action) return;
            event.preventDefault();
            setOpen(false);
            action();
          }}
        >
          <DescribedItem
            icon={FileCode2}
            label="SQL file"
            description="Query one or more databases"
            shortcut="S"
            disabled={!writable}
            onSelect={actions.s}
          />
          <DescribedItem
            icon={NotebookPen}
            label="Notebook"
            description="Python and SQL cells with outputs"
            shortcut="N"
            disabled={!writable}
            onSelect={actions.n}
          />
          <DescribedItem
            icon={Folder}
            label="Folder"
            description="Group files in this workspace"
            shortcut="F"
            disabled={!writable}
            onSelect={actions.f}
          />
          {onUpload ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!writable} onSelect={() => picker.current?.click()}>
                <Upload />
                Upload files
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {onUpload ? (
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-hidden
          tabIndex={-1}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = "";
            if (files.length) onUpload(place, files);
          }}
        />
      ) : null}
    </>
  );
}
