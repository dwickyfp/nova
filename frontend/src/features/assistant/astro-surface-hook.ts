import { createContext, useCallback, useContext, useEffect, useRef } from "react";
import type { AstroEventInput } from "./app-context";
import type { AttachContext } from "./query-attach";
import type { AstroSurfaceDefinition } from "./surface-registry";

export type AstroSurfaceServices = {
  register: (get: () => AstroSurfaceDefinition) => () => void;
  refresh: () => void;
  publish: (input: AstroEventInput) => void;
  ask: (prompt: string, attachment?: AttachContext) => Promise<void>;
};

export const AstroSurfaceContext = createContext<AstroSurfaceServices | null>(null);

/** A page owns its context and safe capabilities for its mounted lifetime. */
export function useAstroSurface(definition: AstroSurfaceDefinition): {
  publishEvent: (input: Omit<AstroEventInput, "surfaceId">) => void;
  askAstro: (prompt: string, attachment?: AttachContext) => Promise<void>;
  refreshContext: () => void;
} {
  const services = useContext(AstroSurfaceContext);
  const definitionRef = useRef(definition);
  definitionRef.current = definition;
  useEffect(() => services?.register(() => definitionRef.current), [
    services?.register,
    definition.id,
    definition.route,
  ]);
  // Context can read editor refs that change without a page navigation.
  useEffect(() => services?.refresh());
  const publishEvent = useCallback((input: Omit<AstroEventInput, "surfaceId">) => {
    services?.publish({ ...input, surfaceId: definitionRef.current.id });
    services?.refresh();
  }, [services]);
  const askAstro = useCallback((prompt: string, attachment?: AttachContext) =>
    services?.ask(prompt, attachment) ?? Promise.resolve(), [services]);
  const refreshContext = useCallback(() => services?.refresh(), [services]);
  return { publishEvent, askAstro, refreshContext };
}
