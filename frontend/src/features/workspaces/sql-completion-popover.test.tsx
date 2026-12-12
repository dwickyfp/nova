import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import "./monaco-setup";
import { api } from "@/lib/api-client";
import { lakespaceCompletionFields } from "./sql-completion-fields";
import { SqlCompletionPopover } from "./sql-completion-popover";
import { bindRunKeys } from "./editor-run-keys";
import "@/styles/index.css";

const ITEMS = [
  { label: "regions", type: "object", detail: "table" },
  { label: "returns", type: "object", detail: "table" },
  { label: "revenue_daily", type: "object", detail: "view" },
  { label: "regexp_extract", type: "function", detail: "REGEXP_EXTRACT(str, pattern, pos)", description: "Extract a match" },
];

// Disposing the editor cancels Monaco's pending delays; that cancellation is not a failure.
const ignoreCancellation = (event: PromiseRejectionEvent) => {
  if ((event.reason as Error | undefined)?.name === "Canceled") event.preventDefault();
};
window.addEventListener("unhandledrejection", ignoreCancellation);

let editor: monaco.editor.IStandaloneCodeEditor;
let provider: monaco.IDisposable;
let host: HTMLDivElement;

beforeEach(() => {
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    if (path.startsWith("/query/completions?kind=column"))
      return { items: [{ label: "region_id", type: "column", detail: "INT" }, { label: "region_name", type: "column", detail: "VARCHAR" }] };
    if (path.startsWith("/catalogs/")) return [{ object_name: "regions", row_count: 6 }];
    return { items: [] };
  });
  host = document.createElement("div");
  host.style.cssText = "position:fixed;left:0;top:0;width:800px;height:300px";
  document.body.appendChild(host);
  editor = monaco.editor.create(host, { value: "SELECT * FROM sales_db.re", language: "sql", automaticLayout: true });
  provider = monaco.languages.registerCompletionItemProvider("sql", {
    triggerCharacters: ["."],
    provideCompletionItems: (model, position) => {
      const word = model.getWordUntilPosition(position);
      const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
      return {
        suggestions: ITEMS.map((item, index) => ({
          label: item.label,
          kind: monaco.languages.CompletionItemKind.Struct,
          insertText: item.label,
          sortText: String(index),
          range,
          ...lakespaceCompletionFields(item, { catalog: "default_catalog", database: "sales_db" }),
        })),
      };
    },
  });
});

afterEach(() => {
  provider.dispose();
  editor.dispose();
  host.remove();
  vi.restoreAllMocks();
});

async function openSuggestions() {
  await render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SqlCompletionPopover editor={editor} role="ANALYST" />
    </QueryClientProvider>,
  );
  editor.focus();
  editor.setPosition({ lineNumber: 1, column: 26 });
  editor.trigger("test", "editor.action.triggerSuggest", {});
  await expect.element(page.getByRole("listbox", { name: "Suggestions" })).toBeVisible();
}

describe("SqlCompletionPopover", () => {
  it("lists each suggestion with its kind and the focused table's columns", async () => {
    await openSuggestions();
    const options = page.getByRole("listbox", { name: "Suggestions" }).getByRole("option");
    await expect.element(options.nth(0)).toHaveTextContent("regionstable");
    await expect.element(options.nth(2)).toHaveTextContent("revenue_dailyview");
    await expect.element(options.nth(3)).toHaveTextContent("regexp_extractfunction");
    await expect.element(options.nth(0)).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByText("sales_db.regions")).toBeVisible();
    await expect.element(page.getByText("6 rows · 2 columns")).toBeVisible();
    await expect.element(page.getByText("VARCHAR")).toBeVisible();
    // Screen readers follow LakeSpace's list: the editor names the focused option.
    await vi.waitFor(() => {
      const active = host.querySelector("[aria-activedescendant]")?.getAttribute("aria-activedescendant");
      expect(active && document.getElementById(active)?.textContent).toBe("regionstable");
    });
  });

  it("moves with the arrow keys and inserts with Enter", async () => {
    await openSuggestions();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect.element(page.getByRole("listbox", { name: "Suggestions" }).getByRole("option").nth(2)).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByText("sales_db.revenue_daily")).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("listbox", { name: "Suggestions" })).not.toBeInTheDocument();
    expect(editor.getValue()).toBe("SELECT * FROM sales_db.revenue_daily");
  });

  it("inserts with Tab, shows a function's signature and closes with Escape", async () => {
    await openSuggestions();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(page.getByRole("listbox", { name: "Suggestions" }).getByRole("option").nth(3)).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByText("REGEXP_EXTRACT(str, pattern, pos)")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("listbox", { name: "Suggestions" })).not.toBeInTheDocument();
    expect(editor.getValue()).toBe("SELECT * FROM sales_db.re");

    editor.trigger("test", "editor.action.triggerSuggest", {});
    await expect.element(page.getByRole("listbox", { name: "Suggestions" })).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{Tab}");
    await expect.element(page.getByRole("listbox", { name: "Suggestions" })).not.toBeInTheDocument();
    expect(editor.getValue()).toBe("SELECT * FROM sales_db.returns");
  });

  it("inserts the clicked suggestion", async () => {
    await openSuggestions();
    await page.getByRole("listbox", { name: "Suggestions" }).getByRole("option").nth(1).click();
    await expect.element(page.getByRole("listbox", { name: "Suggestions" })).not.toBeInTheDocument();
    expect(editor.getValue()).toBe("SELECT * FROM sales_db.returns");
  });

  // D8: Monaco rewrites its own node's classes on focus, theme and option
  // changes; its list must stay hidden so only one list shows.
  it("keeps Monaco's own list hidden after focus, theme and option changes", async () => {
    await openSuggestions();
    const monacoList = () => host.querySelector<HTMLElement>(".suggest-widget");
    const hidden = () => {
      const widget = monacoList();
      return !widget || getComputedStyle(widget).visibility === "hidden";
    };
    expect(hidden()).toBe(true);
    await userEvent.keyboard("{Escape}");
    (document.activeElement as HTMLElement | null)?.blur();
    monaco.editor.setTheme("vs-dark");
    editor.updateOptions({ fontSize: 15 });
    editor.focus();
    editor.trigger("test", "editor.action.triggerSuggest", {});
    await expect.element(page.getByRole("listbox", { name: "Suggestions" })).toBeVisible();
    expect(monacoList()).not.toBeNull();
    expect(hidden()).toBe(true);
    expect(document.querySelectorAll("[data-sql-completions]")).toHaveLength(1);
  });

  it("closes the list when ⌘↵ runs the statement", async () => {
    const run = vi.fn();
    const unbind = bindRunKeys(editor, () => ({ run, runAll: vi.fn(), explain: vi.fn() }));
    await openSuggestions();
    await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
    expect(run).toHaveBeenCalledTimes(1);
    await expect.element(page.getByRole("listbox", { name: "Suggestions" })).not.toBeInTheDocument();
    expect(editor.getValue()).toBe("SELECT * FROM sales_db.re");
    unbind();
  });
});
