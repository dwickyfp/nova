import type { ComponentType } from "react";
import { FileCode2, Folder, NotebookPen, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { canEditSpace } from "./api";
import type { ExplorerController, Place } from "./controller";

/** SPEC "Menu item / described": a 26 px outlined tile, a title and a caption. */
function DescribedItem({
  icon: Icon,
  label,
  description,
  disabled,
  onSelect,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  description: string;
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
}: {
  controller: ExplorerController;
  onSqlFile: (place: Place) => void;
  onNotebook: (place: Place) => void;
}) {
  const { place } = controller;
  const writable = canEditSpace(place.space);
  const spaceName = place.space.kind === "personal" ? "My workspace" : place.space.name;
  const where = place.parentPath ? `${spaceName} / ${place.parentPath}` : spaceName;
  return (
    <DropdownMenu>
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
      <DropdownMenuContent align="start" sideOffset={4} className="w-[280px]">
        <DropdownMenuLabel className="truncate">In {where}</DropdownMenuLabel>
        <DescribedItem
          icon={FileCode2}
          label="SQL file"
          description="Query one or more databases"
          disabled={!writable}
          onSelect={() => onSqlFile(place)}
        />
        <DescribedItem
          icon={NotebookPen}
          label="Notebook"
          description="Python and SQL cells with outputs"
          disabled={!writable}
          onSelect={() => onNotebook(place)}
        />
        <DescribedItem
          icon={Folder}
          label="Folder"
          description="Group files in this workspace"
          disabled={!writable}
          onSelect={() => controller.open({ kind: "new-folder", place })}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
