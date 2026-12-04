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

/** Open, close or expand the artifact beside the current chat, through the URL. */
export function useArtifactNavigation() {
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const openId = typeof search.artifact === "string" ? search.artifact : null;
  return {
    openId,
    open: (artifactId: string) =>
      void navigate({ to: "/studio", search: (prev) => ({ ...prev, artifact: artifactId, mention: undefined }), replace: true }),
    close: () => void navigate({ to: "/studio", search: (prev) => ({ ...prev, artifact: undefined, mention: undefined }), replace: true }),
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
        open ? "border-lake bg-lake-subtle" : "border-border bg-surface",
      )}
    >
      <KindTile kind={kind} size={28} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate type-body-medium">{title}</span>
        <span className="truncate type-caption text-muted-foreground">{meta ?? KIND_LOOK[kind].label}</span>
      </div>
      <Button
        type="button"
        variant={open ? "secondary" : "ghost"}
        size="sm"
        aria-label={`Open ${title}`}
        onClick={() => nav.open(artifactId)}
        className="after:absolute after:inset-0 after:content-['']"
      >
        Open
      </Button>
    </div>
  );
}
