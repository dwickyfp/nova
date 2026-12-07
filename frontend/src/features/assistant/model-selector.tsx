import { useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Cpu } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { SelectedModel } from "./assistant-provider";
import { listModelOptions, type ModelOption } from "./model-client";

export type ModelSelectorProps = {
  selected: SelectedModel;
  onSelect: (model: SelectedModel) => void;
  disabled?: boolean;
  /** Horizontal alignment of the dropdown relative to the trigger. */
  align?: "start" | "center" | "end";
  onOpenChange?: (open: boolean) => void;
};

/** Stable key for a provider/model pair, used as the Select value. */
function optionKey(option: ModelOption): string {
  return `${option.providerId}::${option.model}`;
}

/** The "Default model" row: clears the pin so the admin default answers. */
const DEFAULT_KEY = "__default__";

function parseKey(key: string): SelectedModel {
  if (key === DEFAULT_KEY) return null;
  const [providerId, model] = key.split("::");
  if (!providerId || !model) return null;
  return { providerId, model };
}

/**
 * Compact model picker for the assistant header. Options come from the active
 * AI providers' registered LLM models; the selection is sent with each turn.
 * When nothing is selected the backend picks the provider's first active model,
 * so the trigger shows a neutral label rather than forcing a choice.
 */
export function ModelSelector({
  selected,
  onSelect,
  disabled,
  align = "center",
  onOpenChange,
}: ModelSelectorProps) {
  const { data: options = [], isLoading } = useQuery({
    queryKey: ["assistant-model-options"],
    queryFn: listModelOptions,
    staleTime: 60_000,
  });

  const selectedKey = selected
    ? `${selected.providerId}::${selected.model}`
    : undefined;

  // Drop a stale selection (provider/model removed or deactivated) so the next
  // turn does not send an unknown model to the backend. The ref keeps this to
  // one call per stale value: if the parent ignores the update (or a test passes
  // a fixed selection) the effect must not fire on every render.
  const clearedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selected || isLoading) return;
    const stillValid = options.some(
      (option) => optionKey(option) === selectedKey,
    );
    if (stillValid) {
      clearedRef.current = null;
      return;
    }
    if (clearedRef.current === selectedKey) return;
    clearedRef.current = selectedKey ?? null;
    onSelect(null);
  }, [isLoading, onSelect, options, selected, selectedKey]);

  const byKey = useMemo(() => {
    const map = new Map<string, ModelOption>();
    for (const option of options) map.set(optionKey(option), option);
    return map;
  }, [options]);

  const label = selected
    ? (byKey.get(selectedKey ?? "")?.label ?? selected.model)
    : "Default model";

  return (
    <Select
      value={selectedKey ?? DEFAULT_KEY}
      onValueChange={(key) => onSelect(parseKey(key))}
      onOpenChange={onOpenChange}
      disabled={disabled || isLoading || options.length === 0}
    >
      {/* A6b: a quiet 26 px toolbar picker, muted when idle, bg/muted open. */}
      <SelectTrigger
        size="sm"
        className="h-[26px] data-[size=sm]:h-[26px] max-w-[11rem] min-w-0 gap-1 rounded-(--radius-nav) border-none bg-transparent px-1.5 type-caption text-ink-secondary shadow-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0 disabled:bg-transparent data-[state=open]:bg-muted [&>svg:last-child]:size-2.5 max-sm:h-11 max-sm:px-2 max-sm:data-[size=sm]:h-11 max-sm:[&>svg:last-child]:size-3"
        aria-label="Model"
      >
        {/* P8b: a phone shows the model's name alone. */}
        <Cpu
          aria-hidden="true"
          className="size-3 shrink-0 text-muted-foreground max-sm:hidden"
        />
        <SelectValue placeholder="Default model">{label}</SelectValue>
      </SelectTrigger>
      <SelectContent align={align} side="top" sideOffset={6} className="max-h-72 w-[260px] max-w-[260px] rounded-lg">
        <SelectGroup>
          <SelectLabel className="px-2 pt-1.5 pb-1 type-caption text-muted-foreground">Model</SelectLabel>
          <SelectItem value={DEFAULT_KEY} className="h-7 [&>span:last-child]:min-w-0 [&>span:last-child]:flex-1 [&>span:last-child>span]:min-w-0 [&>span:last-child>span]:flex-1">
            <span className="flex w-full min-w-0 items-center gap-2">
              <Cpu aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">Default model</span>
              <span className="type-caption text-muted-foreground">Admin default</span>
            </span>
          </SelectItem>
        </SelectGroup>
        {options.length ? <SelectSeparator /> : null}
        {options.map((option) => (
          <SelectItem key={optionKey(option)} value={optionKey(option)} className="h-7 [&>span:last-child]:min-w-0 [&>span:last-child]:flex-1 [&>span:last-child>span]:min-w-0 [&>span:last-child>span]:flex-1">
            <span className="flex w-full min-w-0 items-center gap-2 ps-[22px]">
              <span className="min-w-0 flex-1 truncate">{option.label}</span>
              <span className="type-caption text-muted-foreground">
                {option.providerName}
              </span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
