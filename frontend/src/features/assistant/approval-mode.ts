import { useSyncExternalStore } from "react";

/**
 * The Astro panel's approval mode for one chat (A6c). "need_approval" is the
 * default: read-only queries ask too. "always_allow_read_only" runs them
 * without asking; statements that change data ask in both modes. The server
 * applies the mode sent with each turn, so the choice is kept here per chat
 * and remembered on this device.
 */
export type ApprovalMode = "need_approval" | "always_allow_read_only";

const PREFIX = "lakespace.astro.approval-mode.";
const listeners = new Set<() => void>();
/** The mode picked before the chat exists; the first turn's thread adopts it. */
let draft: ApprovalMode = "need_approval";
const memory = new Map<string, ApprovalMode>();

function read(threadId: string | null): ApprovalMode {
  if (!threadId) return draft;
  const known = memory.get(threadId);
  if (known) return known;
  try {
    const stored = window.localStorage.getItem(PREFIX + threadId);
    if (stored === "always_allow_read_only" || stored === "need_approval") {
      memory.set(threadId, stored);
      return stored;
    }
  } catch {
    // Storage can be unavailable; the safe default applies.
  }
  return "need_approval";
}

export function approvalModeFor(threadId: string | null): ApprovalMode {
  return read(threadId);
}

export function setApprovalMode(threadId: string | null, mode: ApprovalMode): void {
  if (!threadId) draft = mode;
  else {
    memory.set(threadId, mode);
    try {
      window.localStorage.setItem(PREFIX + threadId, mode);
    } catch {
      // Kept for this session only.
    }
  }
  listeners.forEach((listener) => listener());
}

/** A new chat takes the mode that was picked before it existed, then starts fresh. */
export function adoptDraftMode(threadId: string): ApprovalMode {
  const known = read(threadId);
  if (memory.has(threadId)) return known;
  const mode = draft;
  draft = "need_approval";
  if (mode !== "need_approval") setApprovalMode(threadId, mode);
  return read(threadId);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useApprovalMode(threadId: string | null): ApprovalMode {
  return useSyncExternalStore(subscribe, () => read(threadId), () => "need_approval");
}
