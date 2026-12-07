import { useState } from "react";
import { Lock, UserCog } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";

export type AccessRefusal = {
  /** The refused table, ``database.table``. */
  object: string;
  /** The role the query ran as. */
  role?: string | null;
  /** The person's own other roles that can read the table, as the server checked them. */
  roles: string[];
};

/**
 * Frame L9 "Access denied": the active role could not read a table, so the
 * answer leaves it out. When another of the person's own roles can read it,
 * the card offers that switch, the way the role menu does: the server
 * activates the role (it refuses one no longer assigned) and LakeStudio
 * reloads under it, so the next question gets a new answer.
 */
export function AccessDeniedCard({ refusal }: { refusal: AccessRefusal }) {
  const [failed, setFailed] = useState(false);
  const [switching, setSwitching] = useState(false);
  const role = refusal.role || "Your role";
  const other = refusal.roles.find((name) => name !== refusal.role);

  const onSwitch = async () => {
    if (!other) return;
    setFailed(false);
    setSwitching(true);
    try {
      await api.post("/auth/switch-role", { role: other });
      window.location.reload();
    } catch {
      setFailed(true);
      setSwitching(false);
    }
  };

  return (
    <div
      data-testid="access-denied-card"
      className="lakespace-chat-item flex flex-col gap-2 rounded-xl border border-border bg-surface px-3.5 py-3"
    >
      <div className="flex min-h-[22px] items-center gap-2">
        <Lock aria-hidden="true" className="size-[15px] shrink-0 text-ink-secondary" />
        <p className="min-w-0 type-body-medium text-foreground">
          {role} can’t read {refusal.object}
        </p>
      </div>
      <p className="type-caption text-ink-secondary">
        The answer below leaves out that table.{" "}
        {other
          ? `${other} can read it. Ask your administrator for access, or switch to ${other}.`
          : "Ask your administrator for access to it."}
      </p>
      {other ? (
        <div className="flex min-h-7 flex-wrap items-center gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={switching} onClick={() => void onSwitch()}>
            <UserCog aria-hidden="true" />
            Switch to {other}
          </Button>
          <span className="flex-1" />
          <span role={failed ? "alert" : undefined} className="type-caption text-muted-foreground">
            {failed ? `${other} could not be activated. Try again from the role menu.` : "Switching role starts a new answer"}
          </span>
        </div>
      ) : null}
    </div>
  );
}
