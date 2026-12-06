import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Lightbulb, LoaderCircle } from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import type { TranscriptMessage } from "./use-assistant-transcript";

/** "6 s" under a minute, "1 min 4 s" after; whole seconds once past ten. */
export function formatSeconds(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10) return `${(Math.round(seconds * 10) / 10).toFixed(1).replace(/\.0$/, "")} s`;
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)} min ${whole % 60} s`;
}

/** Re-renders every second while `live`, so elapsed times keep counting. */
export function useTicker(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [live]);
  return live ? now : Date.now();
}

/**
 * The reasoning lines of a turn. "Using …" steps repeat the tool cards below,
 * and tool output is never shown as thought (RULES §10d), so they are left out.
 */
export function reasoningLines(message: TranscriptMessage): string[] {
  const steps = (message.activity_steps ?? []).filter((step) => step.phase !== "act" && step.text.trim());
  if (steps.length) return steps.map((step) => step.text);
  return (message.activity_plan ?? []).map((step) => step.text).filter(Boolean);
}

/**
 * A2 / A2b: Astro's thinking. Live, it reads "Thinking 6 s" with a spinner and
 * the reasoning streams in under a 2 px lake rule: the newest line ends in a
 * block caret and the oldest visible line fades. When a tool or the answer
 * starts it folds to "Thought for 12 s"; opening it shows the reasoning under
 * a grey rule.
 */
export function ThinkingBlock({
  message,
  turnRunning,
  answering = false,
}: {
  message: TranscriptMessage;
  turnRunning: boolean;
  /** The turn's answer text has started. */
  answering?: boolean;
}) {
  const phone = useIsMobile();
  // P8: on a phone the thought is the turn's one live status, so it keeps
  // counting while tools run and folds when the answer starts.
  const live = turnRunning && (message.ended_at === undefined || (phone && !answering));
  const [open, setOpen] = useState<boolean | null>(null);
  const now = useTicker(live);
  const lines = reasoningLines(message);
  if (!lines.length && !live) return null;
  const started = message.started_at ?? now;
  const spent = (live ? now : (message.ended_at ?? now)) - started;
  // Live it counts whole seconds ("Thinking 6 s"); done it reads "Thought for 12 s".
  const elapsed = live ? `${Math.floor(Math.max(0, spent) / 1000)} s` : formatSeconds(spent);
  const shown = open ?? live;
  const label = live ? "Thinking" : `Thought for ${elapsed}`;

  return (
    <div
      data-role="activity"
      data-state={live ? "live" : "done"}
      // On a phone a finished thought sits in one row with the tools that ran
      // (P8b); a live one is one block behind the lake rule (P8).
      className={cn(
        "flex min-w-0 flex-col gap-2 self-stretch",
        live ? "max-sm:basis-full max-sm:gap-1 max-sm:border-s-2 max-sm:border-lake max-sm:ps-3" : "max-sm:contents",
      )}
    >
      <button
        type="button"
        aria-expanded={shown}
        onClick={() => setOpen(!shown)}
        className={cn(
          "flex h-[22px] w-fit max-w-full items-center gap-1.5 rounded-xs text-start focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          live ? "max-sm:h-4" : "max-sm:min-h-11",
        )}
      >
        {live ? (
          <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-lake motion-reduce:animate-none max-sm:size-4" />
        ) : (
          <>
            <Lightbulb aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground max-sm:hidden" />
            <ChevronRight
              aria-hidden="true"
              className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none sm:hidden", shown && "rotate-90")}
            />
          </>
        )}
        <span className={cn("truncate", live ? "type-body-medium text-foreground max-sm:hidden" : "type-body text-ink-secondary max-sm:type-caption")}>
          {label}
        </span>
        {live ? (
          <>
            <span className="type-caption text-muted-foreground tabular-nums max-sm:hidden">{elapsed}</span>
            <span className="truncate type-caption-medium text-ink-secondary tabular-nums sm:hidden">{`Thinking · ${elapsed}`}</span>
          </>
        ) : null}
        <ChevronDown
          aria-hidden="true"
          className={cn("size-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none max-sm:hidden", shown && "rotate-180")}
        />
      </button>
      {shown && lines.length ? (
        <div
          aria-live={live ? "polite" : undefined}
          className={cn(
            "flex flex-col gap-1.5 border-s-2 ps-3 max-sm:basis-full",
            live ? "border-lake max-sm:gap-1 max-sm:border-s-0 max-sm:ps-0" : "border-border",
          )}
        >
          {lines.map((line, index) => {
            const last = index === lines.length - 1;
            const faded = live && index === 0 && lines.length > 2;
            return (
              <p
                key={`${index}-${line.slice(0, 24)}`}
                className={cn(
                  "type-caption break-words",
                  faded ? "text-disabled" : "text-ink-secondary",
                  // P8: on a phone every earlier line fades; the newest stays readable.
                  live && !last && "max-sm:text-disabled",
                )}
              >
                {line}
                {live && last ? (
                  <span aria-hidden="true" className="ms-0.5 inline-block h-3 w-1.5 translate-y-0.5 rounded-[1px] bg-lake max-sm:hidden" />
                ) : null}
              </p>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
