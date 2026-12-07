/**
 * Where artifacts sit in LakeStudio: the Artifacts view (AR1 gallery, AR10
 * full page) and the panel beside a chat (L10, AR2–AR9e, AR10b). The open
 * artifact lives in the URL (`artifact`), so a reload or a copied link
 * returns to it.
 */
import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArtifactChatLinkProvider, type ArtifactChatLink, type ArtifactChatWork } from "../artifact-chat-link";
import { handOffToChat } from "../studio-handoff";
import type { ArtifactRegion, AstroActivity } from "./editor-contract";
import { artifactKeys, studioArtifactsApi } from "./api";
import { useArtifactNavigation } from "./artifact-card";
import { ArtifactShell } from "./artifact-shell";
import { ArtifactsHome, NewArtifactButton } from "./artifacts-home";

export function useArtifactTitle(artifactId: string | undefined) {
  const query = useQuery({
    queryKey: artifactKeys.one(artifactId ?? ""),
    queryFn: ({ signal }) => studioArtifactsApi.get(artifactId ?? "", signal),
    enabled: Boolean(artifactId),
  });
  return query.data?.title;
}

/** The Artifacts view: the gallery, or one artifact at full width. */
export function ArtifactsView({ artifactId }: { artifactId: string | undefined }) {
  const nav = useArtifactNavigation();
  if (artifactId) {
    return (
      <ArtifactShell
        key={artifactId}
        artifactId={artifactId}
        layout="page"
        onEditWithAI={() => nav.editWithAI(artifactId)}
        onBack={nav.gallery}
      />
    );
  }
  return <ArtifactsHome onOpen={nav.page} />;
}

export function ArtifactsTopAction() {
  const nav = useArtifactNavigation();
  return <NewArtifactButton onCreated={nav.page} />;
}

/**
 * A chat with an artifact open beside it. The panel is 880 wide on a 1440
 * screen (820 when the chat was started with "Edit with AI") and never
 * leaves the chat under 300 px; on a phone the artifact takes the screen.
 */
export function ArtifactSplit({
  artifactId,
  mentioned,
  children,
}: {
  artifactId: string | undefined;
  mentioned: boolean;
  children: ReactNode;
}) {
  const nav = useArtifactNavigation();
  const query = useQuery({
    queryKey: artifactKeys.one(artifactId ?? ""),
    queryFn: ({ signal }) => studioArtifactsApi.get(artifactId ?? "", signal),
    enabled: Boolean(artifactId),
  });
  // The area the person marked ("Ask Astro about this…") or selected.
  const [marked, setMarked] = useState<{ artifactId: string; region: ArtifactRegion } | null>(null);
  const [selected, setSelected] = useState<{ artifactId: string; region: ArtifactRegion } | null>(null);
  const [work, setWork] = useState<ArtifactChatWork>(null);
  const region = (marked && marked.artifactId === artifactId ? marked.region : null)
    ?? (selected && selected.artifactId === artifactId ? selected.region : null);
  const link = useMemo<ArtifactChatLink | null>(
    () =>
      artifactId
        ? {
            artifactId,
            title: query.data?.title ?? null,
            kind: query.data?.kind ?? null,
            mentioned,
            region,
            clearRegion: () => {
              setMarked(null);
              setSelected(null);
            },
            reportWork: setWork,
          }
        : null,
    [artifactId, query.data?.title, query.data?.kind, mentioned, region],
  );
  const activity: AstroActivity | null = work
    ? {
        state: "working",
        detail: region ? `Working only inside the marked area · ${work.detail}` : work.detail,
        step: null,
        steps: null,
        region: region?.anchor ?? null,
      }
    : null;
  if (!artifactId || !link) return <>{children}</>;
  return (
    <ArtifactChatLinkProvider value={link}>
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-[300px] flex-1 flex-col max-lg:w-[340px] max-lg:flex-none max-sm:hidden">{children}</div>
        <div
          className={
            mentioned
              ? "flex min-h-0 w-[820px] max-w-[calc(100%-300px)] shrink-0 border-s border-border max-lg:w-auto max-lg:min-w-0 max-lg:max-w-none max-lg:flex-1 max-sm:w-full max-sm:max-w-full max-sm:border-s-0"
              : "flex min-h-0 w-[880px] max-w-[calc(100%-300px)] shrink-0 border-s border-border max-lg:w-auto max-lg:min-w-0 max-lg:max-w-none max-lg:flex-1 max-sm:w-full max-sm:max-w-full max-sm:border-s-0"
          }
        >
          <ArtifactShell
            key={artifactId}
            artifactId={artifactId}
            layout="panel"
            mentioned={mentioned}
            activity={activity}
            onStopAstro={work?.stop}
            onAsk={({ region: asked, prompt }) => {
              // The chat sends the marked area with the question, so Astro
              // changes only that area.
              setMarked({ artifactId, region: asked });
              handOffToChat({ kind: "ask", text: prompt });
            }}
            onSelection={(next) => setSelected(next ? { artifactId, region: next.region } : null)}
            onClose={nav.close}
            onExpand={() => nav.page(artifactId)}
          />
        </div>
      </div>
    </ArtifactChatLinkProvider>
  );
}
