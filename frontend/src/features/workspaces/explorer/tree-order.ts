import { useCallback, useEffect, useState } from "react";

/**
 * The order a person dragged their files and folders into, per workspace and
 * folder. It is a view preference, so it stays in this browser, like pinned
 * tabs; files nobody has moved keep the default order (folders, then name).
 */
export type TreeOrder = Readonly<Record<string, readonly string[]>>;

const key = (spaceId: string) => `lakespace.workspaces.tree-order.${spaceId}`;

function read(spaceId: string): TreeOrder {
  try {
    const parsed = JSON.parse(localStorage.getItem(key(spaceId)) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" ? (parsed as TreeOrder) : {};
  } catch {
    return {};
  }
}

export function useTreeOrder(spaceId: string) {
  const [order, setOrder] = useState<TreeOrder>(() => read(spaceId));
  useEffect(() => setOrder(read(spaceId)), [spaceId]);
  const reorder = useCallback(
    (parentPath: string, ids: readonly string[]) => {
      setOrder((current) => {
        const next = { ...current, [parentPath]: [...ids] };
        try {
          localStorage.setItem(key(spaceId), JSON.stringify(next));
        } catch {
          // Storage unavailable: the order holds for this visit only.
        }
        return next;
      });
    },
    [spaceId],
  );
  return { order, reorder };
}

/** Sibling ids after moving `id` before or after `targetId`. */
export function moveAmong(
  ids: readonly string[],
  id: string,
  targetId: string,
  position: "before" | "after",
): string[] {
  if (id === targetId) return [...ids];
  const rest = ids.filter((item) => item !== id);
  const at = rest.indexOf(targetId);
  if (at < 0) return [...ids];
  rest.splice(position === "before" ? at : at + 1, 0, id);
  return rest;
}

/** Sibling ids after moving `id` one place up or down; unchanged at either end. */
export function stepAmong(ids: readonly string[], id: string, step: -1 | 1): string[] {
  const at = ids.indexOf(id);
  const to = at + step;
  if (at < 0 || to < 0 || to >= ids.length) return [...ids];
  const next = [...ids];
  [next[at], next[to]] = [next[to], next[at]];
  return next;
}
