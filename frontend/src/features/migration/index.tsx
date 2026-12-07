import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  Check,
  ChevronRight,
  Database,
  Loader2,
  Play,
  RefreshCw,
  Server,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { Header } from "@/components/layout/header";
import { cn } from "@/lib/utils";
import {
  Callout,
  IconTile,
  LakeCard,
  PageTitle,
  SectionHeading,
  SkeletonRows,
  TableCard,
  ToolbarSearch,
} from "@/features/monitoring/components/lake-kit";
import { SqlBox } from "@/features/monitoring/components/lake-overlays";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  cancelMigrationJob,
  createSource,
  dryRun,
  enqueueMigration,
  fetchEngineStatus,
  fetchMigrationJob,
  fetchPlan,
  fetchSourceDatabases,
  fetchSources,
  runPreflight,
  testSourceConnection,
  type DryRunResponse,
  type EngineStatus,
  type MigrationJob,
  type PlanResponse,
  type PreflightResponse,
  type QueuedMigrationJob,
  type SourceConnection,
} from "./api";

type DatabaseReview = {
  database: string;
  dryRun: DryRunResponse;
  plan: PlanResponse;
  preflight: PreflightResponse;
};

type VisibleJob = MigrationJob | QueuedMigrationJob;

const FINISHED_STATUSES = new Set([
  "succeeded",
  "partial",
  "failed",
  "interrupted",
  "cancelled",
]);
const LAST_JOB_ID_KEY = "lakespace.migration.lastJobId";
const MAX_DATABASES = 50;
const JOB_FAILURE_MESSAGES: Record<string, string> = {
  session_expired:
    "The migration session expired. Sign in again, then review and submit a new job.",
  confirmation_required:
    "The confirmation was not accepted. Review the selection before retrying.",
  preflight_failed:
    "The worker preflight failed. Check target access and the transfer stage before retrying.",
  data_movement_failed:
    "Table data transfer failed. Check the transfer stage before retrying.",
  unknown_source:
    "The source connection no longer exists. Choose a source and review again.",
  source_unavailable:
    "The worker could not connect to the source. Check its address and credential reference.",
  worker_interrupted:
    "The worker stopped before the migration finished. Review the job before retrying.",
  migration_failed:
    "The worker could not complete the migration. Review the job before retrying.",
};

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function jobFailureMessage(code: string | null | undefined) {
  return code &&
    Object.prototype.hasOwnProperty.call(JOB_FAILURE_MESSAGES, code)
    ? JOB_FAILURE_MESSAGES[code]
    : JOB_FAILURE_MESSAGES.migration_failed;
}

const STEPS = [
  "Source connection",
  "Choose databases",
  "Review and run",
  "Job status",
] as const;

export function MigrationPage() {
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [engineError, setEngineError] = useState("");
  const [sources, setSources] = useState<SourceConnection[]>([]);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);

  const [sourceName, setSourceName] = useState("");
  const [sourceHost, setSourceHost] = useState("");
  const [sourcePort, setSourcePort] = useState("9030");
  const [sourceUser, setSourceUser] = useState("root");
  const [sourceSecretRef, setSourceSecretRef] = useState("");
  const [testingSource, setTestingSource] = useState(false);
  const [testedSourceKey, setTestedSourceKey] = useState("");
  const [sourceTestStatus, setSourceTestStatus] = useState<
    "idle" | "success" | "failure"
  >("idle");
  const [submittingSource, setSubmittingSource] = useState(false);
  const [selectedSource, setSelectedSource] = useState("");

  const [availableDatabases, setAvailableDatabases] = useState<string[] | null>(
    null,
  );
  const [unsupportedDatabases, setUnsupportedDatabases] = useState<string[]>(
    [],
  );
  const [selectedDatabases, setSelectedDatabases] = useState<string[]>([]);
  const [databaseSearch, setDatabaseSearch] = useState("");
  const [discovering, setDiscovering] = useState(false);
  const [discoveryError, setDiscoveryError] = useState("");

  const [reviews, setReviews] = useState<DatabaseReview[]>([]);
  const [reviewingDatabase, setReviewingDatabase] = useState("");
  const [reviewError, setReviewError] = useState("");
  const [includeData, setIncludeData] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [enqueueing, setEnqueueing] = useState(false);

  const [job, setJob] = useState<VisibleJob | null>(null);
  const [step, setStep] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const [jobError, setJobError] = useState("");
  const [savedJobId, setSavedJobId] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get("job") || window.sessionStorage.getItem(LAST_JOB_ID_KEY) || "";
    } catch {
      return "";
    }
  });

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    setEngineError("");
    void fetchEngineStatus()
      .then((nextEngine) => setEngine(nextEngine))
      .catch((error) => {
        setEngine(null);
        setEngineError(
          errorMessage(error, "Could not check the sync utility."),
        );
      });
    try {
      const sourcesResult = await fetchSources();
      setSources(sourcesResult.connections);
    } catch (error) {
      setLoadError(errorMessage(error, "Could not load saved sources."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!savedJobId || job) return;
    let active = true;
    void fetchMigrationJob(savedJobId)
      .then((previousJob) => {
        if (active) {
          setJob(previousJob);
          setJobError("");
          setStep(3);
        }
      })
      .catch((error) => {
        if (active) {
          setJobError(
            errorMessage(error, "Could not load the previous migration job."),
          );
        }
      });
    return () => {
      active = false;
    };
  }, [savedJobId, job]);

  const jobId = job?.job_id ?? savedJobId;
  const jobStatus = job?.status;
  useEffect(() => {
    if (!jobId || !jobStatus || FINISHED_STATUSES.has(jobStatus)) return;

    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const next = await fetchMigrationJob(jobId);
        if (active) {
          setJob(next);
          setJobError("");
        }
      } catch (error) {
        if (active)
          setJobError(errorMessage(error, "Could not refresh job status."));
      }
    }, 2500);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [jobId, jobStatus]);

  const activeJob = !!job && !FINISHED_STATUSES.has(job.status);
  const sourceKey = JSON.stringify([
    sourceName.trim(),
    sourceHost.trim(),
    sourcePort.trim(),
    sourceUser.trim(),
    sourceSecretRef.trim(),
  ]);
  const sourceTestPassed =
    sourceTestStatus === "success" && testedSourceKey === sourceKey;
  const filteredDatabases = useMemo(
    () =>
      (availableDatabases ?? []).filter((name) =>
        name.toLowerCase().includes(databaseSearch.trim().toLowerCase()),
      ),
    [availableDatabases, databaseSearch],
  );
  const confirmationPhrase = `MIGRATE ${selectedDatabases.length} DATABASES`;
  const reviewReady =
    selectedDatabases.length > 0 &&
    reviews.length === selectedDatabases.length &&
    selectedDatabases.every((database) =>
      reviews.some(
        (review) => review.database === database && review.preflight.ok,
      ),
    );

  const clearReview = () => {
    setReviews([]);
    setReviewError("");
    setAcknowledged(false);
    setConfirmation("");
    setJob(null);
    setJobError("");
    setSavedJobId("");
    try {
      window.sessionStorage.removeItem(LAST_JOB_ID_KEY);
    } catch {
      // Session storage may be unavailable in an embedded browser.
    }
  };

  const chooseSource = (name: string) => {
    setSelectedSource(name);
    setAvailableDatabases(null);
    setUnsupportedDatabases([]);
    setSelectedDatabases([]);
    setDatabaseSearch("");
    setDiscoveryError("");
    clearReview();
  };

  const discoverDatabases = async (name = selectedSource) => {
    if (!name) return;
    setDiscovering(true);
    setDiscoveryError("");
    setAvailableDatabases(null);
    setUnsupportedDatabases([]);
    setSelectedDatabases([]);
    setDatabaseSearch("");
    clearReview();
    try {
      const result = await fetchSourceDatabases(name);
      setAvailableDatabases(
        [...result.databases].sort((a, b) => a.localeCompare(b)),
      );
      setUnsupportedDatabases(result.unsupported ?? []);
    } catch (error) {
      setDiscoveryError(
        errorMessage(error, "Could not list source databases."),
      );
    } finally {
      setDiscovering(false);
    }
  };

  const clearSourceTest = () => {
    setSourceTestStatus("idle");
    setTestedSourceKey("");
  };

  const probeSource = async () => {
    const source = sourceName.trim();
    const host = sourceHost.trim();
    const port = Number(sourcePort);
    const username = sourceUser.trim();
    if (!source || !host || !username) {
      toast.error("Enter a connection name, source host, and username.");
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast.error("Port must be between 1 and 65535.");
      return;
    }

    const testedKey = sourceKey;
    setTestingSource(true);
    clearSourceTest();
    try {
      const result = await testSourceConnection({
        source,
        host,
        port,
        username,
        secret_ref: sourceSecretRef.trim() || undefined,
      });
      if (!result.connected) throw new Error("Connection test did not succeed");
      setTestedSourceKey(testedKey);
      setSourceTestStatus("success");
    } catch {
      setSourceTestStatus("failure");
    } finally {
      setTestingSource(false);
    }
  };

  const registerSource = async () => {
    const name = sourceName.trim();
    const host = sourceHost.trim();
    const port = Number(sourcePort);
    if (!name || !host || !sourceUser.trim()) {
      toast.error("Enter a connection name, source host, and username.");
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast.error("Port must be between 1 and 65535.");
      return;
    }
    if (!sourceTestPassed) {
      toast.error("Test the source connection before saving it.");
      return;
    }

    setSubmittingSource(true);
    try {
      const created = await createSource({
        name,
        host,
        port,
        username: sourceUser.trim(),
        secret_ref: sourceSecretRef.trim() || undefined,
      });
      setSources((current) => [...current, created]);
      setSourceName("");
      setSourceHost("");
      setSourceSecretRef("");
      clearSourceTest();
      chooseSource(created.name);
      setStep(1);
      toast.success(`Source ${created.name} registered.`);
      await discoverDatabases(created.name);
    } catch (error) {
      toast.error(errorMessage(error, "Could not register the source."));
    } finally {
      setSubmittingSource(false);
    }
  };

  const toggleDatabase = (database: string, checked: boolean) => {
    if (checked && selectedDatabases.length >= MAX_DATABASES) {
      toast.error(`Select up to ${MAX_DATABASES} databases per job.`);
      return;
    }
    setSelectedDatabases((current) =>
      checked
        ? current.includes(database)
          ? current
          : [...current, database]
        : current.filter((selected) => selected !== database),
    );
    clearReview();
  };

  const selectShown = () => {
    const newDatabases = filteredDatabases.filter(
      (database) => !selectedDatabases.includes(database),
    );
    if (selectedDatabases.length + newDatabases.length > MAX_DATABASES) {
      toast.error(
        `Select up to ${MAX_DATABASES} databases per job. Narrow the filter.`,
      );
      return;
    }
    setSelectedDatabases((current) => [...current, ...newDatabases]);
    clearReview();
  };

  const reviewSelection = async () => {
    if (!selectedSource || selectedDatabases.length === 0) return;
    const databases = [...selectedDatabases];
    setReviews([]);
    setReviewError("");
    setAcknowledged(false);
    setConfirmation("");
    setJob(null);
    setJobError("");
    setSavedJobId("");
    try {
      window.sessionStorage.removeItem(LAST_JOB_ID_KEY);
    } catch {
      // The current page can still submit and track a new job.
    }
    for (const database of databases) {
      setReviewingDatabase(database);
      try {
        const [dryRunResult, planResult] = await Promise.all([
          dryRun(selectedSource, database),
          fetchPlan({ source: selectedSource, database }),
        ]);
        const preflightResult = await runPreflight({
          source: selectedSource,
          database,
          target_database: planResult.target_database,
          include_data: includeData,
        });
        setReviews((current) => [
          ...current,
          {
            database,
            dryRun: dryRunResult,
            plan: planResult,
            preflight: preflightResult,
          },
        ]);
      } catch (error) {
        setReviewError(
          `${database}: ${errorMessage(error, "Could not prepare the migration plan.")}`,
        );
        break;
      }
    }
    setReviewingDatabase("");
  };

  const startMigration = async () => {
    if (
      !reviewReady ||
      !acknowledged ||
      confirmation !== confirmationPhrase ||
      job !== null
    ) {
      return;
    }
    setEnqueueing(true);
    setJobError("");
    try {
      const queued = await enqueueMigration({
        source: selectedSource,
        databases: selectedDatabases,
        acknowledge_omissions: true,
        confirmation,
        include_data: includeData,
      });
      setJob(queued);
      setSavedJobId(queued.job_id);
      setStep(3);
      try {
        window.sessionStorage.setItem(LAST_JOB_ID_KEY, queued.job_id);
      } catch {
        // The job remains visible for the current page session.
      }
      toast.success("Migration job queued.");
    } catch (error) {
      setJobError(errorMessage(error, "Could not queue the migration."));
    } finally {
      setEnqueueing(false);
    }
  };

  const refreshJob = async () => {
    if (!jobId) return;
    try {
      setJob(await fetchMigrationJob(jobId));
      setJobError("");
    } catch (error) {
      setJobError(errorMessage(error, "Could not refresh job status."));
    }
  };

  const requestCancellation = async () => {
    if (!jobId || cancelling) return;
    setCancelling(true);
    try {
      setJob(await cancelMigrationJob(jobId));
      setJobError("");
    } catch (error) {
      setJobError(errorMessage(error, "Could not cancel this migration."));
    } finally {
      setCancelling(false);
    }
  };

  const busy = activeJob || !!reviewingDatabase || discovering;
  const chosenSource = sources.find((source) => source.name === selectedSource);
  const reachable = [
    true,
    !!selectedSource && (availableDatabases !== null || discovering || !!discoveryError),
    selectedDatabases.length > 0 || reviews.length > 0,
    !!job,
  ];
  const done = [
    reachable[1] && availableDatabases !== null,
    reviews.length > 0,
    !!job,
    !!job && job.status === "succeeded",
  ];
  const finishedCount =
    job && "results" in job ? job.results.length : 0;
  const totalSteps = (job && "results" in job
    ? job.results.reduce((sum, result) => sum + result.succeeded + result.failed + result.skipped, 0)
    : 0);
  const jobTone: StatusTone =
    !job
      ? "neutral"
      : job.status === "failed" || job.status === "interrupted"
        ? "danger"
        : job.status === "succeeded"
          ? "success"
          : job.status === "partial"
            ? "warning"
            : "info";

  return (
    <div data-layout="fixed" className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <Header>
        <PageTitle
          title="Migrate databases"
          description="Copy databases from another StarRocks cluster into this one."
          actions={
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void load()}
              aria-label="Refresh migration settings"
              disabled={loading}
            >
              <RefreshCw className={cn(loading && "animate-spin")} />
            </Button>
          }
        />
      </Header>

      <main className="flex min-h-0 min-w-0 flex-1 flex-col gap-7 overflow-auto px-5 pt-2 pb-5 md:flex-row md:px-6 md:pb-6">
        <nav aria-label="Migration steps" className="shrink-0 md:w-[220px]">
          <ol className="flex gap-1 overflow-x-auto no-scrollbar md:flex-col">
            {STEPS.map((label, index) => {
              const active = index === step;
              const isDone = done[index] && !active;
              return (
                <li key={label} className="shrink-0">
                  <button
                    type="button"
                    aria-current={active ? "step" : undefined}
                    disabled={!reachable[index]}
                    onClick={() => setStep(index)}
                    className={cn(
                      "flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default",
                      active ? "bg-emphasis" : "enabled:hover:bg-subtle",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "inline-flex size-5 shrink-0 items-center justify-center rounded-full type-caption-medium",
                        isDone
                          ? "bg-status-success-bg text-status-success"
                          : active
                            ? "bg-primary text-primary-foreground"
                            : "bg-muted text-muted-foreground",
                      )}
                    >
                      {isDone ? <Check className="size-3" /> : index + 1}
                    </span>
                    <span
                      className={cn(
                        "whitespace-nowrap",
                        active
                          ? "type-body-medium text-foreground"
                          : isDone || reachable[index]
                            ? "type-body text-foreground"
                            : "type-body text-muted-foreground",
                      )}
                    >
                      {label}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>

        <div className="flex min-w-0 flex-1 flex-col gap-3.5">
          {loading && <SkeletonRows rows={3} label="Loading migration settings" />}
          {loadError && <Callout tone="danger">{loadError}</Callout>}
          {!job && savedJobId && jobError && (
            <EmptyState
              variant="error"
              title="Could not load the previous migration job"
              description={jobError}
              action={
                <>
                  <Button variant="outline" size="sm" onClick={() => void refreshJob()}>
                    Try again
                  </Button>
                  <Button variant="ghost" size="sm" onClick={clearReview}>
                    Dismiss job
                  </Button>
                </>
              }
            />
          )}

          {step === 0 && (
            <section aria-labelledby="source-heading" className="flex flex-col gap-3.5">
              <SectionHeading
                title={<span id="source-heading">Source connection</span>}
                description="Enter the source SQL address and a credential reference, or use a saved connection."
                right={
                  engine ? (
                    <StatusBadge tone={engine.available ? "success" : "warning"}>
                      {engine.available ? "Sync utility available" : "Sync utility not configured"}
                    </StatusBadge>
                  ) : undefined
                }
              />
              {engineError && (
                <Callout tone="warning" role="status">
                  Sync utility status unavailable: {engineError}
                </Callout>
              )}
              {sources.length > 0 && (
                <LakeCard title="Saved connection" description="Use a source you saved before.">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <Select
                      value={selectedSource || undefined}
                      onValueChange={chooseSource}
                      disabled={busy}
                    >
                      <SelectTrigger aria-label="Saved connection" className="w-full sm:max-w-sm">
                        <SelectValue placeholder="Select a connection" />
                      </SelectTrigger>
                      <SelectContent>
                        {sources.map((source) => (
                          <SelectItem key={source.id} value={source.name}>
                            {source.name} ({source.host}:{source.port})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button
                      variant="outline"
                      onClick={() => {
                        setStep(1);
                        void discoverDatabases();
                      }}
                      disabled={!selectedSource || busy}
                    >
                      List databases
                    </Button>
                  </div>
                </LakeCard>
              )}
              <LakeCard
                title="New connection"
                description="For password-protected sources, enter a configured secret reference. Never enter the password here."
              >
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[1fr_1.3fr_0.6fr]">
                  {(
                    [
                      ["source-name", "Connection name", sourceName, setSourceName, "Production source"],
                      ["source-host", "IP or hostname", sourceHost, setSourceHost, "10.0.0.12"],
                      ["source-port", "SQL port", sourcePort, setSourcePort, ""],
                      ["source-user", "Username", sourceUser, setSourceUser, ""],
                      ["source-secret", "Credential reference", sourceSecretRef, setSourceSecretRef, "Optional"],
                    ] as const
                  ).map(([id, label, value, setValue, placeholder]) => (
                    <div
                      key={id}
                      className={cn(
                        "flex min-w-0 flex-col gap-1.5",
                        id === "source-secret" && "sm:col-span-2 xl:col-span-2",
                      )}
                    >
                      <Label htmlFor={id} className="type-caption text-ink-secondary">
                        {label}
                      </Label>
                      <Input
                        id={id}
                        type={id === "source-port" ? "number" : undefined}
                        inputMode={id === "source-port" ? "numeric" : undefined}
                        min={id === "source-port" ? 1 : undefined}
                        max={id === "source-port" ? 65535 : undefined}
                        className={id === "source-secret" ? "font-mono" : undefined}
                        value={value}
                        onChange={(event) => {
                          setValue(event.target.value);
                          clearSourceTest();
                        }}
                        placeholder={placeholder || undefined}
                        disabled={busy || testingSource}
                      />
                    </div>
                  ))}
                </div>
                {sourceTestStatus === "success" && sourceTestPassed && (
                  <Callout tone="success" role="status">
                    Connection successful. You can save this source.
                  </Callout>
                )}
                {sourceTestStatus === "failure" && (
                  <Callout tone="danger">
                    Could not test this connection. Check the address, account,
                    credential reference, and worker, then try again.
                  </Callout>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-divider pt-3">
                  <Button
                    variant="outline"
                    onClick={() => void probeSource()}
                    disabled={testingSource || submittingSource || busy}
                  >
                    {testingSource && <Loader2 className="animate-spin" />}
                    {testingSource ? "Testing connection" : "Test connection"}
                  </Button>
                  <Button
                    onClick={() => void registerSource()}
                    disabled={!sourceTestPassed || testingSource || submittingSource || busy}
                  >
                    {submittingSource && <Loader2 className="animate-spin" />}
                    Save source and list databases
                  </Button>
                </div>
              </LakeCard>
            </section>
          )}

          {step === 1 && (
            <section aria-labelledby="database-heading" className="flex flex-col gap-3.5">
              <div className="flex items-center gap-3 rounded-xl border border-border bg-surface px-3.5 py-3">
                <IconTile icon={Server} tone="slate" />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate type-body-medium text-foreground">{selectedSource}</span>
                  <span className="truncate type-caption text-muted-foreground">
                    {[
                      chosenSource ? `Signed in as ${chosenSource.username}` : null,
                      chosenSource ? `${chosenSource.host}:${chosenSource.port}` : null,
                      availableDatabases ? `${availableDatabases.length} databases` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
                <Button variant="ghost" size="sm" onClick={() => setStep(0)} disabled={busy}>
                  Change
                </Button>
              </div>
              <SectionHeading
                title={<span id="database-heading">Choose databases</span>}
                description={<span>{`${selectedDatabases.length} of ${MAX_DATABASES} selected`}</span>}
                right={
                  availableDatabases && availableDatabases.length > 0 ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={selectShown}
                        disabled={
                          filteredDatabases.length === 0 ||
                          selectedDatabases.length >= MAX_DATABASES ||
                          filteredDatabases.every((database) =>
                            selectedDatabases.includes(database),
                          ) ||
                          busy
                        }
                      >
                        Select shown
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setSelectedDatabases([]);
                          clearReview();
                        }}
                        disabled={selectedDatabases.length === 0 || busy}
                      >
                        Clear selection
                      </Button>
                    </>
                  ) : undefined
                }
              />
              {discovering ? (
                <TableCard>
                  <SkeletonRows rows={4} label={`Listing databases from ${selectedSource}`} />
                </TableCard>
              ) : discoveryError ? (
                <EmptyState
                  variant="error"
                  icon={TriangleAlert}
                  title="Could not list databases"
                  description={discoveryError}
                  action={
                    <Button variant="outline" size="sm" onClick={() => void discoverDatabases()}>
                      Try again
                    </Button>
                  }
                />
              ) : availableDatabases === null ? (
                <EmptyState
                  icon={Database}
                  title="Choose a source connection"
                  description="Save a source or choose a saved connection to list its databases."
                />
              ) : availableDatabases.length === 0 ? (
                <EmptyState
                  icon={Database}
                  title="No selectable databases"
                  description="Check the source connection and its access, then list databases again."
                  action={
                    <Button variant="outline" size="sm" onClick={() => void discoverDatabases()}>
                      List again
                    </Button>
                  }
                />
              ) : (
                <>
                  <ToolbarSearch
                    value={databaseSearch}
                    onChange={setDatabaseSearch}
                    placeholder="Filter by name"
                    label="Find a database"
                  />
                  {filteredDatabases.length === 0 ? (
                    <EmptyState
                      title="No matching databases"
                      description="Try a different name or clear the filter."
                    />
                  ) : (
                    <TableCard>
                      <div className="flex h-[30px] items-center gap-3 border-b border-border ps-2.5 pe-3 type-caption text-muted-foreground">
                        <span className="w-4" />
                        Database
                      </div>
                      <ul className="max-h-[420px] overflow-y-auto">
                        {filteredDatabases.map((database) => (
                          <li
                            key={database}
                            className="flex min-h-[34px] items-center gap-3 border-b border-divider ps-2.5 pe-3 last:border-b-0 hover:bg-subtle"
                          >
                            <Checkbox
                              id={`database-${database}`}
                              checked={selectedDatabases.includes(database)}
                              onCheckedChange={(checked) =>
                                toggleDatabase(database, checked === true)
                              }
                              disabled={busy}
                            />
                            <Label
                              htmlFor={`database-${database}`}
                              className="min-w-0 flex-1 cursor-pointer break-all py-2 type-mono text-foreground"
                            >
                              {database}
                            </Label>
                          </li>
                        ))}
                      </ul>
                    </TableCard>
                  )}
                </>
              )}
              {availableDatabases !== null && unsupportedDatabases.length > 0 && (
                <Callout tone="warning" role="status" title="Some database names cannot be migrated yet">
                  <p>Names requiring quoted identifiers are excluded from this selection.</p>
                  <ul className="mt-1 list-disc ps-5">
                    {unsupportedDatabases.map((name) => (
                      <li key={name} className="break-all">
                        {name}
                      </li>
                    ))}
                  </ul>
                </Callout>
              )}
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="ghost" onClick={() => setStep(0)} disabled={busy}>
                  Back
                </Button>
                <Button
                  onClick={() => {
                    setStep(2);
                    void reviewSelection();
                  }}
                  disabled={selectedDatabases.length === 0 || busy}
                >
                  {`Review ${selectedDatabases.length || ""} selected database${selectedDatabases.length === 1 ? "" : "s"}`}
                </Button>
              </div>
            </section>
          )}

          {step === 2 && (
            <section aria-labelledby="review-heading" className="flex flex-col gap-3.5">
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface px-3.5 py-3">
                <IconTile icon={Server} tone="slate" />
                <div className="flex min-w-0 flex-col md:w-[220px]">
                  <span className="truncate type-body-medium text-foreground">{selectedSource}</span>
                  <span className="truncate type-caption text-muted-foreground">
                    {chosenSource ? `Source · signed in as ${chosenSource.username}` : "Source"}
                  </span>
                </div>
                <ArrowLeftRight aria-hidden="true" className="size-4 text-muted-foreground" />
                <IconTile icon={Database} tone="lake" />
                <div className="flex min-w-0 flex-col">
                  <span className="truncate type-body-medium text-foreground">This cluster</span>
                  <span className="truncate type-caption text-muted-foreground">Target</span>
                </div>
              </div>
              <SectionHeading
                title={<span id="review-heading">What will be copied</span>}
                description={
                  reviewingDatabase
                    ? `Reviewing ${reviewingDatabase}…`
                    : `${selectedDatabases.length} ${selectedDatabases.length === 1 ? "database" : "databases"} · object verdicts, target statements and access are checked for each`
                }
                right={
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void reviewSelection()}
                    disabled={selectedDatabases.length === 0 || busy}
                  >
                    {reviewingDatabase && <Loader2 className="animate-spin" />}
                    {reviewingDatabase
                      ? `Reviewing ${reviewingDatabase}`
                      : `Review ${selectedDatabases.length || ""} selected database${selectedDatabases.length === 1 ? "" : "s"}`}
                  </Button>
                }
              />
              {reviewError && <Callout tone="danger">{reviewError}</Callout>}
              {selectedDatabases.length === 0 && (
                <p className="type-body text-muted-foreground">
                  Choose at least one database to prepare a plan.
                </p>
              )}
              {reviews.length > 0 && (
                <TableCard className="overflow-x-auto">
                  <Table className="min-w-[640px]">
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        <TableHead className="ps-2.5">Database</TableHead>
                        <TableHead className="w-[90px] text-right">Plan steps</TableHead>
                        <TableHead className="w-[70px] text-right">Lossy</TableHead>
                        <TableHead className="w-[80px] text-right">Skipped</TableHead>
                        <TableHead className="w-[80px] text-right">Blocked</TableHead>
                        <TableHead className="w-[140px] pe-2.5">Preflight</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {reviews.map((review) => (
                        <TableRow key={review.database}>
                          <TableCell className="ps-2.5 type-mono text-foreground">
                            {review.database}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{review.plan.step_count}</TableCell>
                          <TableCell className="text-right tabular-nums">{review.dryRun.summary.lossy}</TableCell>
                          <TableCell className="text-right tabular-nums">{review.dryRun.summary.skipped}</TableCell>
                          <TableCell className="text-right tabular-nums">{review.plan.blocked.length}</TableCell>
                          <TableCell className="pe-2.5">
                            <StatusBadge tone={review.preflight.ok ? "success" : "danger"}>
                              {review.preflight.ok ? "Preflight passed" : "Preflight failed"}
                            </StatusBadge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableCard>
              )}
              {reviews.map((review) => {
                const attention = review.dryRun.items.filter((item) => item.verdict !== "migratable");
                const failedChecks = review.preflight.checks.filter((check) => !check.satisfied);
                return (
                  <div key={review.database} className="flex flex-col gap-2">
                    {!review.preflight.ok && (
                      <Callout tone="danger" title={`${review.database}: resolve these checks before submitting`}>
                        <ul className="list-disc ps-5">
                          {failedChecks.map((check) => (
                            <li key={check.privilege}>
                              {check.privilege}: {check.reason}
                            </li>
                          ))}
                          {review.preflight.storage_ok === false && (
                            <li>{review.preflight.storage_reason}</li>
                          )}
                        </ul>
                      </Callout>
                    )}
                    {(attention.length > 0 || review.plan.blocked.length > 0) && (
                      <Callout tone="warning" role="status" title={`${review.database}: objects needing attention`}>
                        <ul className="flex flex-col gap-0.5">
                          {attention.map((item) => (
                            <li key={`${item.kind}:${item.name}`} className="break-words">
                              <span className="type-mono text-foreground">{item.name}</span> ({item.verdict}): {item.reason}
                            </li>
                          ))}
                          {review.plan.blocked.map((item) => (
                            <li key={`blocked:${item.kind}:${item.name}`} className="break-words">
                              <span className="type-mono text-foreground">{item.name}</span> (blocked): {item.reason}
                            </li>
                          ))}
                        </ul>
                      </Callout>
                    )}
                    <details className="group">
                      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm py-1 type-caption-medium text-ink-secondary outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                        <ChevronRight aria-hidden="true" className="size-3 transition-transform group-open:rotate-90" />
                        View target statements for {review.database}
                      </summary>
                      {review.plan.steps.length === 0 ? (
                        <p className="py-2 type-body text-muted-foreground">
                          No executable statements in this plan.
                        </p>
                      ) : (
                        <ol className="mt-2 flex flex-col gap-2.5">
                          {review.plan.steps.map((planStep) => (
                            <li key={planStep.order} className="flex min-w-0 flex-col gap-1">
                              <p className="type-caption text-ink-secondary">
                                {planStep.order}. {planStep.kind.replace(/_/g, " ")}:{" "}
                                <span className="type-mono text-foreground">{planStep.object_name}</span>
                              </p>
                              <SqlBox sql={planStep.statement} />
                            </li>
                          ))}
                        </ol>
                      )}
                    </details>
                  </div>
                );
              })}
              <LakeCard title="Options">
                <div className="flex items-center gap-3">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <Label htmlFor="migration-include-data" className="type-body text-foreground">
                      Include table data
                    </Label>
                    <span className="type-caption text-muted-foreground">
                      The source and target must share a configured transfer stage. Changing this reviews again.
                    </span>
                  </div>
                  <Switch
                    id="migration-include-data"
                    checked={includeData}
                    onCheckedChange={(checked) => {
                      setIncludeData(checked);
                      clearReview();
                    }}
                    disabled={busy}
                  />
                </div>
                <div className="flex items-center gap-3">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <Label htmlFor="migration-source-writable" className="type-body text-foreground">
                      Keep the source writable during the copy
                    </Label>
                    <span id="source-writes-note" className="type-caption text-muted-foreground">
                      Other writers stay active. Rows written during the copy may be missed. Verification reports differences it finds.
                    </span>
                  </div>
                  <Switch id="migration-source-writable" checked disabled aria-describedby="source-writes-note" />
                </div>
              </LakeCard>
              {reviews.length === selectedDatabases.length && reviews.length > 0 && (
                <LakeCard title="Confirm">
                  <label className="flex items-start gap-2.5 type-body text-foreground">
                    <Checkbox
                      className="mt-0.5"
                      checked={acknowledged}
                      onCheckedChange={(checked) => setAcknowledged(checked === true)}
                      disabled={!reviewReady || activeJob}
                    />
                    <span>
                      I reviewed every plan and any omissions. A restorable backup
                      exists for the target cluster.
                    </span>
                  </label>
                  <div className="flex max-w-sm flex-col gap-1.5">
                    <Label htmlFor="migration-confirmation" className="type-caption text-ink-secondary">
                      Type {confirmationPhrase} to confirm
                    </Label>
                    <Input
                      id="migration-confirmation"
                      className="font-mono"
                      value={confirmation}
                      onChange={(event) => setConfirmation(event.target.value)}
                      autoComplete="off"
                      disabled={!reviewReady || activeJob}
                    />
                  </div>
                  {!reviewReady && (
                    <p className="type-body text-status-danger">
                      All selected databases must pass preflight.
                    </p>
                  )}
                  {job && FINISHED_STATUSES.has(job.status) && (
                    <p className="type-body text-muted-foreground">
                      Review the selection again to start another job.
                    </p>
                  )}
                  {jobError && <Callout tone="danger">{jobError}</Callout>}
                </LakeCard>
              )}
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="ghost" onClick={() => setStep(1)} disabled={busy}>
                  Back
                </Button>
                <Button
                  onClick={() => void startMigration()}
                  disabled={
                    !reviewReady ||
                    !acknowledged ||
                    confirmation !== confirmationPhrase ||
                    enqueueing ||
                    !!job
                  }
                >
                  {enqueueing ? <Loader2 className="animate-spin" /> : <Play />}
                  Queue migration job
                </Button>
              </div>
            </section>
          )}

          {step === 3 && job && (
            <section aria-labelledby="job-heading" className="flex flex-col gap-3.5">
              <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <h2 id="job-heading" className="type-title-section text-foreground">
                        {`Migrating ${job.databases.length} ${job.databases.length === 1 ? "database" : "databases"}`}
                      </h2>
                      <StatusBadge tone={jobTone}>{job.status}</StatusBadge>
                    </div>
                    <p className="type-caption text-muted-foreground">
                      <span className="type-mono">{job.job_id}</span>
                      {` · from ${job.source}`}
                      {"current_database" in job && job.current_database ? (
                        <span role="status">{` · Currently migrating ${job.current_database}`}</span>
                      ) : null}
                    </p>
                  </div>
                  {activeJob && (
                    <Button variant="outline" size="sm" onClick={() => void requestCancellation()}
                      disabled={cancelling || ("cancel_requested" in job && job.cancel_requested)}>
                      {"cancel_requested" in job && job.cancel_requested ? "Cancellation requested" : "Cancel migration"}
                    </Button>
                  )}
                  <Button variant="outline" size="sm" onClick={() => void refreshJob()}>
                    <RefreshCw />
                    Refresh job status
                  </Button>
                </div>
                <div
                  role="progressbar"
                  aria-label="Databases finished"
                  aria-valuemin={0}
                  aria-valuemax={job.databases.length}
                  aria-valuenow={finishedCount}
                  className="h-1.5 overflow-hidden rounded-[3px] bg-muted"
                >
                  <span
                    className={cn(
                      "block h-full rounded-[3px]",
                      jobTone === "danger" ? "bg-status-danger" : jobTone === "success" ? "bg-status-success" : "bg-lake",
                    )}
                    style={{ width: `${(finishedCount / Math.max(1, job.databases.length)) * 100}%` }}
                  />
                </div>
                <p className="type-caption text-muted-foreground tabular-nums">
                  {finishedCount} of {job.databases.length} databases finished
                  {totalSteps ? ` · ${totalSteps} steps run` : ""}
                </p>
              </div>
              {jobError && <Callout tone="danger">{jobError}</Callout>}
              {"cancel_requested" in job && job.cancel_requested && activeJob && (
                <Callout tone="info">The current database will finish and verify. Remaining databases will be skipped.</Callout>
              )}
              {"results" in job &&
                ((job.error_code && job.error_code !== "cancelled") ||
                  ((job.status === "failed" || job.status === "interrupted") &&
                    job.results.length === 0)) && (
                  <Callout tone="danger">{jobFailureMessage(job.error_code)}</Callout>
                )}
              <TableCard className="overflow-x-auto">
                <Table className="min-w-[620px]">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="ps-2.5">Database</TableHead>
                      <TableHead className="w-[130px]">Status</TableHead>
                      <TableHead className="w-[150px] text-right">Steps ok / failed</TableHead>
                      <TableHead className="w-[110px] text-right">Rows moved</TableHead>
                      <TableHead className="w-[200px] pe-2.5">Note</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {job.databases.map((database) => {
                      const result =
                        "results" in job
                          ? job.results.find((entry) => entry.database === database)
                          : undefined;
                      const pending = !result;
                      const stopped = job.status === "failed" || job.status === "interrupted";
                      return (
                        <TableRow key={database}>
                          <TableCell className="ps-2.5 type-mono text-foreground">{database}</TableCell>
                          <TableCell>
                            {result ? (
                              <StatusBadge tone={result.status === "skipped" ? "neutral" : result.status === "failed" ? "danger" : "success"}>
                                {result.status === "skipped" ? "Skipped" : result.status === "failed" ? "Failed" : "Done"}
                              </StatusBadge>
                            ) : (
                              <StatusBadge tone={stopped ? "neutral" : "info"}>
                                {stopped
                                  ? "Not completed"
                                  : "current_database" in job && job.current_database === database
                                    ? "Copying"
                                    : "Pending"}
                              </StatusBadge>
                            )}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {pending ? "—" : `${result.succeeded} / ${result.failed}`}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {pending ? "—" : result.rows_moved.toLocaleString()}
                          </TableCell>
                          <TableCell
                            className={cn(
                              "max-w-0 truncate pe-2.5",
                              result?.error ? "text-status-danger" : result?.skipped ? "text-status-warning" : "text-muted-foreground",
                            )}
                            title={result?.error ?? undefined}
                          >
                            {result?.error ?? (result?.skipped ? `${result.skipped} skipped` : "—")}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </TableCard>
              {"results" in job &&
                job.results
                  .filter((result) => result.steps.length > 0 || result.data.length > 0)
                  .map((result) => (
                    <details key={result.database} className="group">
                      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm py-1 type-caption-medium text-ink-secondary outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                        <ChevronRight aria-hidden="true" className="size-3 transition-transform group-open:rotate-90" />
                        View results for {result.database}
                      </summary>
                      <div className="mt-2 flex flex-col gap-0.5 rounded-md border border-divider bg-subtle px-3 py-2 type-mono">
                        {result.steps.map((jobStep) => (
                          <p
                            key={`${jobStep.order}:${jobStep.object_name}`}
                            className={cn(
                              "break-words",
                              jobStep.status === "failed"
                                ? "text-status-danger"
                                : jobStep.status === "skipped"
                                  ? "text-status-warning"
                                  : "text-ink-secondary",
                            )}
                          >
                            {jobStep.order}. {jobStep.kind.replace(/_/g, " ")} {jobStep.object_name}: {jobStep.status}
                            {jobStep.error ? ` · ${jobStep.error}` : ""}
                          </p>
                        ))}
                        {result.data.map((table) => (
                          <p
                            key={table.table}
                            className={cn(
                              "break-words",
                              table.errors.length ? "text-status-danger" : "text-ink-secondary",
                            )}
                          >
                            {table.table}: {table.rows_imported} of {table.rows_exported} rows imported,{" "}
                            {table.verified ? "verified" : "verification failed"}
                            {table.errors.length > 0 ? ` · ${table.errors.join("; ")}` : ""}
                          </p>
                        ))}
                      </div>
                    </details>
                  ))}
              {jobError && <Callout tone="danger">{jobError}</Callout>}
            </section>
          )}
        </div>
      </main>
    </div>
  );
}
