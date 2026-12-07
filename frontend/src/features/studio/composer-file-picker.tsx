import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Folder, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { fileKeys, fileSize, myFilesApi, typeLine, type MyFile } from "./files/api";
import { fileWhen } from "./files/my-files";
import { HeaderClose, IconTile } from "./capability-parts";
import { Segmented } from "./news/paper-parts";
import { fileKind } from "./composer-parts";

/** How many files the picker lists under "Recent", newest use first. */
const RECENT = 6;

/**
 * Frame F4b "Pick from My files": the kit dialog, 600 wide at y 150, with a search field, a
 * Recent / All switch and one checkbox row per file (a 30 px type tile, the
 * name over "type · size · used in …", the last use on the right). The chat
 * reads only the files picked here; the limit is what the composer still
 * accepts.
 */
export function MyFilesPicker({
  open,
  onOpenChange,
  limit,
  onAttach,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Files the composer can still take. */
  limit: number;
  onAttach: (files: MyFile[]) => void;
}) {
  const files = useQuery({
    queryKey: fileKeys.list,
    queryFn: ({ signal }) => myFilesApi.list(signal),
    enabled: open,
    staleTime: 30_000,
  });
  const [search, setSearch] = useState("");
  const [scope, setScope] = useState<"recent" | "all">("recent");
  const [picked, setPicked] = useState<string[]>([]);
  const all = useMemo(() => files.data?.files ?? [], [files.data]);
  const words = search.trim().toLowerCase();
  const visible = useMemo(() => {
    const ordered = [...all].sort((a, b) =>
      (b.last_used_at ?? b.uploaded_at ?? "").localeCompare(a.last_used_at ?? a.uploaded_at ?? ""),
    );
    const matching = words ? ordered.filter((file) => file.name.toLowerCase().includes(words)) : ordered;
    return scope === "recent" && !words ? matching.slice(0, RECENT) : matching;
  }, [all, scope, words]);
  const close = (next: boolean) => {
    if (!next) {
      setPicked([]);
      setSearch("");
    }
    onOpenChange(next);
  };
  const toggle = (id: string) =>
    setPicked((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : current.length >= limit ? current : [...current, id],
    );
  const chosen = all.filter((file) => picked.includes(file.id));
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100dvh-170px)] flex-col gap-0 overflow-hidden p-0 sm:top-[150px] sm:max-w-[600px] sm:translate-y-0"
      >
        <DialogHeader className="mx-0 flex-row items-center gap-2.5 pt-4 pr-3 pb-3.5 pl-5">
          <IconTile tone="slate">
            <Folder aria-hidden="true" />
          </IconTile>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <DialogTitle>Attach from My files</DialogTitle>
            <DialogDescription className="type-caption text-muted-foreground">
              Pick up to {limit} {limit === 1 ? "file" : "files"}. The chat can read only the files you attach.
            </DialogDescription>
          </div>
          <HeaderClose />
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 px-5 pt-1 pb-[18px]">
        <div className="flex h-7 shrink-0 items-center gap-2">
          <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-input bg-surface px-2.5 focus-within:border-lake focus-within:ring-2 focus-within:ring-ring">
            <Search aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search files"
              aria-label="Search files"
              className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
            />
          </label>
          <Segmented
            label="Show"
            items={[
              { value: "recent", label: "Recent" },
              { value: "all", label: "All", count: files.data ? all.length : undefined },
            ]}
            value={scope}
            onChange={setScope}
          />
        </div>
        <ul aria-label="Your files" className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
          {files.isPending ? (
            <li role="status" className="px-2 py-3 type-body text-muted-foreground">Loading your files…</li>
          ) : files.isError ? (
            <li role="alert" className="flex items-center gap-2 px-2 py-3 type-body text-destructive">
              Your files could not be loaded.
              <Button variant="ghost" size="sm" onClick={() => void files.refetch()}>Retry</Button>
            </li>
          ) : visible.length === 0 ? (
            <li className="px-2 py-3 type-body text-muted-foreground">
              {words ? "No files match your search." : "No files yet. Files you attach in chats are kept here."}
            </li>
          ) : (
            visible.map((file) => <PickRow key={file.id} file={file} checked={picked.includes(file.id)} full={picked.length >= limit} onToggle={() => toggle(file.id)} />)
          )}
        </ul>
        </div>
        <DialogFooter className="mx-0 h-[52px] shrink-0 flex-row items-center justify-end gap-2 border-t border-border py-0 pr-4 pl-5">
          <span className="min-w-0 flex-1 type-caption text-ink-secondary" aria-live="polite">
            {picked.length ? `${picked.length} selected` : "None selected"}
          </span>
          <Button variant="ghost" size="sm" onClick={() => close(false)}>Cancel</Button>
          <Button
            size="sm"
            disabled={!chosen.length}
            onClick={() => {
              onAttach(chosen);
              close(false);
            }}
          >
            {chosen.length > 1 ? `Attach ${chosen.length} files` : "Attach file"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A 44 px checkbox row; the selected row sits on the lake tint. */
function PickRow({ file, checked, full, onToggle }: { file: MyFile; checked: boolean; full: boolean; onToggle: () => void }) {
  const kind = fileKind(file.name);
  const used = file.used_in[0]?.title ?? file.uploaded_in?.title;
  const id = `pick-${file.id}`;
  return (
    <li>
      <label
        htmlFor={id}
        className={cn(
          "flex h-11 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 transition-colors",
          checked ? "bg-lake-subtle" : "hover:bg-subtle",
          !checked && full && "cursor-not-allowed opacity-60",
        )}
      >
        <Checkbox id={id} checked={checked} disabled={!checked && full} onCheckedChange={onToggle} />
        <IconTile tone={kind.tone}>{kind.icon}</IconTile>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate type-body-medium text-foreground">{file.name}</span>
          <span className="truncate type-caption text-muted-foreground">
            {typeLine(file)} · {fileSize(file.size_bytes)}
            {used ? ` · used in ${used}` : ""}
          </span>
        </span>
        <span className="shrink-0 type-caption text-muted-foreground tabular-nums">
          {fileWhen(file.last_used_at ?? file.uploaded_at)}
        </span>
      </label>
    </li>
  );
}
