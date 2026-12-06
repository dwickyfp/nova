import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bookmark, ChevronLeft, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/auth-store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { StatusBadge } from "@/components/ui/status-badge";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { capabilitiesApi, capabilityKeys, useMemorySummary, type StudioMemory } from "./capabilities-api";
import { DangerDialog, EmptyState, IconTile, LoadError, RowMenu, SearchField } from "./capability-parts";

const DATE = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
const PAGE_SIZES = [25, 50, 100] as const;
/** C4 draws the row menu 19 px below its trigger, its right edge 39 px left of the trigger's (measured offsets). */
const MENU_OFFSET = { side: 19, align: 56 };

/** "From chat: Q4 board pack · Nov 28" or "Added by you · Nov 12". */
export function memoryOrigin(memory: StudioMemory): string {
  const date = DATE.format(new Date(memory.created_at));
  if (memory.source === "manual") return `Added by you · ${date}`;
  return memory.source_title ? `From chat: ${memory.source_title} · ${date}` : `From a chat · ${date}`;
}

/**
 * Memory (C4): the "Use memory in chats" switch, then every memory kept under
 * the active role with where it came from and its scope. Memory never stores
 * passwords or query results; the service refuses both.
 */
export function MemoryTab({ agentId, agentName }: { agentId: string | null; agentName: string | null }) {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState<number>(50);
  const [editing, setEditing] = useState<StudioMemory | "new" | null>(null);
  const [deleting, setDeleting] = useState<StudioMemory | null>(null);
  const [clearing, setClearing] = useState(false);
  const owner = useAuthStore((state) => state.auth.user?.username);
  const epoch = useAuthStore((state) => state.securityEpoch);
  const queryClient = useQueryClient();
  const memories = useQuery({
    queryKey: capabilityKeys.memories(owner, epoch, page * pageSize, pageSize),
    queryFn: () => capabilitiesApi.memories(page * pageSize, pageSize),
    staleTime: 0,
  });
  const summary = useMemorySummary();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["studio", "memory"] });
  const enabled = summary.data?.enabled ?? memories.data?.enabled ?? true;
  const toggle = useMutation({
    mutationFn: (next: boolean) => capabilitiesApi.savePreferences({ memory_enabled: next }),
    onMutate: (next) => {
      queryClient.setQueryData(capabilityKeys.memorySummary(owner, epoch), (current: typeof summary.data) =>
        current ? { ...current, enabled: next } : current,
      );
    },
    onError: (error) => toast.error(error.message || "Memory could not be turned on or off"),
    onSettled: () => void refresh(),
  });
  const remove = useMutation({
    mutationFn: (memoryId: string) => capabilitiesApi.deleteMemory(memoryId),
    onSuccess: async () => {
      setDeleting(null);
      await refresh();
      toast.success("Memory deleted");
    },
  });
  const clear = useMutation({
    mutationFn: capabilitiesApi.clearMemory,
    onSuccess: async () => {
      setClearing(false);
      setPage(0);
      await refresh();
      toast.success("Memory cleared");
    },
  });

  const items = memories.data?.memories ?? [];
  const total = memories.data?.total ?? 0;
  const words = search.trim().toLowerCase();
  const visible = items.filter((memory) =>
    `${memory.fact} ${memoryOrigin(memory)}`.toLowerCase().includes(words),
  );
  const first = total ? page * pageSize + 1 : 0;
  const last = Math.min(total, page * pageSize + items.length);

  return (
    <>
      <div className="flex h-[52px] shrink-0 items-center gap-3 rounded-[10px] border border-border px-3.5">
        <IconTile tone="slate">
          <Bookmark aria-hidden="true" />
        </IconTile>
        <div className="flex min-w-0 flex-1 flex-col">
          <span id="memory-switch-label" className="truncate type-body-medium text-foreground">
            Use memory in chats
          </span>
          <span className="truncate type-caption text-muted-foreground">
            Astro saves facts you tell it and uses them in later chats. Memory never stores passwords or query results.
          </span>
        </div>
        <Switch
          aria-labelledby="memory-switch-label"
          checked={enabled}
          disabled={summary.isPending || toggle.isPending}
          onCheckedChange={(next) => toggle.mutate(next)}
        />
      </div>
      <div className="flex min-h-[26px] flex-wrap items-center gap-2">
        <SearchField label="Search memory" value={search} onChange={setSearch} />
        <span className="flex-1" />
        {memories.isSuccess ? (
          <span className="type-caption text-muted-foreground tabular-nums">
            {total === 1 ? "1 memory" : `${total} memories`}
          </span>
        ) : null}
        <Button variant="outline" size="sm" onClick={() => setEditing("new")}>
          <Plus aria-hidden="true" />
          Add memory
        </Button>
      </div>
      {memories.isPending ? (
        <p role="status" className="py-6 type-body text-muted-foreground">Loading memories…</p>
      ) : memories.isError ? (
        <LoadError label="Memories could not be loaded." retry={() => void memories.refetch()} />
      ) : visible.length ? (
        <div className="overflow-hidden rounded-xl border border-border bg-surface">
          <table className="w-full table-fixed">
            <thead>
              <tr className="h-[29px] border-b border-border type-caption text-muted-foreground">
                <th scope="col" className="px-2.5 text-start font-normal">What Astro remembers</th>
                <th scope="col" className="hidden w-[290px] px-2.5 text-start font-normal md:table-cell">Where it came from</th>
                <th scope="col" className="hidden w-[120px] px-2.5 text-start font-normal sm:table-cell">Scope</th>
                <th scope="col" className="w-11"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((memory) => (
                <tr key={memory.memory_id} className="h-[34px] border-b border-divider hover:bg-subtle">
                  <td className="truncate px-2.5 type-body-medium text-foreground" title={memory.fact}>{memory.fact}</td>
                  <td className="hidden truncate px-2.5 type-body text-foreground md:table-cell">{memoryOrigin(memory)}</td>
                  <td className="hidden px-2.5 sm:table-cell">
                    {memory.scope === "all_chats" ? (
                      <StatusBadge tone="neutral">All chats</StatusBadge>
                    ) : (
                      <StatusBadge tone="info" title={memory.agent_name ?? undefined}>This agent</StatusBadge>
                    )}
                  </td>
                  <td className="ps-2.5 pe-[5px] text-end">
                    <RowMenu label={`Actions for memory: ${memory.fact}`} offset={MENU_OFFSET}>
                      <DropdownMenuItem
                        disabled={memory.shared_definition}
                        title={memory.shared_definition ? "A shared definition changes through review" : undefined}
                        onSelect={() => setEditing(memory)}
                      >
                        <Pencil aria-hidden="true" />
                        Edit
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={() => {
                          remove.reset();
                          setDeleting(memory);
                        }}
                      >
                        <Trash2 aria-hidden="true" />
                        Delete
                      </DropdownMenuItem>
                    </RowMenu>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="-mt-px flex h-9 items-center gap-2 border-t border-border ps-3 pe-2.5">
            <span className="type-caption text-muted-foreground tabular-nums">
              Showing {first}–{last} of {total}
            </span>
            <span className="flex-1" />
            <span id="memory-page-size" className="type-caption text-muted-foreground">Rows per page</span>
            <Select
              value={String(pageSize)}
              onValueChange={(value) => {
                setPageSize(Number(value));
                setPage(0);
              }}
            >
              <SelectTrigger aria-labelledby="memory-page-size" className="h-[22px] w-[60px] type-body">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PAGE_SIZES.map((size) => (
                  <SelectItem key={size} value={String(size)}>{size}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Previous page"
              disabled={page === 0}
              onClick={() => setPage((value) => Math.max(0, value - 1))}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Next page"
              disabled={last >= total}
              onClick={() => setPage((value) => value + 1)}
            >
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>
        </div>
      ) : (
        <EmptyState
          icon={<Bookmark aria-hidden="true" />}
          title={words ? "No memories match your search" : "No memories yet"}
          description={
            words
              ? "Try other words."
              : "Tell Astro something lasting, such as how you report money, or add a memory yourself."
          }
        />
      )}
      <div className="flex h-7 shrink-0 items-center gap-2">
        <p className="min-w-0 flex-1 type-caption text-muted-foreground">
          Memory belongs to you. Other people and roles never see it.
        </p>
        <Button variant="ghost" size="sm" disabled={!total} onClick={() => { clear.reset(); setClearing(true); }}>
          <Trash2 aria-hidden="true" />
          Clear all memory
        </Button>
      </div>
      {editing ? (
        <MemoryEditor
          memory={editing === "new" ? null : editing}
          agentId={agentId}
          agentName={agentName}
          onClose={() => setEditing(null)}
          onSaved={() => void refresh()}
        />
      ) : null}
      <DangerDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title="Delete memory?"
        description="Astro forgets this in every chat it applied to."
        confirm="Delete memory"
        busyLabel="Deleting…"
        busy={remove.isPending}
        error={remove.error?.message}
        onConfirm={() => deleting && remove.mutate(deleting.memory_id)}
        width={460}
        top={250}
      />
      <DangerDialog
        open={clearing}
        onOpenChange={setClearing}
        title="Clear all memory?"
        description={`Astro forgets all ${total} ${total === 1 ? "thing" : "things"} it remembers about you, in every chat and agent. This cannot be undone.`}
        confirm="Clear all memory"
        busyLabel="Clearing…"
        busy={clear.isPending}
        error={clear.error?.message}
        onConfirm={() => clear.mutate()}
        width={480}
        top={260}
      />
    </>
  );
}

function MemoryEditor({
  memory,
  agentId,
  agentName,
  onClose,
  onSaved,
}: {
  memory: StudioMemory | null;
  agentId: string | null;
  agentName: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [fact, setFact] = useState(memory?.fact ?? "");
  const [scope, setScope] = useState<StudioMemory["scope"]>(memory?.scope ?? "all_chats");
  const save = useMutation({
    mutationFn: async (): Promise<void> => {
      if (memory) await capabilitiesApi.editMemory(memory.memory_id, fact.trim());
      else await capabilitiesApi.addMemory({ fact: fact.trim(), scope, agent_id: scope === "this_agent" ? agentId : null });
    },
    onSuccess: () => {
      onSaved();
      toast.success(memory ? "Memory saved" : "Memory added");
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !save.isPending) onClose(); }}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>{memory ? "Edit memory" : "Add memory"}</DialogTitle>
          <DialogDescription>
            One plain statement Astro should keep in mind. Never add passwords or figures from a query.
          </DialogDescription>
        </DialogHeader>
        <form
          id="memory-form"
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (fact.trim()) save.mutate();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="memory-fact" className="type-caption text-ink-secondary">What Astro remembers</Label>
            <Input
              id="memory-fact"
              value={fact}
              maxLength={500}
              autoFocus
              onChange={(event) => {
                setFact(event.target.value);
                save.reset();
              }}
              placeholder="Show money as Rp with B and M."
            />
          </div>
          {memory ? null : (
            <fieldset className="flex flex-col gap-1.5">
              <legend className="mb-1.5 type-caption text-ink-secondary">Scope</legend>
              <label className="flex items-center gap-2 type-body">
                <input type="radio" name="memory-scope" checked={scope === "all_chats"} onChange={() => setScope("all_chats")} />
                All chats
              </label>
              <label className="flex items-center gap-2 type-body">
                <input
                  type="radio"
                  name="memory-scope"
                  disabled={!agentId}
                  checked={scope === "this_agent"}
                  onChange={() => setScope("this_agent")}
                />
                {agentName ? `This agent (${agentName})` : "This agent"}
              </label>
            </fieldset>
          )}
          {save.error ? (
            <p role="alert" className="type-body text-destructive">{save.error.message}</p>
          ) : null}
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button type="submit" form="memory-form" disabled={!fact.trim() || save.isPending}>
            {save.isPending ? "Saving…" : memory ? "Save memory" : "Add memory"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
