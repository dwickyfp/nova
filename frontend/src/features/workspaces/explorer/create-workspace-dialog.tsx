import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Info, KeyRound, Loader2, Lock, Search, Users, X } from "../icons";
import { toast } from "sonner";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { studioApi } from "@/features/agents/api";
import { roleMembersLabel, shareKey, shareName, workspaceApi, type WorkspaceShare, type WorkspaceSpace } from "./api";

const ACCESS: Record<WorkspaceShare["permission"], string> = { view: "Can view", edit: "Can edit" };

function AccessSelect({
  value,
  onChange,
  label,
  className,
}: {
  value: WorkspaceShare["permission"];
  onChange: (value: WorkspaceShare["permission"]) => void;
  label: string;
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as WorkspaceShare["permission"])}>
      <SelectTrigger size="sm" aria-label={label} className={cn("w-24", className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {(["view", "edit"] as const).map((permission) => (
          <SelectItem key={permission} value={permission}>
            {ACCESS[permission]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Create workspace (RULES 10, frame 02d): a name, who can open it (only me or
 * shared) and, when shared, the roles with their access. Sharing gives access
 * to files, not data: a query here runs as the role of whoever runs it.
 * Shares go to roles or to people by user name; the owner is always listed first.
 */
export function CreateWorkspaceDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (space: WorkspaceSpace) => void;
}) {
  const username = useAuthStore((state) => state.auth.user?.username ?? "");
  const [name, setName] = useState("");
  const [shared, setShared] = useState(true);
  const [shares, setShares] = useState<WorkspaceShare[]>([]);
  const [find, setFind] = useState("");
  const [tab, setTab] = useState<"roles" | "people">("roles");
  const [access, setAccess] = useState<WorkspaceShare["permission"]>("view");
  const [saving, setSaving] = useState(false);
  // The owner row uses the name the person chose in Studio settings, if any.
  const settingsQuery = useQuery({
    queryKey: ["studio", "settings"],
    queryFn: () => studioApi.settings(),
    enabled: open,
    staleTime: 60_000,
  });
  const ownerName = settingsQuery.data?.preferences?.preferred_name?.trim() || username;
  const rolesQuery = useQuery({
    queryKey: ["workspace-share-roles"],
    queryFn: workspaceApi.roles,
    enabled: open,
    staleTime: 60_000,
  });
  // How many people hold each chosen role (02d): a count only, for the person's own roles.
  const chosenRoles = shares.filter((share) => share.role && !share.user).map((share) => share.role as string);
  const countsQuery = useQuery({
    queryKey: ["workspace-role-member-counts", [...chosenRoles].sort()],
    queryFn: () => workspaceApi.roleMemberCounts(chosenRoles),
    enabled: open && chosenRoles.length > 0,
    staleTime: 60_000,
  });
  useEffect(() => {
    if (!open) {
      setName("");
      setShared(true);
      setShares([]);
      setFind("");
      setTab("roles");
      setAccess("view");
    }
  }, [open]);
  const matches = useMemo(() => {
    const query = find.trim().toLowerCase();
    if (!query || tab === "people") return [];
    return (rolesQuery.data?.roles ?? [])
      .filter((role) => !shares.some((share) => share.role === role) && role.toLowerCase().includes(query))
      .slice(0, 6);
  }, [find, rolesQuery.data, shares, tab]);

  const add = (name: string) => {
    const share: WorkspaceShare = tab === "people" ? { user: name, permission: access } : { role: name, permission: access };
    if (tab === "people" && (name === username || shares.some((item) => shareKey(item) === shareKey(share)))) return;
    setShares((current) => [...current, share]);
    setFind("");
  };
  const roleShares = shares.filter((share) => !share.user);
  const peopleShares = shares.filter((share) => share.user);
  const listed = tab === "people" ? peopleShares : roleShares;

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      const { space } = await workspaceApi.createSpace(trimmed);
      if (shared && shares.length) await workspaceApi.setShares(space.id, shares);
      toast.success(`${trimmed} is ready`);
      onCreated(space);
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The workspace could not be created");
    } finally {
      setSaving(false);
    }
  };

  const initials = ownerName
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:top-[110px] sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Create workspace</DialogTitle>
          <DialogDescription>
            A place for files you work on together. Sharing gives access to files, not to data.
          </DialogDescription>
        </DialogHeader>
        <form
          id="create-workspace"
          // Frame 02d: 16 px from the description to Name, 16 px above the footer rule.
          className="-mb-0.5 flex flex-col gap-3.5 pt-0.5"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <label className="flex flex-col gap-1.5">
            <span className="type-caption text-ink-secondary">Name</span>
            <Input autoFocus value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
          </label>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5 type-caption text-ink-secondary">Who can open it</legend>
            <div role="radiogroup" className="flex gap-2">
              {([
                [false, "Only me", "Private workspace", Lock],
                [true, "Shared", "Roles or people you choose", Users],
              ] as const).map(([value, title, description, Icon]) => {
                const on = shared === value;
                return (
                  <button
                    key={title}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => setShared(value)}
                    className={cn(
                      "flex h-[52px] flex-1 items-center gap-2.5 rounded-[10px] border px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      on ? "border-lake bg-selected" : "border-border bg-surface hover:bg-subtle",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded-full border",
                        on ? "border-lake bg-lake" : "border-input bg-surface",
                      )}
                    >
                      {on ? <span className="size-1.5 rounded-full bg-surface" /> : null}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="type-body-medium text-foreground">{title}</span>
                      <span className="truncate type-caption text-muted-foreground">{description}</span>
                    </span>
                    <Icon aria-hidden className={cn("size-3.5 shrink-0", on ? "text-lake" : "text-muted-foreground")} />
                  </button>
                );
              })}
            </div>
          </fieldset>
          {shared ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <span role="tablist" aria-label="Share with" className="flex h-[26px] items-center gap-0.5 rounded-[7px] bg-muted p-0.5">
                  {([
                    ["roles", "Roles", roleShares.length],
                    ["people", "People", peopleShares.length],
                  ] as const).map(([value, label, count]) => (
                    <button
                      key={value}
                      type="button"
                      role="tab"
                      aria-selected={tab === value}
                      onClick={() => {
                        setTab(value);
                        setFind("");
                      }}
                      className={cn(
                        "flex h-[22px] items-center gap-1.5 rounded-sm px-2 type-caption-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        tab === value
                          ? "bg-surface text-foreground shadow-[0_1px_2px_rgb(24_24_27/0.08)]"
                          : "text-ink-secondary hover:text-foreground",
                      )}
                    >
                      {label}
                      <span className="text-muted-foreground tabular-nums">{count}</span>
                    </button>
                  ))}
                </span>
                <span className="flex-1" />
                <span className="type-caption text-muted-foreground">Members get the access you set</span>
              </div>
              <div className="relative">
                <div className="flex h-7 items-center gap-1.5 rounded-lg border border-input bg-surface pr-1 pl-2.5 focus-within:border-lake">
                  <Search aria-hidden className="size-[13px] shrink-0 text-muted-foreground" />
                  <input
                    aria-label={tab === "people" ? "Add a person by user name" : "Add a role"}
                    placeholder={tab === "people" ? "Add a person by user name" : "Add a role"}
                    value={find}
                    onChange={(event) => setFind(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      event.preventDefault();
                      if (tab === "people" && find.trim()) add(find.trim());
                      else if (matches[0]) add(matches[0]);
                    }}
                    className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
                  />
                  <AccessSelect value={access} onChange={setAccess} label={tab === "people" ? "Access for new people" : "Access for new roles"} className="h-[22px]" />
                </div>
                {matches.length ? (
                  <ul className="absolute inset-x-0 top-8 z-10 rounded-[10px] border border-border bg-popover p-1 shadow-[0_8px_24px_rgb(24_24_27/0.1)]">
                    {matches.map((role) => (
                      <li key={role}>
                        <button
                          type="button"
                          className="flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left type-mono text-foreground hover:bg-muted"
                          onClick={() => add(role)}
                        >
                          <KeyRound aria-hidden className="size-3.5 text-muted-foreground" />
                          {role}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
              <ul className="flex flex-col overflow-hidden rounded-[10px] border border-border">
                <li className="flex h-10 items-center gap-2.5 border-b border-divider pr-2 pl-3 last:border-b-0">
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-tile-lake-bg type-caption-medium text-tile-lake">
                    {initials}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate type-body-medium text-foreground">{ownerName}</span>
                    <span className="type-caption text-muted-foreground">You</span>
                  </span>
                  <span className="type-caption text-muted-foreground">Owner</span>
                </li>
                {listed.map((share) => (
                  <li key={shareKey(share)} className="flex h-10 items-center gap-2.5 border-b border-divider pr-2 pl-3 last:border-b-0">
                    {share.user ? (
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted type-caption-medium text-ink-secondary">
                        {share.user.slice(0, 2).toUpperCase()}
                      </span>
                    ) : (
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-muted">
                        <KeyRound aria-hidden className="size-[13px] text-ink-secondary" />
                      </span>
                    )}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className={cn("truncate text-foreground", share.user ? "type-body-medium" : "type-mono")}>
                        {shareName(share)}
                      </span>
                      <span className="type-caption text-muted-foreground">
                        {share.user ? "Person" : roleMembersLabel(countsQuery.data?.counts?.[share.role ?? ""])}
                      </span>
                    </span>
                    <AccessSelect
                      value={share.permission}
                      label={`Access for ${shareName(share)}`}
                      onChange={(permission) =>
                        setShares((current) =>
                          current.map((item) => (shareKey(item) === shareKey(share) ? { ...item, permission } : item)),
                        )
                      }
                    />
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Remove ${shareName(share)}`}
                      onClick={() => setShares((current) => current.filter((item) => shareKey(item) !== shareKey(share)))}
                    >
                      <X />
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <Alert variant="info" role="note">
            <Info aria-hidden />
            <p className="col-start-2">
              Members only see data their own active role allows. A query in this workspace runs as the role of
              whoever runs it.
            </p>
          </Alert>
        </form>
        <DialogFooter className="sm:justify-start">
          <span className="type-caption text-muted-foreground">You can change sharing later.</span>
          <span className="flex-1" />
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" form="create-workspace" disabled={!name.trim() || saving}>
            {saving ? <Loader2 className="animate-spin" /> : null}
            Create workspace
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
