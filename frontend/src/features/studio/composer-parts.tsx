import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Bookmark,
  Check,
  ChevronDown,
  Cpu,
  Database,
  File,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  HardDrive,
  Image,
  Paperclip,
  RefreshCcw,
  Sheet,
  Upload,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { SelectedModel } from "@/features/assistant/assistant-provider";
import { listModelOptions } from "@/features/assistant/model-client";
import { useIsMobile } from "@/hooks/use-mobile";
import { PhoneSheet, PhoneTouchRow } from "./phone-sheet";
import { useMemorySummary } from "./capabilities-api";
import { TILE, type TileTone } from "./capability-parts";

/**
 * The composer's toolbar pieces (frames L1–L5, F4): the 26 px pills, the
 * memory indicator, the Attach menu and the 220 × 44 file cards.
 */

/** Kit `pill`: 26 high, radius 7, padding 0 6 0 7, gap 5, a 13 px icon, Caption and an 11 px chevron. */
/** mob_studio `pill` on a phone: 36 high in a 44 px target, radius 18, no outline, Body/Medium. */
export const PHONE_PILL =
  "max-lg:h-9 max-lg:gap-1.5 max-lg:rounded-[18px] max-lg:border-0 max-lg:bg-transparent max-lg:px-2.5 max-lg:type-body-medium max-lg:text-foreground max-lg:[&>svg:first-child]:size-4 max-lg:[&>svg:last-child]:size-3.5";

export const PILL =
  "flex h-[26px] min-w-0 items-center gap-[5px] rounded-(--radius-nav) border border-border bg-surface ps-[7px] pe-1.5 type-caption text-ink-secondary transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60 data-[state=open]:bg-subtle";

/** The model picker. "Default model" lets the administrator's default answer. */
export function ModelPicker({
  model,
  onModel,
  disabled,
}: {
  model: SelectedModel;
  onModel: (model: SelectedModel) => void;
  disabled: boolean;
}) {
  const { data: options = [] } = useQuery({
    queryKey: ["assistant-model-options"],
    queryFn: listModelOptions,
    staleTime: 60_000,
  });
  const current = model
    ? options.find((option) => option.providerId === model.providerId && option.model === model.model)
    : undefined;
  const label = model ? (current?.label ?? model.model) : "Default model";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" disabled={disabled} aria-label={`Model: ${label}`}
          className={cn(PILL, "max-lg:size-11 max-lg:justify-center max-lg:border-0 max-lg:bg-transparent max-lg:p-0 max-lg:text-ink-secondary")}>
          {/* mob_studio composer: a 44 px model icon on a phone. */}
          <Cpu aria-hidden="true" className="size-[13px] shrink-0 max-lg:size-5" />
          <span className="truncate max-lg:sr-only">{label}</span>
          <ChevronDown aria-hidden="true" className="size-[11px] shrink-0 text-muted-foreground max-lg:hidden" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={8} className="w-[236px]">
        <DropdownMenuLabel>Model</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => onModel(null)}>
          <Cpu aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">Default model</span>
          {!model ? <Check aria-hidden="true" className="text-lake" /> : null}
        </DropdownMenuItem>
        {options.map((option) => {
          const on = model?.providerId === option.providerId && model.model === option.model;
          return (
            <DropdownMenuItem
              key={`${option.providerId}::${option.model}`}
              onSelect={() => onModel({ providerId: option.providerId, model: option.model })}
            >
              <Cpu aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate" title={`${option.label} · ${option.providerName}`}>
                {option.label}
              </span>
              <span className="type-caption text-muted-foreground">{option.providerName}</span>
              {on ? <Check aria-hidden="true" className="text-lake" /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * RULES §10b: a quiet memory indicator. Hover says how many things Astro
 * remembers; a click opens Capabilities › Memory.
 */
export function MemoryIndicator({ onOpen }: { onOpen?: () => void }) {
  const summary = useMemorySummary();
  if (!summary.data) return null;
  const { count, enabled } = summary.data;
  const tip = !enabled
    ? "Memory is off for your chats"
    : count === 1
      ? "Astro remembers 1 thing about you"
      : `Astro remembers ${count.toLocaleString("en-US")} things about you`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={tip}
          onClick={onOpen}
          className="flex h-[26px] shrink-0 items-center gap-1 rounded-(--radius-nav) px-[7px] type-caption text-muted-foreground tabular-nums max-lg:hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <Bookmark aria-hidden="true" className="size-[13px]" />
          {enabled ? count.toLocaleString("en-US") : "Off"}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={8}>
        {tip}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Frame F4: the composer's Attach menu: the computer, My files with its
 * count, and "From a stage", which picks files from the stages the active
 * role can read.
 */
export function AttachMenu({
  disabled,
  myFilesCount,
  stageNames = null,
  stageUnavailable = null,
  onUpload,
  onPhoto,
  onMyFiles,
  onStage,
}: {
  disabled: boolean;
  myFilesCount: number | null;
  /** The stages the active role can read, for the phone row (M3); null while unknown. */
  stageNames?: string[] | null;
  /** Why stage files cannot be read here; the row stays, turned off, with this reason. */
  stageUnavailable?: string | null;
  onUpload: () => void;
  /** Phone only: opens the camera (M3 "Take a photo"). */
  onPhoto?: () => void;
  /** Absent where My files is not offered. */
  onMyFiles?: () => void;
  /** Absent where stage files are not offered. */
  onStage?: () => void;
}) {
  const phone = useIsMobile();
  if (phone) return <PhoneAttach disabled={disabled} myFilesCount={myFilesCount} stageNames={stageNames} stageUnavailable={stageUnavailable} onUpload={onUpload} onPhoto={onPhoto} onMyFiles={onMyFiles} onStage={onStage} />;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 rounded-(--radius-nav) text-ink-secondary data-[state=open]:ring-2 data-[state=open]:ring-ring max-lg:size-11"
          disabled={disabled}
          aria-label="Attach"
        >
          <Paperclip aria-hidden="true" className="size-3.5 max-lg:size-5" />
        </Button>
      </DropdownMenuTrigger>
      {/* Kit popMenu at x 486, y 648, 236 wide: 8 px above the composer, 5 px left of Attach. */}
      <DropdownMenuContent side="top" align="start" sideOffset={76} alignOffset={-5} className="w-[236px]">
        <DropdownMenuItem onSelect={onUpload}>
          <Upload aria-hidden="true" />
          <span className="min-w-0 flex-1">Upload from computer</span>
        </DropdownMenuItem>
        {onMyFiles ? (
        <DropdownMenuItem onSelect={onMyFiles}>
          <Folder aria-hidden="true" />
          <span className="min-w-0 flex-1">From My files</span>
          {myFilesCount !== null ? (
            <span className="type-caption text-muted-foreground tabular-nums">{filesCount(myFilesCount)}</span>
          ) : null}
        </DropdownMenuItem>
        ) : null}
        {onStage ? (
          <DropdownMenuItem onSelect={onStage} disabled={Boolean(stageUnavailable)} title={stageUnavailable ?? undefined}
            aria-description={stageUnavailable ?? undefined}>
            <Database aria-hidden="true" />
            <span className="min-w-0 flex-1">From a stage</span>
            {stageUnavailable ? <span className="type-caption text-muted-foreground">Not available</span> : null}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function filesCount(count: number): string {
  return count === 1 ? "1 file" : `${count.toLocaleString("en-US")} files`;
}

/**
 * Frame M3: on a phone, Attach opens the "Add to this chat" sheet with
 * 60 px rows and slate tiles; "From a stage" names the stages the role can
 * read. Chat files are read per message and not stored, so the note says
 * they stay in this chat.
 */
function PhoneAttach({
  disabled,
  myFilesCount,
  stageNames,
  stageUnavailable,
  onUpload,
  onPhoto,
  onMyFiles,
  onStage,
}: {
  disabled: boolean;
  myFilesCount: number | null;
  stageNames: string[] | null;
  stageUnavailable: string | null;
  onUpload: () => void;
  onPhoto?: () => void;
  onMyFiles?: () => void;
  onStage?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const choose = (action: () => void) => {
    setOpen(false);
    action();
  };
  const rows = [
    { key: "upload", icon: <Upload aria-hidden="true" />, title: "Upload from device", sub: "CSV, Excel, PDF, images · up to 2 MB", action: onUpload },
    ...(onPhoto ? [{ key: "photo", icon: <Image aria-hidden="true" />, title: "Take a photo", sub: "Receipts, shelves, whiteboards", action: onPhoto }] : []),
    ...(onMyFiles
      ? [{ key: "files", icon: <Folder aria-hidden="true" />, title: "From My files", sub: myFilesCount !== null ? filesCount(myFilesCount) : null, action: onMyFiles }]
      : []),
    ...(onStage
      ? [{
          key: "stage", icon: <HardDrive aria-hidden="true" />, title: "From a stage", action: onStage, off: Boolean(stageUnavailable),
          sub: stageUnavailable ?? (stageNames === null ? null : stageNames.length ? stageNames.map((name) => `@${name}`).join(", ") : "No stage your role can read"),
        }]
      : []),
  ];
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className={cn("size-11 rounded-(--radius-nav) text-ink-secondary", open && "ring-2 ring-ring")}
        disabled={disabled}
        aria-label="Attach"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Paperclip aria-hidden="true" className="size-5" />
      </Button>
      <PhoneSheet open={open} onOpenChange={setOpen} title="Add to this chat" description="Choose where the files come from.">
        {rows.map((row, index) => (
          <PhoneTouchRow key={row.key} icon={row.icon} tone="slate" title={row.title} sub={row.sub} height={60}
            last={index === rows.length - 1} disabled={"off" in row && row.off} onSelect={() => choose(row.action)} />
        ))}
        <p className="px-0 text-[12px] leading-4 text-muted-foreground">Files stay in this chat. They are not added to your data.</p>
      </PhoneSheet>
    </>
  );
}

export type FileKind = { icon: ReactNode; tone: TileTone };

/** Type tile by file name: green for tables, rose for documents, lake for images, slate otherwise. */
export function fileKind(name: string, className = "size-[15px]"): FileKind {
  const lower = name.toLowerCase();
  if (/\.(csv|tsv)$/.test(lower)) return { icon: <FileSpreadsheet aria-hidden="true" className={className} />, tone: "green" };
  if (/\.(xlsx|xls)$/.test(lower)) return { icon: <Sheet aria-hidden="true" className={className} />, tone: "green" };
  if (/\.(pdf|docx?|md|txt)$/.test(lower)) return { icon: <FileText aria-hidden="true" className={className} />, tone: "rose" };
  if (/\.(png|jpe?g|webp|gif)$/.test(lower)) return { icon: <FileImage aria-hidden="true" className={className} />, tone: "lake" };
  return { icon: <File aria-hidden="true" className={className} />, tone: "slate" };
}

/**
 * Kit `fileChip`: 220 × 44, radius 9, padding 0 4 0 6, gap 8; a 30 px type
 * tile (radius 7, 15 px icon), the name in Body/Medium over a Caption line,
 * and a ghost 22 px remove (or retry, on an error) button.
 */
export function FileCard({
  name,
  meta,
  error = false,
  progress,
  onRemove,
  onRetry,
  disabled,
}: {
  name: string;
  meta: string;
  error?: boolean;
  /** 0–1 while the file is still being read. */
  progress?: number;
  onRemove?: () => void;
  onRetry?: () => void;
  disabled?: boolean;
}) {
  const kind = fileKind(name);
  return (
    <div
      data-testid="composer-file"
      className={cn(
        "flex h-11 w-[220px] max-w-full shrink-0 items-center gap-2 rounded-[9px] border ps-1.5 pe-1",
        error ? "border-status-danger bg-status-danger-bg" : "border-border bg-surface",
      )}
    >
      <span className={cn("flex size-[30px] shrink-0 items-center justify-center rounded-[7px]", TILE[kind.tone])}>
        {kind.icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="truncate type-body-medium text-foreground" title={name}>{name}</span>
        <span className={cn("truncate type-caption", error ? "text-status-danger" : "text-muted-foreground")} title={meta}>
          {meta}
        </span>
        {progress !== undefined ? (
          <span aria-hidden="true" className="h-[3px] w-full overflow-hidden rounded-[2px] bg-muted">
            <span className="block h-full rounded-[2px] bg-lake" style={{ width: `${Math.round(progress * 100)}%` }} />
          </span>
        ) : null}
      </span>
      {error && onRetry ? (
        <Button variant="ghost" size="icon-sm" aria-label={`Try ${name} again`} disabled={disabled} onClick={onRetry} className="shrink-0 text-ink-secondary">
          <RefreshCcw aria-hidden="true" />
        </Button>
      ) : onRemove ? (
        <Button variant="ghost" size="icon-sm" aria-label={`Remove ${name}`} disabled={disabled} onClick={onRemove} className="shrink-0 text-ink-secondary">
          <X aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}
