import { useEffect, useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Check, History, MessageSquare, MoreHorizontal, Pencil, Search, SquarePen, Trash2, X } from "lucide-react";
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
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import {
  deleteThread,
  listThreads,
  renameThread,
  searchThreads,
  type ThreadView,
} from "./thread-client";
import { formatWhen, isToday } from "./relative-time";

export type ThreadHistoryProps = {
  activeThreadId: string | null;
  onOpenThread: (threadId: string) => void | Promise<void>;
  /** Called after a conversation is deleted, so an open one can be closed. */
  onDeletedThread?: (threadId: string) => void;
  /** Starts a fresh conversation from the popover header. */
  onNewChat?: () => void;
  /** Controlled open state, so "View all" in the welcome can open it. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
};

/**
 * Conversation history behind a header button: search by title, open, rename
 * or delete a conversation. Opening the popover refetches the list so a thread
 * created moments ago appears.
 */
export function ThreadHistory({
  activeThreadId,
  onOpenThread,
  onDeletedThread,
  onNewChat,
  open: controlledOpen,
  onOpenChange,
  disabled,
}: ThreadHistoryProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [deleting, setDeleting] = useState<ThreadView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const queryClient = useQueryClient();

  useEffect(() => {
    const timer = window.setTimeout(() => setTerm(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const { data, isFetching, isError, refetch, hasNextPage, fetchNextPage, isFetchingNextPage } = useInfiniteQuery({
    queryKey: ["assistant-threads", term],
    queryFn: ({ pageParam }) =>
      term ? searchThreads(term) : pageParam ? listThreads(pageParam) : listThreads(),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    enabled: open,
    staleTime: 0,
  });

  const threads = [...new Map(data?.pages.flatMap((page) => page.threads).map((thread) => [thread.thread_id, thread]) ?? []).values()];
  const groups = [
    { label: "Today", items: threads.filter((thread) => isToday(thread.updated_at)) },
    { label: "Earlier", items: threads.filter((thread) => !isToday(thread.updated_at)) },
  ].filter((group) => group.items.length > 0);

  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: ["assistant-threads"] });

  const handleSelect = (thread: ThreadView) => {
    setOpen(false);
    void onOpenThread(thread.thread_id);
  };

  const saveTitle = async () => {
    if (!renaming) return;
    const title = renaming.title.trim();
    if (!title) return;
    setFailure(null);
    try {
      await renameThread(renaming.id, title);
      setRenaming(null);
      refresh();
    } catch {
      setFailure("The conversation could not be renamed. Try again.");
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    const removed = deleting.thread_id;
    setFailure(null);
    try {
      await deleteThread(removed);
      setDeleting(null);
      refresh();
      onDeletedThread?.(removed);
    } catch {
      setDeleting(null);
      setFailure("The conversation could not be deleted. Try again.");
    }
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) refresh();
          else setRenaming(null);
        }}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                aria-label="Chat history"
                className="aria-expanded:bg-muted aria-expanded:text-foreground [&_svg]:size-3.5 max-sm:size-11 max-sm:rounded-[10px] max-sm:text-ink-secondary max-sm:[&_svg]:!size-5"
              >
                <History aria-hidden="true" className="size-3.5 max-sm:size-5" />
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>Chat history</TooltipContent>
        </Tooltip>
        {/* A6: 320 wide, right edge on the panel's Close button, 8 below. */}
        <PopoverContent
          align="end"
          alignOffset={-60}
          sideOffset={8}
          collisionPadding={8}
          className="flex w-80 flex-col gap-0 overflow-hidden rounded-xl p-0"
        >
          <div className="flex flex-col gap-2 px-3 pt-3 pb-2">
            <div className="flex items-center gap-2">
              <p className="flex-1 type-title-section text-foreground">Chat history</p>
              {onNewChat ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setOpen(false);
                    onNewChat();
                  }}
                >
                  <SquarePen aria-hidden="true" />
                  New chat
                </Button>
              ) : null}
            </div>
            <div className="relative">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search conversations"
                aria-label="Search conversations"
                className="ps-8"
              />
            </div>
          </div>
          {failure ? (
            <p role="alert" className="mx-3 mb-2 rounded-lg bg-status-danger-bg px-2.5 py-1.5 type-caption text-status-danger">
              {failure}
            </p>
          ) : null}
          <ScrollArea className="max-h-80 [&>[data-slot=scroll-area-viewport]]:max-h-80">
            {threads.length === 0 ? (
              <p className="px-3 py-6 text-center type-caption text-muted-foreground">
                {isFetching
                  ? "Loading…"
                  : isError
                    ? "History is unavailable."
                    : term
                      ? "No conversation matches this search."
                      : hasNextPage
                        ? "More conversations are available."
                        : "No conversations yet."}
              </p>
            ) : (
              <div className="flex flex-col gap-px px-1.5 pb-1.5">
                {groups.map((group) => (
                  <section key={group.label} aria-label={group.label} className="flex flex-col gap-px">
                    <p className="flex h-[22px] items-center px-2 type-caption text-muted-foreground">
                      {group.label}
                    </p>
                    <ul className="flex flex-col gap-px">
                      {group.items.map((thread) => {
                        const active = thread.thread_id === activeThreadId;
                        const name = thread.title || "New conversation";
                        return (
                          <li
                            key={thread.thread_id}
                            className={cn(
                              "group/row relative flex min-h-[30px] items-center rounded-(--radius-nav)",
                              active ? "bg-selected" : "hover:bg-muted has-[[data-state=open]]:bg-muted",
                            )}
                          >
                            {renaming?.id === thread.thread_id ? (
                              <form
                                className="flex w-full items-center gap-1 p-1"
                                onSubmit={(event) => {
                                  event.preventDefault();
                                  void saveTitle();
                                }}
                              >
                                <Input
                                  autoFocus
                                  value={renaming.title}
                                  maxLength={80}
                                  aria-label="Conversation name"
                                  onChange={(event) =>
                                    setRenaming({ id: thread.thread_id, title: event.target.value })
                                  }
                                  onKeyDown={(event) => {
                                    if (event.key === "Escape") setRenaming(null);
                                  }}
                                />
                                <Button type="submit" variant="ghost" size="icon-sm" aria-label="Save name">
                                  <Check aria-hidden="true" />
                                </Button>
                                <Button type="button" variant="ghost" size="icon-sm" aria-label="Cancel renaming"
                                  onClick={() => setRenaming(null)}>
                                  <X aria-hidden="true" />
                                </Button>
                              </form>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleSelect(thread)}
                                  aria-current={active ? "true" : undefined}
                                  title={`${name}${thread.message_count > 0 ? ` · ${thread.message_count} messages` : ""}`}
                                  className="flex min-h-[30px] min-w-0 flex-1 items-center gap-2 rounded-(--radius-nav) ps-2 pe-11 text-start focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:min-h-11"
                                >
                                  <MessageSquare
                                    aria-hidden="true"
                                    className="size-[13px] shrink-0 text-muted-foreground"
                                  />
                                  <span
                                    className={cn(
                                      "min-w-0 flex-1 truncate text-foreground",
                                      active ? "type-body-medium" : "type-body",
                                    )}
                                  >
                                    {name}
                                  </span>
                                </button>
                                <span className="pointer-events-none absolute end-1 type-caption whitespace-nowrap text-muted-foreground group-hover/row:invisible group-focus-within/row:invisible group-has-[[data-state=open]]/row:invisible">
                                  {formatWhen(thread.updated_at)}
                                </span>
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-sm"
                                      className="absolute end-1 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 max-sm:opacity-100"
                                      aria-label={`Actions for ${thread.title || "this conversation"}`}
                                    >
                                      <MoreHorizontal aria-hidden="true" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end" className="w-40">
                                    <DropdownMenuItem
                                      onSelect={() =>
                                        setRenaming({ id: thread.thread_id, title: thread.title || "" })
                                      }
                                    >
                                      <Pencil aria-hidden="true" />
                                      Rename
                                    </DropdownMenuItem>
                                    <DropdownMenuItem
                                      variant="destructive"
                                      onSelect={() => setDeleting(thread)}
                                    >
                                      <Trash2 aria-hidden="true" />
                                      Delete
                                    </DropdownMenuItem>
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            )}
          </ScrollArea>
          {isError || (hasNextPage && !term) ? (
            <button
              type="button"
              disabled={isFetching}
              onClick={() => void (isError ? refetch() : fetchNextPage())}
              className="flex h-8 shrink-0 items-center justify-center border-t border-border type-caption text-ink-secondary transition-colors hover:bg-subtle hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset disabled:opacity-50 max-sm:h-11"
            >
              {isFetchingNextPage ? "Loading…" : isError ? "Retry history" : "Load more conversations"}
            </button>
          ) : null}
        </PopoverContent>
      </Popover>
      <AlertDialog open={Boolean(deleting)} onOpenChange={(next) => !next && setDeleting(null)}>
        {/* §9a destructive confirm: 400 wide, Title/Section, Body secondary,
            Cancel (Ghost) then the Danger action. */}
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete this conversation?
            </AlertDialogTitle>
            <AlertDialogDescription>
              “{deleting?.title || "New conversation"}” and its answers are removed for good.
              This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: "destructive" })}
              onClick={(event) => {
                event.preventDefault();
                void confirmDelete();
              }}
            >
              <Trash2 aria-hidden="true" />
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
