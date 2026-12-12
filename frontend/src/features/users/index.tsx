import { NEW_PASSWORD_RULE, validNewPassword } from "@/lib/new-password";
import { Switch } from "@/components/ui/switch";
import { LOCK_CUTOVER_NOTE, useAccountLock, type LockableUser } from "./account-lock";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { useAstroSurface } from "@/features/assistant/astro-surface-hook";
import { choiceOf, defineAstroCapability } from "@/features/assistant/surface-registry";
import {
  Database,
  Download,
  ExternalLink,
  KeyRound,
  Lock,
  MoreHorizontal,
  Plus,
  SearchX,
  Shield,
  Trash2,
  UserCog,
  UserPlus,
  Users as UsersIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { SimpleTableViewport } from "@/components/data-table/simple-table-controls";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  ResetPasswordDialog,
  RoleActionDialog,
  type RoleActionState,
} from "./components/user-access-dialogs";
import { RoleTagsPicker } from "./components/role-tags-picker";
import { DrawerTitleRow } from "@/features/monitoring/components/lake-overlays";
import {
  FilterPopover,
  IconTile,
  InitialsAvatar,
  LakeEmpty,
  PageTitle,
  Segmented,
  SkeletonRows,
  TableCard,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
} from "@/features/monitoring/components/lake-kit";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { api } from "@/lib/api-client";


type DefaultRoleMode = "explicit" | "all" | "none";
type PrivilegeScope =
  "SYSTEM" | "CATALOG" | "DATABASE" | "TABLE" | "VIEW" | "MATERIALIZED VIEW";
type SelectorMode = "specific" | "all_databases" | "all_in_database";

type AdminUser = LockableUser & {
  display_name?: string;
  is_service?: boolean;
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
};

type RoleSummary = {
  name: string;
  is_builtin: boolean;
  is_protected: boolean;
  is_mutable: boolean;
};

type RolePrivilege = {
  GRANTEE?: string;
  OBJECT_CATALOG?: string | null;
  OBJECT_DATABASE?: string | null;
  OBJECT_NAME?: string | null;
  OBJECT_TYPE?: string | null;
  PRIVILEGE_TYPE?: string | null;
  IS_GRANTABLE?: string | null;
};

type RoleDetail = {
  name: string;
  is_builtin: boolean;
  is_protected: boolean;
  is_mutable: boolean;
  privileges: RolePrivilege[];
  grants: string[];
  members: {
    users: Array<{ username: string; host: string; identity: string }>;
    nested_roles: string[];
    parent_roles: string[];
  };
};

type UserAuthDetail = {
  username: string;
  host: string;
  identity: string;
  password_enabled: boolean;
  auth_plugin: string | null;
  auth_mode: string;
  plugin_user: string | null;
};

type UserDefaultRolesDetail = {
  username: string;
  host: string;
  identity: string;
  mode: DefaultRoleMode;
  roles: string[];
};

type UserDetail = {
  properties: Record<string, string>;
  grants: string[];
  authentication: UserAuthDetail;
  defaultRoles: UserDefaultRolesDetail;
};

type UserFormState = {
  displayName: string;
  requireChange: boolean;
  news: boolean;
  username: string;
  password: string;
  confirmPassword: string;
  host: string;
  grantedRoles: string[];
  defaultRole: string;
  defaultRoleMode: DefaultRoleMode;
  defaultRoles: string[];
  maxUserConnections: string;
  catalog: string;
  database: string;
  sessionProperties: string;
};

type RolePrivilegeFormState = {
  scope: PrivilegeScope;
  privilege: string;
  selectorMode: SelectorMode;
  catalog: string;
  database: string;
  objectName: string;
  withGrantOption: boolean;
};

const PAGE_SIZE = 6;
const DEFAULT_USER_FORM: UserFormState = {
  displayName: "", requireChange: true, news: false,
  username: "",
  password: "",
  confirmPassword: "",
  host: "%",
  grantedRoles: [],
  defaultRole: "",
  defaultRoleMode: "none",
  defaultRoles: [],
  maxUserConnections: "",
  catalog: "",
  database: "",
  sessionProperties: "",
};
const PRIVILEGE_OPTIONS: Record<PrivilegeScope, string[]> = {
  SYSTEM: [
    "GRANT",
    "NODE",
    "CREATE RESOURCE",
    "PLUGIN",
    "FILE",
    "BLACKLIST",
    "OPERATE",
    "CREATE EXTERNAL CATALOG",
    "REPOSITORY",
    "CREATE RESOURCE GROUP",
    "CREATE GLOBAL FUNCTION",
    "CREATE STORAGE VOLUME",
    "SECURITY",
    "ALL",
  ],
  CATALOG: ["USAGE", "CREATE DATABASE", "DROP", "ALTER", "ALL"],
  DATABASE: [
    "ALTER",
    "DROP",
    "CREATE TABLE",
    "CREATE VIEW",
    "CREATE FUNCTION",
    "CREATE MATERIALIZED VIEW",
    "ALL",
  ],
  TABLE: [
    "ALTER",
    "DROP",
    "SELECT",
    "INSERT",
    "UPDATE",
    "EXPORT",
    "DELETE",
    "ALL",
  ],
  VIEW: ["SELECT", "ALTER", "DROP", "ALL"],
  "MATERIALIZED VIEW": ["SELECT", "ALTER", "REFRESH", "DROP", "ALL"],
};
const DEFAULT_PRIVILEGE_FORM: RolePrivilegeFormState = {
  scope: "SYSTEM",
  privilege: PRIVILEGE_OPTIONS.SYSTEM[0],
  selectorMode: "specific",
  catalog: "",
  database: "",
  objectName: "",
  withGrantOption: false,
};

function parseSessionProperties(value: string) {
  const sessionProperties: Record<string, string> = {};
  const clearKeys: string[] = [];

  for (const rawLine of value.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const [keyPart, ...rest] = line.split("=");
    const key = keyPart.trim();
    if (!key) continue;
    const normalizedKey = key.startsWith("session.") ? key : `session.${key}`;
    const parsedValue = rest.join("=").trim();
    if (parsedValue) {
      sessionProperties[normalizedKey] = parsedValue;
    } else {
      clearKeys.push(normalizedKey);
    }
  }

  return { sessionProperties, clearKeys };
}

function formatLastLogin(value: string | null, now = new Date()) {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const time = date.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (date >= startOfToday) return `Today ${time}`;
  const startOfYesterday = new Date(startOfToday);
  startOfYesterday.setDate(startOfYesterday.getDate() - 1);
  if (date >= startOfYesterday) return "Yesterday";
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

const AUTH_MODE_LABELS: Record<string, string> = {
  native_password: "Password",
  mysql_native_password: "Password",
  ldap_simple: "LDAP",
  jwt: "JWT",
  oauth2: "OAuth 2",
  none: "No password",
};

function authModeLabel(user: { auth_mode: string; host: string }) {
  const mode = AUTH_MODE_LABELS[user.auth_mode] ?? user.auth_mode;
  return user.host && user.host !== "%" ? `${mode} · from ${user.host}` : mode;
}

function csvCell(value: string) {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function detailGrantLabel(grantable: string | null | undefined) {
  return String(grantable).toUpperCase() === "YES" ? "Grantable" : "Granted";
}

function objectDescriptor(privilege: RolePrivilege) {
  const scope = privilege.OBJECT_TYPE ?? "SYSTEM";
  if (scope === "SYSTEM") return "Cluster-wide";
  if (scope === "CATALOG") return privilege.OBJECT_CATALOG ?? "Catalog";
  if (scope === "DATABASE") return privilege.OBJECT_DATABASE ?? "All databases";

  const database = privilege.OBJECT_DATABASE;
  const objectName = privilege.OBJECT_NAME;
  if (database && objectName) return `${database}.${objectName}`;
  if (database) return `All in ${database}`;
  return "All databases";
}

function InlineCheckboxList({
  options,
  values,
  onToggle,
  emptyLabel,
}: {
  options: string[];
  values: string[];
  onToggle: (value: string) => void;
  emptyLabel: string;
}) {
  if (options.length === 0) {
    return (
      <div className="rounded-lg border border-border px-3 py-4 type-body text-muted-foreground">
        {emptyLabel}
      </div>
    );
  }

  return (
    <ScrollArea className="h-36 rounded-lg border">
      <div className="space-y-2 p-3">
        {options.map((option) => {
          const checked = values.includes(option);
          return (
            <label
              key={option}
              className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 hover:bg-muted/50"
            >
              <Checkbox
                checked={checked}
                onCheckedChange={() => onToggle(option)}
              />
              <span className="text-sm">{option}</span>
            </label>
          );
        })}
      </div>
    </ScrollArea>
  );
}

/** The access filter values; empty shows everyone. */
const USER_ACCESS_FILTERS = ["", "Active", "Locked", "Service"] as const;

export function Users() {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [roles, setRoles] = useState<RoleSummary[]>([]);
  const [databases, setDatabases] = useState<string[]>([]);
  const [searchUsers, setSearchUsers] = useState("");
  const [userAccessFilter, setUserAccessFilter] = useState("");
  const [defaultRoleFilter, setDefaultRoleFilter] = useState<string[]>([]);
  const [usersPage, setUsersPage] = useState(1);
  const [usersPageSize, setUsersPageSize] = useState(PAGE_SIZE);
  const [createUserOpen, setCreateUserOpen] = useState(false);
  const [createRoleOpen, setCreateRoleOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<AdminUser | null>(null);
  const [deletingUser, setDeletingUser] = useState<AdminUser | null>(null);
  const [deleteUserSubmitting, setDeleteUserSubmitting] = useState(false);
  const [resetPasswordUser, setResetPasswordUser] = useState<AdminUser | null>(
    null,
  );
  const [roleActionState, setRoleActionState] =
    useState<RoleActionState | null>(null);
  const [userDetail, setUserDetail] = useState<UserDetail | null>(null);
  const [userDetailLoading] = useState(false);
  const [userForm, setUserForm] = useState<UserFormState>(DEFAULT_USER_FORM);
  const [userSubmitting, setUserSubmitting] = useState(false);
  const [roleFormName, setRoleFormName] = useState("");
  const [roleSubmitting, setRoleSubmitting] = useState(false);
  const [editingRole, setEditingRole] = useState<RoleSummary | null>(null);
  const [roleDetail, setRoleDetail] = useState<RoleDetail | null>(null);
  const [roleDetailLoading] = useState(false);
  const [privilegeForm, setPrivilegeForm] = useState<RolePrivilegeFormState>(
    DEFAULT_PRIVILEGE_FORM,
  );
  const [memberUserIdentity, setMemberUserIdentity] = useState("");
  const [memberRoleName, setMemberRoleName] = useState("");
  const [objectOptions, setObjectOptions] = useState<string[]>([]);

  const visibleUsersList = users;
  const [selectedUsers, setSelectedUsers] = useState<Set<string>>(new Set());
  const visibleRolesList = useMemo(
    () => roles.filter((role) => role.name.toLowerCase() !== "root"),
    [roles],
  );

  const userIdentities = useMemo(
    () =>
      visibleUsersList.map((user) => ({
        label: `${user.username}@${user.host}`,
        value: `${user.username}@@${user.host}`,
      })),
    [visibleUsersList],
  );

  const [defaultFor, setDefaultFor] = useState<AdminUser | null>(null);
  const [newDefault, setNewDefault] = useState("");
  async function saveDefaultRole() {
    if (!defaultFor || !newDefault) return;
    setUserSubmitting(true);
    try {
      await api.put(`/users/${encodeURIComponent(defaultFor.username)}?host=${encodeURIComponent(defaultFor.host)}`,
        {default_role_mode: "explicit", default_roles: [newDefault]});
      setDefaultFor(null);
      await loadBaseData(false);
      toast.success("Default role changed");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not change the default role");
    } finally {
      setUserSubmitting(false);
    }
  }
  const accountLock = useAccountLock(() => void loadBaseData(false));

  async function loadBaseData(showLoader = true) {
    if (showLoader) setLoading(true);
    else setRefreshing(true);

    try {
      const [usersResponse, rolesResponse, databasesResponse] =
        await Promise.all([
          api.get<{ users: AdminUser[] }>("/users"),
          api.get<{ roles: RoleSummary[] }>("/users/roles"),
          api.get<{ databases: string[] }>("/users/databases"),
        ]);

      setUsers(usersResponse.users ?? []);
      setRoles(rolesResponse.roles ?? []);
      setDatabases(databasesResponse.databases ?? []);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to load administrator data",
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void loadBaseData(true);
  }, []);

  useEffect(() => {
    if (
      privilegeForm.scope === "SYSTEM" ||
      privilegeForm.scope === "DATABASE" ||
      privilegeForm.scope === "CATALOG"
    ) {
      setObjectOptions([]);
      return;
    }
    if (!privilegeForm.database) {
      setObjectOptions([]);
      return;
    }

    let isCancelled = false;

    async function loadObjects() {
      try {
        if (privilegeForm.scope === "TABLE") {
          const response = await api.get<{
            tables: Array<{ name: string } | string>;
          }>(
            `/objects/databases/${encodeURIComponent(privilegeForm.database)}/tables`,
          );
          if (!isCancelled) {
            const tables = (response.tables ?? []).map((entry) =>
              typeof entry === "string" ? entry : entry.name,
            );
            setObjectOptions(tables);
          }
          return;
        }

        if (privilegeForm.scope === "VIEW") {
          const response = await api.get<{
            views: Array<{ name: string } | string>;
          }>(
            `/objects/databases/${encodeURIComponent(privilegeForm.database)}/views`,
          );
          if (!isCancelled) {
            const views = (response.views ?? []).map((entry) =>
              typeof entry === "string" ? entry : entry.name,
            );
            setObjectOptions(views);
          }
          return;
        }

        const response = await api.get<{
          materialized_views: Array<{ name: string } | string>;
        }>(
          `/objects/databases/${encodeURIComponent(privilegeForm.database)}/objects?type=materialized_view`,
        );
        if (!isCancelled) {
          const materializedViews = (response.materialized_views ?? []).map(
            (entry) => (typeof entry === "string" ? entry : entry.name),
          );
          setObjectOptions(materializedViews);
        }
      } catch {
        if (!isCancelled) setObjectOptions([]);
      }
    }

    void loadObjects();

    return () => {
      isCancelled = true;
    };
  }, [privilegeForm.database, privilegeForm.scope]);

  const filteredUsers = useMemo(() => {
    const query = searchUsers.trim().toLowerCase();
    return visibleUsersList.filter((user) => {
      if (userAccessFilter === "Active" && (user.locked || user.is_service)) return false;
      if (userAccessFilter === "Locked" && !user.locked) return false;
      if (userAccessFilter === "Service" && !user.is_service) return false;
      if (
        defaultRoleFilter.length &&
        !user.default_roles.some((role) => defaultRoleFilter.includes(role))
      )
        return false;
      if (!query) return true;
      return [
        user.username,
        user.host,
        user.auth_mode,
        user.roles.join(" "),
        user.default_roles.join(" "),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query);
    });
  }, [defaultRoleFilter, searchUsers, userAccessFilter, visibleUsersList]);

  const defaultRoleOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const user of visibleUsersList)
      for (const role of user.default_roles)
        counts.set(role, (counts.get(role) ?? 0) + 1);
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([value, count]) => ({ value, count }));
  }, [visibleUsersList]);

  const hasUserFilters = Boolean(
    searchUsers || userAccessFilter || defaultRoleFilter.length,
  );
  const passwordMismatch =
    userForm.confirmPassword.length > 0 &&
    userForm.password !== userForm.confirmPassword;

  function handleExportUsers() {
    const rows = [
      ["user", "host", "default_role", "other_roles", "last_sign_in", "protected"],
      ...filteredUsers.filter(user => !selectedUsers.size || selectedUsers.has(user.identity)).map((user) => [
        user.username,
        user.host,
        user.default_roles.join(" "),
        user.roles.filter((role) => !user.default_roles.includes(role)).join(" "),
        user.last_login ?? "",
        user.is_protected ? "yes" : "no",
      ]),
    ];
    const blob = new Blob(
      [rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n"],
      { type: "text/csv" },
    );
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "users.csv";
    link.click();
    URL.revokeObjectURL(url);
  }

  useAstroSurface({
    id: "users.list",
    route: "/users",
    title: "Users",
    context: () => ({
      view: {
        filters: { search: searchUsers, access: userAccessFilter },
        filterOptions: { access: USER_ACCESS_FILTERS },
        summary: { shown: filteredUsers.length, total: visibleUsersList.length },
      },
    }),
    capabilities: [
      defineAstroCapability({
        name: "surface.refresh", risk: "safe", argsSchema: z.object({}),
        execute: () => loadBaseData(false),
      }),
      defineAstroCapability({
        name: "surface.set_filter", risk: "safe",
        argsSchema: z.object({
          filter: z.enum(["search", "access"]),
          value: z.string().max(120),
        }),
        execute: ({ filter, value }) => {
          if (filter === "access")
            setUserAccessFilter(choiceOf(value, USER_ACCESS_FILTERS, "access filter"));
          else setSearchUsers(value);
          setUsersPage(1);
        },
      }),
      defineAstroCapability({
        name: "surface.select", risk: "safe", mayChangeSurface: true,
        argsSchema: z.object({ id: z.string().min(1).max(160) }),
        execute: ({ id }) => {
          if (!visibleUsersList.some((user) => user.username === id))
            throw new Error("User is not in the current list");
          return navigate({ to: "/users/$username", params: { username: id } });
        },
      }),
    ],
    suggestedActions: [
      { label: "Find a user", prompt: "Help me find a user and see their roles." },
      { label: "Give access", prompt: "How do I give a user access to a database?" },
    ],
  });

  const usersPageCount = Math.ceil(filteredUsers.length / usersPageSize);

  useEffect(() => {
    setUsersPage((current) =>
      Math.min(Math.max(current, 1), Math.max(usersPageCount, 1)),
    );
  }, [usersPageCount]);

  const visibleUsers = useMemo(() => {
    const start = (usersPage - 1) * usersPageSize;
    return filteredUsers.slice(start, start + usersPageSize);
  }, [filteredUsers, usersPage, usersPageSize]);

  async function handleCreateUser() {
    if (!userForm.username.trim() || !userForm.password.trim()) {
      toast.error("Username and password are required");
      return;
    }
    if (!validNewPassword(userForm.password)) {
      toast.error(NEW_PASSWORD_RULE);
      return;
    }
    if (userForm.password !== userForm.confirmPassword) {
      toast.error("Password confirmation does not match");
      return;
    }

    const { sessionProperties } = parseSessionProperties(
      userForm.sessionProperties,
    );
    const selectedRole = userForm.defaultRole.trim();

    setUserSubmitting(true);
    try {
      await api.post("/users", {
        username: userForm.username.trim(),
        display_name: userForm.displayName.trim(), require_password_change: userForm.requireChange,
        news_enabled: userForm.news,
        password: userForm.password,
        host: "%",
        granted_roles: [
          ...(selectedRole ? [selectedRole] : []),
          ...userForm.grantedRoles.filter((role) => role !== selectedRole),
        ],
        default_role_mode: selectedRole ? "explicit" : "none",
        default_roles: selectedRole ? [selectedRole] : [],
        session_properties: sessionProperties,
      });
      toast.success("User created successfully");
      setCreateUserOpen(false);
      setUserForm(DEFAULT_USER_FORM);
      await loadBaseData(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to create user",
      );
    } finally {
      setUserSubmitting(false);
    }
  }

  async function handleUpdateUser() {
    if (!editingUser) return;
    if (userForm.password && !validNewPassword(userForm.password)) {
      toast.error(NEW_PASSWORD_RULE);
      return;
    }

    const originalRoles = new Set(editingUser.roles);
    const nextRoles = new Set(userForm.grantedRoles);
    const grantedRolesAdd = [...nextRoles].filter(
      (role) => !originalRoles.has(role),
    );
    const grantedRolesRemove = [...originalRoles].filter(
      (role) => !nextRoles.has(role),
    );
    const { sessionProperties, clearKeys } = parseSessionProperties(
      userForm.sessionProperties,
    );

    setUserSubmitting(true);
    try {
      await api.put(
        `/users/${encodeURIComponent(editingUser.username)}?host=${encodeURIComponent(editingUser.host)}`,
        {
          password: userForm.password || undefined,
          granted_roles_add: grantedRolesAdd,
          granted_roles_remove: grantedRolesRemove,
          default_role_mode: userForm.defaultRoleMode,
          default_roles:
            userForm.defaultRoleMode === "explicit"
              ? userForm.defaultRoles
              : [],
          max_user_connections: userForm.maxUserConnections
            ? Number(userForm.maxUserConnections)
            : null,
          catalog: userForm.catalog,
          database: userForm.database,
          session_properties: sessionProperties,
          clear_properties: clearKeys,
        },
      );
      toast.success("User updated successfully");
      setEditingUser(null);
      setUserDetail(null);
      await loadBaseData(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to update user",
      );
    } finally {
      setUserSubmitting(false);
    }
  }

  async function handleDeleteUser() {
    if (!deletingUser) return;

    setDeleteUserSubmitting(true);
    try {
      await api.delete(
        `/users/${encodeURIComponent(deletingUser.username)}?host=${encodeURIComponent(deletingUser.host)}`,
      );
      toast.success("User deleted");
      setDeletingUser(null);
      await loadBaseData(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to delete user",
      );
    } finally {
      setDeleteUserSubmitting(false);
    }
  }

  async function handleCreateRole() {
    if (!roleFormName.trim()) {
      toast.error("Role name is required");
      return;
    }

    setRoleSubmitting(true);
    try {
      await api.post("/users/roles", { role_name: roleFormName.trim() });
      toast.success("Role created successfully");
      setRoleFormName("");
      setCreateRoleOpen(false);
      await loadBaseData(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to create role",
      );
    } finally {
      setRoleSubmitting(false);
    }
  }

  async function refreshRoleDetail(roleName: string) {
    const detail = await api.get<RoleDetail>(
      `/users/roles/${encodeURIComponent(roleName)}`,
    );
    setRoleDetail(detail);
  }

  async function handleGrantRoleMember(memberType: "user" | "role") {
    if (!editingRole) return;

    try {
      if (memberType === "user") {
        if (!memberUserIdentity) {
          toast.error("Select a user identity first");
          return;
        }
        const [username, host] = memberUserIdentity.split("@@");
        await api.post(
          `/users/roles/${encodeURIComponent(editingRole.name)}/members`,
          {
            member_type: "user",
            member_name: username,
            host,
          },
        );
      } else {
        if (!memberRoleName) {
          toast.error("Select a role first");
          return;
        }
        await api.post(
          `/users/roles/${encodeURIComponent(editingRole.name)}/members`,
          {
            member_type: "role",
            member_name: memberRoleName,
          },
        );
      }

      toast.success("Role membership updated");
      await refreshRoleDetail(editingRole.name);
      await loadBaseData(false);
      setMemberUserIdentity("");
      setMemberRoleName("");
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to update role membership",
      );
    }
  }

  async function handleRevokeRoleMember(
    memberType: "user" | "role",
    memberName: string,
    host = "%",
  ) {
    if (!editingRole) return;
    try {
      await api.delete(
        `/users/roles/${encodeURIComponent(editingRole.name)}/members`,
        {
          member_type: memberType,
          member_name: memberName,
          host,
        },
      );
      toast.success("Role membership revoked");
      await refreshRoleDetail(editingRole.name);
      await loadBaseData(false);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to revoke role membership",
      );
    }
  }

  async function handleGrantPrivilege() {
    if (!editingRole) return;
    try {
      await api.post(
        `/users/roles/${encodeURIComponent(editingRole.name)}/privileges`,
        {
          privilege: privilegeForm.privilege,
          scope: privilegeForm.scope,
          selector_mode: privilegeForm.selectorMode,
          catalog: privilegeForm.catalog || null,
          database: privilegeForm.database || null,
          object_name: privilegeForm.objectName || null,
          with_grant_option: privilegeForm.withGrantOption,
        },
      );
      toast.success("Privilege granted");
      await refreshRoleDetail(editingRole.name);
      setPrivilegeForm({
        ...DEFAULT_PRIVILEGE_FORM,
        scope: privilegeForm.scope,
        privilege: PRIVILEGE_OPTIONS[privilegeForm.scope][0],
      });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to grant privilege",
      );
    }
  }

  async function handleRevokePrivilege(privilege: RolePrivilege) {
    if (!editingRole) return;
    const scope = (privilege.OBJECT_TYPE ?? "SYSTEM") as PrivilegeScope;
    const objectName = privilege.OBJECT_NAME ?? "";
    const database = privilege.OBJECT_DATABASE ?? "";

    let selectorMode: SelectorMode = "specific";
    if (scope === "DATABASE" && !database) selectorMode = "all_databases";
    if (scope !== "SYSTEM" && scope !== "CATALOG" && !objectName && database)
      selectorMode = "all_in_database";
    if (scope !== "SYSTEM" && scope !== "CATALOG" && !database && !objectName)
      selectorMode = "all_databases";

    try {
      await api.delete(
        `/users/roles/${encodeURIComponent(editingRole.name)}/privileges`,
        {
          privilege: privilege.PRIVILEGE_TYPE,
          scope,
          selector_mode: selectorMode,
          catalog: privilege.OBJECT_CATALOG ?? null,
          database: database || null,
          object_name: objectName || null,
        },
      );
      toast.success("Privilege revoked");
      await refreshRoleDetail(editingRole.name);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to revoke privilege",
      );
    }
  }

  function toggleRoleSelection(values: string[], role: string) {
    return values.includes(role)
      ? values.filter((item) => item !== role)
      : [...values, role];
  }

  const roleSelectionOptions = visibleRolesList.map((role) => role.name);
  const mutableRoleOptions = visibleRolesList
    .filter((role) => role.is_mutable)
    .map((role) => role.name);

  return (
    <>
      <Header>
        <PageTitle
          title="Users"
          description="People who can sign in, their default role and the roles they hold."
          actions={
            <>
              <Button
                variant="outline"
                onClick={handleExportUsers}
                disabled={loading || filteredUsers.length === 0}
              >
                <Download />
                Export
              </Button>
              <Button
                onClick={() => {
                  setUserForm(DEFAULT_USER_FORM);
                  setCreateUserOpen(true);
                }}
              >
                <UserPlus />
                Create user
              </Button>
            </>
          }
        />
      </Header>

      <Main className="flex flex-col gap-4">
        <Toolbar>
          <ToolbarSearch
            value={searchUsers}
            onChange={(value) => {
              setSearchUsers(value);
              setUsersPage(1);
            }}
            placeholder="Search name or role"
          />
          <Segmented
            label="Users"
            value={userAccessFilter || "All"}
            onChange={(value) => {
              setUserAccessFilter(value === "All" ? "" : value);
              setUsersPage(1);
            }}
            items={[
              { value: "All", label: "All", count: visibleUsersList.length },
              {value:"Active",label:"Active",count:users.filter(u => !u.locked && !u.is_service).length},
              {value:"Locked",label:"Locked",count:users.filter(u => u.locked).length},
              {value:"Service",label:"Service",count:users.filter(u => u.is_service).length},
            ]}
          />
          <FilterPopover
            label="Default role"
            searchPlaceholder="Search roles"
            mono
            options={defaultRoleOptions}
            value={defaultRoleFilter}
            onChange={(value) => {
              setDefaultRoleFilter(value);
              setUsersPage(1);
            }}
          />
        </Toolbar>

        <TableCard className="relative">
          {refreshing && !loading ? (
            <div
              role="status"
              className="absolute inset-x-0 top-0 z-10 h-0.5 animate-pulse bg-lake"
            >
              <span className="sr-only">Refreshing users</span>
            </div>
          ) : null}
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-11 ps-3"><Checkbox aria-label="Select visible users"
                  checked={visibleUsers.length > 0 && visibleUsers.every(u => selectedUsers.has(u.identity))}
                  onCheckedChange={checked => setSelectedUsers(current => {
                    const next = new Set(current);
                    for (const user of visibleUsers) { if (checked) next.add(user.identity); else next.delete(user.identity); }
                    return next;
                  })} /></TableHead>
                <TableHead className="ps-3">User</TableHead>
                <TableHead className="w-[150px]">Default role</TableHead>
                <TableHead className="w-[260px]">Other roles</TableHead>
                <TableHead className="w-[140px]">Last sign-in</TableHead>
                <TableHead className="w-[110px]">Status</TableHead>
                <TableHead className="w-[52px]">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={7} className="h-auto p-0">
                    <SkeletonRows rows={5} height={52} />
                  </TableCell>
                </TableRow>
              ) : visibleUsers.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={7} className="h-auto whitespace-normal">
                    {filteredUsers.length === 0 && hasUserFilters ? (
                      <LakeEmpty
                        icon={SearchX}
                        title="No users match these filters"
                        description="Clear the search or the filters to see every user."
                        action={
                          <Button
                            variant="outline"
                            onClick={() => {
                              setSearchUsers("");
                              setUserAccessFilter("");
                              setDefaultRoleFilter([]);
                              setUsersPage(1);
                            }}
                          >
                            Clear filters
                          </Button>
                        }
                      />
                    ) : (
                      <LakeEmpty
                        icon={UsersIcon}
                        title="No users yet"
                        description="Users appear here once they are created or provisioned."
                      />
                    )}
                  </TableCell>
                </TableRow>
              ) : (
                visibleUsers.map((user) => {
                  const otherRoles = user.roles.filter(
                    (role) => !user.default_roles.includes(role),
                  );
                  return (
                    <TableRow
                      key={user.identity}
                      className="cursor-pointer"
                      onClick={() =>
                        navigate({
                          to: "/users/$username",
                          params: { username: user.username },
                        })
                      }
                    >
                      <TableCell className="w-11 ps-3" onClick={event => event.stopPropagation()}>
                        <Checkbox aria-label={`Select ${user.username}`} checked={selectedUsers.has(user.identity)}
                          onCheckedChange={checked => setSelectedUsers(current => {
                            const next = new Set(current);
                            if (checked) next.add(user.identity); else next.delete(user.identity);
                            return next;
                          })} />
                      </TableCell>
                      <TableCell className="h-[52px] ps-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <InitialsAvatar name={user.display_name || user.username} />
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate type-body-medium text-foreground">
                              {user.username}
                            </span>
                            <span className="truncate type-caption text-muted-foreground">
                              {user.display_name || authModeLabel(user)}
                            </span>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="h-[52px]">
                        {user.default_roles.length ? (
                          <span className="block max-w-[130px] truncate">
                            {user.default_roles.join(", ")}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="h-[52px]">
                        {otherRoles.length ? (
                          <div className="flex max-w-[240px] items-center gap-1.5 overflow-hidden">
                            {otherRoles.slice(0, 2).map((role) => (
                              <Badge key={role} variant="secondary">
                                {role}
                              </Badge>
                            ))}
                            {otherRoles.length > 2 ? (
                              <span className="type-caption text-muted-foreground">
                                +{otherRoles.length - 2}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="h-[52px] tabular-nums">
                        {formatLastLogin(user.last_login)}
                      </TableCell>
                      <TableCell className="h-[52px]">
                        {user.is_protected ? (
                          <StatusBadge tone="neutral">Protected</StatusBadge>
                        ) : (
                          <StatusBadge tone={user.locked ? "warning" : "success"}>{user.locked ? "Locked" : "Active"}</StatusBadge>
                        )}
                      </TableCell>
                      <TableCell
                        className="h-[52px] pe-3 text-end"
                        onClick={(event: React.MouseEvent) =>
                          event.stopPropagation()
                        }
                      >
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Actions for ${user.username}`}
                            >
                              <MoreHorizontal />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-[214px]">
                            <DropdownMenuItem
                              onSelect={() =>
                                navigate({
                                  to: "/users/$username",
                                  params: { username: user.username },
                                })
                              }
                            >
                              <ExternalLink />
                              Open
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={(event: Event) => {
                                event.preventDefault();
                                setRoleActionState({
                                  mode: "grant",
                                  user,
                                  role: "",
                                });
                              }}
                              disabled={user.is_protected}
                            >
                              <Plus />
                              Grant role
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={(event: Event) => {
                                event.preventDefault();
                                setDefaultFor(user);
                                setNewDefault(user.default_roles[0] ?? "");
                              }}
                              disabled={user.is_protected || !user.roles.length}
                            >
                              <UserCog /> Change default role
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={(event: Event) => {
                                event.preventDefault();
                                setResetPasswordUser(user);
                              }}
                              disabled={user.is_protected}
                            >
                              <KeyRound />
                              Reset password
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={user.is_protected || user.lock_revision == null || accountLock.isPending}
                              onSelect={() => accountLock.mutate(user)}
                            >
                              <Lock /> {user.locked ? "Unlock user" : "Lock user"}
                            </DropdownMenuItem>
                            {user.lock_revision == null && <p className="px-2 py-1 type-caption text-muted-foreground">{LOCK_CUTOVER_NOTE}</p>}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={(event: Event) => {
                                event.preventDefault();
                                setDeletingUser(user);
                              }}
                              disabled={user.is_protected}
                            >
                              <Trash2 />
                              Delete user
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
          {!loading && filteredUsers.length > 0 ? (
            <TableFooterBar
              page={usersPage}
              pageSize={usersPageSize}
              pageSizes={[6, 10, 25, 50]}
              total={filteredUsers.length}
              onPageChange={setUsersPage}
              onPageSizeChange={(value) => {
                setUsersPageSize(value);
                setUsersPage(1);
              }}
            />
          ) : null}
        </TableCard>
      </Main>

      <Sheet open={createUserOpen} onOpenChange={setCreateUserOpen}>
        <SheetContent>
          <DrawerTitleRow
            tile={<IconTile icon={UserPlus} tone="lake" />}
            eyebrow="Users"
            title="Create user"
          />
          <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="create-user-name">Login name</Label>
                <Input
                  id="create-user-name"
                  autoComplete="off"
                  className="type-mono"
                  value={userForm.username}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                    setUserForm((current) => ({
                      ...current,
                      username: event.target.value,
                    }))
                  }
                />
                <p className="type-caption text-muted-foreground">
                  Lowercase, used to sign in
                </p>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="create-user-display-name">Display name</Label>
                <Input id="create-user-display-name" value={userForm.displayName}
                  onChange={event => setUserForm(current => ({...current, displayName:event.target.value}))} />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="create-user-password">Password</Label>
                <Input
                  id="create-user-password"
                  type="password"
                  autoComplete="new-password"
                  value={userForm.password}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                    setUserForm((current) => ({
                      ...current,
                      password: event.target.value,
                    }))
                  }
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="create-user-confirm">Confirm</Label>
                <Input
                  id="create-user-confirm"
                  type="password"
                  autoComplete="new-password"
                  aria-invalid={passwordMismatch || undefined}
                  value={userForm.confirmPassword}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                    setUserForm((current) => ({
                      ...current,
                      confirmPassword: event.target.value,
                    }))
                  }
                />
                {passwordMismatch ? (
                  <p className="type-caption text-status-danger">
                    Does not match
                  </p>
                ) : null}
              </div>
            </div>
            <label className="flex items-center justify-between gap-2 type-body">Ask for a new password at first sign-in
              <Switch checked={userForm.requireChange} onCheckedChange={requireChange => setUserForm(current => ({...current, requireChange}))} /></label>
            <Separator className="bg-divider" />
            <div className="flex flex-col gap-1.5">
              <Label>Default role</Label>
              <Select
                value={userForm.defaultRole}
                onValueChange={(value: string) =>
                  setUserForm((current) => ({
                    ...current,
                    defaultRole: value,
                    grantedRoles: current.grantedRoles.filter(
                      (role) => role !== value,
                    ),
                  }))
                }
              >
                <SelectTrigger className="w-full" aria-label="Default role">
                  <SelectValue placeholder="Select role" />
                </SelectTrigger>
                <SelectContent>
                  {roleSelectionOptions.map((role) => (
                    <SelectItem key={role} value={role}>
                      {role}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="create-user-other-roles">Other roles</Label>
              <RoleTagsPicker
                id="create-user-other-roles"
                label="Other roles"
                options={roleSelectionOptions.filter(
                  (role) => role !== userForm.defaultRole,
                )}
                value={userForm.grantedRoles}
                onChange={(value) =>
                  setUserForm((current) => ({
                    ...current,
                    grantedRoles: value,
                  }))
                }
              />
              <p className="type-caption text-muted-foreground">
                Only the default role is active at sign-in.
              </p>
            </div>
            <label className="flex items-center justify-between gap-2">
              <span className="flex flex-col">
                <span className="type-body text-foreground">Studio News</span>
                <span className="type-caption text-muted-foreground">
                  Shows the News page in Studio
                </span>
              </span>
              <Switch checked={userForm.news} onCheckedChange={news => setUserForm(current => ({...current, news}))} />
            </label>
            <p className="flex items-center gap-1.5 type-caption text-muted-foreground">
              <Lock aria-hidden="true" className="size-[13px]" />
              {NEW_PASSWORD_RULE}. The password is set in the database. LakeSpace keeps no copy.
            </p>
          </div>
          <SheetFooter>
            <Button variant="ghost" onClick={() => setCreateUserOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => void handleCreateUser()}
              disabled={userSubmitting}
            >
              {userSubmitting ? "Creating..." : "Create user"}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <Dialog open={Boolean(defaultFor)} onOpenChange={open => {if (!open) setDefaultFor(null)}}>
        <DialogContent><DialogHeader><DialogTitle>Change default role</DialogTitle>
          <DialogDescription>Choose the role {defaultFor?.username} uses at sign-in.</DialogDescription>
        </DialogHeader>
          <Select value={newDefault} onValueChange={setNewDefault}><SelectTrigger aria-label="New default role"><SelectValue /></SelectTrigger>
            <SelectContent>{defaultFor?.roles.map(role => <SelectItem key={role} value={role}>{role}</SelectItem>)}</SelectContent>
          </Select>
          <DialogFooter><Button variant="ghost" onClick={() => setDefaultFor(null)}>Cancel</Button>
            <Button disabled={!newDefault || userSubmitting} onClick={() => void saveDefaultRole()}>Save</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      <ResetPasswordDialog
        user={resetPasswordUser}
        onClose={() => setResetPasswordUser(null)}
      />

      <RoleActionDialog
        state={roleActionState}
        onStateChange={setRoleActionState}
        roleOptions={visibleRolesList}
        onDone={() => loadBaseData(false)}
      />

      <ConfirmDialog
        open={Boolean(deletingUser)}
        onOpenChange={(open: boolean) => {
          if (!open && !deleteUserSubmitting) {
            setDeletingUser(null);
          }
        }}
        title="Delete user"
        desc={
          deletingUser ? (
            <>
              This will permanently delete user{" "}
              <span className="font-medium text-foreground">
                {deletingUser.username}@{deletingUser.host}
              </span>
              .
            </>
          ) : (
            "This will permanently delete the selected user."
          )
        }
        confirmText={deleteUserSubmitting ? "Deleting..." : "Delete"}
        cancelBtnText="Cancel"
        destructive
        isLoading={deleteUserSubmitting}
        handleConfirm={() => {
          void handleDeleteUser();
        }}
      />

      <Sheet
        open={Boolean(editingUser)}
        onOpenChange={(open: boolean) => !open && setEditingUser(null)}
      >
        <SheetContent className="w-full sm:max-w-2xl">
          <SheetHeader>
            <SheetTitle>Edit User</SheetTitle>
            <SheetDescription>
              Update password, role assignments, default roles, and supported
              user properties.
            </SheetDescription>
          </SheetHeader>
          <ScrollArea className="flex-1 px-4">
            {editingUser ? (
              <div className="space-y-5 pb-6">
                <div className="rounded-xl border bg-muted/30 p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">
                      {editingUser.username}
                    </span>
                    <Badge variant="outline">{editingUser.identity}</Badge>
                    {editingUser.is_protected ? (
                      <Badge className="border-destructive/25 bg-destructive/10 text-destructive">
                        Protected user
                      </Badge>
                    ) : null}
                  </div>
                  <p className="mt-2 text-sm text-muted-foreground">
                    Protected users are kept read only. For `root`, password
                    handling should remain external and deliberate.
                  </p>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div className="rounded-xl border p-4">
                    <div className="text-sm font-medium">Authentication</div>
                    {userDetailLoading ? (
                      <div className="mt-2 text-sm text-muted-foreground">
                        Loading authentication...
                      </div>
                    ) : (
                      <div className="mt-2 space-y-2 text-sm text-muted-foreground">
                        <div>
                          Mode:{" "}
                          {userDetail?.authentication.auth_mode ??
                            editingUser.auth_mode}
                        </div>
                        <div>
                          Plugin:{" "}
                          {userDetail?.authentication.auth_plugin ??
                            editingUser.auth_plugin ??
                            "native_password"}
                        </div>
                        <div>
                          {(userDetail?.authentication.password_enabled ??
                          editingUser.password_enabled)
                            ? "Password enabled"
                            : "Password disabled"}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="rounded-xl border p-4">
                    <div className="text-sm font-medium">Granted SQL</div>
                    <div className="mt-2 max-h-32 overflow-auto text-xs text-muted-foreground">
                      {userDetail?.grants?.length ? (
                        <div className="space-y-2">
                          {userDetail.grants.map((grant) => (
                            <div
                              key={grant}
                              className="rounded-md bg-muted/40 px-2 py-1.5"
                            >
                              {grant}
                            </div>
                          ))}
                        </div>
                      ) : (
                        "No grant statements loaded"
                      )}
                    </div>
                  </div>
                </div>

                <div className="space-y-4">
                  <div className="space-y-2">
                    <Label>Reset Password</Label>
                    <Input
                      type="password"
                      value={userForm.password}
                      onChange={(
                        event: React.ChangeEvent<
                          HTMLInputElement | HTMLTextAreaElement
                        >,
                      ) =>
                        setUserForm((current) => ({
                          ...current,
                          password: event.target.value,
                        }))
                      }
                      placeholder="Leave empty to keep current password"
                      disabled={editingUser.is_protected}
                    />
                  </div>

                  <div className="grid gap-4 lg:grid-cols-2">
                    <div className="space-y-2">
                      <Label>Granted Roles</Label>
                      <InlineCheckboxList
                        options={roleSelectionOptions}
                        values={userForm.grantedRoles}
                        onToggle={(role) =>
                          setUserForm((current) => ({
                            ...current,
                            grantedRoles: toggleRoleSelection(
                              current.grantedRoles,
                              role,
                            ),
                          }))
                        }
                        emptyLabel="No roles available"
                      />
                    </div>
                    <div className="space-y-2">
                      <Label>Default Role Mode</Label>
                      <Select
                        value={userForm.defaultRoleMode}
                        onValueChange={(value: string) =>
                          setUserForm((current) => ({
                            ...current,
                            defaultRoleMode: value as DefaultRoleMode,
                            defaultRoles:
                              value === "explicit" ? current.defaultRoles : [],
                          }))
                        }
                        disabled={editingUser.is_protected}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">NONE</SelectItem>
                          <SelectItem value="all">ALL</SelectItem>
                          <SelectItem value="explicit">Explicit</SelectItem>
                        </SelectContent>
                      </Select>
                      <Label className="pt-2">Default Roles</Label>
                      <InlineCheckboxList
                        options={roleSelectionOptions}
                        values={userForm.defaultRoles}
                        onToggle={(role) =>
                          setUserForm((current) => ({
                            ...current,
                            defaultRoles: toggleRoleSelection(
                              current.defaultRoles,
                              role,
                            ),
                          }))
                        }
                        emptyLabel="No roles available"
                      />
                    </div>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-3">
                    <div className="space-y-2">
                      <Label>Max User Connections</Label>
                      <Input
                        type="number"
                        value={userForm.maxUserConnections}
                        onChange={(
                          event: React.ChangeEvent<
                            HTMLInputElement | HTMLTextAreaElement
                          >,
                        ) =>
                          setUserForm((current) => ({
                            ...current,
                            maxUserConnections: event.target.value,
                          }))
                        }
                        disabled={editingUser.is_protected}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label>Catalog</Label>
                      <Input
                        value={userForm.catalog}
                        onChange={(
                          event: React.ChangeEvent<
                            HTMLInputElement | HTMLTextAreaElement
                          >,
                        ) =>
                          setUserForm((current) => ({
                            ...current,
                            catalog: event.target.value,
                          }))
                        }
                        disabled={editingUser.is_protected}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label>Database</Label>
                      <Input
                        value={userForm.database}
                        onChange={(
                          event: React.ChangeEvent<
                            HTMLInputElement | HTMLTextAreaElement
                          >,
                        ) =>
                          setUserForm((current) => ({
                            ...current,
                            database: event.target.value,
                          }))
                        }
                        disabled={editingUser.is_protected}
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label>Session Properties</Label>
                    <Textarea
                      value={userForm.sessionProperties}
                      onChange={(
                        event: React.ChangeEvent<
                          HTMLInputElement | HTMLTextAreaElement
                        >,
                      ) =>
                        setUserForm((current) => ({
                          ...current,
                          sessionProperties: event.target.value,
                        }))
                      }
                      rows={7}
                      disabled={editingUser.is_protected}
                    />
                  </div>
                </div>
              </div>
            ) : null}
          </ScrollArea>
          <SheetFooter>
            <Button variant="outline" onClick={() => setEditingUser(null)}>
              Close
            </Button>
            <Button
              onClick={() => void handleUpdateUser()}
              disabled={userSubmitting || Boolean(editingUser?.is_protected)}
            >
              {userSubmitting ? "Saving..." : "Save Changes"}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <Dialog open={createRoleOpen} onOpenChange={setCreateRoleOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create Role</DialogTitle>
            <DialogDescription>
              Roles are created with a single role name, then configured through
              privileges and memberships.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label>Role Name</Label>
            <Input
              value={roleFormName}
              onChange={(
                event: React.ChangeEvent<
                  HTMLInputElement | HTMLTextAreaElement
                >,
              ) => setRoleFormName(event.target.value)}
              placeholder="analyst"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateRoleOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => void handleCreateRole()}
              disabled={roleSubmitting}
            >
              {roleSubmitting ? "Creating..." : "Create Role"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Sheet
        open={Boolean(editingRole)}
        onOpenChange={(open: boolean) => !open && setEditingRole(null)}
      >
        <SheetContent className="w-full sm:max-w-4xl">
          <SheetHeader>
            <SheetTitle>Manage Role</SheetTitle>
            <SheetDescription>
              Update memberships and privileges. Role rename is intentionally
              not supported because the engine does not expose a true role
              rename workflow.
            </SheetDescription>
          </SheetHeader>
          <ScrollArea className="flex-1 px-4">
            {editingRole ? (
              <div className="space-y-5 pb-6">
                <div className="rounded-xl border bg-muted/30 p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{editingRole.name}</span>
                    {editingRole.is_builtin ? (
                      <Badge className="border-warning/25 bg-warning/10 text-warning-strong">
                        Built-in
                      </Badge>
                    ) : null}
                    {editingRole.is_protected ? (
                      <Badge className="border-destructive/25 bg-destructive/10 text-destructive">
                        Protected
                      </Badge>
                    ) : null}
                    {!editingRole.is_mutable ? (
                      <Badge variant="outline">Read only</Badge>
                    ) : null}
                  </div>
                  <p className="mt-2 text-sm text-muted-foreground">
                    Built-in roles and `ACCOUNTADMIN` stay protected. Custom
                    roles can be extended through grants and memberships.
                  </p>
                </div>

                {roleDetailLoading ? (
                  <div className="rounded-xl border px-4 py-8 text-sm text-muted-foreground">
                    Loading role detail...
                  </div>
                ) : roleDetail ? (
                  <>
                    <div className="grid gap-4 xl:grid-cols-[1.1fr_0.9fr]">
                      <div className="space-y-4">
                        <div className="rounded-xl border p-4">
                          <div className="flex items-center gap-2 text-sm font-medium">
                            <UsersIcon className="size-4" />
                            User Members
                          </div>
                          <div className="mt-3 flex flex-wrap gap-2">
                            {roleDetail.members.users.length ? (
                              roleDetail.members.users.map((member) => (
                                <div
                                  key={member.identity}
                                  className="flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm"
                                >
                                  <span>
                                    {member.username}@{member.host}
                                  </span>
                                  {editingRole.is_mutable ? (
                                    <button
                                      type="button"
                                      className="text-muted-foreground transition-colors hover:text-foreground"
                                      onClick={() =>
                                        void handleRevokeRoleMember(
                                          "user",
                                          member.username,
                                          member.host,
                                        )
                                      }
                                    >
                                      Remove
                                    </button>
                                  ) : null}
                                </div>
                              ))
                            ) : (
                              <div className="text-sm text-muted-foreground">
                                No user members yet.
                              </div>
                            )}
                          </div>
                          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
                            <Select
                              value={memberUserIdentity}
                              onValueChange={setMemberUserIdentity}
                              disabled={!editingRole.is_mutable}
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue placeholder="Select user identity" />
                              </SelectTrigger>
                              <SelectContent>
                                {userIdentities.map((identity) => (
                                  <SelectItem
                                    key={identity.value}
                                    value={identity.value}
                                  >
                                    {identity.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <Button
                              onClick={() => void handleGrantRoleMember("user")}
                              disabled={!editingRole.is_mutable}
                            >
                              Add User
                            </Button>
                          </div>
                        </div>

                        <div className="rounded-xl border p-4">
                          <div className="flex items-center gap-2 text-sm font-medium">
                            <Shield className="size-4" />
                            Nested Roles
                          </div>
                          <div className="mt-3 flex flex-wrap gap-2">
                            {roleDetail.members.nested_roles.length ? (
                              roleDetail.members.nested_roles.map(
                                (memberRole) => (
                                  <div
                                    key={memberRole}
                                    className="flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm"
                                  >
                                    <span>{memberRole}</span>
                                    {editingRole.is_mutable ? (
                                      <button
                                        type="button"
                                        className="text-muted-foreground transition-colors hover:text-foreground"
                                        onClick={() =>
                                          void handleRevokeRoleMember(
                                            "role",
                                            memberRole,
                                          )
                                        }
                                      >
                                        Remove
                                      </button>
                                    ) : null}
                                  </div>
                                ),
                              )
                            ) : (
                              <div className="text-sm text-muted-foreground">
                                No nested roles yet.
                              </div>
                            )}
                          </div>
                          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
                            <Select
                              value={memberRoleName}
                              onValueChange={setMemberRoleName}
                              disabled={!editingRole.is_mutable}
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue placeholder="Select role to grant" />
                              </SelectTrigger>
                              <SelectContent>
                                {mutableRoleOptions
                                  .filter(
                                    (roleName) => roleName !== editingRole.name,
                                  )
                                  .map((roleName) => (
                                    <SelectItem key={roleName} value={roleName}>
                                      {roleName}
                                    </SelectItem>
                                  ))}
                              </SelectContent>
                            </Select>
                            <Button
                              onClick={() => void handleGrantRoleMember("role")}
                              disabled={!editingRole.is_mutable}
                            >
                              Add Role
                            </Button>
                          </div>
                          {roleDetail.members.parent_roles.length ? (
                            <>
                              <Separator className="my-4" />
                              <div className="space-y-2">
                                <div className="text-sm font-medium">
                                  Granted Into Roles
                                </div>
                                <div className="flex flex-wrap gap-2">
                                  {roleDetail.members.parent_roles.map(
                                    (parentRole) => (
                                      <Badge
                                        key={parentRole}
                                        variant="secondary"
                                      >
                                        {parentRole}
                                      </Badge>
                                    ),
                                  )}
                                </div>
                              </div>
                            </>
                          ) : null}
                        </div>
                      </div>

                      <div className="rounded-xl border p-4">
                        <div className="flex items-center gap-2 text-sm font-medium">
                          <Database className="size-4" />
                          Add Privilege
                        </div>
                        <div className="mt-4 space-y-3">
                          <div className="space-y-2">
                            <Label>Scope</Label>
                            <Select
                              value={privilegeForm.scope}
                              onValueChange={(value: string) =>
                                setPrivilegeForm((current) => ({
                                  ...current,
                                  scope: value as PrivilegeScope,
                                  privilege:
                                    PRIVILEGE_OPTIONS[
                                      value as PrivilegeScope
                                    ][0],
                                  selectorMode:
                                    value === "SYSTEM" || value === "CATALOG"
                                      ? "specific"
                                      : current.selectorMode,
                                  objectName: "",
                                }))
                              }
                              disabled={!editingRole.is_mutable}
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {(
                                  Object.keys(
                                    PRIVILEGE_OPTIONS,
                                  ) as PrivilegeScope[]
                                ).map((scope) => (
                                  <SelectItem key={scope} value={scope}>
                                    {scope}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>

                          <div className="space-y-2">
                            <Label>Privilege</Label>
                            <Select
                              value={privilegeForm.privilege}
                              onValueChange={(value: string) =>
                                setPrivilegeForm((current) => ({
                                  ...current,
                                  privilege: value,
                                }))
                              }
                              disabled={!editingRole.is_mutable}
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {PRIVILEGE_OPTIONS[privilegeForm.scope].map(
                                  (privilege) => (
                                    <SelectItem
                                      key={privilege}
                                      value={privilege}
                                    >
                                      {privilege}
                                    </SelectItem>
                                  ),
                                )}
                              </SelectContent>
                            </Select>
                          </div>

                          {privilegeForm.scope !== "SYSTEM" &&
                          privilegeForm.scope !== "CATALOG" ? (
                            <div className="space-y-2">
                              <Label>Selector Mode</Label>
                              <Select
                                value={privilegeForm.selectorMode}
                                onValueChange={(value: string) =>
                                  setPrivilegeForm((current) => ({
                                    ...current,
                                    selectorMode: value as SelectorMode,
                                    objectName:
                                      value === "specific"
                                        ? current.objectName
                                        : "",
                                  }))
                                }
                                disabled={!editingRole.is_mutable}
                              >
                                <SelectTrigger className="w-full">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="specific">
                                    Specific
                                  </SelectItem>
                                  <SelectItem value="all_in_database">
                                    All in database
                                  </SelectItem>
                                  <SelectItem value="all_databases">
                                    All databases
                                  </SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                          ) : null}

                          {privilegeForm.scope === "CATALOG" ? (
                            <div className="space-y-2">
                              <Label>Catalog</Label>
                              <Input
                                value={privilegeForm.catalog}
                                onChange={(
                                  event: React.ChangeEvent<
                                    HTMLInputElement | HTMLTextAreaElement
                                  >,
                                ) =>
                                  setPrivilegeForm((current) => ({
                                    ...current,
                                    catalog: event.target.value,
                                  }))
                                }
                                disabled={!editingRole.is_mutable}
                              />
                            </div>
                          ) : null}

                          {privilegeForm.scope !== "SYSTEM" &&
                          privilegeForm.scope !== "CATALOG" &&
                          privilegeForm.selectorMode !== "all_databases" ? (
                            <div className="space-y-2">
                              <Label>Database</Label>
                              <Select
                                value={privilegeForm.database}
                                onValueChange={(value: string) =>
                                  setPrivilegeForm((current) => ({
                                    ...current,
                                    database: value,
                                    objectName: "",
                                  }))
                                }
                                disabled={!editingRole.is_mutable}
                              >
                                <SelectTrigger className="w-full">
                                  <SelectValue placeholder="Select database" />
                                </SelectTrigger>
                                <SelectContent>
                                  {databases.map((database) => (
                                    <SelectItem key={database} value={database}>
                                      {database}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          ) : null}

                          {privilegeForm.scope !== "SYSTEM" &&
                          privilegeForm.scope !== "CATALOG" &&
                          privilegeForm.scope !== "DATABASE" &&
                          privilegeForm.selectorMode === "specific" ? (
                            <div className="space-y-2">
                              <Label>Object</Label>
                              <Select
                                value={privilegeForm.objectName}
                                onValueChange={(value: string) =>
                                  setPrivilegeForm((current) => ({
                                    ...current,
                                    objectName: value,
                                  }))
                                }
                                disabled={!editingRole.is_mutable}
                              >
                                <SelectTrigger className="w-full">
                                  <SelectValue placeholder="Select object" />
                                </SelectTrigger>
                                <SelectContent>
                                  {objectOptions.map((objectName) => (
                                    <SelectItem
                                      key={objectName}
                                      value={objectName}
                                    >
                                      {objectName}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          ) : null}

                          <label className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                            <Checkbox
                              checked={privilegeForm.withGrantOption}
                              onCheckedChange={(checked: boolean) =>
                                setPrivilegeForm((current) => ({
                                  ...current,
                                  withGrantOption: checked === true,
                                }))
                              }
                              disabled={!editingRole.is_mutable}
                            />
                            <span>With grant option</span>
                          </label>

                          <Button
                            className="w-full"
                            onClick={() => void handleGrantPrivilege()}
                            disabled={!editingRole.is_mutable}
                          >
                            Grant Privilege
                          </Button>
                        </div>
                      </div>
                    </div>

                    <div className="rounded-xl border">
                      <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
                        <div>
                          <div className="text-sm font-medium">Privileges</div>
                          <div className="text-sm text-muted-foreground">
                            Structured grants for supported scopes.
                          </div>
                        </div>
                        <Badge variant="outline">
                          {roleDetail.privileges.length} grants
                        </Badge>
                      </div>
                      <SimpleTableViewport className="max-h-[40vh] rounded-none border-0">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>Privilege</TableHead>
                              <TableHead>Scope</TableHead>
                              <TableHead>Object</TableHead>
                              <TableHead>Grantability</TableHead>
                              <TableHead className="w-[120px] text-right">
                                Action
                              </TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {roleDetail.privileges.length ? (
                              roleDetail.privileges.map((privilege, index) => (
                                <TableRow
                                  key={`${privilege.PRIVILEGE_TYPE}-${privilege.OBJECT_TYPE}-${privilege.OBJECT_NAME}-${index}`}
                                >
                                  <TableCell>
                                    {privilege.PRIVILEGE_TYPE ?? "-"}
                                  </TableCell>
                                  <TableCell>
                                    {privilege.OBJECT_TYPE ?? "SYSTEM"}
                                  </TableCell>
                                  <TableCell className="text-sm text-muted-foreground">
                                    {objectDescriptor(privilege)}
                                  </TableCell>
                                  <TableCell>
                                    <Badge variant="outline">
                                      {detailGrantLabel(privilege.IS_GRANTABLE)}
                                    </Badge>
                                  </TableCell>
                                  <TableCell>
                                    <div className="flex justify-end">
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() =>
                                          void handleRevokePrivilege(privilege)
                                        }
                                        disabled={!editingRole.is_mutable}
                                      >
                                        Revoke
                                      </Button>
                                    </div>
                                  </TableCell>
                                </TableRow>
                              ))
                            ) : (
                              <TableRow>
                                <TableCell
                                  colSpan={5}
                                  className="py-10 text-center text-muted-foreground"
                                >
                                  No structured privileges found for this role.
                                </TableCell>
                              </TableRow>
                            )}
                          </TableBody>
                        </Table>
                      </SimpleTableViewport>
                    </div>

                    <div className="rounded-xl border p-4">
                      <div className="text-sm font-medium">Raw Grants</div>
                      <div className="mt-3 max-h-48 overflow-auto space-y-2 text-xs text-muted-foreground">
                        {roleDetail.grants.length ? (
                          roleDetail.grants.map((grant) => (
                            <div
                              key={grant}
                              className="rounded-md bg-muted/40 px-3 py-2"
                            >
                              {grant}
                            </div>
                          ))
                        ) : (
                          <div>No raw grants available.</div>
                        )}
                      </div>
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}
          </ScrollArea>
          <SheetFooter>
            <Button variant="outline" onClick={() => setEditingRole(null)}>
              Close
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </>
  );
}
