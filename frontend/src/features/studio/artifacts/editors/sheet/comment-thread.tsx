/**
 * An open comment thread on a cell (AR2 "Comment thread"): 236 wide, padding
 * 12, gap 8, radius 10, a border and the popover shadow. Replies go through
 * the shell as a change, so they are saved like any other edit.
 */
import { Check } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { Button } from "@/components/ui/button";
import { toneFor } from "@/features/native-dataviz/lake-kit";
import { cn } from "@/lib/utils";
import type { Person, ProposeResult } from "../../editor-contract";
import { AstroMark } from "../shared/collab";
import type { SheetComment } from "./model";

const TONE = {
  lake: "bg-tile-lake-bg text-tile-lake", green: "bg-tile-green-bg text-tile-green", amber: "bg-tile-amber-bg text-tile-amber",
  rose: "bg-tile-rose-bg text-tile-rose", slate: "bg-emphasis text-ink-secondary",
} as const;

export function PersonAvatar({ person, size = 20 }: { person: Person; size?: 20 | 24 }) {
  return (
    <span aria-hidden className={cn("inline-flex shrink-0 items-center justify-center rounded-full type-caption-medium", size === 20 ? "size-5" : "size-6", TONE[toneFor(person.principal)])}>
      {person.initials}
    </span>
  );
}

export function ago(iso: string, now = Date.now()) {
  const min = Math.round((now - Date.parse(iso)) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} h` : new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function Author({ author, meta, check }: { author: Person | "astro"; meta: string; check?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-1.5">
      {author === "astro" ? <AstroMark size={20} /> : <PersonAvatar person={author} />}
      <span className="type-caption-medium text-foreground">{author === "astro" ? "Astro" : author.display_name}</span>
      <span className={cn("type-caption text-muted-foreground", check && "min-w-0 flex-1 truncate")}>{meta}</span>
      {check}
    </div>
  );
}

export function CommentThread({ thread, readOnly, style, onResolve, onReply }: {
  thread: SheetComment; readOnly: boolean; style: CSSProperties;
  onResolve: () => void; onReply: (text: string) => Promise<ProposeResult>;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <section aria-label={`Comments on ${thread.cell}`} onPointerDown={(e) => e.stopPropagation()}
      className="absolute z-20 flex w-[236px] flex-col gap-2 rounded-(--radius-menu) border border-border bg-surface p-3 shadow-(--shadow-popover)" style={style}>
      <Author author={thread.author} meta={`on ${thread.cell} · ${ago(thread.created_at)}`}
        check={!readOnly && <Button type="button" variant="ghost" size="icon-sm" aria-label="Resolve" onClick={onResolve}><Check /></Button>} />
      <p className="type-body text-foreground">{thread.body}</p>
      {thread.replies.map((reply, i) => (
        <div key={i} className="flex flex-col gap-2">
          <Author author={reply.author} meta={ago(reply.created_at)} />
          <p className="type-body text-foreground">{reply.body}</p>
        </div>
      ))}
      {!readOnly && (
        <form onSubmit={async (e) => {
          e.preventDefault();
          if (!draft.trim() || busy) return;
          setBusy(true);
          const result = await onReply(draft.trim()).finally(() => setBusy(false));
          if (result.status === "applied") setDraft("");
        }}>
          <input aria-label="Reply" placeholder="Reply" value={draft} onChange={(e) => setDraft(e.target.value)} disabled={busy}
            className="h-7 w-full rounded-[7px] border border-border bg-surface px-2 type-body text-foreground outline-none placeholder:text-disabled focus-visible:border-lake" />
        </form>
      )}
    </section>
  );
}

/** "Add comment" from the right-click menu: a note on the selected range, saved as a change. */
export function NewComment({ range, style, onCancel, onSubmit }: {
  range: string; style: CSSProperties;
  onCancel: () => void; onSubmit: (text: string) => Promise<ProposeResult>;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <section aria-label={`Comment on ${range}`} onPointerDown={(e) => e.stopPropagation()}
      className="absolute z-20 flex w-[236px] flex-col gap-2 rounded-(--radius-menu) border border-border bg-surface p-3 shadow-(--shadow-popover)" style={style}>
      <p className="type-caption-medium text-foreground">Comment on {range}</p>
      <form className="flex flex-col gap-2" onSubmit={async (e) => {
        e.preventDefault();
        if (!draft.trim() || busy) return;
        setBusy(true);
        setFailed(false);
        const result = await onSubmit(draft.trim()).finally(() => setBusy(false));
        if (result.status !== "applied") setFailed(true);
      }}>
        <input autoFocus aria-label="Comment" placeholder="Add a comment" value={draft} disabled={busy}
          onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") onCancel(); }}
          className="h-7 w-full rounded-[7px] border border-border bg-surface px-2 type-body text-foreground outline-none placeholder:text-disabled focus-visible:border-lake" />
        {failed && <p role="alert" className="type-caption text-status-danger">The comment was not saved. Try again.</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
          <Button type="submit" size="sm" disabled={busy || !draft.trim()}>Comment</Button>
        </div>
      </form>
    </section>
  );
}
