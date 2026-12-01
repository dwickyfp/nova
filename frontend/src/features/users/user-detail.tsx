import { type ReactNode, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  ChevronLeft,
  KeyRound,
  Plus,
  RefreshCw,
  UserCog,
  UserMinus,
} from "lucide-react";
import { usePageBreadcrumb } from "@/components/layout/page-breadcrumb";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import {
  LakeEmpty,
  LakePage,
  SectionHeading,
  Segmented,
  SkeletonRows,
  TableCard,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
} from "@/features/monitoring/components/lake-kit";
import { RowMenu } from "@/features/monitoring/components/lake-overlays";
import {
  ResetPasswordDialog,
  RoleActionDialog,
  type AccessDialogUser,
  type RoleActionState,
} from "./components/user-access-dialogs";

type DefaultRoleMode = "explicit" | "all" | "none";

type UserDetailResponse = {
  username: string;
  host: string;
  identity: string;
  is_protected: boolean;
  roles: string[];
  default_roles: string[];
  default_role_mode: DefaultRoleMode;
  auth_plugin: string | null;
  auth_mode: string;
  password_enabled: boolean;
  last_login: string | null;
  properties: Record<string, string>;
  news_enabled?: boolean;
};

function formatLastLogin(value: string | null) {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function DetailField({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex min-h-7 items-center gap-3">
      <dt className="w-[110px] shrink-0 type-body text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 truncate type-body text-foreground">{value}</dd>
    </div>
  );
}

export function UserDetailPage({ username }: { username: string }) {
  const navigate = useNavigate();
  const [searchQuery, setSearchQuery] = useState("");
  const [roleTypeFilter, setRoleTypeFilter] = useState<"all" | "default" | "other">("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [resetOpen, setResetOpen] = useState(false);
  const [roleAction, setRoleAction] = useState<RoleActionState | null>(null);
  usePageBreadcrumb(["Users", username]);

  const detailQuery = useQuery<UserDetailResponse>({
    queryKey: ["user-detail", username],
    queryFn: () =>
      api.get<UserDetailResponse>(
        `/users/${encodeURIComponent(username)}/detail`,
      ),
  });

  const detail = detailQuery.data;
  const rolesQuery = useQuery<{ roles: { name: string }[] }>({
    queryKey: ["user-admin-roles"],
    queryFn: () => api.get<{ roles: { name: string }[] }>("/users/roles"),
    enabled: Boolean(detail) && !detail?.is_protected,
  });
  const roleOptions = useMemo(
    () =>
      (rolesQuery.data?.roles ?? [])
        .map((role) => role.name)
        .filter((name) => name.toLowerCase() !== "root"),
    [rolesQuery.data],
  );
  const accessUser: AccessDialogUser | null = detail
    ? {
        username: detail.username,
        host: detail.host,
        identity: detail.identity,
        roles: detail.roles,
        defaultRoles: detail.default_roles,
      }
    : null;
  const news = useMutation({
    mutationFn: (enabled: boolean) =>
      api.put(
        `/users/${encodeURIComponent(username)}?host=${encodeURIComponent(detail?.host ?? "%")}`,
        { news_enabled: enabled },
      ),
    onSuccess: (_result, enabled) => {
      toast.success(enabled ? "News switched on for this user" : "News switched off for this user");
      void detailQuery.refetch();
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "News access could not be changed"),
  });
  const filteredRoles = useMemo(() => {
    const roles = detail?.roles ?? [];
    const query = searchQuery.trim().toLowerCase();
    return roles.filter((role) => {
      const isDefault = detail?.default_roles.includes(role) ?? false;
      if (roleTypeFilter === "default" && !isDefault) return false;
      if (roleTypeFilter === "other" && isDefault) return false;
      return !query || role.toLowerCase().includes(query);
    });
  }, [detail?.default_roles, detail?.roles, roleTypeFilter, searchQuery]);

  const total = filteredRoles.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(page, totalPages);
  const visibleRoles = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return filteredRoles.slice(start, start + pageSize);
  }, [currentPage, filteredRoles, pageSize]);
  const defaultCount = detail?.default_roles.length ?? 0;

  return (
    <LakePage
      back={
        <Button
          variant="outline"
          size="icon-sm"
          className="mt-1 self-start"
          aria-label="Back to users"
          onClick={() => navigate({ to: "/users" })}
        >
          <ChevronLeft />
        </Button>
      }
      title={detail?.username ?? username}
      badge={
        detail ? (
          <StatusBadge tone={detail.is_protected ? "neutral" : "success"}>
            {detail.is_protected ? "Protected" : "Active"}
          </StatusBadge>
        ) : null
      }
      description={
        detail
          ? (detail.last_login ? `Last signed in ${formatLastLogin(detail.last_login)}` : "Never signed in")
          : "User detail and granted roles."
      }
      actions={
        <>
          <Button
            variant="outline"
            size="icon"
            aria-label="Refresh"
            disabled={detailQuery.isFetching}
            onClick={() => void detailQuery.refetch()}
          >
            <RefreshCw className={cn(detailQuery.isFetching && "animate-spin")} />
          </Button>
          {detail && !detail.is_protected ? (
            <>
              <Button variant="outline" onClick={() => setResetOpen(true)}>
                <KeyRound />
                Reset password
              </Button>
              <Button
                onClick={() =>
                  accessUser &&
                  setRoleAction({ mode: "grant", user: accessUser, role: "" })
                }
              >
                <Plus />
                Grant role
              </Button>
            </>
          ) : null}
        </>
      }
    >
      {detailQuery.isLoading ? (
        <SkeletonRows rows={5} label="Loading user detail" />
      ) : detailQuery.error ? (
        <div role="alert" className="rounded-xl border border-border">
          <LakeEmpty
            icon={AlertCircle}
            title="Could not load this user"
            description={
              detailQuery.error instanceof Error
                ? detailQuery.error.message
                : "Failed to load user detail"
            }
            action={
              <Button
                variant="outline"
                onClick={() => {
                  toast.dismiss();
                  void detailQuery.refetch();
                }}
              >
                Retry
              </Button>
            }
          />
        </div>
      ) : detail ? (
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
          <section
            aria-labelledby="user-profile-heading"
            className="flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5"
          >
            <h2 id="user-profile-heading" className="type-title-section text-foreground">
              Profile
            </h2>
            <dl className="flex flex-col">
              <DetailField label="Login name" value={detail.username} />
              <DetailField label="Host" value={<span className="type-mono">{detail.host}</span>} />
              <DetailField
                label="Default role"
                value={
                  detail.default_role_mode === "all"
                    ? "All granted roles"
                    : detail.default_roles.length
                      ? detail.default_roles.join(", ")
                      : "None"
                }
              />
              <DetailField label="Sign-in" value={detail.auth_mode || detail.auth_plugin || "—"} />
              <DetailField label="Last sign-in" value={formatLastLogin(detail.last_login)} />
              <div className="flex min-h-7 items-center gap-3">
                <dt className="w-[110px] shrink-0 type-body text-muted-foreground">
                  Studio News
                </dt>
                <dd className="flex min-w-0 flex-1 items-center gap-2">
                  <Switch
                    checked={detail.news_enabled === true}
                    disabled={news.isPending}
                    onCheckedChange={(enabled) => news.mutate(enabled)}
                    aria-label={`Studio News for ${detail.username}`}
                  />
                  <StatusBadge tone={detail.news_enabled ? "success" : "neutral"}>
                    {detail.news_enabled ? "On" : "Off"}
                  </StatusBadge>
                </dd>
              </div>
            </dl>
            <p className="type-caption text-muted-foreground">
              Studio News shows the News page in Studio. Stories still follow the
              user&apos;s data access.
            </p>
          </section>

          <section aria-labelledby="user-roles-heading" className="flex min-w-0 flex-col gap-3">
            <SectionHeading
              title={<span id="user-roles-heading">Roles</span>}
              count={detail.roles.length}
              description="Only the default role is active at sign-in. Others are switched to from the role menu."
            />
            {detail.roles.length > 10 ? (
              <Toolbar>
                <ToolbarSearch
                  value={searchQuery}
                  onChange={(value) => {
                    setSearchQuery(value);
                    setPage(1);
                  }}
                  placeholder="Search roles"
                />
                <Segmented
                  label="Assignment"
                  items={[
                    { value: "all", label: "All", count: detail.roles.length },
                    { value: "default", label: "Default", count: defaultCount },
                    { value: "other", label: "Other", count: detail.roles.length - defaultCount },
                  ]}
                  value={roleTypeFilter}
                  onChange={(value) => {
                    setRoleTypeFilter(value);
                    setPage(1);
                  }}
                />
              </Toolbar>
            ) : null}
            <TableCard className="relative">
              {visibleRoles.length === 0 ? (
                <LakeEmpty
                  icon={UserCog}
                  title={detail.roles.length === 0 ? "No roles granted" : "No roles match"}
                  description={
                    detail.roles.length === 0
                      ? "Grant a role to give this user access."
                      : "Clear the search to list every role."
                  }
                />
              ) : (
                <>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="ps-2.5">Role</TableHead>
                        <TableHead className="w-[140px]">Default</TableHead>
                        <TableHead className="w-10 pe-2.5">
                          <span className="sr-only">Actions</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {visibleRoles.map((role) => (
                        <TableRow key={role}>
                          <TableCell className="ps-2.5">
                            <span className="flex items-center gap-2">
                              <UserCog aria-hidden="true" className="size-[13px] text-muted-foreground" />
                              <span className="truncate">{role}</span>
                            </span>
                          </TableCell>
                          <TableCell>
                            {detail.default_roles.includes(role) ? (
                              <StatusBadge tone="info">Default</StatusBadge>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell className="pe-2.5 text-end">
                            {detail.is_protected || !accessUser ? null : (
                              <RowMenu label={`Actions for ${role}`}>
                                <DropdownMenuItem
                                  variant="destructive"
                                  onSelect={() =>
                                    setRoleAction({ mode: "revoke", user: accessUser, role })
                                  }
                                >
                                  <UserMinus />
                                  Revoke role
                                </DropdownMenuItem>
                              </RowMenu>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  {total > pageSize ? (
                    <TableFooterBar
                      page={currentPage}
                      pageSize={pageSize}
                      total={total}
                      onPageChange={setPage}
                      onPageSizeChange={(value) => {
                        setPageSize(value);
                        setPage(1);
                      }}
                    />
                  ) : null}
                </>
              )}
            </TableCard>
          </section>
        </div>
      ) : null}
      <ResetPasswordDialog
        user={resetOpen ? accessUser : null}
        onClose={() => setResetOpen(false)}
      />
      <RoleActionDialog
        state={roleAction}
        onStateChange={setRoleAction}
        roleOptions={roleOptions}
        onDone={() => void detailQuery.refetch()}
      />
    </LakePage>
  );
}
