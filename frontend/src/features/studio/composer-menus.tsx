import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, Blocks, Book, Layers, Network, Presentation, Search, Sparkles, Wand2 } from "lucide-react";
import { PopoverContent } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { semanticViewsApi } from "@/features/intelligence/semantic-views-api";
import { capabilitiesApi, capabilityKeys, type CapabilitySkill } from "./capabilities-api";
import { fileKeys, myFilesApi, type MyFile } from "./files/api";
import { fileWhen } from "./files/my-files";
import { fileKind } from "./composer-parts";
import { STUDIO_COMMANDS, matchCommands } from "./studio-commands";
import { PhoneSheet, PhoneTouchRow } from "./phone-sheet";

/**
 * The composer's two typed menus: "/" picks a skill (frame L2b) and "@" picks
 * a semantic view or a file (frame L2). RULES §10b: agents answer from
 * semantic views and the business ontology, so tables are never offered.
 */

export type MenuItem = {
  id: string;
  section: string;
  label: string;
  icon: ReactNode;
  meta?: string;
  /** What choosing the item does: insert text, or attach a My files file. */
  pick: { kind: "text"; text: string } | { kind: "file"; file: MyFile };
  /** Skill preview (L2b). */
  preview?: { title: string; description: string; detail: string };
  /** The phone sheet's caption (M4): "Semantic view · 14 metrics", "My files · Nov 28". */
  phoneMeta?: string;
};

const ICON = "size-3.5 shrink-0 text-muted-foreground";

/** The word after "/" while the composer holds a single slash word. */
export function slashQuery(value: string): string | null {
  if (!value.startsWith("/") || /\s/.test(value)) return null;
  return value.slice(1).toLowerCase();
}

/** The "@word" being typed at the caret, or null. */
export function mentionQuery(value: string, caret: number): { query: string; start: number } | null {
  const before = value.slice(0, caret);
  const match = /(^|\s)@([\w.-]*)$/.exec(before);
  if (!match) return null;
  return { query: match[2].toLowerCase(), start: before.length - match[2].length - 1 };
}

function skillMeta(skill: CapabilitySkill): string {
  if (skill.source === "mine") return "Mine";
  if (skill.source === "builtin") return "Built-in";
  return skill.shared_with ?? "Shared";
}

function skillIcon(skill: CapabilitySkill): ReactNode {
  if (skill.source === "builtin") return /chart/i.test(skill.name) ? <BarChart3 aria-hidden="true" className={ICON} /> : <Sparkles aria-hidden="true" className={ICON} />;
  if (/deck|slide/i.test(skill.name)) return <Presentation aria-hidden="true" className={ICON} />;
  return <Book aria-hidden="true" className={ICON} />;
}

const SKILL_SECTIONS = { mine: "Your skills", shared: "Shared by your team", builtin: "Built-in" } as const;

export function useSkillItems(query: string | null): MenuItem[] {
  const owner = useAuthStore((state) => state.auth.user?.username);
  const epoch = useAuthStore((state) => state.securityEpoch);
  const skills = useQuery({
    queryKey: capabilityKeys.skills(owner, epoch),
    queryFn: capabilitiesApi.skills,
    enabled: query !== null,
    staleTime: 30_000,
  });
  return useMemo(() => {
    if (query === null) return [];
    const list = (skills.data?.skills ?? []).filter(
      (skill) => skill.enabled && (!query || skill.name.toLowerCase().includes(query)),
    );
    const order = ["mine", "shared", "builtin"] as const;
    const items: MenuItem[] = order.flatMap((source) =>
      list.filter((skill) => skill.source === source).map((skill) => ({
        id: `skill:${skill.skill_id ?? skill.name}`,
        section: SKILL_SECTIONS[source],
        label: skill.name,
        icon: skillIcon(skill),
        meta: skillMeta(skill),
        pick: { kind: "text" as const, text: `/${skill.name} ` },
        preview: {
          title: skill.name,
          description: skill.description,
          detail: `${skillMeta(skill)} · used ${skill.used_30d.toLocaleString("en-US")} ${skill.used_30d === 1 ? "time" : "times"} in 30 days`,
        },
      })),
    );
    // Commands (Create a skill with chat) show once a word is typed after "/".
    if (query) {
      for (const command of matchCommands(query, STUDIO_COMMANDS)) {
        items.push({
          id: `command:${command.name}`,
          section: "Commands",
          label: command.name,
          icon: <Wand2 aria-hidden="true" className={ICON} />,
          meta: command.argumentHint,
          pick: { kind: "text", text: `${command.name} ` },
          preview: { title: command.name, description: command.description, detail: "Command" },
        });
      }
    }
    return items;
  }, [query, skills.data]);
}

export function useMentionItems(query: string | null, threadId: string | null): MenuItem[] {
  const views = useQuery({
    queryKey: ["studio", "mention", "semantic-views"],
    queryFn: ({ signal }) => semanticViewsApi.list({ signal }),
    enabled: query !== null,
    staleTime: 60_000,
  });
  const files = useQuery({
    queryKey: fileKeys.list,
    queryFn: ({ signal }) => myFilesApi.list(signal),
    enabled: query !== null,
    staleTime: 30_000,
  });
  return useMemo(() => {
    if (query === null) return [];
    // L2: views first, then their metrics as `view.metric`, under one heading.
    const all = views.data ?? [];
    const viewItems: MenuItem[] = all
      .filter((view) => !query || view.name.toLowerCase().includes(query))
      .slice(0, 5)
      .map((view) => ({
        id: `view:${view.id}`,
        section: "Semantic views",
        label: view.name,
        icon: <Layers aria-hidden="true" className={ICON} />,
        meta: "Semantic view",
        phoneMeta: view.metric_names?.length
          ? `Semantic view · ${view.metric_names.length} ${view.metric_names.length === 1 ? "metric" : "metrics"}`
          : "Semantic view",
        pick: { kind: "text", text: `@${view.name} ` },
      }));
    const metricItems: MenuItem[] = all
      .flatMap((view) => (view.metric_names ?? []).map((metric) => ({ view, name: `${view.name}.${metric}` })))
      .filter(({ name }) => !query || name.toLowerCase().includes(query))
      .slice(0, 5)
      .map(({ view, name }) => ({
        id: `metric:${view.id}:${name}`,
        section: "Semantic views",
        label: name,
        icon: <Layers aria-hidden="true" className={ICON} />,
        meta: "Metric",
        pick: { kind: "text", text: `@${name} ` },
      }));
    const fileItems: MenuItem[] = (files.data?.files ?? [])
      .filter((file) => !query || file.name.toLowerCase().includes(query))
      .slice(0, 5)
      .map((file) => ({
        id: `file:${file.id}`,
        section: "Files",
        label: file.name,
        icon: fileKind(file.name, "size-3.5 shrink-0 text-muted-foreground").icon,
        meta: threadId && file.used_in.some((use) => use.thread_id === threadId)
          ? "In this chat"
          : `Uploaded ${fileWhen(file.uploaded_at, false)}`,
        phoneMeta: threadId && file.used_in.some((use) => use.thread_id === threadId)
          ? "In this chat"
          : `My files · ${fileWhen(file.uploaded_at, false)}`,
        pick: { kind: "file", file },
      }));
    return [...viewItems, ...metricItems, ...fileItems];
  }, [files.data, query, threadId, views.data]);
}

export const menuOptionId = (listId: string, index: number) => `${listId}-option-${index}`;

/** SPEC "Kbd": 16 high, radius 4, padding 0 5, muted fill. */
function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-4 min-w-5 items-center justify-center rounded-[4px] bg-muted px-[5px] font-sans type-caption text-ink-secondary">
      {children}
    </kbd>
  );
}

/**
 * Kit `popMenu` over the composer: radius 10, padding 4, gap 1, 28 px rows
 * (padding 0 8, gap 8, radius 6, a 14 px muted icon, Body label, Caption
 * meta) under Caption section labels. It renders in a portal, so focus stays
 * in the message box, which drives it through aria-activedescendant.
 */
export function ComposerMenu({
  kind,
  listId,
  items,
  active,
  query,
  role,
  onActiveChange,
  onChoose,
  onManageSkills,
  anchorRef,
}: {
  kind: "skills" | "mention";
  listId: string;
  items: MenuItem[];
  active: number;
  query: string;
  role: string | null;
  onActiveChange: (index: number) => void;
  onChoose: (item: MenuItem) => void;
  onManageSkills?: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [previewTop, setPreviewTop] = useState<number | null>(null);
  useEffect(() => {
    const option = listRef.current?.querySelector<HTMLElement>(`#${CSS.escape(menuOptionId(listId, active))}`);
    option?.scrollIntoView({ block: "nearest" });
    setPreviewTop(option ? option.getBoundingClientRect().top - (listRef.current?.parentElement?.getBoundingClientRect().top ?? 0) - 1 : null);
  }, [active, listId, items]);
  const sections = [...new Set(items.map((item) => item.section))];
  const current = items[active];
  return (
    <PopoverContent
      side="top"
      align="start"
      sideOffset={8}
      collisionPadding={8}
      data-testid={kind === "skills" ? "studio-command-menu" : "studio-mention-menu"}
      className={cn(
        "relative flex max-w-[calc(100vw-1rem)] flex-col gap-px overflow-visible rounded-(--radius-menu) p-1",
        kind === "skills" ? "w-[400px]" : "w-[380px]",
      )}
      onOpenAutoFocus={(event) => event.preventDefault()}
      onCloseAutoFocus={(event) => event.preventDefault()}
      onInteractOutside={(event) => {
        if (anchorRef.current?.contains(event.target as Node)) event.preventDefault();
      }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {kind === "skills" ? (
        <div className="flex h-[30px] shrink-0 items-center gap-1.5 border-b border-border px-2">
          <Search aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
          <span className={cn("min-w-0 flex-1 truncate type-body", query ? "text-foreground" : "text-muted-foreground")}>
            {query || "Search skills"}
          </span>
        </div>
      ) : null}
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={kind === "skills" ? "Skills" : "Semantic views and files"}
        className="flex max-h-[min(20rem,var(--radix-popover-content-available-height))] flex-col gap-px overflow-y-auto overscroll-contain"
      >
        {items.length === 0 ? (
          <p className="flex h-7 items-center px-2 type-body text-muted-foreground">
            {kind === "skills" ? "No skills match" : "No semantic views or files match"}
          </p>
        ) : null}
        {sections.map((section, sectionIndex) => (
          <div key={section} role="group" aria-labelledby={`${listId}-section-${sectionIndex}`} className="flex flex-col gap-px">
            <div id={`${listId}-section-${sectionIndex}`} className="flex h-6 items-center px-2 pt-1 type-caption text-muted-foreground">
              {section}
            </div>
            {items.map((item, index) =>
              item.section !== section ? null : (
                <div
                  key={item.id}
                  id={menuOptionId(listId, index)}
                  role="option"
                  aria-selected={index === active}
                  data-active={index === active || undefined}
                  className="flex h-7 cursor-pointer items-center gap-2 rounded-(--radius-chip) px-2 data-[active]:bg-muted"
                  onMouseMove={() => {
                    if (index !== active) onActiveChange(index);
                  }}
                  onClick={() => onChoose(item)}
                >
                  {item.icon}
                  <span className="min-w-0 flex-1 truncate type-body text-foreground">{item.label}</span>
                  {item.meta ? <span className="shrink-0 type-caption text-muted-foreground">{item.meta}</span> : null}
                </div>
              ),
            )}
          </div>
        ))}
      </div>
      {kind === "skills" ? (
        <button
          type="button"
          onClick={onManageSkills}
          className="flex h-7 shrink-0 items-center gap-1.5 border-t border-divider px-2 text-start type-caption text-ink-secondary hover:text-foreground"
        >
          <Blocks aria-hidden="true" className="size-[13px] text-muted-foreground" />
          Manage skills in Capabilities
        </button>
      ) : (
        <>
          <div className="flex shrink-0 gap-1.5 border-t border-divider px-2 py-1.5 type-caption text-muted-foreground">
            <Network aria-hidden="true" className="mt-px size-[13px] shrink-0" />
            <span>Agents answer from semantic views and the business ontology, so tables are not listed.</span>
          </div>
          <div className="flex h-7 shrink-0 items-center gap-1.5 border-t border-divider px-2 type-caption text-muted-foreground">
            <Kbd>↑↓</Kbd>
            move
            <Kbd>↵</Kbd>
            attach
            <span className="flex-1" />
            {role ? `Only what ${role} can read` : null}
          </div>
        </>
      )}
      {kind === "skills" && current?.preview && previewTop !== null ? (
        <div
          aria-hidden="true"
          data-testid="skill-preview"
          style={{ top: previewTop }}
          className="absolute left-[calc(100%+8px)] flex w-[260px] flex-col gap-1 rounded-(--radius-menu) border border-border bg-surface px-3 py-2.5 shadow-(--shadow-popover) max-lg:hidden"
        >
          <span className="type-body-medium text-foreground">{current.preview.title}</span>
          <span className="type-caption text-ink-secondary">{current.preview.description}</span>
          <span className="type-caption text-muted-foreground">{current.preview.detail}</span>
        </div>
      ) : null}
    </PopoverContent>
  );
}

/**
 * Frame M4: on a phone, "@" opens the Mention sheet. Its search field edits
 * the word after "@" in the message; views and metrics sit under "Semantic
 * views" with lake tiles, files under "Files" with their type tile.
 */
export function PhoneMentionSheet({
  open,
  query,
  items,
  onQuery,
  onChoose,
  onClose,
}: {
  open: boolean;
  query: string;
  items: MenuItem[];
  onQuery: (query: string) => void;
  onChoose: (item: MenuItem) => void;
  onClose: () => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const sections = ["Semantic views", "Files"]
    .map((section) => ({ section, rows: items.filter((item) => item.section === section) }))
    .filter((group) => group.rows.length > 0);
  return (
    <PhoneSheet open={open} onOpenChange={(next) => !next && onClose()} title="Mention" description="Choose a semantic view, a metric or a file to mention." className="h-[calc(526px+env(safe-area-inset-bottom))]" initialFocus={search}>
      <label className="mb-1 flex h-11 shrink-0 items-center gap-2 rounded-xl bg-muted px-3">
        <Search aria-hidden="true" className="size-[18px] shrink-0 text-muted-foreground" />
        <input
          ref={search}
          type="search"
          value={query}
          onChange={(event) => onQuery(event.target.value.replace(/\s/g, ""))}
          placeholder="Search views, metrics and files"
          aria-label="Search mentions"
          className="min-w-0 flex-1 bg-transparent text-[16px] leading-[22px] text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:appearance-none"
        />
      </label>
      {sections.length === 0 ? (
        <p role="status" className="py-4 text-center text-[14px] leading-5 text-muted-foreground">Nothing matches “{query}”.</p>
      ) : (
        sections.map(({ section, rows }) => (
          <section key={section} aria-label={section} className="flex flex-col">
            <h3 className="pt-2 pb-0.5 type-caption-medium text-muted-foreground">{section}</h3>
            {rows.map((item, index) => {
              const file = item.pick.kind === "file" ? fileKind(item.label, "") : null;
              return (
                <PhoneTouchRow
                  key={item.id}
                  icon={file ? file.icon : <Layers aria-hidden="true" />}
                  tone={file ? file.tone : "lake"}
                  title={item.label}
                  sub={item.phoneMeta ?? item.meta}
                  chevron={false}
                  last={index === rows.length - 1}
                  onSelect={() => onChoose(item)}
                />
              );
            })}
          </section>
        ))
      )}
      <p className="pt-1 text-[12px] leading-4 text-muted-foreground">
        Agents answer from semantic views and the business ontology, so tables are not listed.
      </p>
    </PhoneSheet>
  );
}
