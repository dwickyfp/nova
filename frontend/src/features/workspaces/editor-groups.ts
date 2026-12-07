import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";

/**
 * Editor groups (frames 02s–02v): the SQL page shows one or two groups, side
 * by side or one over the other. Each group owns its tabs, its run and its
 * results; the focused group drives the page toolbar commands, Astro and the
 * status bar. Files and their contents stay page-wide, so one file can be open
 * in both groups.
 */
export type GroupDirection = "row" | "column";

export type EditorGroupsState<S> = {
  /** Group ids in screen order: left then right, or top then bottom. */
  order: string[];
  active: string;
  direction: GroupDirection;
  /** Share of the first group, 0–1. */
  ratio: number;
  slices: Record<string, S>;
};

/** Each group keeps at least this many pixels (02t). */
export const MIN_GROUP_SIZE = 360;
/** Stacked groups keep at least this height: the top group of 02v with its results collapsed. */
export const MIN_GROUP_HEIGHT = 324;

export const minGroupSize = (direction: GroupDirection) =>
  direction === "row" ? MIN_GROUP_SIZE : MIN_GROUP_HEIGHT;
export const MAX_GROUPS = 2;

/** The first group's share, kept so neither group is narrower than the minimum. */
export function clampRatio(ratio: number, total: number, min = MIN_GROUP_SIZE): number {
  if (!(total > 0)) return Math.min(1, Math.max(0, ratio));
  const low = Math.min(0.5, min / total);
  return Math.min(1 - low, Math.max(low, ratio));
}

type Setter<T> = Dispatch<SetStateAction<T>>;

let groupSeq = 0;
const nextGroupId = () => `g${++groupSeq}`;

/** Refs a group keeps for its running work (abort, timers, the last USE). */
export type GroupRefs = {
  abort: { current: AbortController | null };
  stopRunAll: { current: boolean };
  lastContext: { current: { database: string | null; schema: string | null } | null };
  currentExecutionId: { current: string | null };
  timer: { current: ReturnType<typeof setInterval> | null };
  restoreHeight: { current: number | null };
};

const newRefs = (): GroupRefs => ({
  abort: { current: null },
  stopRunAll: { current: false },
  lastContext: { current: null },
  currentExecutionId: { current: null },
  timer: { current: null },
  restoreHeight: { current: null },
});

export function useEditorGroups<S extends object>(initial: () => S) {
  const [state, setState] = useState<EditorGroupsState<S>>(() => {
    const id = nextGroupId();
    return { order: [id], active: id, direction: "row", ratio: 0.5, slices: { [id]: initial() } };
  });
  const setters = useRef(new Map<string, Setter<unknown>>());
  const refs = useRef(new Map<string, GroupRefs>());

  /** A group's value and a setter bound to that group, so async work lands where it started. */
  const field = <K extends keyof S>(group: string, key: K): [S[K], Setter<S[K]>] => {
    const slice = state.slices[group] ?? state.slices[state.active];
    const cacheKey = `${group}\u0000${String(key)}`;
    let setter = setters.current.get(cacheKey) as Setter<S[K]> | undefined;
    if (!setter) {
      setter = (value) =>
        setState((current) => {
          const target = current.slices[group];
          if (!target) return current;
          const next =
            typeof value === "function" ? (value as (previous: S[K]) => S[K])(target[key]) : value;
          if (Object.is(next, target[key])) return current;
          return { ...current, slices: { ...current.slices, [group]: { ...target, [key]: next } } };
        });
      setters.current.set(cacheKey, setter as Setter<unknown>);
    }
    return [slice[key], setter];
  };

  const refsFor = (group: string): GroupRefs => {
    let found = refs.current.get(group);
    if (!found) {
      found = newRefs();
      refs.current.set(group, found);
    }
    return found;
  };

  const focus = useCallback((group: string) => {
    setState((current) => (current.active === group || !current.slices[group] ? current : { ...current, active: group }));
  }, []);

  /** Opens a second group beside (row) or under (column) the focused one, holding `slice`. */
  const split = useCallback((direction: GroupDirection, slice: S, before = false) => {
    const id = nextGroupId();
    setState((current) => {
      if (current.order.length >= MAX_GROUPS) {
        // Already two groups: the slice replaces the other group's focus target.
        return current;
      }
      const at = current.order.indexOf(current.active);
      const order = [...current.order];
      order.splice(before ? at : at + 1, 0, id);
      return { order, active: id, direction, ratio: 0.5, slices: { ...current.slices, [id]: slice } };
    });
    return id;
  }, []);

  /** Closes a group; the other one takes the whole space and the focus. */
  const close = useCallback((group: string) => {
    setState((current) => {
      if (current.order.length < 2 || !current.slices[group]) return current;
      const order = current.order.filter((id) => id !== group);
      const slices = { ...current.slices };
      delete slices[group];
      return { ...current, order, active: current.active === group ? order[0] : current.active, slices };
    });
    refs.current.delete(group);
  }, []);

  const setRatio = useCallback((ratio: number) => {
    setState((current) => (current.ratio === ratio ? current : { ...current, ratio }));
  }, []);

  /** Changes one field in every group, such as dropping a deleted file's tab. */
  const updateAll = useCallback(<K extends keyof S>(key: K, update: (value: S[K], group: string) => S[K]) => {
    setState((current) => {
      let changed = false;
      const slices = { ...current.slices };
      for (const id of current.order) {
        const next = update(slices[id][key], id);
        if (!Object.is(next, slices[id][key])) {
          slices[id] = { ...slices[id], [key]: next };
          changed = true;
        }
      }
      return changed ? { ...current, slices } : current;
    });
  }, []);

  /** Applies `patch` to a group, or every field at once. */
  const patch = useCallback((group: string, change: Partial<S>) => {
    setState((current) =>
      current.slices[group] ? { ...current, slices: { ...current.slices, [group]: { ...current.slices[group], ...change } } } : current,
    );
  }, []);

  return { state, field, refsFor, focus, split, close, setRatio, updateAll, patch };
}

/** Heights of several elements by id, such as each group's editor grid. */
export function useElementHeights() {
  const [heights, setHeights] = useState<Record<string, number>>({});
  const observed = useRef(new Map<string, { element: HTMLElement; observer: ResizeObserver }>());
  const callbacks = useRef(new Map<string, (element: HTMLElement | null) => void>());
  const refFor = (id: string) => {
    let callback = callbacks.current.get(id);
    if (!callback) {
      callback = (element) => {
        const current = observed.current.get(id);
        if (current?.element === element) return;
        current?.observer.disconnect();
        observed.current.delete(id);
        if (!element || typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(([entry]) => {
          const height = Math.round(entry.contentRect.height);
          setHeights((previous) => (previous[id] === height ? previous : { ...previous, [id]: height }));
        });
        observer.observe(element);
        observed.current.set(id, { element, observer });
      };
      callbacks.current.set(id, callback);
    }
    return callback;
  };
  return { refFor, heights };
}
