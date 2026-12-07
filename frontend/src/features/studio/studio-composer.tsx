import { useId, useRef, useState } from "react";
import { ArrowUp, BrainCircuit, ChevronDown, X, type LucideIcon } from "lucide-react";
import { Popover, PopoverAnchor } from "@/components/ui/popover";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { Agent } from "@/features/agents/api";
import type { SelectedModel } from "@/features/assistant/assistant-provider";
import { SKILL_AUTHOR_ID } from "./skill-document";
import { ACCEPTED_EXTENSIONS, MAX_BINARY_BYTES, MAX_FILES, readingMeta, type FileInProgress, type PendingAttachment } from "./studio-attachments";
import { AttachMenu, FileCard, MemoryIndicator, ModelPicker, PHONE_PILL, PILL } from "./composer-parts";
import { ComposerMenu, mentionQuery, menuOptionId, PhoneMentionSheet, slashQuery, useMentionItems, useSkillItems, type MenuItem } from "./composer-menus";
import { useIsMobile } from "@/hooks/use-mobile";
import { MyFilesPicker } from "./composer-file-picker";
import { StagePicker } from "./composer-stage-picker";
import { stageAttachApi, stageKeys, type StagePick } from "./stage-attach";
import { fileSize, myFilesApi, fileKeys, type MyFile } from "./files/api";
import { useQuery } from "@tanstack/react-query";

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
        <button type="button" disabled={disabled} aria-label={`Agent: ${agent?.name ?? "none"}`} className={cn(PILL, PHONE_PILL)}>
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


/** What a pending attachment's card says under its name. */
function attachmentMeta(item: PendingAttachment): string {
  if (item.fromMyFiles !== undefined) return item.fromMyFiles ? `From My files · ${item.fromMyFiles}` : "From My files";
  if (item.fromStage) return `From @${item.fromStage} · ${fileSize(item.sizeBytes)}`;
  const kind = item.mediaType === "application/pdf"
    ? "PDF"
    : item.mediaType.startsWith("image/")
      ? "Image"
      : (item.name.split(".").pop() ?? "Text").toUpperCase();
  return `${kind} · ${fileSize(item.sizeBytes)}`;
}

/**
 * The Studio composer (frames L1–L3b, F4–F4c): the message box over a toolbar
 * of Attach, the agent and model pills, the memory indicator and Send. "/"
 * opens the skills menu and "@" the semantic views and files menu; both run
 * from the keyboard while focus stays in the message box.
 */
export const Composer = ({
  ref,
  value,
  onChange,
  onKeyDown,
  onSend,
  onStop,
  readingFiles,
  filesInProgress = [],
  onDismissFile,
  onRetryFile,
  attachments,
  onAddFiles,
  onAttachMyFiles,
  onAttachStageFiles,
  onRemoveAttachment,
  streaming,
  awaitingAnswer = false,
  disabled,
  agent,
  agents,
  onSelectAgent,
  model = null,
  onModel,
  onOpenMemory,
  onManageSkills,
  threadId = null,
  role = null,
  sendDisabled = false,
  agentPicker = true,
  note = "Astro can make mistakes. Double-check what matters.",
  placeholder = "Ask a question about your data",
  context = null,
}: {
  placeholder?: string;
  /**
   * What the message is about, shown as a chip above the text (AR2, AR10b):
   * the open artifact, or the area marked in it. Removing it clears the area.
   */
  context?: { icon: LucideIcon; label: string; detail?: string | null; tone: "area" | "mention"; onRemove?: () => void } | null;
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
  onStop: () => void;
  readingFiles: boolean;
  /** L3b: files still being read, and files that were not added. */
  filesInProgress?: FileInProgress[];
  onDismissFile?: (id: string) => void;
  onRetryFile?: (id: string) => void;
  attachments: PendingAttachment[];
  onAddFiles: (files: FileList | File[]) => void;
  /** Attach files kept in My files; absent where My files is not offered. */
  onAttachMyFiles?: (files: MyFile[]) => void;
  /** Attach files from stages the active role can read (F4, M3); absent where stages are not offered. */
  onAttachStageFiles?: (picks: StagePick[]) => void;
  onRemoveAttachment: (id: string) => void;
  streaming: boolean;
  /**
   * The run is paused on a question to the person (L8): the composer rests as
   * Send, and the question's card is where the run goes on or is skipped.
   */
  awaitingAnswer?: boolean;
  disabled: boolean;
  agent: Agent | null;
  agents: Agent[];
  onSelectAgent: (id: string) => void;
  /** The model for the next message; null lets the agent's default answer. Absent hides the picker. */
  model?: SelectedModel;
  onModel?: (model: SelectedModel) => void;
  /** Opens Capabilities › Memory; absent hides the memory indicator. */
  onOpenMemory?: () => void;
  /** Opens Capabilities › Skills from the "/" menu. */
  onManageSkills?: () => void;
  threadId?: string | null;
  /** The active role, named in the "@" menu's footer. */
  role?: string | null;
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const [activeState, setActiveState] = useState({ key: "", index: 0 });
  const [picking, setPicking] = useState(false);
  const [pickingStage, setPickingStage] = useState(false);
  const slash = slashQuery(value);
  const mention = slash === null ? mentionQuery(value, caret) : null;
  const kind = slash !== null ? "skills" : mention ? "mention" : null;
  const skillItems = useSkillItems(focused ? slash : null);
  const phone = useIsMobile();
  // M4: on a phone the mention list is a sheet, which keeps open while its search field has focus.
  const phoneMention = phone && kind === "mention" && !disabled && dismissedAt !== value;
  const mentionItems = useMentionItems((focused || phoneMention) && mention ? mention.query : null, threadId);
  const items: MenuItem[] = kind === "skills" ? skillItems : kind === "mention" ? mentionItems : [];
  const menuOpen = focused && !disabled && kind !== null && dismissedAt !== value && !phoneMention;
  const key = `${kind}:${slash ?? mention?.query ?? ""}`;
  const active = activeState.key === key ? Math.min(activeState.index, Math.max(items.length - 1, 0)) : 0;
  const setActive = (index: number) => setActiveState({ key, index });
  const room = MAX_FILES - attachments.length;
  const myFiles = useQuery({
    queryKey: fileKeys.list,
    queryFn: ({ signal }) => myFilesApi.list(signal),
    enabled: Boolean(onAttachMyFiles),
    staleTime: 30_000,
  });
  // F4/M3: whether this workspace reads stage files into a chat, and its limit.
  const stageReads = useQuery({
    queryKey: stageKeys.availability,
    queryFn: ({ signal }) => stageAttachApi.availability(signal),
    enabled: Boolean(onAttachStageFiles),
    staleTime: 60_000,
  });
  const stageUnavailable = stageReads.data && !stageReads.data.available
    ? (stageReads.data.reason ?? "Files cannot be read from a stage into a chat on this workspace yet")
    : null;
  // M3 names the readable stages in the phone sheet's row.
  const stages = useQuery({
    queryKey: stageKeys.list,
    queryFn: ({ signal }) => stageAttachApi.stages(signal),
    enabled: Boolean(onAttachStageFiles) && phone && stageReads.data?.available === true,
    staleTime: 30_000,
  });
  const stoppable = streaming && !awaitingAnswer;
  // While a question waits, files and the model can be readied for the next message.
  const preparing = disabled || stoppable || readingFiles;

  const choose = (item: MenuItem) => {
    if (item.pick.kind === "file") {
      if (mention) {
        const next = value.slice(0, mention.start) + value.slice(mention.start + 1 + mention.query.length);
        onChange(next.replace(/ {2,}/g, " "));
        setCaret(mention.start);
      }
      onAttachMyFiles?.([item.pick.file]);
    } else if (kind === "mention" && mention) {
      const next = value.slice(0, mention.start) + item.pick.text + value.slice(mention.start + 1 + mention.query.length);
      onChange(next);
      setCaret(mention.start + item.pick.text.length);
    } else {
      onChange(item.pick.text);
      setCaret(item.pick.text.length);
    }
    ref.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen && !e.nativeEvent.isComposing) {
      const count = items.length;
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && count) {
        e.preventDefault();
        setActive((active + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
        return;
      }
      if (((e.key === "Enter" && !e.shiftKey) || (e.key === "Tab" && !e.shiftKey)) && count) {
        e.preventDefault();
        choose(items[active]);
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
    <div className="mx-auto flex w-full max-w-[720px] flex-col items-center gap-1.5 max-lg:gap-3">
      <Popover open={menuOpen} onOpenChange={(open) => !open && setDismissedAt(value)}>
      <PopoverAnchor asChild>
      {/* SPEC composer: radius 14, padding 12 10 10 14, a text area at least
          three rows high over the toolbar. */}
      <div ref={boxRef} className="flex w-full flex-col gap-2 overflow-hidden rounded-3xl border border-input bg-surface pt-3 pe-2.5 pb-2.5 ps-3.5 shadow-(--shadow-surface) transition-colors focus-within:border-lake max-lg:gap-0.5 max-lg:rounded-[20px] max-lg:pt-2 max-lg:pe-1.5 max-lg:pb-1.5 max-lg:ps-3 max-lg:shadow-none">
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
        <input
          ref={photoInputRef}
          type="file"
          aria-label="Take a photo"
          className="sr-only"
          tabIndex={-1}
          accept="image/*"
          capture="environment"
          onChange={(event) => {
            if (event.currentTarget.files?.length) onAddFiles(event.currentTarget.files);
            event.currentTarget.value = "";
          }}
        />
        {context ? (
          <div className="flex min-w-0 items-center gap-1.5" data-testid="composer-context">
            <span
              className={cn(
                "inline-flex h-[22px] min-w-0 max-w-full items-center gap-[5px] rounded-md type-caption-medium",
                context.tone === "area"
                  ? "bg-lake-subtle ps-[7px] text-lake-strong"
                  : "border border-border bg-muted ps-[5px] text-foreground",
                context.onRemove ? "pe-0.5" : "pe-[7px]",
              )}
            >
              <context.icon aria-hidden="true" className={cn("size-3 shrink-0", context.tone === "area" ? "text-lake" : "text-ink-secondary")} />
              <span className="truncate">{context.label}</span>
              {context.detail ? <span className="shrink-0 font-normal opacity-80">· {context.detail}</span> : null}
              {context.onRemove ? (
                <button
                  type="button"
                  aria-label={`Remove ${context.label}`}
                  onClick={context.onRemove}
                  className="flex size-[18px] shrink-0 items-center justify-center rounded-[4px] hover:bg-black/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:hover:bg-white/10 max-sm:size-11"
                >
                  <X aria-hidden="true" className="size-3" />
                </button>
              ) : null}
            </span>
          </div>
        ) : null}
        {attachments.length || filesInProgress.length ? (
          <div className="flex flex-wrap gap-2" aria-label="Files ready to send">
            {attachments.map((item) => (
              <FileCard
                key={item.id}
                name={item.name}
                meta={attachmentMeta(item)}
                disabled={streaming}
                onRemove={() => onRemoveAttachment(item.id)}
              />
            ))}
            {filesInProgress.map((item) =>
              item.state === "reading" ? (
                <FileCard
                  key={item.id}
                  name={item.name}
                  meta={readingMeta(item.loaded, item.total)}
                  progress={item.total ? item.loaded / item.total : 0}
                />
              ) : (
                <FileCard
                  key={item.id}
                  name={item.name}
                  meta={item.meta}
                  error
                  onRetry={item.file && onRetryFile ? () => onRetryFile(item.id) : undefined}
                  onRemove={onDismissFile ? () => onDismissFile(item.id) : undefined}
                />
              ),
            )}
          </div>
        ) : null}
        <span role="status" className="sr-only">
          {filesInProgress.filter((item) => item.state === "refused").map((item) => item.state === "refused" ? item.message : "").join(" ")}
        </span>
        <textarea
          ref={ref}
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={handleKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          aria-label="Message Astro"
          aria-autocomplete="list"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? listId : undefined}
          aria-activedescendant={menuOpen && items.length ? menuOptionId(listId, active) : undefined}
          placeholder={placeholder}
          rows={1}
          disabled={disabled}
          className="min-h-12 max-h-36 w-full shrink-0 resize-none bg-transparent pt-0.5 pe-1 type-body text-foreground max-lg:min-h-[34px] max-lg:py-1.5 max-lg:pe-1.5 max-lg:text-[16px] max-lg:leading-[22px] outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
        <div className="flex h-7 min-w-0 items-center gap-1.5 max-lg:h-11 max-lg:gap-0.5">
          <AttachMenu
            disabled={preparing || room <= 0}
            myFilesCount={onAttachMyFiles ? (myFiles.data?.files?.length ?? null) : null}
            onUpload={() => fileInputRef.current?.click()}
            onPhoto={() => photoInputRef.current?.click()}
            onMyFiles={onAttachMyFiles ? () => setPicking(true) : undefined}
            stageNames={stages.data ? stages.data.stages.map((stage) => stage.name) : null}
            stageUnavailable={stageUnavailable}
            onStage={onAttachStageFiles ? () => setPickingStage(true) : undefined}
          />

          {agentPicker ? (
            <AgentPicker agent={agent} agents={agents}
              disabled={streaming || readingFiles}
              onSelectAgent={onSelectAgent} />
          ) : null}
          {onModel ? <ModelPicker model={model} onModel={onModel} disabled={stoppable || readingFiles} /> : null}

          <div className="flex-1" />
          {onOpenMemory ? <MemoryIndicator onOpen={onOpenMemory} /> : null}
          <button
            type="button"
            onClick={stoppable ? onStop : onSend}
            disabled={disabled || sendDisabled || readingFiles || awaitingAnswer || (!stoppable && !value.trim() && !attachments.length)}
            aria-label={stoppable ? "Stop" : "Send"}
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-md transition-colors max-lg:size-11 max-lg:rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none",
              stoppable
                ? "bg-ink text-background"
                : "bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground",
            )}
          >
            {stoppable ? (
              <span aria-hidden="true" className="size-[9px] rounded-[2px] bg-current" />
            ) : (
              <ArrowUp aria-hidden="true" className="size-[15px]" />
            )}
          </button>
        </div>
      </div>
      </PopoverAnchor>
      {menuOpen && kind ? (
        <ComposerMenu
          kind={kind}
          listId={listId}
          items={items}
          active={active}
          query={slash ?? mention?.query ?? ""}
          role={role}
          onActiveChange={setActive}
          onChoose={choose}
          onManageSkills={onManageSkills}
          anchorRef={boxRef}
        />
      ) : null}
      </Popover>
      {phone && mention ? (
        <PhoneMentionSheet
          open={phoneMention}
          query={mention.query}
          items={mentionItems}
          onQuery={(query) => {
            const end = mention.start + 1 + mention.query.length;
            onChange(value.slice(0, mention.start + 1) + query + value.slice(end));
            setCaret(mention.start + 1 + query.length);
          }}
          onChoose={choose}
          onClose={() => setDismissedAt(value)}
        />
      ) : null}
      <p className="sr-only" aria-live="polite">
        {menuOpen
          ? `${items.length} ${items.length === 1 ? "choice" : "choices"} available. Use the up and down arrows to choose, Enter to insert.`
          : ""}
      </p>
      {note ? (
        // Phones draw no note under the composer (M1–M6); the screen is too short for it.
        <p className="type-caption text-muted-foreground max-sm:hidden">
          {stoppable ? "Stop keeps what is done so far. Running queries are cancelled." : note}
        </p>
      ) : null}
      {onAttachMyFiles ? (
        <MyFilesPicker open={picking} onOpenChange={setPicking} limit={Math.max(room, 0)} onAttach={onAttachMyFiles} />
      ) : null}
      {onAttachStageFiles ? (
        <StagePicker open={pickingStage} onOpenChange={setPickingStage} limit={Math.max(room, 0)}
          maxBytes={stageReads.data?.max_bytes ?? MAX_BINARY_BYTES} onAttach={onAttachStageFiles} />
      ) : null}
    </div>
  );
};

Composer.displayName = "Composer";
