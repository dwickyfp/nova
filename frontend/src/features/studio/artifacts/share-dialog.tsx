/**
 * AR10c Share: people and roles with Can view or Can edit, edit-access
 * requests, general access and Copy link. RULES §10b: sharing never widens
 * data access, so every row reads with the viewer's own role.
 */
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Building, Check, ChevronDown, Link, Share2, UserPlus, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { artifactKeys, studioArtifactsApi, type ArtifactDetail, type Grant, type Sharing } from "./api";
import { PersonAvatar, ToneTile, editedWhen, toneOf } from "./kit";

type Level = "view" | "edit";
/** A 40 px row; on a phone (M21) a 58 px touch row with a hairline under it. */
const PHONE_ROW = "flex h-10 items-center gap-2.5 max-sm:h-[58px] max-sm:gap-3 max-sm:border-b max-sm:border-divider max-sm:last:border-b-0";
const LEVEL: Record<Level, string> = { view: "Can view", edit: "Can edit" };

function AccessPicker({
  value,
  onChange,
  boxed = false,
  onRemove,
  label,
}: {
  value: Level;
  onChange: (value: Level) => void;
  boxed?: boolean;
  onRemove?: () => void;
  label: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={label}
        className={cn(
          "inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md ps-2 pe-1.5 type-caption text-ink-secondary outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring",
          "max-sm:h-9 max-sm:gap-1.5 max-sm:rounded-full max-sm:border max-sm:border-border max-sm:ps-3.5 max-sm:pe-3 max-sm:text-[14px] max-sm:leading-5 max-sm:text-foreground",
          boxed && "border border-border",
        )}
      >
        {LEVEL[value]}
        <ChevronDown aria-hidden="true" className="size-[11px] text-muted-foreground max-sm:size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-36">
        {(["view", "edit"] as const).map((level) => (
          <DropdownMenuItem key={level} onSelect={() => onChange(level)}>
            <span className="flex-1">{LEVEL[level]}</span>
            {value === level ? <Check aria-hidden="true" /> : null}
          </DropdownMenuItem>
        ))}
        {onRemove ? <DropdownMenuItem variant="destructive" onSelect={onRemove}>Remove access</DropdownMenuItem> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Roles are written in capitals (FINANCE, SALES_READ); anything else names a person. */
function grantFor(text: string, access: Level): Grant | null {
  const name = text.trim().replace(/\s+role$/i, "");
  if (!/^[A-Za-z0-9_.@-]{1,128}$/.test(name)) return null;
  return { type: /^[A-Z0-9_]+$/.test(name) ? "role" : "person", name, access };
}

export function ShareDialog({
  artifact,
  open,
  onOpenChange,
}: {
  artifact: ArtifactDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const [level, setLevel] = useState<Level>("edit");
  const sharing: Sharing = artifact.sharing ?? { grants: [], general: "restricted", general_access: "view" };
  const save = useMutation({
    mutationFn: ({ sharing: next, declined }: { sharing: Sharing; declined?: string[] }) =>
      studioArtifactsApi.setSharing(artifact.artifact_id, artifact.revision, next, declined),
    onSuccess: (detail) => {
      queryClient.setQueryData(artifactKeys.one(artifact.artifact_id), detail);
      void queryClient.invalidateQueries({ queryKey: artifactKeys.list });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const update = (grants: Grant[], extra: Partial<Sharing> = {}) => save.mutate({ sharing: { ...sharing, ...extra, grants } });
  const invite = () => {
    const grant = grantFor(draft, level);
    if (!grant) {
      toast.error("Enter a person's user name or a role.");
      return;
    }
    update([...sharing.grants.filter((g) => !(g.type === grant.type && g.name === grant.name)), grant]);
    setDraft("");
  };
  const link = `${window.location.origin}/studio?view=artifacts&artifact=${encodeURIComponent(artifact.artifact_id)}`;
  const people = sharing.grants.filter((g) => g.type === "person");
  const roles = sharing.grants.filter((g) => g.type === "role");
  const requests = artifact.access_requests ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3 sm:top-[110px] sm:max-w-[540px] max-sm:top-auto max-sm:bottom-0 max-sm:max-h-[calc(100dvh-44px)] max-sm:max-w-full max-sm:translate-y-0 max-sm:overflow-y-auto max-sm:rounded-b-none max-sm:flex max-sm:min-h-[626px] max-sm:flex-col max-sm:rounded-t-[20px] max-sm:border-0 max-sm:px-3 max-sm:pb-[max(18px,env(safe-area-inset-bottom))]" data-testid="share-dialog">
        {/* M21: on a phone the sheet keeps a grabber and a 56 px title row. */}
        <div aria-hidden="true" className="-mb-3 flex h-5 shrink-0 items-center justify-center sm:hidden">
          <span className="h-[5px] w-9 rounded-full bg-[var(--border-strong)]" />
        </div>
        <div className="-mx-5 flex items-start gap-2.5 pt-4 pr-10 pb-0.5 pl-5 max-sm:-mx-3 max-sm:items-center max-sm:pt-1 max-sm:pl-5">
          <span className="contents max-sm:hidden">
            <ToneTile tone="lake">
              <Share2 />
            </ToneTile>
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <DialogTitle className="max-sm:truncate max-sm:text-[18px] max-sm:leading-6">Share “{artifact.title}”</DialogTitle>
            <DialogDescription className="max-sm:sr-only">People open it with their own role. They only see the rows that role can read.</DialogDescription>
          </div>
        </div>
        <form
          className="flex items-center gap-1.5 max-sm:gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            invite();
          }}
        >
          <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-[7px] border-[1.5px] border-lake ps-2.5 pe-1 max-sm:h-12 max-sm:rounded-xl max-sm:border max-sm:border-input max-sm:ps-3">
            <UserPlus aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground max-sm:hidden" />
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              aria-label="Add people or roles"
              placeholder="Add people or roles"
              className="min-w-0 flex-1 bg-transparent type-body outline-none placeholder:text-disabled max-sm:text-[16px] max-sm:leading-[22px] max-sm:placeholder:text-muted-foreground"
            />
            <span className="contents max-sm:hidden">
              <AccessPicker value={level} onChange={setLevel} label="Access for new people" />
            </span>
          </div>
          <Button type="submit" size="sm" disabled={!draft.trim() || save.isPending} className="max-sm:h-12 max-sm:rounded-xl max-sm:px-4 max-sm:text-[16px]">
            Invite
          </Button>
        </form>
        <div className="type-caption-medium text-ink-secondary">Who has access</div>
        <ul className="flex flex-col gap-1.5 max-sm:gap-0" aria-label="Who has access">
          <li className={PHONE_ROW}>
            <PersonAvatar person={artifact.owner} tone={toneOf(0)} size={32} />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate type-body-medium max-sm:text-[14px] max-sm:leading-5">{artifact.owner.display_name} (you)</span>
              <span className="truncate type-caption text-muted-foreground max-sm:text-[12px] max-sm:leading-4">Owner of this artifact</span>
            </div>
            <span className="type-caption text-muted-foreground">Owner</span>
          </li>
          {people.map((grant, index) => (
            <li key={`p-${grant.name}`} className={PHONE_ROW}>
              <PersonAvatar person={{ initials: grant.name.slice(0, 2).toUpperCase(), display_name: grant.name }} tone={toneOf(index + 1)} size={32} />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate type-body-medium max-sm:text-[14px] max-sm:leading-5">{grant.name}</span>
                <span className="truncate type-caption text-muted-foreground max-sm:text-[12px] max-sm:leading-4">Opens with their own role</span>
              </div>
              <AccessPicker
                label={`Access for ${grant.name}`}
                value={grant.access}
                onChange={(access) => update(sharing.grants.map((g) => (g === grant ? { ...g, access } : g)))}
                onRemove={() => update(sharing.grants.filter((g) => g !== grant))}
              />
            </li>
          ))}
          {roles.map((grant) => (
            <li key={`r-${grant.name}`} className={PHONE_ROW}>
              <span className="flex size-8 items-center justify-center">
                <ToneTile tone="slate">
                  <Users />
                </ToneTile>
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate type-body-medium max-sm:text-[14px] max-sm:leading-5">{grant.name} role</span>
                <span className="truncate type-caption text-muted-foreground max-sm:text-[12px] max-sm:leading-4">Everyone using this role</span>
              </div>
              <AccessPicker
                label={`Access for ${grant.name} role`}
                value={grant.access}
                onChange={(access) => update(sharing.grants.map((g) => (g === grant ? { ...g, access } : g)))}
                onRemove={() => update(sharing.grants.filter((g) => g !== grant))}
              />
            </li>
          ))}
          {requests.map((request, index) => (
            <li key={`q-${request.principal}`} className={PHONE_ROW}>
              <PersonAvatar person={request} tone={toneOf(people.length + index + 1)} size={32} />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate type-body-medium max-sm:text-[14px] max-sm:leading-5">{request.display_name}</span>
                <span className="truncate type-caption text-muted-foreground max-sm:text-[12px] max-sm:leading-4">
                  Asked for edit access · {editedWhen(request.requested_at)}
                </span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => save.mutate({ sharing, declined: [request.principal] })}
              >
                Decline
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() =>
                  update([
                    ...sharing.grants.filter((g) => !(g.type === "person" && g.name === request.principal)),
                    { type: "person", name: request.principal, access: "edit" },
                  ])
                }
              >
                <Check aria-hidden="true" />
                Allow edit
              </Button>
            </li>
          ))}
        </ul>
        <div className="h-px bg-border max-sm:hidden" />
        <div className="type-caption-medium text-ink-secondary">General access</div>
        <div className="flex h-11 items-center gap-2.5 max-sm:h-[58px] max-sm:gap-3">
          <ToneTile tone="lake">
            <Building />
          </ToneTile>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <DropdownMenu>
              <DropdownMenuTrigger className="inline-flex w-fit max-w-full items-center gap-1 rounded-xs type-body-medium outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:text-[14px] max-sm:leading-5">
                <span className="truncate">{sharing.general === "organization" ? "Anyone in your organization with the link" : "Restricted"}</span>
                <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem onSelect={() => update(sharing.grants, { general: "restricted" })}>Restricted</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => update(sharing.grants, { general: "organization" })}>
                  Anyone in your organization with the link
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <span className="truncate type-caption text-muted-foreground max-sm:text-[12px] max-sm:leading-4">
              {sharing.general === "organization"
                ? "Each viewer still sees only the rows their role can read."
                : "Only the people and roles above can open it."}
            </span>
          </div>
          {sharing.general === "organization" ? (
            <AccessPicker
              boxed
              label="General access"
              value={sharing.general_access}
              onChange={(general_access) => update(sharing.grants, { general_access })}
            />
          ) : null}
        </div>
        <DialogFooter className="sm:justify-between max-sm:mt-auto max-sm:flex-row max-sm:gap-2 max-sm:pt-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="max-sm:h-11 max-sm:flex-1 max-sm:rounded-[10px] max-sm:text-[16px]"
            onClick={() => {
              void navigator.clipboard?.writeText(link).then(
                () => toast.success("Link copied"),
                () => toast.error("The link could not be copied."),
              );
            }}
          >
            <Link aria-hidden="true" />
            Copy link
          </Button>
          <Button type="button" size="sm" className="max-sm:h-11 max-sm:flex-1 max-sm:rounded-[10px] max-sm:text-[16px]" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
