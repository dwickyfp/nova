import { useQuery } from "@tanstack/react-query";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { avatarTone, initialsOf } from "../history-panel";
import { workspaceApi, type WorkspaceSpace } from "./api";

/**
 * Who a shared workspace is for (02g): the people's avatars, then the roles it
 * is shared with and how many people it names. Only members receive names.
 */
export function MembersStrip({ space }: { space: WorkspaceSpace }) {
  const username = useAuthStore((state) => state.auth.user?.username ?? "");
  const shares = useQuery({
    queryKey: ["workspace-shares", space.id],
    queryFn: () => workspaceApi.shares(space.id),
    staleTime: 30_000,
    enabled: space.kind === "shared",
  });
  if (space.kind !== "shared" || !shares.data) return null;
  const roles = shares.data.shares.flatMap((share) => (share.user ? [] : [share.role ?? ""])).filter(Boolean);
  const owner = { user: space.owner, name: shares.data.owner_display_name || space.owner };
  const seen = new Set<string>();
  const people = [
    ...shares.data.shares.flatMap((share) => (share.user ? [{ user: share.user, name: share.display_name || share.user }] : [])),
    owner,
  ].filter((person) => (seen.has(person.user) ? false : (seen.add(person.user), true)));
  const shown = people.slice(0, 2);
  const rest = people.length - shown.length;
  const text = [...roles, `${people.length} ${people.length === 1 ? "person" : "people"}`].join(" · ");
  return (
    <div className="flex h-5 shrink-0 items-center gap-1.5 px-1" title={people.map((person) => person.name).join(", ")}>
      <span aria-hidden className="flex shrink-0 -space-x-1">
        {shown.map((person) => (
          <span
            key={person.user}
            className={cn(
              "flex size-5 items-center justify-center overflow-hidden rounded-full ring-2 ring-surface type-caption-medium",
              avatarTone(person.name, person.user === username),
            )}
          >
            {initialsOf(person.name)}
          </span>
        ))}
        {rest > 0 ? (
          <span className="flex size-5 items-center justify-center rounded-full bg-emphasis type-caption text-ink-secondary ring-2 ring-surface">
            {rest}+
          </span>
        ) : null}
      </span>
      <span className="min-w-0 flex-1 truncate type-caption text-muted-foreground">{text}</span>
    </div>
  );
}
