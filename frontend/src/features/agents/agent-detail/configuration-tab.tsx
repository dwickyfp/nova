import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { InstructionsConfig } from "./configuration-instructions";
import { AgentEvaluations } from "./configuration-evaluations";
import { AgentUsage } from "./configuration-usage";
import { AgentDataConfig } from "./configuration-data";
import { AgentToolsConfig } from "./configuration-tools";
import { agentVersionsApi } from "../api";
import { toAgentDraft } from "./agent-draft";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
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
import {
  skillsApi,
  type AgentCreateInput,
  type Agent,
} from "@/features/agents/api";

type SetDraft = <K extends keyof AgentCreateInput>(key: K, value: AgentCreateInput[K]) => void;

/** Configuration's own sections, in frame 11's order. */
export type ConfigSection = "instructions" | "data" | "tools" | "evaluations" | "usage";

/**
 * The agent's unsaved edits. The page holds this so the header's Save changes
 * and Test agent act on the same draft the sections edit.
 */
export function useAgentDraft(
  agent: Agent,
  {
    onSaved,
    onDraftSaved,
    onDirtyChange,
  }: {
    onSaved: () => void;
    onDraftSaved?: (versionId: string) => void;
    onDirtyChange?: (dirty: boolean) => void;
  },
) {
  const [draft, setDraft] = useState<AgentCreateInput>(() => toAgentDraft(agent));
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
    mutationFn: (body: AgentCreateInput) => agentVersionsApi.save(base.current, body),
    onSuccess: (version) => {
      onDirtyChange?.(false);
      dirty.current = false;
      setIsDirty(false);
      toast.success("Draft saved. Review the changes before publishing.");
      if (onDraftSaved) onDraftSaved(version.version_id); else onSaved();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const set = useCallback(<K extends keyof AgentCreateInput>(key: K, value: AgentCreateInput[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value })), []);

  return { draft, set, isDirty, save: () => save.mutate(draft), saving: save.isPending };
}

export type AgentDraftEditor = ReturnType<typeof useAgentDraft>;

function TabCount({ value }: { value: number }) {
  return <span className="type-caption text-muted-foreground tabular-nums">{value}</span>;
}

/**
 * Agent Configuration (frame 11): a second tab row under the product tabs,
 * Instructions, Data, Tools, Evaluations and Usage. Every section edits the
 * same agent record. The page puts the Preview beside Instructions.
 */
export function AgentConfigurationTab({
  agent,
  editor,
  section,
  onSection,
}: {
  agent: Agent;
  editor: AgentDraftEditor;
  section: ConfigSection;
  onSection: (section: ConfigSection) => void;
}) {
  const { draft, set } = editor;
  const dataCount = (draft.semantic_view_ids ?? []).length
    + (draft.resource_bindings?.search_indexes ?? []).length
    + (draft.resource_bindings?.tables ?? []).length;
  const toolCount = (draft.default_tools ?? []).length;

  return (
    <div className="flex min-h-0 flex-1">
      <Tabs
        value={section}
        onValueChange={(value) => onSection(value as ConfigSection)}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-0"
      >
        <TabsList className="h-8 w-full max-w-full shrink-0 justify-start gap-[18px] overflow-x-auto px-5 [scrollbar-width:none] [&>[role=tab]]:flex-none">
          <TabsTrigger value="instructions">Instructions</TabsTrigger>
          <TabsTrigger value="data">Data <TabCount value={dataCount} /></TabsTrigger>
          <TabsTrigger value="tools">Tools <TabCount value={toolCount} /></TabsTrigger>
          <TabsTrigger value="evaluations">Evaluations</TabsTrigger>
          <TabsTrigger value="usage">Usage</TabsTrigger>
        </TabsList>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-6">
          <TabsContent value="instructions" className="flex flex-col gap-4">
            <InstructionsConfig draft={draft} set={set} />
            <DetailsConfig draft={draft} set={set} />
            <SkillsConfig draft={draft} set={set} />
          </TabsContent>

          <TabsContent value="data" className="flex flex-col gap-6">
            <AgentDataConfig agentId={agent.agent_id} draft={draft} set={set} />
          </TabsContent>

          <TabsContent value="tools" className="flex flex-col gap-6">
            <AgentToolsConfig draft={draft} set={set} />
          </TabsContent>

          <TabsContent value="evaluations">
            <AgentEvaluations agentId={agent.agent_id} />
          </TabsContent>

          <TabsContent value="usage">
            <AgentUsage agentId={agent.agent_id} agentName={agent.name} />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}

/** Name, description, analysis depth and the orchestration notes. */
function DetailsConfig({ draft, set }: { draft: AgentCreateInput; set: SetDraft }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Details</CardTitle>
        <CardDescription>What people see when they pick this agent, and how far it digs.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="c-name" className="type-caption text-ink-secondary">Display name</Label>
          <Input id="c-name" value={draft.name ?? ""} onChange={(e) => set("name", e.target.value)}
            placeholder="What people see in the agent picker" />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="c-profile" className="type-caption text-ink-secondary">Analysis depth</Label>
          <Select value={draft.budget_profile ?? "analyst"}
            onValueChange={(value) => set("budget_profile", value as "fast" | "analyst")}>
            <SelectTrigger id="c-profile" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="analyst">Analyst: break down, compute, chart</SelectItem>
              <SelectItem value="fast">Fast: one query, then answer</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <Label htmlFor="c-desc" className="type-caption text-ink-secondary">Description</Label>
          <Input id="c-desc" value={draft.description ?? ""} onChange={(e) => set("description", e.target.value)}
            placeholder="One line on what this agent is for" />
        </div>
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <Label htmlFor="c-orch" className="type-caption text-ink-secondary">How it works through a question</Label>
          <Textarea id="c-orch" value={draft.instructions_orchestration ?? ""}
            onChange={(e) => set("instructions_orchestration", e.target.value)}
            placeholder="How the agent breaks a question down and chooses its tools."
            className="min-h-24 px-3 py-2.5" />
        </div>
      </CardContent>
    </Card>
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

