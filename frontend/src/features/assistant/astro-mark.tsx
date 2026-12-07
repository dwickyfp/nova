import { Sparkle } from "lucide-react";
import { cn } from "@/lib/utils";

const SIZES = {
  // Panel header (RULES §10d): 24 px lake tile, radius 7, 13 px sparkle.
  sm: "size-6 rounded-(--radius-nav) [&>svg]:size-[13px]",
  // Welcome: 36 px lake tile, radius 10, 18 px sparkle.
  lg: "size-9 rounded-lg [&>svg]:size-[18px]",
} as const;

/** The Astro mark: a white sparkle on a lake tile. */
export function AstroMark({
  size = "sm",
  className,
}: {
  size?: keyof typeof SIZES;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-slot="astro-mark"
      className={cn(
        "grid shrink-0 place-items-center bg-lake text-primary-foreground",
        SIZES[size],
        className,
      )}
    >
      <Sparkle strokeWidth={1.75} />
    </span>
  );
}
