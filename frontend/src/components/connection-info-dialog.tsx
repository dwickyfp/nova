import { useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Copy, X } from "lucide-react";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/auth-store";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

type ProxyInfo = {
  enabled: boolean;
  host: string;
  port: number;
};

type ConnectionInfoDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function ConnectionInfoDialog({
  open,
  onOpenChange,
}: ConnectionInfoDialogProps) {
  const user = useAuthStore((state) => state.auth.user);
  const [info, setInfo] = useState<ProxyInfo | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(false);
    setInfo(null);
    api
      .get<{ proxy: ProxyInfo }>("/system/info")
      .then((res) => {
        if (!cancelled) setInfo(res.proxy);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, attempt]);

  const example =
    info?.enabled && info.host
      ? `mysql -h '${info.host.replace(/'/g, "'\\''")}' -P ${info.port} -u <your_username> -p`
      : "";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* 81 dialog: header 64 (padding 0 12 0 20) with Title/Section, a
          caption and a ghost close; body padding 4 20 20; footer 56 with a
          top border and the action on the right. */}
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[560px]"
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          titleRef.current?.focus();
        }}
      >
        <div className="flex min-h-16 shrink-0 items-center gap-2.5 ps-5 pe-3">
          <DialogHeader className="mx-0 min-w-0 flex-1 gap-0.5 p-0 text-start">
            <DialogTitle
              ref={titleRef}
              tabIndex={-1}
              className="type-title-section text-foreground outline-none"
            >
              Account details
            </DialogTitle>
            <DialogDescription className="type-caption text-muted-foreground">
              Your LakeSpace account and connection settings.
            </DialogDescription>
          </DialogHeader>
          <DialogClose asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Close">
              <X aria-hidden="true" />
            </Button>
          </DialogClose>
        </div>
        <Tabs
          defaultValue="account"
          className="min-h-0 flex-1 gap-0 overflow-hidden"
        >
          <div className="shrink-0 px-5">
            <TabsList aria-label="Account information" className="w-full justify-start overflow-x-auto">
              <TabsTrigger value="account">Account</TabsTrigger>
              <TabsTrigger value="connection">Connection</TabsTrigger>
              <TabsTrigger value="commands">SQL commands</TabsTrigger>
            </TabsList>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-2 pb-5">
            <TabsContent value="account" className="m-0">
              <DetailsTable
                rows={[
                  { label: "Login name", value: user?.username ?? "" },
                  { label: "Active role", value: user?.activeRole ?? "" },
                  {
                    label: "Available roles",
                    value: user?.roles.join(", ") ?? "",
                  },
                  { label: "Console URL", value: window.location.origin },
                  { label: "SQL engine", value: "StarRocks" },
                  { label: "Client protocol", value: "MySQL" },
                ]}
              />
            </TabsContent>
            <TabsContent value="connection" className="m-0">
              {error ? (
                <div
                  role="alert"
                  className="mt-3 flex items-center gap-2.5 rounded-lg bg-status-danger-bg px-3 py-2.5"
                >
                  <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-status-danger" />
                  <p className="min-w-0 flex-1 type-body text-foreground">
                    Connection details could not be loaded.
                  </p>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setAttempt((value) => value + 1)}
                  >
                    Try again
                  </Button>
                </div>
              ) : !info ? (
                <p role="status" className="py-8 text-center type-body text-muted-foreground">
                  Loading connection details…
                </p>
              ) : (
                <>
                  <DetailsTable
                    rows={[
                      {
                        label: "SQL connection",
                        value: info.enabled ? "Enabled" : "Disabled",
                      },
                      { label: "Host", value: info.host, mono: true },
                      { label: "Port", value: String(info.port), mono: true },
                      { label: "Username", value: user?.username ?? "" },
                      {
                        label: "Authentication",
                        value: "Your StarRocks account",
                      },
                    ]}
                  />
                  <p className="mt-3 type-caption text-muted-foreground">
                    {info.enabled
                      ? "Connect with any MySQL-compatible client using your LakeSpace username and password."
                      : "SQL client connections are turned off for this LakeSpace instance."}
                  </p>
                </>
              )}
            </TabsContent>
            <TabsContent value="commands" className="m-0 flex flex-col gap-5 pt-3">
              <CommandBlock
                title="Connect from your terminal"
                description="Replace <your_username> with your login name. You will be prompted for your password."
                value={example}
                unavailable={
                  error
                    ? "Connection details are unavailable. Try again in the Connection tab."
                    : !info
                      ? "Loading connection details…"
                      : "SQL client connections are turned off."
                }
              />
              <CommandBlock
                title="Query a stage file"
                description="Replace the stage and file names with a file you have access to."
                value="SELECT * FROM @stage1.data.csv;"
              />
            </TabsContent>
          </div>
        </Tabs>
        <div className="flex h-14 shrink-0 items-center justify-end gap-2 border-t border-border px-5">
          <DialogClose asChild>
            <Button variant="secondary">Close</Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function DetailsTable({
  rows,
}: {
  rows: { label: string; value: string; mono?: boolean }[];
}) {
  return (
    <table className="w-full table-fixed text-start">
      <thead className="sr-only">
        <tr>
          <th scope="col">Name</th>
          <th scope="col">Value</th>
          <th scope="col">Copy value</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ label, value, mono }) => (
          <tr key={label} className="border-b border-divider last:border-b-0">
            <th
              scope="row"
              className="w-[38%] py-2 pe-3 text-start align-middle type-body font-normal text-muted-foreground"
            >
              {label}
            </th>
            <td
              className={cn(
                "py-2 align-middle type-body text-foreground [overflow-wrap:anywhere]",
                mono && "font-mono text-[11px]",
              )}
            >
              {value || (
                <span className="text-muted-foreground">Not available</span>
              )}
            </td>
            <td className="w-8 py-1 text-end align-middle">
              <CopyButton label={label} value={value} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function CommandBlock({
  title,
  description,
  value,
  unavailable,
}: {
  title: string;
  description: string;
  value: string;
  unavailable?: string;
}) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="type-body-medium text-foreground">{title}</h3>
      <p className="type-caption text-muted-foreground">{description}</p>
      {value ? (
        <div className="mt-1.5 flex items-center gap-2 rounded-xl border border-border bg-subtle py-1.5 ps-3 pe-1.5">
          <code className="min-w-0 flex-1 font-mono text-[11px] leading-[18px] [overflow-wrap:anywhere]">
            {value}
          </code>
          <CopyButton label={title} value={value} />
        </div>
      ) : (
        <p role="status" className="py-2 type-body text-muted-foreground">
          {unavailable}
        </p>
      )}
    </section>
  );
}

function CopyButton({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Could not copy. Select and copy the value manually.");
    }
  }

  return (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      className="text-muted-foreground hover:text-foreground"
      onClick={() => void handleCopy()}
      disabled={!value}
      aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
    </Button>
  );
}
