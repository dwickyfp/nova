import type { NotebookCell } from "./types";
import type { CellRun } from "./use-notebook";

/**
 * Where the notebook goes next: after the running cell, else after the cell
 * that ran last, else after the last cell. The insert row there takes space
 * and stays visible; the other gaps show theirs on hover and focus.
 */
export function insertPoint(cells: NotebookCell[], runs: Record<string, CellRun>) {
  let running: string | null = null;
  let latest: string | null = null;
  let latestCount = -1;
  for (const cell of cells) {
    const run = runs[cell.id];
    if (!run) continue;
    if (run.status === "running" || run.status === "queued") running = cell.id;
    if ((run.executionCount ?? -1) > latestCount) {
      latestCount = run.executionCount ?? -1;
      latest = cell.id;
    }
  }
  return running ?? latest ?? cells[cells.length - 1]?.id ?? null;
}
