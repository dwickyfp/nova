import { Logo } from "@/assets/logo";
import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Blocks,
  Folder,
  LayoutDashboard,
  LibraryBig,
  MoreHorizontal,
  Newspaper,
  PanelLeft,
  Pencil,
  SquarePen,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { AgentThread } from "@/features/agents/api";
import { relativeUpdatedAt } from "./thread-time";
import { MEDIUM_QUERY, useMedia } from "./use-studio-size";

export type StudioView = "chat" | "artifacts" | "files" | "dashboards" | "capabilities" | "news";

/**
 * The sidebar's views (RULES §10b): News, Dashboards, Artifacts (sheets,
 * docs, slides, canvas, whiteboards and charts), My files and Capabilities.
 */
const NAV: {
  id: Exclude<StudioView, "chat">;
  label: string;
  icon: LucideIcon;
}[] = [
  { id: "news", label: "News", icon: Newspaper },
  { id: "dashboards", label: "Dashboards", icon: LayoutDashboard },
  { id: "artifacts", label: "Artifacts", icon: LibraryBig },
  { id: "files", label: "My files", icon: Folder },
  { id: "capabilities", label: "Capabilities", icon: Blocks },
];

const focusRing =
  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none";

/** SPEC "Nav item": 26 high, padding 0 8, gap 8, radius 7, 14 px icon. */
const navItemClass = cn(
  "relative flex h-[26px] w-full min-w-0 items-center gap-2 rounded-(--radius-nav) px-2 text-start type-body text-ink-secondary transition-colors hover:bg-emphasis hover:text-foreground",
  "[&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground",
  // The current view: a lake bar at the left edge on a quiet fill, as the main sidebar.
  "data-[active=true]:bg-emphasis data-[active=true]:type-body-medium data-[active=true]:text-foreground data-[active=true]:[&>svg]:text-lake",
  "data-[active=true]:before:pointer-events-none data-[active=true]:before:absolute data-[active=true]:before:top-1/2 data-[active=true]:before:w-[3px] data-[active=true]:before:-translate-y-1/2 data-[active=true]:before:rounded-full data-[active=true]:before:bg-lake data-[active=true]:before:content-[''] data-[active=true]:before:left-0 data-[active=true]:before:h-3.5",
  focusRing,
);

/**
 * A 32 x 28 rail button (RULES §9, collapsed sidebar). On Medium (under
 * 1024 px) the rail is 76 wide: 72 x 56 items with a 32 px icon square over a
 * caption label (mkit `tablet`). The current item has a lake bar at the left.
 */
const railItemClass = cn(
  "group/rail relative flex h-7 w-8 shrink-0 items-center justify-center rounded-(--radius-nav) text-ink-secondary transition-colors hover:bg-emphasis hover:text-foreground [&_svg]:size-[15px]",
  "data-[active=true]:bg-emphasis data-[active=true]:text-lake",
  "data-[active=true]:before:pointer-events-none data-[active=true]:before:absolute data-[active=true]:before:top-1/2 data-[active=true]:before:w-[3px] data-[active=true]:before:-translate-y-1/2 data-[active=true]:before:rounded-full data-[active=true]:before:bg-lake data-[active=true]:before:content-[''] data-[active=true]:before:-left-1.5 data-[active=true]:before:h-4 max-lg:data-[active=true]:before:left-[calc(50%-23px)] max-lg:data-[active=true]:before:top-[19px] max-lg:data-[active=true]:before:h-5",
  "max-lg:h-14 max-lg:w-[72px] max-lg:flex-col max-lg:gap-1 max-lg:hover:bg-transparent max-lg:[&_svg]:size-5",
  "max-lg:data-[active=true]:bg-transparent",
  focusRing,
);
const railPillClass = cn(
  "contents max-lg:flex max-lg:size-8 max-lg:items-center max-lg:justify-center max-lg:rounded-(--radius-control) max-lg:transition-colors",
  "max-lg:group-hover/rail:bg-emphasis max-lg:group-data-[active=true]/rail:bg-emphasis",
);
const railLabelClass =
  "hidden type-caption text-muted-foreground max-lg:block group-data-[active=true]/rail:type-caption-medium group-data-[active=true]/rail:text-foreground";

function RailItemBody({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <>
      <span className={railPillClass}>
        <Icon aria-hidden="true" />
      </span>
      <span className={railLabelClass}>{label}</span>
    </>
  );
}

/** The shortcut that starts a new chat, as the platform writes it. */
const NEW_CHAT_KEYS =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";

/**
 * LakeStudio's own sidebar (SPEC "LakeStudio · Studio sidebar"): 224 wide on
 * the canvas, padding 10 4 4 4. The logo row, New chat, the views, Recent
 * chats, Back to LakeSpace and the account menu. Collapsed it is a 44 px rail.
 */
export function StudioSidebar({
  view,
  onView,
  threads,
  activeThreadId,
  onOpenThread,
  onNewChat,
  onDeleteThread,
  onRenameThread,
  threadsLoading = false,
  threadsError = false,
  onRetryThreads,
  hasMoreThreads = false,
  loadingMoreThreads = false,
  onLoadMoreThreads,
  footer,
  open,
  onToggle,
}: {
  view: StudioView;
  onView: (view: StudioView) => void;
  /** Conversations across all accessible agents, newest first. */
  threads: AgentThread[];
  activeThreadId: string | null;
  onOpenThread: (threadId: string) => void;
  onNewChat: () => void;
  /** Removes a conversation. Omit to hide the affordance. */
  onDeleteThread?: (threadId: string) => void;
  /** Renames a conversation. Omit to keep titles read-only. */
  onRenameThread?: (threadId: string, title: string) => void;
  threadsLoading?: boolean;
  threadsError?: boolean;
  onRetryThreads?: () => void;
  hasMoreThreads?: boolean;
  loadingMoreThreads?: boolean;
  onLoadMoreThreads?: () => void;
  /** The account menu, rendered at the bottom of the rail. */
  footer?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
}) {
  const canManageThreads = Boolean(onDeleteThread || onRenameThread);
  const activeView = view;
  // The tablet rail marks New chat while a chat is open (mkit tablet, M6).
  const tabletRail = useMedia(MEDIUM_QUERY);

  if (!open) {
    return (
      <aside
        data-state="collapsed"
        aria-label="LakeStudio"
        className="studio-sidebar sidebar-navigation-material flex h-full w-11 shrink-0 flex-col items-center gap-0.5 pt-2.5 pb-1 text-foreground max-lg:w-[76px] max-lg:gap-1 max-lg:pt-2 max-lg:pb-3"
      >
        <RailTip label="Expand sidebar">
          <button type="button" onClick={onToggle} aria-label="Expand sidebar" className={cn("flex h-7 w-8 items-center justify-center rounded-md max-lg:size-11", focusRing)}>
            <Logo />
          </button>
        </RailTip>
        <div className="h-2 shrink-0" />
        <RailTip label="New chat">
          <button type="button" onClick={onNewChat} aria-label="New chat" data-active={tabletRail && activeView === "chat"} className={railItemClass}>
            <RailItemBody icon={SquarePen} label="New chat" />
          </button>
        </RailTip>
        {NAV.map((item) => (
          <RailTip key={item.id} label={item.label}>
            <button
              type="button"
              aria-label={item.label}
              aria-current={activeView === item.id ? "page" : undefined}
              data-active={activeView === item.id}
              onClick={() => onView(item.id)}
              className={railItemClass}
            >
              <RailItemBody icon={item.icon} label={item.label} />
            </button>
          </RailTip>
        ))}
        <div className="flex-1" />
        <RailTip label="Back to LakeSpace">
          {/* The tablet rail (M9, M15) ends on the account; the way back is in the expanded sidebar. */}
          <a href="/" aria-label="Back to LakeSpace" className={cn(railItemClass, "max-lg:hidden")}>
            <RailItemBody icon={ArrowLeft} label="LakeSpace" />
          </a>
        </RailTip>
        <div className="h-1.5 shrink-0 max-lg:hidden" />
        {footer}
      </aside>
    );
  }

  return (
    <aside
      data-state="expanded"
      aria-label="LakeStudio"
      className="studio-sidebar sidebar-navigation-material flex h-full w-56 shrink-0 flex-col gap-px overflow-hidden px-1 pt-2.5 pb-1 text-foreground"
    >
      <div className="flex h-7 shrink-0 items-center gap-1.5 ps-1.5">
        <Logo />
        <span className="truncate type-body-medium text-foreground">LakeStudio</span>
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-ink-secondary"
          onClick={onToggle}
          aria-label="Collapse sidebar"
        >
          <PanelLeft aria-hidden="true" />
        </Button>
      </div>
      <div className="h-2 shrink-0" />
      <button
        type="button"
        onClick={onNewChat}
        className={cn(
          // 26 high like the nav rows under it (owner feedback; the frame
          // draws 30). The 1 px border plus 7 px padding puts the icon and
          // label on the same columns as the rows below.
          "flex h-[26px] w-full shrink-0 items-center gap-2 rounded-(--radius-nav) border border-shell bg-surface px-[7px] text-start shadow-(--shadow-surface) transition-colors hover:bg-subtle",
          focusRing,
        )}
      >
        <SquarePen aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate type-body-medium text-foreground">New chat</span>
        <kbd aria-hidden="true" className="inline-flex h-4 shrink-0 items-center rounded-[5px] bg-muted px-[5px] font-sans type-caption text-muted-foreground">
          {NEW_CHAT_KEYS}
        </kbd>
      </button>
      <div className="h-2 shrink-0" />
      <nav aria-label="LakeStudio views" className="flex shrink-0 flex-col gap-px">
        {NAV.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => onView(item.id)}
            aria-current={activeView === item.id ? "page" : undefined}
            data-active={activeView === item.id}
            className={navItemClass}
          >
            <item.icon aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
          </button>
        ))}
      </nav>
      <div className="h-2.5 shrink-0" />

      <ScrollArea className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block!">
        {/* Past conversations, newest first. The full title and the relative
            date are in the row's tooltip, so the row stays one line. */}
        <section aria-label="Recent chats" className="flex flex-col gap-px pb-2">
          <h2 className="flex h-[22px] shrink-0 items-center px-2 type-caption text-muted-foreground">
            Recent
          </h2>
          {threadsError ? (
            <div role="alert" className="px-2 py-1 type-caption text-muted-foreground">
              Could not load conversations.
              {onRetryThreads ? (
                <Button variant="link" size="sm" className="h-auto px-1 type-caption" onClick={onRetryThreads}>
                  Retry history
                </Button>
              ) : null}
            </div>
          ) : null}
          {threadsLoading ? (
            <p className="px-2 py-1 type-caption text-muted-foreground">
              Loading conversations
            </p>
          ) : threads.length === 0 && !threadsError && !hasMoreThreads ? (
            <p className="px-2 py-1 type-caption text-muted-foreground">
              No chats yet
            </p>
          ) : (
            <ul className="flex flex-col gap-px">
              {threads.map((thread) => (
                <ThreadRow
                  key={thread.thread_id}
                  thread={thread}
                  active={thread.thread_id === activeThreadId}
                  canManage={canManageThreads}
                  onOpen={() => onOpenThread(thread.thread_id)}
                  onDelete={onDeleteThread ? () => onDeleteThread(thread.thread_id) : undefined}
                  onRename={onRenameThread ? (title) => onRenameThread(thread.thread_id, title) : undefined}
                />
              ))}
            </ul>
          )}
          {hasMoreThreads ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mt-1 w-full justify-start px-2 text-muted-foreground"
              disabled={loadingMoreThreads}
              onClick={onLoadMoreThreads}
            >
              {loadingMoreThreads ? "Loading…" : "Load more conversations"}
            </Button>
          ) : null}
        </section>
      </ScrollArea>

      <a href="/" className={cn(navItemClass, "shrink-0")}>
        <ArrowLeft aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">Back to LakeSpace</span>
      </a>
      <div className="h-1.5 shrink-0" />
      {footer ? <div className="shrink-0">{footer}</div> : null}
    </aside>
  );
}

function RailTip({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * One conversation in Recent: a 26 px row with the title. The full title and
 * when it was last updated are in the tooltip; rename turns the row into an
 * input in place.
 */
function ThreadRow({
  thread,
  active,
  canManage,
  onOpen,
  onDelete,
  onRename,
}: {
  thread: AgentThread;
  active: boolean;
  canManage: boolean;
  onOpen: () => void;
  onDelete?: () => void;
  onRename?: (title: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(thread.title);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const label = thread.title || "Untitled";
  const timestamp = relativeUpdatedAt(thread.updated_at);

  if (editing && onRename) {
    const commit = () => {
      const next = draft.trim();
      setEditing(false);
      if (next && next !== thread.title) onRename(next);
    };
    return (
      <li>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            commit();
          }}
        >
          <Input
            ref={inputRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setDraft(thread.title);
                setEditing(false);
              }
            }}
            aria-label="Conversation title"
            className="h-[26px]"
          />
        </form>
      </li>
    );
  }

  return (
    <li
      data-active={active}
      className={cn(
        "group/thread relative flex h-[26px] min-w-0 items-center rounded-(--radius-nav) transition-colors hover:bg-emphasis",
        "data-[active=true]:bg-surface data-[active=true]:shadow-(--sidebar-active-shadow)",
      )}
    >
      <Tooltip open={tooltipOpen && !menuOpen} onOpenChange={setTooltipOpen} delayDuration={400}>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={onOpen}
            onDoubleClick={
              onRename
                ? () => {
                    setDraft(thread.title);
                    setEditing(true);
                  }
                : undefined
            }
            aria-current={active ? "true" : undefined}
            className={cn(
              "flex h-full min-w-0 flex-1 items-center rounded-(--radius-nav) px-2 text-start",
              // SPEC: the title runs the row's full width; on a pointer device
              // the ⋯ button floats over its end only while the row is hovered.
              canManage && "[@media(hover:hover)]:group-hover/thread:pe-7 [@media(hover:hover)]:group-focus-within/thread:pe-7",
              canManage && menuOpen && "[@media(hover:hover)]:pe-7",
              focusRing,
            )}
          >
            <span
              className={cn(
                "w-full truncate",
                active ? "type-body-medium text-foreground" : "type-body text-ink-secondary",
              )}
            >
              {label}
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" align="start" sideOffset={8} collisionPadding={8} className="max-w-xs break-words">
          {label}
          {timestamp ? <span className="text-disabled"> · {timestamp}</span> : null}
        </TooltipContent>
      </Tooltip>

      {canManage ? (
        <DropdownMenu
          open={menuOpen}
          onOpenChange={(nextOpen) => {
            setMenuOpen(nextOpen);
            setTooltipOpen(false);
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn(
                "me-0.5 size-5 shrink-0 text-muted-foreground data-[state=open]:opacity-100",
                "[@media(hover:hover)]:absolute [@media(hover:hover)]:end-0.5",
                "opacity-100 [@media(hover:hover)]:opacity-0",
                "[@media(hover:hover)]:group-hover/thread:opacity-100",
                "[@media(hover:hover)]:group-focus-within/thread:opacity-100",
              )}
              aria-label={`Actions for ${label}`}
              onPointerEnter={() => setTooltipOpen(false)}
              onFocus={() => setTooltipOpen(false)}
            >
              <MoreHorizontal aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start">
            {onRename ? (
              <DropdownMenuItem
                onSelect={() => {
                  setDraft(thread.title);
                  setEditing(true);
                }}
              >
                <Pencil aria-hidden="true" />
                Rename
              </DropdownMenuItem>
            ) : null}
            {onDelete ? (
              <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                <Trash2 aria-hidden="true" />
                Delete
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </li>
  );
}
