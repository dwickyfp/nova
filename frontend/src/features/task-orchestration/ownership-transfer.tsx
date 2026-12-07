import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogHeader,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";
import type { GraphSummary } from "./api";

type Transfer = {
  id: string;
  graph_id: string;
  target_role: string;
  source_role: string;
  state: string;
};
type Review = Transfer & {
  tasks: { name: string; handler: string; definition: string }[];
};
export const taskAdmins = ["ACCOUNTADMIN", "user_admin", "security_admin"];

export function OwnershipTransfers({
  graphs,
  close,
}: {
  graphs: GraphSummary[];
  close: () => void;
}) {
  const user = useAuthStore((s) => s.auth.user);
  const epoch = useAuthStore((s) => s.securityEpoch);
  const client = useQueryClient();
  const [target, setTarget] = useState("");
  const [review, setReview] = useState<Transfer | null>(null);
  const [sent, setSent] = useState<string[]>([]);
  const [error, setError] = useState("");
  const root = "/task-orchestration/ownership-transfers";
  const pending = useQuery({
    queryKey: ["task-orchestration", "transfers", epoch],
    queryFn: ({ signal }) =>
      api.request<Transfer[]>(root, { signal, securityEpoch: epoch }),
    enabled: !!user,
  });
  const details = useQuery({
    queryKey: ["task-orchestration", "transfer", review?.id, epoch],
    queryFn: ({ signal }) =>
      api.request<Review>(root + "/" + review!.id, {
        signal,
        securityEpoch: epoch,
      }),
    enabled: !!review,
  });
  const mutation = useMutation({
    mutationFn: async (action: "start" | "accept" | "cancel") => {
      setError("");
      if (action === "start") {
        for (const graph of graphs.filter((g) => !sent.includes(g.graph_id))) {
          await api.request(
            "/task-orchestration/graphs/" +
              encodeURIComponent(graph.graph_id) +
              "/ownership-transfers",
            {
              method: "POST",
              securityEpoch: epoch,
              body: JSON.stringify({ target_role: target }),
            },
          );
          setSent((ids) => [...ids, graph.graph_id]);
        }
      } else if (review)
        await api.request(root + "/" + review.id + "/" + action, {
          method: "POST",
          securityEpoch: epoch,
        });
    },
    onError: (err: Error) => setError(err.message),
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ["task-orchestration"] });
    },
    onSuccess: () => {
      setReview(null);
      setTarget("");
      setSent([]);
      close();
    },
  });
  const admin = taskAdmins.includes(user?.activeRole ?? "");
  const start = graphs.length > 0;
  function dismiss() {
    if (mutation.isPending) return;
    setReview(null);
    setSent([]);
    setTarget("");
    setError("");
    close();
  }
  return (
    <>
      {!!pending.data?.length && (
        <section
          aria-label="Pending ownership transfers"
          className="rounded-lg border p-3"
        >
          <h2 className="mb-2 font-medium">Pending ownership transfers</h2>
          {pending.data.map((t) => (
            <Button
              key={t.id}
              variant="ghost"
              onClick={() => {
                setReview(t);
                setError("");
              }}
            >
              Review {t.graph_id} · {t.source_role} → {t.target_role}
            </Button>
          ))}
        </section>
      )}
      {(start || review) && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) dismiss();
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {start ? "Change owner" : "Review ownership transfer"}
              </DialogTitle>
              <DialogDescription>
                {start
                  ? "Starting a transfer suspends the graph. The target role must accept it before it can resume scheduling."
                  : "Review the task definitions before accepting. The graph stays suspended until its new owner resumes it."}
              </DialogDescription>
            </DialogHeader>
            {start ? (
              <>
                <ul>
                  {graphs.map((g) => (
                    <li key={g.graph_id}>
                      {g.root_task ?? g.graph_id} ·{" "}
                      {sent.includes(g.graph_id)
                        ? "Transfer started"
                        : g.owner_role}
                    </li>
                  ))}
                </ul>
                <label>
                  Target role
                  <Input
                    value={target}
                    onChange={(e) => setTarget(e.target.value)}
                    disabled={mutation.isPending || sent.length > 0}
                  />
                </label>
              </>
            ) : (
              <>
                <p>
                  {review?.graph_id} · {review?.source_role} →{" "}
                  {review?.target_role}
                </p>
                {details.isPending ? (
                  <p>Loading task definitions…</p>
                ) : details.error ? (
                  <p role="alert">{details.error.message}</p>
                ) : (
                  <div className="max-h-80 overflow-auto">
                    {details.data?.tasks.map((t) => (
                      <div key={t.name}>
                        <strong>{t.name}</strong>
                        <pre className="whitespace-pre-wrap">
                          {t.definition}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <DialogFooter>
              <Button
                variant="ghost"
                disabled={mutation.isPending}
                onClick={dismiss}
              >
                Close
              </Button>
              {start ? (
                <Button
                  disabled={
                    mutation.isPending ||
                    !admin ||
                    !target.trim() ||
                    graphs.some((g) => g.owner_role === target)
                  }
                  onClick={() => mutation.mutate("start")}
                >
                  Suspend and start transfer
                </Button>
              ) : (
                <>
                  {admin && (
                    <Button
                      variant="outline"
                      disabled={mutation.isPending}
                      onClick={() => mutation.mutate("cancel")}
                    >
                      Cancel transfer
                    </Button>
                  )}
                  {user?.activeRole === review?.target_role && (
                    <Button
                      disabled={mutation.isPending || !details.data}
                      onClick={() => mutation.mutate("accept")}
                    >
                      Accept ownership
                    </Button>
                  )}
                </>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
