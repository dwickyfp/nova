import { useEffect, useRef } from "react";
import { Wordmark } from "@/assets/wordmark";

/** Shown for a moment after sign-in while the workspace opens. */
export function SignInSplash({ onReady }: { onReady: () => void }) {
  const statusRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    statusRef.current?.focus();
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const timer = window.setTimeout(
      onReady,
      reducedMotion.matches ? 200 : 1600,
    );
    return () => window.clearTimeout(timer);
  }, [onReady]);

  return (
    <div
      ref={statusRef}
      role="status"
      aria-label="Opening LakeSpace"
      tabIndex={-1}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center-safe gap-2 overflow-y-auto bg-background p-6 text-foreground outline-none"
    >
      <Wordmark />
      <p className="type-caption text-muted-foreground">
        Opening your workspace…
      </p>
    </div>
  );
}
