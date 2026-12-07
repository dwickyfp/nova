import { useState } from "react";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Book, Info, Pencil, Power, Sparkles, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/auth-store";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { skillsApi, type Skill } from "@/features/agents/api";
import { SkillEditor } from "./skill-editor";
import { skillDocument } from "./skill-document";
import { SkillUploadMain, SkillUploadPanel, useSkillDraft } from "./skill-upload";
import { CAPABILITY_LABEL, CAPABILITY_TABS, type CapabilityTab } from "./capability-tabs";
import {
  capabilitiesApi,
  capabilityKeys,
  compactCount,
  useMemorySummary,
  type CapabilitySkill,
} from "./capabilities-api";
import {
  Chip,
  DangerDialog,
  EmptyState,
  IconTile,
  LoadError,
  Note,
  RowMenu,
  SearchField,
} from "./capability-parts";
import { ConnectorsTab } from "./capability-connectors";
import { MemoryTab } from "./capability-memory";

/**
 * Capabilities (frames C1–C4): Skills and MCP Connectors are what Astro can
 * do, Memory is what Astro knows about you. A page header with underline tabs,
 * a toolbar, then list rows (skills), connector rows or the memory table.
 * Upload a skill (C2) is a page of its own beside a "Verify your skill" panel.
 */
export type { CapabilityTab };

export function StudioCapabilities({
  onCreateWithChat,
  creatingChat = false,
  tab: controlledTab,
  onTabChange,
  memoryAgentId = null,
  memoryAgentName = null,
}: {
  onCreateWithChat: () => void;
  creatingChat?: boolean;
  /** The open page, when the caller owns it (the breadcrumb names it). */
  tab?: CapabilityTab;
  onTabChange?: (tab: CapabilityTab) => void;
  /** The agent a new "This agent" memory belongs to; null before one is chosen. */
  memoryAgentId?: string | null;
  memoryAgentName?: string | null;
}) {
  const [ownTab, setOwnTab] = useState<CapabilityTab>("skills");
  const tab = controlledTab ?? ownTab;
  const setTab = (next: CapabilityTab) => {
    setOwnTab(next);
    onTabChange?.(next);
  };
  const owner = useAuthStore((state) => state.auth.user?.username);
  const epoch = useAuthStore((state) => state.securityEpoch);
  const skills = useQuery({
    queryKey: capabilityKeys.skills(owner, epoch),
    queryFn: capabilitiesApi.skills,
  });
  const connectors = useQuery({
    queryKey: capabilityKeys.connectors(owner, epoch),
    queryFn: capabilitiesApi.connectors,
  });
  const memory = useMemorySummary();
  const draft = useSkillDraft();
  const counts: Partial<Record<CapabilityTab, number>> = {
    skills: skills.data?.count,
    connectors: connectors.data?.count,
    memory: memory.data?.count,
  };
  const activeTab = tab === "upload" ? "skills" : tab;

  return (
    <div className={cn("flex min-h-0 flex-1", tab === "upload" && "max-lg:flex-col max-lg:overflow-y-auto")}>
      <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", tab === "upload" && "max-lg:flex-none")}>
        <header className="flex shrink-0 items-center gap-2.5 px-5 pt-4 pb-2.5">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h1 className="type-title-page text-foreground">Capabilities</h1>
            <p className="type-caption text-muted-foreground">
              What Astro can do and what it knows about you. All three shape every chat.
            </p>
          </div>
        </header>
        <Tabs value={activeTab} onValueChange={(next) => setTab(next as CapabilityTab)} className="shrink-0 gap-0">
          {/* SPEC tabs: 32 px including the bottom rule, as the design draws it. */}
          <div className="h-8 border-b border-border px-5">
            <TabsList aria-label="Capability categories" className="h-full gap-[18px] border-b-0">
              {CAPABILITY_TABS.map((id) => (
                <TabsTrigger key={id} value={id} className="gap-[5px]">
                  {CAPABILITY_LABEL[id]}
                  {counts[id] !== undefined ? (
                    <span className="type-caption text-muted-foreground tabular-nums">{counts[id]}</span>
                  ) : null}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
        </Tabs>
        {tab === "upload" ? null : (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-3.5 pb-5">
            {tab === "memory" ? (
              <MemoryTab agentId={memoryAgentId} agentName={memoryAgentName} />
            ) : tab === "connectors" ? (
              <ConnectorsTab query={connectors} />
            ) : (
              <SkillsTab
                query={skills}
                onUpload={() => setTab("upload")}
                onCreateWithChat={onCreateWithChat}
                creatingChat={creatingChat}
              />
            )}
          </div>
        )}
        {tab === "upload" ? <SkillUploadMain draft={draft} /> : null}
      </div>
      {tab === "upload" ? <SkillUploadPanel draft={draft} onDone={() => setTab("skills")} /> : null}
    </div>
  );
}

type SkillsQuery = UseQueryResult<Awaited<ReturnType<typeof capabilitiesApi.skills>>>;

const SOURCE_LABEL = (skill: CapabilitySkill) =>
  skill.source === "mine"
    ? "Mine"
    : skill.source === "builtin"
      ? "Built-in"
      : `Shared · ${skill.shared_with ?? "Team"}`;

function SkillsTab({
  query,
  onUpload,
  onCreateWithChat,
  creatingChat,
}: {
  query: SkillsQuery;
  onUpload: () => void;
  onCreateWithChat: () => void;
  creatingChat: boolean;
}) {
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<{ document: string; id: string } | null>(null);
  const [deleting, setDeleting] = useState<CapabilitySkill | null>(null);
  const queryClient = useQueryClient();
  const owner = useAuthStore((state) => state.auth.user?.username);
  const epoch = useAuthStore((state) => state.securityEpoch);
  const key = capabilityKeys.skills(owner, epoch);
  const invalidate = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["studio", "capability-skills"] }),
      queryClient.invalidateQueries({ queryKey: ["studio", "skills"] }),
      queryClient.invalidateQueries({ queryKey: ["studio", "capabilities"] }),
      queryClient.invalidateQueries({ queryKey: ["skills"] }),
    ]);
  const toggle = useMutation({
    mutationFn: async ({ name, enabled }: { name: string; enabled: boolean }) => {
      const skills = query.data?.skills ?? [];
      const disabled = skills
        .filter((skill) => (skill.name === name ? !enabled : !skill.enabled))
        .map((skill) => skill.name);
      return capabilitiesApi.savePreferences({ disabled_skills: disabled });
    },
    onMutate: ({ name, enabled }) => {
      queryClient.setQueryData(key, (current: typeof query.data) =>
        current
          ? { ...current, skills: current.skills.map((s) => (s.name === name ? { ...s, enabled } : s)) }
          : current,
      );
    },
    onError: (error) => {
      toast.error(error.message || "The skill could not be turned on or off");
      void invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => skillsApi.remove(id),
    onSuccess: async () => {
      await invalidate();
      setDeleting(null);
      toast.success("Skill deleted");
    },
  });
  const openEditor = async (skill: CapabilitySkill) => {
    if (!skill.skill_id) return;
    const personal = await queryClient.fetchQuery({
      queryKey: ["studio", "skills", owner],
      queryFn: skillsApi.personal,
    });
    const stored = personal.skills.find((row: Skill) => row.skill_id === skill.skill_id);
    if (stored) setEditor({ document: skillDocument(stored), id: stored.skill_id });
  };
  const words = search.trim().toLowerCase();
  const visible = (query.data?.skills ?? []).filter((skill) =>
    `${skill.name} ${skill.description}`.toLowerCase().includes(words),
  );

  return (
    <>
      <div className="flex min-h-[26px] flex-wrap items-center gap-2">
        <SearchField label="Search skills" value={search} onChange={setSearch} />
        <span className="flex-1" />
        <Button variant="outline" size="sm" onClick={onUpload}>
          <Upload aria-hidden="true" />
          Upload a skill
        </Button>
        <Button size="sm" onClick={onCreateWithChat} disabled={creatingChat}>
          <Sparkles aria-hidden="true" />
          {creatingChat ? "Opening chat…" : "Create with chat"}
        </Button>
      </div>
      <section aria-label="Skills" className="flex flex-col gap-3">
        {query.isPending ? (
          <p role="status" className="py-6 type-body text-muted-foreground">
            Loading your skills…
          </p>
        ) : query.isError ? (
          <LoadError label="Your skills could not be loaded." retry={() => void query.refetch()} />
        ) : visible.length ? (
          <ul className="flex flex-col gap-1.5">
            {visible.map((skill) => (
              <SkillRow
                key={`${skill.source}:${skill.name}`}
                skill={skill}
                onOpen={skill.source === "mine" ? () => void openEditor(skill) : undefined}
                onToggle={(enabled) => toggle.mutate({ name: skill.name, enabled })}
                onDelete={() => {
                  remove.reset();
                  setDeleting(skill);
                }}
              />
            ))}
          </ul>
        ) : words ? (
          <p className="py-6 type-body text-muted-foreground">No skills match your search.</p>
        ) : (
          <EmptyState
            icon={<Book aria-hidden="true" />}
            title="Get started with skills"
            description="Turn everyday tasks into workflows Astro can repeat. Create one in a chat or upload a SKILL.md."
          />
        )}
        <Note icon={<Info aria-hidden="true" />}>
          Shared skills are read-only here. Turning one off hides it from your chats only.
        </Note>
      </section>
      {editor ? (
        <SkillEditor initialDocument={editor.document} skillId={editor.id} onClose={() => setEditor(null)} />
      ) : null}
      <DangerDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete skill?"
        description={`${deleting?.name ?? "This skill"} will be removed from your chats. Chats that used it keep their answers.`}
        confirm="Delete skill"
        busyLabel="Deleting…"
        busy={remove.isPending}
        error={remove.error?.message}
        onConfirm={() => deleting?.skill_id && remove.mutate(deleting.skill_id)}
        width={460}
        top={250}
      />
    </>
  );
}

/** `K.listRow` for a skill: 52 high, radius 12, padding 0 10 0 12, gap 14. */
function SkillRow({
  skill,
  onOpen,
  onToggle,
  onDelete,
}: {
  skill: CapabilitySkill;
  onOpen?: () => void;
  onToggle: (enabled: boolean) => void;
  onDelete: () => void;
}) {
  const used = skill.used_30d > 0 ? compactCount(skill.used_30d) : "—";
  const identity = (
    <>
      <span className="truncate type-body-medium text-foreground">{skill.name}</span>
      <span className="truncate type-caption text-muted-foreground">{skill.description}</span>
    </>
  );
  return (
    <li className="flex h-[52px] items-center gap-3.5 rounded-xl border border-border bg-surface ps-3 pe-2.5">
      <IconTile tone={skill.source === "mine" ? "lake" : skill.source === "builtin" ? "slate" : "teal"}>
        {skill.source === "builtin" ? <Sparkles aria-hidden="true" /> : <Book aria-hidden="true" />}
      </IconTile>
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          className="flex min-w-0 flex-1 flex-col rounded-sm text-start focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:w-[400px] md:flex-none"
        >
          {identity}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col md:w-[400px] md:flex-none">{identity}</div>
      )}
      <span className="hidden w-[200px] shrink-0 items-center md:flex">
        <Chip label="Source" value={SOURCE_LABEL(skill)} />
      </span>
      <span className="hidden min-w-0 flex-1 items-center md:flex">
        <span className="flex h-9 w-[72px] flex-col">
          <span className="type-caption text-muted-foreground">Used · 30 d</span>
          <span className="flex h-5 items-baseline">
            <span className={used === "—" ? "type-figure-small text-muted-foreground" : "type-figure-small text-foreground tabular-nums"}>
              {used}
            </span>
          </span>
        </span>
      </span>
      <span className="flex w-[90px] shrink-0 items-center justify-end gap-3">
        <Switch
          checked={skill.enabled}
          onCheckedChange={onToggle}
          aria-label={`Use ${skill.name} in your chats`}
        />
        <RowMenu label={`Actions for ${skill.name}`}>
          {skill.source === "mine" ? (
            <>
              <DropdownMenuItem onSelect={onOpen}>
                <Pencil aria-hidden="true" />
                Edit
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                <Trash2 aria-hidden="true" />
                Delete
              </DropdownMenuItem>
            </>
          ) : (
            <DropdownMenuItem onSelect={() => onToggle(!skill.enabled)}>
              <Power aria-hidden="true" />
              {skill.enabled ? "Turn off in my chats" : "Turn on in my chats"}
            </DropdownMenuItem>
          )}
        </RowMenu>
      </span>
    </li>
  );
}
