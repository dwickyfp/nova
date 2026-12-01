import { useState } from "react";
import { ChevronDown, Search, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/**
 * Multi-role field (frame 40a "Other roles"): a 32 px box with a tag per
 * chosen role, "Add a role" and a chevron. It opens a searchable checkbox
 * list of the roles that can be granted.
 */
export function RoleTagsPicker({
  id,
  label,
  options,
  value,
  onChange,
  placeholder = "Add a role",
}: {
  id?: string;
  label: string;
  options: string[];
  value: string[];
  onChange: (value: string[]) => void;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const shown = query
    ? options.filter((role) => role.toLowerCase().includes(query))
    : options;

  function toggle(role: string, on: boolean) {
    onChange(on ? [...value, role] : value.filter((item) => item !== role));
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          aria-label={label}
          className={cn(
            "flex min-h-8 w-full flex-wrap items-center gap-1.5 rounded-md border border-input bg-surface px-2 py-[6px] text-start",
            "focus-visible:border-lake focus-visible:ring-[3px] focus-visible:ring-lake/18 focus-visible:outline-none",
            open && "border-lake ring-[3px] ring-lake/18",
          )}
        >
          {value.map((role) => (
            <Badge key={role} variant="secondary" className="type-mono">
              {role}
              <X
                aria-label={`Remove ${role}`}
                role="button"
                className="cursor-pointer"
                onPointerDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  toggle(role, false);
                }}
              />
            </Badge>
          ))}
          <span className="min-w-0 flex-1 truncate type-body text-muted-foreground">
            {placeholder}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-[13px] shrink-0 text-muted-foreground"
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) p-0"
      >
        <div className="flex h-[30px] items-center gap-1.5 border-b border-border px-2">
          <Search
            aria-hidden="true"
            className="size-[13px] text-muted-foreground"
          />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search roles"
            aria-label="Search roles"
            className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div
          role="group"
          aria-label={label}
          className="max-h-[220px] overflow-y-auto p-1"
        >
          {shown.length === 0 ? (
            <p className="px-2 py-2 type-body text-muted-foreground">
              {options.length === 0
                ? "No other roles to grant."
                : "No roles match the search."}
            </p>
          ) : (
            shown.map((role) => (
              <label
                key={role}
                className="flex h-7 cursor-pointer items-center gap-2 rounded-sm px-2 hover:bg-muted"
              >
                <Checkbox
                  checked={value.includes(role)}
                  onCheckedChange={(next) => toggle(role, next === true)}
                />
                <span className="truncate type-mono text-foreground">
                  {role}
                </span>
              </label>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
