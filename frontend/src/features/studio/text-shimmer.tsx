import { cn } from "@/lib/utils";

/**
 * The label of a live "thinking" state. LakeSpace draws it as plain muted
 * text beside the spinner (RULES §10d), with no gradient or sheen.
 */
export function TextShimmer({
  children,
  className,
}: {
  children: string;
  className?: string;
}) {
  return (
    <span className={cn("inline-block type-body text-muted-foreground", className)}>
      {children}
    </span>
  );
}
