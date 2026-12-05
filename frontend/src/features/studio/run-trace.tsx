/**
 * L4 / L5 / L9 run trace: what the agent did for one answer, drawn as the
 * designed "Thinking" block and tool cards (generator `studio_chat.mjs`:
 * `thought`, `tool`, `toolGroup`).
 *
 * - While the run works, the reasoning streams in a "Thinking" block and every
 *   tool call is its own card; the running card shows its statement and
 *   progress, and can stop the run.
 * - A finished run folds to "Thought for N s" and one "Ran 2 queries" group
 *   card. A run with a failed, denied or cancelled call keeps its cards apart,
 *   with the failed ones open, so the reader sees what went wrong (L9).
 *
 * Every row is a recorded event. Times are shown only when they were measured:
 * either while this view watched the step, or as the duration the server sent
 * with the call's terminal status.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Book,
  ChartLine,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleDashed,
  CircleStop,
  CircleX,
  FilePen,
  FilePlus,
  FileSpreadsheet,
  FileText,
  Layers,
  Lightbulb,
  LoaderCircle,
  Search,
  ShieldQuestion,
  Sigma,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { highlightExplorerSql as highlightSql } from "@/features/database-explorer/sql-highlighter";
import { describeTool } from "./studio-transcript";
import { isSqlPreview } from "./tool-preview";
import { isFailedStatus, isLiveStatus, isStoppedStatus, REVEAL_STEP_EVENT } from "./rail-model";
import type { RailStep } from "./thought-turn";

// ── Words ──────────────────────────────────────────────────────

/** "0.4 s", "6 s", "1 min 12 s": the design's spaced units. */
export function formatSeconds(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10) {
    const fixed = seconds.toFixed(1);
    return `${fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed} s`;
  }
  if (seconds <= 60) return `${Math.round(seconds)} s`;
  const whole = Math.round(seconds);
  const rest = whole % 60;
  return rest ? `${Math.floor(whole / 60)} min ${rest} s` : `${Math.floor(whole / 60)} min`;
}

type ToolKind = "query" | "skill" | "chart" | "search" | "calc" | "file" | "read" | "propose" | "make" | "other";

const KIND_OF: Record<string, ToolKind> = {
  query_execute: "query",
  semantic_query: "query",
  semantic_view_query: "query",
  native_dataset_query: "query",
  dataviz_query: "query",
  load_skill: "skill",
  data_to_chart: "chart",
  semantic_search: "search",
  compute_metrics: "calc",
  read_attachment: "file",
  studio_artifact_read: "read",
  studio_artifact_propose: "propose",
  studio_artifact_create: "make",
};

const KIND_TITLE: Record<Exclude<ToolKind, "other">, string> = {
  query: "Query data",
  skill: "Load skill",
  chart: "Draw a chart",
  search: "Search data",
  calc: "Calculate",
  file: "Read file",
  read: "Read the artifact",
  propose: "Propose changes",
  make: "Make an artifact",
};

const KIND_ICON: Record<ToolKind, LucideIcon> = {
  query: Terminal,
  skill: Book,
  chart: ChartLine,
  search: Search,
  calc: Sigma,
  file: FileSpreadsheet,
  read: FileText,
  propose: FilePen,
  make: FilePlus,
  other: Wrench,
};

function kindOf(step: RailStep): ToolKind {
  if (step.kind === "consent") return "other";
  return KIND_OF[step.label] ?? "other";
}

/** The card's title: an imperative name of the tool, never its identifier. */
export function toolTitle(step: RailStep): string {
  if (step.kind === "consent") return "Approval";
  const kind = kindOf(step);
  if (kind !== "other") return KIND_TITLE[kind];
  if (step.displayName) return step.displayName;
  return describeTool(step.label, step.skillName, step.displayName);
}

/** Where a statement reads from: a semantic view or the first table it names. */
function sourceOf(sql: string): string | undefined {
  const view = /SEMANTIC_VIEW\s*\(\s*([\w.`"]+)/i.exec(sql);
  if (view) return view[1].replace(/[`"]/g, "");
  const table = /\bFROM\s+([\w.`"]+)/i.exec(sql);
  return table ? table[1].replace(/[`"]/g, "") : undefined;
}

/** The muted words after the title: the skill, the source and role, or the chart. */
export function toolTarget(step: RailStep, role?: string | null): string | undefined {
  const kind = kindOf(step);
  if (kind === "skill") return step.skillName;
  const preview = step.preview?.trim();
  if (preview && isSqlPreview(preview)) {
    const source = sourceOf(preview);
    if (!source) return role ? `as ${role}` : undefined;
    return role ? `${source} · as ${role}` : source;
  }
  if (preview) return preview.split("\n")[0];
  return undefined;
}

/** "Loaded retail-refunds, ran 3 queries": the folded group's summary. */
export function groupSummary(tools: RailStep[]): string {
  const skills = tools.filter((step) => kindOf(step) === "skill");
  const count = (kind: ToolKind) => tools.filter((step) => kindOf(step) === kind).length;
  const parts: string[] = [];
  if (skills.length) {
    const names = skills.map((step) => step.skillName).filter(Boolean) as string[];
    parts.push(names.length === skills.length && names.length <= 2 ? `loaded ${names.join(" and ")}` : `loaded ${plural(skills.length, "skill")}`);
  }
  const queries = count("query");
  if (queries) parts.push(`ran ${plural(queries, "query", "queries")}`);
  const searches = count("search");
  if (searches) parts.push(`searched ${searches === 1 ? "once" : `${searches} times`}`);
  const charts = count("chart");
  if (charts) parts.push(`drew ${plural(charts, "chart")}`);
  const files = count("file");
  if (files) parts.push(`read ${plural(files, "file")}`);
  if (count("read")) parts.push("read the artifact");
  if (count("propose")) parts.push("proposed changes");
  const made = count("make");
  if (made) parts.push(`made ${made === 1 ? "an artifact" : `${made} artifacts`}`);
  const other = count("calc") + count("other");
  if (other) parts.push(`used ${plural(other, "tool")}`);
  const text = parts.join(", ") || "worked through the request";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The reasoning lines: the model's own summary split into sentences, then Nova's phase lines. */
export function thoughtLines(steps: RailStep[]): string[] {
  const lines: string[] = [];
  for (const step of steps) {
    if (step.kind !== "thinking" && step.kind !== "note") continue;
    const text = (step.label === "model" ? step.body ?? "" : step.text)
      .replace(/\*\*|__|`/g, "")
      .replace(/^\s*(#+|>)\s*/gm, "")
      .trim();
    if (!text) continue;
    for (const line of text.split(/\n+/)) {
      const clean = line.replace(/\s+/g, " ").trim();
      if (clean && lines[lines.length - 1] !== clean) lines.push(clean);
    }
  }
  return lines;
}

// ── Time ───────────────────────────────────────────────────────

/** Milliseconds this view has watched something live; undefined when it never did. */
function useWatched(live: boolean): number | undefined {
  const [start, setStart] = useState<number | null>(() => (live ? performance.now() : null));
  const [end, setEnd] = useState<number | null>(null);
  const [now, setNow] = useState(() => performance.now());
  if (live && start === null) setStart(performance.now());
  if (!live && start !== null && end === null) setEnd(performance.now());
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(performance.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  if (start === null) return undefined;
  return (end ?? Math.max(now, start)) - start;
}

/** The agent head's meta ("Working · 14 s", "Answered in 38 s") and the run's length. */
export function useRunMeta(
  state: "streaming" | "done" | "cancelled" | "error",
  waiting: boolean,
  /** The stored run's recorded length, for a turn read back from history. */
  recordedMs?: number,
): { label?: string; ms?: number } {
  const watched = useWatched(state === "streaming");
  const ms = watched ?? recordedMs;
  const time = ms !== undefined && ms >= 1000 ? formatSeconds(ms) : undefined;
  if (waiting) return { label: "Needs your answer", ms };
  if (state === "streaming") return { label: time ? `Working · ${time}` : "Working", ms };
  if (state === "cancelled") return { label: "Stopped", ms };
  if (state === "error") return { label: "Did not finish", ms };
  return { label: time ? `Answered in ${time}` : undefined, ms };
}

// ── Thinking ───────────────────────────────────────────────────

function Thought({ lines, live, recordedMs }: { lines: string[]; live: boolean; recordedMs?: number }) {
  const [open, setOpen] = useState(live);
  const [wasLive, setWasLive] = useState(live);
  if (wasLive !== live) {
    setWasLive(live);
    setOpen(live);
  }
  const ms = useWatched(live) ?? recordedMs;
  // The design counts thinking in whole seconds ("Thought for 4 s"); tool times keep tenths.
  const time = ms !== undefined && ms >= 1000 ? formatSeconds(Math.round(ms / 1000) * 1000) : undefined;
  if (!lines.length && !live) return null;
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <div className="nova-chat-item flex flex-col gap-2" data-testid="run-thought">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        disabled={!lines.length}
        className="flex h-[22px] w-fit items-center gap-1.5 rounded-sm text-start focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {live ? (
          <>
            <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-lake motion-reduce:animate-none" />
            <span className="type-body-medium text-foreground">Thinking</span>
            {time ? <span className="type-caption tabular-nums text-muted-foreground">{time}</span> : null}
          </>
        ) : (
          <>
            <Lightbulb aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="type-body text-ink-secondary">{time ? `Thought for ${time}` : "Thought"}</span>
          </>
        )}
        {lines.length ? <Chevron aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" /> : null}
      </button>
      {open && lines.length ? (
        <div
          aria-live={live ? "polite" : undefined}
          className={cn("flex flex-col gap-1.5 border-s-2 ps-2.5", live ? "border-lake" : "border-border")}
        >
          {lines.map((line, index) => {
            const last = index === lines.length - 1;
            const fade = live && index === 0 && lines.length > 2;
            return (
              <p key={`${index}-${line.slice(0, 24)}`} className={cn("type-caption", fade ? "text-disabled" : "text-ink-secondary")}>
                {line}
                {last && live ? (
                  <span aria-hidden="true" className="ms-0.5 inline-block h-3 w-1.5 translate-y-0.5 rounded-[1px] bg-lake motion-safe:animate-pulse" />
                ) : null}
              </p>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

// ── Tool cards ─────────────────────────────────────────────────

type Mark = { icon: LucideIcon; tone: string; label: string; spin?: boolean };

function markOf(step: RailStep): Mark {
  if (step.status === "pending" && step.kind !== "consent") return { icon: CircleDashed, tone: "text-disabled", label: "Queued" };
  if (isLiveStatus(step.status)) return { icon: LoaderCircle, tone: "text-lake", label: "Running", spin: true };
  if (isStoppedStatus(step.status)) return { icon: CircleStop, tone: "text-muted-foreground", label: "Cancelled" };
  if (isFailedStatus(step.status)) return { icon: CircleX, tone: "text-status-danger", label: "Failed" };
  return { icon: CircleCheck, tone: "text-status-success", label: "Done" };
}

function StatusBadge({ tone, children }: { tone: "warning" | "neutral"; children: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 type-caption",
        tone === "warning" ? "bg-status-warning-bg text-status-warning" : "bg-status-neutral-bg text-status-neutral",
      )}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}

function Section({ label, meta }: { label: string; meta?: string }) {
  return (
    <div className="flex h-6 items-center gap-1.5 border-t border-border px-2.5">
      <span className="flex-1 type-caption-medium text-muted-foreground">{label}</span>
      {meta ? <span className="type-caption tabular-nums text-muted-foreground">{meta}</span> : null}
    </div>
  );
}

/** The statement as it ran; a one-line statement is broken before its clauses so it reads in a card. */
function SqlBlock({ sql }: { sql: string }) {
  const formatted = useMemo(
    () => (sql.includes("\n") ? sql : sql.replace(/(?<!\))\s+(FROM|WHERE|GROUP BY|ORDER BY|LIMIT|METRICS|DIMENSIONS|JOIN|LEFT JOIN)\b/g, (_, word: string) => `\n${["METRICS", "DIMENSIONS"].includes(word) ? "  " : ""}${word}`)),
    [sql],
  );
  const highlighted = useMemo(() => highlightSql(formatted), [formatted]);
  return (
    <pre className="sql-code-block hljs max-h-48 overflow-auto bg-subtle px-3 py-1.5 type-mono text-foreground [font-variant-ligatures:none]">
      {highlighted ? (
        // highlight.js emits only token spans, so the markup is inert.
        <code dangerouslySetInnerHTML={{ __html: highlighted }} />
      ) : (
        <code>{formatted}</code>
      )}
    </pre>
  );
}

function measured(step: RailStep, watched: number | undefined): string | undefined {
  const ms = step.durationMs ?? watched;
  return ms !== undefined && ms >= 100 ? formatSeconds(ms) : undefined;
}

export function ToolCard({
  step,
  role,
  defaultOpen = false,
  onStop,
}: {
  step: RailStep;
  role?: string | null;
  defaultOpen?: boolean;
  /** Stops the run this call belongs to; shown while the call runs. */
  onStop?: () => void;
}) {
  const live = isLiveStatus(step.status) && !(step.status === "pending" && step.kind !== "consent");
  const failed = isFailedStatus(step.status);
  const denied = step.status === "denied";
  const awaiting = step.kind === "consent" && isLiveStatus(step.status);
  const stopped = isStoppedStatus(step.status);
  const sql = step.preview && isSqlPreview(step.preview) ? step.preview : undefined;
  const output = step.detail?.trim() && step.detail.trim() !== step.text.trim() ? step.detail.trim() : undefined;
  const hasBody = Boolean(sql || output || (failed && !denied));
  const [open, setOpen] = useState(defaultOpen || (live && Boolean(sql)) || (failed && !denied));
  const watched = useWatched(live);
  const time = measured(step, watched);
  const mark = markOf(step);
  const Icon = KIND_ICON[kindOf(step)];
  const Chevron = open ? ChevronUp : ChevronDown;
  const target = toolTarget(step, role);
  const progress = live && step.text && kindOf(step) !== "skill" ? step.text : undefined;
  const title = toolTitle(step);

  return (
    <div
      data-step-id={step.id}
      tabIndex={-1}
      data-testid="tool-card"
      className={cn(
        "nova-chat-item overflow-hidden rounded-[10px] border bg-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        awaiting ? "border-status-warning" : failed && !denied ? "border-status-danger" : "border-border",
      )}
    >
      <div className="flex h-[38px] items-center gap-2 ps-2 pe-2.5">
        <span aria-hidden="true" className="flex size-[22px] shrink-0 items-center justify-center rounded-md bg-subtle">
          {step.kind === "consent" ? <ShieldQuestion className="size-3 text-ink-secondary" /> : <Icon className="size-3 text-ink-secondary" />}
        </span>
        <button
          type="button"
          aria-expanded={hasBody ? open : undefined}
          disabled={!hasBody}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-2 self-stretch text-start focus-visible:outline-none"
        >
          <span className={cn("shrink-0 type-body-medium", stopped || denied ? "text-muted-foreground" : "text-foreground")}>{title}</span>
          {target ? <span className="min-w-0 truncate type-caption text-muted-foreground">{target}</span> : null}
        </button>
        {awaiting ? (
          <StatusBadge tone="warning">Awaiting approval</StatusBadge>
        ) : denied ? (
          <StatusBadge tone="neutral">Denied</StatusBadge>
        ) : (
          <span className="flex shrink-0 items-center gap-2" aria-label={`${mark.label}${time ? `, ${time}` : ""}`}>
            <mark.icon aria-hidden="true" className={cn("size-[13px]", mark.tone, mark.spin && "animate-spin motion-reduce:animate-none")} />
            <span aria-hidden="true" className="type-caption tabular-nums text-muted-foreground">{time ?? mark.label}</span>
          </span>
        )}
        {live && onStop ? (
          <button
            type="button"
            aria-label="Stop the run"
            title="Stop the run"
            onClick={onStop}
            className="flex size-[22px] shrink-0 items-center justify-center rounded-md border border-border hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <span aria-hidden="true" className="size-2 rounded-[2px] bg-ink-secondary" />
          </button>
        ) : null}
        {hasBody ? (
          <button
            type="button"
            aria-label={open ? `Hide ${title} details` : `Show ${title} details`}
            onClick={() => setOpen((value) => !value)}
            className="flex size-4 shrink-0 items-center justify-center rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <Chevron aria-hidden="true" className="size-3 text-muted-foreground" />
          </button>
        ) : null}
      </div>
      {progress ? (
        <div className="flex flex-col gap-1.5 pe-2.5 pb-2.5 ps-[38px]">
          <div className="h-1 overflow-hidden rounded-sm bg-muted" role="progressbar" aria-label={progress}>
            <div className="h-full w-2/5 rounded-sm bg-lake motion-safe:animate-pulse" />
          </div>
          <p className="type-caption text-muted-foreground">{progress}</p>
        </div>
      ) : null}
      {open && sql ? (
        <>
          <Section label="Input" meta="SQL" />
          <SqlBlock sql={sql} />
        </>
      ) : null}
      {open && output && !failed ? (
        <>
          <Section label="Output" />
          <p className="px-2.5 pb-2 type-caption whitespace-pre-wrap text-ink-secondary">{output}</p>
        </>
      ) : null}
      {open && failed && !denied ? (
        <div className="flex flex-col gap-1 border-t border-border bg-status-danger-bg px-2.5 py-2">
          <p className="type-caption text-status-danger">{step.reason ?? step.text}</p>
          {output ? <p className="type-caption text-ink-secondary">{output}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

/** A finished run's calls, folded into one card ("Ran 2 queries · 4.8 s"). */
function ToolGroup({ tools, role }: { tools: RailStep[]; role?: string | null }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const total = tools.reduce((sum, step) => sum + (step.durationMs ?? 0), 0);
  const time = tools.every((step) => step.durationMs !== undefined) && total >= 100 ? formatSeconds(total) : undefined;
  const Chevron = open ? ChevronUp : ChevronDown;

  // A source chip under the answer asks for one of these calls.
  useEffect(() => {
    const onReveal = (event: Event) => {
      const stepId = (event as CustomEvent<{ stepId?: string }>).detail?.stepId;
      if (!stepId || !tools.some((step) => step.id === stepId)) return;
      setOpen(true);
      setActive(stepId);
      window.requestAnimationFrame(() => {
        const row = document.querySelector<HTMLElement>(`[data-step-id="${CSS.escape(stepId)}"]`);
        row?.scrollIntoView({ block: "center", behavior: "smooth" });
        row?.focus({ preventScroll: true });
      });
    };
    window.addEventListener(REVEAL_STEP_EVENT, onReveal);
    return () => window.removeEventListener(REVEAL_STEP_EVENT, onReveal);
  }, [tools]);

  return (
    <div className="nova-chat-item overflow-hidden rounded-[10px] border border-border bg-surface">
      <button
        type="button"
        data-testid="process-rail-toggle"
        data-state={open ? "open" : "closed"}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex h-[34px] w-full items-center gap-2 px-2.5 text-start transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
      >
        <Layers aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate type-body-medium text-foreground">{groupSummary(tools)}</span>
        <CircleCheck aria-hidden="true" className="size-[13px] shrink-0 text-status-success" />
        {time ? <span className="shrink-0 type-caption tabular-nums text-muted-foreground">{time}</span> : null}
        <Chevron aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
      </button>
      {open ? (
        <ul aria-label="Run steps">
          {tools.map((step) => {
            const Icon = KIND_ICON[kindOf(step)];
            const mark = markOf(step);
            const sql = step.preview && isSqlPreview(step.preview) ? step.preview : undefined;
            const output = step.detail?.trim() && step.detail.trim() !== step.text.trim() ? step.detail.trim() : undefined;
            const opens = Boolean(sql || output);
            const expanded = active === step.id;
            return (
              <li key={step.id} data-step-id={step.id} tabIndex={-1} className="border-t border-divider focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                <button
                  type="button"
                  disabled={!opens}
                  aria-expanded={opens ? expanded : undefined}
                  onClick={() => setActive(expanded ? null : step.id)}
                  className="flex h-[30px] w-full items-center gap-2 ps-3 pe-2.5 text-start hover:enabled:bg-subtle focus-visible:outline-none"
                >
                  <Icon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                  <span className="shrink-0 type-caption-medium text-foreground">{toolTitle(step)}</span>
                  <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground">{toolTarget(step, role)}</span>
                  <mark.icon aria-hidden="true" className={cn("size-3 shrink-0", mark.tone)} />
                  <span className="shrink-0 type-caption tabular-nums text-muted-foreground">{measured(step, undefined) ?? mark.label}</span>
                </button>
                {expanded && sql ? (
                  <>
                    <Section label="Input" meta="SQL" />
                    <SqlBlock sql={sql} />
                  </>
                ) : null}
                {expanded && output ? (
                  <>
                    <Section label="Output" />
                    <p className="px-2.5 pb-2 type-caption whitespace-pre-wrap text-ink-secondary">{output}</p>
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

// ── The trace ──────────────────────────────────────────────────

export function RunTrace({
  steps,
  running,
  stopped = false,
  role,
  onStop,
  thoughtMs,
  waiting = false,
}: {
  steps: RailStep[];
  running: boolean;
  /** The run is paused on a question to the person (L8): its finished work folds as a settled run's. */
  waiting?: boolean;
  stopped?: boolean;
  role?: string | null;
  onStop?: () => void;
  /** Recorded reasoning time of a stored run. */
  thoughtMs?: number;
}) {
  const lines = useMemo(() => thoughtLines(steps), [steps]);
  const thinking = steps.filter((step) => step.kind === "thinking");
  const recordedThought = thoughtMs ?? (thinking.length && thinking.every((step) => step.durationMs !== undefined)
    ? thinking.reduce((sum, step) => sum + (step.durationMs ?? 0), 0)
    : undefined);
  const tools = useMemo(() => steps.filter((step) => step.kind === "tool" || step.kind === "consent"), [steps]);
  const working = running && !waiting;
  const thinkingLive = working && steps.some((step) => step.kind === "thinking" && isLiveStatus(step.status))
    || (working && !tools.some((step) => isLiveStatus(step.status)) && !tools.length);
  const settled = !working && !stopped && tools.length > 0 && tools.every((step) => step.status === "done" || step.status === "approved");
  if (!lines.length && !tools.length && !running) return null;
  return (
    <div className="flex flex-col gap-3" data-running={running || undefined}>
      <Thought lines={lines} live={thinkingLive} recordedMs={recordedThought} />
      {settled ? (
        <ToolGroup tools={tools} role={role} />
      ) : (
        tools.map((step) => (
          <ToolCard key={step.id} step={step} role={role} onStop={working ? onStop : undefined} />
        ))
      )}
    </div>
  );
}
