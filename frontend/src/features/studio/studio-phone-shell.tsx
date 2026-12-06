import { ChevronLeft, Ellipsis, Folder, LayoutDashboard, MessageSquare, Newspaper, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import type { StudioIdentity } from "@/features/agents/api";
import type { StudioView } from "./studio-sidebar";
import { StudioMorePage } from "./studio-more-page";

const OPEN_MORE = "lakestudio:open-more";

/** Reopens the More page, for a page pushed from it (M17 Artifacts' back arrow). */
export function openPhoneMore() {
  window.dispatchEvent(new Event(OPEN_MORE));
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none";

/** mkit `tapIcon`: a 44 × 44 touch target, radius 10, around a 20 px icon. */
export const tapIconClass = cn(
  "relative flex size-11 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary hover:bg-subtle [&_svg]:size-5",
  focusRing,
);

/**
 * mob_studio `rootPhone` app bar, the root of a tab: 52 high, padding 0 8 0 16,
 * gap 4, a subtle hairline under it. Title/Section over a muted caption; the
 * trailing actions are 44 px targets.
 */
export function PhoneRootBar({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: React.ReactNode }) {
  return (
    <div data-slot="phone-root-bar" className="flex h-[52px] shrink-0 items-center gap-1 border-b border-divider ps-4 pe-2">
      <div className="flex min-w-0 flex-1 flex-col justify-center">
        <h1 className="truncate type-title-section text-foreground">{title}</h1>
        {subtitle ? <p className="truncate type-caption text-muted-foreground">{subtitle}</p> : null}
      </div>
      {actions}
    </div>
  );
}

/**
 * mkit `appBar` for a pushed page: 52 high, padding 0 8 0 4, gap 4. The back
 * chevron is 22 px in the primary colour; the title is 16/22 Medium over a
 * 12/16 muted subtitle.
 */
export function PhonePushedBar({
  title,
  subtitle,
  onBack,
  backLabel = "Back",
  actions,
}: {
  title: string;
  subtitle?: string;
  onBack: () => void;
  backLabel?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div data-slot="phone-app-bar" className="flex h-[52px] shrink-0 items-center gap-1 border-b border-divider ps-1 pe-2">
      <button type="button" aria-label={backLabel} onClick={onBack} className={cn(tapIconClass, "text-foreground [&_svg]:size-[22px]")}>
        <ChevronLeft aria-hidden="true" className="rtl:rotate-180" />
      </button>
      <div className="flex min-w-0 flex-1 flex-col justify-center">
        <h1 className="truncate text-[16px] leading-[22px] font-medium text-foreground">{title}</h1>
        {subtitle ? <p className="truncate text-[12px] leading-4 text-muted-foreground">{subtitle}</p> : null}
      </div>
      {actions}
    </div>
  );
}

/**
 * mkit `phone` footer: a pinned action bar instead of the tabs, padding 8 12 0
 * 12 under a border/default hairline, over the home-indicator safe area.
 */
export function PhoneFooter({ children }: { children: React.ReactNode }) {
  return (
    <div data-slot="phone-footer" className="flex shrink-0 flex-col gap-2 border-t border-border bg-surface px-3 pt-2 pb-[max(8px,env(safe-area-inset-bottom))]">
      {children}
    </div>
  );
}

/** mkit `tapBtn` secondary: 44 high, radius 10, a border/strong outline, 18 px icon and a 14/20 Medium label. */
export const tapButtonClass = cn(
  "flex h-11 items-center justify-center gap-2 rounded-[10px] border border-input bg-surface px-4 text-[14px] leading-5 font-medium text-foreground hover:bg-subtle [&_svg]:size-[18px]",
  focusRing,
);

type Tab = { id: "chat" | "news" | "dashboards" | "files" | "more"; label: string; icon: LucideIcon };
const TABS: Tab[] = [
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "news", label: "News", icon: Newspaper },
  { id: "dashboards", label: "Dashboards", icon: LayoutDashboard },
  { id: "files", label: "Files", icon: Folder },
  { id: "more", label: "More", icon: Ellipsis },
];

/**
 * mkit `tabBar` for LakeStudio (Compact, RULES §5b): Chat, News, Dashboards,
 * Files and More. 56 px of tabs (padding 4 4 0 4) under a border/default
 * hairline, over the home-indicator safe area. A tab is 52 high: a 52 × 26
 * pill (radius 13) behind the 20 px icon, lake on accent/lake-subtle when
 * current, gap 3, then a 12/16 label. More opens the More page (M24).
 */
export function StudioTabBar({
  view,
  onView,
  newsEnabled = true,
  onMemory,
  onRoleChanged,
  identity,
}: {
  view: StudioView;
  onView: (view: StudioView) => void;
  newsEnabled?: boolean;
  /** Opens Capabilities on its Memory tab. */
  onMemory?: () => void;
  /** Reloads Studio's identity after a role switch. */
  onRoleChanged?: () => void;
  identity?: StudioIdentity;
}) {
  const [more, setMore] = useState(false);
  useEffect(() => {
    const open = () => setMore(true);
    window.addEventListener(OPEN_MORE, open);
    return () => window.removeEventListener(OPEN_MORE, open);
  }, []);
  const current = more ? "more" : view === "artifacts" || view === "capabilities" ? "more" : view;
  return (
    <>
      <nav
        aria-label="LakeStudio tabs"
        data-slot="studio-tab-bar"
        className="flex shrink-0 border-t border-border bg-surface px-1 pt-1 pb-[env(safe-area-inset-bottom)]"
      >
        {TABS.filter((tab) => tab.id !== "news" || newsEnabled).map((tab) => {
          const on = tab.id === current;
          return (
            <button
              key={tab.id}
              type="button"
              aria-current={on && tab.id !== "more" ? "page" : undefined}
              aria-expanded={tab.id === "more" ? more : undefined}
              onClick={() => {
                setMore(tab.id === "more");
                if (tab.id !== "more") onView(tab.id);
              }}
              className={cn("flex h-[52px] min-w-11 flex-1 flex-col items-center justify-center gap-[3px] rounded-lg", focusRing)}
            >
              <span
                aria-hidden="true"
                className={cn("flex h-[26px] w-[52px] items-center justify-center rounded-[13px] [&_svg]:size-5", on ? "bg-lake-subtle text-lake" : "text-muted-foreground")}
              >
                <tab.icon />
              </span>
              <span className={cn("text-[12px] leading-4", on ? "font-medium text-foreground" : "text-muted-foreground")}>{tab.label}</span>
            </button>
          );
        })}
      </nav>
      {more ? (
        <StudioMorePage
          identity={identity}
          onView={(next) => {
            setMore(false);
            onView(next);
          }}
          onMemory={() => {
            setMore(false);
            onMemory?.();
          }}
          onRoleChanged={onRoleChanged}
        />
      ) : null}
    </>
  );
}
