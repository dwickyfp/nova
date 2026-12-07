import { Fragment, useState } from "react";
import { Check, ChevronDown, ChevronRight, Menu, Search } from "lucide-react";
import { useSearch } from "@/context/search-provider";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { StudioIdentity } from "@/features/agents/api";
import { tapIconClass } from "./studio-phone-shell";

const focusRing =
  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none";

/**
 * LakeStudio's top bar (SPEC "Top bar" in a LakeStudio screen): 44 high on the
 * canvas, padding 0 2 0 6, gap 6. The breadcrumb names the page or the open
 * chat; the page's own controls and the role switcher sit on the right.
 */
export function StudioTopBar({
  crumbs,
  children,
  identity,
  onIdentityChange,
  onOpenMenu,
  medium = false,
  heading,
  actionSlot,
}: {
  /** The last crumb is the current page or chat. */
  crumbs: string[];
  /** Page controls placed before the role switcher. */
  children?: React.ReactNode;
  identity: StudioIdentity | undefined;
  onIdentityChange: () => void;
  /** Opens the sidebar on a phone; omitted on wider screens. */
  onOpenMenu?: () => void;
  /**
   * Medium (640–1023 px, mkit `tablet`): 52 high, padding 0 4 0 8, gap 8. The
   * trail is a muted caption over the page title in Title/Section; the page's
   * actions, then a 44 px Search. The role lives in the account menu on the rail.
   */
  medium?: boolean;
  /** A page's own two-line heading for Medium, in place of the trail. */
  heading?: React.ReactNode;
  /** Medium only: the id of an empty slot before Search that a page fills with its actions (M15). */
  actionSlot?: string;
}) {
  if (medium) {
    const trail = crumbs.slice(0, -1);
    return (
      <header data-slot="studio-top-bar" className="flex h-[52px] shrink-0 items-center gap-2 ps-2 pe-1">
        {heading ?? (
          <div className="flex min-w-0 flex-1 flex-col justify-center">
            {trail.length ? <p className="truncate type-caption text-muted-foreground">{trail.join(" › ")}</p> : null}
            <h1 className="truncate type-title-section text-foreground">{crumbs[crumbs.length - 1]}</h1>
          </div>
        )}
        {children}
        {actionSlot ? <span id={actionSlot} className="contents" /> : null}
        <StudioSearchButton />
      </header>
    );
  }
  return (
    <header className="flex h-11 shrink-0 items-center gap-1.5 ps-1.5 pe-0.5">
      {onOpenMenu ? (
        <Button variant="ghost" size="icon" onClick={onOpenMenu} aria-label="Expand sidebar" className="size-11">
          <Menu aria-hidden="true" />
        </Button>
      ) : null}
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center">
        <ol className="flex min-w-0 items-center gap-1.5">
          {crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            return (
              <Fragment key={`${crumb}-${index}`}>
                {index > 0 ? (
                  <ChevronRight aria-hidden="true" className="size-[11px] shrink-0 text-muted-foreground rtl:rotate-180" />
                ) : null}
                <li
                  aria-current={last ? "page" : undefined}
                  className={cn(
                    "truncate",
                    last ? "type-body-medium text-foreground" : "type-body text-muted-foreground max-sm:hidden",
                  )}
                >
                  {crumb}
                </li>
              </Fragment>
            );
          })}
        </ol>
      </nav>
      {children}
      <StudioRoleSwitcher identity={identity} onIdentityChange={onIdentityChange} />
    </header>
  );
}

/**
 * SPEC "Role switcher": a white pill with a green dot, the role and a chevron.
 * Studio reads its identity from its own settings endpoint, so the list comes
 * from there and a switch reloads Studio under the new role.
 */
function StudioRoleSwitcher({
  identity,
  onIdentityChange,
}: {
  identity: StudioIdentity | undefined;
  onIdentityChange: () => void;
}) {
  const [query, setQuery] = useState("");
  const role = identity?.active_role ?? "No role";
  const roles = (identity?.roles ?? []).filter((item) =>
    item.toLowerCase().includes(query.toLowerCase()),
  );
  const switchRole = async (next: string) => {
    if (!identity || next === identity.active_role) return;
    await api.post("/auth/switch-role", { role: next });
    onIdentityChange();
    window.location.reload();
  };
  return (
    <DropdownMenu onOpenChange={(open) => { if (!open) setQuery(""); }}>
      <DropdownMenuTrigger
        aria-label={`Active role ${role}. Switch role`}
        className={cn(
          "flex h-[26px] min-w-0 shrink-0 items-center gap-[5px] rounded-(--radius-nav) border border-shell bg-surface ps-2 pe-1.5 transition-colors hover:bg-subtle",
          focusRing,
        )}
      >
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-status-success" />
        <span className="max-w-40 truncate type-caption text-ink-secondary">{role}</span>
        <ChevronDown aria-hidden="true" className="size-[11px] shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="w-[218px]">
        <div className="p-0.5">
          <label className="flex h-7 items-center gap-1.5 rounded-md border border-input bg-surface px-2 focus-within:border-lake">
            <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              aria-label="Find a role"
              placeholder="Find a role"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => event.stopPropagation()}
              className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
            />
          </label>
        </div>
        <DropdownMenuLabel>Your roles</DropdownMenuLabel>
        <div className="max-h-[204px] overflow-y-auto">
          {roles.length === 0 ? (
            <p className="flex h-7 items-center px-2 type-body text-muted-foreground">No roles found</p>
          ) : (
            roles.map((item) => {
              const active = item === identity?.active_role;
              return (
                <DropdownMenuItem
                  key={item}
                  title={item}
                  aria-current={active ? "true" : undefined}
                  className={active ? "bg-selected focus:bg-selected" : undefined}
                  onSelect={() => void switchRole(item)}
                >
                  <span className="min-w-0 flex-1 truncate">{item}</span>
                  {active ? <Check aria-hidden="true" className="text-lake" /> : null}
                </DropdownMenuItem>
              );
            })
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** mkit `tapIcon` Search: opens the LakeSpace command menu. */
function StudioSearchButton() {
  const { setOpen } = useSearch();
  return (
    <button type="button" aria-label="Search" onClick={() => setOpen(true)} className={tapIconClass}>
      <Search aria-hidden="true" />
    </button>
  );
}
