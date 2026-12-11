/**
 * LakeStudio · My files (F1–F3b, studio_chat.mjs `filesPage`): every file the
 * person attached in a chat, kept for reuse. Files live in their own
 * workspace; only they, and the chats they attach a file to, can read one.
 */
import { useEffect, useMemo, useRef, useState, type ComponentProps, type DragEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpDown,
  ChevronLeft,
  CalendarDays,
  CaseSensitive,
  ChevronRight,
  Download,
  Ellipsis,
  Eye,
  File as FileIcon,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Hash,
  Info,
  LayoutGrid,
  List,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  Paperclip,
  Pencil,
  Search,
  Sheet,
  SquarePen,
  Trash2,
  Upload,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet as Drawer, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Segmented } from "@/features/native-dataviz/lake-kit";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { ToneTile, type Tone } from "../artifacts/kit";
import { handOffToChat } from "../studio-handoff";
import { downloadFile, errorText, fileBlob, fileKeys, fileSize, myFilesApi, typeLine, type FileGroup, type MyFile } from "./api";

type Filter = "all" | FileGroup;
type Sort = "used" | "uploaded" | "name";
const PAGE_SIZES = [25, 50, 100] as const;
const DESCRIPTION = "Files you attached in chats. Only you and the chats you add them to can use them.";

function lookOf(file: Pick<MyFile, "name" | "category">): { icon: LucideIcon; tone: Tone } {
  const ext = file.name.slice(file.name.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "xlsx" || ext === "xls") return { icon: Sheet, tone: "green" };
  if (file.category === "spreadsheet") return { icon: FileSpreadsheet, tone: "green" };
  if (ext === "pdf") return { icon: FileText, tone: "rose" };
  if (file.category === "document") return { icon: FileText, tone: "lake" };
  if (file.category === "image") return { icon: FileImage, tone: "lake" };
  if (ext === "json") return { icon: FileCode, tone: "slate" };
  return { icon: FileIcon, tone: "slate" };
}

function FileTile({ file, size = 24 }: { file: Pick<MyFile, "name" | "category">; size?: 24 | 28 | 32 }) {
  const look = lookOf(file);
  const Icon = look.icon;
  if (size !== 24) {
    return (
      <ToneTile tone={look.tone} size={size}>
        <Icon />
      </ToneTile>
    );
  }
  return (
    <span aria-hidden="true" className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5", TILE_TONE[look.tone])}>
      <Icon />
    </span>
  );
}

const TILE_TONE: Record<Tone, string> = {
  lake: "bg-tile-lake-bg text-tile-lake",
  slate: "bg-tile-slate-bg text-tile-slate",
  amber: "bg-tile-amber-bg text-tile-amber",
  teal: "bg-tile-teal-bg text-tile-teal",
  green: "bg-tile-green-bg text-tile-green",
  rose: "bg-tile-rose-bg text-tile-rose",
};

/** "Today, 09:12", "Yesterday", "Nov 30", "Nov 30, 2025". */
export function fileWhen(iso: string | null, withTime = true): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const diff = Math.round((day(now) - day(date)) / 86_400_000);
  if (diff === 0) {
    const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    return withTime ? `Today, ${time}` : "Today";
  }
  if (diff === 1) return "Yesterday";
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

function lastUsed(file: MyFile): string {
  return file.used_in[0]?.used_at ?? file.uploaded_at ?? "";
}

function useMyFilesActions() {
  const navigate = useNavigate({ from: "/studio" });
  const queryClient = useQueryClient();
  const handOff = (files: MyFile[], newChat: boolean) => {
    handOffToChat({ kind: "files", files: files.map(({ id, name }) => ({ id, name })) });
    void navigate({ to: "/studio", search: newChat ? { view: "chat" } : (prev) => ({ ...prev, view: "chat" }) });
  };
  const remove = useMutation({
    mutationFn: (ids: string[]) => myFilesApi.remove(ids),
    onSuccess: (_, ids) => {
      void queryClient.invalidateQueries({ queryKey: fileKeys.list });
      toast.success(ids.length === 1 ? "File deleted" : `${ids.length} files deleted`);
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const upload = useMutation({
    mutationFn: async (files: File[]) => {
      for (const file of files) await myFilesApi.upload(file);
      return files.length;
    },
    onSuccess: (count) => toast.success(count === 1 ? "File uploaded" : `${count} files uploaded`),
    onError: (error) => toast.error(errorText(error)),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: fileKeys.list }),
  });
  const download = (files: MyFile[]) => {
    for (const file of files) void downloadFile(file).catch((error: unknown) => toast.error(errorText(error)));
  };
  return {
    attach: (files: MyFile[]) => handOff(files, false),
    ask: (files: MyFile[]) => handOff(files, true),
    openChat: (threadId: string) => void navigate({ to: "/studio", search: { view: "chat", thread: threadId } }),
    startChat: () => void navigate({ to: "/studio", search: { view: "chat" } }),
    remove,
    upload,
    download,
  };
}

/** A 44 px touch target around a 20 px icon (phone app bar, phone rows). */
function TapIcon({ label, children, ...props }: { label: string; children: ReactNode } & Omit<ComponentProps<"button">, "aria-label" | "children">) {
  return (
    <button
      type="button"
      aria-label={label}
      {...props}
      className="inline-flex size-11 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [&_svg]:size-5"
    >
      {children}
    </button>
  );
}

const TOUCH_BUTTON =
  "inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-[10px] px-4 text-[14px] leading-5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const TOUCH_SECONDARY = cn(TOUCH_BUTTON, "border border-input bg-surface text-foreground");
const TOUCH_PRIMARY = cn(TOUCH_BUTTON, "bg-primary text-primary-foreground");

function chatCount(file: MyFile): string {
  const n = file.used_in.length;
  return n === 1 ? "1 chat" : `${n} chats`;
}

/** M22: on a phone My files is a list of 60 px rows; a row opens the file. */
function PhoneFileList({ files, onPreview, actions, onDelete, setRenaming }: { files: MyFile[]; onPreview: (id: string) => void; actions: ReturnType<typeof useMyFilesActions>; onDelete: (files: MyFile[]) => void; setRenaming: (id: string) => void }) {
  return (
    <ul aria-label="My files" className="flex flex-col">
      {files.map((file) => (
        <li key={file.id} className="relative flex h-[60px] items-center gap-3 border-b border-divider px-1 last:border-b-0">
          <FileTile file={file} size={32} />
          <button
            type="button"
            onClick={() => onPreview(file.id)}
            className="flex min-w-0 flex-1 flex-col gap-px text-start outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring"
          >
            <span className="truncate text-[14px] leading-5 font-medium text-foreground">{file.name}</span>
            <span className="truncate text-[12px] leading-4 text-muted-foreground">
              {file.type_label} · {fileSize(file.size_bytes)} · {chatCount(file)}
            </span>
          </button>
          <span className="relative z-10">
            <FileMenu
              touch
              file={file}
              actions={actions}
              onPreview={() => onPreview(file.id)}
              onRename={() => setRenaming(file.id)}
              onDelete={() => onDelete([file])}
            />
          </span>
        </li>
      ))}
    </ul>
  );
}

function UploadButton({ variant = "default", onFiles, disabled, touch = false }: { variant?: "default" | "secondary"; onFiles: (files: File[]) => void; disabled?: boolean; touch?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      {touch ? (
        <TapIcon label="Upload" disabled={disabled} onClick={() => input.current?.click()}>
          <Upload aria-hidden="true" />
        </TapIcon>
      ) : (
        <Button type="button" size="sm" variant={variant} disabled={disabled} onClick={() => input.current?.click()}>
          <Upload aria-hidden="true" />
          Upload
        </Button>
      )}
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
}

function ViewToggle({ grid, onChange }: { grid: boolean; onChange: (grid: boolean) => void }) {
  return (
    <div role="radiogroup" aria-label="View" className="inline-flex h-[26px] items-center gap-0.5 rounded-[7px] bg-muted p-0.5">
      {(
        [
          [false, List, "List"],
          [true, LayoutGrid, "Grid"],
        ] as const
      ).map(([value, Icon, label]) => (
        <button
          key={label}
          type="button"
          role="radio"
          aria-checked={grid === value}
          aria-label={label}
          onClick={() => onChange(value)}
          className={cn(
            "inline-flex h-[22px] w-[26px] items-center justify-center rounded-[5px] outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-[13px]",
            grid === value ? "bg-surface text-foreground shadow-[0_1px_2px_rgb(24_24_27/0.08)]" : "text-muted-foreground hover:text-foreground",
          )}
        >
          <Icon aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

function FileMenu({ file, actions, onPreview, onRename, onDelete, touch = false }: { file: MyFile; actions: ReturnType<typeof useMyFilesActions>; onPreview?: () => void; onRename: () => void; onDelete: () => void; touch?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {touch ? (
          <TapIcon label={`Actions for ${file.name}`}>
            <Ellipsis aria-hidden="true" />
          </TapIcon>
        ) : (
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`Actions for ${file.name}`}>
            <Ellipsis aria-hidden="true" />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[210px]">
        {onPreview ? (
          <DropdownMenuItem onSelect={onPreview}>
            <Eye aria-hidden="true" />
            Preview
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={() => actions.ask([file])}>
          <MessageSquarePlus aria-hidden="true" />
          Ask in new chat
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => actions.attach([file])}>
          <Paperclip aria-hidden="true" />
          Attach to chat
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onRename}>
          <Pencil aria-hidden="true" />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => actions.download([file])}>
          <Download aria-hidden="true" />
          Download
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={onDelete}>
          <Trash2 aria-hidden="true" />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function UsedIn({ file }: { file: MyFile }) {
  const [first, ...rest] = file.used_in;
  if (!first) return <span className="type-body text-muted-foreground">Not used yet</span>;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <MessageSquare aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate type-body">{first.title}</span>
      {rest.length ? (
        <span className="inline-flex h-[18px] shrink-0 items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary tabular-nums">+{rest.length}</span>
      ) : null}
    </span>
  );
}

function NameEditor({ file, onDone, className }: { file: MyFile; onDone: () => void; className?: string }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(file.name);
  const rename = useMutation({
    mutationFn: (next: string) => myFilesApi.rename(file.id, next),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: fileKeys.list });
      void queryClient.invalidateQueries({ queryKey: fileKeys.one(file.id) });
      onDone();
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const commit = () => {
    const next = name.trim();
    if (!next || next === file.name) onDone();
    else rename.mutate(next);
  };
  return (
    <input
      autoFocus
      value={name}
      disabled={rename.isPending}
      aria-label={`New name for ${file.name}`}
      onChange={(event) => setName(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
        if (event.key === "Escape") onDone();
      }}
      onFocus={(event) => {
        const dot = file.name.lastIndexOf(".");
        event.currentTarget.setSelectionRange(0, dot > 0 ? dot : file.name.length);
      }}
      className={cn("h-[26px] min-w-0 flex-1 rounded-md border border-ring bg-surface px-2 type-body-medium outline-none", className)}
    />
  );
}

const COLS = "grid-cols-[minmax(0,1fr)_150px_84px_330px_110px_44px] max-lg:grid-cols-[minmax(0,1fr)_84px_44px]";
const COLS_CHECK = "grid-cols-[40px_minmax(0,1fr)_150px_84px_330px_110px_44px] max-lg:grid-cols-[40px_minmax(0,1fr)_84px_44px]";

function FileTable({
  files,
  total,
  selected,
  onToggle,
  onToggleAll,
  previewId,
  renaming,
  setRenaming,
  onPreview,
  onDelete,
  actions,
  footer,
}: {
  files: MyFile[];
  total: number;
  selected: Set<string>;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
  previewId: string | null;
  renaming: string | null;
  setRenaming: (id: string | null) => void;
  onPreview: (id: string) => void;
  onDelete: (files: MyFile[]) => void;
  actions: ReturnType<typeof useMyFilesActions>;
  footer: ReactNode;
}) {
  const checking = selected.size > 0;
  const cols = checking ? COLS_CHECK : COLS;
  const all = files.length > 0 && files.every((file) => selected.has(file.id));
  const some = files.some((file) => selected.has(file.id));
  const cell = "flex h-full min-w-0 items-center px-2.5";
  return (
    <div role="table" aria-label="My files" aria-rowcount={total} className="flex flex-col overflow-hidden rounded-xl border border-border bg-surface">
      <div role="row" className={cn("grid h-[30px] border-b border-border bg-subtle", cols)}>
        {checking ? (
          <div role="columnheader" className={cn(cell, "justify-center")}>
            <Checkbox checked={all ? true : some ? "indeterminate" : false} onCheckedChange={onToggleAll} aria-label="Select all files on this page" />
          </div>
        ) : null}
        {(["Name", "Type", "Size", "Used in", "Uploaded", ""] as const).map((label) => (
          <div
            role="columnheader"
            key={label || "menu"}
            className={cn(
              cell,
              "type-caption-medium text-ink-secondary",
              label === "Size" && "justify-end",
              (label === "Type" || label === "Used in" || label === "Uploaded") && "max-lg:hidden",
            )}
          >
            {label ? label : <span className="sr-only">Actions</span>}
          </div>
        ))}
      </div>
      {files.map((file) => {
        const on = previewId === file.id;
        return (
          <div
            role="row"
            key={file.id}
            data-testid="file-row"
            aria-selected={selected.has(file.id) || undefined}
            className={cn("group relative grid h-10 border-b border-divider last:border-b-0", cols, on ? "bg-selected" : "hover:bg-subtle")}
          >
            {checking ? (
              <div role="cell" className={cn(cell, "relative z-10 justify-center")}>
                <Checkbox checked={selected.has(file.id)} onCheckedChange={() => onToggle(file.id)} aria-label={`Select ${file.name}`} />
              </div>
            ) : null}
            <div role="cell" className={cn(cell, "gap-2")}>
              {checking ? (
                <FileTile file={file} />
              ) : (
                <span className="relative z-10 inline-flex size-6 shrink-0 items-center justify-center">
                  <span className="group-focus-within:invisible group-hover:invisible">
                    <FileTile file={file} />
                  </span>
                  <Checkbox
                    checked={false}
                    onCheckedChange={() => onToggle(file.id)}
                    aria-label={`Select ${file.name}`}
                    className="invisible absolute group-focus-within:visible group-hover:visible"
                  />
                </span>
              )}
              {renaming === file.id ? (
                <span className="relative z-10 flex min-w-0 flex-1">
                  <NameEditor file={file} onDone={() => setRenaming(null)} />
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onPreview(file.id)}
                  className="min-w-0 truncate text-start type-body-medium outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
                >
                  {file.name}
                </button>
              )}
            </div>
            <div role="cell" className={cn(cell, "type-body text-ink-secondary max-lg:hidden")}>
              <span className="truncate">{typeLine(file)}</span>
            </div>
            <div role="cell" className={cn(cell, "justify-end type-body tabular-nums")}>
              {fileSize(file.size_bytes)}
            </div>
            <div role="cell" className={cn(cell, "max-lg:hidden")}>
              <UsedIn file={file} />
            </div>
            <div role="cell" className={cn(cell, "type-body text-ink-secondary max-lg:hidden")}>
              <span className="truncate">{fileWhen(file.uploaded_at)}</span>
            </div>
            <div role="cell" className={cn(cell, "relative z-10 justify-end ps-0 pe-1")}>
              <FileMenu
                file={file}
                actions={actions}
                onPreview={() => onPreview(file.id)}
                onRename={() => setRenaming(file.id)}
                onDelete={() => onDelete([file])}
              />
            </div>
          </div>
        );
      })}
      {footer}
    </div>
  );
}

function FileGrid({ files, onPreview, actions, onDelete, setRenaming }: { files: MyFile[]; onPreview: (id: string) => void; actions: ReturnType<typeof useMyFilesActions>; onDelete: (files: MyFile[]) => void; setRenaming: (id: string | null) => void }) {
  return (
    <ul aria-label="My files" className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
      {files.map((file) => (
        <li key={file.id} data-testid="file-card" className="relative flex flex-col gap-2 rounded-xl border border-border bg-surface p-3 hover:bg-subtle">
          <div className="flex items-center gap-2">
            <FileTile file={file} size={28} />
            <span className="flex-1" />
            <span className="relative z-10">
              <FileMenu file={file} actions={actions} onPreview={() => onPreview(file.id)} onRename={() => setRenaming(file.id)} onDelete={() => onDelete([file])} />
            </span>
          </div>
          <button
            type="button"
            onClick={() => onPreview(file.id)}
            className="truncate text-start type-body-medium outline-none after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-ring"
          >
            {file.name}
          </button>
          <span className="truncate type-caption text-muted-foreground">
            {typeLine(file)} · {fileSize(file.size_bytes)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function StorageLine({ files }: { files: MyFile[] }) {
  const used = files.reduce((sum, file) => sum + file.size_bytes, 0);
  return (
    <div className="flex min-h-6 flex-wrap items-center gap-2.5">
      <span className="type-caption text-ink-secondary tabular-nums">{fileSize(used)} used</span>
      <span className="flex-1" />
      <Lock aria-hidden="true" className="size-3 text-muted-foreground" />
      <span className="type-caption text-muted-foreground">Private to you. Removing a file from a chat keeps it here until you delete it.</span>
    </div>
  );
}

function ImagePreview({ fileId, name }: { fileId: string; name: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    fileBlob(fileId)
      .then((blob) => {
        if (!live) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [fileId]);
  return (
    <div className="flex h-[240px] items-center justify-center overflow-hidden rounded-[10px] border border-border bg-subtle">
      {url ? <img src={url} alt={name} className="max-h-full max-w-full object-contain" /> : <FileImage aria-hidden="true" className="size-6 text-muted-foreground" />}
    </div>
  );
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-6 items-start gap-3 max-sm:min-h-10 max-sm:items-center">
      <span className="w-28 shrink-0 type-body text-muted-foreground max-sm:w-[110px] max-sm:text-sm">{label}</span>
      <span className="min-w-0 flex-1 type-body break-words max-sm:truncate max-sm:text-sm">{children}</span>
    </div>
  );
}

function PreviewDrawer({
  fileId,
  onClose,
  onDelete,
  actions,
}: {
  fileId: string | null;
  onClose: () => void;
  onDelete: (files: MyFile[]) => void;
  actions: ReturnType<typeof useMyFilesActions>;
}) {
  const [renaming, setRenaming] = useState(false);
  const query = useQuery({
    queryKey: fileKeys.one(fileId ?? ""),
    queryFn: ({ signal }) => myFilesApi.get(fileId ?? "", signal),
    enabled: Boolean(fileId),
  });
  const file = query.data;
  const tableLike = file ? file.rows !== null || file.type_label === "CSV" || file.type_label === "TSV" : false;
  const previewQuery = useQuery({
    queryKey: fileKeys.preview(fileId ?? ""),
    queryFn: ({ signal }) => myFilesApi.preview(fileId ?? "", signal),
    enabled: Boolean(fileId) && tableLike,
  });
  const table = previewQuery.data?.table ?? null;
  const uploadedIn = file?.uploaded_in ?? null;
  return (
    <Drawer open={Boolean(fileId)} onOpenChange={(open) => (open ? undefined : onClose())}>
      <SheetContent showCloseButton={false} className="gap-0 rounded-[14px] sm:max-w-[560px] max-sm:inset-0 max-sm:h-full max-sm:w-full max-sm:rounded-none max-sm:border-0">
        {/* M23: on a phone the file opens as its own page. */}
        <div className="flex h-[52px] shrink-0 items-center gap-1 border-b border-divider ps-1 pe-2 sm:hidden">
          <TapIcon label="Back to My files" onClick={onClose}>
            <ChevronLeft aria-hidden="true" />
          </TapIcon>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-base leading-[22px] font-medium">{file?.name ?? "File"}</span>
            <span className="truncate text-xs leading-4 text-muted-foreground">{file ? `${file.type_label} · ${fileSize(file.size_bytes)}` : " "}</span>
          </div>
          {file ? (
            <>
              <TapIcon label="Download" onClick={() => actions.download([file])}>
                <Download aria-hidden="true" />
              </TapIcon>
              <FileMenu touch file={file} actions={actions} onRename={() => setRenaming(true)} onDelete={() => onDelete([file])} />
            </>
          ) : null}
        </div>
        <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-border ps-[18px] pe-3 max-sm:hidden">
          {file ? <FileTile file={file} size={28} /> : null}
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate type-caption text-muted-foreground">{file ? `${file.type_label} · ${fileSize(file.size_bytes)}` : " "}</span>
            {file && renaming ? (
              <NameEditor file={file} onDone={() => setRenaming(false)} className="h-[22px] type-title-section" />
            ) : (
              <SheetTitle className="truncate type-title-section">{file?.name ?? "File"}</SheetTitle>
            )}
          </div>
          <SheetDescription className="sr-only">Preview, details and the chats that used this file.</SheetDescription>
          {file ? (
            <>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Download" onClick={() => actions.download([file])}>
                <Download aria-hidden="true" />
              </Button>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Rename" onClick={() => setRenaming(true)}>
                <Pencil aria-hidden="true" />
              </Button>
            </>
          ) : null}
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-4">
          {query.isLoading ? (
            <p className="type-caption text-muted-foreground">Loading the file…</p>
          ) : query.isError || !file ? (
            <div role="alert" className="flex items-center gap-2 type-caption text-muted-foreground">
              This file could not load.
              <Button type="button" variant="link" size="sm" className="type-caption" onClick={() => void query.refetch()}>
                Retry
              </Button>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2">
                <h3 className="flex-1 type-title-section max-sm:type-caption max-sm:text-muted-foreground">Preview</h3>
                {table ? (
                  <span className="type-caption text-muted-foreground tabular-nums sm:hidden">
                    First {table.rows.length} of {table.total_rows.toLocaleString("en-US")} rows
                  </span>
                ) : null}
              </div>
              {tableLike && previewQuery.isLoading ? (
                <p className="type-caption text-muted-foreground">Loading the preview…</p>
              ) : table ? (
                <>
                  <div className="overflow-x-auto rounded-[10px] border border-border">
                    <table className="w-full border-collapse">
                      <thead>
                        <tr className="h-7 bg-subtle max-sm:h-10">
                          <th scope="col" className="w-[30px] border-b border-border max-sm:hidden">
                            <span className="sr-only">Row</span>
                          </th>
                          {table.columns.map((column, index) => {
                            const Icon = column.type === "number" ? Hash : column.type === "date" ? CalendarDays : CaseSensitive;
                            return (
                              <th
                                key={index}
                                scope="col"
                                className={cn(
                                  "border-b border-s border-border px-2 type-caption-medium whitespace-nowrap text-ink-secondary",
                                  column.type === "number" ? "text-end" : "text-start",
                                )}
                              >
                                <span className="inline-flex items-center gap-1">
                                  <Icon aria-hidden="true" className="size-3 text-muted-foreground max-sm:hidden" />
                                  {column.name}
                                </span>
                              </th>
                            );
                          })}
                        </tr>
                      </thead>
                      <tbody>
                        {table.rows.map((row, rowIndex) => (
                          <tr key={rowIndex} className="h-7 border-b border-divider last:border-b-0 max-sm:h-10">
                            <td className="text-center type-caption text-muted-foreground tabular-nums max-sm:hidden">{rowIndex + 1}</td>
                            {table.columns.map((column, index) => (
                              <td key={index} className={cn("border-s border-divider px-2 type-body whitespace-nowrap max-sm:text-sm max-sm:[&:nth-child(2)]:border-s-0", column.type === "number" ? "text-end tabular-nums" : "text-start")}>
                                {row[index] ?? ""}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="type-caption text-muted-foreground tabular-nums max-sm:hidden">
                    First {table.rows.length} of {table.total_rows.toLocaleString("en-US")} rows · {table.total_columns} columns
                  </p>
                </>
              ) : file.category === "image" ? (
                <ImagePreview fileId={file.id} name={file.name} />
              ) : (
                <div className="flex h-[120px] flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-input bg-subtle">
                  <FileTile file={file} size={28} />
                  <span className="type-caption text-muted-foreground">No preview for {file.type_label} files. Download it to open it.</span>
                </div>
              )}
              <div className="h-px shrink-0 bg-divider" />
              <h3 className="type-title-section max-sm:type-caption max-sm:text-muted-foreground">Details</h3>
              <div className="flex flex-col gap-1.5 max-sm:gap-0">
                <DetailRow label="Size">{fileSize(file.size_bytes)}</DetailRow>
                {file.rows !== null ? (
                  <DetailRow label="Rows">
                    {file.rows.toLocaleString("en-US")}
                    {file.columns !== null ? ` · ${file.columns} columns` : ""}
                  </DetailRow>
                ) : null}
                {file.pages ? <DetailRow label="Pages">{file.pages.toLocaleString("en-US")}</DetailRow> : null}
                {file.sheets ? <DetailRow label="Sheets">{file.sheets}</DetailRow> : null}
                {file.width && file.height ? (
                  <DetailRow label="Dimensions">
                    {file.width} × {file.height}
                  </DetailRow>
                ) : null}
                <DetailRow label="Uploaded">
                  {fileWhen(file.uploaded_at)}
                  {uploadedIn ? ` · in "${uploadedIn.title}"` : ""}
                </DetailRow>
                <DetailRow label="Who can use it">Only you, and chats you attach it to</DetailRow>
              </div>
              <div className="h-px shrink-0 bg-divider" />
              <div className="flex items-center gap-1.5">
                <h3 className="type-title-section">Used in</h3>
                <span className="inline-flex h-[18px] items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary tabular-nums">{file.used_in.length}</span>
              </div>
              {file.used_in.length ? (
                <ul className="flex flex-col gap-1.5 max-sm:gap-0 max-sm:[&>li+li]:border-t max-sm:[&>li+li]:border-divider">
                  {file.used_in.map((use) => (
                    <li key={use.thread_id}>
                      <button
                        type="button"
                        onClick={() => actions.openChat(use.thread_id)}
                        className="flex h-[30px] w-full items-center gap-2 rounded-[7px] border border-divider px-2 text-start outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring max-sm:h-14 max-sm:gap-3 max-sm:rounded-none max-sm:border-0 max-sm:px-1"
                      >
                        <MessageSquare aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground max-sm:hidden" />
                        <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-tile-slate-bg text-tile-slate sm:hidden">
                          <MessageSquare className="size-[18px]" />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate type-body text-lake-strong max-sm:text-sm max-sm:leading-5 max-sm:font-medium max-sm:text-foreground">{use.title}</span>
                          <span className="text-xs leading-4 text-muted-foreground sm:hidden">{fileWhen(use.used_at, false)}</span>
                        </span>
                        <span className="type-caption text-muted-foreground max-sm:hidden">{fileWhen(use.used_at, false)}</span>
                        <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground max-sm:size-4" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="type-caption text-muted-foreground">No chat has used this file yet.</p>
              )}
            </>
          )}
        </div>
        <div className="flex shrink-0 gap-2 border-t border-border px-3 pt-2 pb-[max(8px,env(safe-area-inset-bottom))] sm:hidden">
          <button type="button" disabled={!file} onClick={() => file && actions.attach([file])} className={TOUCH_SECONDARY}>
            Attach to chat
          </button>
          <button type="button" disabled={!file} onClick={() => file && actions.ask([file])} className={TOUCH_PRIMARY}>
            Ask in new chat
          </button>
        </div>
        <div className="flex h-[52px] shrink-0 items-center gap-2 border-t border-border ps-[18px] pe-4 max-sm:hidden">
          <Button type="button" variant="ghost" size="sm" disabled={!file} onClick={() => file && onDelete([file])}>
            <Trash2 aria-hidden="true" />
            Delete
          </Button>
          <span className="flex-1" />
          <Button type="button" variant="secondary" size="sm" disabled={!file} onClick={() => file && actions.attach([file])}>
            <Paperclip aria-hidden="true" />
            Attach to chat
          </Button>
          <Button type="button" size="sm" disabled={!file} onClick={() => file && actions.ask([file])}>
            <MessageSquarePlus aria-hidden="true" />
            Ask in new chat
          </Button>
        </div>
      </SheetContent>
    </Drawer>
  );
}

function namesLine(files: MyFile[]): string {
  const names = files.map((file) => file.name);
  if (names.length === 1) return `${names[0]} will be deleted from My files.`;
  if (names.length === 2) return `${names[0]} and ${names[1]} will be deleted from My files.`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more will be deleted from My files.`;
}

function DeleteDialog({ files, onCancel, onConfirm, pending }: { files: MyFile[]; onCancel: () => void; onConfirm: () => void; pending: boolean }) {
  const count = files.length;
  return (
    <AlertDialog open={count > 0} onOpenChange={(open) => (open ? undefined : onCancel())}>
      <AlertDialogContent placement="center" className="top-[250px] translate-y-0 gap-0 p-0 sm:max-w-[480px]">
        <AlertDialogHeader className="flex-row items-start gap-2.5 ps-5 pe-3 pt-4 pb-3.5 text-start">
          <ToneTile tone="rose">
            <Trash2 />
          </ToneTile>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <AlertDialogTitle className="type-title-section">{count === 1 ? "Delete this file?" : `Delete ${count} files?`}</AlertDialogTitle>
            <AlertDialogDescription className="type-caption text-muted-foreground">{namesLine(files)}</AlertDialogDescription>
          </div>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" onClick={onCancel}>
            <X aria-hidden="true" />
          </Button>
        </AlertDialogHeader>
        <div className="px-5 pt-1 pb-[18px]">
          <div className="flex gap-2 rounded-lg bg-subtle px-3 py-2.5">
            <Info aria-hidden="true" className="mt-px size-3.5 shrink-0 text-muted-foreground" />
            <p className="type-caption text-ink-secondary">Removing a file doesn’t change answers already given. Chats that used it will show “File removed”.</p>
          </div>
        </div>
        <AlertDialogFooter className="h-[52px] flex-row items-center justify-end gap-2 border-t border-border ps-5 pe-4">
          <AlertDialogCancel className={buttonVariants({ variant: "ghost", size: "sm" })} onClick={onCancel}>
            Cancel
          </AlertDialogCancel>
          <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={onConfirm}>
            {count === 1 ? "Delete file" : `Delete ${count} files`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function StudioMyFiles() {
  const actions = useMyFilesActions();
  const query = useQuery({ queryKey: fileKeys.list, queryFn: ({ signal }) => myFilesApi.list(signal) });
  const all = useMemo(() => query.data?.files ?? [], [query.data]);
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("used");
  const [text, setText] = useState("");
  const [grid, setGrid] = useState(false);
  const [pageSize, setPageSize] = useState<(typeof PAGE_SIZES)[number]>(50);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<MyFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const [searching, setSearching] = useState(false);
  const phone = useIsMobile();

  const counts = useMemo(() => {
    const out: Record<Filter, number> = { all: all.length, spreadsheet: 0, document: 0, image: 0, other: 0 };
    for (const file of all) out[file.category] += 1;
    return out;
  }, [all]);
  const shown = useMemo(() => {
    const needle = text.trim().toLowerCase();
    const rows = all.filter((file) => (filter === "all" || file.category === filter) && (!needle || file.name.toLowerCase().includes(needle)));
    if (sort === "name") return [...rows].sort((a, b) => a.name.localeCompare(b.name));
    if (sort === "uploaded") return [...rows].sort((a, b) => String(b.uploaded_at).localeCompare(String(a.uploaded_at)));
    return [...rows].sort((a, b) => lastUsed(b).localeCompare(lastUsed(a)));
  }, [all, filter, text, sort]);
  const pages = Math.max(1, Math.ceil(shown.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = shown.slice(current * pageSize, (current + 1) * pageSize);
  const picked = all.filter((file) => selected.has(file.id));

  useEffect(() => {
    // A deleted or filtered-out file leaves the selection.
    setSelected((prev) => {
      const ids = new Set(all.map((file) => file.id));
      const next = new Set([...prev].filter((id) => ids.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [all]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () =>
    setSelected((prev) => {
      const on = visible.every((file) => prev.has(file.id));
      const next = new Set(prev);
      for (const file of visible) {
        if (on) next.delete(file.id);
        else next.add(file.id);
      }
      return next;
    });
  const onFiles = (files: File[]) => actions.upload.mutate(files);
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length) onFiles(files);
  };
  const confirmDelete = () => {
    const ids = deleting.map((file) => file.id);
    actions.remove.mutate(ids, {
      onSuccess: () => {
        setDeleting([]);
        if (previewId && ids.includes(previewId)) setPreviewId(null);
      },
    });
  };

  const empty = query.isSuccess && all.length === 0;
  const footer = (
    <div className="flex h-9 items-center gap-2 border-t border-border ps-3 pe-2.5">
      <span className="type-caption text-muted-foreground tabular-nums">{shown.length === 1 ? "1 file" : `${shown.length} files`}</span>
      <span className="flex-1" />
      <span className="type-caption text-muted-foreground max-sm:hidden">Rows per page</span>
      <DropdownMenu>
        <DropdownMenuTrigger className="inline-flex h-[22px] w-[60px] items-center justify-between rounded-md border border-input bg-surface px-2 type-caption tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:hidden">
          {pageSize}
          <ChevronRight aria-hidden="true" className="size-3 rotate-90 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuRadioGroup
            value={String(pageSize)}
            onValueChange={(value) => {
              setPageSize(Number(value) as (typeof PAGE_SIZES)[number]);
              setPage(0);
            }}
          >
            {PAGE_SIZES.map((size) => (
              <DropdownMenuRadioItem key={size} value={String(size)}>
                {size}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <span className="type-caption text-ink-secondary tabular-nums">
        {shown.length ? `${current * pageSize + 1}–${current * pageSize + visible.length} of ${shown.length}` : "0 of 0"}
      </span>
      <Button type="button" variant="secondary" size="icon-sm" aria-label="Previous page" disabled={current === 0} onClick={() => setPage(current - 1)}>
        <ChevronLeft aria-hidden="true" />
      </Button>
      <Button type="button" variant="secondary" size="icon-sm" aria-label="Next page" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
        <ChevronRight aria-hidden="true" />
      </Button>
    </div>
  );

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragging(false);
      }}
      onDrop={onDrop}
    >
      {phone ? null : (
      <div className="flex items-center gap-2.5 px-5 pt-4 pb-3.5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h1 className="type-title-page">My files</h1>
          <p className="type-caption text-muted-foreground">{DESCRIPTION}</p>
        </div>
        <UploadButton onFiles={onFiles} disabled={actions.upload.isPending} />
      </div>
      )}
      {/* M22: the phone app bar, with the space used under the title. */}
      {phone ? (
      <div className="flex h-[52px] shrink-0 items-center gap-1 border-b border-divider ps-4 pe-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 className="truncate type-title-section">My files</h1>
          <p className="truncate type-caption text-muted-foreground tabular-nums">{fileSize(all.reduce((sum, file) => sum + file.size_bytes, 0))} used</p>
        </div>
        <TapIcon label="Search files" aria-pressed={searching} onClick={() => setSearching((value) => !value)}>
          <Search aria-hidden="true" />
        </TapIcon>
        <UploadButton touch onFiles={onFiles} disabled={actions.upload.isPending} />
      </div>
      ) : null}
      {empty ? (
        <div className="flex min-h-0 flex-1 flex-col px-5 pt-1 pb-5 max-sm:px-4">
          <div
            className={cn(
              "flex flex-1 flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed px-6 text-center",
              dragging ? "border-lake bg-lake-subtle" : "border-input bg-subtle",
            )}
          >
            <span className="inline-flex size-11 items-center justify-center rounded-xl border border-border bg-surface">
              <FolderOpen aria-hidden="true" className="size-5 text-muted-foreground" />
            </span>
            <h2 className="type-title-section">No files yet</h2>
            <p className="type-body text-ink-secondary">Files you attach in a chat appear here, so you can use them again in another chat.</p>
            <p className="type-caption text-muted-foreground">CSV, XLSX, PDF, DOCX or images · drop them here or upload</p>
            <div className="flex gap-2">
              <UploadButton variant="secondary" onFiles={onFiles} disabled={actions.upload.isPending} />
              {/* Upload in the header is the page's one primary button (RULES §4). */}
              <Button type="button" size="sm" variant="secondary" onClick={actions.startChat}>
                <SquarePen aria-hidden="true" />
                Start a chat
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-1 pb-4 max-sm:gap-2 max-sm:px-4 max-sm:pt-3">
          {selected.size ? (
            <div className="flex h-[26px] shrink-0 items-center gap-2 rounded-lg bg-lake-subtle px-2.5">
              <Checkbox
                checked={picked.length === all.length ? true : "indeterminate"}
                onCheckedChange={() => setSelected(new Set())}
                aria-label="Clear selection"
              />
              <span className="type-body-medium text-lake-strong tabular-nums">{selected.size} selected</span>
              <span className="flex-1" />
              <Button type="button" variant="ghost" size="sm" onClick={() => actions.attach(picked)}>
                <Paperclip aria-hidden="true" />
                <span className="max-sm:sr-only">Attach to chat</span>
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => actions.download(picked)}>
                <Download aria-hidden="true" />
                <span className="max-sm:sr-only">Download</span>
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setDeleting(picked)}>
                <Trash2 aria-hidden="true" />
                <span className="max-sm:sr-only">Delete</span>
              </Button>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Clear selection" onClick={() => setSelected(new Set())}>
                <X aria-hidden="true" />
              </Button>
            </div>
          ) : (
            phone ? (
            <div className="flex shrink-0 flex-col gap-2">
              {searching ? (
                <label className="flex h-11 items-center gap-2 rounded-xl border border-input bg-surface px-3">
                  <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <input
                    autoFocus
                    value={text}
                    onChange={(event) => {
                      setText(event.target.value);
                      setPage(0);
                    }}
                    placeholder="Search files"
                    aria-label="Search files"
                    className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
                  />
                </label>
              ) : null}
              <div role="radiogroup" aria-label="File type" className="-mx-4 flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none]">
                {(
                  [
                    ["all", "All"],
                    ["spreadsheet", "Spreadsheets"],
                    ["document", "Documents"],
                    ["image", "Images"],
                    ["other", "Other"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={filter === value}
                    onClick={() => {
                      setFilter(value);
                      setPage(0);
                    }}
                    className={cn(
                      "inline-flex h-9 shrink-0 items-center rounded-lg ps-2 pe-2.5 type-caption-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      filter === value ? "bg-foreground text-background" : "bg-muted text-foreground",
                    )}
                  >
                    {label} {counts[value]}
                  </button>
                ))}
              </div>
            </div>
            ) : (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <label className="flex h-[26px] w-[220px] items-center gap-1.5 rounded-(--radius-nav) border border-shell bg-surface ps-2 pe-[5px] transition-[border-color,box-shadow] focus-within:border-lake focus-within:ring-[3px] focus-within:ring-lake/18">
                <Search aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
                <input
                  value={text}
                  onChange={(event) => {
                    setText(event.target.value);
                    setPage(0);
                  }}
                  placeholder="Search files"
                  aria-label="Search files"
                  className="min-w-0 flex-1 bg-transparent type-body outline-none placeholder:text-muted-foreground"
                />
              </label>
              <Segmented
                label="File type"
                value={filter}
                onChange={(value) => {
                  setFilter(value);
                  setPage(0);
                }}
                items={[
                  { value: "all", label: "All", count: counts.all },
                  { value: "spreadsheet", label: "Spreadsheets", count: counts.spreadsheet },
                  { value: "document", label: "Documents", count: counts.document },
                  { value: "image", label: "Images", count: counts.image },
                  { value: "other", label: "Other", count: counts.other },
                ]}
              />
              <span className="flex-1" />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="ghost" size="sm">
                    <ArrowUpDown aria-hidden="true" />
                    {sort === "used" ? "Last used" : sort === "uploaded" ? "Uploaded" : "Name"}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuRadioGroup value={sort} onValueChange={(value) => setSort(value as Sort)}>
                    <DropdownMenuRadioItem value="used">Last used</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="uploaded">Uploaded</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="name">Name</DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              <ViewToggle grid={grid} onChange={setGrid} />
            </div>
            )
          )}
          {query.isLoading ? (
            <p className="type-caption text-muted-foreground">Loading your files…</p>
          ) : query.isError ? (
            <div role="alert" className="flex items-center gap-2 type-caption text-muted-foreground">
              Your files could not load.
              <Button type="button" variant="link" size="sm" className="type-caption" onClick={() => void query.refetch()}>
                Retry
              </Button>
            </div>
          ) : shown.length === 0 ? (
            <EmptyState icon={Search} title="No files match" description="Try another type or search." className="py-16" />
          ) : phone ? (
            <PhoneFileList files={visible} onPreview={setPreviewId} actions={actions} onDelete={setDeleting} setRenaming={setRenaming} />
          ) : grid ? (
            <FileGrid files={visible} onPreview={setPreviewId} actions={actions} onDelete={setDeleting} setRenaming={setRenaming} />
          ) : (
            <FileTable
              files={visible}
              total={shown.length}
              selected={selected}
              onToggle={toggle}
              onToggleAll={toggleAll}
              previewId={previewId}
              renaming={renaming}
              setRenaming={setRenaming}
              onPreview={setPreviewId}
              onDelete={setDeleting}
              actions={actions}
              footer={footer}
            />
          )}
          {grid && renaming ? (
            <div className="flex items-center gap-2">
              {(() => {
                const file = all.find((item) => item.id === renaming);
                return file ? <NameEditor file={file} onDone={() => setRenaming(null)} /> : null;
              })()}
            </div>
          ) : null}
          {phone ? null : <StorageLine files={all} />}
        </div>
      )}
      {dragging && !empty ? (
        <div className="pointer-events-none absolute inset-2 flex items-center justify-center rounded-xl border-2 border-dashed border-lake bg-lake-subtle/80">
          <span className="type-body-medium text-lake-strong">Drop files to upload</span>
        </div>
      ) : null}
      <PreviewDrawer fileId={previewId} onClose={() => setPreviewId(null)} onDelete={setDeleting} actions={actions} />
      <DeleteDialog files={deleting} onCancel={() => setDeleting([])} onConfirm={confirmDelete} pending={actions.remove.isPending} />
    </div>
  );
}
