/**
 * AR1 LakeStudio · Artifacts: every sheet, doc, slide deck, canvas,
 * whiteboard and chart the person made with Astro or that was shared with
 * them. Cards are 266 wide with a 132 px preview (studio_art.mjs `arGallery`).
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Ellipsis, LibraryBig, Lock, Plus, Search, Sparkle, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Segmented } from "@/features/native-dataviz/lake-kit";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { useAuthStore } from "@/stores/auth-store";
import { PhonePushedBar, openPhoneMore, tapIconClass } from "../studio-phone-shell";
import { artifactKeys, studioArtifactsApi, type ArtifactListItem } from "./api";
import { ARTIFACT_KINDS, type ArtifactContent, type ArtifactKind } from "./editor-contract";
import { artifactEditor } from "./editor-registry";
import "./editors";
import { KIND_LOOK, KindTile, PersonAvatar, actorPerson, editedWhen, toneOf, type Tone } from "./kit";
import { Thumbnail } from "./thumbnails";

type Filter = "all" | ArtifactKind;
type Sort = "edited" | "title";

export function emptyContent(kind: ArtifactKind): ArtifactContent {
  const module = artifactEditor(kind);
  return module ? module.empty() : { kind, schema: `${kind}/1`, body: {}, bindings: [] };
}

/** The top-bar action: a menu of the six kinds. */
export function NewArtifactButton({ onCreated }: { onCreated: (id: string) => void }) {
  const queryClient = useQueryClient();
  const create = useMutation({
    mutationFn: (kind: ArtifactKind) =>
      studioArtifactsApi.create({ kind, title: `Untitled ${KIND_LOOK[kind].label.toLowerCase()}`, content: emptyContent(kind) }),
    onSuccess: (detail) => {
      void queryClient.invalidateQueries({ queryKey: artifactKeys.list });
      onCreated(detail.artifact_id);
    },
    onError: (error: Error) => toast.error(error.message),
  });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" disabled={create.isPending}>
          <Plus aria-hidden="true" />
          New artifact
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        {ARTIFACT_KINDS.map((kind) => {
          const Icon = KIND_LOOK[kind].icon;
          return (
            <DropdownMenuItem key={kind} onSelect={() => create.mutate(kind)}>
              <Icon aria-hidden="true" />
              {KIND_LOOK[kind].label}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function editedLine(item: ArtifactListItem, me: string | null) {
  const who = item.updated_by.type === "astro" ? "Astro" : actorPerson(item.updated_by).principal === me ? "You" : firstName(actorPerson(item.updated_by).display_name);
  const when = editedWhen(item.updated_at);
  return when === "now" ? "Edited now" : `${who} edited ${when}`;
}

function firstName(name: string) {
  return name.split(/\s+/)[0] || name;
}

function ArtifactMenu({ item, onOpen, touch = false }: { item: ArtifactListItem; onOpen: () => void; touch?: boolean }) {
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => studioArtifactsApi.remove(item.artifact_id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: artifactKeys.list }),
    onError: (error: Error) => toast.error(error.message),
  });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {touch ? (
          <button
            type="button"
            aria-label={`Actions for ${item.title}`}
            className="pointer-events-auto relative z-10 inline-flex size-11 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-5"
          >
            <Ellipsis aria-hidden="true" />
          </button>
        ) : (
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`Actions for ${item.title}`} className="pointer-events-auto relative z-10">
            <Ellipsis aria-hidden="true" />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        <DropdownMenuItem onSelect={onOpen}>Open</DropdownMenuItem>
        {item.access === "owner" ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => remove.mutate()}>
              <Trash2 aria-hidden="true" />
              Delete
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ArtifactCard({ item, me, onOpen }: { item: ArtifactListItem; me: string | null; onOpen: () => void }) {
  const look = KIND_LOOK[item.kind];
  const shared = item.shared_with.length ? `Shared with ${item.shared_with.join(", ")}` : item.general === "organization" ? "Anyone in your organization" : null;
  return (
    <article
      data-testid="artifact-card"
      className="group relative flex h-[226px] w-[266px] flex-col overflow-hidden rounded-xl border border-border bg-surface"
    >
      <button type="button" onClick={onOpen} aria-label={`Open ${item.title}`} className="absolute inset-0 z-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      <div className="pointer-events-none relative h-[132px] shrink-0 overflow-hidden border-b border-divider bg-subtle">
        <Thumbnail kind={item.kind} content={item.thumbnail} />
        {item.pending_changes ? (
          <span className="absolute top-2 left-2 inline-flex h-5 items-center gap-1 rounded-md bg-lake px-1.5 type-caption-medium text-primary-foreground">
            <Sparkle aria-hidden="true" className="size-2.5 fill-current" />
            Pending changes
          </span>
        ) : null}
      </div>
      <div className="pointer-events-none flex min-h-0 flex-1 flex-col gap-1.5 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <KindTile kind={item.kind} size={24} />
          <h3 className="min-w-0 flex-1 truncate type-body-medium">{item.title}</h3>
          <ArtifactMenu item={item} onOpen={onOpen} />
        </div>
        <div className="flex items-center gap-1.5">
          <PersonAvatar person={actorPerson(item.updated_by)} tone={toneOf(actorPerson(item.updated_by).principal === me ? 0 : 1)} size={20} />
          <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground">
            {look.label} · {editedLine(item, me)}
          </span>
        </div>
        <div className="flex items-center gap-1.5 [&>svg]:size-3 [&>svg]:text-muted-foreground">
          {shared ? <Users aria-hidden="true" /> : <Lock aria-hidden="true" />}
          <span className="truncate type-caption text-ink-secondary">{shared ?? "Only you"}</span>
        </div>
      </div>
    </article>
  );
}

const ACCENT: Record<Tone, string> = {
  lake: "bg-tile-lake",
  slate: "bg-tile-slate",
  amber: "bg-tile-amber",
  teal: "bg-tile-teal",
  green: "bg-tile-green",
  rose: "bg-tile-rose",
};

/** The phone frames (M17) draw sheets green and docs lake, as `KindTile` does under lg. */
const PHONE_ACCENT: Partial<Record<ArtifactKind, string>> = { sheet: "bg-tile-green", doc: "bg-tile-lake" };

/** M17: on a phone an artifact is a card with a small line preview and one row of text. */
function PhoneArtifactCard({ item, onOpen }: { item: ArtifactListItem; onOpen: () => void }) {
  const look = KIND_LOOK[item.kind];
  return (
    <article data-testid="artifact-card" className="relative flex flex-col overflow-hidden rounded-[14px] border border-border bg-surface">
      <button type="button" onClick={onOpen} aria-label={`Open ${item.title}`} className="absolute inset-0 z-0 rounded-[14px] outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      <div aria-hidden="true" className="pointer-events-none flex h-[84px] flex-col gap-1.5 bg-subtle px-4 py-3.5 [&>span]:h-2 [&>span]:rounded-sm">
        <span className="w-[220px] max-w-full bg-border" />
        <span className="w-[300px] max-w-full bg-border" />
        <span className="w-[180px] max-w-full bg-border" />
        <span className={cn("w-20", PHONE_ACCENT[item.kind] ?? ACCENT[look.tone])} />
      </div>
      <div className="pointer-events-none flex items-center gap-2.5 py-1.5 ps-3 pe-1">
        <KindTile kind={item.kind} size={28} />
        <div className="flex min-w-0 flex-1 flex-col gap-px">
          <h3 className="truncate text-sm leading-5 font-medium">{item.title}</h3>
          <span className="truncate text-xs leading-4 text-muted-foreground">
            {look.label} · v{item.revision} · edited {editedWhen(item.updated_at)}
          </span>
        </div>
        <ArtifactMenu item={item} onOpen={onOpen} touch />
      </div>
    </article>
  );
}

const PHONE_FILTERS = ["all", "sheet", "slides", "doc"] as const;

export function ArtifactsHome({ onOpen }: { onOpen: (artifactId: string) => void }) {
  const me = useAuthStore((state) => state.auth.user?.username ?? null);
  const [filter, setFilter] = useState<Filter>("all");
  const [whose, setWhose] = useState<"everyone" | "mine">("everyone");
  const [sort, setSort] = useState<Sort>("edited");
  const [text, setText] = useState("");
  const [searching, setSearching] = useState(false);
  const phone = useIsMobile();
  const query = useQuery({ queryKey: artifactKeys.list, queryFn: ({ signal }) => studioArtifactsApi.list(signal) });
  const all = useMemo(() => query.data?.artifacts ?? [], [query.data]);
  const counts = useMemo(() => {
    const out: Record<Filter, number> = { all: all.length, sheet: 0, doc: 0, slides: 0, canvas: 0, whiteboard: 0, chart: 0 };
    for (const item of all) out[item.kind] += 1;
    return out;
  }, [all]);
  const shown = useMemo(() => {
    const needle = text.trim().toLowerCase();
    const rows = all.filter(
      (item) =>
        (filter === "all" || item.kind === filter) &&
        (whose === "everyone" || item.owner.principal === me) &&
        (!needle || item.title.toLowerCase().includes(needle)),
    );
    return sort === "title" ? [...rows].sort((a, b) => a.title.localeCompare(b.title)) : rows;
  }, [all, filter, whose, me, text, sort]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {/* M17: the phone app bar. */}
      {/* M17: a page pushed from More, so its bar leads with the way back. */}
      {phone ? (
        <PhonePushedBar
          title="Artifacts"
          subtitle={all.length === 1 ? "1 artifact" : `${all.length} artifacts`}
          onBack={openPhoneMore}
          backLabel="More"
          actions={
            <button type="button" aria-label="Search artifacts" aria-pressed={searching} onClick={() => setSearching((value) => !value)} className={tapIconClass}>
              <Search aria-hidden="true" />
            </button>
          }
        />
      ) : null}
    <div className="flex flex-col gap-3.5 px-6 pt-[18px] pb-6 max-sm:gap-3 max-sm:px-4 max-sm:pt-3 max-sm:pb-4">
      {phone ? null : (
      <div className="flex flex-col gap-0.5">
        <h1 className="type-title-page">Artifacts</h1>
        <p className="type-caption text-muted-foreground">Sheets, docs, slides and boards you made with Astro, or that people shared with you.</p>
      </div>
      )}
      {phone && searching ? (
        <label className="flex h-11 items-center gap-2 rounded-xl border border-input bg-surface px-3">
          <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="Search artifacts"
            aria-label="Search artifacts"
            className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
          />
        </label>
      ) : null}
      {phone ? (
      <div role="radiogroup" aria-label="Artifact type" className="flex h-10 gap-0.5 rounded-[10px] bg-muted p-0.5">
        {PHONE_FILTERS.map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={filter === value}
            onClick={() => setFilter(value)}
            className={cn(
              "flex-1 rounded-lg text-sm leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
              filter === value ? "border border-border bg-surface font-medium text-foreground" : "text-ink-secondary",
            )}
          >
            {value === "all" ? "All" : KIND_LOOK[value].plural}
          </button>
        ))}
      </div>
      ) : (
      <div className="flex flex-wrap items-center gap-2.5">
        <Segmented
          label="Artifact type"
          value={filter}
          onChange={setFilter}
          items={[
            { value: "all", label: "All", count: counts.all },
            ...ARTIFACT_KINDS.map((kind) => ({ value: kind, label: KIND_LOOK[kind].plural, count: counts[kind] })),
          ]}
        />
        <span className="flex-1" />
        {/* SPEC "Search field": 26 high, radius 7, a 13 px icon, the shortcut on a muted key. */}
        <label className="flex h-[26px] w-[200px] items-center gap-1.5 rounded-(--radius-nav) border border-shell bg-surface ps-2 pe-[5px] transition-[border-color,box-shadow] focus-within:border-lake focus-within:ring-[3px] focus-within:ring-lake/18 max-sm:w-full">
          <Search aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
          <input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="Search artifacts"
            aria-label="Search artifacts"
            className="min-w-0 flex-1 bg-transparent type-body outline-none placeholder:text-muted-foreground"
          />
          <kbd className="inline-flex h-4 shrink-0 items-center rounded-(--radius-small) bg-muted px-[5px] font-sans type-caption text-muted-foreground">⌘K</kbd>
        </label>
        <Segmented
          label="Whose artifacts"
          value={whose}
          onChange={setWhose}
          items={[
            { value: "everyone", label: "Everyone" },
            { value: "mine", label: "Mine" },
          ]}
        />
        <DropdownMenu>
          <DropdownMenuTrigger className="inline-flex h-[26px] items-center gap-[5px] rounded-md border border-border px-2 type-caption text-foreground outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring">
            {sort === "edited" ? "Last edited" : "Title"}
            <ChevronDown aria-hidden="true" className="size-[11px] text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuRadioGroup value={sort} onValueChange={(value) => setSort(value as Sort)}>
              <DropdownMenuRadioItem value="edited">Last edited</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="title">Title</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      )}
      {query.isLoading ? (
        <p className="type-caption text-muted-foreground">Loading artifacts…</p>
      ) : query.isError ? (
        <div role="alert" className="flex items-center gap-2 type-caption text-muted-foreground">
          Your artifacts could not load.
          <Button type="button" variant="link" size="sm" className="type-caption" onClick={() => void query.refetch()}>
            Retry
          </Button>
        </div>
      ) : shown.length === 0 ? (
        // SPEC "Empty state", the same one Dashboards and My files use: no box around it.
        <EmptyState
          icon={all.length ? Search : LibraryBig}
          title={all.length ? "No artifacts match" : "No artifacts yet"}
          description={all.length ? "Try another type or search." : "Ask Astro for a sheet, doc or slides in a chat, or start one with New artifact."}
          className="py-16"
        />
      ) : (
        phone ? (
          <div className="flex flex-col gap-3" role="list" aria-label="Artifacts">
            {shown.map((item) => (
              <div role="listitem" key={item.artifact_id}>
                <PhoneArtifactCard item={item} onOpen={() => onOpen(item.artifact_id)} />
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-wrap gap-x-3.5 gap-y-2.5" role="list" aria-label="Artifacts">
            {shown.map((item) => (
              <div role="listitem" key={item.artifact_id}>
                <ArtifactCard item={item} me={me} onOpen={() => onOpen(item.artifact_id)} />
              </div>
            ))}
          </div>
        )
      )}
    </div>
    </div>
  );
}
