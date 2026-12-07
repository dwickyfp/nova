import { api } from "@/lib/api-client";
import type { CompletionItem } from "./stage-completion";

type BuiltInFunction = { name: string; category: string; signature: string; return_type: string; description: string };

/** A built-in function as a completion: its signature and what it does ride along for the details pane. */
export type FunctionCompletionItem = CompletionItem & { type: "function"; description: string };

let catalog: Promise<BuiltInFunction[]> | null = null;

/** The engine's built-in functions, read once per page load. */
function builtInFunctions(): Promise<BuiltInFunction[]> {
  catalog ??= api
    .get<{ functions: BuiltInFunction[] }>("/functions")
    .then((response) => response.functions)
    .catch(() => {
      catalog = null;
      return [];
    });
  return catalog;
}

/**
 * Functions whose name starts with what was typed, written in the same case
 * (`re` offers `regexp_extract`, `RE` offers `REGEXP_EXTRACT`). Two letters
 * at least, so a single keystroke does not flood the list.
 */
export async function functionCompletions(prefix: string): Promise<FunctionCompletionItem[]> {
  if (prefix.length < 2) return [];
  const lower = prefix === prefix.toLowerCase();
  const wanted = prefix.toLowerCase();
  const seen = new Set<string>();
  return (await builtInFunctions())
    .filter((fn) => fn.name.toLowerCase().startsWith(wanted))
    .filter((fn) => !seen.has(fn.name.toLowerCase()) && Boolean(seen.add(fn.name.toLowerCase())))
    .map((fn) => ({
      label: lower ? fn.name.toLowerCase() : fn.name.toUpperCase(),
      type: "function" as const,
      detail: fn.signature,
      description: fn.description,
    }));
}

/** For tests: forget the cached function list. */
export function resetFunctionCatalog() {
  catalog = null;
}
