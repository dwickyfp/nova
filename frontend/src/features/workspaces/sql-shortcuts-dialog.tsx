import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const mod = mac ? "⌘" : "Ctrl";

/** The SQL editor's keys, opened from the status bar's keyboard button. */
const SHORTCUTS: Array<[string, string]> = [
  [`${mod} Enter`, "Run the statement at the cursor, or the selection"],
  [`Shift ${mod} Enter`, "Run every statement in order"],
  [`${mod} S`, "Save the file"],
  [mac ? "Shift ⌥ F" : "Shift Alt F", "Format SQL"],
  [`${mod} /`, "Comment or uncomment the line"],
  [`${mod} F`, "Find and replace"],
  [`${mod} W`, "Close the tab"],
  [`${mod} \\`, "Split right"],
  [`${mod} K  ${mod} \\`, "Split down"],
  [mac ? "⌃ ⌘ →" : "Ctrl Meta →", "Move the file to the other group"],
  [`${mod} K  W`, "Close the group"],
  ["F2", "Rename the selected tab"],
];

export function SqlShortcutsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>Keys in the SQL editor.</DialogDescription>
        </DialogHeader>
        <dl className="flex flex-col">
          {SHORTCUTS.map(([keys, label]) => (
            <div key={label} className="flex h-8 items-center gap-3 border-b border-divider last:border-b-0">
              <dt className="min-w-0 flex-1 type-body text-ink-secondary">{label}</dt>
              <dd className="shrink-0 type-mono text-foreground">{keys}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
