import { useState } from "react";
import { ChevronDown, Power, RotateCcw, Square } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { DOT, isLive, RUNTIME_STATE } from "./helpers";
import type { RuntimeInfo, RuntimeLimits } from "./types";

export function RuntimeControl({
  runtime,
  limits,
  anyRunning,
  onStart,
  onStop,
  onRestart,
}: {
  runtime: RuntimeInfo;
  limits: RuntimeLimits | null;
  anyRunning: boolean;
  onStart: () => Promise<void>;
  onStop: () => Promise<void>;
  onRestart: () => Promise<void>;
}) {
  const state = RUNTIME_STATE[runtime.status] ?? RUNTIME_STATE.ABSENT;
  const ready = runtime.status === "READY" || runtime.status === "BUSY";
  const [confirm, setConfirm] = useState<"stop" | "restart" | null>(null);
  const [pending, setPending] = useState(false);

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

  const detail =
    runtime.status === "FAILED" || runtime.status === "LOST"
      ? runtime.error
      : !ready && isLive(runtime.status)
        ? runtime.stage
        : null;

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {runtime.status === "ABSENT" ||
      runtime.status === "STOPPED" ||
      runtime.status === "FAILED" ||
      runtime.status === "LOST" ? (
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
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="flex h-6 shrink-0 items-center gap-[5px] rounded-sm px-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
            aria-label={`Runtime: ${state.label}`}
          >
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                DOT[state.tone],
                runtime.status === "BUSY" && "animate-pulse",
              )}
              aria-hidden
            />
            <span className="whitespace-nowrap type-caption text-ink-secondary">Python</span>
            <span className="whitespace-nowrap type-caption text-muted-foreground">· {state.label}</span>
            <ChevronDown className="size-[11px] text-muted-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          <DropdownMenuLabel className="font-normal">
            <span className="block type-body-medium text-foreground">Python and DuckDB runtime</span>
            <span className="block type-caption text-muted-foreground">
              {limits
                ? `${limits.cpu} CPU, ${limits.memory.replace("Gi", " GB")} memory. Stops after ${Math.round(limits.idle_timeout_seconds / 60)} min without a run.`
                : "Isolated for this notebook"}
            </span>
            {runtime.active_role ? (
              <span className="mt-1 block type-caption text-muted-foreground">
                LakeSpace data is read as {runtime.active_role}
                {runtime.nova_attached === false && runtime.nova_error ? `. ${runtime.nova_error}` : ""}
              </span>
            ) : null}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {!isLive(runtime.status) ? (
            <DropdownMenuItem onSelect={() => void act(onStart, "The runtime could not start")}>
              <Power className="size-4" />
              Start runtime
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            disabled={!ready}
            onSelect={() => setConfirm("restart")}
          >
            <RotateCcw className="size-4" />
            Restart kernel
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!isLive(runtime.status)}
            onSelect={() => setConfirm("stop")}
          >
            <Square className="size-4" />
            Stop runtime
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {detail ? (
        <span
          className={cn(
            "hidden min-w-0 truncate type-caption @2xl/editor:inline",
            runtime.status === "FAILED" || runtime.status === "LOST"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
          role="status"
        >
          {detail}
        </span>
      ) : null}
      <ConfirmDialog
        open={confirm === "restart"}
        onOpenChange={(open) => !open && setConfirm(null)}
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
        onOpenChange={(open) => !open && setConfirm(null)}
        title="Stop the runtime?"
        desc={
          anyRunning
            ? "A cell is still running and will be stopped. Variables are cleared; files in outputs are saved to the workspace."
            : "Variables are cleared; files in outputs are saved to the workspace. Start it again to keep working."
        }
        confirmText="Stop runtime"
        handleConfirm={() => {
          setConfirm(null);
          void act(onStop, "The runtime could not stop");
        }}
      />
    </div>
  );
}
