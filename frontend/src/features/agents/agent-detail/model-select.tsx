import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Search } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { api } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type Provider = {
  id: string;
  name: string;
  is_active: boolean;
  has_api_key: boolean;
};

type Model = {
  id: string;
  name: string;
  display_name: string | null;
  type: string;
  is_active: boolean;
};

export function AgentModelSelect({
  providerId,
  modelName,
  onChange,
}: {
  providerId: string | null;
  modelName: string | null;
  onChange: (providerId: string | null, modelName: string | null) => void;
}) {
  const modelsQuery = useQuery({
    queryKey: ["agents", "available-models"],
    queryFn: async () => {
      const { providers } = await api.get<{ providers: Provider[] }>(
        "/ai/providers",
      );
      const groups = await Promise.all(
        providers
          .filter((p) => p.is_active && p.has_api_key)
          .map(async (provider) => {
            const { models } = await api.get<{ models: Model[] }>(
              `/ai/providers/${encodeURIComponent(provider.id)}/models`,
            );
            return models
              .filter((model) => model.is_active && model.type === "llm")
              .map((model) => ({ ...model, provider }));
          }),
      );
      return groups.flat();
    },
  });
  const models = modelsQuery.data ?? [];
  const selected = models.find(
    (model) => model.provider.id === providerId && model.name === modelName,
  );
  const hasSelection = Boolean(providerId || modelName);

  return (
    <div className="space-y-2">
      <Label htmlFor="c-model">Model</Label>
      <Select
        value={selected?.id ?? (hasSelection ? "__saved__" : "__default__")}
        disabled={modelsQuery.isPending || modelsQuery.isError}
        onValueChange={(value) => {
          const model = models.find((item) => item.id === value);
          if (value === "__default__") onChange(null, null);
          else if (model) onChange(model.provider.id, model.name);
        }}
      >
        <SelectTrigger
          id="c-model"
          className="w-full max-w-md"
          aria-describedby="c-model-help"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__default__">Provider default</SelectItem>
          {hasSelection && !selected ? (
            <SelectItem value="__saved__" disabled>
              {modelName ?? "Provider default"}
              {modelsQuery.isSuccess ? " (unavailable)" : " (saved)"}
            </SelectItem>
          ) : null}
          {models.map((model) => (
            <SelectItem key={model.id} value={model.id}>
              {model.display_name || model.name} · {model.provider.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p
        id="c-model-help"
        className="text-xs text-muted-foreground"
        role={modelsQuery.isError ? "alert" : undefined}
      >
        {modelsQuery.isPending
          ? "Loading available models…"
          : modelsQuery.isError
            ? "Could not load models. Your saved selection is unchanged."
            : models.length === 0
              ? "No active language models available. Add a model under AI Providers."
              : "Choose a model for this agent, or use the provider default."}
      </p>
      {modelsQuery.isError ? (
        <Button
          variant="outline"
          size="sm"
          onClick={() => void modelsQuery.refetch()}
        >
          Retry
        </Button>
      ) : null}
    </div>
  );
}

/** The model's one-line description, when an admin wrote one. */
function describe(model: Model & { description?: string | null }) {
  return model.description?.trim() || null;
}

/**
 * Frame 11e: a select-looking button that opens a searchable list of the
 * language models an admin turned on, grouped by provider.
 */
export function AgentModelPicker({
  providerId,
  modelName,
  onChange,
}: {
  providerId: string | null;
  modelName: string | null;
  onChange: (providerId: string | null, modelName: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const modelsQuery = useQuery({
    queryKey: ["agents", "available-models"],
    queryFn: async () => {
      const { providers } = await api.get<{ providers: Provider[] }>("/ai/providers");
      const groups = await Promise.all(
        providers
          .filter((p) => p.is_active && p.has_api_key)
          .map(async (provider) => {
            const { models } = await api.get<{ models: (Model & { description?: string | null })[] }>(
              `/ai/providers/${encodeURIComponent(provider.id)}/models`,
            );
            return models
              .filter((model) => model.is_active && model.type === "llm")
              .map((model) => ({ ...model, provider }));
          }),
      );
      return groups.flat();
    },
  });
  const models = modelsQuery.data ?? [];
  const term = search.trim().toLowerCase();
  const shown = models.filter((m) =>
    !term || m.name.toLowerCase().includes(term) || (m.display_name ?? "").toLowerCase().includes(term));
  const providers = [...new Map(shown.map((m) => [m.provider.id, m.provider])).values()];
  const label = modelName ?? "Provider default";

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor="c-model" className="type-caption text-ink-secondary">Model</Label>
      <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setSearch(""); }}>
        <PopoverTrigger asChild>
          <button
            id="c-model"
            type="button"
            className="flex h-7 w-full items-center justify-between gap-1.5 rounded-md border border-input bg-surface ps-2.5 pe-2 type-body text-foreground outline-none focus-visible:border-lake focus-visible:ring-[3px] focus-visible:ring-lake/18 data-[state=open]:border-lake data-[state=open]:ring-[3px] data-[state=open]:ring-lake/18"
          >
            <span className="truncate">{label}</span>
            <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" side="top" sideOffset={6} className="w-80 gap-0 rounded-[10px] p-1">
          <div className="flex h-[30px] items-center gap-1.5 border-b border-border px-2">
            <Search aria-hidden="true" className="size-[13px] text-muted-foreground" />
            <input
              autoFocus
              aria-label="Search models"
              placeholder="Search models"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="min-w-0 flex-1 bg-transparent type-body outline-none placeholder:text-muted-foreground"
            />
          </div>
          <div role="listbox" aria-label="Models" className="flex max-h-80 flex-col overflow-y-auto">
            <ModelOption
              title="Provider default"
              description="The first active model of the provider."
              selected={!providerId && !modelName}
              onSelect={() => { onChange(null, null); setOpen(false); }}
              // Listed while it is the choice; otherwise the footer offers it.
              hidden={Boolean(term) || Boolean(providerId || modelName)}
            />
            {providers.map((provider) => (
              <div key={provider.id} role="group" aria-label={provider.name}>
                <div className="flex h-6 items-center px-2 pt-1 type-caption text-muted-foreground">{provider.name}</div>
                {shown.filter((m) => m.provider.id === provider.id).map((model) => (
                  <ModelOption
                    key={model.id}
                    mono
                    title={model.name}
                    description={describe(model) ?? model.display_name ?? ""}
                    selected={model.provider.id === providerId && model.name === modelName}
                    onSelect={() => { onChange(model.provider.id, model.name); setOpen(false); }}
                  />
                ))}
              </div>
            ))}
            {modelsQuery.isPending ? (
              <p className="px-2 py-2 type-caption text-muted-foreground">Loading models</p>
            ) : modelsQuery.isError ? (
              <p role="alert" className="px-2 py-2 type-caption text-status-danger">Could not load models.</p>
            ) : shown.length === 0 ? (
              <p className="px-2 py-2 type-caption text-muted-foreground">No model matches.</p>
            ) : null}
          </div>
          <div className="flex h-7 items-center gap-2 px-2">
            <p className="flex-1 type-caption text-muted-foreground">Only models an admin turned on appear here.</p>
            {providerId || modelName ? (
              <button type="button" className="type-caption text-ink-secondary hover:text-foreground hover:underline"
                onClick={() => { onChange(null, null); setOpen(false); }}>
                Use provider default
              </button>
            ) : null}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

function ModelOption({
  title, description, selected, onSelect, mono, hidden,
}: {
  title: string; description: string; selected: boolean; onSelect: () => void; mono?: boolean; hidden?: boolean;
}) {
  if (hidden) return null;
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onSelect}
      className="flex h-10 w-full shrink-0 items-center gap-2 rounded-md px-2 text-start outline-none hover:bg-muted focus-visible:bg-muted"
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={mono ? "truncate type-mono text-foreground" : "truncate type-body text-foreground"}>{title}</span>
        {description ? <span className="truncate type-caption text-muted-foreground">{description}</span> : null}
      </span>
      {selected ? <Check aria-hidden="true" className="size-3.5 shrink-0 text-lake" /> : null}
    </button>
  );
}
