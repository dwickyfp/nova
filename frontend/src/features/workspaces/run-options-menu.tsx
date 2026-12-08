import { Check, ListTree, Play, TextCursorInput } from "lucide-react";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from "@/components/ui/dropdown-menu";
import { ROW_LIMITS, SERVER_ROW_CEILING, rowLimitLabel } from "./row-limit";

/**
 * Frame 02i: the run menu next to **Run** (**More ways to run**). Explain
 * plan sends the engine's `EXPLAIN`, the only plan form the LakeSpace engine
 * serves; it has no cost estimate, so the menu offers none.
 */
export function RunOptionsMenuContent({
  hasSelection,
  rowLimit,
  onRun,
  onRunAll,
  onExplain,
  onRowLimit,
}: {
  hasSelection: boolean;
  rowLimit: number | null;
  onRun: () => void;
  onRunAll: () => void;
  onExplain: () => void;
  onRowLimit: (limit: number | null) => void;
}) {
  return (
    <DropdownMenuContent align="start" alignOffset={-31} sideOffset={4} className="w-[252px]">
      <DropdownMenuItem onSelect={onRun}>
        <Play className="size-3.5" />
        Run statement
        <DropdownMenuShortcut>⌘↵</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={onRunAll}>
        <Play className="size-3.5" />
        Run all
        <DropdownMenuShortcut>⇧⌘↵</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!hasSelection} onSelect={onRun}>
        <TextCursorInput className="size-3.5" />
        Run selection
        <DropdownMenuShortcut>⌥↵</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={onExplain}>
        <ListTree className="size-3.5" />
        Explain plan
        <DropdownMenuShortcut>⌘E</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>Row limit</DropdownMenuLabel>
      {ROW_LIMITS.map((limit) => (
        <DropdownMenuItem
          key={limit ?? "none"}
          role="menuitemradio"
          aria-checked={rowLimit === limit}
          onSelect={() => onRowLimit(limit)}
        >
          <span aria-hidden className="size-3.5 shrink-0" />
          <span className="flex-1">{rowLimitLabel(limit)}</span>
          {limit === null ? (
            <DropdownMenuShortcut>Up to {SERVER_ROW_CEILING.toLocaleString("en-US")}</DropdownMenuShortcut>
          ) : null}
          {rowLimit === limit ? <Check className="size-3.5 text-lake" /> : null}
        </DropdownMenuItem>
      ))}
    </DropdownMenuContent>
  );
}
