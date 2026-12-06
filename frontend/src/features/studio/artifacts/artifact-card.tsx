/**
 * An artifact in a chat (RULES §10b "Artifacts in chat"): a compact card with
 * the kind tile, title, "Sheet · v13" and Open, never a large preview. The
 * transcript (14-studio-chat) renders it; this module owns what Open does:
 * the artifact opens in the panel beside the chat, and the card shows it is
 * open with a lake border.
 */
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ArtifactKind } from "./editor-contract";
import { KIND_LOOK, KindTile } from "./kit";

/** "Sheet · v13", "Doc · v8 · 3 to review", "New doc · v1": the card's second line. */
export function artifactCardMeta(artifact: {
  kind: ArtifactKind;
  revision: number;
  pending_changes: number;
  action: "created" | "proposed";
}): string {
  const label = KIND_LOOK[artifact.kind].label;
  const head = artifact.action === "created" ? `New ${label.toLowerCase()}` : label;
  const review = artifact.pending_changes > 0 ? ` · ${artifact.pending_changes} to review` : "";
  return `${head} · v${artifact.revision}${review}`;
}

/** Open, close or expand the artifact beside the current chat, through the URL. */
export function useArtifactNavigation() {
  const navigate = useNavigate({ from: "/studio" });
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const openId = typeof search.artifact === "string" ? search.artifact : null;
  return {
    openId,
    open: (artifactId: string) =>
      void navigate({ to: "/studio", search: (prev) => ({ ...prev, artifact: artifactId, mention: undefined }), replace: true }),
    close: () => void navigate({ to: "/studio", search: (prev) => ({ ...prev, artifact: undefined, mention: undefined }), replace: true }),
    gallery: () => void navigate({ to: "/studio", search: { view: "artifacts" } }),
    page: (artifactId: string) =>
      void navigate({ to: "/studio", search: { view: "artifacts", artifact: artifactId } }),
    /** AR10b: a new chat with the artifact mentioned and open beside it. */
    editWithAI: (artifactId: string) =>
      void navigate({ to: "/studio", search: { view: "chat", artifact: artifactId, mention: true } }),
  };
}

export function ArtifactChatCard({
  artifactId,
  kind,
  title,
  meta,
}: {
  artifactId: string;
  kind: ArtifactKind;
  title: string;
  /** "Sheet · v13", "Doc · v8 · 3 to review". */
  meta?: string;
}) {
  const nav = useArtifactNavigation();
  const open = nav.openId === artifactId;
  return (
    <div
      data-testid="artifact-chat-card"
      data-open={open || undefined}
      className={cn(
        "relative flex h-12 w-full items-center gap-2.5 rounded-[10px] border px-2.5",
        // mob_studio artifact card on phones and tablets: 64 high, radius 14,
        // padding 0 12, a 32 px tile; open beside the chat it has a 1.5 px lake edge.
        "max-lg:h-16 max-lg:gap-3 max-lg:rounded-[14px] max-lg:px-3",
        open ? "border-lake bg-lake-subtle max-lg:border-[1.5px] max-lg:bg-selected" : "border-border bg-surface",
      )}
    >
      <KindTile kind={kind} size={28} className="max-lg:size-8 max-lg:[&_svg]:size-[18px]" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate type-body-medium">{title}</span>
        <span className="truncate type-caption text-muted-foreground">
          {meta ?? KIND_LOOK[kind].label}
          {open ? <span className="hidden max-lg:inline"> · open beside</span> : null}
        </span>
      </div>
      <Button
        type="button"
        variant={open ? "secondary" : "ghost"}
        size="sm"
        aria-label={`Open ${title}`}
        onClick={() => nav.open(artifactId)}
        className={cn("after:absolute after:inset-0 after:content-['']", open && "max-lg:sr-only")}
      >
        Open
      </Button>
    </div>
  );
}
