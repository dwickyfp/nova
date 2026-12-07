import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

/** How the SQL editor looks for this person, kept in this browser. */
export type EditorSettings = { fontSize: number; wordWrap: boolean; lineNumbers: boolean };

const KEY = "lakespace.workspaces.editor-settings";
const DEFAULTS: EditorSettings = { fontSize: 11, wordWrap: true, lineNumbers: true };
const SIZES = [11, 12, 13, 14, 16];
const listeners = new Set<() => void>();
let cached: { raw: string | null; value: EditorSettings } | null = null;

function read(): EditorSettings {
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    raw = null;
  }
  if (cached && cached.raw === raw) return cached.value;
  let value: EditorSettings;
  try {
    const parsed = raw ? (JSON.parse(raw) as Partial<EditorSettings>) : {};
    value = {
      fontSize: SIZES.includes(Number(parsed.fontSize)) ? Number(parsed.fontSize) : DEFAULTS.fontSize,
      wordWrap: typeof parsed.wordWrap === "boolean" ? parsed.wordWrap : DEFAULTS.wordWrap,
      lineNumbers: typeof parsed.lineNumbers === "boolean" ? parsed.lineNumbers : DEFAULTS.lineNumbers,
    };
  } catch {
    value = DEFAULTS;
  }
  cached = { raw, value };
  return value;
}

function write(next: EditorSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Private windows may refuse storage: the change still applies until reload.
    cached = { raw: JSON.stringify(next), value: next };
  }
  listeners.forEach((listener) => listener());
}

export function useEditorSettings(): EditorSettings {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
    () => DEFAULTS,
  );
}

/** Editor settings (frame 02k → Editor settings): text size, wrapping and line numbers. */
export function EditorSettingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const settings = useEditorSettings();
  const set = (patch: Partial<EditorSettings>) => write({ ...settings, ...patch });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Editor settings</DialogTitle>
          <DialogDescription>How SQL files look in this browser.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col">
          <div className="flex h-10 items-center gap-3">
            <span className="flex-1 type-body text-foreground">Text size</span>
            <Select value={String(settings.fontSize)} onValueChange={(value) => set({ fontSize: Number(value) })}>
              <SelectTrigger size="sm" aria-label="Text size" className="w-24">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SIZES.map((size) => (
                  <SelectItem key={size} value={String(size)}>
                    {size} px
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label className="flex h-10 items-center gap-3">
            <span className="flex-1 type-body text-foreground">Wrap long lines</span>
            <Switch checked={settings.wordWrap} onCheckedChange={(wordWrap) => set({ wordWrap })} />
          </label>
          <label className="flex h-10 items-center gap-3">
            <span className="flex-1 type-body text-foreground">Line numbers</span>
            <Switch checked={settings.lineNumbers} onCheckedChange={(lineNumbers) => set({ lineNumbers })} />
          </label>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => write(DEFAULTS)}>
            Reset
          </Button>
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
