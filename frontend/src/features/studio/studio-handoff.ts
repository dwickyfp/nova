/**
 * Hand-offs into the open chat from other LakeStudio views: My files ("Attach
 * to chat", "Ask in new chat") and an artifact's "Ask Astro about this…".
 * The sender may navigate first, so a hand-off waits here until the chat
 * takes it, whether the chat was already open or mounts afterwards.
 */
export const STUDIO_HANDOFF_EVENT = "lakestudio:handoff";

export type ChatHandoff =
  | { kind: "files"; files: { id: string; name: string }[] }
  | { kind: "ask"; text: string };

let queued: ChatHandoff[] = [];

export function handOffToChat(handoff: ChatHandoff) {
  queued.push(handoff);
  window.dispatchEvent(new Event(STUDIO_HANDOFF_EVENT));
}

export function takeChatHandoffs(): ChatHandoff[] {
  const taken = queued;
  queued = [];
  return taken;
}
