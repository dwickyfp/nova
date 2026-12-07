import { forwardRef, type SVGProps } from "react";
import { cn } from "@/lib/utils";
import { DESIGN_ICON_PATHS, type DesignIconName } from "./design-icon-paths";

export type { DesignIconName };

export type GlyphProps = Omit<SVGProps<SVGSVGElement>, "ref"> & {
  size?: number | string;
  /** Accepted for lucide compatibility; the design stroke is always absolute. */
  absoluteStrokeWidth?: boolean;
};

export type DesignIconProps = GlyphProps & { name: DesignIconName };

/**
 * A LakeSpace glyph as the design file draws it. The design keeps a 1.33 px
 * stroke at every icon size (13, 14, 16 or 20 px), so the stroke does not scale
 * with the icon the way a lucide icon's does.
 */
export const DesignIcon = forwardRef<SVGSVGElement, DesignIconProps>(function DesignIcon(
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  { name, size = 16, className, absoluteStrokeWidth, ...rest },
  ref,
) {
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.33}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-design-icon={name}
      className={cn("lucide shrink-0", className)}
      {...rest}
    >
      {DESIGN_ICON_PATHS[name].map((d) => (
        <path key={d} d={d} vectorEffect="non-scaling-stroke" />
      ))}
    </svg>
  );
});
