import { useEffect } from "react";
import { api } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";

/**
 * Loads the signed-in user (`/auth/me`) into the auth store after a reload.
 * The console layout and the standalone Studio both need it: without it,
 * anything that reads the user (who "you" are, identity-keyed caches) sees
 * nobody until the next sign-in. A required password change drops the
 * session and returns to sign-in, where the change flow runs.
 */
export function useSignedInUser() {
  const accessToken = useAuthStore((state) => state.auth.accessToken);
  const user = useAuthStore((state) => state.auth.user);
  const setUser = useAuthStore((state) => state.auth.setUser);

  useEffect(() => {
    if (!accessToken || user) return;

    void api
      .get<{
        username: string;
        roles: string[];
        active_role?: string | null;
        security_context_version?: number;
        must_change_password?: boolean;
      }>("/auth/me")
      .then(({ username, roles, active_role, must_change_password, security_context_version }) => {
        if (must_change_password) {
          useAuthStore.getState().auth.reset();
          window.location.href = "/sign-in";
          return;
        }
        setUser({ username, roles, activeRole: active_role ?? null, securityContextVersion: security_context_version });
      });
  }, [accessToken, setUser, user]);
}
