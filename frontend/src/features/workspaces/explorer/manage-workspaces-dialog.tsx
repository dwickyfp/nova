import { useQuery } from "@tanstack/react-query";
import { FolderClosed, Pencil, Plus, Trash2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { workspaceApi, type WorkspaceSpace } from "./api";
import type { ExplorerController } from "./controller";

/**
 * Manage workspaces: every shared workspace this person sees, with the
 * owner's actions (share, rename, delete) routed to the existing dialogs.
 */
export function ManageWorkspacesDialog({ controller }: { controller: ExplorerController }) {
  const open = controller.dialog?.kind === "manage-workspaces";
  const spaces = useQuery({ queryKey: ["workspace-spaces"], queryFn: workspaceApi.spaces, enabled: open });
  const shared = (spaces.data?.spaces ?? []).filter((space) => space.kind === "shared");
  const go = (next: Parameters<ExplorerController["open"]>[0]) => controller.open(next);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && controller.close()}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Manage workspaces</DialogTitle>
          <DialogDescription>Shared workspaces you can open. Only the owner changes sharing.</DialogDescription>
        </DialogHeader>
        {shared.length ? (
          <ul className="flex max-h-80 flex-col overflow-y-auto rounded-[10px] border border-border">
            {shared.map((space: WorkspaceSpace) => {
              const owner = space.permission === "owner";
              return (
                <li key={space.id} className="flex h-10 items-center gap-2.5 border-b border-divider pr-2 pl-3 last:border-b-0">
                  <FolderClosed aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate type-body-medium text-foreground">{space.name}</span>
                  <span className="type-caption text-muted-foreground">
                    {owner ? "Owner" : space.permission === "edit" ? "Can edit" : "Can view"}
                  </span>
                  {owner ? (
                    <span className="flex">
                      <Button size="icon-sm" variant="ghost" aria-label={`Share ${space.name}`} onClick={() => go({ kind: "share", space })}>
                        <Users />
                      </Button>
                      <Button size="icon-sm" variant="ghost" aria-label={`Rename ${space.name}`} onClick={() => go({ kind: "rename-workspace", space })}>
                        <Pencil />
                      </Button>
                      <Button size="icon-sm" variant="ghost" aria-label={`Delete ${space.name}`} onClick={() => go({ kind: "delete-workspace", space })}>
                        <Trash2 />
                      </Button>
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="type-body text-muted-foreground">No shared workspaces yet.</p>
        )}
        <DialogFooter>
          <Button variant="secondary" onClick={() => controller.close()}>
            Close
          </Button>
          <Button onClick={() => go({ kind: "new-workspace" })}>
            <Plus />
            Create workspace
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
