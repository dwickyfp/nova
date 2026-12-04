/**
 * Body patches (RFC 6901 paths) as the server applies them, so an editor can
 * draw Astro's pending changes on top of the stored body, and an undo stack
 * that sends the inverse of the person's own edits.
 */
import type { ArtifactChange, ArtifactKind, ArtifactOperation, BodyPatch } from "../../editor-contract";

export const pointer = (...parts: (string | number)[]) =>
  "/" + parts.map((p) => String(p).replace(/~/g, "~0").replace(/\//g, "~1")).join("/");

const unescape = (s: string) => s.replace(/~1/g, "/").replace(/~0/g, "~");
export const segments = (path: string) => path.split("/").slice(1).map(unescape);

function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

export function getAt(body: unknown, path: string): unknown {
  let node = body as Record<string, unknown> | unknown[] | undefined;
  for (const key of segments(path)) {
    if (node == null || typeof node !== "object") return undefined;
    node = (Array.isArray(node) ? node[Number(key)] : node[key]) as typeof node;
  }
  return node;
}

/** Apply patches to a copy of `body`; a patch whose parent is missing creates objects on the way. */
export function applyPatches<T extends Record<string, unknown>>(body: T, patches: readonly BodyPatch[]): T {
  const out = clone(body);
  for (const patch of patches) {
    const keys = segments(patch.path);
    const last = keys.pop();
    if (last === undefined) continue;
    let node = out as Record<string, unknown> | unknown[];
    for (const key of keys) {
      const next = Array.isArray(node) ? node[Number(key)] : node[key];
      if (next == null || typeof next !== "object") {
        const created = {};
        if (Array.isArray(node)) node[Number(key)] = created; else node[key] = created;
        node = created as Record<string, unknown>;
      } else node = next as Record<string, unknown> | unknown[];
    }
    if (Array.isArray(node)) {
      const index = last === "-" ? node.length : Number(last);
      if (patch.op === "insert") node.splice(index, 0, clone(patch.value));
      else if (patch.op === "set") node[index] = clone(patch.value);
      else node.splice(index, 1);
    } else if (patch.op === "remove") delete node[last];
    else node[last] = clone(patch.value);
  }
  return out;
}

/** Every patch of the pending changes, in order. */
export function pendingPatches(changes: readonly ArtifactChange[]): { patch: BodyPatch; change: ArtifactChange }[] {
  const out: { patch: BodyPatch; change: ArtifactChange }[] = [];
  for (const change of changes) {
    if (change.status !== "pending") continue;
    for (const op of change.operations) if (op.op.endsWith(".patch") && "patches" in op.args) for (const patch of op.args.patches) out.push({ patch, change });
  }
  return out;
}

export function patchOp(kind: ArtifactKind, target: string | null, patches: BodyPatch[]): ArtifactOperation {
  return { op: `${kind}.patch`, target, args: { patches } };
}

/** The patches that restore what `patches` change in `body` (for the person's own undo). */
export function inverse(body: Record<string, unknown>, patches: readonly BodyPatch[]): BodyPatch[] {
  const out: BodyPatch[] = [];
  let current = body;
  for (const patch of patches) {
    const before = getAt(current, patch.path);
    if (patch.op === "insert") {
      const keys = segments(patch.path);
      const last = keys.pop()!;
      const parent = getAt(current, pointer(...keys)) as unknown[] | undefined;
      const index = last === "-" ? (parent?.length ?? 0) : Number(last);
      out.unshift({ op: "remove", path: pointer(...keys, index) });
    } else if (patch.op === "remove" && Array.isArray(getAt(current, pointer(...segments(patch.path).slice(0, -1))))) {
      out.unshift({ op: "insert", path: patch.path, value: before });
    } else if (before === undefined) out.unshift({ op: "remove", path: patch.path });
    else out.unshift({ op: "set", path: patch.path, value: before });
    current = applyPatches(current, [patch]);
  }
  return out;
}

/**
 * The body before and after Astro's pending changes. A recorded run is
 * already in the stored body and carries `inverse`; a change still streaming
 * is not, and is drawn on top of it.
 */
export function pendingViews<T extends Record<string, unknown>>(body: T, changes: readonly ArtifactChange[]): { before: T; after: T } {
  const pending = changes.filter((c) => c.status === "pending");
  const recorded = pending.filter((c) => c.inverse);
  const streaming = pending.filter((c) => !c.inverse);
  let before = body;
  for (const change of [...recorded].sort((a, b) => b.index - a.index)) {
    for (const op of change.inverse ?? []) before = op.op.endsWith(".replace") && "body" in op.args ? (op.args.body as T) : applyPatches(before, "patches" in op.args ? op.args.patches : []);
  }
  const after = applyPatches(body, pendingPatches(streaming).map((p) => p.patch));
  return { before, after };
}
