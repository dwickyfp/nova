import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { AgentModelSelect } from "./model-select";
import { AgentResourceBindings } from "./resource-bindings";
import { agentVersionsApi } from "../api";
import { toAgentDraft } from "./agent-draft";
import { semanticViewsApi, type SemanticView } from "@/features/intelligence/semantic-views-api";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StateBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { api } from "@/lib/api-client";
import type { WebSearchStatus } from "@/features/ai-providers/web-search-key-control";
import {
  customToolsApi,
  mcpApi,
  skillsApi,
  toolsApi,
  type AgentCreateInput,
  type Agent,
  type CustomTool,
} from "@/features/agents/api";
import {
  CustomToolEditorDialog,
  type CustomToolDraft,
} from "@/features/agents/agent-detail/custom-tool-editor";

/**
 * Tools a user agent may bundle; authoring tools are Neva-only. Loading the
 * agent's skills is always on and so is not listed.
 */
const BUNDLEABLE = new Set([
  "semantic_query",
  "semantic_search",
  "data_to_chart",
  "dashboard_build",
  "diagnose_change",
  "ml_execute",
  "ai_search",
  "feature_lookup",
  "semantic_view_query",
]);

/** The per-agent web search switch adds or removes this tool. */
const WEB_SEARCH = "web_search";

/**
 * Agent Configuration, split into the same sub-tabs as the detail surface:
 * General, Instructions, Tools, Skills, MCP. Each writes the same agent record;
 * the sub-tab is only a view.
 */
export function AgentConfigurationTab({
  agent,
  onSaved,
  onDraftSaved,
  onDirtyChange,
}: {
  agent: Agent;
  onSaved: () => void;
  onDraftSaved?: (versionId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [draft, setDraft] = useState<AgentCreateInput>(() =>
    toAgentDraft(agent),
  );
  const [isDirty, setIsDirty] = useState(false);
  const base = useRef(agent);
  const dirty = useRef(false);
  useEffect(() => {
    if (!dirty.current || base.current.agent_id !== agent.agent_id) {
      base.current = agent;
      setDraft(toAgentDraft(agent));
    }
  }, [agent]);
  useEffect(() => {
    dirty.current = JSON.stringify(draft) !== JSON.stringify(toAgentDraft(base.current));
    setIsDirty(dirty.current);
    onDirtyChange?.(dirty.current);
  }, [draft, agent, onDirtyChange]);

  const save = useMutation({
    mutationFn: (body: AgentCreateInput) =>
      agentVersionsApi.save(base.current, body),
    onSuccess: (version) => {
      onDirtyChange?.(false);
      dirty.current = false;
      setIsDirty(false);
      toast.success("Draft saved. Review the changes before publishing.");
      if (onDraftSaved) onDraftSaved(version.version_id); else onSaved();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const set = <K extends keyof AgentCreateInput>(
    key: K,
    value: AgentCreateInput[K],
  ) => setDraft((prev) => ({ ...prev, [key]: value }));

  return (
    // The sub-tab row and its actions stay put; the sub-tab's content
    // scrolls below them, inside the agent page's fixed frame.
    <Tabs defaultValue="general" className="flex min-h-0 flex-1 flex-col gap-0">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <TabsList indicatorVariant="pill" className="max-w-full justify-start overflow-x-auto [scrollbar-width:none] [&>[role=tab]]:flex-none">
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="instructions">Instructions</TabsTrigger>
          <TabsTrigger value="tools">Tools</TabsTrigger>
          <TabsTrigger value="resources">Resources</TabsTrigger>
          <TabsTrigger value="skills">Skills</TabsTrigger>
          <TabsTrigger value="mcp">MCP</TabsTrigger>
        </TabsList>
        {/* One action. It wakes up when there is something to save, and the
            state beside it says why; saving makes a draft version to review
            before it is published. */}
        <div className="flex items-center gap-3">
          {isDirty ? (
            <span className="flex items-center gap-1.5 type-caption text-muted-foreground">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-status-warning" />
              Unsaved changes
            </span>
          ) : null}
          <Button
            disabled={!isDirty || save.isPending}
            onClick={() => save.mutate(draft)}
          >
            <Check />
            {save.isPending ? "Saving…" : "Save changes"}
          </Button>
        </div>
      </div>

      <div className="mt-4 min-h-0 flex-1 overflow-y-auto pb-5">
        <TabsContent value="general" className="flex max-w-3xl flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>General</CardTitle>
              <CardDescription>What people see when they pick this agent.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3.5">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="c-name">Display name</Label>
                <Input
                  id="c-name"
                  value={draft.name ?? ""}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder="What users will see in the agent picker"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="c-desc">Description</Label>
                <Textarea
                  id="c-desc"
                  value={draft.description ?? ""}
                  onChange={(e) => set("description", e.target.value)}
                  placeholder="One line on what this agent is for"
                  className="min-h-24"
                />
                <p className="type-caption text-muted-foreground">
                  Shown to users in LakeStudio. It does not affect how the agent
                  answers; the Instructions tab does that.
                </p>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Automatic runtime orchestration</CardTitle>
              <CardDescription>
                LakeSpace adjusts routing, validation, and recovery to the provider
                and task. No manual mode selection is required.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-1.5">
              <Label htmlFor="c-profile">Analysis depth</Label>
              <Select
                value={draft.budget_profile ?? "analyst"}
                onValueChange={(value) =>
                  set("budget_profile", value as "fast" | "analyst")
                }
              >
                <SelectTrigger id="c-profile" className="max-w-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="analyst">Analyst: break down, compute, chart</SelectItem>
                  <SelectItem value="fast">Fast: one query, then answer</SelectItem>
                </SelectContent>
              </Select>
              <p className="type-caption text-muted-foreground">
                Analyst lets the agent run a few more read-only steps after the first
                result, such as a breakdown or growth. Deep research questions use
                their own longer limit.
              </p>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="instructions" className="flex max-w-3xl flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Instructions</CardTitle>
              <CardDescription>How the agent should think and answer. Plain language works best.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3.5">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="c-orch">Orchestration instructions</Label>
                <Textarea
                  id="c-orch"
                  value={draft.instructions_orchestration ?? ""}
                  onChange={(e) =>
                    set("instructions_orchestration", e.target.value)
                  }
                  placeholder="Define how the agent reasons through tasks and chooses tools."
                  className="min-h-[150px] px-3 py-2.5"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="c-resp">Response instructions</Label>
                <Textarea
                  id="c-resp"
                  value={draft.instructions_response ?? ""}
                  onChange={(e) => set("instructions_response", e.target.value)}
                  placeholder="Set rules for how the agent should sound and respond to users."
                  className="min-h-32 px-3 py-2.5"
                />
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Model</CardTitle>
            </CardHeader>
            <CardContent>
              <AgentModelSelect
                providerId={draft.model_provider_id ?? null}
                modelName={draft.model_name ?? null}
                onChange={(model_provider_id, model_name) =>
                  setDraft((prev) => ({ ...prev, model_provider_id, model_name }))
                }
              />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="tools">
          <ToolsConfig draft={draft} set={set} />
        </TabsContent>

        <TabsContent value="skills">
          <SkillsConfig draft={draft} set={set} />
        </TabsContent>

        <TabsContent value="resources">
          <AgentResourceBindings value={draft.resource_bindings ?? { search_indexes: [], feature_groups: [] }}
            onChange={(value) => set("resource_bindings", value)} />
        </TabsContent>

        <TabsContent value="mcp" className="max-w-2xl">
          <McpConfig />
        </TabsContent>
      </div>
    </Tabs>
  );
}

/**
 * Per-agent switch for public web search. Off by default: only agents whose
 * owner turns it on are offered the tool. The search itself needs the Tavily
 * key an administrator sets in AI providers.
 */
function WebSearchSwitch({
  checked,
  onCheckedChange,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const status = useQuery({
    queryKey: ["ai", "web-search"],
    queryFn: () => api.get<WebSearchStatus>("/ai/web-search"),
  });
  const missingKey = status.data ? !status.data.configured : false;
  return (
    <section className="space-y-2 rounded-xl border p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <Label htmlFor="agent-web-search" className="text-sm font-medium">
            Web search
          </Label>
          <p id="agent-web-search-description" className="text-xs text-muted-foreground">
            Let this agent search the public web for current facts. Answers cite each
            web page as a source and keep it apart from your governed data.
          </p>
        </div>
        <Switch
          id="agent-web-search"
          checked={checked}
          onCheckedChange={onCheckedChange}
          aria-describedby="agent-web-search-description"
        />
      </div>
      {checked && missingKey ? (
        <p className="text-xs text-muted-foreground">
          No Tavily API key is set, so searches will report that web search is not
          configured.{" "}
          <Link to="/ai-providers" className="font-medium text-foreground underline underline-offset-2">
            Add the key in AI providers
          </Link>
        </p>
      ) : null}
    </section>
  );
}

function ToolsConfig({
  draft,
  set,
}: {
  draft: AgentCreateInput;
  set: <K extends keyof AgentCreateInput>(
    key: K,
    value: AgentCreateInput[K],
  ) => void;
}) {
  const toolsQuery = useQuery({
    queryKey: ["tools"],
    queryFn: () => toolsApi.list(),
  });
  const viewsQuery = useQuery({
    queryKey: ["semantic-views"],
    queryFn: semanticViewsApi.list,
  });

  const toggle = (name: string) => {
    const current = new Set(draft.default_tools ?? []);
    if (current.has(name)) current.delete(name);
    else current.add(name);
    set(
      "default_tools",
      Array.from(current) as AgentCreateInput["default_tools"],
    );
  };

  const bundleable =
    toolsQuery.data?.tools.filter((t) => BUNDLEABLE.has(t.name)) ?? [];
  const webSearchOn = (draft.default_tools ?? []).includes(WEB_SEARCH);
  const mcpTools = toolsQuery.data?.tools.filter(
    (tool) => tool.source.startsWith("mcp:") && tool.is_enabled,
  ) ?? [];

  return (
    <div className="max-w-3xl space-y-6">
      <p className="text-sm text-muted-foreground">
        Choose the tools this agent can use during conversations.
        {" "}Data questions use the agent’s bound Semantic Views and configured tools.
        {" "}Use Astro for free-form SQL and database exploration.
      </p>

      <WebSearchSwitch checked={webSearchOn} onCheckedChange={() => toggle(WEB_SEARCH)} />

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Builtin tools</h3>
        <div className="grid gap-2 sm:grid-cols-2">
          {bundleable.map((tool) => (
            <label
              key={tool.name}
              className="flex items-start gap-2 rounded-xl border p-3 text-sm"
            >
              <Checkbox
                checked={(draft.default_tools ?? []).includes(tool.name)}
                onCheckedChange={() => toggle(tool.name)}
              />
              <span className="min-w-0">
                <span className="block font-mono text-xs font-medium">
                  {tool.name}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {tool.description}
                </span>
              </span>
            </label>
          ))}
        </div>
      </section>

      {mcpTools.length ? (
        <section className="space-y-2">
          <div>
            <h3 className="text-sm font-medium">MCP tools</h3>
            <p className="text-xs text-muted-foreground">The agent runs these tools without asking. Each call is recorded in the audit log.</p>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {mcpTools.map((tool) => {
              const key = `mcp:${tool.tool_id}`;
              return (
                <label key={tool.tool_id} className="flex items-start gap-2 rounded-xl border p-3 text-sm">
                  <Checkbox
                    checked={(draft.default_tools ?? []).includes(key)}
                    onCheckedChange={() => toggle(key)}
                  />
                  <span className="min-w-0">
                    <span className="block break-all font-mono text-xs font-medium">{tool.name}</span>
                    <span className="block text-xs text-muted-foreground">{tool.description}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </section>
      ) : null}

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-medium">Query structured data</h3>
            <p className="text-xs text-muted-foreground">
              Add semantic views to query data using natural language. An agent
              may use more than one.
            </p>
          </div>
        </div>

        <AddSemanticView
          views={(viewsQuery.data ?? []).filter((view) =>
            view.status === "ACTIVE" && view.active_version !== null)}
          selected={draft.semantic_view_ids ?? []}
          onChange={(ids) => set("semantic_view_ids", ids)}
        />

        {viewsQuery.isPending ? <p className="text-xs text-muted-foreground">Loading Semantic Views…</p> : null}
        {viewsQuery.isError ? <p role="alert" className="text-xs text-destructive">Could not load Semantic Views. Try reopening this tab.</p> : null}

        {(draft.semantic_view_ids ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No Semantic Views added. <Link to="/semantic-views" className="underline underline-offset-2">Publish a View</Link> before binding it to an agent.
          </p>
        ) : (
          <div className="space-y-2">
            {(draft.semantic_view_ids ?? []).map((id) => {
              const view = viewsQuery.data?.find(
                (item) => item.id === id,
              );
              return (
                <div
                  key={id}
                  className="flex items-start justify-between gap-3 rounded-2xl border p-4"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{view?.name ?? id}</span>
                      <StateBadge status={view?.status ?? "Unavailable"} />
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {view?.database_name ?? "View is no longer accessible"}
                      {view?.active_version ? ` · v${view.active_version}` : ""}
                    </p>
                  </div>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Remove ${view?.name ?? id}`}
                    onClick={() =>
                      set(
                        "semantic_view_ids",
                        (draft.semantic_view_ids ?? []).filter(
                          (x) => x !== id,
                        ),
                      )
                    }
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <CustomToolsSection draft={draft} set={set} />
    </div>
  );
}

function AddSemanticView({
  views,
  selected,
  onChange,
}: {
  views: SemanticView[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const [pick, setPick] = useState<string>("");
  const available = views.filter(
    (view) => !selected.includes(view.id),
  );

  return (
    <div className="flex items-center gap-2">
      <Select value={pick} onValueChange={setPick}>
        <SelectTrigger className="max-w-xs" aria-label="Select a semantic view">
          <SelectValue placeholder="Select a semantic view" />
        </SelectTrigger>
        <SelectContent>
          {available.length === 0 ? (
            <SelectItem value="__none__" disabled>
              No more published Views
            </SelectItem>
          ) : (
            available.map((view) => (
              <SelectItem
                key={view.id}
                value={view.id}
              >
                {view.name} · {view.database_name} · v{view.active_version}
              </SelectItem>
            ))
          )}
        </SelectContent>
      </Select>
      <Button
        variant="outline"
        aria-label="Add Semantic View"
        disabled={!pick || pick === "__none__"}
        onClick={() => {
          onChange([...selected, pick]);
          setPick("");
        }}
      >
        <Plus className="size-4" />
        Add
      </Button>
    </div>
  );
}

function CustomToolsSection({
  draft,
  set,
}: {
  draft: AgentCreateInput;
  set: <K extends keyof AgentCreateInput>(
    key: K,
    value: AgentCreateInput[K],
  ) => void;
}) {
  const queryClient = useQueryClient();
  const toolsQuery = useQuery({
    queryKey: ["custom-tools"],
    queryFn: () => customToolsApi.list(),
  });
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<CustomTool | null>(null);

  const save = useMutation({
    mutationFn: (d: CustomToolDraft) => {
      const payload = {
        name: d.name.trim(),
        description: d.description.trim(),
        kind: "procedure" as const,
        database_name: d.database_name.trim() || null,
        function_name: null,
        definition: {
          parameters: d.parameters,
          statements: d.statements.filter((s) => s.trim()),
          output_mode: d.output_mode,
        },
      };
      return editing
        ? customToolsApi.update(editing.tool_id, payload)
        : customToolsApi.create(payload);
    },
    onSuccess: (_saved, submitted) => {
      if (editing && editing.name !== submitted.name) {
        const oldKey = `custom:${editing.name}`;
        const newKey = `custom:${submitted.name}`;
        set(
          "default_tools",
          (draft.default_tools ?? []).map((tool) =>
            tool === oldKey ? newKey : tool,
          ) as AgentCreateInput["default_tools"],
        );
      }
      toast.success(editing ? "Custom tool updated" : "Custom tool created");
      setOpen(false);
      setEditing(null);
      queryClient.invalidateQueries({ queryKey: ["custom-tools"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: string) => customToolsApi.remove(id),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["custom-tools"] }),
  });

  const toggle = (name: string) => {
    const key = `custom:${name}`;
    const current = new Set(draft.default_tools ?? []);
    if (current.has(key)) current.delete(key);
    else current.add(key);
    set(
      "default_tools",
      Array.from(current) as AgentCreateInput["default_tools"],
    );
  };

  const tools = toolsQuery.data?.tools ?? [];

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium">Custom tools</h3>
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          <Plus className="size-4" />
          Add
        </Button>
      </div>
      {tools.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Add a StarRocks function or a LakeSpace SQL procedure as a tool.
        </p>
      ) : (
        <div className="space-y-2">
          {tools.map((tool) => (
            <label
              key={tool.tool_id}
              className="flex items-start justify-between gap-2 rounded-xl border p-3 text-sm"
            >
              <span className="flex items-start gap-2">
                <Checkbox
                  checked={(draft.default_tools ?? []).includes(
                    `custom:${tool.name}`,
                  )}
                  onCheckedChange={() => toggle(tool.name)}
                />
                <span className="min-w-0">
                  <span className="flex items-center gap-2">
                    <span className="font-mono text-xs font-medium">
                      {tool.name}
                    </span>
                    <Badge variant="outline">{tool.kind}</Badge>
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {tool.description}
                  </span>
                </span>
              </span>
              <span className="flex items-center gap-1">
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={() => {
                    setEditing(tool);
                    setOpen(true);
                  }}
                  aria-label={`Edit ${tool.name}`}
                >
                  <Pencil className="size-4" />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={() => remove.mutate(tool.tool_id)}
                  aria-label={`Delete ${tool.name}`}
                >
                  <Trash2 className="size-4" />
                </Button>
              </span>
            </label>
          ))}
        </div>
      )}

      {open && (
        <CustomToolEditorDialog
          open={open}
          onOpenChange={(v) => {
            setOpen(v);
            if (!v) setEditing(null);
          }}
          initial={editing}
          submitting={save.isPending}
          onSubmit={(d) => save.mutate(d)}
        />
      )}
    </section>
  );
}

function SkillsConfig({
  draft,
  set,
}: {
  draft: AgentCreateInput;
  set: <K extends keyof AgentCreateInput>(
    key: K,
    value: AgentCreateInput[K],
  ) => void;
}) {
  const skillsQuery = useQuery({
    queryKey: ["skills"],
    queryFn: () => skillsApi.list(),
  });
  // Platform skills written for the Console assistant (SQL authoring,
  // administration) are not offered to Studio agents; the backend ignores
  // them for agents too.
  const skills = (skillsQuery.data?.skills ?? []).filter(
    (skill) => skill.source !== "builtin" || skill.for_agents !== false,
  );

  // A skill is either on, loaded only when a question needs it (discoverable),
  // or off. Turning one on or off also clears an older "load every turn"
  // (default) choice for it.
  const toggle = (name: string, on: boolean) => {
    const defaults = (draft.default_skills ?? []).filter((item) => item !== name);
    const discoverable = (draft.discoverable_skills ?? []).filter(
      (item) => item !== name,
    );
    set("default_skills", defaults);
    set("discoverable_skills", on ? [...discoverable, name] : discoverable);
  };

  return (
    <div className="max-w-3xl space-y-3">
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-medium">Skills</p>
          <p className="text-xs text-muted-foreground">
            A skill that is on loads only when a question needs it.
          </p>
        </div>
        <Button asChild size="sm" variant="ghost">
          <Link to="/agents/skills">Manage in Skill Registry</Link>
        </Button>
      </div>
      {skillsQuery.isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : skills.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          No skills yet. Add one in the Skill Registry.
        </p>
      ) : (
        <div className="divide-y rounded-xl border">
          {skills.map((skill) => {
            // An agent with ML tools always has the ML playbook on demand
            // (agents.service), so its switch stays on.
            const automatic =
              skill.name === "native-ml" &&
              (draft.default_tools ?? []).includes("ml_execute");
            const on =
              automatic ||
              (draft.default_skills ?? []).includes(skill.name) ||
              (draft.discoverable_skills ?? []).includes(skill.name);
            const id = `skill-${skill.skill_id}`;
            return (
              <div
                key={skill.skill_id}
                className="flex items-start justify-between gap-4 px-4 py-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <label htmlFor={id} className="font-mono text-xs font-medium">
                      {skill.name}
                    </label>
                    <Badge variant="outline">
                      {skill.source === "builtin" ? "Platform" : "User"}
                    </Badge>
                  </div>
                  {skill.description ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {skill.description}
                    </p>
                  ) : null}
                  {automatic ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Always on for this agent because it uses ML.
                    </p>
                  ) : null}
                </div>
                <Switch
                  id={id}
                  className="mt-0.5 shrink-0"
                  checked={on}
                  disabled={automatic}
                  onCheckedChange={(checked) => toggle(skill.name, checked)}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function McpConfig() {
  const serversQuery = useQuery({
    queryKey: ["mcp-servers"],
    queryFn: () => mcpApi.list(),
  });
  const servers = serversQuery.data?.servers ?? [];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          MCP servers you have connected. Tools they expose appear under Tools.
        </p>
        <Button asChild size="sm" variant="ghost">
          <Link to="/agents/tools">Manage MCP servers</Link>
        </Button>
      </div>
      {serversQuery.isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : servers.length === 0 ? (
        <div className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
          No MCP servers connected.
        </div>
      ) : (
        <div className="divide-y rounded-xl border">
          {servers.map((server) => (
            <div
              key={server.server_id}
              className="flex items-center justify-between px-4 py-3"
            >
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">{server.name}</span>
                <Badge variant="outline">{server.transport}</Badge>
              </div>
              {server.last_status ? (
                <StateBadge status={server.last_status} />
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
