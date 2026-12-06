import type { ReactNode, RefObject } from "react";
import { ChevronRight, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { TILE, type TileTone } from "./capability-parts";

/**
 * mkit `sheet`: a bottom sheet with radius 20, a 20 px grabber row, a 44 px
 * header (title 16/22 medium, Close 44) and a body padded 4 12 with gap 4
 * (frames M3 and M4). The frames' 34 px bottom padding is the home
 * indicator, so the body ends at the safe-area inset.
 */
export function PhoneSheet({
  open,
  onOpenChange,
  title,
  description,
  children,
  className,
  initialFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** Read by screen readers; the frames draw no subtitle. */
  description: string;
  children: ReactNode;
  className?: string;
  /** What takes focus on open; by default the sheet itself, so no button wears a ring before it is used. */
  initialFocus?: RefObject<HTMLElement | null>;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        overlayClassName="bg-[var(--scrim-sheet)]"
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (initialFocus?.current ?? (event.currentTarget as HTMLElement | null))?.focus();
        }}
        className={cn(
          "max-h-[85vh] gap-0 rounded-t-[20px] border-0 p-0 shadow-[0_-4px_24px_rgb(24_24_27/0.16)] outline-none type-compact",
          className,
        )}
      >
        <div aria-hidden="true" className="flex h-5 shrink-0 items-center justify-center">
          <span className="h-[5px] w-9 rounded-full bg-[var(--border-strong)]" />
        </div>
        <div className="flex h-11 shrink-0 items-center ps-5 pe-2">
          <SheetTitle className="flex-1 text-[16px] leading-[22px] font-medium text-foreground">{title}</SheetTitle>
          <SheetDescription className="sr-only">{description}</SheetDescription>
          <Button type="button" variant="ghost" size="icon" className="size-11 rounded-[10px]" aria-label="Close" onClick={() => onOpenChange(false)}>
            <X aria-hidden="true" className="size-5 text-ink-secondary" />
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 pt-1 pb-[max(16px,env(safe-area-inset-bottom))]">
          {children}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/**
 * mkit `touchRow`: 56 px by default (60 in the attach sheet), padding 0 4,
 * gap 12, a 32 px icon tile, a 14/20 medium title over a 12/16 muted caption,
 * a 16 px chevron, and a border/subtle hairline under every row but the last.
 */
export function PhoneTouchRow({
  icon,
  tone,
  title,
  sub,
  onSelect,
  last,
  chevron = true,
  height = 56,
  disabled,
}: {
  icon: ReactNode;
  tone: TileTone;
  title: string;
  sub?: string | null;
  onSelect: () => void;
  last?: boolean;
  chevron?: boolean;
  height?: 56 | 60;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      className={cn(
        "flex w-full shrink-0 items-center gap-3 px-1 text-start hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset disabled:opacity-50",
        height === 60 ? "h-[60px]" : "h-14",
        !last && "border-b border-divider",
      )}
    >
      <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg [&_svg]:size-[18px]", TILE[tone])}>{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="truncate text-[14px] leading-5 font-medium text-foreground">{title}</span>
        {sub ? <span className="truncate text-[12px] leading-4 text-muted-foreground">{sub}</span> : null}
      </span>
      {chevron ? <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" /> : null}
    </button>
  );
}
