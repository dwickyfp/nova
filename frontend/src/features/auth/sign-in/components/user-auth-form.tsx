import { NEW_PASSWORD_RULE, PASSWORD_HISTORY_NOTE, validNewPassword } from "@/lib/new-password";
import { useCallback, useState } from "react";
import { z } from "zod";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useNavigate } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { type AuthUser, useAuthStore } from "@/stores/auth-store";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/password-input";
import { SignInSplash } from "./sign-in-splash";

// ── Login form schema ────────────────────────────────────────
const loginSchema = z.object({
  username: z.string().min(1, "Please enter your username."),
  password: z.string().min(1, "Please enter your password."),
});

// ── Setup form schema ────────────────────────────────────────
const setupSchema = z
  .object({
    newPassword: z
      .string()
      .min(1, "Please enter a new password.")
      .refine(validNewPassword, NEW_PASSWORD_RULE),
    confirmPassword: z.string().min(1, "Please confirm your password."),
  })
  .refine((d) => d.newPassword === d.confirmPassword, {
    message: "Passwords do not match.",
    path: ["confirmPassword"],
  });

// ── Helpers ──────────────────────────────────────────────────

function getSafeRedirectPath(redirectTo?: string): string {
  if (!redirectTo || redirectTo.startsWith("//")) return "/";
  if (redirectTo.startsWith("/")) return redirectTo;
  try {
    const target = new URL(redirectTo);
    if (target.origin !== window.location.origin) return "/";
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return "/";
  }
}

type LoginResult = {
  status: "AUTHENTICATED" | "SETUP_REQUIRED" | "PASSWORD_CHANGE_REQUIRED";
  access_token: string;
  user: string | AuthUser | null;
  roles?: string[];
  active_role?: string | null;
  security_context_version?: number;
};

function getAuthUser(result: LoginResult): AuthUser | null {
  if (!result.user) return null;
  if (typeof result.user === "string") {
    return {
      username: result.user,
      roles: result.roles ?? [],
      activeRole: result.active_role ?? null,
      securityContextVersion: result.security_context_version,
    };
  }
  return result.user;
}

// ── Component ────────────────────────────────────────────────

interface UserAuthFormProps extends React.HTMLAttributes<HTMLFormElement> {
  redirectTo?: string;
}

export function UserAuthForm({
  className,
  redirectTo,
  ...props
}: UserAuthFormProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [welcomeMessage, setWelcomeMessage] = useState<string | null>(null);
  const [setupToken, setSetupToken] = useState<string | null>(null);
  // Set when the admin required a password change: the credential is valid, but
  // the user must set a new password before entering LakeSpace.
  const [forcedChangeToken, setForcedChangeToken] = useState<string | null>(
    null,
  );
  const navigate = useNavigate();
  const { auth } = useAuthStore();

  function enterLakeSpace(result: LoginResult, message: string) {
    if (result.status !== "AUTHENTICATED" || !result.access_token || !result.user) {
      toast.error("Please sign in again to continue.");
      setSetupToken(null);
      setForcedChangeToken(null);
      return;
    }
    auth.setAccessToken(result.access_token);
    auth.setUser(getAuthUser(result));
    setWelcomeMessage(message);
  }

  const openWorkspace = useCallback(async () => {
    try {
      await navigate({ to: getSafeRedirectPath(redirectTo), replace: true });
      toast.success(welcomeMessage);
    } catch {
      setWelcomeMessage(null);
      toast.error("Could not open your workspace. Please sign in again.");
    }
  }, [navigate, redirectTo, welcomeMessage]);

  // ── Login form ──
  const loginForm = useForm<z.infer<typeof loginSchema>>({
    resolver: zodResolver(loginSchema),
    defaultValues: { username: "", password: "" },
  });

  // ── Setup form ──
  const setupForm = useForm<z.infer<typeof setupSchema>>({
    resolver: zodResolver(setupSchema),
    defaultValues: { newPassword: "", confirmPassword: "" },
  });

  // ── Login submit ──
  async function onLoginSubmit(data: z.infer<typeof loginSchema>) {
    setIsLoading(true);
    try {
      const res = await fetch("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: data.username,
          password: data.password,
        }),
      });

      if (res.status === 401) {
        toast.error("Invalid username or password.");
        setIsLoading(false);
        return;
      }

      if (!res.ok) {
        const err = await res.json().catch(() => ({ detail: res.statusText }));
        toast.error(err.detail || "Login failed.");
        setIsLoading(false);
        return;
      }

      const result = (await res.json()) as LoginResult;

      if (result.status === "SETUP_REQUIRED") {
        // Switch to setup form
        setSetupToken(result.access_token);
        toast.info("First login — please set a new password.");
      } else if (result.status === "PASSWORD_CHANGE_REQUIRED") {
        // The password is valid, but the administrator requires a change before
        // first use. Store the session token so the change request is authorized.
        setForcedChangeToken(result.access_token);
        toast.info("Please set a new password before continuing.");
      } else if (result.status === "AUTHENTICATED") {
        enterLakeSpace(result, `Welcome back, ${data.username}.`);
      }
    } catch {
      toast.error("Network error. Please try again.");
    } finally {
      setIsLoading(false);
    }
  }

  // ── Setup submit ──
  async function onSetupSubmit(data: z.infer<typeof setupSchema>) {
    setIsLoading(true);
    try {
      const res = await fetch("/api/v1/auth/setup", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${setupToken}`,
        },
        body: JSON.stringify({
          new_password: data.newPassword,
          confirm_password: data.confirmPassword,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ detail: res.statusText }));
        toast.error(err.detail || "Setup failed.");
        setIsLoading(false);
        return;
      }

      const result = await res.json();

      if (result.status === "SETUP_COMPLETE") {
        // Now login with the new password
        const loginRes = await fetch("/api/v1/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: loginForm.getValues("username"),
            password: data.newPassword,
          }),
        });

        if (loginRes.ok) {
          const loginResult = (await loginRes.json()) as LoginResult;
          enterLakeSpace(loginResult, "Password changed. Welcome to LakeSpace.");
        } else {
          toast.error(
            "Password changed but login failed. Please log in manually.",
          );
          setSetupToken(null);
        }
      }
    } catch {
      toast.error("Network error. Please try again.");
    } finally {
      setIsLoading(false);
    }
  }

  // ── Forced password change submit ────────────────────────
  async function onForcedChangeSubmit(data: z.infer<typeof setupSchema>) {
    setIsLoading(true);
    try {
      const res = await fetch("/api/v1/auth/change-password", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${forcedChangeToken}`,
        },
        body: JSON.stringify({
          current_password: loginForm.getValues("password"),
          new_password: data.newPassword,
          confirm_password: data.confirmPassword,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ detail: res.statusText }));
        toast.error(err.detail || "Could not change the password.");
        setIsLoading(false);
        return;
      }

      // The change clears the flag server-side; log in with the new password so
      // the session carries the new credential.
      const loginRes = await fetch("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: loginForm.getValues("username"),
          password: data.newPassword,
        }),
      });
      if (loginRes.ok) {
        const loginResult = (await loginRes.json()) as LoginResult;
        enterLakeSpace(loginResult, "Password changed. Welcome to LakeSpace.");
      } else {
        toast.error(
          "Password changed but login failed. Please log in manually.",
        );
        setForcedChangeToken(null);
      }
    } catch {
      toast.error("Network error. Please try again.");
    } finally {
      setIsLoading(false);
    }
  }

  if (welcomeMessage) {
    return <SignInSplash onReady={openWorkspace} />;
  }

  // ── Render: Forced password change ───────────────────────
  if (forcedChangeToken) {
    return (
      <Form {...setupForm}>
        <form
          key="forced-change-form"
          onSubmit={setupForm.handleSubmit(onForcedChangeSubmit)}
          className={cn("grid gap-4", className)}
          {...props}
        >
          <div className="rounded-md bg-muted px-3 py-2 type-caption text-ink-secondary">
            Your administrator requires a new password before first use.{" "}
            {PASSWORD_HISTORY_NOTE}
          </div>
          <FormField
            control={setupForm.control}
            name="newPassword"
            render={({ field }) => (
              <FormItem>
                <FormLabel>New password</FormLabel>
                <FormControl>
                  <PasswordInput
                    autoComplete="new-password"
                    className="h-8"
                    placeholder="Enter new password"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={setupForm.control}
            name="confirmPassword"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Confirm password</FormLabel>
                <FormControl>
                  <PasswordInput
                    autoComplete="new-password"
                    className="h-8"
                    placeholder="Confirm new password"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <Button size="lg" className="h-8 w-full" disabled={isLoading}>
            {isLoading ? <Loader2 className="animate-spin" /> : null}
            Change password
          </Button>
        </form>
      </Form>
    );
  }

  // ── Render: Setup form ───────────────────────────────────
  if (setupToken) {
    return (
      <Form {...setupForm}>
        <form
          key="setup-form"
          onSubmit={setupForm.handleSubmit(onSetupSubmit)}
          className={cn("grid gap-4", className)}
          {...props}
        >
          <div className="rounded-md bg-muted px-3 py-2 type-caption text-ink-secondary">
            This is the first sign-in. Set a new administrator password.
          </div>
          <FormField
            control={setupForm.control}
            name="newPassword"
            render={({ field }) => (
              <FormItem>
                <FormLabel>New password</FormLabel>
                <FormControl>
                  <PasswordInput
                    autoComplete="new-password"
                    className="h-8"
                    placeholder="Enter new password"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={setupForm.control}
            name="confirmPassword"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Confirm password</FormLabel>
                <FormControl>
                  <PasswordInput
                    autoComplete="new-password"
                    className="h-8"
                    placeholder="Confirm new password"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <Button size="lg" className="h-8 w-full" disabled={isLoading}>
            {isLoading ? <Loader2 className="animate-spin" /> : null}
            Set password
          </Button>
        </form>
      </Form>
    );
  }

  // ── Render: Login form ───────────────────────────────────
  return (
    <Form {...loginForm}>
      <form
        onSubmit={loginForm.handleSubmit(onLoginSubmit)}
        className={cn("grid gap-4", className)}
        {...props}
      >
        <FormField
          control={loginForm.control}
          name="username"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Username</FormLabel>
              <FormControl>
                <Input
                  autoComplete="username"
                  autoFocus
                  className="h-8"
                  placeholder="Enter your username"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={loginForm.control}
          name="password"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Password</FormLabel>
              <FormControl>
                <PasswordInput
                  autoComplete="current-password"
                  className="h-8"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button size="lg" className="h-8 w-full" disabled={isLoading}>
          {isLoading ? <Loader2 className="animate-spin" /> : null}
          Sign in
        </Button>
      </form>
    </Form>
  );
}
