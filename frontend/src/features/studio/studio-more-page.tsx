import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Blocks, Brain, Check, ChevronRight, LibraryBig, LogOut, Monitor, Moon, Shield, Sun } from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { useTheme } from "@/context/theme-provider";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { SignOutDialog } from "@/components/sign-out-dialog";
import { UserAvatar, useAccountName } from "@/components/layout/nav-user";
import { PhoneRoleSheet } from "@/components/layout/phone-role-sheet";
import { studioArtifactsApi } from "./artifacts/api";
import type { ArtifactKind } from "./artifacts/editor-contract";
import { compactCount, useMemorySummary } from "./capabilities-api";
import { PhoneRootBar } from "./studio-phone-shell";
import type { StudioIdentity } from "@/features/agents/api";
import type { StudioView } from "./studio-sidebar";

const focusRing = "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none";
const PLURAL: Record<ArtifactKind, string> = {
  sheet: "sheets",
  slides: "slides",
  doc: "docs",
  canvas: "canvases",
  whiteboard: "whiteboards",
  chart: "charts",
};
const THEMES = [
  ["light", "Light", Sun],
  ["dark", "Dark", Moon],
  ["system", "System", Monitor],
] as const;

/** "24 sheets, slides and docs": the count and the kinds present, in the gallery's order. */
export function artifactSummary(kinds: ArtifactKind[]): string {
  if (kinds.length === 0) return "None yet";
  const present = (Object.keys(PLURAL) as ArtifactKind[]).filter((kind) => kinds.includes(kind)).map((kind) => PLURAL[kind]);
  const list = present.length > 1 ? `${present.slice(0, -1).join(", ")} and ${present[present.length - 1]}` : present[0];
  return `${kinds.length} ${list}`;
}

function Tile({ icon: Icon, tone }: { icon: React.ElementType; tone: "lake" | "slate" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-lg [&_svg]:size-4",
        tone === "lake" ? "bg-tile-lake-bg text-lake" : "bg-tile-slate-bg text-tile-slate",
      )}
    >
      <Icon />
    </span>
  );
}

/** mkit `touchRow`: 56 high, padding 0 4, gap 12, a 32 px tile, a subtle hairline. */
function Row({
  icon,
  tone,
  title,
  sub,
  right,
  chevron = true,
  onClick,
  href,
  label,
}: {
  icon: React.ElementType;
  tone: "lake" | "slate";
  title: string;
  sub?: string;
  right?: React.ReactNode;
  chevron?: boolean;
  onClick?: () => void;
  href?: string;
  label?: string;
}) {
  const body = (
    <>
      <Tile icon={icon} tone={tone} />
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="truncate text-[14px] leading-5 font-medium text-foreground">{title}</span>
        {sub ? <span className="truncate text-[12px] leading-4 text-muted-foreground">{sub}</span> : null}
      </span>
      {right}
      {chevron ? <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" /> : null}
    </>
  );
  const className = cn(
    "flex h-14 w-full items-center gap-3 border-b border-divider px-1 text-start group-last/row:border-b-0",
    focusRing,
  );
  return (
    <li className="group/row">
      {href ? (
        <a href={href} className={className} aria-label={label}>
          {body}
        </a>
      ) : (
        <button type="button" onClick={onClick} className={className} aria-label={label}>
          {body}
        </button>
      )}
    </li>
  );
}

/**
 * The Compact More tab (frame M24): the rest of LakeStudio's sidebar and the
 * account menu as a page above the tab bar. The Role row shows the active
 * role; tapping it opens the Switch role sheet (M25).
 */
export function StudioMorePage({
  identity,
  onView,
  onMemory,
  onRoleChanged,
}: {
  identity: StudioIdentity | undefined;
  onView: (view: StudioView) => void;
  onMemory: () => void;
  onRoleChanged?: () => void;
}) {
  const epoch = useAuthStore((state) => state.securityEpoch);
  const username = identity?.username;
  const activeRole = identity?.active_role ?? null;
  const name = useAccountName(username) ?? username ?? "Loading account";
  const { theme, setTheme } = useTheme();
  // As the top bar's switcher: Studio reloads under the new role.
  const switchRole = async (role: string) => {
    if (!identity || role === activeRole) return;
    await api.post("/auth/switch-role", { role });
    onRoleChanged?.();
    window.location.reload();
  };
  const [roles, setRoles] = useState(false);
  const [appearance, setAppearance] = useState(false);
  const [signOut, setSignOut] = useState(false);
  const artifacts = useQuery({
    queryKey: ["studio", "artifacts", "more", epoch],
    queryFn: ({ signal }) => studioArtifactsApi.list(signal),
    staleTime: 60_000,
    retry: false,
  });
  const memory = useMemorySummary();
  const themeLabel = THEMES.find(([id]) => id === theme)?.[1] ?? "System";

  return (
    <div
      data-slot="studio-more-page"
      className="fixed inset-x-0 top-0 bottom-[calc(57px+env(safe-area-inset-bottom))] z-30 flex flex-col bg-surface pt-[env(safe-area-inset-top)]"
    >
      <PhoneRootBar title="More" />
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-4 pt-3 pb-4">
        <div className="flex h-16 items-center gap-3">
          <UserAvatar name={name} className="size-8" />
          <span className="flex min-w-0 flex-col gap-px">
            <span className="truncate text-[14px] leading-5 font-medium text-foreground">{name}</span>
            <span className="truncate text-[12px] leading-4 text-muted-foreground">{username}</span>
          </span>
        </div>
        <ul className="flex flex-col">
          <Row
            icon={LibraryBig}
            tone="lake"
            title="Artifacts"
            sub={artifacts.data ? artifactSummary(artifacts.data.artifacts.map((item) => item.kind)) : undefined}
            onClick={() => onView("artifacts")}
          />
          <Row icon={Blocks} tone="lake" title="Capabilities" sub="Skills and MCP connectors" onClick={() => onView("capabilities")} />
          <Row
            icon={Brain}
            tone="lake"
            title="Memory"
            sub={memory.data ? (memory.data.enabled ? `${compactCount(memory.data.count)} saved` : "Off") : undefined}
            onClick={onMemory}
          />
        </ul>
        <h2 className="pt-2 pb-0.5 text-[12px] leading-4 font-medium text-muted-foreground">Account</h2>
        <ul className="flex flex-col">
          <Row
            icon={Shield}
            tone="slate"
            title="Role"
            sub="Sets the data you see"
            label={`Role ${activeRole ?? "none"}. Switch role`}
            onClick={() => setRoles(true)}
            right={
              <span className="flex h-[18px] shrink-0 items-center gap-[5px] rounded-[10px] bg-status-info-bg ps-[7px] pe-2 text-[12px] leading-4 text-status-info">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-status-info" />
                {activeRole ?? "No role"}
              </span>
            }
          />
          <Row
            icon={Sun}
            tone="slate"
            title="Appearance"
            onClick={() => setAppearance(true)}
            right={<span className="shrink-0 text-[14px] leading-5 text-muted-foreground">{themeLabel}</span>}
          />
          <Row icon={ArrowLeft} tone="slate" title="Back to LakeSpace" href="/" />
          <Row icon={LogOut} tone="slate" title="Sign out" chevron={false} onClick={() => setSignOut(true)} />
        </ul>
      </div>
      <PhoneRoleSheet
        app="studio"
        identity={{ roles: identity?.roles ?? [], activeRole }}
        open={roles}
        onOpenChange={setRoles}
        onSwitch={async (role) => {
          await switchRole(role);
          setRoles(false);
        }}
      />
      <Sheet open={appearance} onOpenChange={setAppearance}>
        <SheetContent side="bottom" className="gap-0 rounded-t-[20px] border-0 p-0 [&>button]:hidden">
          <div aria-hidden="true" className="flex h-5 items-center justify-center">
            <span className="h-[5px] w-9 rounded-[3px] bg-input" />
          </div>
          <SheetTitle className="flex h-11 items-center px-5 text-[16px] leading-[22px] font-medium">Appearance</SheetTitle>
          <SheetDescription className="sr-only">Choose light, dark or your device's setting.</SheetDescription>
          <ul className="flex flex-col px-3 pb-[max(16px,env(safe-area-inset-bottom))]">
            {THEMES.map(([id, label, Icon]) => (
              <li key={id} className="group/row">
                <button
                  type="button"
                  aria-pressed={theme === id}
                  onClick={() => {
                    setTheme(id);
                    setAppearance(false);
                  }}
                  className={cn("flex h-14 w-full items-center gap-3 border-b border-divider px-1 text-start group-last/row:border-b-0", focusRing)}
                >
                  <Tile icon={Icon} tone="slate" />
                  <span className="flex-1 text-[14px] leading-5 font-medium text-foreground">{label}</span>
                  {theme === id ? <Check aria-hidden="true" className="size-5 text-lake" /> : null}
                </button>
              </li>
            ))}
          </ul>
        </SheetContent>
      </Sheet>
      <SignOutDialog open={signOut} onOpenChange={setSignOut} />
    </div>
  );
}
