import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, Database, Folder, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { fileSize } from "./files/api";
import { HeaderClose, IconTile } from "./capability-parts";
import { fileKind } from "./composer-parts";
import { stageAttachApi, stageFileRefusal, stageKeys, type StageEntry, type StagePick } from "./stage-attach";

/**
 * "From a stage" (frames F4 and M3): the F4b picker dialog for the stages the
 * active role can read. Pick a stage, open its folders and check up to
 * `limit` files. A file of a type or size the composer does not take is
 * listed but cannot be checked, with the reason in its row. A stage the role
 * cannot read says so instead of listing anything.
 */
export function StagePicker({
  open,
  onOpenChange,
  limit,
  maxBytes,
  onAttach,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  limit: number;
  /** The largest file this workspace reads from a stage. */
  maxBytes: number;
  onAttach: (picks: StagePick[]) => void;
}) {
  const stages = useQuery({
    queryKey: stageKeys.list,
    queryFn: ({ signal }) => stageAttachApi.stages(signal),
    enabled: open,
    staleTime: 30_000,
  });
  const [stageId, setStageId] = useState("");
  const [prefix, setPrefix] = useState("");
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<StagePick[]>([]);
  const all = useMemo(() => stages.data?.stages ?? [], [stages.data]);
  const stage = all.find((item) => item.id === stageId) ?? null;
  const files = useQuery({
    queryKey: stageKeys.files(stageId, prefix),
    queryFn: ({ signal }) => stageAttachApi.files(stageId, prefix, signal),
    enabled: open && Boolean(stage),
    retry: false,
  });
  const words = search.trim().toLowerCase();
  const entries = useMemo(() => {
    const listed = files.data?.files ?? [];
    return words ? listed.filter((entry) => entry.name.toLowerCase().includes(words)) : listed;
  }, [files.data, words]);
  const close = (next: boolean) => {
    if (!next) {
      setPicked([]);
      setSearch("");
      setPrefix("");
    }
    onOpenChange(next);
  };
  const pathOf = (entry: StageEntry) => (prefix ? `${prefix}/${entry.name}` : entry.name);
  const isPicked = (path: string) => picked.some((item) => item.stage.id === stageId && item.path === path);
  const toggle = (entry: StageEntry) => {
    if (!stage) return;
    const path = pathOf(entry);
    setPicked((current) =>
      isPicked(path)
        ? current.filter((item) => !(item.stage.id === stage.id && item.path === path))
        : current.length >= limit ? current : [...current, { stage, path, size: entry.size }],
    );
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100dvh-170px)] flex-col gap-0 overflow-hidden p-0 sm:top-[150px] sm:max-w-[600px] sm:translate-y-0"
      >
        <DialogHeader className="mx-0 flex-row items-center gap-2.5 pt-4 pr-3 pb-3.5 pl-5">
          <IconTile tone="slate">
            <Database aria-hidden="true" />
          </IconTile>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <DialogTitle>Attach from a stage</DialogTitle>
            <DialogDescription className="type-caption text-muted-foreground">
              Pick up to {limit} {limit === 1 ? "file" : "files"} from a stage your role can read.
            </DialogDescription>
          </div>
          <HeaderClose />
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 px-5 pt-1 pb-[18px]">
          <div className="flex h-7 shrink-0 items-center gap-2">
            <Select value={stageId} onValueChange={(value) => { setStageId(value); setPrefix(""); setSearch(""); }}>
              <SelectTrigger className="w-[200px] shrink-0" aria-label="Stage">
                <SelectValue placeholder={stages.isPending ? "Loading stages…" : "Pick a stage"} />
              </SelectTrigger>
              <SelectContent>
                {all.map((item) => (
                  <SelectItem key={item.id} value={item.id}>@{item.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-input bg-surface px-2.5 focus-within:border-lake focus-within:ring-2 focus-within:ring-ring">
              <Search aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search files"
                aria-label="Search files"
                disabled={!stage}
                className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
              />
            </label>
          </div>
          <ul aria-label="Stage files" className="flex min-h-[176px] flex-1 flex-col gap-0.5 overflow-y-auto">
            {stages.isError ? (
              <li role="alert" className="px-2 py-3 type-body text-destructive">The stages could not be loaded.</li>
            ) : !stages.isPending && all.length === 0 ? (
              <li className="px-2 py-3 type-body text-muted-foreground">Your role cannot read any stage.</li>
            ) : !stage ? (
              <li className="px-2 py-3 type-body text-muted-foreground">Pick a stage to see its files.</li>
            ) : (
              <>
                {prefix ? (
                  <li>
                    <button type="button" onClick={() => setPrefix(prefix.split("/").slice(0, -1).join("/"))}
                      className="flex h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left hover:bg-subtle">
                      <ChevronLeft aria-hidden="true" className="size-4 text-ink-secondary" />
                      <span className="truncate type-body-medium text-foreground">@{stage.name}/{prefix}</span>
                    </button>
                  </li>
                ) : null}
                {files.isPending ? (
                  <li role="status" className="px-2 py-3 type-body text-muted-foreground">Loading files…</li>
                ) : files.isError ? (
                  <li role="alert" className="px-2 py-3 type-body text-destructive">
                    Your role cannot read the files in @{stage.name}. {(files.error as Error).message}
                  </li>
                ) : entries.length === 0 ? (
                  <li className="px-2 py-3 type-body text-muted-foreground">
                    {words ? "No files match your search." : "This stage has no files."}
                  </li>
                ) : (
                  entries.map((entry) => entry.is_dir ? (
                    <li key={`dir:${entry.name}`}>
                      <button type="button" onClick={() => { setPrefix(pathOf(entry)); setSearch(""); }}
                        className="flex h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left hover:bg-subtle">
                        <span className="size-4" aria-hidden="true" />
                        <IconTile tone="slate"><Folder aria-hidden="true" /></IconTile>
                        <span className="truncate type-body-medium text-foreground">{entry.name}</span>
                      </button>
                    </li>
                  ) : (
                    <FileRow key={entry.name} entry={entry} cap={maxBytes} checked={isPicked(pathOf(entry))}
                      full={picked.length >= limit} onToggle={() => toggle(entry)} />
                  ))
                )}
              </>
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
            disabled={!picked.length}
            onClick={() => {
              onAttach(picked);
              close(false);
            }}
          >
            {picked.length > 1 ? `Attach ${picked.length} files` : "Attach file"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A 44 px checkbox row as in F4b; a file the composer does not take says why and cannot be checked. */
function FileRow({ entry, cap, checked, full, onToggle }: { entry: StageEntry; cap: number; checked: boolean; full: boolean; onToggle: () => void }) {
  const kind = fileKind(entry.name);
  const refusal = stageFileRefusal(entry, cap);
  const blocked = Boolean(refusal) || (!checked && full);
  const id = `stage-pick-${entry.name}`;
  return (
    <li>
      <label
        htmlFor={id}
        className={cn(
          "flex h-11 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 transition-colors",
          checked ? "bg-lake-subtle" : "hover:bg-subtle",
          blocked && "cursor-not-allowed opacity-60",
        )}
      >
        <Checkbox id={id} checked={checked} disabled={blocked} onCheckedChange={onToggle} />
        <IconTile tone={kind.tone}>{kind.icon}</IconTile>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate type-body-medium text-foreground">{entry.name}</span>
          <span className="truncate type-caption text-muted-foreground">
            {fileSize(entry.size)}
            {refusal ? ` · ${refusal}` : ""}
          </span>
        </span>
      </label>
    </li>
  );
}
