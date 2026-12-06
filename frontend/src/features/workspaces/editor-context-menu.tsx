import { useState } from "react";
import {
  ClipboardPaste,
  Code,
  Command,
  Copy,
  Play,
  Scissors,
  Sparkle,
  TextCursorInput,
  WandSparkles,
  type LucideIcon,
} from "lucide-react";
import type { editor as MonacoEditorNs } from "monaco-editor";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

type Editor = MonacoEditorNs.IStandaloneCodeEditor;
type Item = { label: string; icon: LucideIcon; keys?: string; run: (editor: Editor) => void; needsSelection?: boolean; writes?: boolean };

const action = (id: string) => (editor: Editor) => {
  editor.focus();
  void editor.getAction(id)?.run();
};

/**
 * 02w: the SQL editor's right-click menu in LakeSpace's own menu, in place of
 * Monaco's. Ask Astro first (with a note on what it attaches), then the
 * editing actions, the clipboard and the command palette.
 */
export function EditorContextMenu({
  editor,
  anchor,
  onClose,
  onAskAstro,
  onRunSelection,
  schema,
  readOnly,
}: {
  editor: Editor;
  anchor: { x: number; y: number } | null;
  onClose: () => void;
  onAskAstro: () => void;
  onRunSelection: () => void;
  schema?: string | null;
  readOnly?: boolean;
}) {
  const [noteOpen, setNoteOpen] = useState(false);
  const selection = editor.getSelection();
  const hasSelection = Boolean(selection && !selection.isEmpty());
  const lines = selection && hasSelection ? `lines ${selection.startLineNumber}–${selection.endLineNumber}` : "the file";
  const groups: Item[][] = [
    [
      { label: "Change all occurrences", icon: TextCursorInput, keys: "⌘F2", run: action("editor.action.changeAll"), writes: true },
      { label: "Format selection", icon: WandSparkles, keys: "⌘K ⌘F", run: action("editor.action.formatSelection"), needsSelection: true, writes: true },
      { label: "Format SQL", icon: WandSparkles, keys: "⇧⌘F", run: action("format-sql"), writes: true },
      { label: "Toggle comment", icon: Code, keys: "⌘/", run: action("editor.action.commentLine"), writes: true },
    ],
    [
      { label: "Cut", icon: Scissors, keys: "⌘X", run: action("editor.action.clipboardCutAction"), needsSelection: true, writes: true },
      { label: "Copy", icon: Copy, keys: "⌘C", run: action("editor.action.clipboardCopyAction"), needsSelection: true },
      { label: "Paste", icon: ClipboardPaste, keys: "⌘V", run: action("editor.action.clipboardPasteAction"), writes: true },
    ],
    [{ label: "Command palette", icon: Command, keys: "F1", run: action("editor.action.quickCommand") }],
  ];

  return (
    <DropdownMenu
      open={anchor !== null}
      onOpenChange={(open) => {
        if (!open) {
          setNoteOpen(false);
          onClose();
        }
      }}
      modal={false}
    >
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden="true"
          className="pointer-events-none absolute size-0"
          style={{ left: anchor?.x ?? 0, top: anchor?.y ?? 0 }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="bottom" sideOffset={2} collisionPadding={8} className="w-[248px] p-1">
        {/* The note beside Ask Astro says what it attaches (02w). */}
        <Tooltip open={noteOpen}>
          <TooltipTrigger asChild>
            <DropdownMenuItem
              onSelect={onAskAstro}
              onFocus={() => setNoteOpen(true)}
              onBlur={() => setNoteOpen(false)}
              onPointerEnter={() => setNoteOpen(true)}
              onPointerLeave={() => setNoteOpen(false)}
            >
              <Sparkle aria-hidden="true" />
              Ask Astro
            </DropdownMenuItem>
          </TooltipTrigger>
          <TooltipContent
            side="right"
            align="start"
            sideOffset={12}
            className="w-[176px] flex-col items-start gap-0.5 rounded-lg border border-border bg-surface px-2.5 py-2 text-start text-foreground shadow-md max-sm:hidden"
          >
            <span className="type-caption-medium text-foreground">Attach the selection to Astro</span>
            <span className="type-caption text-muted-foreground">
              Opens Astro with {lines}, the file{schema ? ` and ${schema}` : ""} as context. Nothing runs.
            </span>
          </TooltipContent>
        </Tooltip>
        <DropdownMenuItem disabled={!hasSelection} onSelect={onRunSelection}>
          <Play aria-hidden="true" />
          Run selection
          <DropdownMenuShortcut>⌥↵</DropdownMenuShortcut>
        </DropdownMenuItem>
        {groups.map((group) => (
          <div key={group[0].label} className="contents">
            <DropdownMenuSeparator />
            {group.map((item) => {
              const Icon = item.icon;
              return (
                <DropdownMenuItem
                  key={item.label}
                  disabled={(item.needsSelection && !hasSelection) || (item.writes && readOnly)}
                  onSelect={() => item.run(editor)}
                >
                  <Icon aria-hidden="true" />
                  {item.label}
                  {item.keys ? <DropdownMenuShortcut>{item.keys}</DropdownMenuShortcut> : null}
                </DropdownMenuItem>
              );
            })}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
