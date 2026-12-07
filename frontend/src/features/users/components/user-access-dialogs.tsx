import { validNewPassword } from "@/lib/new-password";
import { useState } from "react";
import {
  CircleCheck,
  History,
  KeyRound,
  Search,
  ShieldCheck,
  TriangleAlert,
  UserCog,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { api } from "@/lib/api-client";
import { IconTile } from "@/features/monitoring/components/lake-kit";
import {
  DialogTitleRow,
  PropertyList,
} from "@/features/monitoring/components/lake-overlays";

/** The part of a StarRocks user the access dialogs need. */
export type AccessDialogUser = {
  lock_revision?: number | null;
  membershipGrants?: Record<string, {granted_by: string; granted_at: string}>;
  username: string;
  host: string;
  identity: string;
  roles: string[];
  /** Known on the detail page; the revoke confirm then names the default. */
  defaultRoles?: string[];
};

export type RoleActionState = {
  mode: "grant" | "revoke";
  user: AccessDialogUser;
  role: string;
};

export function ResetPasswordDialog({
  user,
  onClose,
}: {
  user: AccessDialogUser | null;
  onClose: () => void;
}) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [requireChange, setRequireChange] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const longEnough = Array.from(password).length >= 12;
  const hasNumber = /[0-9]/.test(password);
  const valid = validNewPassword(password) && password === confirm;

  function close() {
    setPassword("");
    setConfirm("");
    setRequireChange(true);
    onClose();
  }

  async function handleReset() {
    if (!user || !valid || submitting) return;
    setSubmitting(true);
    try {
      await api.post(
        `/users/${encodeURIComponent(user.username)}/reset-password?host=${encodeURIComponent(user.host)}`,
        {password, require_password_change: requireChange},
      );
      toast.success("Password reset successfully");
      close();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Password reset was not confirmed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={Boolean(user)} onOpenChange={open => { if (!open && !submitting) close() }}>
      <DialogContent placement="top" className="top-[120px] sm:max-w-[460px]">
        <DialogTitleRow tile={<IconTile icon={KeyRound} tone="amber" />}
          title={`Reset password for ${user?.username ?? "this user"}`}
          description="The new password is set in the database right away." />
        <form className="flex flex-col gap-3" onSubmit={event => { event.preventDefault(); void handleReset() }}>
          <div className="space-y-1"><Label htmlFor="reset-new-password">New password</Label>
            <Input type="password" id="reset-new-password" autoComplete="new-password" maxLength={1024}
              value={password} onChange={e => setPassword(e.target.value)} /></div>
          <div className="space-y-1"><Label htmlFor="reset-confirm-password">Confirm password</Label>
            <Input type="password" id="reset-confirm-password" autoComplete="new-password" maxLength={1024}
              value={confirm} onChange={e => setConfirm(e.target.value)} />
            {confirm && confirm !== password && <p className="type-caption text-status-danger">Passwords do not match.</p>}</div>
          <div className="space-y-1">{[
            {label: "At least 12 characters", met: longEnough}, {label: "Contains a number", met: hasNumber},
          ].map(({label, met}) => <div key={label} className="flex items-center gap-2 type-caption">
            <CircleCheck aria-hidden="true" className={met ? "size-3.5 text-status-success" : "size-3.5 text-muted-foreground"} />
            {label}<span className="sr-only">{met ? " met" : " required"}</span>
          </div>)}</div>
          <label className="flex items-center justify-between gap-3 type-body">Ask {user?.username} to choose a new one at next {user?.lock_revision == null ? "Console sign-in" : "sign-in"}
            <Switch checked={requireChange} onCheckedChange={setRequireChange} /></label>
          <p className="flex items-center gap-2 rounded-lg border border-border bg-subtle px-3 py-2 type-caption">
            <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-status-warning" />
            {user?.username} is signed out of Console, LakeStudio and notebooks. Running queries finish.
          </p>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={submitting} onClick={close}>Cancel</Button>
            <Button type="submit" disabled={submitting || !valid}>{submitting ? "Resetting..." : "Reset password"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RoleActionDialog({
  state,
  onStateChange,
  roleOptions,
  onDone,
}: {
  state: RoleActionState | null;
  onStateChange: (state: RoleActionState | null) => void;
  /** Roles that can be granted; revoke lists the user's own roles. */
  roleOptions: {name: string; description?: string | null; member_count?: number | null}[];
  onDone: () => void | Promise<void>;
}) {
  return (
    <Dialog
      open={Boolean(state)}
      onOpenChange={(open: boolean) => {
        if (!open) onStateChange(null);
      }}
    >
      {state?.mode === "grant" ? (
        <GrantRolesContent
          key={state.user.identity}
          user={state.user}
          roleOptions={roleOptions}
          onClose={() => onStateChange(null)}
          onDone={onDone}
        />
      ) : state ? (
        <RevokeRoleContent
          state={state}
          onStateChange={onStateChange}
          onDone={onDone}
        />
      ) : null}
    </Dialog>
  );
}

function GrantRolesContent({
  user,
  roleOptions,
  onClose,
  onDone,
}: {
  user: AccessDialogUser;
  roleOptions: {name: string; description?: string | null; member_count?: number | null}[];
  onClose: () => void;
  onDone: () => void | Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [makeDefault, setMakeDefault] = useState(false);
  const available = roleOptions.filter(({name}) => !user.roles.includes(name) && name.toUpperCase() !== "ACCOUNTADMIN");
  const query = search.trim().toLowerCase();
  const shown = query
    ? available.filter(({name}) => name.toLowerCase().includes(query))
    : available;

  async function handleSubmit() {
    if (selected.length === 0) {
      toast.error("Select a role first");
      return;
    }
    setSubmitting(true);
    const granted: string[] = [];
    try {
      // The API grants one role per request; stop at the first refusal so
      // the message names the role that failed.
      for (const role of selected) {
        await api.post(`/users/${encodeURIComponent(user.username)}/roles`, {
          role,
          host: user.host,
        });
        granted.push(role);
      }
      if (makeDefault && selected[0]) {
        await api.put(`/users/${encodeURIComponent(user.username)}?host=${encodeURIComponent(user.host)}`,
          {default_role_mode: "explicit", default_roles: [selected[0]]});
      }
      toast.success(
        granted.length === 1
          ? "Role granted successfully"
          : `${granted.length} roles granted`,
      );
      onClose();
      await onDone();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to update role";
      toast.error(
        granted.length
          ? `Granted ${granted.join(", ")}. ${message}`
          : message,
      );
      if (granted.length) { onClose(); await onDone(); }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DialogContent placement="top" className="top-[120px] sm:max-w-[500px]">
      <DialogTitleRow
        title={`Grant roles to ${user.username}`}
        description={`${user.username} can switch to these roles from the role menu.`}
      />
      <div className="relative">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute start-2.5 top-1/2 size-[13px] -translate-y-1/2 text-muted-foreground"
        />
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search roles"
          aria-label="Search roles"
          className="ps-8"
        />
      </div>
      <div
        role="group"
        aria-label="Roles to grant"
        className="max-h-[220px] overflow-y-auto rounded-xl border border-divider py-1"
      >
        {shown.length === 0 ? (
          <p className="px-3 py-3 type-body text-muted-foreground">
            {available.length === 0
              ? "This user already has every role you can grant."
              : "No roles match the search."}
          </p>
        ) : (
          shown.map(({name: role, description, member_count}) => {
            const checked = selected.includes(role);
            return (
              <label
                key={role}
                className="flex min-h-10 cursor-pointer items-center gap-2.5 px-3 hover:bg-subtle"
              >
                <Checkbox
                  checked={checked}
                  onCheckedChange={(value) =>
                    setSelected((current) =>
                      value === true
                        ? [...current, role]
                        : current.filter((item) => item !== role),
                    )
                  }
                />
                <UserCog
                  aria-hidden="true"
                  className="size-[13px] text-muted-foreground"
                />
                <span className="min-w-0">
                  <span className="block truncate type-mono text-foreground">{role}</span>
                  <span className="block truncate type-caption text-muted-foreground">
                    {[description, member_count == null ? null : `${member_count} ${member_count === 1 ? "member" : "members"}`].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </label>
            );
          })
        )}
      </div>
      {selected.length ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="type-caption text-muted-foreground">Selected</span>
          {selected.map((role) => (
            <span
              key={role}
              className="rounded-md bg-subtle px-1.5 py-0.5 type-caption text-ink-secondary"
            >
              {role}
            </span>
          ))}
        </div>
      ) : null}
      {selected.length > 0 && <label className="flex items-center justify-between gap-3">
        <span><span className="block type-body">Make {selected[0]} the default role</span>
          <span className="type-caption text-muted-foreground">{user.defaultRoles?.length ? `${user.defaultRoles.join(", ")} stays the default if this is off` : "Leave off to keep the current default."}</span></span>
        <Switch checked={makeDefault} onCheckedChange={setMakeDefault} />
      </label>}
      <p className="flex items-center gap-1.5 type-caption text-muted-foreground">
        <ShieldCheck aria-hidden="true" className="size-[13px]" />
        What each role can see is decided by Data Access rules.
      </p>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          onClick={() => void handleSubmit()}
          disabled={submitting || selected.length === 0}
        >
          {submitting
            ? "Granting..."
            : selected.length > 1
              ? `Grant ${selected.length} roles`
              : "Grant role"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

function RevokeRoleContent({
  state,
  onStateChange,
  onDone,
}: {
  state: RoleActionState;
  onStateChange: (state: RoleActionState | null) => void;
  onDone: () => void | Promise<void>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const { user, role } = state;
  // A role picked from a row menu is confirmed as is; the Users list opens
  // the dialog without one and asks for it.
  const [fixed] = useState(Boolean(role));
  const defaults = user.defaultRoles ?? [];
  const grant = user.membershipGrants?.[role];
  const granted = grant ? `${new Date(grant.granted_at).toLocaleDateString("en-US", {month:"short", day:"numeric", year:"numeric"})} by ${grant.granted_by}` : "Not recorded";

  async function handleSubmit() {
    if (!role) {
      toast.error("Select a role first");
      return;
    }
    setSubmitting(true);
    try {
      await api.delete(
        `/users/${encodeURIComponent(user.username)}/roles/${encodeURIComponent(role)}?host=${encodeURIComponent(user.host)}`,
      );
      toast.success("Role revoked successfully");
      onStateChange(null);
      await onDone();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to update role",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DialogContent placement="top" className="top-[200px] sm:max-w-[440px]">
      <DialogTitleRow
        tile={<IconTile icon={TriangleAlert} tone="rose" />}
        title={
          fixed ? `Revoke ${role} from ${user.username}?` : "Revoke role"
        }
        description={`${user.username} loses this role on their next query.`}
      />
      {fixed ? (
        <PropertyList
          keyWidth={100}
          items={[
            { label: "Role", value: role, mono: true },
            { label: "Granted", value: granted },
            ...(user.defaultRoles
              ? [
                  {
                    label: "Default role",
                    value: defaults.includes(role)
                      ? "This is their default role"
                      : defaults.length
                        ? `${defaults.join(", ")} stays the default`
                        : "None",
                  },
                ]
              : []),
          ]}
        />
      ) : (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="revoke-role-select">Role to revoke</Label>
          <Select
            value={role}
            onValueChange={(value: string) =>
              onStateChange({ ...state, role: value })
            }
          >
            <SelectTrigger id="revoke-role-select" className="w-full">
              <SelectValue placeholder="Select a granted role" />
            </SelectTrigger>
            <SelectContent>
              {user.roles.map((item) => (
                <SelectItem key={item} value={item}>
                  {item}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      <p className="flex items-center gap-1.5 type-caption text-muted-foreground">
        <History aria-hidden="true" className="size-[13px]" />
        This is recorded in Audit with your name.
      </p>
      <DialogFooter>
        <Button variant="ghost" onClick={() => onStateChange(null)}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          onClick={() => void handleSubmit()}
          disabled={submitting || !role}
        >
          {submitting ? "Revoking..." : "Revoke role"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
