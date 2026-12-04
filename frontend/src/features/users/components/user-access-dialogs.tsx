import { useState } from "react";
import {
  History,
  KeyRound,
  Search,
  ShieldCheck,
  TriangleAlert,
  UserCog,
  UserPlus,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
} from "@/components/ui/dialog";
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
  SqlBox,
} from "@/features/monitoring/components/lake-overlays";

/** The part of a StarRocks user the access dialogs need. */
export type AccessDialogUser = {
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
  const [generatedPassword, setGeneratedPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);

  function close() {
    setGeneratedPassword("");
    onClose();
  }

  async function handleReset() {
    if (!user) return;
    setSubmitting(true);
    try {
      const response = await api.post<{
        username: string;
        host: string;
        password: string;
        message: string;
      }>(
        `/users/${encodeURIComponent(user.username)}/reset-password?host=${encodeURIComponent(user.host)}`,
      );
      setGeneratedPassword(response.password);
      toast.success("Password reset successfully");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to reset password",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={Boolean(user)}
      onOpenChange={(open: boolean) => {
        if (!open) close();
      }}
    >
      <DialogContent className="sm:max-w-[440px]">
        <DialogTitleRow
          tile={<IconTile icon={KeyRound} tone="amber" />}
          title={`Reset password for ${user?.username ?? "this user"}`}
          description="A new password is generated and set right away. It is shown once."
        />
        {generatedPassword ? (
          <div className="flex flex-col gap-1.5">
            <Label>New password</Label>
            <div className="rounded-lg border border-divider bg-subtle px-2.5 py-1.5 type-mono break-all text-foreground">
              {generatedPassword}
            </div>
          </div>
        ) : (
          <p className="type-body text-ink-secondary">
            Their current sessions keep working until they sign out. The reset
            is recorded in Audit.
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            {generatedPassword ? "Close" : "Cancel"}
          </Button>
          <Button
            onClick={() => void handleReset()}
            disabled={submitting || Boolean(generatedPassword)}
          >
            {submitting ? "Resetting..." : "Reset password"}
          </Button>
        </DialogFooter>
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
  roleOptions: string[];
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
  roleOptions: string[];
  onClose: () => void;
  onDone: () => void | Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const available = roleOptions.filter((role) => !user.roles.includes(role));
  const query = search.trim().toLowerCase();
  const shown = query
    ? available.filter((role) => role.toLowerCase().includes(query))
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
      if (granted.length) await onDone();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DialogContent className="sm:max-w-[500px]">
      <DialogTitleRow
        tile={<IconTile icon={UserPlus} tone="lake" />}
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
          shown.map((role) => {
            const checked = selected.includes(role);
            return (
              <label
                key={role}
                className="flex min-h-9 cursor-pointer items-center gap-2.5 px-3 hover:bg-subtle"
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
                <span className="truncate type-mono text-foreground">
                  {role}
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
    <DialogContent className="sm:max-w-[440px]">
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
      {role ? (
        <SqlBox sql={`REVOKE ${role} FROM USER ${user.identity};`} />
      ) : null}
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
