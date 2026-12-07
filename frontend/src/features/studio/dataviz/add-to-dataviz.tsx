import { useEffect, useId, useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { LayoutDashboard, Loader2, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import {
  datavizApi,
  type DatavizCapability,
  type DatavizLocator,
  type DatavizTarget,
} from "./api";
import {
  NATIVE_DASHBOARD_CHANGED,
  NATIVE_DASHBOARD_OPEN,
} from "@/features/native-dataviz/dashboard/events";
import { useDatavizCapability } from "./use-dataviz-capability";
import { artifactsApi, type DraftPublication } from "../runtime/artifacts/api";

/**
 * **Add to Dataviz** for one result. Rendered only when LakeSpace's server resolver
 * says the result is supported and the active role may author; otherwise it
 * renders nothing, so unsupported views keep their plain card.
 */
export function AddToDatavizButton({
  locator,
  className,
}: {
  locator: DatavizLocator | null;
  className?: string;
}) {
  // A result LakeSpace has not stored yet (still streaming, read-only views) has
  // nothing to verify, so it asks nothing and shows nothing.
  return locator ? <AddToDatavizAction locator={locator} className={className} /> : null;
}

function AddToDatavizAction({
  locator,
  className,
}: {
  locator: DatavizLocator;
  className?: string;
}) {
  const capability = useDatavizCapability(locator);
  const [open, setOpen] = useState(false);
  if (!capability?.can_add || !capability.preview_ref) return null;
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={cn("h-7 gap-1.5 px-2 type-caption", className)}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
      >
        <LayoutDashboard aria-hidden="true" className="size-3.5" />
        Add to Dataviz
      </Button>
      {open ? (
        <AddToDatavizDialog capability={capability} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** A chart draft from a Studio answer, saved exactly as it is shown. */
export type DraftSource = {
  draftRef: string;
  title: string;
  onSaved: (result: DraftPublication) => void;
};

export function AddToDatavizDialog({
  capability,
  draft,
  onClose,
  preselectDashboardId,
}: {
  /** A result to add (Add to Dataviz); or pass ``draft``. */
  capability?: DatavizCapability;
  draft?: DraftSource;
  onClose: () => void;
  preselectDashboardId?: string | null;
}) {
  const navigate = useNavigate();
  const securityEpoch = useAuthStore((state) => state.securityEpoch);
  const [mode, setMode] = useState<"existing" | "new">("existing");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(preselectDashboardId ?? null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One request id per dialog: a double click or a retry is the same request.
  const [idempotencyKey] = useState(newKey);
  const listId = useId();

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const dashboards = useInfiniteQuery({
    queryKey: ["dataviz", "dashboards", securityEpoch, query],
    queryFn: ({ pageParam, signal }) => datavizApi.dashboards(query, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: (page) => (page.has_more ? page.page + 1 : undefined),
    enabled: mode === "existing",
    retry: false,
  });
  const items = useMemo(
    () => dashboards.data?.pages.flatMap((page) => page.dashboards) ?? [],
    [dashboards.data],
  );
  const concepts = (capability?.concepts ?? []).filter((item) => item.label || item.qualified_name);

  const submit = async () => {
    if ((!draft && !capability?.preview_ref) || busy) return;
    const target: DatavizTarget | null =
      mode === "new"
        ? title.trim()
          ? { mode: "new", title: title.trim() }
          : null
        : selected
          ? { mode: "existing", dashboard_id: selected }
          : null;
    if (!target) {
      setError(mode === "new" ? "Name the new dashboard." : "Choose a dashboard.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = draft
        ? await artifactsApi.publish({ draft_ref: draft.draftRef, idempotency_key: idempotencyKey, target })
        : await datavizApi.publish({
            preview_ref: capability!.preview_ref!,
            idempotency_key: idempotencyKey,
            target,
          });
      draft?.onSaved(result as DraftPublication);
      // An editor already showing this dashboard reloads the new revision.
      window.dispatchEvent(new CustomEvent(NATIVE_DASHBOARD_CHANGED, {
        detail: { dashboard_id: result.dashboard_id, revision: Number.MAX_SAFE_INTEGER },
      }));
      // Dataviz shows the dashboard the chart went to, however the user gets there.
      const destination = { dashboardId: result.dashboard_id, workspaceId: result.workspace_id };
      window.dispatchEvent(new CustomEvent(NATIVE_DASHBOARD_OPEN, { detail: destination }));
      try {
        localStorage.setItem("lakespace.dataviz.native.open", JSON.stringify(destination));
      } catch {
        // The open Dataviz tab already switched; a reload starts on the list.
      }
      const reused = "reused_chart" in result && result.reused_chart;
      toast.success(reused ? "This chart is already on that dashboard" : draft ? "Chart saved to the dashboard" : "Chart added to Dataviz", {
        action: {
          label: "Open in Dataviz",
          onClick: () => void navigate({ to: "/studio", search: (prev) => ({ ...prev, tab: "dataviz" }) }),
        },
      });
      onClose();
    } catch (failure) {
      setError(
        failure instanceof ApiError
          ? failure.message
          : "Dataviz could not be reached. Nothing was changed; try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}>
      <DialogContent className="sm:max-w-lg" onClick={(event) => event.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>{draft ? "Save to dashboard" : "Add to Dataviz"}</DialogTitle>
          <DialogDescription>
            “{draft?.title || capability?.title || "This result"}” becomes a live dashboard chart.
            Everyone who opens it sees only the rows their own role allows.
          </DialogDescription>
        </DialogHeader>

        {concepts.length ? (
          <p className="type-body text-muted-foreground">
            Business meaning:{" "}
            {concepts.map((item) => item.label || item.qualified_name).join(", ")}
          </p>
        ) : null}

        <div role="radiogroup" aria-label="Destination" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
          {(["existing", "new"] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={mode === value}
              className={cn(
                "h-8 rounded-md type-body-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                mode === value
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => {
                setMode(value);
                setError(null);
              }}
            >
              {value === "existing" ? "Existing dashboard" : "New dashboard"}
            </button>
          ))}
        </div>

        {mode === "existing" ? (
          <div className="flex min-h-0 flex-col gap-2">
            <div className="relative">
              <Search
                aria-hidden="true"
                className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                aria-label="Search dashboards"
                placeholder="Search dashboards you can edit"
                className="pl-8"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <div
              id={listId}
              role="listbox"
              aria-label="Dashboards you can edit"
              className="max-h-64 overflow-y-auto rounded-md border"
            >
              {dashboards.isLoading ? (
                <p role="status" className="flex items-center gap-2 p-3 type-body text-muted-foreground">
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  Loading dashboards
                </p>
              ) : dashboards.isError ? (
                <div className="flex flex-col items-start gap-2 p-3 type-body">
                  <p>Your dashboards could not load.</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => void dashboards.refetch()}>
                    Retry
                  </Button>
                </div>
              ) : items.length === 0 ? (
                <p className="p-3 type-body text-muted-foreground">
                  {query
                    ? "No dashboard you can edit matches that name."
                    : "You have no dashboard you can edit yet. Create a new one instead."}
                </p>
              ) : (
                items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={selected === item.id}
                    onClick={() => setSelected(item.id)}
                    className={cn(
                      "flex w-full items-center justify-between gap-3 border-b px-3 py-2 text-left type-body last:border-b-0",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selected === item.id ? "bg-selected text-foreground" : "hover:bg-muted",
                    )}
                  >
                    <span className="min-w-0 truncate">{item.title}</span>
                    <span className="shrink-0 type-caption text-muted-foreground tabular-nums">
                      {item.changed
                        ? new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" }).format(new Date(item.changed))
                        : ""}
                    </span>
                  </button>
                ))
              )}
              {dashboards.hasNextPage ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full"
                  disabled={dashboards.isFetchingNextPage}
                  onClick={() => void dashboards.fetchNextPage()}
                >
                  {dashboards.isFetchingNextPage ? "Loading" : "Show more"}
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${listId}-title`}>Dashboard name</Label>
            <Input
              id={`${listId}-title`}
              autoFocus
              maxLength={250}
              placeholder="Sales overview"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void submit();
              }}
            />
          </div>
        )}

        {error ? (
          <p role="alert" className="type-body text-status-danger">
            {error}
          </p>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void submit()} disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
            {draft
              ? mode === "new" ? "Create and save" : "Save chart"
              : mode === "new" ? "Create and add" : "Add chart"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
