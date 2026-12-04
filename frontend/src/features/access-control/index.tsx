import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronLeft,
  ChevronsUpDown,
  EyeOff,
  Info,
  Plus,
  RefreshCw,
  Rows3,
  ShieldCheck,
  ShieldX,
  Table as TableIcon,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";
import { useNevaSurface } from "@/features/assistant/neva-surface-hook";
import { defineNevaCapability } from "@/features/assistant/surface-registry";
import { Header } from "@/components/layout/header";
import { Main } from "@/components/layout/main";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { StateBadge, StatusBadge } from "@/components/ui/status-badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Callout,
  HEADER_WITH_TABS,
  IconTile,
  LakeCard,
  SectionHeading,
  LakeEmpty,
  PAGE_TABS_LIST,
  PageTitle,
  Segmented,
  SkeletonRows,
  TabCount,
  TableCard,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
} from "@/features/monitoring/components/lake-kit";
import {
  DialogTitleRow,
  PropertyList,
} from "@/features/monitoring/components/lake-overlays";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { api } from "@/lib/api-client";
import { AccessHistoryTab } from "./history-tab";
import { cn } from "@/lib/utils";

type Health = {
  healthy: boolean;
  service_name?: string;
  pending_propagation?: number;
  drift_count?: number;
  reason?: string;
};

type Policy = {
  id?: number;
  name: string;
  policyType?: number;
  resources?: Record<string, { values?: string[] }>;
  policyItems?: Array<{ roles?: string[]; accesses?: Array<{ type: string }> }>;
  rowFilterPolicyItems?: Array<{ roles?: string[] }>;
  dataMaskPolicyItems?: Array<{ roles?: string[] }>;
};

type Role = {
  id?: number;
  name: string;
  description?: string;
  users?: Array<{ name: string }>;
};

type AdminUser = { username: string; host?: string };
type NamedItem = string | { name: string };

type EffectiveAccess = {
  principal: string;
  active_role: string;
  resource: string;
  authorization_provider: string;
  policy_health: string;
  policies: Policy[];
  object_access: string[];
  row_restrictions: string[];
  column_restrictions: Record<string, string>;
};

const PERMISSION_OPTIONS = ["SELECT", "INSERT", "UPDATE", "DELETE"];
/** What each engine permission lets a person do, in words. */
const PERMISSION_LABELS: Record<string, string> = {
  SELECT: "Read",
  INSERT: "Add rows",
  UPDATE: "Change rows",
  DELETE: "Delete rows",
};
const MASK_OPTIONS = [
  { value: "MASK", label: "Show as xxxx" },
  { value: "MASK_HASH", label: "Replace with a hash" },
  { value: "MASK_NULL", label: "Show as empty" },
];

/** A policy's kind in the words the Data access tab uses to create it. */
function policyKind(policy: Policy) {
  if (policy.policyType === 1) return "Mask";
  if (policy.policyType === 2) return "Row filter";
  return "Allow";
}

function policyRoles(policy: Policy) {
  return [
    ...(policy.policyItems ?? []),
    ...(policy.rowFilterPolicyItems ?? []),
    ...(policy.dataMaskPolicyItems ?? []),
  ]
    .flatMap((item) => item.roles ?? [])
    .join(", ");
}

function policyResource(policy: Policy) {
  return Object.entries(policy.resources ?? {})
    .map(([key, value]) => `${key}: ${(value.values ?? []).join(", ")}`)
    .join(" / ");
}

function itemNames(items: NamedItem[] | undefined) {
  return (items ?? []).map((item) =>
    typeof item === "string" ? item : item.name,
  );
}

function pageSlice<T>(items: T[], page: number, pageSize: number) {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const currentPage = Math.min(Math.max(page, 1), totalPages);
  const start = (currentPage - 1) * pageSize;
  return { currentPage, items: items.slice(start, start + pageSize) };
}

function useTables(database: string) {
  return useQuery({
    queryKey: ["access-control", "tables", database],
    queryFn: () =>
      api.get<{ tables: NamedItem[] }>(
        `/objects/databases/${encodeURIComponent(database)}/tables`,
      ),
    enabled: Boolean(database),
    select: (result) => itemNames(result.tables),
  });
}

function useColumns(database: string, table: string) {
  return useQuery({
    queryKey: ["access-control", "columns", database, table],
    queryFn: () =>
      api.get<{ columns: NamedItem[] }>(
        `/objects/databases/${encodeURIComponent(database)}/tables/${encodeURIComponent(table)}/columns`,
      ),
    enabled: Boolean(database && table),
    select: (result) => itemNames(result.columns),
  });
}

function TextField({
  id,
  label,
  value,
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function SelectField({
  label,
  value,
  options,
  placeholder,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  placeholder: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <SearchableSelect
        options={options}
        value={value}
        onChange={onChange}
        label={label}
        emptyLabel={placeholder}
        placeholder={`Search ${label.toLowerCase()}...`}
        allowEmpty={false}
        disabled={disabled}
        className="h-7 w-full justify-between border-input bg-surface px-2.5 type-body hover:bg-subtle [&>svg:last-child]:size-[13px]"
      />
    </div>
  );
}

function MultiSelectField({
  label,
  values,
  options,
  labels = {},
  placeholder,
  onChange,
}: {
  label: string;
  values: string[];
  options: string[];
  /** Display text per option value; the value is shown when absent. */
  labels?: Record<string, string>;
  placeholder: string;
  onChange: (values: string[]) => void;
}) {
  const shown = (option: string) => labels[option] ?? option;
  const [open, setOpen] = useState(false);

  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            role="combobox"
            aria-label={label}
            aria-expanded={open}
            className="h-7 w-full justify-between px-2.5 type-body font-normal"
          >
            <span
              className={cn(
                "truncate",
                !values.length && "text-muted-foreground",
              )}
            >
              {values.length ? values.map(shown).join(", ") : placeholder}
            </span>
            <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-[var(--radix-popover-trigger-width)] p-0"
        >
          <Command>
            <CommandInput placeholder={`Search ${label.toLowerCase()}...`} />
            <CommandList>
              <CommandEmpty>No options found.</CommandEmpty>
              <CommandGroup>
                {options.map((option) => {
                  const selected = values.includes(option);
                  return (
                    <CommandItem
                      key={option}
                      value={shown(option)}
                      onSelect={() =>
                        onChange(
                          selected
                            ? values.filter((value) => value !== option)
                            : [...values, option],
                        )
                      }
                    >
                      <Check
                        className={cn(
                          "size-4",
                          selected ? "opacity-100" : "opacity-0",
                        )}
                      />
                      {shown(option)}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}

function ChoiceField({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function Section({
  title,
  description,
  step,
  children,
}: {
  title: string;
  description: string;
  /** Position in a sequence of tasks, shown before the title. */
  step?: number;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="rounded-xl border border-border bg-surface px-4 py-3.5"
    >
      <div className="flex gap-3">
        {step ? (
          <span
            aria-hidden="true"
            className="grid size-[18px] shrink-0 place-items-center rounded-full bg-muted type-caption tabular-nums text-muted-foreground"
          >
            {step}
          </span>
        ) : null}
        <div className="min-w-0">
          <h2 className="type-title-section text-foreground">{title}</h2>
          <p className="mt-0.5 type-caption text-muted-foreground">
            {description}
          </p>
        </div>
      </div>
      <div className="mt-3.5">{children}</div>
    </section>
  );
}

/** One plain sentence that says what a tab is for, above its content. */
function TabLead({ children }: { children: React.ReactNode }) {
  return (
    <p className="max-w-3xl type-caption text-muted-foreground">{children}</p>
  );
}

/**
 * Ranger's state as the badge next to the page title: it belongs to the
 * whole page, so it stays put whichever tab is open.
 */
function RangerStatus({
  state,
  loading,
}: {
  state?: Health;
  loading: boolean;
}) {
  if (loading && !state) {
    return (
      <span
        aria-label="Authorization status"
        className="type-caption text-muted-foreground"
      >
        Checking Ranger…
      </span>
    );
  }
  const pending = state?.pending_propagation ?? 0;
  const drift = state?.drift_count ?? 0;
  return (
    <span
      aria-label="Authorization status"
      className="flex flex-wrap items-center gap-x-2 gap-y-1"
    >
      <StatusBadge tone={state?.healthy ? "success" : "warning"}>
        {state?.healthy
          ? "Enforcing"
          : `Ranger ${state?.reason || "unavailable"}`}
      </StatusBadge>
      {pending ? (
        <span
          className="type-caption text-muted-foreground tabular-nums"
          title="Changes Ranger has accepted that are still reaching the engine"
        >
          {pending} {pending === 1 ? "change" : "changes"} syncing
        </span>
      ) : null}
      {drift ? (
        <StatusBadge tone="warning">{drift} out of sync</StatusBadge>
      ) : null}
    </span>
  );
}

type RuleKind = "access" | "rows" | "mask";

const RULE_KINDS: Array<{
  kind: RuleKind;
  title: string;
  description: string;
  icon: LucideIcon;
  tone: "lake" | "teal" | "amber";
  label: string;
  /** The primary button on the Review step. */
  action: string;
}> = [
  {
    kind: "access",
    title: "Let a role use a table",
    description: "Read or write one table",
    icon: TableIcon,
    tone: "lake",
    label: "Allow",
    action: "Give access",
  },
  {
    kind: "rows",
    title: "Show only some rows",
    description: "Filter by a column value",
    icon: Rows3,
    tone: "teal",
    label: "Row filter",
    action: "Limit rows",
  },
  {
    kind: "mask",
    title: "Hide a sensitive column",
    description: "Mask, hash or blank it",
    icon: EyeOff,
    tone: "amber",
    label: "Mask",
    action: "Hide column",
  },
];

function policyRuleKind(policy: Policy): RuleKind {
  if (policy.policyType === 1) return "mask";
  if (policy.policyType === 2) return "rows";
  return "access";
}

function KindBadge({ policy }: { policy: Policy }) {
  const kind = policyRuleKind(policy);
  return (
    <StatusBadge
      tone={kind === "mask" ? "warning" : kind === "rows" ? "info" : "success"}
    >
      {policyKind(policy)}
    </StatusBadge>
  );
}

function policyRoleList(policy: Policy) {
  return Array.from(
    new Set(
      [
        ...(policy.policyItems ?? []),
        ...(policy.rowFilterPolicyItems ?? []),
        ...(policy.dataMaskPolicyItems ?? []),
      ].flatMap((item) => item.roles ?? []),
    ),
  );
}

function policyTarget(policy: Policy) {
  const value = (key: string) => policy.resources?.[key]?.values?.join(", ");
  const target = (
    value("table")
      ? [value("table"), value("column")]
      : [value("database"), value("column")]
  )
    .filter(Boolean)
    .join(".");
  const accesses = (policy.policyItems ?? [])
    .flatMap((item) => item.accesses ?? [])
    .map((access) => access.type.toUpperCase());
  if (!target) return policyResource(policy) || "Everything LakeSpace manages";
  return accesses.length && policyRuleKind(policy) === "access"
    ? `${target} · ${Array.from(new Set(accesses)).join(", ")}`
    : target;
}

function RoleTags({ roles }: { roles: string[] }) {
  if (!roles.length)
    return <span className="text-muted-foreground">No role</span>;
  return (
    <span className="flex items-center gap-1.5 overflow-hidden">
      {roles.slice(0, 2).map((role) => (
        <Badge key={role} variant="secondary">
          {role}
        </Badge>
      ))}
      {roles.length > 2 ? (
        <span className="type-caption text-muted-foreground">
          +{roles.length - 2}
        </span>
      ) : null}
    </span>
  );
}

function PolicyTable({
  policies,
  selected,
  onSelect,
}: {
  policies: Policy[];
  selected?: Policy | null;
  onSelect?: (policy: Policy) => void;
}) {
  return (
    <Table className="min-w-[640px] table-fixed">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead>Rule</TableHead>
          <TableHead className="w-[120px]">Kind</TableHead>
          <TableHead className="w-[200px]">Applies to</TableHead>
          <TableHead className="w-[200px]">Roles</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {policies.map((policy) => {
          const isSelected =
            selected != null &&
            (selected.id ?? selected.name) === (policy.id ?? policy.name);
          return (
            <TableRow
              key={policy.id ?? policy.name}
              data-state={isSelected ? "selected" : undefined}
              className={onSelect ? "cursor-pointer" : undefined}
              onClick={onSelect ? () => onSelect(policy) : undefined}
            >
              <TableCell className="truncate">
                {onSelect ? (
                  <button
                    type="button"
                    className="max-w-full truncate text-start type-mono text-ink-secondary outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelect(policy);
                    }}
                  >
                    {policy.name}
                  </button>
                ) : (
                  <span className="type-mono text-ink-secondary">{policy.name}</span>
                )}
              </TableCell>
              <TableCell>
                <KindBadge policy={policy} />
              </TableCell>
              <TableCell
                className="truncate"
                title={policyTarget(policy)}
              >
                <span className="type-mono text-ink-secondary">
                  {policyTarget(policy)}
                </span>
              </TableCell>
              <TableCell>
                <RoleTags roles={policyRoleList(policy)} />
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function RuleInspector({
  policy,
  onClose,
}: {
  policy: Policy;
  onClose: () => void;
}) {
  const kind =
    RULE_KINDS.find((item) => item.kind === policyRuleKind(policy)) ??
    RULE_KINDS[0];
  const value = (key: string) => policy.resources?.[key]?.values?.join(", ");
  const accesses = Array.from(
    new Set(
      (policy.policyItems ?? [])
        .flatMap((item) => item.accesses ?? [])
        .map(
          (access) =>
            PERMISSION_LABELS[access.type.toUpperCase()] ?? access.type,
        ),
    ),
  );
  const rows: Array<[string, React.ReactNode]> = [
    ["Kind", <KindBadge key="kind" policy={policy} />],
    ["Database", value("database")],
    ["Table", value("table")],
    ["Column", value("column")],
    ["Allowed to", accesses.join(", ")],
    ["For roles", <RoleTags key="roles" roles={policyRoleList(policy)} />],
  ];
  return (
    <aside
      aria-label={`Rule ${policy.name}`}
      className="flex max-h-[50%] w-full shrink-0 flex-col border-t border-border lg:max-h-none lg:w-[360px] lg:border-t-0 lg:border-l"
    >
      <div className="flex h-[50px] shrink-0 items-center gap-2.5 ps-4 pe-3">
        <IconTile icon={kind.icon} tone={kind.tone} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate type-caption text-muted-foreground">
            {[
              kind.label,
              [value("database"), value("table")].filter(Boolean).join("."),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <span className="truncate type-body-medium text-foreground">
            {policy.name}
          </span>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close rule"
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
      <div className="flex h-8 shrink-0 items-end gap-[18px] border-b border-border px-4">
        <span className="flex h-8 items-center border-b-2 border-ink type-body-medium text-foreground">
          Rule
        </span>
      </div>
      <div className="flex flex-col gap-3.5 overflow-y-auto p-4">
        <dl className="flex flex-col">
          {rows
            .filter(([, v]) => v !== undefined && v !== "")
            .map(([label, v]) => (
              <div key={label} className="flex min-h-7 items-center gap-3">
                <dt className="w-[96px] shrink-0 type-body text-muted-foreground">
                  {label}
                </dt>
                <dd className="min-w-0 flex-1 truncate type-body text-foreground">
                  {v}
                </dd>
              </div>
            ))}
        </dl>
        <div className="flex gap-2 rounded-lg bg-status-info-bg px-3 py-2.5">
          <Info
            aria-hidden="true"
            className="size-4 shrink-0 text-status-info"
          />
          <p className="type-body text-ink-secondary">
            Ranger applies a rule to new queries once it syncs. Every change is
            recorded in Audit.
          </p>
        </div>
      </div>
    </aside>
  );
}

const RULE_STEPS = ["Kind", "Target and roles", "Review"];

/** Numbered steps under the dialog header (RULES 9a multi-step dialogs). */
function RuleSteps({ step }: { step: number }) {
  return (
    <ol aria-label="Steps" className="-mt-2 flex flex-wrap items-center gap-1.5">
      {RULE_STEPS.map((label, index) => {
        const current = index === step;
        const done = index < step;
        return (
          <li
            key={label}
            aria-current={current ? "step" : undefined}
            className="flex items-center gap-1.5"
          >
            {index > 0 ? (
              <span aria-hidden="true" className="h-px w-4 bg-border" />
            ) : null}
            <span
              className={cn(
                "grid size-[18px] place-items-center rounded-full type-caption tabular-nums",
                current
                  ? "bg-lake text-primary-foreground"
                  : done
                    ? "bg-lake-subtle text-lake"
                    : "bg-muted text-muted-foreground",
              )}
            >
              {done ? <Check aria-hidden="true" className="size-[11px]" /> : index + 1}
            </span>
            <span
              className={cn(
                "type-caption",
                current ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function maskLabel(mask: string) {
  return (
    MASK_OPTIONS.find((option) => option.value === mask)?.label ?? mask
  ).toLowerCase();
}

/** What one rule does for the checked role, in words (frame 44a). */
function ruleEffect(policy: Policy, result: EffectiveAccess) {
  const kind = policyRuleKind(policy);
  const column = policy.resources?.column?.values?.join(", ");
  if (kind === "mask") {
    const mask = column ? result.column_restrictions[column] : undefined;
    return column
      ? `${column} ${mask ? maskLabel(mask) : "hidden"}`
      : "Hides a column";
  }
  if (kind === "rows") {
    return result.row_restrictions.length
      ? `Rows where ${result.row_restrictions.join(" AND ")}`
      : "Shows only some rows";
  }
  const accesses = Array.from(
    new Set(
      (policy.policyItems ?? [])
        .flatMap((item) => item.accesses ?? [])
        .map((access) => access.type.toUpperCase()),
    ),
  );
  return accesses.length
    ? `Can ${accesses.join(", ")} the table`
    : "Allows the table";
}

function EffectiveResult({
  result,
  policies,
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
}: {
  result: EffectiveAccess;
  policies: Policy[];
  total: number;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
}) {
  const allowed = result.object_access.length > 0;
  const rowFilters = result.row_restrictions.length;
  const masks = Object.keys(result.column_restrictions).length;
  const verb = result.object_access.includes("SELECT") ? "read" : "use";
  const allowedTo =
    result.object_access
      .map((access) => PERMISSION_LABELS[access] ?? access)
      .join(", ") || "Nothing: no access to this table";
  const hidden =
    Object.entries(result.column_restrictions)
      .map(([column, mask]) => `${column} (${maskLabel(mask)})`)
      .join(", ") || "None";
  return (
    <div className="flex flex-col gap-3.5 lg:flex-row lg:items-start">
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <section
          aria-label="Decision"
          className="flex items-center gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5"
        >
          <IconTile
            icon={allowed ? ShieldCheck : ShieldX}
            tone={allowed ? "green" : "rose"}
            size={32}
          />
          <div className="flex min-w-0 flex-1 flex-col">
            <h2 className="truncate type-title-section text-foreground">
              {allowed
                ? `${result.active_role} can ${verb} ${result.resource}`
                : `${result.active_role} cannot use ${result.resource}`}
            </h2>
            <p className="type-caption text-muted-foreground">
              {`For ${result.principal}. With ${rowFilters} ${rowFilters === 1 ? "row filter" : "row filters"} and ${masks} ${masks === 1 ? "mask" : "masks"}. Decided by ${result.authorization_provider}.`}
            </p>
          </div>
          <StatusBadge tone={allowed ? "success" : "danger"}>
            {allowed ? "Allowed" : "Refused"}
          </StatusBadge>
        </section>
        <SectionHeading title="Rules that apply, in order" count={total} />
        {total ? (
          <TableCard>
            <Table className="min-w-[560px] table-fixed">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="w-10">#</TableHead>
                  <TableHead>Rule</TableHead>
                  <TableHead className="w-[110px]">Kind</TableHead>
                  <TableHead className="w-[250px]">
                    Effect for {result.active_role}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {policies.map((policy, index) => (
                  <TableRow key={policy.id ?? policy.name}>
                    <TableCell className="tabular-nums">
                      {(page - 1) * pageSize + index + 1}
                    </TableCell>
                    <TableCell className="truncate">
                      <span className="type-mono text-foreground">
                        {policy.name}
                      </span>
                    </TableCell>
                    <TableCell>
                      <KindBadge policy={policy} />
                    </TableCell>
                    <TableCell className="truncate">
                      {ruleEffect(policy, result)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {total > pageSize ? (
              <TableFooterBar
                page={page}
                pageSize={pageSize}
                total={total}
                onPageChange={onPageChange}
                onPageSizeChange={onPageSizeChange}
              />
            ) : null}
          </TableCard>
        ) : (
          <div className="rounded-xl border border-border">
            <LakeEmpty
              title="No rule applies"
              description="No LakeSpace rule gives this role anything on this table."
            />
          </div>
        )}
      </div>
      <div className="flex w-full flex-col gap-2.5 lg:w-[390px] lg:shrink-0">
        <LakeCard
          title={`What ${result.active_role} gets`}
          description={`${result.principal} on ${result.resource}`}
        >
          <PropertyList
            keyWidth={104}
            items={[
              { label: "Allowed to", value: allowedTo },
              {
                label: "Rows shown",
                value: result.row_restrictions.join(" AND ") || "All rows",
              },
              { label: "Hidden columns", value: hidden },
              {
                label: "Rules",
                value: <StateBadge status={result.policy_health} />,
              },
            ]}
          />
        </LakeCard>
        <Callout tone="info">
          Checks read the rules {result.authorization_provider} enforces. No
          data is changed.
        </Callout>
      </div>
    </div>
  );
}

export function AccessControlPage() {
  const queryClient = useQueryClient();
  const [newRole, setNewRole] = useState("");
  const [newRoleDescription, setNewRoleDescription] = useState("");
  const [roleSearch, setRoleSearch] = useState("");
  const [rolePage, setRolePage] = useState(1);
  const [rolePageSize, setRolePageSize] = useState(10);
  const [policySearch, setPolicySearch] = useState("");
  const [policyPage, setPolicyPage] = useState(1);
  const [policyPageSize, setPolicyPageSize] = useState(10);
  const [tab, setTab] = useState("rules");
  const [kindFilter, setKindFilter] = useState<"all" | RuleKind>("all");
  const [ruleKind, setRuleKind] = useState<RuleKind | null>(null);
  const [ruleOpen, setRuleOpen] = useState(false);
  const [ruleStep, setRuleStep] = useState<0 | 1 | 2>(0);
  function openRule(kind: RuleKind | null) {
    setRuleKind(kind);
    setRuleStep(kind ? 1 : 0);
    setRuleOpen(true);
  }
  function closeRule() {
    setRuleOpen(false);
    setRuleKind(null);
    setRuleStep(0);
  }
  const [selectedRuleId, setSelectedRuleId] = useState<string | number | null>(
    null,
  );

  const [accessRole, setAccessRole] = useState("");
  const [accessDatabase, setAccessDatabase] = useState("");
  const [accessTable, setAccessTable] = useState("");
  const [accesses, setAccesses] = useState<string[]>(["SELECT"]);

  const [scopePrincipal, setScopePrincipal] = useState("");
  const [scopeRole, setScopeRole] = useState("");
  const [scopeDatabase, setScopeDatabase] = useState("");
  const [scopeTable, setScopeTable] = useState("");
  const [scopeDimension, setScopeDimension] = useState("");
  const [scopeColumn, setScopeColumn] = useState("");
  const [scopeValues, setScopeValues] = useState("");

  const [maskRole, setMaskRole] = useState("");
  const [maskDatabase, setMaskDatabase] = useState("");
  const [maskTable, setMaskTable] = useState("");
  const [maskColumn, setMaskColumn] = useState("");
  const [maskType, setMaskType] = useState("MASK");

  const [effectivePrincipal, setEffectivePrincipal] = useState("");
  const [effectiveRole, setEffectiveRole] = useState("");
  const [effectiveDatabase, setEffectiveDatabase] = useState("");
  const [effectiveTable, setEffectiveTable] = useState("");
  const [effectivePolicyPage, setEffectivePolicyPage] = useState(1);
  const [effectivePolicyPageSize, setEffectivePolicyPageSize] = useState(10);

  const health = useQuery({
    queryKey: ["access-control", "health"],
    queryFn: () => api.get<Health>("/access-control/health"),
  });
  const policies = useQuery({
    queryKey: ["access-control", "policies"],
    queryFn: () => api.get<{ policies: Policy[] }>("/access-control/policies"),
  });
  const roles = useQuery({
    queryKey: ["access-control", "roles"],
    queryFn: () => api.get<{ roles: Role[] }>("/access-control/roles"),
  });
  const users = useQuery({
    queryKey: ["access-control", "users"],
    queryFn: () => api.get<{ users: AdminUser[] }>("/users"),
  });
  const databases = useQuery({
    queryKey: ["access-control", "databases"],
    queryFn: () => api.get<{ databases: string[] }>("/users/databases"),
  });

  const accessTables = useTables(accessDatabase);
  const scopeTables = useTables(scopeDatabase);
  const scopeColumns = useColumns(scopeDatabase, scopeTable);
  const maskTables = useTables(maskDatabase);
  const maskColumns = useColumns(maskDatabase, maskTable);
  const effectiveTables = useTables(effectiveDatabase);

  const refreshManagedState = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["access-control", "roles"] }),
      queryClient.invalidateQueries({
        queryKey: ["access-control", "policies"],
      }),
      queryClient.invalidateQueries({ queryKey: ["access-control", "health"] }),
    ]);

  const createRole = useMutation({
    mutationFn: () =>
      api.post("/access-control/roles", {
        name: newRole.trim(),
        description: newRoleDescription.trim(),
      }),
    onSuccess: async () => {
      setNewRole("");
      setNewRoleDescription("");
      await refreshManagedState();
      toast.success("Role created");
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Role creation failed",
      ),
  });

  const grantAccess = useMutation({
    mutationFn: () =>
      api.post("/access-control/data-access", {
        role: accessRole,
        catalog: "default_catalog",
        database: accessDatabase,
        table: accessTable,
        accesses,
      }),
    onSuccess: async () => {
      await refreshManagedState();
      closeRule();
      toast.success("Permission sent to Ranger");
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Permission update failed",
      ),
  });

  const putScope = useMutation({
    mutationFn: () =>
      api.post("/access-control/data-scopes", {
        principal: scopePrincipal,
        role: scopeRole,
        catalog: "default_catalog",
        database: scopeDatabase,
        table: scopeTable,
        bindings: [
          {
            dimension: scopeDimension,
            column: scopeColumn,
            values: scopeValues
              .split(",")
              .map((value) => value.trim())
              .filter(Boolean),
          },
        ],
      }),
    onSuccess: async () => {
      await refreshManagedState();
      closeRule();
      toast.success("Data scope sent to Ranger");
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Data scope update failed",
      ),
  });

  const putMask = useMutation({
    mutationFn: () =>
      api.post("/access-control/masks", {
        role: maskRole,
        catalog: "default_catalog",
        database: maskDatabase,
        table: maskTable,
        column: maskColumn,
        mask_type: maskType,
      }),
    onSuccess: async () => {
      await refreshManagedState();
      closeRule();
      toast.success("Column mask sent to Ranger");
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Mask update failed",
      ),
  });

  const effective = useMutation({
    mutationFn: () =>
      api.post<EffectiveAccess>("/access-control/effective-access", {
        principal: effectivePrincipal,
        active_role: effectiveRole,
        resource: `${effectiveDatabase}.${effectiveTable}`,
      }),
    onSuccess: () => setEffectivePolicyPage(1),
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Inspection failed"),
  });

  const state = health.data;
  const managedPolicies = policies.data?.policies ?? [];
  const managedRoles = roles.data?.roles ?? [];
  const roleOptions = managedRoles.map((item) => item.name);
  const userOptions = Array.from(
    new Set((users.data?.users ?? []).map((user) => user.username)),
  );
  const databaseOptions = databases.data?.databases ?? [];

  const filteredRoles = useMemo(() => {
    const query = roleSearch.trim().toLowerCase();
    return managedRoles.filter((item) =>
      [
        item.name,
        item.description ?? "",
        ...(item.users ?? []).map((user) => user.name),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query),
    );
  }, [managedRoles, roleSearch]);
  const visibleRoles = pageSlice(filteredRoles, rolePage, rolePageSize);

  const filteredPolicies = useMemo(() => {
    const query = policySearch.trim().toLowerCase();
    return managedPolicies.filter(
      (policy) =>
        (kindFilter === "all" || policyRuleKind(policy) === kindFilter) &&
        [
          policy.name,
          policyKind(policy),
          policyRoles(policy),
          policyResource(policy),
        ]
          .join(" ")
          .toLowerCase()
          .includes(query),
    );
  }, [kindFilter, managedPolicies, policySearch]);
  useNevaSurface({
    id: "access_control",
    route: "/access-control",
    title: "Data Access",
    context: () => ({
      view: {
        filters: { roleSearch, policySearch },
        summary: {
          roles: filteredRoles.length,
          policies: filteredPolicies.length,
          healthy: health.data?.healthy ?? null,
          changesWaitingToApply: health.data?.pending_propagation ?? null,
          drift: health.data?.drift_count ?? null,
        },
      },
    }),
    capabilities: [
      defineNevaCapability({
        name: "surface.refresh",
        risk: "safe",
        argsSchema: z.object({}),
        execute: () => refreshManagedState(),
      }),
      defineNevaCapability({
        name: "surface.set_filter",
        risk: "safe",
        argsSchema: z.object({
          filter: z.enum(["roles", "policies"]),
          value: z.string().max(120),
        }),
        execute: ({ filter, value }) => {
          if (filter === "roles") {
            setRoleSearch(value);
            setRolePage(1);
          } else {
            setPolicySearch(value);
            setPolicyPage(1);
          }
        },
      }),
    ],
    suggestedActions: [
      {
        label: "Who can read a table",
        prompt: "Which roles can read the sales_orders table?",
      },
      { label: "Hide a column", prompt: "How do I hide a column from a role?" },
    ],
  });
  const visiblePolicies = pageSlice(
    filteredPolicies,
    policyPage,
    policyPageSize,
  );

  const effectivePolicies = effective.data?.policies ?? [];
  const visibleEffectivePolicies = pageSlice(
    effectivePolicies,
    effectivePolicyPage,
    effectivePolicyPageSize,
  );

  const kindCounts = {
    access: managedPolicies.filter(
      (policy) => policyRuleKind(policy) === "access",
    ).length,
    rows: managedPolicies.filter((policy) => policyRuleKind(policy) === "rows")
      .length,
    mask: managedPolicies.filter((policy) => policyRuleKind(policy) === "mask")
      .length,
  };
  const activeKind = RULE_KINDS.find((item) => item.kind === ruleKind);
  const ruleReady =
    ruleKind === "access"
      ? Boolean(accessRole && accessDatabase && accessTable && accesses.length)
      : ruleKind === "rows"
        ? Boolean(
            scopePrincipal &&
              scopeRole &&
              scopeDatabase &&
              scopeTable &&
              scopeDimension &&
              scopeColumn &&
              scopeValues.trim(),
          )
        : ruleKind === "mask"
          ? Boolean(maskRole && maskDatabase && maskTable && maskColumn && maskType)
          : false;
  const ruleSaving =
    grantAccess.isPending || putScope.isPending || putMask.isPending;
  const ruleSummary: Array<{ label: string; value: React.ReactNode; mono?: boolean }> =
    ruleKind === "access"
      ? [
          { label: "Role", value: accessRole, mono: true },
          { label: "Table", value: `${accessDatabase}.${accessTable}`, mono: true },
          {
            label: "Allowed to",
            value: accesses.map((item) => PERMISSION_LABELS[item] ?? item).join(", "),
          },
        ]
      : ruleKind === "rows"
        ? [
            { label: "Person", value: scopePrincipal },
            { label: "Role", value: scopeRole, mono: true },
            { label: "Table", value: `${scopeDatabase}.${scopeTable}`, mono: true },
            { label: "Limit by", value: scopeDimension, mono: true },
            { label: "Matching column", value: scopeColumn, mono: true },
            { label: "Allowed values", value: scopeValues },
          ]
        : ruleKind === "mask"
          ? [
              { label: "Role", value: maskRole, mono: true },
              {
                label: "Column",
                value: `${maskDatabase}.${maskTable}.${maskColumn}`,
                mono: true,
              },
              {
                label: "Show values as",
                value: MASK_OPTIONS.find((option) => option.value === maskType)?.label ?? maskType,
              },
            ]
          : [];
  const selectedPolicy =
    managedPolicies.find(
      (policy) => (policy.id ?? policy.name) === selectedRuleId,
    ) ?? null;

  return (
    <Tabs
      value={tab}
      onValueChange={setTab}
      className="flex min-h-0 flex-1 flex-col gap-0 lg:flex-row"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Header className={HEADER_WITH_TABS}>
          <PageTitle
            title="Data Access"
            badge={<RangerStatus state={state} loading={health.isPending} />}
            description="Who can see which data. Every rule applies to every query, agent and dashboard."
            actions={
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Refresh"
                  disabled={
                    health.isFetching || policies.isFetching || roles.isFetching
                  }
                  onClick={() =>
                    void Promise.all([
                      health.refetch(),
                      policies.refetch(),
                      roles.refetch(),
                      users.refetch(),
                      databases.refetch(),
                    ])
                  }
                >
                  <RefreshCw
                    className={cn(health.isFetching && "animate-spin")}
                  />
                </Button>
                <Button onClick={() => openRule(null)}>
                  <Plus />
                  New rule
                </Button>
              </>
            }
          />
        </Header>
        <TabsList className={PAGE_TABS_LIST}>
          <TabsTrigger value="rules">
            Rules <TabCount>{managedPolicies.length}</TabCount>
          </TabsTrigger>
          <TabsTrigger value="effective">Check access</TabsTrigger>
          <TabsTrigger value="history">History</TabsTrigger>
          <TabsTrigger value="roles">
            Roles <TabCount>{managedRoles.length}</TabCount>
          </TabsTrigger>
        </TabsList>

        <Main scroll fluid className="flex flex-1 flex-col gap-4 px-6 pt-4">
          <TabsContent value="rules" className="flex flex-col gap-4">
            <div className="grid gap-3 md:grid-cols-3">
              {RULE_KINDS.map((item) => (
                <button
                  key={item.kind}
                  type="button"
                  onClick={() => openRule(item.kind)}
                  className="flex items-center gap-2.5 rounded-xl border border-border bg-surface px-3.5 py-3 text-start outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <IconTile icon={item.icon} tone={item.tone} />
                  <span className="flex min-w-0 flex-col">
                    <span className="type-body-medium text-foreground">
                      {item.title}
                    </span>
                    <span className="type-caption text-muted-foreground">
                      {item.description}
                    </span>
                  </span>
                </button>
              ))}
            </div>
            <Toolbar>
              <ToolbarSearch
                value={policySearch}
                onChange={(value) => {
                  setPolicySearch(value);
                  setPolicyPage(1);
                }}
                placeholder="Search rules"
              />
              <Segmented
                label="Rule kind"
                value={kindFilter}
                onChange={(value) => {
                  setKindFilter(value);
                  setPolicyPage(1);
                }}
                items={[
                  { value: "all", label: "All", count: managedPolicies.length },
                  { value: "access", label: "Allow", count: kindCounts.access },
                  {
                    value: "rows",
                    label: "Row filters",
                    count: kindCounts.rows,
                  },
                  { value: "mask", label: "Masks", count: kindCounts.mask },
                ]}
              />
            </Toolbar>
            {policies.isPending ? (
              <TableCard>
                <SkeletonRows rows={4} />
              </TableCard>
            ) : filteredPolicies.length ? (
              <TableCard>
                <PolicyTable
                  policies={visiblePolicies.items}
                  selected={selectedPolicy}
                  onSelect={(policy) =>
                    setSelectedRuleId(policy.id ?? policy.name)
                  }
                />
                {filteredPolicies.length > policyPageSize ? (
                  <TableFooterBar
                    page={visiblePolicies.currentPage}
                    pageSize={policyPageSize}
                    total={filteredPolicies.length}
                    onPageChange={setPolicyPage}
                    onPageSizeChange={(value) => {
                      setPolicyPageSize(value);
                      setPolicyPage(1);
                    }}
                  />
                ) : null}
              </TableCard>
            ) : (
              <div className="rounded-xl border border-border">
                <LakeEmpty
                  title={
                    policySearch || kindFilter !== "all"
                      ? "No matching rules"
                      : "No rules yet"
                  }
                  description={
                    policySearch || kindFilter !== "all"
                      ? "Try a different rule, role or table name."
                      : "Ranger enforces the rules LakeSpace writes. Start with one of the three kinds above."
                  }
                />
              </div>
            )}
          </TabsContent>

          <TabsContent value="effective" className="flex flex-col gap-3.5">
            <section
              aria-label="Check access"
              className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-surface px-3.5 py-3"
            >
              <div className="w-full sm:w-[180px]">
                <SelectField
                  label="Person"
                  value={effectivePrincipal}
                  options={userOptions}
                  placeholder="Select user"
                  onChange={setEffectivePrincipal}
                />
              </div>
              <div className="w-full sm:w-[200px]">
                <SelectField
                  label="Role"
                  value={effectiveRole}
                  options={roleOptions}
                  placeholder="Select role"
                  onChange={setEffectiveRole}
                />
              </div>
              <div className="w-full sm:w-[180px]">
                <SelectField
                  label="Database"
                  value={effectiveDatabase}
                  options={databaseOptions}
                  placeholder="Select database"
                  onChange={(value) => {
                    setEffectiveDatabase(value);
                    setEffectiveTable("");
                  }}
                />
              </div>
              <div className="w-full sm:w-[200px]">
                <SelectField
                  label="Table"
                  value={effectiveTable}
                  options={effectiveTables.data ?? []}
                  placeholder={
                    effectiveDatabase ? "Select table" : "Select database first"
                  }
                  disabled={!effectiveDatabase || effectiveTables.isLoading}
                  onChange={setEffectiveTable}
                />
              </div>
              <div className="ms-auto">
                <Button
                  disabled={
                    !effectivePrincipal ||
                    !effectiveRole ||
                    !effectiveDatabase ||
                    !effectiveTable ||
                    effective.isPending
                  }
                  onClick={() => effective.mutate()}
                >
                  <ShieldCheck />
                  Check
                </Button>
              </div>
            </section>

            {effective.data ? (
              <EffectiveResult
                result={effective.data}
                policies={visibleEffectivePolicies.items}
                total={effectivePolicies.length}
                page={visibleEffectivePolicies.currentPage}
                pageSize={effectivePolicyPageSize}
                onPageChange={setEffectivePolicyPage}
                onPageSizeChange={(value) => {
                  setEffectivePolicyPageSize(value);
                  setEffectivePolicyPage(1);
                }}
              />
            ) : (
              <div className="rounded-xl border border-border">
                <LakeEmpty
                  icon={ShieldCheck}
                  title="Nothing checked yet"
                  description="Pick a person, the role they use and a table, then check what they get."
                />
              </div>
            )}
          </TabsContent>

          <TabsContent value="history" className="flex flex-col gap-4">
            {tab === "history" ? <AccessHistoryTab /> : null}
          </TabsContent>

          <TabsContent value="roles" className="flex flex-col gap-4">
            <TabLead>
              A role is a group of people who need the same data, such as Sales
              Jakarta. People work under one role at a time and see exactly what
              that role is allowed.
            </TabLead>
            <Section
              title="Roles"
              description="Every role, and how many people have it."
            >
              <div className="space-y-4">
                <Toolbar>
                  <ToolbarSearch
                    value={roleSearch}
                    onChange={(value) => {
                      setRoleSearch(value);
                      setRolePage(1);
                    }}
                    placeholder="Search roles or people"
                  />
                  <span className="type-caption text-muted-foreground">
                    {filteredRoles.length}{" "}
                    {filteredRoles.length === 1 ? "role" : "roles"}
                  </span>
                </Toolbar>
                {filteredRoles.length ? (
                  <>
                    <TableCard>
                      <Table className="min-w-[640px]">
                        <TableHeader>
                          <TableRow className="hover:bg-transparent">
                            <TableHead className="w-[30%]">Role</TableHead>
                            <TableHead>Description</TableHead>
                            <TableHead className="w-36 text-right">
                              People
                            </TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {visibleRoles.items.map((item) => (
                            <TableRow key={item.id ?? item.name}>
                              <TableCell className="type-body-medium">
                                {item.name}
                              </TableCell>
                              <TableCell className="whitespace-normal text-muted-foreground">
                                {item.description || "No description"}
                              </TableCell>
                              <TableCell className="text-right tabular-nums">
                                {item.users?.length ?? 0}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                      <TableFooterBar
                        page={visibleRoles.currentPage}
                        pageSize={rolePageSize}
                        total={filteredRoles.length}
                        onPageChange={setRolePage}
                        onPageSizeChange={(value) => {
                          setRolePageSize(value);
                          setRolePage(1);
                        }}
                      />
                    </TableCard>
                  </>
                ) : (
                  <LakeEmpty
                    title={
                      roleSearch
                        ? "No matching roles"
                        : "No authorization roles"
                    }
                    description={
                      roleSearch
                        ? "Try a different role or person."
                        : "Create the first role below, then give it data with a rule on the Rules tab."
                    }
                  />
                )}
              </div>
            </Section>

            <Section
              title="Create a role"
              description="Name the group. Give it data afterwards with a rule on the Rules tab."
            >
              <div className="grid gap-4 lg:grid-cols-2">
                <TextField
                  id="role-name"
                  label="Name"
                  placeholder="SALES_JAKARTA"
                  value={newRole}
                  onChange={setNewRole}
                />
                <TextField
                  id="role-description"
                  label="Description"
                  placeholder="Sales team in Jakarta"
                  value={newRoleDescription}
                  onChange={setNewRoleDescription}
                />
              </div>
              <div className="mt-3.5 flex justify-end">
                <Button
                  disabled={!newRole.trim() || createRole.isPending}
                  onClick={() => createRole.mutate()}
                >
                  Create role
                </Button>
              </div>
            </Section>
          </TabsContent>
        </Main>
      </div>

      {tab === "rules" && selectedPolicy ? (
        <RuleInspector
          policy={selectedPolicy}
          onClose={() => setSelectedRuleId(null)}
        />
      ) : null}

      <Dialog
        open={ruleOpen}
        onOpenChange={(open) => {
          if (!open) closeRule();
        }}
      >
        <DialogContent placement="top" className="top-16 sm:max-w-[600px]">
          <DialogTitleRow
            title="New rule"
            description="Applies to every query, agent and dashboard once Ranger syncs."
          />
          <RuleSteps step={ruleStep} />
          {ruleStep === 0 ? (
            <RadioGroup
              aria-label="Rule kind"
              value={ruleKind ?? ""}
              onValueChange={(value) => setRuleKind(value as RuleKind)}
              className="gap-1.5"
            >
              {RULE_KINDS.map((item) => (
                <label
                  key={item.kind}
                  className={cn(
                    "flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2.5",
                    ruleKind === item.kind
                      ? "border-lake bg-selected outline outline-[0.5px] outline-lake"
                      : "border-border",
                  )}
                >
                  <RadioGroupItem value={item.kind} />
                  <IconTile icon={item.icon} tone={item.tone} size={24} />
                  <span className="flex min-w-0 flex-col">
                    <span className="type-body-medium text-foreground">
                      {item.title}
                    </span>
                    <span className="type-caption text-muted-foreground">
                      {item.description}
                    </span>
                  </span>
                </label>
              ))}
            </RadioGroup>
          ) : null}
          {ruleStep > 0 && activeKind ? (
            <div className="flex items-center gap-2">
              <IconTile icon={activeKind.icon} tone={activeKind.tone} size={24} />
              <h2 className="type-body-medium text-foreground">
                {activeKind.title}
              </h2>
              <span className="type-caption text-muted-foreground">
                {activeKind.label}
              </span>
            </div>
          ) : null}
          {ruleStep === 1 && ruleKind === "access" ? (
            <div className="grid gap-3 sm:grid-cols-2">
                <SelectField
                  label="Role"
                  value={accessRole}
                  options={roleOptions}
                  placeholder="Select role"
                  onChange={setAccessRole}
                />
                <SelectField
                  label="Database"
                  value={accessDatabase}
                  options={databaseOptions}
                  placeholder="Select database"
                  onChange={(value) => {
                    setAccessDatabase(value);
                    setAccessTable("");
                  }}
                />
                <SelectField
                  label="Table"
                  value={accessTable}
                  options={accessTables.data ?? []}
                  placeholder={
                    accessDatabase ? "Select table" : "Select database first"
                  }
                  disabled={!accessDatabase || accessTables.isLoading}
                  onChange={setAccessTable}
                />
                <MultiSelectField
                  label="Allowed to"
                  values={accesses}
                  options={PERMISSION_OPTIONS}
                  labels={PERMISSION_LABELS}
                  placeholder="Choose what it may do"
                  onChange={setAccesses}
                />
              </div>
          ) : null}
          {ruleStep === 1 && ruleKind === "rows" ? (
            <div className="grid gap-3 sm:grid-cols-2">
                <SelectField
                  label="Person"
                  value={scopePrincipal}
                  options={userOptions}
                  placeholder="Select user"
                  onChange={setScopePrincipal}
                />
                <SelectField
                  label="Role"
                  value={scopeRole}
                  options={roleOptions}
                  placeholder="Select role"
                  onChange={setScopeRole}
                />
                <SelectField
                  label="Database"
                  value={scopeDatabase}
                  options={databaseOptions}
                  placeholder="Select database"
                  onChange={(value) => {
                    setScopeDatabase(value);
                    setScopeTable("");
                    setScopeDimension("");
                    setScopeColumn("");
                  }}
                />
                <SelectField
                  label="Table"
                  value={scopeTable}
                  options={scopeTables.data ?? []}
                  placeholder={
                    scopeDatabase ? "Select table" : "Select database first"
                  }
                  disabled={!scopeDatabase || scopeTables.isLoading}
                  onChange={(value) => {
                    setScopeTable(value);
                    setScopeDimension("");
                    setScopeColumn("");
                  }}
                />
                <SelectField
                  label="Limit by"
                  value={scopeDimension}
                  options={scopeColumns.data ?? []}
                  placeholder={
                    scopeTable
                      ? "Select what to limit by"
                      : "Select table first"
                  }
                  disabled={!scopeTable || scopeColumns.isLoading}
                  onChange={(value) => {
                    setScopeDimension(value);
                    if (!scopeColumn) setScopeColumn(value);
                  }}
                />
                <SelectField
                  label="Matching column"
                  value={scopeColumn}
                  options={scopeColumns.data ?? []}
                  placeholder={
                    scopeTable ? "Select column" : "Select table first"
                  }
                  disabled={!scopeTable || scopeColumns.isLoading}
                  onChange={setScopeColumn}
                />
                <div className="sm:col-span-2">
                  <TextField
                    id="scope-values"
                    label="Allowed values"
                    value={scopeValues}
                    placeholder="Jakarta, Bandung"
                    onChange={setScopeValues}
                  />
                  <p className="mt-1.5 type-caption text-muted-foreground">
                    Separate values with commas. A row matching any of them is
                    shown.
                  </p>
                </div>
              </div>
          ) : null}
          {ruleStep === 1 && ruleKind === "mask" ? (
            <div className="grid gap-3 sm:grid-cols-2">
                <SelectField
                  label="Role"
                  value={maskRole}
                  options={roleOptions}
                  placeholder="Select role"
                  onChange={setMaskRole}
                />
                <SelectField
                  label="Database"
                  value={maskDatabase}
                  options={databaseOptions}
                  placeholder="Select database"
                  onChange={(value) => {
                    setMaskDatabase(value);
                    setMaskTable("");
                    setMaskColumn("");
                  }}
                />
                <SelectField
                  label="Table"
                  value={maskTable}
                  options={maskTables.data ?? []}
                  placeholder={
                    maskDatabase ? "Select table" : "Select database first"
                  }
                  disabled={!maskDatabase || maskTables.isLoading}
                  onChange={(value) => {
                    setMaskTable(value);
                    setMaskColumn("");
                  }}
                />
                <SelectField
                  label="Column"
                  value={maskColumn}
                  options={maskColumns.data ?? []}
                  placeholder={
                    maskTable ? "Select column" : "Select table first"
                  }
                  disabled={!maskTable || maskColumns.isLoading}
                  onChange={setMaskColumn}
                />
                <ChoiceField
                  id="mask-type"
                  label="Show values as"
                  value={maskType}
                  options={MASK_OPTIONS}
                  onChange={setMaskType}
                />
              </div>
          ) : null}
          {ruleStep === 2 ? (
            <>
              <PropertyList items={ruleSummary} keyWidth={120} />
              <Callout tone="info">
                Data Access rules apply on top of role privileges. The change
                is recorded in Audit.
              </Callout>
            </>
          ) : null}
          <DialogFooter>
            {ruleStep > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                className="me-auto"
                onClick={() => setRuleStep(ruleStep === 2 ? 1 : 0)}
              >
                <ChevronLeft />
                Back
              </Button>
            ) : null}
            <Button variant="ghost" onClick={closeRule}>
              Cancel
            </Button>
            {ruleStep === 0 ? (
              <Button disabled={!ruleKind} onClick={() => setRuleStep(1)}>
                Next
              </Button>
            ) : ruleStep === 1 ? (
              <Button disabled={!ruleReady} onClick={() => setRuleStep(2)}>
                Review
              </Button>
            ) : (
              <Button
                disabled={!ruleReady || ruleSaving}
                onClick={() => {
                  if (ruleKind === "access") grantAccess.mutate();
                  else if (ruleKind === "rows") putScope.mutate();
                  else if (ruleKind === "mask") putMask.mutate();
                }}
              >
                {activeKind?.action ?? "Save rule"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Tabs>
  );
}
