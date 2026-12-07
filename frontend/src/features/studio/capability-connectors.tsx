import { useState } from "react";
import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  HardDrive,
  ListChecks,
  MessageSquare,
  Plug,
  Plus,
  Power,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/auth-store";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { StatusBadge } from "@/components/ui/status-badge";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import {
  capabilitiesApi,
  capabilityKeys,
  type CapabilityConnector,
  type ConnectorToolPermission,
} from "./capabilities-api";
import { EmptyState, IconTile, LoadError, Note, RowMenu, SearchField, type TileTone } from "./capability-parts";

type ConnectorsQuery = UseQueryResult<Awaited<ReturnType<typeof capabilitiesApi.connectors>>>;

/**
 * MCP Connectors (C3). An active ACCOUNTADMIN adds and changes connectors in
 * the Tools registry; everyone sees them here as "Listed" or "Disabled" and can
 * turn a connector, or one of its tools, off for their own chats. Studio runs
 * connector tools without asking (owner decision), so "Ask every time" is shown
 * but cannot be chosen.
 */
export function ConnectorsTab({ query }: { query: ConnectorsQuery }) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const owner = useAuthStore((state) => state.auth.user?.username);
  const epoch = useAuthStore((state) => state.securityEpoch);
  const key = capabilityKeys.connectors(owner, epoch);
  const connectors = query.data?.connectors ?? [];
  const words = search.trim().toLowerCase();
  const visible = connectors.filter((connector) =>
    `${connector.name} ${connector.description}`.toLowerCase().includes(words),
  );
  const firstOpen = open ?? visible.find((connector) => connector.tools.length)?.server_id ?? null;

  const save = useMutation({
    mutationFn: (next: CapabilityConnector[]) =>
      capabilitiesApi.savePreferences({
        disabled_connectors: next
          .filter((connector) => connector.status === "listed" && !connector.enabled)
          .map((connector) => connector.server_id),
        connector_tools: Object.fromEntries(
          next.flatMap((connector) =>
            connector.tools
              .filter((tool) => tool.permission === "never")
              .map((tool) => [tool.tool_id, "never" as const]),
          ),
        ),
      }),
    onMutate: (next) => {
      queryClient.setQueryData(key, (current: typeof query.data) =>
        current ? { ...current, connectors: next } : current,
      );
    },
    onError: (error) => {
      toast.error(error.message || "The connector setting could not be saved");
      void queryClient.invalidateQueries({ queryKey: ["studio", "capability-connectors"] });
    },
  });
  const change = (serverId: string, update: (connector: CapabilityConnector) => CapabilityConnector) =>
    save.mutate(connectors.map((connector) => (connector.server_id === serverId ? update(connector) : connector)));
  const setTool = (serverId: string, toolId: string, permission: ConnectorToolPermission) =>
    change(serverId, (connector) => ({
      ...connector,
      tools: connector.tools.map((tool) => (tool.tool_id === toolId ? { ...tool, permission } : tool)),
    }));

  return (
    <>
      <div className="flex min-h-[26px] flex-wrap items-center gap-2">
        <SearchField label="Search connectors" value={search} onChange={setSearch} />
        <span className="flex-1" />
        {query.data?.can_manage ? (
          <Button size="sm" asChild>
            <a href="/agents/tools">
              <Plus aria-hidden="true" />
              Add connector
            </a>
          </Button>
        ) : null}
      </div>
      <section aria-label="MCP Connectors" className="flex flex-col gap-3">
        {query.isPending ? (
          <p role="status" className="py-6 type-body text-muted-foreground">
            Loading connectors…
          </p>
        ) : query.isError ? (
          <LoadError label="Connectors could not be loaded." retry={() => void query.refetch()} />
        ) : visible.length ? (
          <ul className="overflow-hidden rounded-xl border border-border bg-surface">
            {visible.map((connector, index) => (
              <ConnectorRow
                key={connector.server_id}
                connector={connector}
                last={index === visible.length - 1}
                open={firstOpen === connector.server_id}
                canManage={Boolean(query.data?.can_manage)}
                onOpenChange={(next) => setOpen(next ? connector.server_id : "")}
                onToggle={(enabled) => change(connector.server_id, (c) => ({ ...c, enabled }))}
                onTool={(toolId, permission) => setTool(connector.server_id, toolId, permission)}
              />
            ))}
          </ul>
        ) : (
          <EmptyState
            icon={<Plug aria-hidden="true" />}
            title={words ? "No connectors match your search" : "No connectors yet"}
            description={
              words ? "Try another name." : "Connectors appear here when your administrator adds them."
            }
          />
        )}
        <Note icon={<ShieldCheck aria-hidden="true" />}>
          Connectors act as you, with your role&apos;s access. Turning one off hides it from your chats only.
        </Note>
      </section>
    </>
  );
}

/**
 * `capConnectors` head row: 56 high including its divider (the kit draws
 * strokes inside), padding 0 14, gap 12. The last closed row has no divider.
 */
function ConnectorRow({
  connector,
  last,
  open,
  canManage,
  onOpenChange,
  onToggle,
  onTool,
}: {
  connector: CapabilityConnector;
  last: boolean;
  open: boolean;
  canManage: boolean;
  onOpenChange: (open: boolean) => void;
  onToggle: (enabled: boolean) => void;
  onTool: (toolId: string, permission: ConnectorToolPermission) => void;
}) {
  const listed = connector.status === "listed";
  const toolsId = `connector-tools-${connector.server_id}`;
  return (
    <li>
      <div className={cn("flex h-14 items-center gap-3 px-3.5", open && "bg-subtle", (open || !last) && "border-b border-divider")}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={toolsId}
          aria-label={`${open ? "Hide" : "Show"} tools for ${connector.name}`}
          onClick={() => onOpenChange(!open)}
          className="-m-1 flex size-5 shrink-0 items-center justify-center rounded-sm p-1 text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {open ? <ChevronDown aria-hidden="true" className="size-3" /> : <ChevronRight aria-hidden="true" className="size-3" />}
        </button>
        <ConnectorTile connector={connector} />
        <div className="flex min-w-0 flex-1 flex-col">
          <h3 className="truncate type-body-medium text-foreground">{connector.name}</h3>
          <p className="truncate type-caption text-muted-foreground">{connector.description}</p>
        </div>
        <StatusBadge tone={listed ? "success" : "neutral"}>{listed ? "Listed" : "Disabled"}</StatusBadge>
        <Switch
          checked={connector.enabled}
          disabled={!listed}
          onCheckedChange={onToggle}
          aria-label={`Use ${connector.name} in your chats`}
          title={listed ? undefined : "Your administrator turned this connector off"}
        />
        <RowMenu label={`Actions for ${connector.name}`}>
          <DropdownMenuItem disabled={!listed} onSelect={() => onToggle(!connector.enabled)}>
            <Power aria-hidden="true" />
            {connector.enabled ? "Turn off in my chats" : "Turn on in my chats"}
          </DropdownMenuItem>
          {canManage ? (
            <DropdownMenuItem asChild>
              <a href="/agents/tools">
                <ExternalLink aria-hidden="true" />
                Manage connector
              </a>
            </DropdownMenuItem>
          ) : null}
        </RowMenu>
      </div>
      {open ? (
        <ul id={toolsId} aria-label={`${connector.name} tools`} className={cn("flex flex-col pt-1 pr-3.5 pb-2 pl-[62px]", !last && "border-b border-divider")}>
          {connector.tools.length ? (
            connector.tools.map((tool) => (
              <li key={tool.tool_id} className="flex h-[34px] items-center gap-2.5">
                <span className="w-[120px] shrink-0 truncate type-mono text-foreground">{tool.name}</span>
                <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground">{tool.description}</span>
                <ToolPermission
                  label={tool.name}
                  value={tool.permission}
                  disabled={!connector.enabled}
                  onChange={(permission) => onTool(tool.tool_id, permission)}
                />
              </li>
            ))
          ) : (
            <li className="flex h-[34px] items-center type-caption text-muted-foreground">
              This connector has no tools yet.
            </li>
          )}
        </ul>
      ) : null}
    </li>
  );
}

const PERMISSIONS: { id: ConnectorToolPermission | "ask"; label: string }[] = [
  { id: "allow", label: "Allow" },
  { id: "ask", label: "Ask every time" },
  { id: "never", label: "Never" },
];

/** SPEC "Segmented": 26 high on bg/muted, radius 7, padding 2, gap 2; segments 22 high. */
function ToolPermission({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: ConnectorToolPermission;
  disabled: boolean;
  onChange: (value: ConnectorToolPermission) => void;
}) {
  return (
    <div role="radiogroup" aria-label={`${label} permission`} className="flex h-[26px] shrink-0 items-center gap-0.5 rounded-[7px] bg-muted p-0.5">
      {PERMISSIONS.map((option) => {
        const active = option.id === value;
        const unavailable = option.id === "ask";
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled || unavailable}
            title={unavailable ? "Studio runs connector tools without asking" : undefined}
            onClick={() => option.id !== "ask" && onChange(option.id)}
            className={cn(
              "flex h-[22px] items-center rounded-sm px-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed",
              active
                ? "bg-surface type-caption-medium text-foreground shadow-xs"
                : "type-caption text-ink-secondary",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * C3 draws each connector with the mark of the service it reaches: files,
 * chat, issues or a wiki. The connector record carries no icon, so the mark
 * follows the service named by the administrator, and a plug stands in for
 * any other service. A connector the administrator turned off is slate.
 */
const SERVICE_MARKS: { match: RegExp; icon: LucideIcon; tone: TileTone }[] = [
  { match: /drive|dropbox|onedrive|box\b|files?\b/i, icon: HardDrive, tone: "lake" },
  { match: /slack|teams|chat|discord/i, icon: MessageSquare, tone: "rose" },
  { match: /jira|linear|issue|ticket|github|gitlab/i, icon: ListChecks, tone: "lake" },
  { match: /wiki|confluence|notion|docs?\b/i, icon: BookOpen, tone: "slate" },
];

function ConnectorTile({ connector }: { connector: CapabilityConnector }) {
  const mark = SERVICE_MARKS.find((item) => item.match.test(connector.name));
  const Icon = mark?.icon ?? Plug;
  const tone: TileTone = connector.status === "listed" ? (mark?.tone ?? "lake") : "slate";
  return (
    <IconTile tone={tone}>
      <Icon aria-hidden="true" />
    </IconTile>
  );
}
