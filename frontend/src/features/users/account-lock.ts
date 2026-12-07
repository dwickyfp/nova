import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api-client";

export const LOCK_CUTOVER_NOTE = "Account locking becomes available at the W5 authentication cutover.";

export type LockableUser = {
  username: string;
  is_protected: boolean;
  locked?: boolean | null;
  lock_revision?: number | null;
};

export function useAccountLock(refresh: () => void) {
  return useMutation({
    mutationFn: async (user: LockableUser) => {
      if (user.is_protected || user.lock_revision == null) throw new Error("Account locking is unavailable");
      await api.put(`/users/${encodeURIComponent(user.username)}/account-lock`, {
        locked: !user.locked, expected_revision: user.lock_revision,
      });
    },
    onSuccess: (_, user) => {
      toast.success(user.locked ? "Account unlocked" : "Account locked");
      refresh();
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "Account lock update failed"),
  });
}
