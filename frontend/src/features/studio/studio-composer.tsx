import { useId, useMemo, useRef, useState } from "react";
import { ArrowUp, BrainCircuit, ChevronDown, FileText, ImageIcon, Paperclip, Telescope, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor } from "@/components/ui/popover";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { Agent } from "@/features/agents/api";
import { SKILL_AUTHOR_ID } from "./skill-document";
import { StudioCommandMenu } from "./studio-command-menu";
import { commandOptionId, commandQuery, matchCommands, type StudioCommand } from "./studio-commands";
import { ACCEPTED_EXTENSIONS, MAX_FILES, type PendingAttachment } from "./studio-attachments";

function AgentPicker({
  agent,
  agents,
  onSelectAgent,
  disabled,
}: {
  agent: Agent | null;
  agents: Agent[];
  onSelectAgent: (id: string) => void;
  disabled: boolean;
}) {
  if (agent?.agent_id === SKILL_AUTHOR_ID) {
    return (
      <span className="flex h-[26px] items-center gap-[5px] rounded-(--radius-nav) border border-border ps-[7px] pe-2 type-caption text-ink-secondary">
        <BrainCircuit aria-hidden="true" className="size-[13px] text-lake" />
        Skill creator
      </span>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className="flex h-[26px] min-w-0 items-center gap-[5px] rounded-(--radius-nav) border border-border bg-surface ps-[7px] pe-1.5 type-caption text-ink-secondary transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60"
        >
          <BrainCircuit aria-hidden="true" className="size-[13px] shrink-0 text-lake" />
          <span className="truncate">{agent?.name ?? "Select an agent"}</span>
          <ChevronDown aria-hidden="true" className="size-[11px] shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel>Agents</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {agents.length === 0 ? (
          <DropdownMenuItem disabled>No agents available</DropdownMenuItem>
        ) : (
          agents.map((a) => (
            <DropdownMenuItem key={a.agent_id} onSelect={() => onSelectAgent(a.agent_id)}>
              <BrainCircuit aria-hidden="true" />
              {a.name}
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}


export const Composer = ({
  ref,
  value,
  onChange,
  onKeyDown,
  onSend,
  onResearch,
  onStop,
  readingFiles,
  attachments,
  onAddFiles,
  onRemoveAttachment,
  streaming,
  disabled,
  agent,
  agents,
  onSelectAgent,
  sendDisabled = false,
  agentPicker = true,
  note = "Astro can make mistakes. Double-check what matters.",
}: {
  /** The line under the composer; null hides it (the welcome page). */
  note?: string | null;
  sendDisabled?: boolean;
  /** False where Astro picks the agent itself (the Dataviz assistant). */
  agentPicker?: boolean;
  ref: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (v: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onSend: () => void;
  /** Present when the agent can run Deep research on the typed question. */
  onResearch?: () => void;
  onStop: () => void;
  readingFiles: boolean;
  attachments: PendingAttachment[];
  onAddFiles: (files: FileList) => void;
  onRemoveAttachment: (id: string) => void;
  streaming: boolean;
  disabled: boolean;
  agent: Agent | null;
  agents: Agent[];
  onSelectAgent: (id: string) => void;
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [focused, setFocused] = useState(false);
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const [activeState, setActiveState] = useState({ query: "", index: 0 });
  const query = commandQuery(value);
  const matches = useMemo(() => (query === null ? [] : matchCommands(query)), [query]);
  const menuOpen = focused && !disabled && matches.length > 0 && dismissedAt !== value;
  const active =
    activeState.query === query ? Math.min(activeState.index, matches.length - 1) : 0;
  const setActive = (index: number) => setActiveState({ query: query ?? "", index });

  const choose = (command: StudioCommand) => {
    onChange(`${command.name} `);
    ref.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen && !e.nativeEvent.isComposing) {
      const count = matches.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((active + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || (e.key === "Tab" && !e.shiftKey)) {
        e.preventDefault();
        choose(matches[active]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedAt(value);
        return;
      }
    }
    onKeyDown(e);
  };

  return (
    <div className="mx-auto flex w-full max-w-[720px] flex-col items-center gap-1.5">
      <Popover open={menuOpen} onOpenChange={(open) => !open && setDismissedAt(value)}>
      <PopoverAnchor asChild>
      {/* SPEC composer: radius 14, padding 12 10 10 14, a text area at least
          three rows high over the toolbar. */}
      <div ref={boxRef} className="flex w-full flex-col gap-2 overflow-hidden rounded-3xl border border-input bg-surface pt-3 pe-2.5 pb-2.5 ps-3.5 shadow-(--shadow-surface) transition-colors focus-within:border-lake">
        <input
          ref={fileInputRef}
          type="file"
          aria-label="Choose files"
          className="sr-only"
          tabIndex={-1}
          accept={ACCEPTED_EXTENSIONS.join(",")}
          multiple
          onChange={(event) => {
            if (event.currentTarget.files?.length) onAddFiles(event.currentTarget.files);
            event.currentTarget.value = "";
          }}
        />
        {attachments.length ? (
          <div className="flex flex-wrap gap-2" aria-label="Files ready to send">
            {attachments.map((item) => (
              <span key={item.id} className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-sm border border-border bg-surface ps-2 pe-1 type-caption text-foreground">
                {item.mediaType.startsWith("image/") ? (
                  <ImageIcon aria-hidden="true" className="size-3.5 shrink-0" />
                ) : (
                  <FileText aria-hidden="true" className="size-3.5 shrink-0" />
                )}
                <span className="max-w-40 truncate" title={item.name}>{item.name}</span>
                <button type="button" aria-label={`Remove ${item.name}`} disabled={streaming} onClick={() => onRemoveAttachment(item.id)} className="rounded-xs p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40">
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <textarea
          ref={ref}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          aria-label="Message Astro"
          aria-autocomplete="list"
          aria-controls={menuOpen ? listId : undefined}
          aria-activedescendant={menuOpen ? commandOptionId(listId, active) : undefined}
          placeholder="Ask a question about your data"
          rows={1}
          disabled={disabled}
          className="min-h-12 max-h-36 w-full shrink-0 resize-none bg-transparent pt-0.5 pe-1 type-body text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
        <div className="flex h-7 items-center gap-1 max-sm:h-11">
          <Button
            variant="ghost"
            size="icon"
            className="size-7 rounded-(--radius-nav) text-ink-secondary max-sm:size-11"
            disabled={disabled || streaming || readingFiles || attachments.length >= MAX_FILES}
            aria-label="Add file"
            title="Add text, PDF, or image (up to 3 files)"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip aria-hidden="true" className="size-3.5" />
          </Button>

          {agentPicker ? (
            <AgentPicker agent={agent} agents={agents}
              disabled={streaming || readingFiles}
              onSelectAgent={onSelectAgent} />
          ) : null}

          <div className="flex-1" />
          {onResearch ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-[26px] text-ink-secondary max-sm:size-11"
              disabled={disabled || value.trim().length < 3}
              title="Break the question into several investigations and write a report. Takes a few minutes."
              onClick={onResearch}
            >
              <Telescope aria-hidden="true" className="size-[13px]" />
              <span className="hidden type-caption sm:inline">Deep research</span>
            </Button>
          ) : null}
          <button
            type="button"
            onClick={streaming ? onStop : onSend}
            disabled={disabled || sendDisabled || readingFiles || (!streaming && !value.trim() && !attachments.length)}
            aria-label={streaming ? "Stop" : "Send"}
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-md transition-colors max-sm:size-11 max-sm:rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none",
              streaming
                ? "bg-ink text-background"
                : "bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground",
            )}
          >
            {streaming ? (
              <span aria-hidden="true" className="size-[9px] rounded-[2px] bg-current" />
            ) : (
              <ArrowUp aria-hidden="true" className="size-[15px]" />
            )}
          </button>
        </div>
      </div>
      </PopoverAnchor>
      {menuOpen ? (
        <StudioCommandMenu
          listId={listId}
          commands={matches}
          active={active}
          onActiveChange={setActive}
          onChoose={choose}
          anchorRef={boxRef}
        />
      ) : null}
      </Popover>
      <p className="sr-only" aria-live="polite">
        {menuOpen
          ? `${matches.length} ${matches.length === 1 ? "command" : "commands"} available. Use the up and down arrows to choose, Enter to insert.`
          : ""}
      </p>
      {note ? <p className="type-caption text-muted-foreground">{note}</p> : null}
    </div>
  );
};

Composer.displayName = "Composer";
