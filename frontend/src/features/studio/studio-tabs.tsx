import { cn } from "@/lib/utils";

export type StudioTab = "agent" | "dataviz";

const TABS: { id: StudioTab; label: string }[] = [
  { id: "agent", label: "Agent" },
  { id: "dataviz", label: "Dataviz" },
];

/**
 * Studio's two workspaces, Agent (the chat) and Dataviz (datasets and charts
 * with Astro), as one segmented control in LakeStudio's top bar. Arrow keys
 * move between the tabs, as in any tab list.
 */
export function StudioTabSwitch({
  tab,
  onSelect,
  className,
}: {
  tab: StudioTab;
  onSelect: (tab: StudioTab) => void;
  className?: string;
}) {
  const index = TABS.findIndex((item) => item.id === tab);
  return (
    <div
      role="tablist"
      aria-label="Studio workspace"
      className={cn("flex h-[26px] shrink-0 items-center gap-0.5 rounded-(--radius-nav) bg-muted p-0.5", className)}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const next = TABS[(index + (event.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length];
        onSelect(next.id);
        window.requestAnimationFrame(() =>
          document.getElementById(`studio-tab-${next.id}`)?.focus(),
        );
      }}
    >
      {TABS.map((item) => {
        const selected = item.id === tab;
        return (
          <button
            key={item.id}
            id={`studio-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(item.id)}
            className={cn(
              "flex h-[22px] items-center rounded-sm px-2 transition-colors",
              "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              selected
                ? "bg-surface type-caption-medium text-foreground shadow-(--sidebar-active-shadow)"
                : "type-caption text-ink-secondary hover:text-foreground",
            )}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
