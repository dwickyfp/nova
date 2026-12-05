import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, FileText, RefreshCcw, TriangleAlert, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { skillsApi } from "@/features/agents/api";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { MAX_SKILL_BYTES } from "./skill-document";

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

export function useSkillDraft() {
  const [file, setFile] = useState<{ name: string; size: number } | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [rest, setRest] = useState<string[]>([]);
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const document = file ? joinSkill(name.trim(), description.trim(), rest, body) : "";
  const verify = useMutation({
    mutationFn: (text: string) => api.post<Verified>("/agents/studio/skills/verify", { document: text }),
  });
  const reset = () => {
    setFile(null);
    setName("");
    setDescription("");
    setRest([]);
    setBody("");
    setError(null);
    verify.reset();
  };
  async function select(files: FileList | null) {
    if (reading || !files?.length) return;
    setError(null);
    const selected = files[0];
    if (files.length !== 1 || selected.name.toLowerCase() !== "skill.md") {
      setError("Choose one file named SKILL.md.");
      return;
    }
    if (selected.size > MAX_SKILL_BYTES) {
      setError("SKILL.md must be 25 MB or smaller.");
      return;
    }
    setReading(true);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await selected.arrayBuffer());
      if (!text.trim()) throw new Error("empty");
      const parts = splitSkill(text);
      setFile({ name: selected.name, size: selected.size });
      setName(parts.name);
      setDescription(parts.description);
      setRest(parts.rest);
      setBody(parts.body);
      verify.mutate(joinSkill(parts.name, parts.description, parts.rest, parts.body));
    } catch {
      setError("Choose a nonempty UTF-8 Markdown file.");
    } finally {
      setReading(false);
    }
  }
  return {
    file, name, description, body, document, error, reading, verify,
    setName, setDescription, setBody, select, reset,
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
          A Markdown file with a name, a description and instructions, up to 25 MB
        </span>
      </button>
      <input
        ref={input}
        type="file"
        accept=".md,text/markdown,text/plain"
        aria-label="Upload SKILL.md"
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
          <div className="flex h-11 shrink-0 gap-2">
            <div className="flex h-11 w-[220px] max-w-full items-center gap-2 rounded-[9px] border border-border bg-surface ps-1.5 pe-1">
              <span className="flex size-[30px] shrink-0 items-center justify-center rounded-[7px] bg-tile-lake-bg text-tile-lake">
                <FileText aria-hidden="true" className="size-[15px]" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-px">
                <span className="truncate type-body-medium text-foreground">{draft.file.name}</span>
                <span className="truncate type-caption text-muted-foreground">
                  {draft.name || "No name yet"} · {sizeLabel(draft.file.size)}
                </span>
              </span>
              <Button variant="ghost" size="icon-sm" aria-label="Remove SKILL.md" onClick={draft.reset}>
                <X aria-hidden="true" />
              </Button>
            </div>
          </div>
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
    mutationFn: () => skillsApi.upload(draft.document),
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
    if (verify.isSuccess && verify.variables) setChecked(verify.variables);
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
          onClick={() => verify.mutate(document)}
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
