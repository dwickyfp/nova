import { useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Bookmark,
  Info,
  MoreHorizontal,
  Pencil,
  Plug,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/auth-store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { StatusBadge } from "@/components/ui/status-badge";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  agentsApi,
  skillsApi,
  studioApi,
  type AgentMemory,
  type Skill,
} from "@/features/agents/api";
import { SkillEditor } from "./skill-editor";
import { skillDocument } from "./skill-document";
import { SkillUpload } from "./skill-upload";
import { RuleProposalPanel } from "./rule-proposal-panel";
import { KnowledgePanel } from "./knowledge-panel";
import { CAPABILITY_LABEL, type CapabilityTab } from "./capability-tabs";

/**
 * Capabilities (frames C1–C4): Skills and MCP Connectors are what Astro can
 * do, Memory is what an agent remembers about you. A page header with
 * underline tabs, a toolbar, then list rows (skills, connectors) or a table
 * (memory).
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
  /** The open tab, when the caller owns it (the breadcrumb names it). */
  tab?: CapabilityTab;
  onTabChange?: (tab: CapabilityTab) => void;
  /** The agent whose memory the Memory tab lists; null before one is chosen. */
  memoryAgentId?: string | null;
  memoryAgentName?: string | null;
}) {
  const [ownTab, setOwnTab] = useState<CapabilityTab>("skills");
  const tab = controlledTab ?? ownTab;
  const setTab = (next: CapabilityTab) => {
    setOwnTab(next);
    onTabChange?.(next);
  };
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<{
    document: string;
    id?: string;
  } | null>(null);
  const [deleting, setDeleting] = useState<Skill | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const queryClient = useQueryClient();
  const owner = useAuthStore((state) => state.auth.user?.username);
  const securityEpoch = useAuthStore((state) => state.securityEpoch);
  const skills = useQuery({
    queryKey: ["studio", "skills", owner],
    queryFn: skillsApi.personal,
  });
  const caps = useQuery({
    queryKey: ["studio", "capabilities", owner, securityEpoch],
    queryFn: studioApi.capabilities,
  });
  const remove = useMutation({
    mutationFn: (id: string) => skillsApi.remove(id),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["studio", "skills"] }),
        queryClient.invalidateQueries({ queryKey: ["studio", "capabilities"] }),
        queryClient.invalidateQueries({ queryKey: ["skills"] }),
      ]);
      setDeleting(null);
      toast.success("Skill deleted");
    },
  });
  const query = search.trim().toLowerCase();
  const ownSkills = (skills.data?.skills ?? []).filter((skill) => skill.source !== "builtin");
  const visibleSkills = ownSkills.filter((skill) =>
    `${skill.name} ${skill.description}`.toLowerCase().includes(query),
  );
  const allConnectors = caps.data?.connectors ?? [];
  const connectors = allConnectors.filter((connector) =>
    `${connector.name} ${connector.description}`.toLowerCase().includes(query),
  );
  const counts: Partial<Record<CapabilityTab, number>> = {
    skills: skills.isSuccess ? ownSkills.length : undefined,
    connectors: caps.isSuccess ? allConnectors.length : undefined,
  };

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col">
        <header className="flex shrink-0 items-center gap-2.5 px-5 pt-4 pb-2.5">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h1 className="type-title-page text-foreground">Capabilities</h1>
            <p className="type-caption text-muted-foreground">
              What Astro can do and what it knows about you. All three shape every chat.
            </p>
          </div>
        </header>
        <Tabs
          value={tab}
          onValueChange={(next) => {
            setTab(next as CapabilityTab);
            setSearch("");
          }}
          className="shrink-0 gap-0"
        >
          <div className="border-b border-border px-5">
            <TabsList aria-label="Capability categories" className="gap-[18px] border-b-0">
              {(Object.keys(CAPABILITY_LABEL) as CapabilityTab[]).map((id) => (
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

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-3.5 pb-5">
          {tab === "memory" ? (
            <MemoryTab agentId={memoryAgentId} agentName={memoryAgentName} />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <SearchField
                  label={tab === "skills" ? "Search skills" : "Search connectors"}
                  value={search}
                  onChange={setSearch}
                />
                <span className="flex-1" />
                {tab === "skills" ? (
                  <>
                    <Button variant="outline" size="sm" onClick={() => setUploadOpen(true)}>
                      <Upload aria-hidden="true" />
                      Upload a skill
                    </Button>
                    <Button size="sm" onClick={onCreateWithChat} disabled={creatingChat}>
                      <Sparkles aria-hidden="true" />
                      {creatingChat ? "Opening chat…" : "Create with chat"}
                    </Button>
                  </>
                ) : null}
              </div>

              {tab === "skills" ? (
                <section aria-label="Your skills" className="flex flex-col gap-1.5">
                  {skills.isPending ? (
                    <p role="status" className="py-6 type-body text-muted-foreground">
                      Loading your skills…
                    </p>
                  ) : skills.isError ? (
                    <LoadError label="Your skills could not be loaded." retry={() => void skills.refetch()} />
                  ) : visibleSkills.length ? (
                    <ul className="flex flex-col gap-1.5">
                      {visibleSkills.map((skill) => (
                        <ListRow
                          key={skill.skill_id}
                          icon={<BookOpen aria-hidden="true" />}
                          tone="lake"
                          name={skill.name}
                          description={skill.description}
                          onOpen={() => setEditor({ document: skillDocument(skill), id: skill.skill_id })}
                          context={<Chip label="Source" value="Mine" />}
                          end={
                            <RowMenu label={`Actions for ${skill.name}`}>
                              <DropdownMenuItem
                                onSelect={() => setEditor({ document: skillDocument(skill), id: skill.skill_id })}
                              >
                                <Pencil aria-hidden="true" />
                                Edit
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                variant="destructive"
                                onSelect={() => {
                                  remove.reset();
                                  setDeleting(skill);
                                }}
                              >
                                <Trash2 aria-hidden="true" />
                                Delete
                              </DropdownMenuItem>
                            </RowMenu>
                          }
                        />
                      ))}
                    </ul>
                  ) : query ? (
                    <p className="py-6 type-body text-muted-foreground">No skills match your search.</p>
                  ) : (
                    <EmptyState
                      icon={<BookOpen aria-hidden="true" />}
                      title="Get started with skills"
                      description="Turn everyday tasks into workflows Astro can repeat. Create one in a chat or upload a SKILL.md."
                    />
                  )}
                  <Note icon={<Info aria-hidden="true" />}>
                    Built-in skills are always available and are not listed here.
                  </Note>
                </section>
              ) : (
                <section aria-label="MCP Connectors" className="flex flex-col gap-3">
                  {caps.isPending ? (
                    <p role="status" className="py-6 type-body text-muted-foreground">
                      Loading connectors…
                    </p>
                  ) : caps.isError ? (
                    <LoadError label="Connectors could not be loaded." retry={() => void caps.refetch()} />
                  ) : connectors.length ? (
                    <ul className="overflow-hidden rounded-xl border border-border">
                      {connectors.map((connector) => (
                        <li
                          key={connector.server_id}
                          className="flex h-14 items-center gap-3 border-b border-divider px-3.5 last:border-b-0"
                        >
                          <IconTile tone={connector.is_active ? "lake" : "slate"}>
                            <Plug aria-hidden="true" />
                          </IconTile>
                          <div className="flex min-w-0 flex-1 flex-col">
                            <h3 className="truncate type-body-medium text-foreground">{connector.name}</h3>
                            <p className="truncate type-caption text-muted-foreground">{connector.description}</p>
                          </div>
                          <StatusBadge tone={connector.is_active ? "success" : "neutral"}>
                            {connector.is_active ? "Listed" : "Disabled"}
                          </StatusBadge>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <EmptyState
                      icon={<Plug aria-hidden="true" />}
                      title={query ? "No connectors match your search" : "No internal connectors yet"}
                      description={
                        query
                          ? "Try another name."
                          : "Connectors will appear here when your administrator adds them to the internal catalog."
                      }
                    />
                  )}
                  <Note icon={<ShieldCheck aria-hidden="true" />}>
                    Your administrator manages these connectors. They act as you, with your role's access.
                  </Note>
                </section>
              )}
            </>
          )}
        </div>
      </div>
      {uploadOpen ? <SkillUpload onClose={() => setUploadOpen(false)} /> : null}
      {editor ? (
        <SkillEditor
          initialDocument={editor.document}
          skillId={editor.id}
          onClose={() => setEditor(null)}
        />
      ) : null}
      <Dialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleting(null);
        }}
      >
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>Delete skill?</DialogTitle>
            <DialogDescription>
              {deleting?.name} will be removed from your skills. Chats that used it keep their answers.
            </DialogDescription>
          </DialogHeader>
          {remove.error ? (
            <p role="alert" className="type-body text-destructive">
              {remove.error.message}
            </p>
          ) : null}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleting(null)} disabled={remove.isPending}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => deleting && remove.mutate(deleting.skill_id)}
            >
              {remove.isPending ? "Deleting…" : "Delete skill"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const TILE = {
  lake: "bg-tile-lake-bg text-tile-lake",
  slate: "bg-tile-slate-bg text-tile-slate",
} as const;

/** SPEC "Icon tile", Size=28: radius 8, a 16 px icon on the tone's tint. */
function IconTile({ tone, children }: { tone: keyof typeof TILE; children: React.ReactNode }) {
  return (
    <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-md [&>svg]:size-4", TILE[tone])}>
      {children}
    </span>
  );
}

/** SPEC "Chip": 20 high, radius 6, a muted key and a primary value. */
function Chip({ label, value }: { label: string; value: string }) {
  return (
    <span className="inline-flex h-5 shrink-0 items-center gap-[5px] rounded-sm border border-border bg-surface ps-1.5 pe-2 type-caption">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-foreground">{value}</span>
    </span>
  );
}

/** SPEC list row: 52 high, radius 12, padding 0 10 0 12, gap 14. */
function ListRow({
  icon,
  tone,
  name,
  description,
  onOpen,
  context,
  end,
}: {
  icon: React.ReactNode;
  tone: keyof typeof TILE;
  name: string;
  description: string;
  onOpen: () => void;
  context?: React.ReactNode;
  end?: React.ReactNode;
}) {
  return (
    <li className="flex h-[52px] items-center gap-3.5 rounded-xl border border-border bg-surface ps-3 pe-2.5">
      <IconTile tone={tone}>{icon}</IconTile>
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 flex-col rounded-sm text-start focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:max-w-[400px]"
      >
        <span className="truncate type-body-medium text-foreground">{name}</span>
        <span className="truncate type-caption text-muted-foreground">{description}</span>
      </button>
      <span className="hidden min-w-0 flex-1 md:flex">{context}</span>
      {end}
    </li>
  );
}

function RowMenu({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={label} className="text-muted-foreground">
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[170px]">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SearchField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="relative w-full sm:w-[220px]">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-muted-foreground"
      />
      <Input
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-[26px] ps-[27px]"
      />
    </div>
  );
}

function Note({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <p className="flex items-center gap-1.5 type-caption text-muted-foreground [&>svg]:size-[13px] [&>svg]:shrink-0">
      {icon}
      <span>{children}</span>
    </p>
  );
}

/** RULES §9 empty state: icon tile, Title/Section, Caption. */
function EmptyState({
  icon,
  title,
  description,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-border px-6 py-10 text-center">
      <IconTile tone="slate">{icon}</IconTile>
      <h3 className="type-title-section text-foreground">{title}</h3>
      <p className="max-w-sm type-caption text-muted-foreground">{description}</p>
    </div>
  );
}

function LoadError({ label, retry }: { label: string; retry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-status-danger/30 bg-status-danger-bg px-3 py-2">
      <p className="type-body text-status-danger">{label}</p>
      <Button variant="outline" size="sm" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

const DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/**
 * What the selected agent remembers about you under your current role (C4).
 * Memories come from your messages; each one can be reviewed, proposed as a
 * business rule or deleted.
 */
function MemoryTab({ agentId, agentName }: { agentId: string | null; agentName: string | null }) {
  const [search, setSearch] = useState("");
  const [pendingDelete, setPendingDelete] = useState<AgentMemory | null>(null);
  const [review, setReview] = useState<{ memory: AgentMemory; kind: "rule" | "knowledge" } | null>(null);
  const epoch = useAuthStore((state) => state.securityEpoch);
  const queryClient = useQueryClient();
  const memories = useInfiniteQuery({
    queryKey: ["agents", agentId, "memories", epoch],
    queryFn: ({ pageParam }) => agentsApi.listMemories(agentId!, pageParam),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.next_offset ?? undefined,
    enabled: Boolean(agentId),
    staleTime: 0,
    retry: false,
  });
  const remove = useMutation({
    mutationFn: (memoryId: string) => agentsApi.deleteMemory(agentId!, memoryId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents", agentId, "memories"] });
      toast.success("Memory deleted");
    },
    onError: () => toast.error("Memory could not be deleted"),
  });

  if (!agentId) {
    return (
      <EmptyState
        icon={<Bookmark aria-hidden="true" />}
        title="Choose an agent first"
        description="Memory belongs to an agent. Start a chat with an agent and its memory shows here."
      />
    );
  }

  const items = memories.data?.pages.flatMap((page) => page.memories) ?? [];
  const query = search.trim().toLowerCase();
  const visible = items.filter((memory) =>
    `${memory.fact} ${memory.source_quote}`.toLowerCase().includes(query),
  );

  return (
    <>
      <div className="flex h-[52px] shrink-0 items-center gap-3 rounded-[10px] border border-border px-3.5">
        <IconTile tone="slate">
          <Bookmark aria-hidden="true" />
        </IconTile>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate type-body-medium text-foreground">
            {agentName ? `What ${agentName} remembers` : "What this agent remembers"}
          </span>
          <span className="truncate type-caption text-muted-foreground">
            Facts it saved from your messages under your current role. Each agent keeps its own memory.
          </span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <SearchField label="Search memory" value={search} onChange={setSearch} />
        <span className="flex-1" />
        {memories.isSuccess ? (
          <span className="type-caption text-muted-foreground tabular-nums">
            {items.length === 1 ? "1 memory" : `${items.length} memories`}
          </span>
        ) : null}
      </div>
      {memories.isLoading ? (
        <p role="status" className="py-6 type-body text-muted-foreground">Loading memories…</p>
      ) : memories.isError && !memories.isFetchNextPageError ? (
        <LoadError label="Memories could not be loaded." retry={() => void memories.refetch()} />
      ) : visible.length ? (
        <div className="overflow-hidden rounded-xl border border-border">
          <table className="w-full table-fixed">
            <thead>
              <tr className="h-[30px] border-b border-divider text-start type-caption text-muted-foreground">
                <th scope="col" className="px-2.5 text-start font-normal">What Astro remembers</th>
                <th scope="col" className="hidden w-[290px] px-2.5 text-start font-normal md:table-cell">Where it came from</th>
                <th scope="col" className="hidden w-[130px] px-2.5 text-start font-normal sm:table-cell">Scope</th>
                <th scope="col" className="w-11"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((memory) => (
                <tr key={memory.memory_id} className="h-[34px] border-b border-divider last:border-b-0 hover:bg-subtle">
                  <td className="truncate px-2.5 type-body text-foreground" title={memory.fact}>{memory.fact}</td>
                  <td
                    className="hidden truncate px-2.5 type-body text-foreground md:table-cell"
                    title={memory.source_quote ? `From your message: “${memory.source_quote}”` : undefined}
                  >
                    From your message · {DATE.format(new Date(memory.created_at))}
                  </td>
                  <td className="hidden px-2.5 sm:table-cell">
                    <StatusBadge tone={memory.knowledge?.visibility === "DOMAIN" ? "info" : "neutral"}>
                      {memory.knowledge?.visibility === "DOMAIN" ? "Shared definition" : "This agent"}
                    </StatusBadge>
                  </td>
                  <td className="pe-2 text-end">
                    <RowMenu label={`Actions for memory: ${memory.fact}`}>
                      <DropdownMenuItem onSelect={() => setReview({ memory, kind: "knowledge" })}>
                        <BookOpen aria-hidden="true" />
                        Review knowledge
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setReview({ memory, kind: "rule" })}>
                        <Pencil aria-hidden="true" />
                        Propose as business rule
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => setPendingDelete(memory)}>
                        <Trash2 aria-hidden="true" />
                        Delete
                      </DropdownMenuItem>
                    </RowMenu>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {memories.hasNextPage ? (
            <div className="flex h-10 items-center border-t border-divider px-2.5">
              <Button
                variant="ghost"
                size="sm"
                disabled={memories.isFetchingNextPage}
                onClick={() => void memories.fetchNextPage()}
              >
                {memories.isFetchingNextPage ? "Loading…" : "Load more memories"}
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <EmptyState
          icon={<Bookmark aria-hidden="true" />}
          title={query ? "No memories match your search" : "No memories yet"}
          description={
            query
              ? "Try other words."
              : "Explain a lasting business rule during a conversation and this agent can remember it."
          }
        />
      )}
      {memories.isFetchNextPageError ? (
        <p role="alert" className="type-caption text-status-danger">More memories could not be loaded. Try again.</p>
      ) : null}
      <Note icon={<ShieldCheck aria-hidden="true" />}>
        Memory belongs to your account and role.
      </Note>
      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title="Delete memory?"
        desc="This saved memory will be removed from the agent."
        confirmText="Delete memory"
        destructive
        isLoading={remove.isPending}
        handleConfirm={() => {
          const memoryId = pendingDelete?.memory_id;
          setPendingDelete(null);
          if (memoryId) remove.mutate(memoryId);
        }}
      />
      <Dialog open={review !== null} onOpenChange={(open) => { if (!open) setReview(null); }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{review?.kind === "rule" ? "Propose as business rule" : "Review knowledge"}</DialogTitle>
            <DialogDescription>{review?.memory.fact}</DialogDescription>
          </DialogHeader>
          {review?.kind === "rule" ? (
            <RuleProposalPanel agentId={agentId} memory={review.memory} />
          ) : review ? (
            <KnowledgePanel agentId={agentId} memory={review.memory} />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
