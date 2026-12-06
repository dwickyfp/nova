/**
 * The person's own edits: each goes to the shell as one patch operation, and
 * Undo / Redo send the inverse patches as new revisions, so history keeps
 * every step and nobody else's work is rolled back.
 */
import { useCallback, useRef, useState } from "react";
import type { ArtifactKind, BodyPatch, ProposeResult } from "../../editor-contract";
import { inverse, patchOp } from "./patch";

type Step = { target: string | null; summary: string; forward: BodyPatch[]; back: BodyPatch[] };

export function useEdits(kind: ArtifactKind, body: Record<string, unknown>,
  propose: (operations: ReturnType<typeof patchOp>[], summary: string) => Promise<ProposeResult>) {
  const undoStack = useRef<Step[]>([]);
  const redoStack = useRef<Step[]>([]);
  const [, bump] = useState(0);
  const edit = useCallback(async (patches: BodyPatch[], target: string | null, summary: string) => {
    if (!patches.length) return null;
    const step = { target, summary, forward: patches, back: inverse(body, patches) };
    const result = await propose([patchOp(kind, target, patches)], summary);
    if (result.status === "applied") { undoStack.current.push(step); redoStack.current = []; bump((n) => n + 1); }
    return result;
  }, [kind, body, propose]);
  const undo = useCallback(async () => {
    const step = undoStack.current.pop();
    if (!step) return;
    const result = await propose([patchOp(kind, step.target, step.back)], `Undo: ${step.summary}`);
    if (result.status === "applied") redoStack.current.push(step); else undoStack.current.push(step);
    bump((n) => n + 1);
  }, [kind, propose]);
  const redo = useCallback(async () => {
    const step = redoStack.current.pop();
    if (!step) return;
    const result = await propose([patchOp(kind, step.target, step.forward)], step.summary);
    if (result.status === "applied") undoStack.current.push(step); else redoStack.current.push(step);
    bump((n) => n + 1);
  }, [kind, propose]);
  return { edit, undo, redo, canUndo: undoStack.current.length > 0, canRedo: redoStack.current.length > 0 };
}
