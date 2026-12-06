/**
 * The artifact shell (studio_art.mjs `artHead`, `editingBar`, `fullPage`):
 * the panel beside a chat and the full-width artifact page. The shell owns
 * the header, presence, version, Share, the Astro bars, review and history,
 * the marked area and its popover; an editor (editor-contract.ts) owns only
 * its toolbar, body and footer.
 */
import { Suspense, useCallback, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AtSign,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CirclePause,
  CircleStop,
  Ellipsis,
  Eye,
  EyeOff,
  History,
  LoaderCircle,
  Maximize2,
  Pencil,
  RotateCcw,
  Share,
  Share2,
  Sparkles,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ApiError } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { MEDIUM_QUERY, useMedia } from "../use-studio-size";
import { useAuthStore } from "@/stores/auth-store";
import { artifactKeys, studioArtifactsApi, type ArtifactDetail } from "./api";
import type {
  ArtifactCursor,
  ArtifactOperation,
  ArtifactRegion,
  ArtifactRevision,
  ArtifactSelection,
  AstroActivity,
  ProposeResult,
  RegionApi,
} from "./editor-contract";
import { artifactEditor } from "./editor-registry";
import "./editors";
import { AstroAvatar, AvatarStack, KIND_LOOK, shortName, KindTile, Presence, VersionChip, actorPerson, editedWhen } from "./kit";
import { ConfinedArea, MarkedArea, PhoneRegionSheet, RegionContextMenu, RegionPopover, regionLabel, type AskAstro } from "./region";
import { ReviewDrawer, when, type DrawerTab } from "./review-drawer";
import { ShareDialog } from "./share-dialog";
import { handOffToChat } from "../studio-handoff";

export type ArtifactLayout = "panel" | "page" | "phone";


function useMe() {
  return useAuthStore((state) => state.auth.user?.username ?? null);
}

function useActiveRole() {
  return useAuthStore((state) => state.auth.user?.activeRole ?? null);
}

function message(error: unknown): string {
  if (error instanceof ApiError) {
    const body = error.body as { detail?: { message?: string } } | undefined;
    return body?.detail?.message ?? error.message;
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}

/** The loaded artifact, the revision on show and every change the shell sends. */
export function useArtifactSession(artifactId: string) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: artifactKeys.one(artifactId),
    queryFn: ({ signal }) => studioArtifactsApi.get(artifactId, signal),
  });
  const [viewing, setViewing] = useState<number | null>(null);
  const old = useQuery({
    queryKey: artifactKeys.revision(artifactId, viewing ?? 0),
    queryFn: () => studioArtifactsApi.revision(artifactId, viewing ?? 0),
    enabled: viewing !== null,
  });
  const store = (detail: ArtifactDetail) => {
    queryClient.setQueryData(artifactKeys.one(artifactId), detail);
    void queryClient.invalidateQueries({ queryKey: artifactKeys.list });
  };
  const review = useMutation({
    mutationFn: ({ decision, ids }: { decision: "accept" | "reject"; ids: string[] }) =>
      studioArtifactsApi.review(artifactId, query.data?.revision ?? 0, decision, ids),
    onSuccess: store,
    onError: (error) => toast.error(message(error)),
  });
  const restore = useMutation({
    mutationFn: (revision: number) => studioArtifactsApi.restore(artifactId, query.data?.revision ?? 0, revision),
    onSuccess: (detail) => {
      store(detail);
      setViewing(null);
    },
    onError: (error) => toast.error(message(error)),
  });
  const propose = useCallback(
    async (operations: ArtifactOperation[], summary: string): Promise<ProposeResult> => {
      const base = query.data?.revision ?? 0;
      try {
        const detail = await studioArtifactsApi.revise(artifactId, base, summary, operations);
        store(detail);
        return { status: "applied", revision: detail.revision };
      } catch (error) {
        const body = error instanceof ApiError ? (error.body as { detail?: { code?: string; message?: string } }) : undefined;
        if (body?.detail?.code === "REVISION_CONFLICT") {
          await queryClient.invalidateQueries({ queryKey: artifactKeys.one(artifactId) });
          return { status: "conflict", latest_revision: base };
        }
        return { status: "refused", reason_code: body?.detail?.code ?? "FAILED", message: message(error) };
      }
    },
    [artifactId, query.data?.revision],
  );
  return { query, viewing, setViewing, old, review, restore, propose };
}

/** A 44 px touch target around a 20 px icon, for the phone app bar. */
function PhoneTap({ label, children, ...props }: { label: string; children: ReactNode } & Omit<ComponentProps<"button">, "aria-label" | "children">) {
  return (
    <button
      type="button"
      aria-label={label}
      {...props}
      className="inline-flex size-11 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-5"
    >
      {children}
    </button>
  );
}

/** The 34 px bar under the header (AR0 §5). */
function Bar({ tone, children }: { tone: "lake" | "warning" | "success" | "info"; children: ReactNode }) {
  return (
    <div
      role="status"
      className={cn(
        "flex h-[34px] shrink-0 items-center gap-2 border-b border-border ps-3.5 pe-2.5 [&>svg]:size-3.5 [&>svg]:shrink-0",
        tone === "lake" && "bg-lake-subtle",
        tone === "warning" && "bg-status-warning-bg",
        tone === "success" && "bg-status-success-bg",
        tone === "info" && "bg-status-info-bg",
      )}
    >
      {children}
    </div>
  );
}

function ActivityBar({
  activity,
  following,
  onFollow,
  onStop,
}: {
  activity: AstroActivity;
  following: boolean;
  onFollow: () => void;
  onStop?: () => void;
}) {
  const paused = activity.state === "paused";
  return (
    <Bar tone={paused ? "warning" : "lake"}>
      {paused ? <CirclePause aria-hidden="true" className="text-status-warning" /> : <LoaderCircle aria-hidden="true" className="animate-spin text-lake" />}
      <span className={cn("type-body-medium", paused ? "text-status-warning" : "text-lake-strong")}>
        {paused ? "Astro paused" : "Astro is editing"}
      </span>
      <span className="min-w-0 flex-1 truncate type-body text-ink-secondary">{activity.detail}</span>
      {activity.step && activity.steps ? (
        <span className="type-caption text-muted-foreground tabular-nums">
          {activity.step} of {activity.steps} steps
        </span>
      ) : null}
      <button
        type="button"
        aria-pressed={following}
        onClick={onFollow}
        className={cn(
          "inline-flex h-6 items-center gap-[5px] rounded-md border border-border px-2 type-caption-medium text-ink-secondary outline-none focus-visible:ring-2 focus-visible:ring-ring",
          following && "bg-surface",
        )}
      >
        {following ? <Eye aria-hidden="true" className="size-3" /> : <EyeOff aria-hidden="true" className="size-3" />}
        {following ? "Following" : "Follow"}
      </button>
      {onStop ? (
        <Button type="button" variant="secondary" size="sm" onClick={onStop}>
          <CircleStop aria-hidden="true" />
          Stop
        </Button>
      ) : null}
    </Bar>
  );
}

/**
 * The 44 px bar at the bottom of the artifact while Astro's changes wait for
 * a decision (studio_art.mjs `reviewBar`): step through them, reject or
 * accept them all.
 */
function PendingBar({
  count,
  position,
  busy,
  onStep,
  onDecide,
}: {
  count: number;
  position: number;
  busy: boolean;
  onStep: (delta: -1 | 1) => void;
  onDecide: (decision: "accept" | "reject") => void;
}) {
  return (
    <div
      role="region"
      aria-label="Pending changes"
      className="flex h-11 shrink-0 items-center gap-2 border-t border-border bg-surface ps-3.5 pe-2.5"
    >
      <AstroAvatar size={18} />
      <span className="min-w-0 shrink truncate type-body-medium">
        {count} pending change{count === 1 ? "" : "s"} by Astro
      </span>
      <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground max-sm:hidden">
        Nothing reaches the shared version until you accept.
      </span>
      <span className="flex-1 sm:hidden" />
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Previous change" className="max-sm:hidden" disabled={position <= 0} onClick={() => onStep(-1)}>
        <ChevronLeft aria-hidden="true" />
      </Button>
      <span className="type-caption text-muted-foreground tabular-nums max-sm:hidden">
        {position + 1} of {count}
      </span>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Next change" className="max-sm:hidden" disabled={position >= count - 1} onClick={() => onStep(1)}>
        <ChevronRight aria-hidden="true" />
      </Button>
      <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onDecide("reject")}>
        Reject all
      </Button>
      <Button type="button" size="sm" disabled={busy} onClick={() => onDecide("accept")}>
        <Check aria-hidden="true" />
        Accept all
      </Button>
    </div>
  );
}

function EditorFallback({ label }: { label: string }) {
  return (
    <div className="flex flex-1 items-center justify-center p-6 type-body text-muted-foreground">
      The {label.toLowerCase()} editor is loading.
    </div>
  );
}

type ShellProps = {
  artifactId: string;
  layout: ArtifactLayout;
  /** Live Astro work in this artifact, from the chat that runs it. */
  activity?: AstroActivity | null;
  cursors?: ArtifactCursor[];
  onStopAstro?: () => void;
  /** Ask Astro about an area. Without a handler the request goes to the chat (`handOffToChat`). */
  onAsk?: (ask: AskAstro) => void;
  onClose?: () => void;
  onExpand?: () => void;
  onEditWithAI?: () => void;
  /** The phone app bar's back button on the full page. */
  onBack?: () => void;
  /** AR10b: the artifact is mentioned in this chat. */
  mentioned?: boolean;
  /** Reports the editor's selection (the composer shows it as context). */
  onSelection?: (selection: ArtifactSelection | null) => void;
};

/** The panel beside a chat (L10, AR2–AR9e, AR10b) and the full page (AR10–AR10d). */
export function ArtifactShell(props: ShellProps) {
  const { artifactId, layout } = props;
  const me = useMe();
  const activeRole = useActiveRole();
  const session = useArtifactSession(artifactId);
  // M18: on a phone the artifact takes the screen with its own app bar.
  const phone = useIsMobile();
  // M6: beside a chat on a tablet the panel reads as a table under a 52 px
  // header; Full screen opens the page with the editor, sharing and history.
  const tabletPanel = useMedia(MEDIUM_QUERY) && layout === "panel" && !phone;
  const { query, viewing, setViewing, old, review, restore, propose } = session;
  const [drawer, setDrawer] = useState<DrawerTab | null>(null);
  const [sharing, setSharing] = useState(false);
  const [region, setRegion] = useState<ArtifactRegion | null>(null);
  const [asking, setAsking] = useState(false);
  const [marking, setMarking] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [selection, setSelection] = useState<ArtifactSelection | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [following, setFollowing] = useState(true);
  const body = useRef<HTMLDivElement>(null);
  const detail = query.data;
  const requestEdit = useMutation({
    mutationFn: () => studioArtifactsApi.requestEdit(artifactId),
    onSuccess: () => toast.success("Request sent to the owner"),
    onError: (error) => toast.error(message(error)),
  });

  const regionApi: RegionApi = useMemo(
    () => ({
      region,
      marking,
      mark: (next, options) => {
        setRegion(next);
        if (options?.final !== false) {
          setMarking(false);
          setAsking(true);
        }
      },
      ask: (next) => {
        setRegion(next);
        setAsking(true);
        setMenu(null);
      },
      clear: () => {
        setRegion(null);
        setAsking(false);
      },
      confined: Boolean(props.activity?.region),
    }),
    [region, marking, props.activity?.region],
  );

  if (query.isLoading) {
    return <div className="flex flex-1 items-center justify-center type-body text-muted-foreground">Opening the artifact…</div>;
  }
  if (!detail) {
    return (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <span className="type-body-medium">This artifact could not be opened.</span>
        <span className="type-caption text-muted-foreground">{message(query.error)}</span>
      </div>
    );
  }

  const look = KIND_LOOK[detail.kind];
  const module = artifactEditor(detail.kind);
  const Editor = module?.component;
  const viewOnly = detail.access === "view";
  const oldRevision = viewing !== null ? old.data : undefined;
  const readOnly = viewOnly || viewing !== null || review.isPending || restore.isPending;
  const pending = detail.changes.filter((change) => change.status === "pending");
  const revision: ArtifactRevision = oldRevision ?? {
    artifact_id: detail.artifact_id,
    revision: detail.revision,
    actor: detail.updated_by,
    summary: detail.log[0]?.summary ?? "",
    created_at: detail.updated_at,
    run_id: detail.run?.run_id ?? null,
    content: detail.content,
  };
  const owner = detail.owner;
  // Live presence is not served for artifacts yet: the row shows the person viewing.
  const people =
    owner.principal === me || !me ? [owner] : [{ principal: me, display_name: me, initials: me.slice(0, 2).toUpperCase() }];
  const astroHere = Boolean(props.activity) || pending.length > 0;
  const version =
    viewing !== null
      ? `v${viewing} of ${detail.revision}`
      : props.activity?.region
        ? `v${detail.revision} · Astro in an area`
        : pending.length
          ? `v${detail.revision} · ${detail.changes.length} change${detail.changes.length === 1 ? "" : "s"} by Astro`
          : `v${detail.revision}`;
  const subtitle = detail.subtitle ? ` · ${detail.subtitle}` : "";
  const meta =
    viewing !== null
      ? `${look.label} · viewing v${viewing} · read only`
      : layout === "page"
        ? `${look.label}${subtitle} · Owner ${shortName(owner.display_name)} · ${actorPerson(detail.updated_by).principal === me && detail.updated_by.type === "person" ? "You" : detail.updated_by.type === "astro" ? "Astro" : actorPerson(detail.updated_by).display_name} edited ${editedWhen(detail.updated_at)}`
        : `${look.label}${subtitle} · Saved`;

  const ask = (value: AskAstro) => {
    if (props.onAsk) props.onAsk(value);
    else {
      handOffToChat({ kind: "ask", text: `In "${detail.title}", ${regionLabel(value.region)}: ${value.prompt}` });
      // On the full-width page there is no chat yet: Edit with AI opens one beside the artifact.
      if (layout === "page") props.onEditWithAI?.();
    }
    setAsking(false);
  };

  const viewedEntry = viewing !== null ? detail.log.find((entry) => entry.revision === viewing) : undefined;
  const statusBar =
    viewing !== null ? (
      <Bar tone="warning">
        <History aria-hidden="true" className="text-status-warning" />
        <span className="min-w-0 flex-1 truncate type-body text-ink-secondary">
          You are viewing v{viewing}
          {viewedEntry ? ` from ${whenLong(viewedEntry.created_at)}` : ""}. Editing is off.
        </span>
        <Button type="button" variant="ghost" size="sm" onClick={() => setViewing(null)}>
          Back to latest
        </Button>
        {!viewOnly ? (
          <Button type="button" size="sm" disabled={restore.isPending} onClick={() => restore.mutate(viewing)}>
            <RotateCcw aria-hidden="true" />
            Restore v{viewing}
          </Button>
        ) : null}
      </Bar>
    ) : props.activity && props.activity.state !== "finished" ? (
      <ActivityBar
        activity={props.activity}
        following={following}
        onFollow={() => setFollowing((value) => !value)}
        onStop={props.onStopAstro}
      />
    ) : layout === "page" && viewOnly ? (
      <div role="status" className="flex h-[42px] shrink-0 items-center gap-2 border-b border-border bg-status-info-bg ps-4 pe-3">
        <Eye aria-hidden="true" className="size-3.5 shrink-0 text-status-info" />
        <span className="type-body-medium">View only · Ask {firstName(owner.display_name)} for edit access</span>
        <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground">
          You see the rows {activeRole ?? "your role"} can read.
        </span>
        <Button type="button" variant="secondary" size="sm" disabled={requestEdit.isPending || requestEdit.isSuccess} onClick={() => requestEdit.mutate()}>
          <Pencil aria-hidden="true" />
          {requestEdit.isSuccess ? "Request sent" : "Request edit access"}
        </Button>
      </div>
    ) : pending.length && detail.run ? (
      <Bar tone="success">
        <CircleCheck aria-hidden="true" className="text-status-success" />
        <span className="type-body-medium text-status-success">Astro finished</span>
        <span className="min-w-0 flex-1 truncate type-body text-ink-secondary">{detail.run.summary}</span>
        {!viewOnly ? (
          <Button type="button" variant="ghost" size="sm" disabled={review.isPending} onClick={() => review.mutate({ decision: "reject", ids: [] })}>
            <RotateCcw aria-hidden="true" />
            Undo all
          </Button>
        ) : null}
      </Bar>
    ) : props.mentioned ? (
      <Bar tone="lake">
        <AtSign aria-hidden="true" className="!size-[13px] text-lake" />
        <span className="min-w-0 flex-1 truncate type-body text-lake-strong">Mentioned in this chat. Astro can read and suggest edits here.</span>
      </Bar>
    ) : null;

  const moreMenu = (touch = false) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {touch ? (
          <PhoneTap label="More actions">
            <Ellipsis aria-hidden="true" />
          </PhoneTap>
        ) : (
          <Button type="button" variant="ghost" size="icon-sm" aria-label="More actions">
            <Ellipsis aria-hidden="true" />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuItem onSelect={() => setDrawer("history")}>
          <History aria-hidden="true" />
          Version history
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setDrawer("changes")}>
          <CircleCheck aria-hidden="true" />
          Review changes
        </DropdownMenuItem>
        {!viewOnly ? (
          <DropdownMenuItem onSelect={() => setMarking(true)}>
            <Pencil aria-hidden="true" />
            Mark an area for Astro
          </DropdownMenuItem>
        ) : null}
        {layout !== "page" && props.onExpand ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={props.onExpand}>
              <Maximize2 aria-hidden="true" />
              Open full width
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const editedBy =
    detail.updated_by.type === "astro"
      ? "Astro"
      : actorPerson(detail.updated_by).principal === me
        ? "You"
        : shortName(actorPerson(detail.updated_by).display_name);
  const header = phone ? (
    <div className="flex h-[52px] shrink-0 items-center gap-1 border-b border-divider ps-1 pe-2">
      <PhoneTap label={layout === "page" ? "Back to Artifacts" : "Close artifact"} onClick={props.onBack ?? props.onClose}>
        <ChevronLeft aria-hidden="true" />
      </PhoneTap>
      <div className="flex min-w-0 flex-1 flex-col">
        <h1 className="truncate text-base leading-[22px] font-medium">{detail.title}</h1>
        <span className="truncate text-xs leading-4 text-muted-foreground">
          {viewing !== null ? `Viewing v${viewing} · read only` : `${activeRole ?? look.label} · ${editedBy} edited ${editedWhen(detail.updated_at)}`}
        </span>
      </div>
      {detail.access === "owner" ? (
        <PhoneTap label="Share" onClick={() => setSharing(true)}>
          <Share2 aria-hidden="true" />
        </PhoneTap>
      ) : null}
      {moreMenu(true)}
    </div>
  ) : tabletPanel ? (
    <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border ps-3 pe-1">
      <KindTile kind={detail.kind} size={24} />
      <div className="flex min-w-0 flex-1 flex-col">
        <h2 className="truncate type-body-medium">{detail.title}</h2>
        <span className="truncate type-caption text-muted-foreground">{`${look.label} · v${detail.revision}`}</span>
      </div>
      {props.onExpand ? (
        <PhoneTap label="Full screen" onClick={props.onExpand}>
          <Maximize2 aria-hidden="true" />
        </PhoneTap>
      ) : null}
      {props.onClose ? (
        <PhoneTap label="Close artifact" onClick={props.onClose}>
          <X aria-hidden="true" />
        </PhoneTap>
      ) : null}
    </div>
  ) : layout === "page" ? (
      <div className="flex h-[58px] shrink-0 items-center gap-2.5 border-b border-border ps-4 pe-3 max-sm:h-auto max-sm:flex-wrap max-sm:py-2">
        <KindTile kind={detail.kind} size={32} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h1 className="truncate type-title-section">{detail.title}</h1>
          <span className="truncate type-caption text-muted-foreground">{meta}</span>
        </div>
        <VersionChip pressed={drawer === "history"} onClick={() => setDrawer(drawer === "history" ? null : "history")}>{version}</VersionChip>
        <AvatarStack people={people} size={24} />
        {viewOnly ? (
          <span aria-disabled="true" className="inline-flex h-7 items-center gap-1.5 rounded-[7px] bg-muted px-2.5 type-body-medium text-disabled">
            <Sparkles aria-hidden="true" className="size-3.5" />
            Edit with AI
          </span>
        ) : (
          <Button type="button" size="sm" onClick={props.onEditWithAI}>
            <Sparkles aria-hidden="true" />
            Edit with AI
          </Button>
        )}
        <Button type="button" variant="secondary" size="sm" onClick={() => setSharing(true)} disabled={detail.access !== "owner"}>
          <Share aria-hidden="true" />
          Share
        </Button>
        {moreMenu()}
      </div>
    ) : (
      <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border ps-3.5 pe-2.5">
        <KindTile kind={detail.kind} size={28} />
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 className="truncate type-body-medium">{detail.title}</h2>
          <span className="truncate type-caption text-muted-foreground">{meta}</span>
        </div>
        <VersionChip pressed={drawer === "history"} onClick={() => setDrawer(drawer === "history" ? null : "history")}>{version}</VersionChip>
        <Presence people={people} astro={astroHere} />
        <Button type="button" variant="secondary" size="sm" onClick={() => setSharing(true)} disabled={detail.access !== "owner"}>
          <Share aria-hidden="true" />
          Share
        </Button>
        {moreMenu()}
        {props.onExpand ? (
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Open full width" onClick={props.onExpand}>
            <Maximize2 aria-hidden="true" />
          </Button>
        ) : null}
        {props.onClose ? (
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Close artifact" onClick={props.onClose}>
            <X aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    );

  const confinedRect = props.activity?.region && region ? region.rect : null;

  return (
    <section
      aria-label={detail.title}
      data-testid={layout === "page" ? "artifact-page" : "artifact-panel"}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface"
    >
      {header}
      {statusBar}
      <div className="flex min-h-0 flex-1">
        <div
          ref={body}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col"
          onContextMenu={(event) => {
            if (!selection || readOnly) return;
            event.preventDefault();
            const box = body.current?.getBoundingClientRect();
            setMenu({ x: event.clientX - (box?.left ?? 0) + 6, y: event.clientY - (box?.top ?? 0) + 8 });
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "i" && selection && !readOnly) {
              event.preventDefault();
              regionApi.ask(selection.region);
            }
          }}
        >
          {Editor && module ? (
            <Suspense fallback={<EditorFallback label={look.label} />}>
              <Editor
                artifact={detail}
                revision={revision}
                readOnly={readOnly}
                layout={phone ? "phone" : tabletPanel ? "tablet" : layout}
                viewer={people[people.length - 1]}
                onReview={readOnly ? undefined : (decision, ids) => review.mutate({ decision, ids })}
                region={regionApi}
                onSelectionChange={(next) => {
                  setSelection(next);
                  props.onSelection?.(next);
                }}
                onProposeChange={propose}
                changes={viewing === null ? detail.changes : []}
                focusedChange={focused}
                cursors={props.cursors ?? []}
                activity={props.activity ?? null}
                following={following}
                onStopFollowing={() => setFollowing(false)}
              />
            </Suspense>
          ) : (
            <EditorFallback label={look.label} />
          )}
          {region && !confinedRect && (asking || marking) && !phone ? <MarkedArea rect={region.rect} /> : null}
          {confinedRect ? <ConfinedArea rect={confinedRect} label={`Editing this area · ${region?.detail ?? region?.label ?? ""}`} /> : null}
          {region && asking && phone ? (
            <PhoneRegionSheet key={regionLabel(region)} region={region} onClose={() => regionApi.clear()} onSend={ask} />
          ) : region && asking ? (
            <RegionPopover
              key={regionLabel(region)}
              region={region}
              style={popoverPlace(region, body.current)}
              onClose={() => regionApi.clear()}
              onSend={ask}
            />
          ) : null}
          {menu && selection ? (
            <RegionContextMenu
              style={{ left: menu.x, top: menu.y }}
              items={module?.contextMenu?.(selection.region) ?? []}
              onAsk={() => regionApi.ask(selection.region)}
              onClose={() => setMenu(null)}
            />
          ) : null}
        </div>
        {drawer ? (
          <ReviewDrawer
            tab={drawer}
            onTab={setDrawer}
            onClose={() => setDrawer(null)}
            changes={detail.changes}
            log={detail.log}
            me={me}
            revision={detail.revision}
            viewing={viewing}
            readOnly={viewOnly}
            busy={review.isPending}
            focused={focused}
            onFocus={setFocused}
            onDecide={(decision, ids) => review.mutate({ decision, ids })}
            onView={setViewing}
            onRestore={(value) => restore.mutate(value)}
            noun={look.label.toLowerCase()}
          />
        ) : null}
      </div>
      {pending.length && viewing === null && drawer === null && !viewOnly ? (
        <PendingBar
          count={pending.length}
          position={Math.max(0, pending.findIndex((change) => change.change_id === focused))}
          busy={review.isPending}
          onStep={(delta) => {
            const at = Math.max(0, pending.findIndex((change) => change.change_id === focused));
            const next = pending[Math.min(pending.length - 1, Math.max(0, at + delta))];
            if (next) setFocused(next.change_id);
          }}
          onDecide={(decision) => review.mutate({ decision, ids: [] })}
        />
      ) : null}
      {phone && layout === "page" && !viewOnly && props.onEditWithAI ? (
        <div className="shrink-0 border-t border-border bg-surface px-3 pt-2 pb-[max(8px,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={props.onEditWithAI}
            className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-[10px] bg-primary px-4 text-sm leading-5 font-medium text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-[18px]"
          >
            <Sparkles aria-hidden="true" />
            Edit with AI
          </button>
        </div>
      ) : null}
      {detail.access === "owner" ? <ShareDialog artifact={detail} open={sharing} onOpenChange={setSharing} /> : null}
    </section>
  );
}

/** At the area's left + 24 and 10 below it, kept inside the body. */
function popoverPlace(region: ArtifactRegion, body: HTMLElement | null) {
  const width = body?.clientWidth ?? 880;
  const height = body?.clientHeight ?? 700;
  const left = Math.max(8, Math.min(region.rect.x + 24, width - 384));
  const below = region.rect.y + region.rect.height + 10;
  const top = below + 176 > height ? Math.max(8, region.rect.y - 186) : below;
  return { left, top };
}

function firstName(name: string) {
  return name.split(/\s+/)[0] || name;
}

function whenLong(iso: string) {
  const short = when(iso);
  return /^\d/.test(short) ? `today ${short}` : short;
}
