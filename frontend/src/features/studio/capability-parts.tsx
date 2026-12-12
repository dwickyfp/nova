import type { ReactNode } from "react";
import { MoreHorizontal, Search, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** Pieces the Capabilities pages share (frames C1–C4). */

export const TILE = {
  lake: "bg-tile-lake-bg text-tile-lake",
  teal: "bg-tile-teal-bg text-tile-teal",
  green: "bg-tile-green-bg text-tile-green",
  rose: "bg-tile-rose-bg text-tile-rose",
  slate: "bg-tile-slate-bg text-tile-slate",
} as const;

export type TileTone = keyof typeof TILE;

/** SPEC "Icon tile", Size=28: radius 8, a 16 px icon on the tone's tint. */
export function IconTile({ tone, children }: { tone: TileTone; children: ReactNode }) {
  return (
    <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-md [&>svg]:size-4", TILE[tone])}>
      {children}
    </span>
  );
}

/** SPEC "Chip": 20 high, radius 6, padding 0 8 0 6, gap 5, a muted key and a primary value. */
export function Chip({ label, value }: { label: string; value: string }) {
  return (
    <span className="inline-flex h-5 shrink-0 items-center gap-[5px] rounded-sm border border-border bg-surface ps-1.5 pe-2 type-caption">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-foreground">{value}</span>
    </span>
  );
}

/** SPEC "Input": 26 high, a 13 px search icon, 220 wide in a toolbar. */
export function SearchField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="relative w-full sm:w-[220px]">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-muted-foreground"
      />
      <Input
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        // SPEC "Search field": radius 7 on the shell border, like Artifacts, My files and Dashboards.
        className="h-[26px] rounded-(--radius-nav) border-shell ps-[27px]"
      />
    </div>
  );
}

/** A 20 px note row: a 13 px icon and a muted Caption. */
export function Note({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <p className="flex h-5 shrink-0 items-center gap-1.5 type-caption text-muted-foreground [&>svg]:size-[13px] [&>svg]:shrink-0">
      {icon}
      <span>{children}</span>
    </p>
  );
}

/**
 * The ghost 22 px row menu button and its 170 px menu. The open trigger keeps
 * the focus ring, as the kit draws it. `offset` places the menu where a frame
 * draws it (C4 drops it below the row, clear of the trigger).
 */
export function RowMenu({
  label,
  children,
  offset,
}: {
  label: string;
  children: ReactNode;
  offset?: { side: number; align: number };
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          className="text-ink-secondary data-[state=open]:ring-2 data-[state=open]:ring-ring"
        >
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={offset?.side}
        alignOffset={offset?.align}
        className="w-[170px]"
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** RULES §9 empty state: icon tile, Title/Section, Caption. */
export function EmptyState({
  icon,
  title,
  description,
}: {
  icon: ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-border px-6 py-10 text-center">
      <IconTile tone="slate">{icon}</IconTile>
      <h3 className="type-title-section text-foreground">{title}</h3>
      <p className="max-w-sm type-caption text-muted-foreground">{description}</p>
    </div>
  );
}

export function LoadError({ label, retry }: { label: string; retry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-status-danger/30 bg-status-danger-bg px-3 py-2">
      <p className="type-body text-status-danger">{label}</p>
      <Button variant="outline" size="sm" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

/**
 * `K.dialog` with a rose trash tile (C1b, C4b): top-anchored at `top` on wide
 * screens, header 16 12 14 20 with the 28 px tile, a 52 px footer.
 */
export function DangerDialog({
  open,
  onOpenChange,
  title,
  description,
  confirm,
  busyLabel,
  busy,
  error,
  onConfirm,
  width,
  top,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirm: string;
  busyLabel: string;
  busy: boolean;
  error?: string | null;
  onConfirm: () => void;
  width: 460 | 480;
  top: 250 | 260;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={false}
        onOpenAutoFocus={focusDialog}
        className={cn(
          "gap-0 p-0 outline-none",
          width === 460 ? "sm:max-w-[460px]" : "sm:max-w-[480px]",
          top === 250 ? "sm:top-[250px]" : "sm:top-[260px]",
        )}
      >
        <DialogHeader className="mx-0 flex-row items-center gap-2.5 pt-4 pr-3 pb-3.5 pl-5">
          <IconTile tone="rose">
            <Trash2 aria-hidden="true" />
          </IconTile>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="type-caption text-muted-foreground">{description}</DialogDescription>
          </div>
          <HeaderClose disabled={busy} />
        </DialogHeader>
        <div className="px-5 pt-1 pb-3.5">
          {error ? (
            <p role="alert" className="type-body text-destructive">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter className="mx-0 h-[52px] flex-row items-center justify-end gap-2 border-t border-border py-0 pr-4 pl-5">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={onConfirm}>
            {busy ? busyLabel : confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Kit `dialog` header close: a ghost sm icon button that sits in the header row,
 * centred on it, rather than pinned to the dialog corner.
 */
export function HeaderClose({ disabled }: { disabled?: boolean }) {
  return (
    <DialogClose asChild>
      <Button variant="ghost" size="icon-sm" disabled={disabled} className="shrink-0 text-ink-secondary">
        <X aria-hidden="true" />
        <span className="sr-only">Close</span>
      </Button>
    </DialogClose>
  );
}

/** Open focus on the dialog itself so no control shows a focus ring until the keyboard moves. */
export function focusDialog(event: Event) {
  event.preventDefault();
  (event.currentTarget as HTMLElement | null)?.focus();
}
