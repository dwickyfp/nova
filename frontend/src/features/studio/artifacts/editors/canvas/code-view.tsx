/**
 * The Canvas Code tab (AR5b): a 196 px file tree with the data card, 34 px
 * editor tabs, 20 px code lines with a 2 px change bar, and a 28 px status bar.
 * `App.tsx` and the query files are read-only views; `canvas.json` is the
 * body and can be edited, checked before it is sent.
 */
import { ChevronDown, CircleCheck, CircleX, FileBraces, FileCode, FolderOpen, Plus, ShieldCheck, X } from "lucide-react";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { AstroTag } from "../shared/collab";

export type CodeFile = { path: string; lines: string[]; editable: boolean; changed: [number, number] | null; language: "TSX" | "SQL" | "JSON" };

const KW: Record<CodeFile["language"], RegExp> = {
  TSX: /^(import|from|export|default|function|const|return)$/,
  SQL: /^(SELECT|FROM|WHERE|GROUP|BY|ORDER|LIMIT|JOIN|ON|AS|AND|OR|SUM|COUNT|AVG|WITH|DESC|ASC|LEFT|CASE|WHEN|THEN|ELSE|END)$/i,
  JSON: /^(true|false|null)$/,
};

/** Light colouring as the design draws it: comments, strings, components, numbers and keywords. */
function Highlighted({ line, language }: { line: string; language: CodeFile["language"] }) {
  const out: ReactNode[] = [];
  const re = language === "SQL" ? /(--.*$|'[^']*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]+\b)/g
    : language === "JSON" ? /("(?:[^"\\]|\\.)*"|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]+\b)/g
      : /(\/\/.*$|'[^']*'|`[^`]*`|<\/?[A-Z][A-Za-z]*|\b\d+\b|\b[A-Za-z_]+\b)/g;
  let last = 0;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    const p = m[0];
    const cls = p.startsWith("//") || p.startsWith("--") ? "text-code-comment"
      : p.startsWith("'") || p.startsWith("`") || p.startsWith('"') ? "text-code-string"
        : p.startsWith("<") ? "text-lake"
          : /^\d/.test(p) ? "text-code-number"
            : KW[language].test(p) ? "text-code-keyword" : null;
    if (!cls) continue;
    if (m.index > last) out.push(line.slice(last, m.index));
    out.push(<span key={m.index} className={cls}>{p}</span>);
    last = m.index + p.length;
  }
  out.push(line.slice(last));
  return <>{out}</>;
}

function TreeRow({ depth, icon, label, active, folder, right, onClick, iconClass }: {
  depth: number; icon: typeof FileCode; label: string; active?: boolean; folder?: boolean; right?: string; onClick?: () => void; iconClass?: string;
}) {
  const Icon = icon;
  return (
    <button type="button" onClick={onClick} aria-current={active ? "true" : undefined} disabled={folder}
      className={cn("flex h-6 w-full shrink-0 items-center gap-1.5 rounded-[6px] pr-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-100",
        active ? "bg-accent" : !folder && "hover:bg-muted")}
      style={{ paddingLeft: 6 + depth * 14 }}>
      {folder ? <ChevronDown aria-hidden className="size-3 shrink-0 text-muted-foreground" /> : <span aria-hidden className="size-3 shrink-0" />}
      <Icon aria-hidden className={cn("size-3.5 shrink-0", iconClass ?? "text-muted-foreground")} />
      <span className={cn("min-w-0 flex-1 truncate", active ? "type-body-medium text-foreground" : "type-body text-ink-secondary")}>{label}</span>
      {right && <span className="type-caption text-muted-foreground tabular-nums">{right}</span>}
    </button>
  );
}

function EditorTabView({ file, active, unsaved, onOpen, onClose }: { file: CodeFile; active: boolean; unsaved: boolean; onOpen: () => void; onClose?: () => void }) {
  const name = file.path.split("/").pop()!;
  return (
    <div role="tab" aria-selected={active} tabIndex={active ? 0 : -1} onClick={onOpen} onKeyDown={(e) => { if (e.key === "Enter") onOpen(); }}
      className={cn("flex h-6 w-[150px] shrink-0 cursor-default items-center gap-1 rounded-[8px] pr-1.5 pl-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active && "border border-border bg-surface shadow-[0_1px_2px_rgb(24_24_27/0.05)]")}>
      <FileCode aria-hidden className="size-[13px] shrink-0 text-muted-foreground" />
      <span className={cn("min-w-0 flex-1 truncate", active ? "type-body-medium text-foreground" : "type-body text-ink-secondary")}>{name}</span>
      {unsaved && <span aria-label="Changed" className="size-1.5 shrink-0 rounded-full bg-muted-foreground" />}
      {onClose && <button type="button" aria-label={`Close ${name}`} onClick={(e) => { e.stopPropagation(); onClose(); }} className="rounded-sm text-muted-foreground hover:text-foreground"><X className="size-3" /></button>}
    </div>
  );
}

export function CodeView({ files, data, astroEditing, readOnly, onSaveJson, onAddQuery, search }: {
  files: CodeFile[];
  data: { name: string; detail: string };
  astroEditing: boolean;
  readOnly: boolean;
  onSaveJson: (text: string) => string[] | Promise<string[]>;
  onAddQuery: () => void;
  search: string;
}) {
  const [openPaths, setOpenPaths] = useState<string[]>(() => {
    const first = files.find((f) => f.path === "App.tsx")?.path ?? files[0]?.path;
    const changedSql = [...files].reverse().find((f) => f.language === "SQL")?.path;
    return [first, changedSql].filter((p): p is string => Boolean(p));
  });
  const [activePath, setActivePath] = useState(openPaths[0] ?? "");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<string[]>([]);
  const [caret, setCaret] = useState<{ ln: number; col: number } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const file = files.find((f) => f.path === activePath) ?? files[0];
  const text = file ? drafts[file.path] ?? file.lines.join("\n") : "";
  const lines = text.split("\n");
  const open = (path: string) => { setOpenPaths((p) => (p.includes(path) ? p : [...p, path])); setActivePath(path); setCaret(null); };
  const matches = useMemo(() => (search ? lines.flatMap((l, i) => (l.toLowerCase().includes(search.toLowerCase()) ? [i + 1] : [])) : []), [lines, search]);
  const astroLine = file?.changed ? file.changed[0] + 1 : null;
  const shown = caret ?? (astroLine ? { ln: astroLine, col: (lines[astroLine - 1]?.search(/\S/) ?? 0) + 1 } : { ln: 1, col: 1 });

  const folders = [...new Set(files.filter((f) => f.path.includes("/")).map((f) => f.path.split("/")[0]))];
  const top = files.filter((f) => !f.path.includes("/"));
  const icon = (f: CodeFile) => (f.language === "JSON" ? FileBraces : FileCode);

  const save = async () => {
    if (!file?.editable || drafts[file.path] === undefined) return;
    const found = await onSaveJson(drafts[file.path]);
    setProblems(found);
    if (!found.length) setDrafts(({ [file.path]: _sent, ...rest }) => rest);
  };

  return (
    <div className="flex min-h-0 flex-1">
      <nav aria-label="Files" className="flex w-[196px] shrink-0 flex-col gap-1.5 border-r border-border bg-subtle px-2 py-2.5">
        <div className="flex items-center px-1">
          <span className="min-w-0 flex-1 type-caption-medium text-muted-foreground">Files</span>
          {!readOnly && <Button type="button" variant="ghost" size="icon-sm" aria-label="Ask Astro for a new query" onClick={onAddQuery}><Plus /></Button>}
        </div>
        <div className="flex flex-col gap-px">
          {top.filter((f) => f.language !== "JSON").map((f) => (
            <TreeRow key={f.path} depth={0} icon={icon(f)} label={f.path} active={f.path === activePath} right={f.changed ? "edited" : undefined}
              iconClass={f.path === activePath ? "text-lake" : undefined} onClick={() => open(f.path)} />
          ))}
          {folders.map((folder) => (
            <div key={folder} className="flex flex-col gap-px">
              <TreeRow depth={0} icon={FolderOpen} label={folder} folder />
              {files.filter((f) => f.path.startsWith(`${folder}/`)).map((f) => (
                <TreeRow key={f.path} depth={1} icon={icon(f)} label={f.path.slice(folder.length + 1)} active={f.path === activePath}
                  right={f.changed ? "edited" : undefined} iconClass={f.path === activePath ? "text-lake" : undefined} onClick={() => open(f.path)} />
              ))}
            </div>
          ))}
          {top.filter((f) => f.language === "JSON").map((f) => (
            <TreeRow key={f.path} depth={0} icon={icon(f)} label={f.path} active={f.path === activePath} right={drafts[f.path] !== undefined ? "unsaved" : undefined}
              iconClass={f.path === activePath ? "text-lake" : undefined} onClick={() => open(f.path)} />
          ))}
        </div>
        <section aria-label="Data" className="flex flex-col gap-1 rounded-[12px] border border-border bg-surface p-2.5">
          <span className="type-caption-medium text-muted-foreground">Data</span>
          <span className="type-mono text-foreground">{data.name}</span>
          <span className="type-caption text-muted-foreground">{data.detail}</span>
          <span className="flex items-center gap-1"><ShieldCheck aria-hidden className="size-3 text-status-success" /><span className="type-caption text-ink-secondary">Runs as the viewer</span></span>
        </section>
      </nav>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div role="tablist" aria-label="Open files" className="flex h-[34px] shrink-0 items-end gap-0 border-b border-border bg-subtle px-1.5">
          {openPaths.map((path) => {
            const f = files.find((x) => x.path === path);
            if (!f) return null;
            return (
              <EditorTabView key={path} file={f} active={path === activePath} unsaved={Boolean(f.changed) || drafts[path] !== undefined}
                onOpen={() => setActivePath(path)}
                onClose={path === activePath ? undefined : () => setOpenPaths((p) => p.filter((x) => x !== path))} />
            );
          })}
        </div>
        <div className="relative min-h-0 flex-1 overflow-auto py-2.5">
          {file && (
            <div className="relative min-w-max">
              {lines.map((line, i) => {
                const n = i + 1;
                const on = file.changed && n >= file.changed[0] && n <= file.changed[1];
                return (
                  <div key={i} className={cn("relative flex h-5 items-center", on && "bg-lake-subtle", matches.includes(n) && !on && "bg-tile-amber-bg")}
                    onClick={() => setCaret({ ln: n, col: 1 })}>
                    <span aria-hidden className={cn("h-5 w-0.5 shrink-0", on && "bg-lake")} />
                    <span aria-hidden className={cn("w-[30px] shrink-0 text-right type-mono select-none", on ? "text-lake" : "text-disabled")}>{n}</span>
                    <span aria-hidden className="w-3.5 shrink-0" />
                    <span className="whitespace-pre type-mono text-foreground"><Highlighted line={line} language={file.language} /></span>
                    {on && astroEditing && file.changed && n === file.changed[0] + 1 && (
                      <AstroTag solid className="absolute top-px h-[18px]" style={{ left: 300 }}>Astro · editing lines {file.changed[0]}–{file.changed[1]}</AstroTag>
                    )}
                  </div>
                );
              })}
              {file.editable && !readOnly && (
                <textarea ref={area} aria-label={`Edit ${file.path}`} spellCheck={false} value={text}
                  onChange={(e) => setDrafts((d) => ({ ...d, [file.path]: e.target.value }))}
                  onSelect={(e) => {
                    const before = e.currentTarget.value.slice(0, e.currentTarget.selectionStart).split("\n");
                    setCaret({ ln: before.length, col: before[before.length - 1].length + 1 });
                  }}
                  onBlur={() => void save()}
                  onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); void save(); } }}
                  className="absolute top-0 right-0 bottom-0 left-[46px] resize-none overflow-hidden whitespace-pre bg-transparent type-mono text-transparent caret-foreground outline-none" />
              )}
            </div>
          )}
        </div>
        <div className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-subtle px-3" role="status">
          {problems.length ? (
            <span className="flex min-w-0 items-center gap-1"><CircleX aria-hidden className="size-3 text-status-danger" /><span className="truncate type-caption text-ink-secondary">{problems.length === 1 ? problems[0] : `${problems.length} problems: ${problems[0]}`}</span></span>
          ) : (
            <span className="flex items-center gap-1"><CircleCheck aria-hidden className="size-3 text-status-success" /><span className="type-caption text-ink-secondary">No problems</span></span>
          )}
          {!file?.editable && file && <span className="type-caption text-muted-foreground">{file.language === "TSX" ? "Read-only · made from canvas.json" : "Read-only · the query's dataset owns it"}</span>}
          <span className="min-w-0 flex-1" />
          <span className="type-caption text-muted-foreground tabular-nums">{file?.language} · Ln {shown.ln}, Col {shown.col}</span>
        </div>
      </div>
    </div>
  );
}
