import { Check, ChevronDown, Shield, ShieldCheck } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { setApprovalMode, useApprovalMode, type ApprovalMode } from "./approval-mode";

const MODES: { mode: ApprovalMode; label: string; detail: string; icon: typeof Shield }[] = [
  { mode: "need_approval", label: "Need approval", detail: "Read-only queries ask before running.", icon: Shield },
  {
    mode: "always_allow_read_only",
    label: "Always allow read-only",
    detail: "Read-only queries run without asking. Writes still ask.",
    icon: ShieldCheck,
  },
];

/** A6c: the chat's approval mode, a shield and chevron in the composer toolbar. */
export function ApprovalModePicker({
  threadId,
  disabled,
  onOpenChange,
}: {
  threadId: string | null;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const mode = useApprovalMode(threadId);
  const current = MODES.find((item) => item.mode === mode) ?? MODES[0];
  const Icon = current.icon;
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        disabled={disabled}
        aria-label={`Approval mode: ${current.label}`}
        title={current.label}
        className="flex h-[26px] shrink-0 items-center gap-0.5 rounded-(--radius-nav) px-1.5 text-ink-secondary hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 data-[state=open]:bg-subtle max-sm:h-11 max-sm:px-3"
      >
        <Icon aria-hidden="true" className="size-3.5" />
        <ChevronDown aria-hidden="true" className="size-3 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" alignOffset={-112} sideOffset={6} collisionPadding={8} className="w-[298px] p-1">
        {MODES.map((item) => {
          const ItemIcon = item.icon;
          const selected = item.mode === mode;
          return (
            <DropdownMenuItem
              key={item.mode}
              onSelect={() => setApprovalMode(threadId, item.mode)}
              className="h-auto min-h-10 items-start gap-2.5 rounded-(--radius-nav) px-2.5 py-2"
            >
              <ItemIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-ink-secondary" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="type-body text-foreground">{item.label}</span>
                <span className="type-caption text-muted-foreground">{item.detail}</span>
              </span>
              <Check aria-hidden="true" className={cn("mt-0.5 size-3.5 shrink-0 text-lake", !selected && "invisible")} />
              {selected ? <span className="sr-only">Selected</span> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
