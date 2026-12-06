import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileCode, Layers, NotebookPen, Search, Table2, type LucideIcon } from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { semanticViewsApi } from "@/features/intelligence/semantic-views-api";

export type MentionOption = { id: string; group: string; label: string; icon: LucideIcon; note?: string };

type TreeEntry = { id: string; name: string; entry_type: string };
type Tree = { entries: TreeEntry[]; open_tabs?: string[]; active_tab?: string | null };
type SchemaTree = { tables?: { name: string }[]; views?: { name: string }[] };
type Found = { tables: { label: string }[]; files: { id: string; name: string }[] };

const PER_GROUP = 2;
const matches = (label: string, term: string) => label.toLowerCase().includes(term.toLowerCase());

/**
 * A7: what @ can mention, all read as the caller. Files come from the
 * person's own workspace (open tabs first, the active one marked "Open"),
 * tables from the current schema or the governed search, and Semantic Views
 * from the views the active role can read.
 */
export function useMentionOptions(term: string, scope: { database?: string | null; schema?: string | null }, enabled: boolean) {
  const tree = useQuery({
    queryKey: ["workspace-tree"],
    queryFn: () => api.get<Tree>("/workspaces/tree"),
    enabled,
    staleTime: 30_000,
  });
  const schemaTree = useQuery({
    queryKey: ["astro-mention-schema", scope.database, scope.schema],
    queryFn: () =>
      api.get<SchemaTree>(
        `/objects/databases/${encodeURIComponent(scope.database!)}/schemas/${encodeURIComponent(scope.schema!)}/tree`,
      ),
    enabled: enabled && Boolean(scope.database && scope.schema),
    staleTime: 60_000,
    retry: false,
  });
  const found = useQuery({
    queryKey: ["astro-mention-search", term],
    queryFn: () => api.get<Found>(`/search?q=${encodeURIComponent(term)}`),
    enabled: enabled && term.trim().length >= 2,
    staleTime: 30_000,
    retry: false,
  });
  const views = useQuery({
    queryKey: ["astro-mention-views"],
    queryFn: () => semanticViewsApi.list(),
    enabled,
    staleTime: 60_000,
    retry: false,
  });

  return useMemo<MentionOption[]>(() => {
    const options: MentionOption[] = [];
    const entries = tree.data?.entries ?? [];
    const open = tree.data?.open_tabs ?? [];
    const files = entries
      .filter((entry) => entry.entry_type === "file" && matches(entry.name, term))
      .sort((a, b) => {
        const rank = (entry: TreeEntry) => (open.includes(entry.id) ? open.indexOf(entry.id) : 1000);
        return rank(a) - rank(b);
      })
      .slice(0, PER_GROUP);
    for (const file of files)
      options.push({
        id: `file:${file.id}`,
        group: "This workspace",
        label: file.name,
        icon: file.name.endsWith(".ipynb") ? NotebookPen : FileCode,
        note: file.id === tree.data?.active_tab ? "Open" : undefined,
      });
    const schema = scope.schema ? `${scope.schema}.` : "";
    const tables = term.trim().length >= 2
      ? (found.data?.tables ?? []).map((table) => table.label)
      : (schemaTree.data?.tables ?? []).map((table) => `${schema}${table.name}`);
    for (const label of tables.filter((label) => matches(label, term)).slice(0, PER_GROUP))
      options.push({ id: `table:${label}`, group: "Tables", label, icon: Table2 });
    for (const view of (views.data ?? []).filter((view) => matches(view.name, term)).slice(0, PER_GROUP))
      options.push({ id: `view:${view.name}`, group: "Semantic views", label: view.name, icon: Layers });
    return options;
  }, [tree.data, schemaTree.data, found.data, views.data, term, scope.schema]);
}

/** The A7 popover: a search field, then grouped rows; ↑ ↓ move, Enter picks, Escape closes. */
export function MentionMenu({
  scope,
  onPick,
  onClose,
}: {
  scope: { database?: string | null; schema?: string | null };
  onPick: (option: MentionOption) => void;
  onClose: () => void;
}) {
  const [term, setTerm] = useState("");
  const [active, setActive] = useState(0);
  const options = useMentionOptions(term, scope, true);
  const searchRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    searchRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => setActive(0), [term]);
  useEffect(() => {
    const away = (event: PointerEvent) => {
      if (!boxRef.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [onClose]);

  const groups = options.reduce<Record<string, MentionOption[]>>((acc, option) => {
    (acc[option.group] ??= []).push(option);
    return acc;
  }, {});

  return (
    <div
      ref={boxRef}
      role="dialog"
      aria-label="Add context"
      className="absolute bottom-full start-px z-20 mb-[13px] flex w-[300px] max-w-full flex-col overflow-hidden rounded-[10px] border border-border bg-surface shadow-md"
    >
      <label className="mx-1 mt-1 flex h-[30px] items-center gap-1.5 border-b border-border px-2">
        <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <input
          ref={searchRef}
          value={term}
          onChange={(event) => setTerm(event.target.value)}
          placeholder="Search files, tables and views"
          aria-label="Search files, tables and views"
          role="combobox"
          aria-expanded="true"
          aria-controls="astro-mention-list"
          aria-activedescendant={options[active] ? `mention-${active}` : undefined}
          className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); onClose(); }
            else if (event.key === "ArrowDown") { event.preventDefault(); setActive((value) => Math.min(options.length - 1, value + 1)); }
            else if (event.key === "ArrowUp") { event.preventDefault(); setActive((value) => Math.max(0, value - 1)); }
            else if (event.key === "Enter" && options[active]) { event.preventDefault(); onPick(options[active]); }
          }}
        />
      </label>
      <div id="astro-mention-list" role="listbox" aria-label="Context" className="flex max-h-72 flex-col gap-px overflow-y-auto px-1 pt-px pb-1">
        {options.length === 0 ? (
          <p className="px-2 py-2 type-caption text-muted-foreground">Nothing matches. Try another name.</p>
        ) : (
          Object.entries(groups).map(([group, items]) => (
            <div key={group} role="group" aria-label={group} className="flex flex-col gap-px">
              <p aria-hidden="true" className="px-2 pt-1.5 pb-1 type-caption text-muted-foreground">{group}</p>
              {items.map((option) => {
                const index = options.indexOf(option);
                const Icon = option.icon;
                return (
                  <button
                    key={option.id}
                    id={`mention-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === active}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => onPick(option)}
                    className={cn(
                      "flex h-7 min-w-0 items-center gap-2 rounded-(--radius-nav) px-2 text-start max-sm:h-11",
                      index === active && "bg-muted",
                    )}
                  >
                    <Icon aria-hidden="true" className="size-3.5 shrink-0 text-ink-secondary" />
                    <span className="min-w-0 flex-1 truncate type-body text-foreground">{option.label}</span>
                    {option.note ? <span className="type-caption text-muted-foreground">{option.note}</span> : null}
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
