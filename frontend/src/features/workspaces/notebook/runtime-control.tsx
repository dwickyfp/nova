import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, CirclePause, Loader2, Power, RotateCcw } from "./icons";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { cn } from "@/lib/utils";
import { notebookApi } from "./api";
import { DOT, isLive, RUNTIME_STATE } from "./helpers";
import type { RuntimeMetrics } from "./runtime-metrics";
import type { NotebookEvent } from "./stream";
import type { RuntimeInfo, RuntimeLimits } from "./types";

const BADGE_TONE: Record<string, StatusTone> = {
  ready: "success",
  busy: "info",
  danger: "danger",
  neutral: "neutral",
};

/** "Python 3.12" from a reported "3.12.7"; the kernel reports it when it starts. */
function pythonLabel(version: string | null | undefined) {
  const short = version?.match(/^(\d+\.\d+)/)?.[1];
  return short ? `Python ${short}` : "Python";
}

function gigabytes(mib: number) {
  return (mib / 1024).toFixed(1).replace(/\.0$/, "");
}

/** "1.4 of 4 GB": memory in use against the runtime's limit. */
function memoryOf(used: number, total: number) {
  return `${gigabytes(used)} of ${gigabytes(total)} GB`;
}

function upFor(readyAt: number | null | undefined, now: number) {
  if (!readyAt) return null;
  const minutes = Math.max(0, Math.floor((now - readyAt * 1000) / 60_000));
  if (minutes < 1) return "Up for less than a minute.";
  if (minutes < 60) return `Up for ${minutes} min.`;
  return `Up for ${Math.floor(minutes / 60)} h ${minutes % 60} min.`;
}

function Meter({ label, value, share }: { label: string; value: string; share: number }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <span className="flex-1 type-caption text-ink-secondary">{label}</span>
        <span className="type-caption text-muted-foreground tabular-nums">{value}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(share * 100)}
        className="h-1 w-full rounded-[2px] bg-muted"
      >
        <div
          className="h-1 rounded-[2px] bg-lake"
          style={{ width: `${Math.min(100, Math.max(0, share * 100))}%` }}
        />
      </div>
    </div>
  );
}

/** The packages a runtime has: the image's own, then the ones this notebook added. */
function PackageList({
  notebookId,
  ready,
  packageEvents,
}: {
  notebookId: string;
  ready: boolean;
  packageEvents: NotebookEvent[];
}) {
  const queryClient = useQueryClient();
  const packages = useQuery({
    queryKey: ["notebook-packages", notebookId],
    queryFn: () => notebookApi.packages(notebookId),
  });
  const [name, setName] = useState("");
  const [operation, setOperation] = useState<string | null>(null);

  useEffect(() => {
    if (!operation) return;
    const finished = packageEvents.find(
      (e) => e.event === "package.finished" && e.data.operation_id === operation,
    );
    if (!finished) return;
    setOperation(null);
    void queryClient.invalidateQueries({ queryKey: ["notebook-packages", notebookId] });
    if (finished.data.ok) {
      toast.success(`${finished.data.name} ${finished.data.version ?? ""} installed`.trim(), {
        description: finished.data.restart_recommended
          ? "Restart the kernel to use the new version of an already imported package"
          : undefined,
      });
      setName("");
    } else {
      toast.error(String(finished.data.error ?? "The package could not be installed"));
    }
  }, [notebookId, operation, packageEvents, queryClient]);

  const rows = useMemo(() => {
    const data = packages.data;
    if (!data) return [];
    const added = data.requested
      .filter((item) => item.installed_version)
      .map((item) => ({ name: item.name, version: item.installed_version ?? "", added: true }));
    const addedNames = new Set(added.map((item) => item.name));
    return [
      ...data.base
        .filter((item) => !addedNames.has(item.name))
        .map((item) => ({ name: item.name, version: item.version, added: false })),
      ...added,
    ];
  }, [packages.data]);

  async function install() {
    const target = name.trim();
    if (!target) return;
    try {
      const response = await notebookApi.install(notebookId, target);
      setOperation(response.operation_id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The package could not be installed");
    }
  }

  return (
    <>
      <div className="flex items-center gap-1.5">
        <span className="flex-1 type-caption text-ink-secondary">Packages</span>
        <span className="type-caption text-muted-foreground tabular-nums">
          {packages.isLoading
            ? "Loading"
            : packages.isError
              ? "Not available"
              : `${rows.length} installed`}
        </span>
      </div>
      {rows.length ? (
        <ul
          aria-label="Installed packages"
          // Frame 03c: rows hug their text (16, or 18 with the tag), 10 apart; four show.
          className="flex max-h-24 flex-col gap-2.5 overflow-y-auto"
        >
          {rows.map((row) => (
            <li key={row.name} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate type-mono text-foreground">{row.name}</span>
              {row.added ? <Badge variant="secondary">Added by you</Badge> : null}
              <span className="shrink-0 type-mono text-muted-foreground">{row.version}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="flex items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          // Install with an empty field points at the field instead of doing nothing.
          if (!name.trim()) event.currentTarget.querySelector("input")?.focus();
          else void install();
        }}
      >
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Add a package, e.g. xgboost"
          aria-label="Package to add"
          autoComplete="off"
          spellCheck={false}
          disabled={!ready || !!operation}
          className="h-[26px] rounded-[8px] px-2 type-body"
        />
        <Button
          type="submit"
          size="sm"
          variant="secondary"
          disabled={!ready || !!operation}
        >
          {operation ? <Loader2 className="animate-spin" /> : null}
          {operation ? "Installing" : "Install"}
        </Button>
      </form>
    </>
  );
}

/**
 * The runtime trigger in the notebook toolbar and its popover (frame 03c):
 * Python version and state, memory and CPU, who the code runs as, Restart,
 * Interrupt and Shut down, and the installed packages with an install field.
 */
export function RuntimeControl({
  notebookId,
  runtime,
  limits,
  metrics,
  anyRunning,
  packageEvents,
  onStart,
  onStop,
  onRestart,
  onInterrupt,
}: {
  notebookId: string;
  runtime: RuntimeInfo;
  limits: RuntimeLimits | null;
  metrics: RuntimeMetrics | null;
  anyRunning: boolean;
  packageEvents: NotebookEvent[];
  onStart: () => Promise<void>;
  onStop: () => Promise<void>;
  onRestart: () => Promise<void>;
  onInterrupt: () => Promise<void>;
}) {
  const state = RUNTIME_STATE[runtime.status] ?? RUNTIME_STATE.ABSENT;
  const ready = runtime.status === "READY" || runtime.status === "BUSY";
  const live = isLive(runtime.status);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<"stop" | "restart" | null>(null);
  const [pending, setPending] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const python = pythonLabel(runtime.python_version);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open]);

  async function act(action: () => Promise<void>, failure: string) {
    setPending(true);
    try {
      await action();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : failure);
    } finally {
      setPending(false);
    }
  }

  const failed = runtime.status === "FAILED" || runtime.status === "LOST";
  const detail = failed ? runtime.error : !ready && live ? runtime.stage : null;
  const identity = runtime.active_role ? ` as ${runtime.active_role}` : "";
  const summary = ready
    ? [`Runs in an isolated sandbox${identity}.`, upFor(runtime.ready_at, now)]
        .filter(Boolean)
        .join(" ")
    : limits
      ? `Starts an isolated sandbox with ${limits.cpu} CPU and ${limits.memory.replace("Gi", " GB")} memory. It stops after ${Math.round(limits.idle_timeout_seconds / 60)} min without a run.`
      : "Starts an isolated sandbox for this notebook.";

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {runtime.status === "ABSENT" || runtime.status === "STOPPED" || failed ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={pending}
          onClick={() => void act(onStart, "The runtime could not start")}
        >
          <Power />
          Start runtime
        </Button>
      ) : null}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="flex h-6 shrink-0 items-center gap-[5px] rounded-sm px-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:ring-2 data-[state=open]:ring-lake"
            aria-label={`Runtime: ${python}, ${state.label}`}
          >
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                DOT[state.tone],
                runtime.status === "BUSY" && "animate-pulse",
              )}
              aria-hidden
            />
            <span className="whitespace-nowrap type-caption text-ink-secondary">{python}</span>
            <span className="whitespace-nowrap type-caption text-muted-foreground">
              · {state.label}
            </span>
            <ChevronDown className="size-[11px] text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          // Frame 03c places the popover at x 478, 5 px left of the trigger.
          align="start"
          alignOffset={-5}
          sideOffset={6}
          className="w-[340px] overflow-hidden rounded-xl p-0"
        >
          <div className="flex h-10 items-center gap-2 border-b border-border pr-2 pl-3">
            <span className="min-w-0 flex-1 truncate type-body-medium text-foreground">
              {python}
            </span>
            <StatusBadge tone={BADGE_TONE[state.tone]}>{state.label}</StatusBadge>
          </div>
          <div className="flex flex-col gap-2.5 px-3 py-2.5">
            {ready ? (
              <>
                <Meter
                  label="Memory"
                  value={metrics ? memoryOf(metrics.used, metrics.total) : "Measuring"}
                  share={metrics && metrics.total ? metrics.used / metrics.total : 0}
                />
                <Meter
                  label="CPU"
                  value={metrics ? `${Math.round(metrics.cpu)}%` : "Measuring"}
                  share={metrics ? metrics.cpu / 100 : 0}
                />
              </>
            ) : null}
            <p className="type-caption text-muted-foreground">
              {summary}
              {runtime.lakespace_attached === false && runtime.lakespace_error
                ? ` ${runtime.lakespace_error}.`
                : ""}
            </p>
            {detail ? (
              <p
                role="status"
                className={cn("type-caption", failed ? "text-destructive" : "text-muted-foreground")}
              >
                {detail}
              </p>
            ) : null}
            <div className="flex items-center gap-1.5">
              {live ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!ready || pending}
                  onClick={() => setConfirm("restart")}
                >
                  <RotateCcw />
                  Restart
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={pending}
                  onClick={() => void act(onStart, "The runtime could not start")}
                >
                  <Power />
                  Start
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                disabled={!anyRunning}
                onClick={() => void act(onInterrupt, "The running cell could not be interrupted")}
              >
                <CirclePause />
                Interrupt
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!live || pending}
                onClick={() => setConfirm("stop")}
              >
                Shut down
              </Button>
            </div>
            {/* Frame 03c: the divider sits inside the body padding. */}
            <div className="h-px bg-border" />
            <PackageList notebookId={notebookId} ready={ready} packageEvents={packageEvents} />
          </div>
        </PopoverContent>
      </Popover>
      {detail ? (
        <span
          className={cn(
            "hidden min-w-0 truncate type-caption @2xl/editor:inline",
            failed ? "text-destructive" : "text-muted-foreground",
          )}
          role="status"
        >
          {detail}
        </span>
      ) : null}
      <ConfirmDialog
        open={confirm === "restart"}
        onOpenChange={(value) => !value && setConfirm(null)}
        title="Restart the kernel?"
        desc="Variables and in-memory DuckDB tables are cleared. Files and installed packages stay. Earlier outputs are marked out of date."
        confirmText="Restart kernel"
        handleConfirm={() => {
          setConfirm(null);
          void act(onRestart, "The kernel could not restart");
        }}
      />
      <ConfirmDialog
        open={confirm === "stop"}
        destructive
        onOpenChange={(value) => !value && setConfirm(null)}
        title="Shut down the runtime?"
        desc={
          anyRunning
            ? "A cell is still running and will be stopped. Variables are cleared; files in outputs are saved to the workspace."
            : "Variables are cleared; files in outputs are saved to the workspace. Start it again to keep working."
        }
        confirmText="Shut down"
        handleConfirm={() => {
          setConfirm(null);
          void act(onStop, "The runtime could not stop");
        }}
      />
    </div>
  );
}
