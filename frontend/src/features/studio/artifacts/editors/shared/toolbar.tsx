/**
 * The editor toolbar every artifact kind uses (studio_art.mjs `toolbar`): 38 px
 * high, padding 0 10, gap 2, a bottom border, groups split by a 1 × 18 divider
 * with 4 px either side, 22 px ghost icon buttons and 26 px select chips.
 */
import { ChevronDown, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export function EditorToolbar({ children, right, className, label = "Editing tools" }: {
  children: ReactNode; right?: ReactNode; className?: string; label?: string;
}) {
  return (
    <div role="toolbar" aria-label={label}
      className={cn("flex h-[38px] shrink-0 items-center gap-0.5 border-b border-border px-2.5", className)}>
      {children}
      {right !== undefined && <><span className="min-w-0 flex-1" />{right}</>}
    </div>
  );
}

/** The divider between two groups: 4 px, a 1 × 18 rule, 4 px (plus the toolbar's 2 px gaps). */
export function ToolDivider() {
  return <span aria-hidden className="mx-1 h-[18px] w-px shrink-0 bg-border" />;
}

export function ToolButton({ icon: Icon, label, onClick, active, disabled, className, pressed }: {
  icon: LucideIcon; label: string; onClick?: () => void; active?: boolean; disabled?: boolean; className?: string; pressed?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} disabled={disabled}
          aria-pressed={pressed} className={cn(active && "bg-lake-subtle text-lake hover:bg-lake-subtle hover:text-lake", className)}>
          <Icon />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** A 26 px select chip: Caption value and an 11 px chevron, padding 0 6 0 8, gap 6, radius 6. */
export function ToolSelect<T extends string>({ label, value, options, onChange, disabled, className }: {
  label: string; value: T; options: { value: T; label: string }[]; onChange?: (value: T) => void; disabled?: boolean; className?: string;
}) {
  const current = options.find((option) => option.value === value)?.label ?? value;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled || !onChange}>
        <button type="button" aria-label={`${label}: ${current}`}
          className={cn("inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-[6px] border border-border pr-1.5 pl-2 type-caption text-foreground outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-100", className)}>
          {current}
          <ChevronDown aria-hidden className="size-[11px] text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange?.(next as T)}>
          {options.map((option) => <DropdownMenuRadioItem key={option.value} value={option.value}>{option.label}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
