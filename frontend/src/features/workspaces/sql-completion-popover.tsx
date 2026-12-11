import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { editor as MonacoEditorNS, IDisposable, languages } from "monaco-editor";
import { DesignIcon, type DesignIconName } from "@/components/ui/design-icon";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import type { CompletionKind, LakeSpaceCompletionFields } from "./sql-completion-fields";

/** Monaco has this on every code editor; its public typings leave it out. */
type AriaEditor = { setAriaOptions(options: { activeDescendant?: string }): void };

/**
 * The editor's completion list (frame 02r), drawn by LakeSpace over Monaco's own
 * suggest controller. Monaco still asks the completion provider for items,
 * filters them as the person types and owns the keys (↑↓, Enter, Tab, Escape);
 * this popover mirrors its list and focus and adds the details pane.
 */

type LakeSpaceCompletion = languages.CompletionItem & LakeSpaceCompletionFields;

type SuggestItem = { completion: LakeSpaceCompletion; editStart?: { lineNumber: number; column: number } };
type SuggestModel = { items: SuggestItem[] };
type Event<T> = (listener: (value: T) => void) => IDisposable;

/** The parts of Monaco's suggest widget and controller this popover drives. */
type SuggestWidget = {
  onDidFocus: Event<{ item: SuggestItem; index: number; model: SuggestModel }>;
  onDidHide: Event<unknown>;
  showSuggestions: (model: SuggestModel, selectionIndex: number, ...rest: unknown[]) => void;
  getFocusedItem: () => { index: number; model: SuggestModel } | undefined;
};
type SuggestController = {
  widget: { value: SuggestWidget };
  selectNextSuggestion: () => void;
  selectPrevSuggestion: () => void;
  acceptSelectedSuggestion: (keepAlternatives: boolean, alternativeOverwrite: boolean) => void;
};

const SUGGEST_CONTROLLER = "editor.contrib.suggestController";

type Snapshot = { items: SuggestItem[]; focused: number };

const ICONS: Record<CompletionKind, DesignIconName> = {
  table: "table",
  view: "eye",
  "materialized view": "eye",
  function: "sigma",
  column: "columns-3",
  keyword: "code",
  database: "database",
  schema: "folder",
  stage: "box",
  folder: "folder",
  file: "file",
};

/** List padding (4) + row padding (8) + glyph (13) + gap (8): the label starts this far in. */
const LABEL_INSET = 33;
/** Rows shown before the list scrolls. */
const VISIBLE_ROWS = 8;
const ROW = 26;

function labelOf(completion: LakeSpaceCompletion): string {
  return typeof completion.label === "string" ? completion.label : completion.label.label;
}

function hintOf(completion: LakeSpaceCompletion): string {
  if (completion.lakespaceHint) return completion.lakespaceHint;
  if (typeof completion.label !== "string" && completion.label.description) return completion.label.description;
  return completion.lakespaceKind ?? "";
}

const HIDE_MONACO_LIST = "lakespace-own-suggest";

/**
 * Monaco's widget keeps the state and the keys but is not shown, and screen readers skip it.
 * The class goes on the editor's container: Monaco rewrites the class list of its own
 * `.monaco-editor` node on every focus, theme or option change, which would show its list again.
 */
function hideMonacoList(editor: MonacoEditorNS.IStandaloneCodeEditor) {
  if (!document.getElementById(HIDE_MONACO_LIST)) {
    const style = document.createElement("style");
    style.id = HIDE_MONACO_LIST;
    style.textContent = `.${HIDE_MONACO_LIST} .monaco-editor .suggest-widget, .${HIDE_MONACO_LIST} .monaco-editor .suggest-details-container { visibility: hidden !important; pointer-events: none !important; }`;
    document.head.appendChild(style);
  }
  const node = editor.getContainerDomNode();
  node?.classList.add(HIDE_MONACO_LIST);
  return () => node?.classList.remove(HIDE_MONACO_LIST);
}

/** Mirrors Monaco's suggest widget: its items, the focused one, open or closed. */
function useSuggestState(editor: MonacoEditorNS.IStandaloneCodeEditor) {
  const [state, setState] = useState<Snapshot | null>(null);
  const controller = useRef<SuggestController | null>(null);
  useEffect(() => {
    const found = editor.getContribution(SUGGEST_CONTROLLER) as unknown as SuggestController | null;
    if (!found) return;
    controller.current = found;
    const showMonacoList = hideMonacoList(editor);
    const widget = found.widget.value;
    const original = widget.showSuggestions;
    const read = () => {
      const focused = widget.getFocusedItem();
      if (focused) setState({ items: focused.model.items, focused: focused.index });
    };
    widget.showSuggestions = function patched(this: SuggestWidget, model, selectionIndex, ...rest) {
      original.call(this, model, selectionIndex, ...rest);
      if (model.items.length) setState({ items: model.items, focused: widget.getFocusedItem()?.index ?? selectionIndex });
      else setState(null);
    };
    const subscriptions = [
      widget.onDidFocus(({ model, index }) => setState({ items: model.items, focused: index })),
      widget.onDidHide(() => setState(null)),
      editor.onDidBlurEditorWidget(() => setState(null)),
    ];
    read();
    return () => {
      widget.showSuggestions = original;
      showMonacoList();
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [editor]);
  return { state, controller };
}

/** Where the list opens: under the word being completed, its labels lined up with the word. */
function useAnchor(editor: MonacoEditorNS.IStandaloneCodeEditor, state: Snapshot | null) {
  const [anchor, setAnchor] = useState<{ left: number; top: number; lineTop: number } | null>(null);
  const start = state?.items[state.focused]?.editStart ?? state?.items[0]?.editStart;
  const line = start?.lineNumber;
  const column = start?.column;
  useLayoutEffect(() => {
    if (!state || line === undefined || column === undefined) {
      setAnchor(null);
      return;
    }
    const place = () => {
      const node = editor.getDomNode();
      const at = editor.getScrolledVisiblePosition({ lineNumber: line, column });
      if (!node || !at) return setAnchor(null);
      const box = node.getBoundingClientRect();
      setAnchor({ left: box.left + at.left - LABEL_INSET, top: box.top + at.top + at.height + 3, lineTop: box.top + at.top });
    };
    place();
    const scroll = editor.onDidScrollChange(place);
    const layout = editor.onDidLayoutChange(place);
    return () => {
      scroll.dispose();
      layout.dispose();
    };
  }, [editor, state, line, column]);
  return anchor;
}

export function SqlCompletionPopover({
  editor,
  role,
}: {
  editor: MonacoEditorNS.IStandaloneCodeEditor;
  role: string;
}) {
  const { state, controller } = useSuggestState(editor);
  const anchor = useAnchor(editor, state);
  const listId = useId();
  const optionId = (index: number) => `${listId}-option-${index}`;
  const list = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [above, setAbove] = useState(false);
  const focusedIndex = state?.focused ?? -1;

  // Screen readers follow LakeSpace's list, not Monaco's hidden one. Monaco sets the
  // active descendant itself after each focus change, so this runs after it.
  useEffect(() => {
    if (!state) return;
    const timer = window.setTimeout(() => (editor as unknown as AriaEditor).setAriaOptions({ activeDescendant: optionId(focusedIndex) }));
    return () => window.clearTimeout(timer);
  });

  useEffect(() => {
    const row = list.current?.querySelector<HTMLElement>(`[data-index="${focusedIndex}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [focusedIndex]);

  // Opens above the line when the space below is too short, as Monaco's does.
  useLayoutEffect(() => {
    const element = popover.current;
    if (!element || !anchor) return;
    setAbove(anchor.top + element.offsetHeight > window.innerHeight - 8);
  }, [anchor, state]);

  if (!state || !anchor || state.items.length === 0) return null;
  const focused = state.items[state.focused]?.completion;

  const pick = (index: number) => {
    const ctrl = controller.current;
    if (!ctrl) return;
    let steps = index - state.focused;
    while (steps > 0) {
      ctrl.selectNextSuggestion();
      steps--;
    }
    while (steps < 0) {
      ctrl.selectPrevSuggestion();
      steps++;
    }
    ctrl.acceptSelectedSuggestion(true, false);
    editor.focus();
  };

  const details = focused ? <CompletionDetails completion={focused} role={role} /> : null;
  return createPortal(
    <div
      ref={popover}
      data-sql-completions=""
      className="fixed z-50 flex flex-col overflow-hidden rounded-[10px] border border-border bg-surface shadow-[var(--shadow-popover)]"
      style={{
        left: Math.max(8, anchor.left),
        ...(above ? { bottom: window.innerHeight - anchor.lineTop + 3 } : { top: anchor.top }),
        width: details ? 420 : 220,
      }}
      // The editor keeps focus: clicks choose without moving the caret elsewhere.
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="flex min-h-0">
        <div
          ref={list}
          id={listId}
          role="listbox"
          aria-label="Suggestions"
          className="flex w-[220px] shrink-0 flex-col gap-px overflow-y-auto border-r border-border p-1"
          style={{ maxHeight: VISIBLE_ROWS * (ROW + 1) + 8 }}
        >
          {state.items.map((item, index) => {
            const on = index === state.focused;
            const kind = item.completion.lakespaceKind;
            return (
              <div
                key={`${labelOf(item.completion)}-${index}`}
                id={optionId(index)}
                role="option"
                aria-selected={on}
                data-index={index}
                className={cn(
                  "flex h-[26px] shrink-0 cursor-pointer items-center gap-2 rounded-[6px] px-2",
                  on ? "bg-selected" : "hover:bg-muted",
                )}
                onClick={() => pick(index)}
              >
                <DesignIcon
                  name={kind ? ICONS[kind] : "code"}
                  size={13}
                  className={on ? "text-lake" : "text-muted-foreground"}
                />
                <span className="min-w-0 flex-1 truncate type-mono text-foreground">{labelOf(item.completion)}</span>
                <span className="shrink-0 type-caption text-muted-foreground">{hintOf(item.completion)}</span>
              </div>
            );
          })}
        </div>
        {details}
      </div>
      <div className="flex h-10 shrink-0 items-center gap-2 border-t border-border bg-subtle pl-3 pr-2">
        <Key>↑↓</Key>
        <span className="type-caption text-muted-foreground">Move</span>
        <Key>Tab</Key>
        <span className="type-caption text-muted-foreground">Insert</span>
        <Key>esc</Key>
        <span className="type-caption text-muted-foreground">Close</span>
      </div>
    </div>,
    document.body,
  );
}

function Key({ children }: { children: ReactNode }) {
  return (
    <kbd
      aria-hidden
      className="flex h-4 min-w-5 items-center justify-center rounded-[5px] bg-muted px-[5px] font-sans type-caption text-muted-foreground"
    >
      {children}
    </kbd>
  );
}

type ColumnItem = { label: string; detail?: string | null };
type CatalogObject = { object_name: string; row_count: number | null };

const count = (value: number, one: string, many: string) =>
  `${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;

/** The pane beside the list: a table's columns and size, or what a function does. */
function CompletionDetails({ completion, role }: { completion: LakeSpaceCompletion; role: string }) {
  const relation = completion.lakespaceRelation;
  const columns = useQuery({
    queryKey: ["workspaces", "completion-columns", relation?.database, relation?.table, role],
    enabled: Boolean(relation),
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      api.get<{ items: ColumnItem[] }>(
        `/query/completions?kind=column&database=${encodeURIComponent(relation?.database ?? "")}&role=${encodeURIComponent(role)}&table=${encodeURIComponent(relation?.table ?? "")}`,
        signal,
      ),
  });
  // Row counts come from the catalog's last sync; a table it has not seen shows columns only.
  const objects = useQuery({
    queryKey: ["workspaces", "completion-objects", relation?.catalog, relation?.database],
    enabled: Boolean(relation?.catalog),
    staleTime: 300_000,
    retry: false,
    queryFn: ({ signal }) =>
      api.get<CatalogObject[]>(
        `/catalogs/${encodeURIComponent(relation?.catalog ?? "")}/databases/${encodeURIComponent(relation?.database ?? "")}/objects`,
        signal,
      ),
  });
  if (relation) {
    const items = columns.data?.items ?? [];
    const rows = objects.data?.find((object) => object.object_name === relation.table)?.row_count;
    const summary = [
      typeof rows === "number" ? count(rows, "row", "rows") : null,
      columns.data ? count(items.length, "column", "columns") : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <Pane>
        <span className="truncate type-mono text-foreground">{`${relation.database}.${relation.table}`}</span>
        <span className="type-caption text-muted-foreground">{columns.isError ? "Columns are not readable as this role" : summary || "Reading columns…"}</span>
        {items.map((column) => (
          <div key={column.label} className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate type-mono text-ink-secondary">{column.label}</span>
            <span className="shrink-0 type-caption text-muted-foreground">{column.detail ?? ""}</span>
          </div>
        ))}
      </Pane>
    );
  }
  if (completion.lakespaceFunction) {
    return (
      <Pane>
        <span className="break-all type-mono text-foreground">{completion.lakespaceFunction.signature}</span>
        <span className="type-caption text-muted-foreground">{completion.lakespaceFunction.description}</span>
      </Pane>
    );
  }
  if (completion.lakespaceKind === "column" && completion.lakespaceHint) {
    return (
      <Pane>
        <span className="truncate type-mono text-foreground">{labelOf(completion)}</span>
        <span className="type-caption text-muted-foreground">{completion.lakespaceHint}</span>
      </Pane>
    );
  }
  return null;
}

function Pane({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-1 flex-col gap-1.5 overflow-hidden px-3 py-2.5">{children}</div>;
}
