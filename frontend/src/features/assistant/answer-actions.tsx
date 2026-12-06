import { useEffect, useRef, useState } from "react";
import { Check, Copy, RefreshCw, ThumbsDown, ThumbsUp } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { setMessageFeedback } from "./thread-client";

type Feedback = "like" | "dislike" | null;

/**
 * P8b: under a finished answer on a phone, four tap targets: Copy, Ask
 * again, Like and Dislike. Like and Dislike need the stored answer and its
 * thread; Ask again sends the question that produced the answer once more.
 */
export function AnswerActions({
  answer,
  threadId,
  messageId,
  feedback = null,
  question,
  onAsk,
}: {
  answer: string;
  threadId?: string | null;
  messageId: string;
  feedback?: Feedback;
  /** The person's question this answer replied to. */
  question?: string | null;
  onAsk?: (prompt: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [rating, setRating] = useState<Feedback>(feedback);
  const [saving, setSaving] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => setRating(feedback), [feedback]);

  // A live answer has a client id until the server stores it.
  const stored = Boolean(threadId) && !messageId.startsWith("assistant-");

  async function copy() {
    try {
      await navigator.clipboard.writeText(answer);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Could not copy the answer.");
    }
  }

  async function rate(next: Exclude<Feedback, null>) {
    if (!threadId || saving) return;
    const previous = rating;
    const wanted = previous === next ? null : next;
    setRating(wanted);
    setSaving(true);
    try {
      const saved = await setMessageFeedback(threadId, messageId, wanted);
      setRating(saved.feedback);
    } catch {
      setRating(previous);
      toast.error("Could not save your feedback. Try again.");
    } finally {
      setSaving(false);
    }
  }

  const actions = [
    { label: copied ? "Copied" : "Copy answer", Icon: copied ? Check : Copy, onClick: () => void copy(), disabled: !answer },
    ...(onAsk && question
      ? [{ label: "Ask again", Icon: RefreshCw, onClick: () => onAsk(question), disabled: false }]
      : []),
    { label: "Like answer", Icon: ThumbsUp, onClick: () => void rate("like"), disabled: !stored || saving, pressed: rating === "like" },
    { label: "Dislike answer", Icon: ThumbsDown, onClick: () => void rate("dislike"), disabled: !stored || saving, pressed: rating === "dislike" },
  ];

  return (
    <div role="group" aria-label="Answer actions" className="mt-3 flex items-center sm:hidden">
      {actions.map(({ label, Icon, onClick, disabled, pressed }) => (
        <Button
          key={label}
          type="button"
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-pressed={pressed}
          disabled={disabled}
          onClick={onClick}
          className={cn(
            "size-11 rounded-[10px] text-ink-secondary [&_svg]:!size-[18px]",
            pressed && (Icon === ThumbsUp ? "text-info-strong" : "text-status-danger"),
          )}
        >
          <Icon aria-hidden="true" />
        </Button>
      ))}
    </div>
  );
}
