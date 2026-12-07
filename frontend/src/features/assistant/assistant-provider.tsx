import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { getCookie, setCookie } from "@/lib/cookies";
import { useAuthStore } from "@/stores/auth-store";
import type { WorkspaceTreeResponse } from "@/features/workspaces/types";
import { createThread, listThreads, type ThreadListResponse } from "./thread-client";
import type { TurnContext } from "./stream-client";
import type { AstroAppContext, AstroEventInput } from "./app-context";
import { AstroSurfaceContext } from "./astro-surface-hook";
import {
  AstroApplicationEvents,
  AstroSurfaceRegistry,
  type AstroSurfaceDefinition,
  type AstroSuggestedAction,
} from "./surface-registry";
import { useAssistantConversation } from "./use-assistant-conversation";
import type { UiAction } from "./use-assistant-turn";
import type { AssistantPanelProps } from "./assistant-panel";
import type { SentFile } from "./stream-client";
import {
  nextAttachmentId,
  type AttachContext,
  type AttachedQuery,
  type ProposedRewrite,
} from "./query-attach";
import {
  ASSISTANT_WIDTH_COOKIE,
  assistantCollapsedToPersist,
  clampAssistantWidth,
  parseAssistantWidth,
} from "./assistant-panel-state";

type AssistantBinding = {
  /** Identity of the current conversation binding; a change starts a new one. */
  key: string | null;
  context: TurnContext;
  ensureThread: () => Promise<string | null>;
  /** Surfaces binding-specific errors, such as no open file. */
  onError?: (message: string) => void;
  /**
   * Called when a completed turn answered a single attached query with a SQL
   * block. The binding owner (the workspace) turns it into an editor diff.
   */
  onProposedRewrite?: (input: {
    attachment: AttachedQuery;
    sql: string;
    messageId: string;
  }) => void;
  canApproveUiAction?: (action: UiAction) => boolean;
  onUiActionCompleted?: (action: UiAction) => void;
  /** Label the header shows for this binding, e.g. the open worksheet's name. */
  title?: string;
};

/**
 * A change Astro proposed to the open workspace file (02b): the panel shows it
 * as a card whose Accept and Reject do what the editor's review bar does.
 */
export type AssistantFileChange = {
  fileName: string;
  added: number;
  removed: number;
  onAccept: () => void;
  onReject: () => void;
};

/** The model pinned for turns, or null to let the backend choose. */
export type SelectedModel = { providerId: string; model: string } | null;

type AssistantContextType = {
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  /** Reads the value to persist, translating the panel polarity once. */
  collapsedToPersist: () => boolean;
  /** Registers the active surface binding; call with null to clear it. */
  setBinding: (binding: AssistantBinding | null) => void;
  registerAstroSurface: (get: () => AstroSurfaceDefinition) => () => void;
  refreshAstroSurface: () => void;
  publishApplicationEvent: (input: AstroEventInput) => void;
  askAstro: (prompt: string, attachment?: AttachContext) => Promise<void>;
  conversation: ReturnType<typeof useAssistantConversation>;
  /**
   * Sends a message with the pending attachments, then clears them. This is
   * what the panel's composer calls; the raw conversation sender stays private
   * so attachments can never be dropped silently.
   */
  sendMessage: (message: string, files?: SentFile[]) => Promise<void>;
  /** Queries attached to the next message, shown as badges above the composer. */
  attachments: AttachedQuery[];
  /** Attaches a workspace selection; returns the created attachment. */
  attachQuery: (context: AttachContext) => AttachedQuery;
  /** Removes one attached query by id. */
  removeAttachment: (id: string) => void;
  /** Clears every attached query (after a send, or on a new chat). */
  clearAttachments: () => void;
  /**
   * The rewrite the assistant last proposed, awaiting Approve/Deny in the
   * workspace editor. Null when there is nothing to review.
   */
  proposedRewrite: ProposedRewrite | null;
  /** The open file's pending change as the panel shows it; null when none. */
  fileChange: AssistantFileChange | null;
  setFileChange: (change: AssistantFileChange | null) => void;
  /** Publishes a proposed rewrite (called by the turn driver). */
  setProposedRewrite: (rewrite: ProposedRewrite | null) => void;
  /** Model pinned for the next turn; persisted across the session. */
  selectedModel: SelectedModel;
  setSelectedModel: (model: SelectedModel) => void;
  /** True while an existing thread's messages are being fetched. */
  loadingThread: boolean;
  /** Switches the conversation to an existing thread. */
  openThread: (threadId: string) => Promise<void>;
  /** Clears the conversation so the next message starts a fresh thread. */
  newChat: () => void;
  /** Opens a fresh conversation and sends its first message. */
  newChatAndSend: (text: string) => void;
  /** Panel width in px, clamped to the allowed range; persisted in a cookie. */
  width: number;
  setWidth: (width: number) => void;
  /**
   * The database/schema/role the panel's Run buttons execute against — the same
   * context a turn is sent with, so a card runs where the conversation is.
   */
  activeContext: TurnContext;
  /** Label the header shows, e.g. the open worksheet's name; "New chat" when none. */
  headerTitle?: string;
  suggestedActions: readonly AstroSuggestedAction[];
};

const AssistantContext = createContext<AssistantContextType | null>(null);

/** Window event that asks Astro a question in a new chat (detail: the prompt). */
export const ASK_ASTRO_EVENT = "lakespace:ask-astro";

const EMPTY_CONTEXT: TurnContext = { database: null, schema: null, role: null };

/**
 * Stable identity for the conversation that is not bound to a workspace file.
 * It must not be `null`, because the workspace uses `null` for "no file open";
 * a sentinel keeps the global conversation distinct from that state and
 * unbroken as the user moves between pages.
 */
export const GLOBAL_ASSISTANT_BINDING_KEY = "__global__";

export function AssistantProvider({ children, loadWorkspaceDefaults = true }: {
  children: React.ReactNode;
  loadWorkspaceDefaults?: boolean;
}) {
  const queryClient = useQueryClient();
  const [open, setOpenState] = useState(false);
  const [binding, setBindingState] = useState<AssistantBinding | null>(null);
  const [surfaceRegistry] = useState(() => new AstroSurfaceRegistry());
  const [applicationEvents] = useState(() => new AstroApplicationEvents());
  const surfaceVersion = useSyncExternalStore(surfaceRegistry.subscribe, surfaceRegistry.getSnapshot, surfaceRegistry.getSnapshot);
  const eventVersion = useSyncExternalStore(applicationEvents.subscribe, applicationEvents.getSnapshot, applicationEvents.getSnapshot);
  const [selectedModel, setSelectedModel] = useState<SelectedModel>(null);
  const [pendingNewChatMessage, setPendingNewChatMessage] = useState<
    string | null
  >(null);
  // Read synchronously on first render so the panel does not flash at the
  // default width before the cookie is applied.
  const [width, setWidthState] = useState(() =>
    parseAssistantWidth(getCookie(ASSISTANT_WIDTH_COOKIE)),
  );
  // Same key and fetcher as WorkspacesPage, so the two consumers share one
  // cache entry instead of issuing a second GET when both are mounted.
  const workspaceTreeQuery = useQuery<WorkspaceTreeResponse>({
    queryKey: ["workspace-tree"],
    queryFn: () => api.get<WorkspaceTreeResponse>("/workspaces/tree"),
    enabled: loadWorkspaceDefaults,
  });

  const tree = workspaceTreeQuery.data;
  const treeContext = tree?.defaults;

  /**
   * The binding used whenever no workspace file is bound, so the panel works on
   * every route. Threads do not require a file, so this creates a file-less
   * thread with the tree's default database/schema/role. The turn driver caches
   * the thread for the life of the conversation and only calls `ensureThread`
   * when none is set, so a new conversation gets a new thread without this
   * closure having to hold one across binding changes.
   */
  const defaultBinding = useMemo<AssistantBinding>(
    () => ({
      key: GLOBAL_ASSISTANT_BINDING_KEY,
      context: treeContext ?? EMPTY_CONTEXT,
      ensureThread: () => createThread(null).then((thread) => thread.thread_id),
    }),
    [treeContext],
  );

  const activeBinding = binding ?? defaultBinding;
  const getAppContext = useCallback(
    () => surfaceRegistry.buildContext(activeBinding.context, applicationEvents.getRecent()),
    [activeBinding.context, applicationEvents, surfaceRegistry],
  );
  const activeAppContext = useMemo<AstroAppContext>(
    () => getAppContext(),
    // Versions notify the panel when another page or application event changes.
    [getAppContext, surfaceVersion, eventVersion],
  );
  const activeSurface = surfaceRegistry.getActive();
  const onClientAction = useCallback(async (action: { capability: string; args: Record<string, unknown>; correlation_id: string; surface_id?: string }, threadId: string, turnContext?: AstroAppContext) => {
    const surfaceId = action.surface_id ?? surfaceRegistry.getActive()?.id;
    let outcome: "success" | "failure" = "success";
    let reason: string | undefined;
    try {
      const current = getAppContext();
      if (turnContext && (
        current.surface.id !== turnContext.surface.id ||
        current.surface.route !== turnContext.surface.route ||
        current.entity?.id !== turnContext.entity?.id
      )) throw new Error("The page context changed before the action arrived.");
      await surfaceRegistry.executeAction({
        capability: action.capability,
        args: action.args,
        surfaceId,
      });
    } catch (error) {
      outcome = "failure";
      reason = error instanceof Error ? error.message : "The page action failed.";
    }
    const event = applicationEvents.publish({
      source: "assistant",
      type: outcome === "success" ? "ui_action_completed" : "ui_action_failed",
      surfaceId,
      correlationId: action.correlation_id,
      status: outcome,
      payload: { capability: action.capability, ...(reason ? { reason } : {}) },
    });
    try {
      // Records the outcome so Astro can verify it; the reply is not shown.
      await api.post(
        `/assistant/threads/${encodeURIComponent(threadId)}/application-events`,
        event,
      );
    } catch {
      // The bounded turn context will carry this evidence on the next request.
    }
    // A done page action shows on the page itself, so the panel adds no
    // status line; only a failure is worth a moment's notice.
    if (outcome === "failure") toast.error(reason ?? "The page action failed.");
  }, [applicationEvents, getAppContext, surfaceRegistry]);
  const onUiActionCompleted = useCallback(
    (action: UiAction) => {
      if (action.method !== "GET") void queryClient.invalidateQueries();
      activeBinding.onUiActionCompleted?.(action);
    },
    [activeBinding, queryClient],
  );

  // A2: the summary title arrives while Astro works; the header and the
  // recent list show it at once, then the lists reload from the server.
  const onThreadTitle = useCallback(
    (threadId: string, title: string) => {
      queryClient.setQueryData<ThreadListResponse>(["assistant-threads", "recent"], (data) =>
        data
          ? {
              ...data,
              threads: data.threads.map((thread) =>
                thread.thread_id === threadId ? { ...thread, title } : thread,
              ),
            }
          : data,
      );
      void queryClient.invalidateQueries({ queryKey: ["assistant-threads"] });
    },
    [queryClient],
  );

  // The selected model is layered onto the binding's own context so the turn
  // driver reads one context object; it does not participate in the binding
  // identity, so changing the model must not start a new conversation.
  const context = useMemo<TurnContext>(
    () => ({
      ...activeBinding.context,
      model: selectedModel?.model ?? null,
       providerId: selectedModel?.providerId ?? null,
       appContext: activeAppContext,
     }),
    [activeBinding.context, activeAppContext, selectedModel],
  );

  const conversation = useAssistantConversation({
    ensureThread: activeBinding.ensureThread,
    context,
    getAppContext,
    onClientAction,
    bindingKey: activeBinding.key,
    // The global conversation survives navigation; a workspace file does not,
    // so leaving it still revokes its grant and starts the next file fresh.
    retainOnLeave: (key) => key === GLOBAL_ASSISTANT_BINDING_KEY,
    onError: activeBinding.onError,
    onProposedRewrite: activeBinding.onProposedRewrite,
    canApproveUiAction: activeBinding.canApproveUiAction,
    onUiActionCompleted,
    onThreadTitle,
  });

  /**
   * Attachments belong to the surface that produced them, so they are cleared
   * whenever the binding changes: a selection from a closed file must not leak
   * into another file's conversation.
   */
  const [attachments, setAttachments] = useState<AttachedQuery[]>([]);
  const [proposedRewrite, setProposedRewriteState] =
    useState<ProposedRewrite | null>(null);
  const [fileChange, setFileChange] = useState<AssistantFileChange | null>(null);
  const bindingKey = activeBinding.key;
  useEffect(() => {
    setAttachments([]);
    setProposedRewriteState(null);
  }, [bindingKey]);

  const attachQuery = useCallback((attachContext: AttachContext) => {
    const attachment: AttachedQuery = {
      ...attachContext,
      id: nextAttachmentId(),
      createdAt: Date.now(),
    };
    setAttachments((prev) => [...prev, attachment]);
    return attachment;
  }, []);

  const askAstro = useCallback((prompt: string, attachContext?: AttachContext) => {
    setOpenState(true);
    const attachment: AttachedQuery | undefined = attachContext ? {
      ...attachContext,
      id: nextAttachmentId(),
      createdAt: Date.now(),
    } : undefined;
    return conversation.sendMessage(prompt, attachment ? [attachment] : []);
  }, [conversation]);

  const registerAstroSurface = useCallback((get: () => AstroSurfaceDefinition) => surfaceRegistry.register(get), [surfaceRegistry]);
  const refreshAstroSurface = useCallback(() => surfaceRegistry.refresh(), [surfaceRegistry]);
  const publishApplicationEvent = useCallback((input: AstroEventInput) => {
    applicationEvents.publish(input);
  }, [applicationEvents]);

  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((attachment) => attachment.id !== id));
  }, []);

  const clearAttachments = useCallback(() => setAttachments([]), []);

  const setProposedRewrite = useCallback((rewrite: ProposedRewrite | null) => {
    setProposedRewriteState(rewrite);
  }, []);

  /**
   * Sends the composer's message with the pending attachments, then clears
   * them so they apply to exactly one turn. The wrapped sender is what the
   * panel receives, keeping the attachment rule in one place.
   */
  const sendMessage = useCallback(
    (message: string, files: SentFile[] = []) => {
      const pending = attachments;
      setAttachments([]);
      return conversation.sendMessage(message, pending, files);
    },
    [attachments, conversation],
  );

  const openThread = useCallback(
    (threadId: string) => {
      setPendingNewChatMessage(null);
      return conversation.loadThread(threadId);
    },
    [conversation],
  );
  const newChat = useCallback(() => {
    setAttachments([]);
    setProposedRewriteState(null);
    setPendingNewChatMessage(null);
    conversation.startNewThread();
  }, [conversation]);
  const newChatAndSend = useCallback(
    (text: string) => {
      newChat();
      setPendingNewChatMessage(text);
      setOpenState(true);
    },
    [newChat],
  );
  useEffect(() => {
    if (
      !pendingNewChatMessage ||
      conversation.threadId ||
      conversation.streaming
    )
      return;
    setPendingNewChatMessage(null);
    void conversation.sendMessage(pendingNewChatMessage);
  }, [conversation, pendingNewChatMessage]);

  const setOpen = useCallback((next: boolean) => setOpenState(next), []);
  const toggle = useCallback(() => setOpenState((prev) => !prev), []);

  // The command menu sits outside this provider; its "Ask Astro about …"
  // action starts a new chat here (frame 80).
  useEffect(() => {
    const onAsk = (event: Event) => {
      const prompt = (event as CustomEvent<string>).detail;
      if (typeof prompt === "string" && prompt.trim()) newChatAndSend(prompt);
    };
    window.addEventListener(ASK_ASTRO_EVENT, onAsk);
    return () => window.removeEventListener(ASK_ASTRO_EVENT, onAsk);
  }, [newChatAndSend]);

  const setWidth = useCallback((next: number) => {
    const clamped = clampAssistantWidth(next);
    setWidthState(clamped);
    setCookie(ASSISTANT_WIDTH_COOKIE, String(clamped));
  }, []);

  const collapsedToPersist = useCallback(
    () => assistantCollapsedToPersist(open),
    [open],
  );

  const setBinding = useCallback((next: AssistantBinding | null) => {
    setBindingState((prev) => {
      if (prev === null && next === null) return prev;
      if (
        prev &&
        next &&
        prev.key === next.key &&
        prev.context === next.context
      )
        return prev;
      return next;
    });
  }, []);

  const value = useMemo<AssistantContextType>(
    () => ({
      open,
      setOpen,
      toggle,
      collapsedToPersist,
      setBinding,
      registerAstroSurface,
      refreshAstroSurface,
      publishApplicationEvent,
      askAstro,
      conversation,
      sendMessage,
      attachments,
      attachQuery,
      removeAttachment,
      clearAttachments,
      proposedRewrite,
      setProposedRewrite,
      fileChange,
      setFileChange,
      selectedModel,
      setSelectedModel,
      loadingThread: conversation.loadingThread,
      openThread,
      newChat,
      newChatAndSend,
      width,
      setWidth,
      activeContext: context,
      headerTitle: activeBinding.title,
      suggestedActions: activeSurface?.suggestedActions ?? [],
    }),
    [
      open,
      setOpen,
      toggle,
      collapsedToPersist,
      setBinding,
      registerAstroSurface,
      refreshAstroSurface,
      publishApplicationEvent,
      askAstro,
      conversation,
      sendMessage,
      attachments,
      attachQuery,
      removeAttachment,
      clearAttachments,
      proposedRewrite,
      setProposedRewrite,
      fileChange,
      selectedModel,
      openThread,
      newChat,
      newChatAndSend,
      width,
      setWidth,
      context,
      activeBinding.title,
      activeSurface?.suggestedActions,
    ],
  );

  const surfaceServices = useMemo(() => ({
    register: registerAstroSurface,
    refresh: refreshAstroSurface,
    publish: publishApplicationEvent,
    ask: askAstro,
  }), [registerAstroSurface, refreshAstroSurface, publishApplicationEvent, askAstro]);
  return <AssistantContext value={value}>
    <AstroSurfaceContext value={surfaceServices}>{children}</AstroSurfaceContext>
  </AssistantContext>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAssistant(): AssistantContextType {
  const context = useContext(AssistantContext);
  if (!context) {
    throw new Error("useAssistant must be used within an AssistantProvider");
  }
  return context;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAssistantPanelProps(): AssistantPanelProps {
  const {
    open,
    setOpen,
    conversation,
    attachments,
    removeAttachment,
    sendMessage,
    selectedModel,
    setSelectedModel,
    loadingThread,
    openThread,
    newChat,
    width,
    setWidth,
    activeContext,
    headerTitle,
    suggestedActions,
    publishApplicationEvent,
    askAstro,
    fileChange,
  } = useAssistant();
  // The greeting addresses the signed-in user by name; until `/auth/me` lands
  // the store is empty and the empty state falls back to a neutral salutation.
  const username = useAuthStore((state) => state.auth.user?.username ?? null);
  // "Good afternoon, Dwicky": the profile's first name, else the login name.
  // Same cache entry as the account card and the Profile page.
  const profileQuery = useQuery({
    queryKey: ["account-profile", username],
    queryFn: () => api.get<{ first_name?: string | null }>("/auth/profile"),
    enabled: Boolean(username),
    staleTime: 300_000,
    retry: false,
  });
  const userName = profileQuery.data?.first_name?.trim() || username;
  const activeRole = useAuthStore((state) => state.auth.user?.activeRole ?? null);
  // Keep the recent-list cache separate from the popover's infinite-query pages.
  const threadsQuery = useQuery({
    queryKey: ["assistant-threads", "recent"],
    queryFn: () => listThreads(),
    staleTime: 0,
  });
  const recentThreads = useMemo(
    () => (threadsQuery.data?.threads ?? []).slice(0, 3),
    [threadsQuery.data],
  );
  return useMemo(
    () => ({
      open,
      onOpenChange: setOpen,
      title: headerTitle,
      // 02b: the panel turns into the file review only while Astro proposes a
      // change to the bound file; otherwise it is the full panel (A1–A7).
      fileReview: headerTitle && fileChange ? { change: fileChange } : undefined,
      userName,
      activeRole,
      recentThreads,
      messages: conversation.messages,
      onSendMessage: sendMessage,
      attachments,
      onRemoveAttachment: removeAttachment,
      onDecide: conversation.decide,
      decidingToolCallId: conversation.decidingToolCallId,
      streaming: conversation.streaming,
      onStop: conversation.stop,
      statusMessage: conversation.statusMessage,
      selectedModel,
      onSelectModel: setSelectedModel,
      onNewChat: newChat,
      onOpenThread: openThread,
      activeThreadId: conversation.threadId,
      loadingThread,
      hasOlderMessages: Boolean(conversation.olderCursor),
      loadingOlderMessages: conversation.loadingOlder,
      onLoadOlderMessages: conversation.loadOlderMessages,
      width,
      onResize: setWidth,
      activeContext,
      suggestedActions,
      onExecutionEvent: publishApplicationEvent,
      onFixWithAstro: (prompt: string) => { void askAstro(prompt); },
    }),
    [
      open,
      setOpen,
      conversation,
      attachments,
      removeAttachment,
      sendMessage,
      selectedModel,
      setSelectedModel,
      loadingThread,
      openThread,
      newChat,
      width,
      setWidth,
      activeContext,
      suggestedActions,
      publishApplicationEvent,
      askAstro,
      headerTitle,
      fileChange,
      userName,
      activeRole,
      recentThreads,
    ],
  );
}
