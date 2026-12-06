import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, FileSpreadsheet, FileText, Loader2, Play, RefreshCcw, TriangleAlert, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { agentsApi, skillsApi, streamAgentTurn, type SkillFileUpload } from "@/features/agents/api";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { pickDefaultAgent } from "./default-agent";
import { MAX_SKILL_BYTES, SKILL_FILE_TYPES } from "./skill-document";

/**
 * Upload a skill (C2): a page beside a 400 px "Verify your skill" panel. The
 * page reads one SKILL.md, shows its name and description as fields and its
 * instructions in an editor; the panel shows the service's checks and saves.
 */

type Check = { id: string; status: "ok" | "warn" | "fail"; title: string; detail: string };
type Verified = { name: string; description: string; checks: Check[] };

export type SkillDraft = ReturnType<typeof useSkillDraft>;

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/;

/** Splits SKILL.md into its name, description, other frontmatter lines and instructions. */
export function splitSkill(document: string) {
  const match = FRONTMATTER.exec(document);
  if (!match) return { name: "", description: "", rest: [] as string[], body: document };
  const rest: string[] = [];
  let name = "";
  let description = "";
  let current: "name" | "description" | null = null;
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^(name|description):\s*(.*)$/.exec(line);
    if (field) {
      current = field[1] as "name" | "description";
      const value = unquote(field[2].trim());
      if (current === "name") name = value;
      else description = value === ">" || value === "|" || value === ">-" ? "" : value;
      continue;
    }
    if (current && /^\s+\S/.test(line)) {
      // A folded value continues on indented lines.
      if (current === "description") description = `${description} ${line.trim()}`.trim();
      continue;
    }
    current = null;
    rest.push(line);
  }
  return { name, description, rest, body: match[2].replace(/^\r?\n/, "") };
}

function unquote(value: string): string {
  if (/^".*"$/.test(value)) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

/** Rebuilds SKILL.md from the fields, keeping any other frontmatter keys. */
export function joinSkill(name: string, description: string, rest: string[], body: string): string {
  const head = [`name: ${name}`, `description: ${JSON.stringify(description)}`, ...rest.filter((line) => line.trim())];
  return `---\n${head.join("\n")}\n---\n\n${body}`;
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A reference file as the page shows it: what is sent, plus its size and CSV rows. */
type Reference = SkillFileUpload & { size: number; rows: number | null };

function extension(name: string): string {
  return name.toLowerCase().split(".").pop() ?? "";
}

async function readText(file: File): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
}

export function useSkillDraft() {
  const [file, setFile] = useState<{ name: string; size: number } | null>(null);
  const [references, setReferences] = useState<Reference[]>([]);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [rest, setRest] = useState<string[]>([]);
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const document = file ? joinSkill(name.trim(), description.trim(), rest, body) : "";
  const files: SkillFileUpload[] = references.map(({ name, media_type, content }) => ({ name, media_type, content }));
  const verify = useMutation({
    mutationFn: (request: { document: string; files: SkillFileUpload[] }) =>
      api.post<Verified>("/agents/studio/skills/verify", request),
  });
  const reset = () => {
    setFile(null);
    setReferences([]);
    setName("");
    setDescription("");
    setRest([]);
    setBody("");
    setError(null);
    verify.reset();
  };
  async function select(chosen: FileList | null) {
    if (reading || !chosen?.length) return;
    setError(null);
    const all = Array.from(chosen);
    const skills = all.filter((item) => item.name.toLowerCase() === "skill.md");
    const others = all.filter((item) => item.name.toLowerCase() !== "skill.md");
    if (skills.length > 1 || (!skills.length && !file)) {
      setError("Choose one SKILL.md, plus any files it refers to.");
      return;
    }
    const unknown = others.find((item) => !SKILL_FILE_TYPES[extension(item.name)]);
    if (unknown) {
      setError(`${unknown.name} is not a text file a skill can keep. Use CSV, TSV, Markdown, text, JSON or YAML.`);
      return;
    }
    const kept = references.filter((item) => !others.some((other) => other.name === item.name));
    const skillSize = skills[0]?.size ?? new TextEncoder().encode(document).length;
    const total = skillSize + kept.reduce((sum, item) => sum + item.size, 0) + others.reduce((sum, item) => sum + item.size, 0);
    if (total > MAX_SKILL_BYTES) {
      setError("SKILL.md and its files must be 5 MB or smaller together.");
      return;
    }
    setReading(true);
    try {
      const added: Reference[] = [];
      for (const item of others) {
        const content = await readText(item);
        const media_type = SKILL_FILE_TYPES[extension(item.name)];
        const lines = content.split(/\r?\n/).filter((line) => line.trim()).length;
        added.push({
          name: item.name,
          media_type,
          content,
          size: item.size,
          rows: media_type === "text/csv" || media_type === "text/tab-separated-values" ? Math.max(lines - 1, 0) : null,
        });
      }
      const nextReferences = [...kept, ...added];
      const nextFiles = nextReferences.map(({ name, media_type, content }) => ({ name, media_type, content }));
      let text = document;
      if (skills.length) {
        text = await readText(skills[0]);
        if (!text.trim()) throw new Error("empty");
        const parts = splitSkill(text);
        setFile({ name: skills[0].name, size: skills[0].size });
        setName(parts.name);
        setDescription(parts.description);
        setRest(parts.rest);
        setBody(parts.body);
        text = joinSkill(parts.name, parts.description, parts.rest, parts.body);
      }
      setReferences(nextReferences);
      verify.mutate({ document: text, files: nextFiles });
    } catch {
      setError("Choose nonempty UTF-8 text files.");
    } finally {
      setReading(false);
    }
  }
  const removeReference = (name: string) => {
    const next = references.filter((item) => item.name !== name);
    setReferences(next);
    if (file) verify.mutate({ document, files: next.map(({ name, media_type, content }) => ({ name, media_type, content })) });
  };
  return {
    file, name, description, body, document, files, references, error, reading, verify,
    setName, setDescription, setBody, select, reset, removeReference,
  };
}

/** The page part: drop zone, the file card, the fields and the SKILL.md editor. */
export function SkillUploadMain({ draft }: { draft: SkillDraft }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-3.5 pb-5 max-lg:flex-none max-lg:overflow-visible">
      <button
        type="button"
        disabled={draft.reading}
        onClick={() => input.current?.click()}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void draft.select(event.dataTransfer.files);
        }}
        className={cn(
          "flex h-[84px] shrink-0 flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-input bg-subtle text-center focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          dragging && "border-lake bg-lake-subtle",
        )}
      >
        <Upload aria-hidden="true" className="size-[18px] text-muted-foreground" />
        <span className="type-body-medium text-foreground">
          {draft.reading ? "Reading file…" : "Click to upload or drop SKILL.md"}
        </span>
        <span className="type-caption text-muted-foreground">
          A Markdown file, plus any files it refers to, up to 5 MB
        </span>
      </button>
      <input
        ref={input}
        type="file"
        multiple
        accept=".md,.csv,.tsv,.txt,.json,.yaml,.yml,text/markdown,text/plain,text/csv"
        aria-label="Upload SKILL.md and its files"
        className="sr-only"
        tabIndex={-1}
        onChange={(event) => {
          void draft.select(event.target.files);
          event.target.value = "";
        }}
      />
      {draft.error ? (
        <p role="alert" className="type-body text-destructive">{draft.error}</p>
      ) : null}
      {draft.file ? (
        <>
          <ul aria-label="Files in this skill" className="flex shrink-0 flex-wrap gap-2">
            <FileChip
              name={draft.file.name}
              meta={`${draft.name || "No name yet"} · ${sizeLabel(draft.file.size)}`}
              tone="lake"
              onRemove={draft.reset}
            />
            {draft.references.map((item) => (
              <FileChip
                key={item.name}
                name={item.name}
                meta={item.rows != null ? `${item.rows.toLocaleString("en")} ${item.rows === 1 ? "row" : "rows"} · reference table` : `${sizeLabel(item.size)} · reference file`}
                tone={item.rows != null ? "green" : "lake"}
                onRemove={() => draft.removeReference(item.name)}
              />
            ))}
          </ul>
          <div className="flex shrink-0 gap-3 max-sm:flex-col">
            <Field id="skill-name" label="Name" value={draft.name} onChange={draft.setName} />
            <Field id="skill-description" label="Description" value={draft.description} onChange={draft.setDescription} />
          </div>
          <SkillBodyEditor value={draft.body} onChange={draft.setBody} />
        </>
      ) : null}
    </div>
  );
}

/** SPEC "File chip": a 44 px card with a tinted tile, the name, a caption and a remove button. */
function FileChip({ name, meta, tone, onRemove }: { name: string; meta: string; tone: "lake" | "green"; onRemove: () => void }) {
  const Icon = tone === "green" ? FileSpreadsheet : FileText;
  return (
    <li className="flex h-11 w-[220px] max-w-full items-center gap-2 rounded-[9px] border border-border bg-surface ps-1.5 pe-1">
      <span
        className={cn(
          "flex size-[30px] shrink-0 items-center justify-center rounded-[7px]",
          tone === "green" ? "bg-tile-green-bg text-tile-green" : "bg-tile-lake-bg text-tile-lake",
        )}
      >
        <Icon aria-hidden="true" className="size-[15px]" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="truncate type-body-medium text-foreground">{name}</span>
        <span className="truncate type-caption text-muted-foreground">{meta}</span>
      </span>
      <Button variant="ghost" size="icon-sm" aria-label={`Remove ${name}`} onClick={onRemove}>
        <X aria-hidden="true" />
      </Button>
    </li>
  );
}

/** SPEC "Field": a Caption label 6 px above a 28 px control. */
function Field({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <label htmlFor={id} className="type-caption text-ink-secondary">{label}</label>
      <input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-7 rounded-md border border-input bg-surface px-2.5 type-body text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
    </div>
  );
}

/** `K.code` in a subtle card: 18 px lines, a 36 px line-number gutter, 16 px gap. */
function SkillBodyEditor({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const lines = value.split("\n");
  return (
    <div className="flex shrink-0 rounded-xl border border-border bg-subtle py-2.5">
      <div aria-hidden="true" className="w-9 shrink-0 select-none text-end type-mono leading-[18px] text-disabled">
        {lines.map((_, index) => (
          <div key={index} className="h-[18px]">{index + 1}</div>
        ))}
      </div>
      <textarea
        aria-label="SKILL.md instructions"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        spellCheck={false}
        rows={Math.max(lines.length, 1)}
        wrap="off"
        className="ms-4 min-w-0 flex-1 resize-none overflow-x-auto overflow-y-hidden bg-transparent pe-4 type-mono leading-[18px] text-foreground outline-none"
      />
    </div>
  );
}

/** The 400 px panel: "Verify your skill" checks, then Cancel and Save skill. */
export function SkillUploadPanel({ draft, onDone }: { draft: SkillDraft; onDone: () => void }) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: () => skillsApi.upload(draft.document, draft.files),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["studio", "capability-skills"] }),
        queryClient.invalidateQueries({ queryKey: ["studio", "skills"] }),
        queryClient.invalidateQueries({ queryKey: ["studio", "capabilities"] }),
        queryClient.invalidateQueries({ queryKey: ["skills"] }),
      ]);
      toast.success("Skill saved");
      draft.reset();
      onDone();
    },
  });
  const { document, verify } = draft;
  // Editing changes what was checked; the panel says so until checks run again.
  const [checked, setChecked] = useState("");
  useEffect(() => {
    if (verify.isSuccess && verify.variables) setChecked(verify.variables.document);
  }, [verify.isSuccess, verify.variables]);
  const stale = Boolean(draft.file) && verify.isSuccess && checked !== document;
  const busy = draft.reading || verify.isPending || save.isPending;
  return (
    <aside aria-label="Verify your skill" className="flex shrink-0 flex-col border-border max-lg:border-t lg:w-[400px] lg:border-s">
      <div className="flex h-[50px] shrink-0 items-center gap-2.5 border-b border-border ps-4 pe-3">
        <h2 className="min-w-0 flex-1 truncate type-body-medium text-foreground">Verify your skill</h2>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Check again"
          disabled={!draft.file || busy}
          onClick={() => verify.mutate({ document, files: draft.files })}
        >
          <RefreshCcw aria-hidden="true" />
        </Button>
      </div>
      <div className="flex flex-col gap-2.5 px-4 py-3" aria-live="polite">
        {!draft.file ? (
          <p className="type-caption text-muted-foreground">Upload a SKILL.md to check it before you save.</p>
        ) : verify.isPending ? (
          <p role="status" className="type-caption text-muted-foreground">Checking your skill…</p>
        ) : verify.isError ? (
          <CheckRow check={{ id: "error", status: "fail", title: "This skill cannot be saved yet", detail: verify.error.message }} />
        ) : (
          verify.data?.checks.map((check) => <CheckRow key={check.id} check={check} />)
        )}
        {stale ? (
          <p className="type-caption text-muted-foreground">You changed the skill. Check again before you save.</p>
        ) : null}
      </div>
      <div className="h-px shrink-0 bg-divider" />
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 px-4 py-3">
        <TryIt draft={draft} disabled={!draft.file || busy || !verify.isSuccess} />
        {save.error ? <p role="alert" className="type-body text-destructive">{save.error.message}</p> : null}
        <span className="flex-1" />
        <div className="flex h-7 items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={save.isPending} onClick={() => { draft.reset(); onDone(); }}>
            Cancel
          </Button>
          <Button size="sm" disabled={!draft.file || busy || stale || !verify.isSuccess} onClick={() => save.mutate()}>
            {save.isPending ? "Saving skill…" : "Save skill"}
          </Button>
        </div>
      </div>
    </aside>
  );
}

function CheckRow({ check }: { check: Check }) {
  return (
    <div className="flex gap-2">
      {check.status === "ok" ? (
        <CircleCheck aria-label="Passed" className="mt-0.5 size-3.5 shrink-0 text-status-success" />
      ) : (
        <TriangleAlert
          aria-label={check.status === "warn" ? "Check" : "Failed"}
          className={cn("mt-0.5 size-3.5 shrink-0", check.status === "warn" ? "text-status-warning" : "text-status-danger")}
        />
      )}
      <div className="flex min-w-0 flex-col">
        <span className="type-body text-foreground">{check.title}</span>
        <span className="type-caption text-muted-foreground">{check.detail}</span>
      </div>
    </div>
  );
}

type Trial = { answer: string; queries: number; seconds: number };

/**
 * C2 "Try it": one question to the reader's usual Studio agent with this
 * unsaved skill joined to the turn. The run is the normal governed turn in a
 * new chat; only the skill stays unsaved.
 */
function TryIt({ draft, disabled }: { draft: SkillDraft; disabled: boolean }) {
  const [question, setQuestion] = useState("");
  const run = useMutation({
    mutationFn: async (text: string): Promise<Trial> => {
      const { agents } = await agentsApi.list();
      const agentId = pickDefaultAgent(agents);
      if (!agentId) throw new Error("Add a Studio agent before you try a skill.");
      const thread = await agentsApi.createThread(agentId, `Try ${draft.name || "a skill"}`);
      const started = performance.now();
      const textParts = new Set<string>();
      const tools = new Map<string, string>();
      let answer = "";
      await streamAgentTurn(agentId, thread.thread_id, text, {
        trialSkill: { document: draft.document, files: draft.files },
        onEvent: (event) => {
          if (event.type === "part.start" && event.part.type === "text") textParts.add(event.partId);
          if (event.type === "part.start" && event.part.type === "tool") tools.set(event.partId, event.part.toolName);
          if (event.type === "part.delta" && textParts.has(event.partId)) {
            answer = event.replace ? event.text : answer + event.text;
          }
        },
      });
      const queries = [...tools.values()].filter((name) => /query|sql/i.test(name)).length;
      return { answer: answer.trim(), queries, seconds: Math.round((performance.now() - started) / 1000) };
    },
  });
  return (
    <section aria-labelledby="try-skill" className="flex flex-col gap-2.5">
      <h3 id="try-skill" className="type-title-section text-foreground">Try it</h3>
      <form
        className="flex h-[30px] items-center gap-1.5 rounded-lg border border-input ps-2.5 pe-1 focus-within:ring-2 focus-within:ring-ring"
        onSubmit={(event) => {
          event.preventDefault();
          if (question.trim() && !disabled && !run.isPending) run.mutate(question.trim());
        }}
      >
        <input
          aria-label="A question to try the skill on"
          placeholder="Ask a question this skill should answer"
          value={question}
          disabled={disabled}
          onChange={(event) => setQuestion(event.target.value)}
          className="min-w-0 flex-1 truncate bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
        />
        <Button type="submit" variant="ghost" size="icon-sm" aria-label="Try the skill" disabled={disabled || !question.trim() || run.isPending}>
          {run.isPending ? <Loader2 aria-hidden="true" className="animate-spin" /> : <Play aria-hidden="true" className="text-lake" />}
        </Button>
      </form>
      {run.isError ? <p role="alert" className="type-caption text-destructive">{run.error.message}</p> : null}
      {run.data ? (
        <div role="status" className="flex flex-col gap-1.5 rounded-[10px] bg-subtle px-3 py-2.5">
          <p className="flex items-center gap-1.5 type-caption text-ink-secondary">
            <CircleCheck aria-hidden="true" className="size-[13px] text-status-success" />
            Skill used · {run.data.queries} {run.data.queries === 1 ? "query" : "queries"} · {run.data.seconds} s
          </p>
          <p className="type-body text-foreground">{run.data.answer || "The agent gave no answer."}</p>
        </div>
      ) : null}
    </section>
  );
}
