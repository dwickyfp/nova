import { useRef, useState } from "react";
import {
  ArrowDown,
  Bookmark,
  Check,
  ChevronDown,
  LogOut,
  Monitor,
  Moon,
  Search,
  Sun,
  UserCog,
} from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useTheme } from "@/context/theme-provider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SignOutDialog } from "@/components/sign-out-dialog";
import { UserAvatar } from "@/components/layout/nav-user";
import type { StudioIdentity } from "@/features/agents/api";
import { useMemorySummary } from "./capabilities-api";

const focusRing =
  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none";

const THEME_LABEL = { light: "Light", dark: "Dark", system: "System" } as const;
/** The role submenu shows about six roles, then scrolls (RULES §10b). */
const VISIBLE_ROLES = 6;

/**
 * LakeStudio's account card and menu (frame L11), pinned to the bottom of its
 * sidebar. The menu shows the active role as one row whose submenu searches and
 * switches roles, then Appearance, Memory and Sign out.
 *
 * It is fed by Studio's identity endpoint rather than the global store: Studio
 * runs outside the authenticated layout, so the store is not populated on this
 * route. Switching a role is a session operation, exactly as it is in the
 * console, and the caller reloads Studio's identity afterwards.
 */
export function StudioAccountMenu({
  identity,
  displayName,
  onIdentityChange,
  collapsed = false,
  onOpenMemory,
}: {
  identity: StudioIdentity | undefined;
  /** The preferred name; falls back to the username. */
  displayName?: string | null;
  onIdentityChange: () => void;
  /** Icon-only mode, for the collapsed rail. */
  collapsed?: boolean;
  /** Opens Capabilities › Memory. Omit to hide the shortcut. */
  onOpenMemory?: () => void;
}) {
  const [signOutOpen, setSignOutOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [roleSearch, setRoleSearch] = useState("");
  const { theme, setTheme } = useTheme();
  const memory = useMemorySummary(Boolean(onOpenMemory) && Boolean(identity));

  const username = identity?.username ?? "Loading account";
  const name = displayName || username;
  const activeRole = identity?.active_role ?? "No role";
  const defaultRole = (identity as (StudioIdentity & { default_role?: string | null }) | undefined)?.default_role;
  const availableRoles = identity?.roles ?? [];
  const filteredRoles = availableRoles.filter((r) =>
    r.toLowerCase().includes(roleSearch.toLowerCase()),
  );

  async function handleSwitchRole(role: string) {
    if (!identity || role === activeRole) return;
    await api.post("/auth/switch-role", { role });
    onIdentityChange();
    window.location.reload();
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {collapsed ? (
            <button
              ref={triggerRef}
              type="button"
              aria-label={`${name}, role ${activeRole}`}
              className={cn("flex size-8 items-center justify-center rounded-(--radius-nav)", focusRing)}
            >
              {/* The tablet rail ends on a 32 px avatar (M9, M15). */}
              <UserAvatar name={name} className="max-lg:size-8" />
            </button>
          ) : (
            <button
              ref={triggerRef}
              type="button"
              aria-label={`${name}, role ${activeRole}`}
              className={cn(
                "flex h-[38px] w-full min-w-0 items-center gap-2 rounded-[9px] border border-shell px-2 text-start transition-colors hover:bg-emphasis data-[state=open]:bg-surface",
                focusRing,
              )}
            >
              <UserAvatar name={name} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate type-body-medium text-foreground">{name}</span>
                <span className="truncate type-caption text-muted-foreground">{activeRole}</span>
              </span>
              <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
            </button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          className="w-[260px]"
          side={collapsed ? "right" : "top"}
          align="start"
          sideOffset={4}
        >
          <DropdownMenuLabel className="-mx-1 -mt-1 mb-1 flex h-11 items-center gap-2 border-b border-border px-3">
            <UserAvatar name={name} />
            <span className="flex min-w-0 flex-col">
              <span className="truncate type-body-medium text-foreground">{name}</span>
              <span className="truncate type-caption text-muted-foreground">Signed in as {username}</span>
            </span>
          </DropdownMenuLabel>

          <DropdownMenuSub onOpenChange={(open) => { if (!open) setRoleSearch(""); }}>
            {/* 28 like Appearance, Memory and Sign out under it (the frame draws 32). */}
            <DropdownMenuSubTrigger className="h-7" title={activeRole}>
              <UserCog />
              <span className="min-w-0 flex-1">Role</span>
              <span className="max-w-28 truncate type-caption-medium text-ink-secondary">{activeRole}</span>
            </DropdownMenuSubTrigger>
            {/* L11: the submenu sits 4 px outside the menu's edge; the trigger is
                inset by the menu's 4 px padding and 1 px border. */}
            <DropdownMenuSubContent className="w-[236px]" sideOffset={9} collisionPadding={20}>
              <label className="-mx-1 -mt-1 mb-1 flex h-[30px] items-center gap-1.5 border-b border-border px-3">
                <Search aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" />
                <input
                  aria-label="Search roles"
                  placeholder="Search roles..."
                  value={roleSearch}
                  onChange={(event) => setRoleSearch(event.target.value)}
                  // Typing must not move focus to a matching item.
                  onKeyDown={(event) => event.stopPropagation()}
                  className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
                />
              </label>
              {filteredRoles.length === 0 ? (
                <p className="flex h-7 items-center px-2 type-body text-muted-foreground">
                  No roles found
                </p>
              ) : (
                <div className="max-h-[174px] overflow-y-auto">
                  {filteredRoles.map((role) => (
                    <DropdownMenuItem
                      key={role}
                      title={role}
                      aria-current={role === activeRole ? "true" : undefined}
                      onSelect={() => void handleSwitchRole(role)}
                    >
                      <span className="min-w-0 flex-1 truncate">{role}</span>
                      {role === defaultRole ? (
                        <span className="type-caption text-muted-foreground">Default</span>
                      ) : null}
                      {role === activeRole ? <Check aria-hidden="true" className="text-lake" /> : null}
                    </DropdownMenuItem>
                  ))}
                </div>
              )}
              {filteredRoles.length > VISIBLE_ROLES ? (
                <p className="-mx-1 -mb-1 mt-1 flex h-7 items-center gap-1.5 border-t border-divider px-3 type-caption text-muted-foreground">
                  <ArrowDown aria-hidden="true" className="size-3 shrink-0" />
                  {filteredRoles.length - VISIBLE_ROLES} more roles · scroll or search
                </p>
              ) : null}
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              {theme === "dark" ? <Moon /> : theme === "light" ? <Sun /> : <Monitor />}
              <span className="flex-1">Appearance</span>
              <span className="type-caption text-muted-foreground">{THEME_LABEL[theme]}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-36" sideOffset={9}>
              {(["light", "dark", "system"] as const).map((t) => (
                <DropdownMenuItem key={t} onSelect={() => setTheme(t)}>
                  {t === "light" && <Sun />}
                  {t === "dark" && <Moon />}
                  {t === "system" && <Monitor />}
                  <span className="flex-1">{THEME_LABEL[t]}</span>
                  {theme === t && <Check className="text-lake" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {onOpenMemory ? (
            <DropdownMenuItem onSelect={onOpenMemory}>
              <Bookmark />
              <span className="flex-1">Memory</span>
              {memory.data ? (
                <span className="type-caption text-muted-foreground tabular-nums">{memory.data.count} saved</span>
              ) : null}
            </DropdownMenuItem>
          ) : null}

          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setSignOutOpen(true)}>
            <LogOut />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <SignOutDialog open={signOutOpen} onOpenChange={setSignOutOpen} />
    </>
  );
}
