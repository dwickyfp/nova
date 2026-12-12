import { NEW_PASSWORD_RULE, PASSWORD_HISTORY_NOTE, validNewPassword } from "@/lib/new-password";
import { useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, Circle, KeyRound } from "lucide-react";
import { useTheme } from "@/context/theme-provider";
import { useAuthStore } from "@/stores/auth-store";
import { api, errorDetail } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogFooter,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  IconTile,
  InitialsAvatar,
  LakeEmpty,
  LakePage,
  PAGE_TABS_LIST,
  Segmented,
  SkeletonRows,
} from "@/features/monitoring/components/lake-kit";
import { DialogTitleRow } from "@/features/monitoring/components/lake-overlays";
import { cn } from "@/lib/utils";
import { usePageBreadcrumb } from "@/components/layout/page-breadcrumb";

import { SignedInSessions } from "./signed-in-sessions";

type Profile = {
  username: string;
  first_name: string;
  last_name: string;
  email: string;
};

/** Profile is not an Admin page, so it names its own trail instead of the route prefix. */
const PROFILE_TRAIL = ["LakeSpace", "Profile"];

export function SettingsPage() {
  const username = useAuthStore((state) => state.auth.user?.username);
  usePageBreadcrumb(PROFILE_TRAIL);
  const profile = useQuery({
    queryKey: ["account-profile", username],
    queryFn: () => api.get<Profile>("/auth/profile"),
    enabled: !!username,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  return (
    <Tabs defaultValue="details" className="flex min-h-0 flex-1 flex-col gap-0">
      <LakePage
        title="Profile"
        description="Your details and preferences."
        tabs={
          <TabsList className={PAGE_TABS_LIST}>
            <TabsTrigger value="details">Details</TabsTrigger>
            <TabsTrigger value="security">Security</TabsTrigger>
          </TabsList>
        }
      >
        <TabsContent value="details" className="mt-0 min-w-0">
          <div className="w-full max-w-[640px] rounded-xl border border-border bg-surface p-5">
            {!username || profile.isPending ? (
              <SkeletonRows rows={4} height={40} label="Loading your profile" />
            ) : profile.isError ? (
              <div role="alert">
                <LakeEmpty
                  title="Your profile could not be loaded"
                  action={
                    <Button variant="outline" onClick={() => void profile.refetch()}>
                      Try again
                    </Button>
                  }
                />
              </div>
            ) : (
              <ProfileForm
                key={`${username}:${profile.dataUpdatedAt}`}
                profile={profile.data}
              />
            )}
          </div>
        </TabsContent>
        <TabsContent value="security" className="mt-0 min-w-0">
          <SecurityTab />
        </TabsContent>
      </LakePage>
    </Tabs>
  );
}

/** Security tab (frame 62): the password card that opens frame 62a. */
function SecurityTab() {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-3.5">
    <div className="flex w-full max-w-[640px] flex-col gap-3 rounded-xl border border-border bg-surface p-5 sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h2 className="type-title-section text-foreground">Password</h2>
        <p className="type-caption text-muted-foreground">
          Checked by the database when you sign in.
        </p>
      </div>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <KeyRound />
        Change password
      </Button>
      <ChangePasswordDialog open={open} onOpenChange={setOpen} />
    </div>
    <SignedInSessions />
    </div>
  );
}



/**
 * Change password (frame 62a). The database checks the current password;
 * the session keeps the old one, so a change signs you out to sign in again.
 */
function ChangePasswordDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const reset = useAuthStore((state) => state.auth.reset);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const checks = [
    { label: NEW_PASSWORD_RULE, ok: validNewPassword(next) },
    { label: "Both new passwords match", ok: next.length > 0 && next === confirm },
  ];
  const ready = current.length > 0 && checks.every((check) => check.ok);

  function close(nextOpen: boolean) {
    if (saving) return;
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setCurrent("");
      setNext("");
      setConfirm("");
      setError("");
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || saving) return;
    setSaving(true);
    setError("");
    try {
      // Called directly: a wrong current password answers 401, which the
      // shared client would treat as an expired session and sign you out.
      const token = useAuthStore.getState().auth.accessToken;
      const res = await fetch("/api/v1/auth/change-password", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          current_password: current,
          new_password: next,
          confirm_password: confirm,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
        setError(
          res.status === 401
            ? "Current password is incorrect."
            : errorDetail(body?.detail, "Could not change your password. Please try again."),
        );
        setSaving(false);
        return;
      }
      toast.success("Password changed. Sign in with your new password.");
      reset();
      // A full load drops every cached query made with the old credential.
      window.location.replace("/sign-in");
    } catch {
      setError("Could not reach LakeSpace. Please try again.");
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent placement="top" className="top-[140px] sm:max-w-[460px]">
        <form onSubmit={(event) => void submit(event)} className="contents">
          <DialogTitleRow
            tile={<IconTile icon={KeyRound} tone="lake" />}
            title="Change password"
            description="You sign in again with the new password when it is saved."
          />
          <div className="flex flex-col gap-3.5">
            {(
              [
                ["current", "Current password", current, setCurrent, "current-password"],
                ["new", "New password", next, setNext, "new-password"],
                ["confirm", "Confirm new password", confirm, setConfirm, "new-password"],
              ] as const
            ).map(([id, label, value, setValue, autocomplete]) => (
              <Field key={id} label={label} htmlFor={`password-${id}`}>
                <Input
                  id={`password-${id}`}
                  type="password"
                  autoComplete={autocomplete}
                  value={value}
                  disabled={saving}
                  onChange={(event) => {
                    setValue(event.target.value);
                    setError("");
                  }}
                />
              </Field>
            ))}
            <ul aria-label="Password checks" className="flex flex-col gap-1">
              {checks.map((check) => (
                <li
                  key={check.label}
                  className={cn(
                    "flex items-center gap-1.5 type-caption",
                    check.ok ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  {check.ok ? (
                    <Check aria-hidden="true" className="size-3.5 text-status-success" />
                  ) : (
                    <Circle aria-hidden="true" className="size-3.5" />
                  )}
                  {check.label}
                  <span className="sr-only">{check.ok ? "(met)" : "(not met)"}</span>
                </li>
              ))}
            </ul>
            <p className="type-caption text-muted-foreground">{PASSWORD_HISTORY_NOTE}</p>
            {error ? (
              <p role="alert" className="type-caption text-status-danger">
                {error}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={saving} onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready || saving}>
              {saving ? "Changing…" : "Change password"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const APPEARANCE = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
] as const;

function ProfileForm({ profile }: { profile: Profile }) {
  const queryClient = useQueryClient();
  const { theme, setTheme } = useTheme();
  const [draft, setDraft] = useState(profile);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const dirty =
    draft.first_name !== profile.first_name ||
    draft.last_name !== profile.last_name ||
    draft.email !== profile.email;
  const displayName =
    [draft.first_name, draft.last_name].filter(Boolean).join(" ").trim() ||
    profile.username;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dirty || saving) return;
    setSaving(true);
    setError(false);
    try {
      const updated = await api.put<Profile>("/auth/profile", {
        first_name: draft.first_name.trim(),
        last_name: draft.last_name.trim(),
        email: draft.email.trim(),
      });
      queryClient.setQueryData(["account-profile", profile.username], updated);
      toast.success("Profile saved.");
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void save(event)} className="flex flex-col gap-4">
      <div className="flex items-center gap-3 border-b border-divider pb-4">
        <InitialsAvatar name={displayName} size={32} tone="lake" />
        <div className="flex min-w-0 flex-col">
          <span className="truncate type-body-medium text-foreground">{displayName}</span>
          <span className="truncate type-caption text-muted-foreground">
            Signed in as {profile.username}
          </span>
        </div>
      </div>

      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Field label="Username" htmlFor="profile-username">
          <Input
            id="profile-username"
            value={profile.username}
            readOnly
            className="bg-subtle text-muted-foreground"
          />
        </Field>
        <Field label="Email" htmlFor="profile-email">
          <Input
            id="profile-email"
            name="email"
            type="email"
            autoComplete="email"
            maxLength={254}
            value={draft.email}
            disabled={saving}
            onChange={(event) => {
              setDraft({ ...draft, email: event.target.value });
              setError(false);
            }}
          />
        </Field>
        {(
          [
            ["first_name", "First name", "given-name"],
            ["last_name", "Last name", "family-name"],
          ] as const
        ).map(([field, label, autocomplete]) => (
          <Field key={field} label={label} htmlFor={`profile-${field}`}>
            <Input
              id={`profile-${field}`}
              name={field}
              type="text"
              autoComplete={autocomplete}
              maxLength={100}
              value={draft[field]}
              disabled={saving}
              onChange={(event) => {
                setDraft({ ...draft, [field]: event.target.value });
                setError(false);
              }}
            />
          </Field>
        ))}
      </div>

      <div className="flex flex-col gap-1.5 border-t border-divider pt-4">
        <span id="profile-appearance" className="type-caption text-ink-secondary">
          Appearance
        </span>
        <Segmented
          label="Appearance"
          items={APPEARANCE.map((item) => ({ value: item.value, label: item.label }))}
          value={theme}
          onChange={(value) => setTheme(value)}
        />
        <span className="type-caption text-muted-foreground">
          Applies at once on this browser.
        </span>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <p
          role={error ? "alert" : "status"}
          className="me-auto type-caption text-status-danger empty:sr-only"
        >
          {error ? "Could not save your profile. Please try again." : ""}
        </p>
        {dirty && (
          <Button
            type="button"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              setDraft(profile);
              setError(false);
            }}
          >
            Cancel
          </Button>
        )}
        <Button type="submit" disabled={!dirty || saving}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={htmlFor} className="type-caption text-ink-secondary">
        {label}
      </Label>
      {children}
    </div>
  );
}
