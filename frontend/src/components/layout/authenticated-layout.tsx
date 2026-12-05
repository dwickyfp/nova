import { useEffect, useState } from "react";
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
import { useMediaQuery } from "@/hooks/use-mobile";
import { BottomTabBar } from "@/components/layout/bottom-tab-bar";

/** RULES §5b: Wide (>= 1280) keeps the full sidebar; Medium is 640 to 1023. */
const WIDE_QUERY = "(min-width: 1280px)";
const MEDIUM_QUERY = "(min-width: 640px) and (max-width: 1023px)";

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
  const [userOpen, setUserOpen] = useState(
    () => getCookie("sidebar_state") !== "false",
  );
  // Expanded and Medium show the rail; only Wide shows the full sidebar. The
  // person's own choice is kept for when the window is wide again.
  const wide = useMediaQuery(WIDE_QUERY);
  const medium = useMediaQuery(MEDIUM_QUERY);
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
          <SidebarProvider
            open={wide ? userOpen : false}
            onOpenChange={setUserOpen}
            // Medium: a 76 px rail with labels, flush with the screen edge (T3).
            style={
              medium
                ? ({ "--sidebar-width-icon": "76px" } as React.CSSProperties)
                : undefined
            }
            // The shared sidebar shows from 768; the rail starts at 640.
            className="sm:[&>[data-slot=sidebar]]:block sm:[&_[data-slot=sidebar-container]]:flex"
          >
            <SkipToMain />
            <AppSidebar />
            {/* SPEC shell: the top bar sits on the canvas and every page
                renders on one white content surface below it. On Compact
                (RULES §5b, P1 to P12) the page is full-bleed white above the
                56 px tab bar. */}
            <SidebarInset className="@container/content h-svh min-w-0 overflow-hidden p-2 max-sm:bg-surface max-sm:p-0 max-sm:pb-[calc(56px+env(safe-area-inset-bottom))]">
              <TopBar />
              <div
                data-slot="content-surface"
                className="flex min-h-0 flex-1 overflow-hidden rounded-xl border border-shell bg-surface shadow-sm max-sm:rounded-none max-sm:border-0 max-sm:shadow-none"
              >
                <AssistantRow>{children ?? <Outlet />}</AssistantRow>
              </div>
            </SidebarInset>
            <BottomTabBar />
          </SidebarProvider>
        </AssistantProvider>
      </LayoutProvider>
    </SearchProvider>
  );
}
