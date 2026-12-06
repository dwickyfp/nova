/**
 * L4–L9 thread top bar: Share and ⋯ beside the role switcher
 * (`studio_chat.mjs` `topActions`). Share grants people or roles a view of the
 * chat through the Studio sharing owner; every result runs again as the viewer,
 * so a share never widens data access (RULES §10b).
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ellipsis, Pencil, Share2, Trash2, UserPlus, Users, User, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useAuthStore } from "@/stores/auth-store";

type ThreadShare = {
  share_id: string;
  object_type: string;
  object_id: string;
  target_type: "user" | "role";
  target_name: string;
  created_at: string;
};

const sharesKey = (epoch: number, threadId: string) => ["studio", "shares", epoch, "thread", threadId] as const;

/** Roles are written in capitals (FINANCE, SALES_READ); anything else names a person. */
function targetFor(text: string): { target_type: "user" | "role"; target_name: string } | null {
  const name = text.trim().replace(/\s+role$/i, "");
  if (!/^[A-Za-z_][\w.-]{0,127}$/.test(name)) return null;
  return { target_type: /^[A-Z0-9_]+$/.test(name) ? "role" : "user", target_name: name };
}

export function ThreadShareDialog({
  threadId,
  title,
  open,
  onOpenChange,
}: {
  threadId: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const epoch = useAuthStore((state) => state.securityEpoch);
  const [draft, setDraft] = useState("");
  const key = sharesKey(epoch, threadId);
  const shares = useQuery({
    queryKey: key,
    enabled: open,
    queryFn: () =>
      api.get<{ shares: ThreadShare[] }>(
        `/agents/studio/shares?object_type=thread&object_id=${encodeURIComponent(threadId)}`,
      ),
  });
  const add = useMutation({
    mutationFn: (target: { target_type: "user" | "role"; target_name: string }) =>
      api.post<ThreadShare>("/agents/studio/shares", { object_type: "thread", object_id: threadId, ...target }),
    onSuccess: () => {
      setDraft("");
      void queryClient.invalidateQueries({ queryKey: key });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const remove = useMutation({
    mutationFn: (shareId: string) => api.delete<void>(`/agents/studio/shares/${encodeURIComponent(shareId)}`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: key }),
    onError: (error: Error) => toast.error(error.message),
  });
  const list = shares.data?.shares ?? [];
  const submit = () => {
    const target = targetFor(draft);
    if (!target) {
      toast.error("Enter a person's user name or a role.");
      return;
    }
    add.mutate(target);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3 sm:max-w-[480px]" data-testid="thread-share-dialog">
        <div className="flex min-w-0 flex-col gap-0.5 pr-8">
          <DialogTitle>Share “{title}”</DialogTitle>
          <DialogDescription>
            They see the questions and answers. Every result runs again with their own role, so they only see the rows it can read.
          </DialogDescription>
        </div>
        <form
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-input bg-surface px-2 focus-within:border-lake">
            <UserPlus aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              aria-label="Add a person or a role"
              placeholder="Add a person or a role"
              className="min-w-0 flex-1 bg-transparent type-body outline-none placeholder:text-disabled"
            />
          </label>
          <Button type="submit" size="sm" disabled={!draft.trim() || add.isPending}>
            Share
          </Button>
        </form>
        <div className="type-caption-medium text-ink-secondary">Shared with</div>
        {shares.isPending ? (
          <p className="type-caption text-muted-foreground">Loading…</p>
        ) : list.length === 0 ? (
          <p className="type-caption text-muted-foreground">Only you can see this chat.</p>
        ) : (
          <ul className="flex flex-col" aria-label="Shared with">
            {list.map((share) => {
              const Icon = share.target_type === "role" ? Users : User;
              return (
                <li key={share.share_id} className="flex h-8 items-center gap-2">
                  <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate type-body text-foreground">{share.target_name}</span>
                  <span className="type-caption text-muted-foreground">{share.target_type === "role" ? "Role" : "Person"}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Stop sharing with ${share.target_name}`}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(share.share_id)}
                  >
                    <X aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RenameDialog({
  title,
  open,
  onOpenChange,
  onRename,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: (title: string) => void;
}) {
  const [draft, setDraft] = useState(title);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (next) setDraft(title); onOpenChange(next); }}>
      <DialogContent className="gap-3 sm:max-w-[420px]">
        <DialogTitle>Rename chat</DialogTitle>
        <DialogDescription className="sr-only">Give this chat a new name.</DialogDescription>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const next = draft.trim();
            if (next && next !== title) onRename(next);
            onOpenChange(false);
          }}
        >
          <input
            autoFocus
            aria-label="Chat name"
            value={draft}
            maxLength={200}
            onChange={(event) => setDraft(event.target.value)}
            className="h-7 rounded-md border border-input bg-surface px-2 type-body outline-none focus:border-lake"
          />
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" size="sm" disabled={!draft.trim()}>Rename</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Share and ⋯ for the open chat, placed in the top bar before the role switcher. */
export function ThreadTopActions({
  threadId,
  title,
  onRename,
  onDelete,
}: {
  threadId: string;
  title: string;
  onRename: (title: string) => void;
  onDelete: () => void;
}) {
  const [sharing, setSharing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      {/* Phones and tablets (mob_studio M2, M6): Share is a 44 px icon. */}
      <Button type="button" variant="outline" size="sm" onClick={() => setSharing(true)}
        className="max-lg:size-11 max-lg:rounded-[10px] max-lg:border-0 max-lg:bg-transparent max-lg:px-0 max-lg:text-ink-secondary max-lg:shadow-none max-lg:[&_svg]:size-5">
        <Share2 aria-hidden="true" />
        <span className="max-lg:sr-only">Share</span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="More chat actions" className="max-lg:size-11 max-lg:text-ink-secondary max-lg:[&_svg]:size-5">
            <Ellipsis aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[180px]">
          <DropdownMenuItem onSelect={() => setRenaming(true)}>
            <Pencil aria-hidden="true" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
            <Trash2 aria-hidden="true" />
            Delete chat
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ThreadShareDialog threadId={threadId} title={title} open={sharing} onOpenChange={setSharing} />
      <RenameDialog title={title} open={renaming} onOpenChange={setRenaming} onRename={onRename} />
      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete chat?</AlertDialogTitle>
            <AlertDialogDescription>“{title}” and its answers will be removed. Artifacts it made stay in Artifacts.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className={buttonVariants({ variant: "destructive" })} onClick={onDelete}>Delete chat</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
