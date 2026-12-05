import { useEffect, useRef, useState } from "react";
import { ArrowUp, FileCode, FileText, ImageIcon, Paperclip, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { SelectedModel } from "./assistant-provider";
import { ModelSelector } from "./model-selector";
import {
  ACCEPTED_EXTENSIONS,
  MAX_FILES,
  readAttachment,
  type PendingAttachment,
} from "@/features/studio/studio-attachments";
import type { SentFile } from "./stream-client";
import type { AttachedQuery } from "./query-attach";

export type AssistantComposerProps = {
  onSendMessage?: (message: string, files?: SentFile[]) => void;
  /** True while a turn is streaming; swaps Send for Stop. */
  streaming?: boolean;
  onStop?: () => void;
  disabled?: boolean;
  selectedModel?: SelectedModel;
  onSelectModel?: (model: SelectedModel) => void;
  /** Queries attached from the workspace, shown as badges above the textarea. */
  attachments?: AttachedQuery[];
  onRemoveAttachment?: (id: string) => void;
  /** Placeholder naming what Astro is looking at. */
  placeholder?: string;
  /**
   * 02b: one 34 px row beside a workspace file, with only the message and
   * Send. Attached queries still show above it.
   */
  compact?: boolean;
};

const chip =
  "inline-flex h-[26px] max-w-full items-center gap-[5px] rounded-(--radius-nav) border border-border bg-subtle ps-[7px] pe-1";
const chipRemove =
  "grid size-[18px] shrink-0 place-items-center rounded-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/**
 * The message composer. A single bordered card holds the auto-growing textarea
 * and a footer row with the model selector and the send/stop
 * control, matching the familiar "prompt box" shape rather than a bare textarea
 * beside a button. The textarea uses `field-sizing-content`, so it grows with
 * the message up to a cap and then scrolls. Attached queries appear as removable
 * badges above the textarea, so an attachment is visible without occupying the
 * message itself.
 */
export function AssistantComposer({
  onSendMessage,
  streaming,
  onStop,
  disabled,
  selectedModel,
  onSelectModel,
  attachments,
  onRemoveAttachment,
  placeholder = "Ask a question or describe a query",
  compact,
}: AssistantComposerProps) {
  const [value, setValue] = useState("");
  const [files, setFiles] = useState<PendingAttachment[]>([]);
  const [readingFiles, setReadingFiles] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const canSend =
    (Boolean(value.trim()) || files.length > 0) &&
    !streaming &&
    !disabled &&
    !readingFiles &&
    Boolean(onSendMessage);
  const attached = attachments ?? [];
  // 02x: a newly attached selection leaves the caret waiting in the text area.
  const attachedCount = attached.length;
  const lastAttachedCount = useRef(attachedCount);
  useEffect(() => {
    if (attachedCount > lastAttachedCount.current) fieldRef.current?.focus();
    lastAttachedCount.current = attachedCount;
  }, [attachedCount]);

  const addFiles = async (list: FileList) => {
    setFileError(null);
    const room = MAX_FILES - files.length;
    if (list.length > room) setFileError(`Attach up to ${MAX_FILES} files.`);
    setReadingFiles(true);
    const read: PendingAttachment[] = [];
    for (const file of Array.from(list).slice(0, room)) {
      try {
        read.push(await readAttachment(file));
      } catch (error) {
        setFileError(error instanceof Error ? error.message : "The file could not be read.");
      }
    }
    setFiles((current) => [...current, ...read].slice(0, MAX_FILES));
    setReadingFiles(false);
  };

  const submit = () => {
    const message = value.trim();
    if ((!message && !files.length) || streaming || disabled || readingFiles || !onSendMessage)
      return;
    if (files.length) {
      onSendMessage(
        message,
        files.map(({ name, content, mediaType }) => ({ name, content, mediaType })),
      );
    } else {
      onSendMessage(message);
    }
    setValue("");
    setFiles([]);
    setFileError(null);
    fieldRef.current?.focus();
  };

  if (compact) {
    return (
      <div className="flex shrink-0 flex-col gap-1.5 px-3.5 pb-3.5">
        {attached.length > 0 ? (
          <div className="flex flex-wrap gap-1.5" aria-label="Attached queries" role="group">
            {attached.map((attachment) => (
              <span key={attachment.id} className={chip} title={attachment.sql}>
                <FileCode aria-hidden="true" className="size-3 shrink-0 text-lake" />
                <span className="truncate type-caption-medium text-foreground">
                  {attachment.fileName || "selection"}
                </span>
                {onRemoveAttachment ? (
                  <button
                    type="button"
                    className={chipRemove}
                    aria-label={`Remove ${attachment.fileName || "attached query"}`}
                    onClick={() => onRemoveAttachment(attachment.id)}
                  >
                    <X aria-hidden="true" className="size-[11px]" />
                  </button>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}
        <div
          className={cn(
            "flex min-h-[34px] items-end gap-1.5 rounded-(--radius-menu) border border-input bg-surface ps-2.5 pe-1 py-1 transition-colors",
            "focus-within:border-lake focus-within:shadow-[0_0_0_0.5px_var(--accent-lake)]",
            disabled && "opacity-60",
          )}
        >
          <textarea
            ref={fieldRef}
            name="assistant-message"
            rows={1}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={streaming ? "Astro is working. You can still type." : placeholder}
            aria-label="Message Astro"
            disabled={disabled || !onSendMessage}
            className="field-sizing-content max-h-40 min-h-[26px] flex-1 resize-none bg-transparent py-[3px] type-body leading-5 text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
          />
          {streaming ? (
            <Button type="button" variant="secondary" size="icon-sm" className="shrink-0 max-sm:size-11" onClick={onStop} aria-label="Stop generating">
              <span aria-hidden="true" className="size-[9px] rounded-[2px] bg-foreground" />
            </Button>
          ) : (
            <Button type="button" variant="secondary" size="icon-sm" className="shrink-0 max-sm:size-11" disabled={!canSend} onClick={submit} aria-label="Send message">
              <ArrowUp aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    // A1 composer area: padding 6 12 10 12, gap 6; the note sits under it.
    <div className="flex shrink-0 flex-col gap-1.5 px-3 pt-1.5 pb-2.5">
      {disabled ? (
        <p className="type-caption text-muted-foreground">
          The assistant backend is not connected yet. This panel is read-only
          until it is.
        </p>
      ) : null}
      <div
        className={cn(
          "@container/composer flex flex-col gap-1.5 rounded-xl border border-input bg-surface p-2 transition-colors",
          "focus-within:border-lake focus-within:shadow-[0_0_0_0.5px_var(--accent-lake)]",
          disabled && "opacity-60",
        )}
      >
        <input
          ref={fileInputRef}
          type="file"
          hidden
          accept={ACCEPTED_EXTENSIONS.join(",")}
          multiple
          aria-label="Choose files to attach"
          onChange={(event) => {
            if (event.currentTarget.files?.length) void addFiles(event.currentTarget.files);
            event.currentTarget.value = "";
          }}
        />
        {files.length > 0 || attached.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {attached.length > 0 ? (
              <div className="contents" aria-label="Attached queries" role="group">
                {attached.map((attachment) => (
                  <span key={attachment.id} className={chip} title={attachment.sql}>
                    <FileCode aria-hidden="true" className="size-3 shrink-0 text-lake" />
                    <span className="truncate type-caption-medium text-foreground">
                      {attachment.fileName || "selection"}
                    </span>
                    <span className="shrink-0 type-caption text-muted-foreground tabular-nums">
                      {attachment.startLine === attachment.endLine
                        ? `line ${attachment.startLine}`
                        : `lines ${attachment.startLine}–${attachment.endLine}`}
                      {attachment.schema ? ` · ${attachment.schema}` : ""}
                    </span>
                    {onRemoveAttachment ? (
                      <button
                        type="button"
                        className={chipRemove}
                        aria-label={`Remove ${attachment.fileName || "attached query"}`}
                        onClick={() => onRemoveAttachment(attachment.id)}
                      >
                        <X aria-hidden="true" className="size-[11px]" />
                      </button>
                    ) : null}
                  </span>
                ))}
              </div>
            ) : null}
            {files.length > 0 ? (
              <div className="contents" aria-label="Files ready to send" role="group">
                {files.map((file) => (
                  <span key={file.id} className={chip}>
                    {file.mediaType.startsWith("image/") ? (
                      <ImageIcon aria-hidden="true" className="size-3 shrink-0 text-lake" />
                    ) : (
                      <FileText aria-hidden="true" className="size-3 shrink-0 text-lake" />
                    )}
                    <span className="max-w-40 truncate type-caption-medium text-foreground" title={file.name}>
                      {file.name}
                    </span>
                    <button
                      type="button"
                      className={chipRemove}
                      aria-label={`Remove ${file.name}`}
                      disabled={streaming}
                      onClick={() => setFiles((current) => current.filter((item) => item.id !== file.id))}
                    >
                      <X aria-hidden="true" className="size-[11px]" />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        {/* At least three rows (60 px), growing to eight (160 px) before it
            scrolls (RULES §10d). */}
        <textarea
          ref={fieldRef}
          name="assistant-message"
          rows={3}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={streaming ? "Astro is working. You can still type." : placeholder}
          aria-label="Message Astro"
          disabled={disabled || !onSendMessage}
          className={cn(
            "field-sizing-content max-h-40 min-h-[60px] w-full resize-none bg-transparent px-1 pt-0.5 type-body leading-5 text-foreground",
            "outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed",
          )}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
        />
        {/* A narrow panel shows the model picker as an icon (its name stays
            on the control for screen readers), so no label is cut mid-word. */}
        <div className="flex h-[26px] items-center gap-0.5 [&_[data-slot=select-value]]:hidden @[18rem]/composer:[&_[data-slot=select-value]]:inline">
          {onSendMessage ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="rounded-(--radius-nav) max-sm:size-11"
              disabled={disabled || streaming || readingFiles || files.length >= MAX_FILES}
              aria-label="Add file"
              title="Add a text file, PDF or image (up to 3)"
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip aria-hidden="true" />
            </Button>
          ) : null}
          {onSelectModel ? (
            <ModelSelector
              selected={selectedModel ?? null}
              onSelect={onSelectModel}
              disabled={disabled || streaming}
              align="start"
            />
          ) : null}
          <span className="flex-1" />
          {streaming ? (
            <button
              type="button"
              className="grid size-[26px] shrink-0 place-items-center rounded-md bg-foreground transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none max-sm:size-11"
              onClick={onStop}
              aria-label="Stop generating"
            >
              <span aria-hidden="true" className="size-[9px] rounded-[2px] bg-surface" />
            </button>
          ) : (
            <Button
              type="button"
              size="icon"
              className="shrink-0 disabled:bg-muted disabled:text-disabled disabled:opacity-100 max-sm:size-11"
              disabled={!canSend}
              onClick={submit}
              aria-label="Send message"
            >
              <ArrowUp aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      {fileError ? (
        <p role="alert" className="type-caption text-status-danger">
          {fileError}
        </p>
      ) : null}
      <p className="py-px text-center type-caption text-muted-foreground">
        Astro can make mistakes. Double-check what matters.
      </p>
    </div>
  );
}
