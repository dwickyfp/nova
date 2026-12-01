import { useEffect } from "react";
import { Outlet } from "@tanstack/react-router";
import { getCookie } from "@/lib/cookies";
import { api } from "@/lib/api-client";
import { useAuthStore } from "@/stores/auth-store";
import { LayoutProvider } from "@/context/layout-provider";
import { SearchProvider } from "@/context/search-provider";
import {
  AssistantProvider,
  useAssistant,
} from "@/features/assistant/assistant-provider";
import { AssistantDock } from "@/features/assistant/assistant-dock";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { TopBar } from "@/components/layout/top-bar";
import { SkipToMain } from "@/components/skip-to-main";

type AuthenticatedLayoutProps = {
  children?: React.ReactNode;
};

/**
 * The row inside the content surface that holds the page plus the Astro panel.
 * The surface is viewport-bounded, so the page column is the scroller for
 * `layout=auto` pages; `layout=fixed` pages own their inner scroll area.
 */
function AssistantRow({ children }: { children: React.ReactNode }) {
  const { open } = useAssistant();
  return (
    <div
      data-assistant-open={open ? "true" : "false"}
      className="flex h-full min-h-0 w-full"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto has-data-[layout=fixed]:overflow-hidden">
        {children}
      </div>
      <AssistantDock />
    </div>
  );
}

export function AuthenticatedLayout({ children }: AuthenticatedLayoutProps) {
  const defaultOpen = getCookie("sidebar_state") !== "false";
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
        // A required password change gates every authenticated route. A reload
        // must not let the user skip it: drop the session and send them back to
        // sign-in, where the change flow runs.
        if (must_change_password) {
          useAuthStore.getState().auth.reset();
          window.location.href = "/sign-in";
          return;
        }
        setUser({ username, roles, activeRole: active_role ?? null, securityContextVersion: security_context_version });
      });
  }, [accessToken, setUser, user]);

  return (
    <SearchProvider>
      <LayoutProvider>
        <AssistantProvider>
          <SidebarProvider defaultOpen={defaultOpen}>
            <SkipToMain />
            <AppSidebar />
            {/* SPEC shell: the top bar sits on the canvas and every page
                renders on one white content surface below it. */}
            <SidebarInset className="@container/content h-svh min-w-0 overflow-hidden p-2">
              <TopBar />
              <div
                data-slot="content-surface"
                className="flex min-h-0 flex-1 overflow-hidden rounded-xl border border-shell bg-surface shadow-sm"
              >
                <AssistantRow>{children ?? <Outlet />}</AssistantRow>
              </div>
            </SidebarInset>
          </SidebarProvider>
        </AssistantProvider>
      </LayoutProvider>
    </SearchProvider>
  );
}
