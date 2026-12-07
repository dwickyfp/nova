import { useEffect, useRef, useState } from "react";
import { ArrowUp, AtSign, FileCode, FileSpreadsheet, FileText, ImageIcon, LoaderCircle, Paperclip, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import hljs from "highlight.js/lib/core";
import sqlLanguage from "highlight.js/lib/languages/sql";
import { cn } from "@/lib/utils";
import type { SelectedModel } from "./assistant-provider";
import { ModelSelector } from "./model-selector";
import { ApprovalModePicker } from "./approval-mode-picker";
import { useIsMobile } from "@/hooks/use-mobile";
import { MentionMenu, type MentionOption } from "./mention-menu";
import {
  ACCEPTED_EXTENSIONS,
  MAX_FILES,
  checkAttachment,
} from "@/features/studio/studio-attachments";
import { uploadAttachment } from "./upload-client";
import type { SentFile } from "./stream-client";
import { showAttachmentInEditor, type AttachedQuery } from "./query-attach";

/** A picked file: uploading, uploaded (it has an id to send) or failed (A7). */
type ComposerFile = {
  id: string;
  name: string;
  sizeBytes: number;
  mediaType: string;
  /** 0–1 while it uploads. */
  progress: number;
  uploadId?: string;
  error?: string;
  controller: AbortController;
};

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
  /**
   * The Astro panel's chat: shows Add context (@) and the approval mode
   * (A6c, A7). `null` is a new chat that does not exist yet.
   */
  astroThreadId?: string | null;
  /** Where @ looks for tables first (the editor's database and schema). */
  mentionScope?: { database?: string | null; schema?: string | null };
  /** True while a draft is typed or a composer menu is open (A6b, A6c, A7 shorten the welcome). */
  onComposingChange?: (composing: boolean) => void;
};

/**
 * 02xb: the attached SQL above the composer: file, lines, role and schema;
 * the statement; "Sent with your message" and Show in editor.
 */
function ChipPreview({
  attachment,
  onPointerEnter,
  onPointerLeave,
}: {
  attachment: AttachedQuery;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const lines =
    attachment.startLine === attachment.endLine
      ? `line ${attachment.startLine}`
      : `lines ${attachment.startLine}–${attachment.endLine}`;
  const scope = [attachment.role, attachment.schema || attachment.database].filter(Boolean).join(" · ");
  return (
    <div
      id="astro-chip-preview"
      role="tooltip"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className="absolute bottom-full start-0 z-20 mb-1.5 flex w-[328px] max-w-full flex-col overflow-hidden rounded-[10px] border border-border bg-surface shadow-md"
    >
      <div className="flex h-[34px] min-w-0 items-center gap-1.5 border-b border-border px-2.5">
        <FileCode aria-hidden="true" className="size-[13px] shrink-0 text-lake" />
        <span className="min-w-0 truncate type-caption-medium text-foreground">{attachment.fileName || "Selection"}</span>
        <span className="shrink-0 type-caption text-muted-foreground tabular-nums">{lines}</span>
        <span className="flex-1" />
        {scope ? <span className="min-w-0 truncate type-caption text-muted-foreground">{scope}</span> : null}
      </div>
      <pre className="max-h-48 overflow-auto bg-subtle px-2.5 py-2 font-mono text-[11px] leading-[18px] text-foreground">
        {attachment.sql.split("\n").map((line, index) => (
          <span
            key={index}
            className="hljs block overflow-hidden font-mono text-ellipsis whitespace-pre"
            // Highlighted markup comes from the fixed SQL grammar.
            dangerouslySetInnerHTML={{ __html: line ? hljs.highlight(line, { language: "sql" }).value : " " }}
          />
        ))}
      </pre>
      <div className="flex h-[30px] items-center gap-1.5 border-t border-border px-2.5">
        <span className="flex-1 type-caption text-muted-foreground">Sent with your message</span>
        <button
          type="button"
          onClick={() => showAttachmentInEditor(attachment)}
          className="rounded-xs type-caption text-lake hover:underline hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:min-h-11"
        >
          Show in editor
        </button>
      </div>
    </div>
  );
}

/** "48 KB", "1.2 MB": the size a file chip shows (A7). */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

if (!hljs.getLanguage("sql")) hljs.registerLanguage("sql", sqlLanguage);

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
  astroThreadId,
  mentionScope,
  onComposingChange,
}: AssistantComposerProps) {
  const [value, setValue] = useState("");
  const [mentioning, setMentioning] = useState(false);
  const [pickerOpen, setPickerOpen] = useState<"model" | "mode" | null>(null);
  const astro = astroThreadId !== undefined;
  const phone = useIsMobile();
  const [files, setFiles] = useState<ComposerFile[]>([]);
  // A7: Send stays on while a file uploads; the message goes once every upload is done.
  // A failed upload keeps it from sending until the file is removed.
  const uploading = files.some((file) => !file.uploadId && !file.error);
  const failedUpload = files.some((file) => Boolean(file.error));
  const [sendQueued, setSendQueued] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const canSend =
    (Boolean(value.trim()) || files.length > 0) &&
    !streaming &&
    !disabled &&
    !failedUpload &&
    !sendQueued &&
    Boolean(onSendMessage);
  const attached = attachments ?? [];
  // 02xb: hovering or focusing a query chip previews the SQL it sends.
  const [preview, setPreview] = useState<string | null>(null);
  const previewTimer = useRef<number | null>(null);
  const showPreview = (id: string) => {
    if (previewTimer.current) window.clearTimeout(previewTimer.current);
    setPreview(id);
  };
  const hidePreview = () => {
    if (previewTimer.current) window.clearTimeout(previewTimer.current);
    previewTimer.current = window.setTimeout(() => setPreview(null), 150);
  };
  const previewed = attached.find((attachment) => attachment.id === preview) ?? null;
  // A draft, an attachment or an open composer menu shortens the welcome (A6b, A7, 02x).
  const composing =
    Boolean(value.trim()) || mentioning || pickerOpen !== null || attached.length > 0 || files.length > 0;
  useEffect(() => {
    onComposingChange?.(composing);
  }, [composing, onComposingChange]);
  // 02x: a newly attached selection leaves the caret waiting in the text area.
  const attachedCount = attached.length;
  const lastAttachedCount = useRef(attachedCount);
  useEffect(() => {
    if (attachedCount > lastAttachedCount.current) fieldRef.current?.focus();
    lastAttachedCount.current = attachedCount;
  }, [attachedCount]);

  const updateFile = (id: string, change: Partial<ComposerFile>) =>
    setFiles((current) => current.map((item) => (item.id === id ? { ...item, ...change } : item)));
  // Uploads still running when the composer goes away are cancelled.
  const filesRef = useRef(files);
  filesRef.current = files;
  useEffect(() => () => filesRef.current.forEach((file) => file.controller.abort()), []);

  /** A7: each file uploads as soon as it is picked, and its chip shows how far it got. */
  const addFiles = (list: FileList) => {
    setFileError(null);
    const room = MAX_FILES - files.length;
    if (list.length > room) setFileError(`Attach up to ${MAX_FILES} files.`);
    const added: ComposerFile[] = [];
    for (const file of Array.from(list).slice(0, room)) {
      let mediaType: string;
      try {
        mediaType = checkAttachment(file);
      } catch (error) {
        setFileError(error instanceof Error ? error.message : "The file could not be attached.");
        continue;
      }
      const entry: ComposerFile = {
        id: crypto.randomUUID(),
        name: file.name,
        sizeBytes: file.size,
        mediaType,
        progress: 0,
        controller: new AbortController(),
      };
      added.push(entry);
      uploadAttachment(file, {
        signal: entry.controller.signal,
        onProgress: (progress) => updateFile(entry.id, { progress }),
      }).then(
        (uploaded) => updateFile(entry.id, { uploadId: uploaded.upload_id, progress: 1 }),
        (error: unknown) => {
          if (error instanceof DOMException && error.name === "AbortError") return;
          updateFile(entry.id, {
            error: error instanceof Error ? error.message : `${file.name} could not be uploaded.`,
          });
        },
      );
    }
    setFiles((current) => [...current, ...added].slice(0, MAX_FILES));
  };
  const removeFile = (id: string) =>
    setFiles((current) => {
      current.find((item) => item.id === id)?.controller.abort();
      return current.filter((item) => item.id !== id);
    });

  /** Opens @ at the caret; the picked name replaces the "@" that opened it. */
  const openMention = (typed: boolean) => {
    const field = fieldRef.current;
    if (!typed && field) {
      const at = field.selectionStart ?? value.length;
      const before = value.slice(0, at);
      const lead = before && !/\s$/.test(before) ? " " : "";
      setValue(`${before}${lead}@${value.slice(at)}`);
    }
    setMentioning(true);
  };
  const pickMention = (option: MentionOption) => {
    setMentioning(false);
    setValue((current) => {
      const at = current.lastIndexOf("@");
      const head = at === -1 ? current : current.slice(0, at);
      const tail = at === -1 ? "" : current.slice(at + 1);
      return `${head}@${option.label} ${tail.replace(/^\S*/, "").trimStart()}`;
    });
    fieldRef.current?.focus();
  };

  const submit = () => {
    const message = value.trim();
    if ((!message && !files.length) || streaming || disabled || failedUpload || !onSendMessage)
      return;
    if (uploading) {
      setSendQueued(true);
      return;
    }
    setSendQueued(false);
    if (files.length) {
      onSendMessage(
        message,
        files.flatMap(({ name, mediaType, uploadId }) =>
          uploadId ? [{ name, mediaType, uploadId }] : [],
        ),
      );
    } else {
      onSendMessage(message);
    }
    setValue("");
    setFiles([]);
    setFileError(null);
    fieldRef.current?.focus();
  };

  // The queued message goes once the last upload lands; a failed one keeps it here.
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    if (!sendQueued || uploading) return;
    if (failedUpload) setSendQueued(false);
    else submitRef.current();
  }, [sendQueued, uploading, failedUpload]);

  if (compact) {
    return (
      <div className="relative flex shrink-0 flex-col gap-1.5 px-3.5 pb-3.5">
        {previewed ? (
          <ChipPreview
            attachment={previewed}
            onPointerEnter={() => showPreview(previewed.id)}
            onPointerLeave={hidePreview}
          />
        ) : null}
        {attached.length > 0 ? (
          <div className="flex flex-wrap gap-1.5" aria-label="Attached queries" role="group">
            {attached.map((attachment) => (
              <span
                key={attachment.id}
                className={cn(chip, "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none", preview === attachment.id && "border-lake")}
                tabIndex={0}
                aria-describedby={preview === attachment.id ? "astro-chip-preview" : undefined}
                onPointerEnter={() => showPreview(attachment.id)}
                onPointerLeave={hidePreview}
                onFocus={() => showPreview(attachment.id)}
                onBlur={hidePreview}
              >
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
            "sm:focus-within:p-[8.5px] focus-within:border-lake focus-within:shadow-[0_0_0_0.5px_var(--accent-lake)] sm:focus-within:shadow-[inset_0_0_0_0.5px_var(--accent-lake)]",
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
    // P8b: on a phone it is a footer with a top rule, padding 8 12 0 12, gap 8,
    // above the device's home indicator.
    <div className="flex shrink-0 flex-col gap-1.5 px-3 pt-1.5 pb-2.5 max-sm:gap-2 max-sm:border-t max-sm:border-border max-sm:pt-2 max-sm:pb-[calc(6px+env(safe-area-inset-bottom))]">
      {disabled ? (
        <p className="type-caption text-muted-foreground">
          The assistant backend is not connected yet. This panel is read-only
          until it is.
        </p>
      ) : null}
      <div
        className={cn(
          "@container/composer relative flex flex-col gap-1.5 rounded-xl border border-input bg-surface p-2 transition-colors",
          // P8: on a phone the composer is a 16 px card with round 44 px buttons.
          "max-sm:gap-0.5 max-sm:rounded-2xl max-sm:border-border-strong max-sm:ps-3.5 max-sm:pe-1.5 max-sm:pt-2.5 max-sm:pb-1",
          "sm:focus-within:p-[8.5px] focus-within:border-lake focus-within:shadow-[0_0_0_0.5px_var(--accent-lake)] sm:focus-within:shadow-[inset_0_0_0_0.5px_var(--accent-lake)]",
          disabled && "opacity-60",
        )}
      >
        {previewed ? (
          <ChipPreview
            attachment={previewed}
            onPointerEnter={() => showPreview(previewed.id)}
            onPointerLeave={hidePreview}
          />
        ) : null}
        {mentioning ? (
          <MentionMenu
            scope={mentionScope ?? {}}
            onPick={pickMention}
            onClose={() => {
              setMentioning(false);
              fieldRef.current?.focus();
            }}
          />
        ) : null}
        <input
          ref={fileInputRef}
          type="file"
          hidden
          accept={ACCEPTED_EXTENSIONS.join(",")}
          multiple
          aria-label="Choose files to attach"
          onChange={(event) => {
            if (event.currentTarget.files?.length) addFiles(event.currentTarget.files);
            event.currentTarget.value = "";
          }}
        />
        {files.length > 0 || attached.length > 0 ? (
          // A7: one chip per row, the query first, then files.
          <div className="flex flex-col items-start gap-2.5">
            {attached.length > 0 ? (
              <div className="contents" aria-label="Attached queries" role="group">
                {attached.map((attachment) => (
                  <span
                    key={attachment.id}
                    className={cn(chip, "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none", preview === attachment.id && "border-lake")}
                    tabIndex={0}
                    aria-describedby={preview === attachment.id ? "astro-chip-preview" : undefined}
                    onPointerEnter={() => showPreview(attachment.id)}
                    onPointerLeave={hidePreview}
                    onFocus={() => showPreview(attachment.id)}
                    onBlur={hidePreview}
                  >
                    <FileCode aria-hidden="true" className="size-3 shrink-0 text-lake" />
                    <span className="truncate type-caption-medium text-foreground">
                      {attachment.fileName || "selection"}
                    </span>
                    <span className="shrink-0 type-caption text-muted-foreground tabular-nums">
                      {attachment.startLine === attachment.endLine
                        ? `line ${attachment.startLine}`
                        : `lines ${attachment.startLine}–${attachment.endLine}`}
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
                  <span
                    key={file.id}
                    className={cn(chip, file.error && "bg-status-danger-bg")}
                    title={file.error}
                    data-state={file.error ? "error" : file.uploadId ? "uploaded" : "uploading"}
                  >
                    {file.error ? (
                      <FileText aria-hidden="true" className="size-3 shrink-0 text-status-danger" />
                    ) : !file.uploadId ? (
                      <LoaderCircle
                        aria-hidden="true"
                        className="size-3 shrink-0 animate-spin text-lake motion-reduce:animate-none"
                      />
                    ) : file.mediaType.startsWith("image/") ? (
                      <ImageIcon aria-hidden="true" className="size-3 shrink-0 text-lake" />
                    ) : /\.(xlsx|csv|tsv)$/i.test(file.name) ? (
                      <FileSpreadsheet aria-hidden="true" className="size-3 shrink-0 text-lake" />
                    ) : (
                      <FileText aria-hidden="true" className="size-3 shrink-0 text-lake" />
                    )}
                    <span className="max-w-40 truncate type-caption-medium text-foreground" title={file.name}>
                      {file.name}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 type-caption tabular-nums",
                        file.error ? "text-status-danger" : "text-muted-foreground",
                      )}
                      role={file.uploadId ? undefined : "status"}
                    >
                      {file.error
                        ? "Upload failed"
                        : file.uploadId
                          ? formatFileSize(file.sizeBytes)
                          : `Uploading ${Math.round(file.progress * 100)}%`}
                    </span>
                    <button
                      type="button"
                      className={chipRemove}
                      aria-label={`Remove ${file.name}`}
                      disabled={streaming}
                      onClick={() => removeFile(file.id)}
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
          onChange={(event) => {
            const next = event.target.value;
            if (astro && next.length === value.length + 1 && next[(event.target.selectionStart ?? 1) - 1] === "@") openMention(true);
            setValue(next);
          }}
          placeholder={
            phone && astro
              ? streaming ? "Astro is working…" : astroThreadId ? "Ask a follow-up…" : placeholder
              : streaming ? "Astro is working. You can still type." : placeholder
          }
          aria-label="Message Astro"
          disabled={disabled || !onSendMessage}
          className={cn(
            "field-sizing-content max-h-40 min-h-[60px] w-full resize-none bg-transparent px-1 type-body leading-5 text-foreground max-sm:min-h-10 max-sm:px-0 max-sm:pt-0",
            "outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed",
            !value && "pt-0.5",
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
        <div className="flex h-[26px] items-center gap-0.5 max-sm:h-11 [&_[data-slot=select-value]]:hidden @[18rem]/composer:[&_[data-slot=select-value]]:inline">
          {onSendMessage ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="rounded-(--radius-nav) max-sm:size-11 max-sm:rounded-[10px] max-sm:text-ink-secondary max-sm:[&_svg]:!size-5"
              disabled={disabled || streaming || files.length >= MAX_FILES}
              aria-label="Add file"
              title="Add a text file, PDF or image (up to 3)"
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip aria-hidden="true" />
            </Button>
          ) : null}
          {astro && onSendMessage ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={cn("rounded-(--radius-nav) max-sm:size-11 max-sm:rounded-[10px] max-sm:text-ink-secondary max-sm:[&_svg]:!size-5", mentioning && "bg-muted text-foreground")}
              disabled={disabled}
              aria-label="Add context"
              aria-expanded={mentioning}
              title="Mention a file, table or Semantic View"
              onClick={() => (mentioning ? setMentioning(false) : openMention(false))}
            >
              <AtSign aria-hidden="true" />
            </Button>
          ) : null}
          {onSelectModel ? (
            <ModelSelector
              selected={selectedModel ?? null}
              onSelect={onSelectModel}
              disabled={disabled || streaming}
              align="start"
              onOpenChange={(open) => setPickerOpen(open ? "model" : null)}
            />
          ) : null}
          {astro ? (
            // P8: a phone asks in the approval sheet (P9) instead.
            <span className="contents max-sm:hidden">
              <ApprovalModePicker
                threadId={astroThreadId ?? null}
                disabled={disabled}
                onOpenChange={(open) => setPickerOpen(open ? "mode" : null)}
              />
            </span>
          ) : null}
          <span className="flex-1" />
          {streaming ? (
            <button
              type="button"
              className="grid size-[26px] shrink-0 place-items-center rounded-md bg-foreground transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none max-sm:size-11 max-sm:rounded-full"
              onClick={onStop}
              aria-label="Stop generating"
            >
              <span aria-hidden="true" className="size-[9px] rounded-[2px] bg-surface max-sm:size-[15px] max-sm:border-2 max-sm:border-surface max-sm:bg-transparent" />
            </button>
          ) : (
            <Button
              type="button"
              size="icon"
              className="shrink-0 disabled:bg-muted disabled:text-disabled disabled:opacity-100 max-sm:size-11 max-sm:rounded-full max-sm:[&_svg]:size-[18px]"
              disabled={!canSend}
              onClick={submit}
              aria-label={sendQueued ? "Sending when the upload finishes" : "Send message"}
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
