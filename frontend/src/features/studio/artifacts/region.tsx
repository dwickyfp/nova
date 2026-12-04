/**
 * Editing one area (RULES §10b, AR9–AR9e): the marked area, the popover that
 * asks Astro about only that area, the right-click menu on a selection and
 * the faded outside while Astro works inside the outline.
 *
 * Geometry (studio_art.mjs): the settled area is a 2 px lake outline on an
 * 8 % lake fill with a 7 px handle; the popover is 376 wide, radius 12, at
 * the area's left + 24 and 10 below it; the menu is 252 wide.
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { DynamicIcon, type IconName } from "lucide-react/dynamic";
import {
  ArrowUp,
  AtSign,
  Hash,
  Info,
  Lightbulb,
  Palette,
  Pencil,
  Sparkle,
  SquareDashedMousePointer,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ArtifactRegion, ContextMenuAction, ViewportRect } from "./editor-contract";
import { AreaChip } from "./kit";

export const QUICK_ACTIONS: { label: string; icon: LucideIcon; prompt: string }[] = [
  { label: "Rewrite", icon: Pencil, prompt: "Rewrite this area." },
  { label: "Restyle", icon: Palette, prompt: "Restyle this area." },
  { label: "Explain", icon: Lightbulb, prompt: "Explain this area." },
  { label: "Fix numbers", icon: Hash, prompt: "Check and fix the numbers in this area." },
];

export function regionLabel(region: ArtifactRegion): string {
  return region.detail ? `${region.label} · ${region.detail}` : region.label;
}

/** The settled area: 2 px lake outline, 8 % lake fill, a 7 px handle at the bottom right. */
export function MarkedArea({ rect, handle = true }: { rect: ViewportRect; handle?: boolean }) {
  return (
    <>
      <div
        aria-hidden="true"
        data-testid="marked-area"
        className="pointer-events-none absolute border-2 border-lake bg-lake/8"
        style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
      />
      {handle ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute size-[7px] bg-lake"
          style={{ left: rect.x + rect.width - 4, top: rect.y + rect.height - 4 }}
        />
      ) : null}
    </>
  );
}

/**
 * Astro's working boundary: a dashed 1.5 px lake outline, radius 6, its tag
 * 26 above, and everything outside faded to 55 % surface.
 */
export function ConfinedArea({ rect, label }: { rect: ViewportRect; label: string }) {
  const { x, y, width: w, height: h } = rect;
  const fade = "pointer-events-none absolute bg-surface/55";
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden" data-testid="confined-area">
      <div className={fade} style={{ left: 0, top: 0, right: 0, height: Math.max(0, y) }} />
      <div className={fade} style={{ left: 0, top: y + h, right: 0, bottom: 0 }} />
      <div className={fade} style={{ left: 0, top: y, width: Math.max(0, x), height: h }} />
      <div className={fade} style={{ left: x + w, top: y, right: 0, height: h }} />
      <svg className="absolute overflow-visible" style={{ left: x, top: y, width: w, height: h }}>
        <rect x={0.75} y={0.75} width={Math.max(0, w - 1.5)} height={Math.max(0, h - 1.5)} rx={6}
          fill="none" className="stroke-lake" strokeWidth={1.5} strokeDasharray="6 4" />
      </svg>
      <span
        className="absolute inline-flex h-[22px] items-center gap-[5px] rounded-md bg-lake ps-1.5 pe-2 type-caption-medium text-primary-foreground"
        style={{ left: x, top: y - 26 }}
      >
        <Sparkle aria-hidden="true" className="size-[11px] fill-current" />
        {label}
      </span>
    </div>
  );
}

export type AskAstro = { region: ArtifactRegion; prompt: string };

/** "Ask Astro about this area": chip, prompt, quick actions, @ and Send. */
export function RegionPopover({
  region,
  style,
  onClose,
  onSend,
}: {
  region: ArtifactRegion;
  style: CSSProperties;
  onClose: () => void;
  onSend: (ask: AskAstro) => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [mentions, setMentions] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => input.current?.focus(), []);
  const send = (text: string) => {
    const value = text.trim();
    if (value) onSend({ region, prompt: value });
  };
  return (
    <div
      role="dialog"
      aria-label="Ask Astro about this area"
      data-testid="region-popover"
      className="absolute z-30 flex w-[376px] flex-col rounded-xl border border-border bg-popover text-popover-foreground shadow-(--shadow-popover)"
      style={style}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex h-[38px] items-center gap-1.5 ps-2.5 pe-1.5 pt-2">
        <AreaChip icon={SquareDashedMousePointer} label={regionLabel(region)} />
        <span className="flex-1" />
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      </div>
      <label className="sr-only" htmlFor="region-prompt">Ask Astro to change this area</label>
      <textarea
        id="region-prompt"
        ref={input}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            send(prompt);
          }
          if (event.key === "@") setMentions(true);
        }}
        placeholder="Ask Astro to change this area…"
        className="h-14 resize-none bg-transparent px-3 pt-2 pb-1.5 type-body text-foreground outline-none placeholder:text-disabled"
      />
      <div className="flex flex-wrap gap-1.5 px-3 pt-1 pb-2.5">
        {QUICK_ACTIONS.map(({ label, icon: Icon, prompt: quick }) => (
          <button
            key={label}
            type="button"
            onClick={() => send(quick)}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-border px-2 type-caption-medium text-ink-secondary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Icon aria-hidden="true" className="size-3 text-muted-foreground" />
            {label}
          </button>
        ))}
      </div>
      <div className="relative flex h-10 items-center gap-1 border-t border-border ps-1.5 pe-2">
        <Button
          type="button"
          variant={mentions ? "secondary" : "ghost"}
          size="icon-sm"
          aria-label="Mention"
          aria-expanded={mentions}
          onClick={() => setMentions((open) => !open)}
        >
          <AtSign aria-hidden="true" />
        </Button>
        <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground">
          Mention Astro, an agent or a semantic view
        </span>
        <button
          type="button"
          disabled={!prompt.trim()}
          onClick={() => send(prompt)}
          className="inline-flex h-[26px] items-center gap-1 rounded-[7px] bg-lake px-2 type-caption-medium text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:bg-emphasis"
        >
          Send
          <ArrowUp aria-hidden="true" className="size-3" />
        </button>
        {mentions ? (
          <MentionMenu
            onPick={(label) => {
              setPrompt((text) => `${text.replace(/@$/, "")}@${label} `);
              setMentions(false);
              input.current?.focus();
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The @ menu inside the popover. RULES §10b: mentions list Astro, agents,
 * semantic views and files, never tables. The lists come from the chat's
 * mention source; here only Astro is always present.
 */
function MentionMenu({ onPick }: { onPick: (label: string) => void }) {
  return (
    <div
      role="menu"
      aria-label="Mention"
      className="absolute top-full left-[112px] z-40 mt-1 w-[264px] rounded-[10px] border border-border bg-popover p-1 shadow-(--shadow-popover)"
    >
      <div className="px-2 pt-1 pb-0.5 type-caption text-muted-foreground">Assistant</div>
      <button
        type="button"
        role="menuitem"
        onClick={() => onPick("Astro")}
        className="flex h-7 w-full items-center gap-2 rounded-md px-2 type-body text-foreground outline-none hover:bg-muted focus-visible:bg-muted"
      >
        <Sparkle aria-hidden="true" className="size-3.5 text-lake" />
        <span className="flex-1 text-start">Astro</span>
        <span className="type-caption text-muted-foreground">Default</span>
      </button>
      <div className="mt-1 flex items-center gap-1.5 border-t border-border px-2 pt-1.5 pb-1 type-caption text-muted-foreground">
        <Info aria-hidden="true" className="size-3" />
        Tables are not listed. Mention a semantic view.
      </div>
    </div>
  );
}

/** The right-click menu on a selection (AR9c): "Ask Astro about this…" first, then the editor's items. */
export function RegionContextMenu({
  style,
  items,
  onAsk,
  onClose,
}: {
  style: CSSProperties;
  items: (ContextMenuAction | null)[];
  onAsk: () => void;
  onClose: () => void;
}) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  const itemClass =
    "flex h-7 w-full items-center gap-2 rounded-md px-2 type-body outline-none hover:bg-muted focus-visible:bg-muted disabled:opacity-50";
  return (
    <div
      role="menu"
      aria-label="Selection"
      data-testid="region-menu"
      className="absolute z-30 w-[252px] rounded-[10px] border border-border bg-popover p-1 shadow-(--shadow-popover)"
      style={style}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <button
        ref={first}
        type="button"
        role="menuitem"
        onClick={onAsk}
        className="flex h-[30px] w-full items-center gap-2 rounded-md bg-lake-subtle px-2 type-body-medium text-lake-strong outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Sparkle aria-hidden="true" className="size-3.5 text-lake" />
        <span className="flex-1 text-start">Ask Astro about this…</span>
        <span className="type-caption text-lake">⌘I</span>
      </button>
      {items.map((item, index) =>
        item === null ? (
          <div key={`d${index}`} role="separator" className="-mx-1 my-1 h-px bg-border" />
        ) : (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              item.run();
              onClose();
            }}
            className={cn(itemClass, item.danger ? "text-status-danger" : "text-foreground")}
          >
            <span className="flex size-3.5 shrink-0 items-center justify-center">
              {item.icon ? (
                <DynamicIcon
                  name={item.icon as IconName}
                  aria-hidden="true"
                  className={cn("size-3.5", item.danger ? "text-status-danger" : "text-ink-secondary")}
                />
              ) : null}
            </span>
            <span className="flex-1 text-start">{item.label}</span>
            {item.shortcut ? <span className="type-caption text-muted-foreground">{item.shortcut}</span> : null}
          </button>
        ),
      )}
    </div>
  );
}

