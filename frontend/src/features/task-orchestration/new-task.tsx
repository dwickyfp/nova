import type { TaskDraft } from "./task-templates";
import { useRef, useState } from "react";
import { fetchSchedulePreview } from "./api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Folder,
  CalendarClock,
  Workflow,
  Play,
  Plus,
  Check,
} from "lucide-react";
import { api } from "@/lib/api-client";
import { switchSessionRole } from "@/hooks/use-switch-role";
import { useAuthStore } from "@/stores/auth-store";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const schedules = [
  [
    "clock",
    "On a schedule",
    "Every day, every hour or a custom pattern",
    CalendarClock,
  ],
  [
    "file",
    "When a file arrives",
    "Watch a stage folder for new files. Unavailable until pipes support stream triggers.",
    Folder,
  ],
  [
    "after",
    "After another task",
    "Start when an upstream task succeeds",
    Workflow,
  ],
  ["manual", "Only when someone runs it", "No schedule", Play],
] as const;
type Mode = Exclude<(typeof schedules)[number][0], "file">;
const ident = /^[A-Za-z_][A-Za-z0-9_]*$/;
const validName = (value: string) =>
  value.split(".").length <= 3 &&
  value.split(".").every((part) => ident.test(part));
const quoteName = (value: string) =>
  value
    .split(".")
    .map((part) => "`" + part + "`")
    .join(".");
const choiceStyle =
  "border-input bg-background h-8 rounded-md border px-2 text-sm";

export function NewTask({
  close,
  seed,
}: {
  close: () => void;
  seed?: TaskDraft;
}) {
  const user = useAuthStore((state) => state.auth.user);
  const client = useQueryClient();
  const [step, setStep] = useState(0);
  const [name, setName] = useState(seed?.name ?? "");
  const [role, setRole] = useState(user?.activeRole ?? "");
  const [statements, setStatements] = useState(seed?.sql ?? [""]);
  const [mode, setMode] = useState<Mode>("clock");
  const [repeat, setRepeat] = useState("daily");
  const [customCron, setCustomCron] = useState("0 6 * * 1-5");
  const [time, setTime] = useState("06:00");
  const [zone, setZone] = useState(
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [selected, setSelected] = useState([0, 1, 2, 3, 4]);
  const [source, setSource] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const inflight = useRef(false);
  const changedRole = useRef(false);
  function finish() {
    close();
    if (changedRole.current) window.location.reload();
  }
  const [error, setError] = useState("");
  const roles = user?.roles ?? [];
  const [hour, minute] = time.split(":").map(Number);
  const cronDays = selected
    .map((n) => (n + 1) % 7)
    .sort()
    .join(",");
  const cron =
    repeat === "custom"
      ? customCron.trim()
      : [minute, repeat === "hourly" ? "*" : hour, "*", "*", cronDays].join(
          " ",
        );
  const preview = useQuery({
    queryKey: ["task-orchestration", "schedule-preview", cron, zone],
    queryFn: ({ signal }) => fetchSchedulePreview(cron, zone, signal),
    enabled:
      step === 2 &&
      mode === "clock" &&
      Boolean(
        zone && (repeat === "custom" ? customCron : selected.length && time),
      ),
    retry: false,
    staleTime: 30_000,
  });
  function sql() {
    if (!validName(name))
      throw new Error(
        "Enter a valid task name, optionally qualified by database and schema.",
      );
    if (!roles.includes(role))
      throw new Error("Choose a role assigned to you.");
    if (statements.some((value) => !value.trim()))
      throw new Error("Enter SQL for each step.");
    let schedule = "";
    if (mode === "clock") {
      if (!/^[A-Za-z_+0-9/-]+$/.test(zone))
        throw new Error("Enter a valid time zone.");
      new Intl.DateTimeFormat("en", { timeZone: zone });
      if (
        repeat !== "custom" &&
        (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || !selected.length)
      )
        throw new Error("Choose a time and at least one day.");
      if (!cron || !/^[0-9A-Za-z*,/ ?-]+$/.test(cron))
        throw new Error("Enter a valid cron pattern.");
      schedule = " SCHEDULE = 'USING CRON " + cron + " " + zone + "'";
    } else if (mode === "after") {
      if (!validName(source)) throw new Error("Enter the parent task name.");
      schedule = " AFTER " + quoteName(source);
    }
    const body =
      statements.length === 1
        ? statements[0].trim()
        : "BEGIN\n" +
          statements
            .map((value) => value.trim().replace(/;+$/, "") + ";")
            .join("\n") +
          "\nEND";
    return "CREATE TASK " + quoteName(name) + schedule + " AS " + body;
  }
  async function create(allowSwitch: boolean) {
    if (inflight.current) return;
    setError("");
    const current = useAuthStore.getState().auth.user;
    if (
      !current ||
      current.username !== user?.username ||
      !current.roles.includes(role)
    ) {
      setError(
        "The role assignment changed. Review the task before creating it.",
      );
      return;
    }
    let definition: string;
    try {
      definition = sql();
    } catch (cause) {
      setError((cause as Error).message);
      return;
    }
    const switching = current.activeRole !== role;
    if (switching && !allowSwitch) {
      setConfirm(true);
      return;
    }
    inflight.current = true;
    setBusy(true);
    try {
      const actor = switching ? await switchSessionRole(role) : current;
      const securityEpoch = useAuthStore.getState().securityEpoch;
      if (switching) {
        changedRole.current = true;
        await client.cancelQueries();
        client.clear();
      }
      const result = await api.request<{ success: boolean; error?: string }[]>(
        "/task-orchestration/definitions",
        {
          method: "POST",
          securityEpoch,
          body: JSON.stringify({
            sql: definition,
            role,
            security_context_version: actor.securityContextVersion,
          }),
        },
      );
      if (!result[0]?.success)
        throw new Error(result[0]?.error ?? "Task creation was not confirmed.");
      await client.invalidateQueries({
        queryKey: ["task-orchestration", "graphs"],
      });
      finish();
    } catch (cause) {
      setError((cause as Error).message);
      setConfirm(false);
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) finish();
      }}
    >
      <DialogContent
        placement="anchored"
        className="sm:top-[60px] sm:max-w-[560px]"
      >
        <DialogHeader>
          <DialogTitle>
            {confirm ? "Switch role and create task?" : "New task"}
          </DialogTitle>
          <DialogDescription>
            {name || "Task definition"} · runs as {role}
          </DialogDescription>
        </DialogHeader>
        {confirm ? (
          <p>
            Switch from {user?.activeRole} to {role} and create {name} under
            that role?
          </p>
        ) : (
          <>
            <nav
              aria-label="Task setup"
              className="flex items-center gap-2 pb-1 text-xs"
            >
              {["Basics", "Steps", "Schedule"].map((label, n) => (
                <button
                  type="button"
                  key={label}
                  disabled={busy || n > step}
                  aria-current={n === step ? "step" : undefined}
                  onClick={() => setStep(n)}
                >
                  <span
                    className={
                      "mr-1.5 inline-flex size-[18px] items-center justify-center rounded-full " +
                      (n === step
                        ? "bg-primary text-primary-foreground"
                        : "bg-selected text-primary")
                    }
                  >
                    {n < step ? <Check size={12} /> : n + 1}
                  </span>
                  {label}
                </button>
              ))}
            </nav>
            {step === 0 && (
              <div className="grid gap-3">
                <label>
                  Task name
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label className="grid">
                  Runs as
                  <select
                    className={choiceStyle}
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                  >
                    {roles.map((value) => (
                      <option key={value}>{value}</option>
                    ))}
                  </select>
                </label>
              </div>
            )}
            {step === 1 && (
              <div className="grid gap-3">
                {statements.map((value, n) => (
                  <label key={n}>
                    Step {n + 1} SQL
                    {seed?.instructions?.[n] && (
                      <small className="block text-muted-foreground">
                        {seed.instructions[n]}
                      </small>
                    )}
                    <Textarea
                      value={value}
                      onChange={(e) =>
                        setStatements(
                          statements.map((old, k) =>
                            k === n ? e.target.value : old,
                          ),
                        )
                      }
                    />
                  </label>
                ))}
                <Button
                  variant="outline"
                  onClick={() => setStatements([...statements, ""])}
                >
                  <Plus />
                  Add step
                </Button>
              </div>
            )}
            {step === 2 && (
              <fieldset className="space-y-3">
                <legend className="mb-3 text-sm font-medium">
                  When should it run?
                </legend>
                {schedules.map(([key, title, desc, Icon]) => (
                  <div key={key} className="space-y-3">
                    <label
                      className={
                        "flex min-h-[54px] items-center gap-3 rounded-[10px] border px-3 py-2 text-sm " +
                        (mode === key ? "border-primary bg-selected" : "")
                      }
                    >
                      <Icon
                        className={
                          "size-7 shrink-0 rounded-md p-1.5 " +
                          (mode === key
                            ? "text-primary bg-selected"
                            : "bg-muted")
                        }
                      />
                      <span className="flex-1 font-medium">
                        {title}
                        <small className="block font-normal text-muted-foreground">
                          {desc}
                        </small>
                      </span>
                      <input
                        type="radio"
                        name="task-schedule"
                        disabled={key === "file"}
                        checked={mode === key}
                        onChange={() => {
                          if (key !== "file") {
                            setMode(key);
                            setSource("");
                          }
                        }}
                      />
                    </label>
                    {mode === key && key === "clock" && (
                      <div className="space-y-2.5 rounded-[10px] bg-muted/60 p-3 text-xs">
                        <div className="flex flex-wrap gap-2">
                          <label className="grid gap-1">
                            Repeat
                            <select
                              className={choiceStyle}
                              value={repeat}
                              onChange={(e) => setRepeat(e.target.value)}
                            >
                              <option value="daily">Every day</option>
                              <option value="hourly">Every hour</option>
                              <option value="custom">Custom pattern</option>
                            </select>
                          </label>
                          {repeat === "custom" ? (
                            <label>
                              Cron pattern
                              <Input
                                value={customCron}
                                onChange={(e) => setCustomCron(e.target.value)}
                              />
                            </label>
                          ) : (
                            <label className="grid gap-1">
                              At
                              <Input
                                type="time"
                                value={time}
                                onChange={(e) => setTime(e.target.value)}
                              />
                            </label>
                          )}
                          <label className="grid flex-1 gap-1">
                            Time zone
                            <Input
                              value={zone}
                              onChange={(e) => setZone(e.target.value)}
                            />
                          </label>
                        </div>
                        {repeat !== "custom" && (
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="mr-2">On</span>
                            {days.map((day, n) => (
                              <Button
                                key={day}
                                size="sm"
                                className="h-6 min-w-10 rounded-md border px-1 text-xs aria-pressed:border-primary aria-pressed:bg-selected aria-pressed:text-primary"
                                aria-pressed={selected.includes(n)}
                                variant={
                                  selected.includes(n) ? "secondary" : "outline"
                                }
                                onClick={() =>
                                  setSelected(
                                    selected.includes(n)
                                      ? selected.filter((i) => i !== n)
                                      : [...selected, n],
                                  )
                                }
                              >
                                {day}
                              </Button>
                            ))}
                          </div>
                        )}
                        {preview.data?.length ? (
                          <p className="text-muted-foreground">
                            Next runs:{" "}
                            {preview.data
                              .map((date) =>
                                new Intl.DateTimeFormat("en-US", {
                                  timeZone: zone,
                                  weekday: "short",
                                  month: "short",
                                  day: "numeric",
                                  hour: "2-digit",
                                  minute: "2-digit",
                                  hourCycle: "h23",
                                }).format(new Date(date)),
                              )
                              .join(" · ")}
                          </p>
                        ) : preview.error ? (
                          <p role="status">{preview.error.message}</p>
                        ) : null}
                      </div>
                    )}
                    {mode === key && key === "after" && (
                      <label>
                        Parent task
                        <Input
                          value={source}
                          onChange={(e) => setSource(e.target.value)}
                        />
                      </label>
                    )}
                  </div>
                ))}
              </fieldset>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              confirm ? setConfirm(false) : step ? setStep(step - 1) : finish()
            }
          >
            {confirm ? "Cancel" : step ? "Back" : "Cancel"}
          </Button>
          {!confirm && step < 2 ? (
            <Button
              disabled={
                step === 0
                  ? !(validName(name) && roles.includes(role))
                  : statements.some((value) => !value.trim())
              }
              onClick={() => setStep(step + 1)}
            >
              Next
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => void create(confirm)}>
              {confirm ? "Switch and create" : "Create task"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
