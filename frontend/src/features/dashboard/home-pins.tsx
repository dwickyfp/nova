import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronRight, Pin, Plus, Search } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { LoadErrorCard } from "@/components/ui/load-error-card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { Pinnable, PinTone } from "./home-pinnables";
import { MAX_PINS, samePin, usePins, useSavePins, type Pin as PinRef, type PinKind } from "./home-api";

const tileClass: Record<PinTone, string> = {
  lake: "bg-tile-lake-bg text-tile-lake",
  green: "bg-tile-green-bg text-tile-green",
  amber: "bg-tile-amber-bg text-tile-amber",
  teal: "bg-tile-teal-bg text-tile-teal",
};

/** Frame 01: the Pinned card, with the Pin picker (01e) behind its + button. */
export function PinnedCard({ pinnables, loading }: { pinnables: Pinnable[]; loading: boolean }) {
  const pins = usePins();
  const pinned = (pins.data?.items ?? [])
    .map((pin) => pinnables.find((item) => samePin(item.ref, pin)))
    .filter((item): item is Pinnable => item !== undefined);

  return (
    <section
      aria-labelledby="home-pinned-title"
      className="flex w-full shrink-0 flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5 max-sm:gap-1 max-sm:px-3.5 max-sm:pt-1 md:w-[296px] lg:w-[360px]"
    >
      <div className="flex min-h-[22px] items-center justify-between max-sm:min-h-11">
        <h2 id="home-pinned-title" className="type-title-section text-foreground max-sm:type-body-medium">
          Pinned
        </h2>
        <PinPicker pinnables={pinnables} />
      </div>
      {pins.isLoading || (loading && pinned.length === 0 && (pins.data?.items.length ?? 0) > 0) ? (
        <p className="px-0 py-2 type-caption text-muted-foreground">Loading your pins…</p>
      ) : pins.isError ? (
        // Not the empty invitation: the pins exist, they did not load.
        <LoadErrorCard title="Pins could not load" onRetry={() => void pins.refetch()} healthLink={false}>
          Your pins are safe. Try again in a moment.
        </LoadErrorCard>
      ) : pinned.length === 0 ? (
        <p className="py-2 type-caption text-muted-foreground">
          Pin files, dashboards, agents and semantic views you open often. Use + to add one.
        </p>
      ) : (
        <ul className="-mx-1.5 flex flex-col gap-3 max-sm:mx-0 max-sm:gap-0 sm:max-lg:gap-6">
          {pinned.map((item) => (
            // P1: 64 px touch rows with a divider between them on a phone.
            <li key={`${item.ref.kind}:${item.ref.id}`} className="max-sm:border-b max-sm:border-divider max-sm:last:border-b-0">
              <Link
                to={item.to}
                search={item.search}
                className="group flex min-h-8 items-center gap-2.5 rounded-md px-1.5 transition-colors max-sm:min-h-16 max-sm:gap-3 max-sm:px-1 hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  aria-hidden="true"
                  className={cn("flex size-7 shrink-0 items-center justify-center rounded-md max-sm:size-8", tileClass[item.tone])}
                >
                  <item.icon className="size-4" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate type-body-medium text-foreground">{item.title}</span>
                  <span className="truncate type-caption text-muted-foreground">{item.caption}</span>
                </span>
                <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground max-sm:size-4" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function PinPicker({ pinnables }: { pinnables: Pinnable[] }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const pins = usePins();
  const save = useSavePins();
  const current = pins.data?.items ?? [];

  const needle = query.trim().toLowerCase();
  const matches = pinnables.filter((item) => !needle || item.title.toLowerCase().includes(needle));
  const recent = matches
    .filter((item) => item.section === "recent")
    .sort((a, b) => b.sortTime - a.sortTime)
    .slice(0, needle ? 8 : 3);
  const agents = matches.filter((item) => item.section === "agents").slice(0, needle ? 4 : 1);
  const ordered = [...recent, ...agents];

  const toggle = (ref: PinRef) => {
    const isPinned = current.some((pin) => samePin(pin, ref));
    if (!isPinned && current.length >= MAX_PINS) {
      toast.error(`You can pin up to ${MAX_PINS} items. Unpin one first.`);
      return;
    }
    const items = isPinned ? current.filter((pin) => !samePin(pin, ref)) : [...current, ref];
    save.mutate(
      { items },
      { onError: () => toast.error("Your pins could not be saved. Try again later.") },
    );
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => Math.min(index + 1, ordered.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => Math.max(index - 1, 0));
    } else if (event.key === "Enter" && ordered[active]) {
      event.preventDefault();
      toggle(ordered[active].ref);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery("");
          setActive(0);
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Pin an item" className="text-muted-foreground max-lg:-my-[11px] max-lg:-me-2.5 max-lg:size-11">
          <Plus className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="w-[320px] gap-0 p-0" onKeyDown={onKeyDown}>
        <div className="flex h-[30px] items-center gap-1.5 border-b border-border px-2">
          <Search aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
          <input
            autoFocus
            aria-label="Search files, dashboards and agents"
            placeholder="Search files, dashboards and agents"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            className="h-full min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div role="listbox" aria-label="Items you can pin" className="flex max-h-[300px] flex-col gap-px overflow-y-auto p-1">
          {ordered.length === 0 ? (
            <p className="px-2 py-3 type-caption text-muted-foreground">Nothing matches.</p>
          ) : null}
          {recent.length > 0 ? <PickerLabel>Recent</PickerLabel> : null}
          {recent.map((item, index) => (
            <PickerRow
              key={`${item.ref.kind}:${item.ref.id}`}
              item={item}
              active={index === active}
              pinned={current.some((pin) => samePin(pin, item.ref))}
              onSelect={() => toggle(item.ref)}
            />
          ))}
          {agents.length > 0 ? <PickerLabel>Agents</PickerLabel> : null}
          {agents.map((item, index) => (
            <PickerRow
              key={`${item.ref.kind}:${item.ref.id}`}
              item={item}
              active={recent.length + index === active}
              pinned={current.some((pin) => samePin(pin, item.ref))}
              onSelect={() => toggle(item.ref)}
            />
          ))}
        </div>
        <div className="flex h-10 items-center gap-2 border-t border-border bg-subtle pr-2 pl-3 type-caption text-muted-foreground">
          <span className="me-auto">Only you see your pins</span>
          <kbd className="flex h-4 items-center rounded-[5px] bg-muted px-[5px] font-sans type-caption text-muted-foreground">
            ↵
          </kbd>
          Pin
        </div>
      </PopoverContent>
    </Popover>
  );
}

function PickerLabel({ children }: { children: React.ReactNode }) {
  return <p className="h-6 px-2 pt-[7px] type-caption text-muted-foreground">{children}</p>;
}

function PickerRow({
  item,
  active,
  pinned,
  onSelect,
}: {
  item: Pinnable;
  active: boolean;
  pinned: boolean;
  onSelect: () => void;
}) {
  const kindLabel: Record<PinKind, string> = {
    file: "file",
    dashboard: "dashboard",
    agent: "agent",
    semantic_view: "semantic view",
  };
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      aria-label={`${pinned ? "Unpin" : "Pin"} ${kindLabel[item.ref.kind]} ${item.title}`}
      onClick={onSelect}
      className={cn(
        "flex min-h-10 w-full shrink-0 items-center gap-2.5 rounded-md px-2 text-start transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active && "bg-muted",
      )}
    >
      <span
        aria-hidden="true"
        className={cn("flex size-6 shrink-0 items-center justify-center rounded-sm", tileClass[item.tone])}
      >
        <item.icon className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate type-body text-foreground">{item.title}</span>
        <span className="truncate type-caption text-muted-foreground">
          {pinned ? `${item.pickerCaption.split(" · ")[0]} · pinned` : item.pickerCaption}
        </span>
      </span>
      <Pin
        aria-hidden="true"
        className={cn("size-3.5 shrink-0", pinned ? "text-primary" : "text-muted-foreground")}
      />
    </button>
  );
}
