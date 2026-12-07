import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, MessageSquarePlus, Sparkle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { agentsApi, type DatavizTurnContext } from "@/features/agents/api";
import type { NativeDashboardContext } from "@/features/native-dataviz/dashboard/editor";
import { NativeDataviz } from "@/features/native-dataviz/native-dataviz";
import { StudioChat } from "../studio-chat";
import { DATAVIZ_ASSISTANT, DATAVIZ_ASSISTANT_ID } from "./assistant-agent";

const PANEL_KEY = "lakespace.dataviz.assistant";
const MIN_WIDTH = 320;
const MAX_WIDTH = 640;
// D6: the Astro pane is 388 wide beside a dashboard.
const DEFAULT_WIDTH = 388;

function readPanel(): { open: boolean; width: number } {
  try {
    const stored = JSON.parse(localStorage.getItem(PANEL_KEY) ?? "{}") as {
      open?: boolean;
      width?: number;
    };
    return {
      open: stored.open ?? true,
      width: Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Number(stored.width) || DEFAULT_WIDTH)),
    };
  } catch {
    return { open: true, width: DEFAULT_WIDTH };
  }
}

function writePanel(value: { open: boolean; width: number }) {
  try {
    localStorage.setItem(PANEL_KEY, JSON.stringify(value));
  } catch {
    // A per-browser convenience; the panel still works without it.
  }
}

/**
 * Studio's Dataviz tab: native dashboards, with the Dataviz assistant beside them.
 *
 * The workspace stays mounted while the Agent tab is shown, so an open
 * dashboard and its viewer state survive switching tabs.
 */
export function DatavizWorkspace({
  onContinueInAgent,
  currentRole,
  displayName,
  onCrumbsChange,
}: {
  /** Hand a deeper question to the Agent tab, where the user picks an agent. */
  onContinueInAgent: (prompt: string) => void;
  currentRole: string | null;
  displayName?: string | null;
  /** The open dashboard's title for the Studio top bar (M15: "Dashboards › Retail performance"). */
  onCrumbsChange?: (crumbs: string[] | null) => void;
  /** False while the Agent tab is shown; the workspace keeps its state. */
  visible?: boolean;
}) {
  const isMobile = useIsMobile();
  const [panel, setPanel] = useState(readPanel);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [newChatNonce, setNewChatNonce] = useState(0);
  const [resizing, setResizing] = useState(false);
  const [askPrompt, setAskPrompt] = useState("");
  const nativeContext = useRef<NativeDashboardContext | null>(null);
  const [dashboardOpen, setDashboardOpen] = useState(false);
  const [dashboardId, setDashboardId] = useState<string | null>(null);
  // D6 names the open dashboard; its title comes from the document the editor already read.
  const queryClient = useQueryClient();
  const [dashboardTitle, setDashboardTitle] = useState<string | null>(null);
  useEffect(() => {
    if (!dashboardId) { setDashboardTitle(null); return; }
    const find = () => {
      const match = queryClient.getQueriesData<{ definition?: { title?: string } }>({ queryKey: ["native-dataviz", "dashboard"] })
        .find(([key, data]) => key.includes(dashboardId) && data?.definition?.title);
      setDashboardTitle(match?.[1]?.definition?.title ?? null);
    };
    find();
    return queryClient.getQueryCache().subscribe(find);
  }, [dashboardId, queryClient]);
  // Recent Astro chats for the empty state (D6).
  const recent = useQuery({
    queryKey: ["studio", "dataviz-threads"],
    queryFn: () => agentsApi.listThreads(DATAVIZ_ASSISTANT_ID),
    enabled: panel.open,
    retry: false,
  });

  // On a phone the panel covers the dashboard, so it starts closed there and
  // the remembered open/closed choice belongs to wider screens.
  const phoneClosed = useRef(false);
  useEffect(() => {
    if (!isMobile || phoneClosed.current) return;
    phoneClosed.current = true;
    setPanel((current) => ({ ...current, open: false }));
  }, [isMobile]);
  useEffect(() => {
    if (!isMobile) writePanel(panel);
  }, [panel, isMobile]);

  const onNativeContext = useCallback((context: NativeDashboardContext | null) => {
    nativeContext.current = context;
    setDashboardOpen(Boolean(context));
    setDashboardId(context?.dashboard_id ?? null);
  }, []);
  // Read fresh when a message is sent, so the assistant always edits what is on screen.
  const turnContext = useCallback(
    (): DatavizTurnContext => ({
      dashboard_id: null,
      native_filters_key: null,
      edit_state: "unknown",
      path: null,
      native_dashboard: nativeContext.current,
    }),
    [],
  );
  const askAstro = useCallback((prompt: string) => {
    setPanel((current) => ({ ...current, open: true }));
    // Clear first so asking the same question twice fills the composer again.
    setAskPrompt("");
    window.setTimeout(() => setAskPrompt(prompt), 0);
  }, []);

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setResizing(true);
    const startX = event.clientX;
    const startWidth = panel.width;
    const move = (moveEvent: PointerEvent) => {
      const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + startX - moveEvent.clientX));
      setPanel((current) => ({ ...current, width }));
    };
    const up = () => {
      setResizing(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const panelOpen = panel.open;
  return (
    <div className="relative flex h-full min-h-0 w-full flex-col">
      {/* This row only brings Astro back on the dashboard list; an open dashboard asks
          Astro from its own header, top bar or "…" menu (D2, D3, M11, M15). A phone
          list starts at its own app bar (M10); Astro is the Chat tab there. */}
      {!panelOpen && !dashboardOpen ? (
        <div className="flex h-10 shrink-0 items-center justify-end border-b border-border px-2.5 max-sm:hidden">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={false}
            aria-controls="dataviz-assistant"
            onClick={() => setPanel((current) => ({ ...current, open: true }))}
          >
            <Sparkle aria-hidden="true" />
            <span className="max-sm:sr-only">Astro</span>
          </Button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <section aria-label="Dataviz" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <NativeDataviz onContextChange={onNativeContext} onAskAstro={askAstro} onCrumbsChange={onCrumbsChange} />
        </section>

        {isMobile ? (
          <button
            type="button"
            aria-label="Close Astro"
            tabIndex={panelOpen ? 0 : -1}
            aria-hidden={!panelOpen}
            className={cn(
              "absolute inset-0 z-30 bg-foreground/20 transition-opacity duration-200 ease-in-out motion-reduce:transition-none",
              panelOpen ? "opacity-100" : "pointer-events-none opacity-0",
            )}
            onClick={() => setPanel((current) => ({ ...current, open: false }))}
          />
        ) : null}
        {/* The panel stays mounted and slides, so the conversation survives
            closing it; `inert` keeps a closed panel out of the tab order. */}
        <div
          data-state={panelOpen ? "open" : "closed"}
          style={isMobile ? undefined : { width: panelOpen ? panel.width : 0 }}
          className={cn(
            isMobile
              ? cn(
                  "absolute inset-y-0 right-0 z-40 w-[min(100%,28rem)] shadow-[0_8px_24px_rgb(24_24_27/0.10)] transition-transform duration-200 ease-in-out motion-reduce:transition-none",
                  !panelOpen && "translate-x-full shadow-none",
                )
              : cn(
                  "relative h-full min-h-0 shrink-0 overflow-hidden",
                  !resizing && "transition-[width] duration-200 ease-in-out motion-reduce:transition-none",
                ),
          )}
        >
          {!isMobile && panelOpen ? (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize Astro"
              aria-valuemin={MIN_WIDTH}
              aria-valuemax={MAX_WIDTH}
              aria-valuenow={panel.width}
              tabIndex={0}
              onPointerDown={startResize}
              onKeyDown={(event) => {
                const step = event.key === "ArrowLeft" ? 24 : event.key === "ArrowRight" ? -24 : 0;
                if (!step) return;
                event.preventDefault();
                setPanel((current) => ({
                  ...current,
                  width: Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, current.width + step)),
                }));
              }}
              className="absolute inset-y-0 left-0 z-10 w-2 cursor-col-resize focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            />
          ) : null}
          <aside
            id="dataviz-assistant"
            aria-label="Astro"
            inert={!panelOpen}
            style={isMobile ? undefined : { width: panel.width }}
            className="flex h-full min-h-0 flex-col border-l border-border bg-surface"
          >
            <header className="flex h-[50px] shrink-0 items-center gap-2 border-b border-border pr-2.5 pl-3.5">
              <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-[7px] bg-primary text-primary-foreground">
                <Sparkle className="size-[13px]" strokeWidth={1.75} />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="truncate type-body-medium text-foreground">Astro</h2>
                <p className="flex min-w-0 items-center gap-1.5 type-caption text-muted-foreground">
                  {!dashboardOpen ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-status-neutral" /> : null}
                  <span className="truncate">
                    {dashboardOpen ? "Can read and edit this dashboard" : "Open a dashboard to work on it together"}
                  </span>
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <HeaderAction
                  label="New chat"
                  onClick={() => {
                    setThreadId(null);
                    setNewChatNonce((value) => value + 1);
                  }}
                >
                  <MessageSquarePlus aria-hidden="true" />
                </HeaderAction>
                <HeaderAction label="Continue in Agent" onClick={() => onContinueInAgent("")}>
                  <ArrowUpRight aria-hidden="true" />
                </HeaderAction>
                <HeaderAction
                  label="Close Astro"
                  onClick={() => setPanel((current) => ({ ...current, open: false }))}
                >
                  <X aria-hidden="true" />
                </HeaderAction>
              </div>
            </header>
            <div className="flex min-h-0 flex-1 flex-col">
              <StudioChat
                variant="panel"
                agent={DATAVIZ_ASSISTANT}
                agents={[DATAVIZ_ASSISTANT]}
                onSelectAgent={() => undefined}
                currentRole={currentRole}
                displayName={displayName}
                activeThreadId={threadId}
                onThreadChange={setThreadId}
                newChatNonce={newChatNonce}
                datavizContext={turnContext}
                initialPrompt={askPrompt}
                dashboardTitle={dashboardTitle}
                recentChats={recent.data?.threads ?? []}
                onOpenThread={setThreadId}
              />
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}

/** A quiet icon action in the assistant's header, named by its tooltip. */
function HeaderAction({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          className="text-muted-foreground hover:text-foreground"
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
