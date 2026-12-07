import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Activity } from "./icons";
import { profileRows, type QueryStatistics } from "./query-progress";

/**
 * Open query profile (frame 02n): the engine's record of the run, as
 * `DESCRIBE QUERY` returns it. Engines that keep no record leave it empty.
 */
export function QueryProfileDialog({
  open,
  onOpenChange,
  queryId,
  statistics,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  queryId: string | null;
  statistics: QueryStatistics | null | undefined;
}) {
  const rows = profileRows(statistics);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>Query profile</DialogTitle>
          <DialogDescription>{queryId ? `What the engine recorded for ${queryId}.` : "What the engine recorded for this run."}</DialogDescription>
        </DialogHeader>
        {rows.length ? (
          <dl className="flex flex-col">
            {rows.map(([label, value]) => (
              <div key={label} className="flex h-8 items-center gap-3 border-b border-divider last:border-b-0">
                <dt className="w-32 shrink-0 type-body text-muted-foreground">{label}</dt>
                <dd className="min-w-0 flex-1 truncate type-body text-foreground tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <div data-slot="empty-state" className="flex flex-col items-center justify-center gap-2.5 px-4 py-6 text-center">
            <span aria-hidden className="flex size-9 items-center justify-center rounded-lg bg-muted text-ink-secondary">
              <Activity className="size-[18px]" />
            </span>
            <div className="flex max-w-[280px] flex-col items-center gap-0.5">
              <p className="type-title-section text-foreground">No profile for this run</p>
              <p className="max-w-[260px] type-caption text-muted-foreground">
                Only queries the LakeSpace engine runs keep a profile of rows scanned, data read and memory.
              </p>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
