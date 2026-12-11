import type { editor as MonacoEditorNS } from "monaco-editor";

type RunKeyActions = { run: () => void; runAll: () => void; explain: () => void };

/**
 * The SQL editor's run keys: ⌘↵ runs the current statement, ⇧⌘↵ every
 * statement, ⌥↵ the selection and ⌘E explains. A DOM listener in the capture
 * phase is used because Monaco's keybinding service can swallow addCommand
 * bindings. A run closes the suggestion list first, so it does not stay open
 * over the results.
 */
export function bindRunKeys(editor: MonacoEditorNS.IStandaloneCodeEditor, actions: () => RunKeyActions): () => void {
  const node = editor.getDomNode();
  if (!node) return () => {};
  const closeSuggestions = () => editor.trigger("run", "hideSuggestWidget", null);
  const handler = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      closeSuggestions();
      if (e.shiftKey) actions().runAll();
      else actions().run();
    } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === "Enter") {
      if (!(editor.getSelection()?.isEmpty() ?? true)) {
        e.preventDefault();
        e.stopPropagation();
        closeSuggestions();
        actions().run();
      }
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "e") {
      e.preventDefault();
      e.stopPropagation();
      closeSuggestions();
      actions().explain();
    }
  };
  node.addEventListener("keydown", handler, true);
  return () => node.removeEventListener("keydown", handler, true);
}
