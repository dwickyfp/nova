import {
  Fragment,
  type ComponentProps,
  type CSSProperties,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type SetStateAction,
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePageBreadcrumb } from "@/components/layout/page-breadcrumb";
import { useSidebarState } from "@/components/ui/sidebar";
import { useTopBarActionsTarget } from "@/components/layout/top-bar-actions";
import { createPortal } from "react-dom";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { formatSql } from "@/lib/format-sql";
import Editor, { type Monaco } from "@monaco-editor/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  Activity,
  Check,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  CircleX,
  Cloud,
  Code,
  Copy,
  Database,
  Ellipsis,
  FolderClosed,
  Gauge,
  ListChecks,
  ListTree,
  TextCursorInput,
  LoaderCircle,
  Download,
  ImageDown,
  Info,
  Layers,
  Link,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
  PanelBottom,
  PanelLeft,
  Play,
  Plus,
  RefreshCw,
  Square,
  Search,
  Settings,
  Table2,
  Trash2,
  WandSparkles,
  Workflow,
  X,
  Keyboard,
  Sparkle,
  History,
} from "./icons";
import { SqlShortcutsDialog } from "./sql-shortcuts-dialog";
import { saveBlob } from "@/lib/save-blob";
import { safeSheetNames, xlsxBlob, type XlsxCell } from "@/lib/xlsx-writer";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { RoleMenuItems } from "@/components/layout/role-menu";
import {
  defineAstroCapability,
  useAssistant,
  useAstroSurface,
} from "@/features/assistant";
import type { TurnContext } from "@/features/assistant";
import { createThread } from "@/features/assistant/thread-client";
import {
  applyCurrentRewrite,
  buildRewriteHunks,
  type AttachedQuery,
  SHOW_ATTACHMENT_EVENT,
  type ProposedRewrite,
} from "@/features/assistant/query-attach";
import { ChartVisualization } from "./chart-visualization";
import { downloadChartImage } from "./chart-image";
import { VerticalResult } from "./vertical-result";
import { PhoneRunAllResults } from "./phone-run-all";
import { PhoneSqlFile, type LineAction, type LineRange } from "./phone-sql-file";
import { ResultGrid } from "./result-grid";
import {
  applyView,
  ColumnsMenu,
  EMPTY_VIEW,
  FilterChips,
  FilterValuesPopover,
  ResultSearch,
  TimeSplit,
  timeSplit,
  type ResultView,
} from "./result-toolbar";
import { NewItemButton } from "./explorer/new-item-button";
import { PERSONAL, canEditSpace, uploadFiles, workspaceApi, type WorkspaceSpace } from "./explorer/api";
import { useExplorerController, type Place } from "./explorer/controller";
import { freeName } from "./explorer/tree-data";
import { WorkspaceExplorer } from "./explorer/workspace-explorer";
import { DatabaseExplorerBar, SidebarSplitHandle } from "./explorer/sidebar-split";
import { filesSectionStyle, useSidebarSplit } from "./explorer/sidebar-split-state";
import { notebookApi } from "./notebook/api";
import { progressLine, runningProgress, statisticTiles, type ActiveStatement } from "./query-progress";
import { QueryProfileDialog } from "./query-profile-dialog";
import { useColumnFormats } from "./column-format";
import { isEditableName, isNotebookName, nextNotebookName } from "./notebook/names";
import { NOVA_TABLE_MIME } from "./notebook/helpers";
import { NotebookEditor } from "./notebook/notebook-editor";
import { DatabaseSchemaSelector } from "./database-schema-selector";
import { EditorContextMenu } from "./editor-context-menu";
import { InlineRewriteReview } from "./inline-rewrite-review";
import { reviewLines } from "./rewrite-blocks";
import { MIN_GROUP_SIZE, type GroupDirection, useEditorGroups, useElementHeights } from "./editor-groups";
import { GroupSplitter } from "./group-splitter";
import {
  failedStepContext,
  RunAllStrip,
  RunAllSummary,
  setOnFail,
  StepCaption,
  STEP_MARK_STYLES,
  statementLines,
  useOnFail,
  type RunStep,
} from "./run-all";
import { EditorSettingsDialog, useEditorSettings } from "./editor-settings";
import {
  type CompletionResponse,
  buildStageCompletionPath,
  extractStageCompletionContext,
  formatStageCompletionDetail,
  getStageFileExtension,
  getStageCompletionInsertText,
  getStageCompletionKind,
  getStageCompletionReplacementRange,
  getStageCompletionSortText,
  shouldTriggerStageSuggestions,
} from "./stage-completion";
import { lakespaceCompletionFields } from "./sql-completion-fields";
import { SqlCompletionPopover } from "./sql-completion-popover";
import { functionCompletions } from "./sql-functions";
import { useTheme } from "@/context/theme-provider";
import { applyLakeSpaceSqlTheme } from "./monaco-theme";
import { HistoryPanel, loadPastVersion, useLastSave, VersionBar, VersionDiff, type PastVersion } from "./history-panel";
import { type EditorGroupCommands, type TabDragOut, WorkspaceTabStrip } from "./workspace-tab-strip";
import { dropTargetAt, TabDropOverlay } from "./tab-drop-overlay";
import {
  QueryConfirmationDialog,
  snapshotQuery,
  type QuerySnapshot,
} from "./query-confirmation";
import {
  TableItemWithPopover,
  TablePopoverProvider,
} from "./table-item-with-popover";
import { ROW_LIMITS, SERVER_ROW_CEILING, maxRowsFor, rowLimitLabel, useRowLimit } from "./row-limit";
import { useMediaQuery } from "@/hooks/use-mobile";
import { useHostedCatalogs } from "./hosted-catalogs";
import { explainPlanFromResult } from "./explain-plan";
import { roleSwitchFromResults } from "./session-role";
import {
  createStarterTemplateFile,
  createWorksheetFile,
  getStarterTemplate,
} from "./starter-templates";
import { ExplainTreeView } from "./explain-tree";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { QueryHistory } from "./query-history";
import { formatHistoryTime } from "./result-format";
import {
  hasTransactionControl,
  splitSqlStatements,
  statementAtOffset,
} from "./sql-statements";
import {
  editorTextForAstro,
  replaceAttachedSql,
  safeAstroSql,
  summarizeQueryForAstro,
  type WorkspaceExecutionFeedback,
} from "./astro-feedback";
import type {
  FileVersion,
  HistoryResponse,
  QueryContextResponse,
  QueryResponse,
  SchemaResponse,
  SchemaTreeResponse,
  WorkspaceEntry,
  WorkspaceFileResponse,
  WorkspaceTabState,
  WorkspaceTreeResponse,
} from "./types";
import { queryErrorMessages, refusedQueryResults } from "./query-messages";
import { parseEngineProblem, QueryErrorView, useColumnSuggestion, type EngineProblem } from "./query-error";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubItem,
} from "@/components/ui/sidebar";

type MonacoEditorInstance = Parameters<
  NonNullable<ComponentProps<typeof Editor>["onMount"]>
>[0];

const workspacesRoute = getRouteApi("/_authenticated/workspaces/");

let activeSqlEditorInstance: MonacoEditorInstance | null = null;
let activeSqlSelection: import("monaco-editor").Selection | null = null;

// Below this width the file panel and the editor no longer fit side by side,
// so the panel opens over the editor instead of pushing it to zero width.
const FILE_PANEL_OVERLAY_BELOW = 672;
/** Touch sizes for a tablet (mkit tapIcon and tapBtn: 44 px, radius 10). */
const TAP_ICON =
  "flex size-11 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring";
const TAP_BUTTON =
  "flex h-11 shrink-0 items-center justify-center gap-2 rounded-[10px] px-4 type-body-medium outline-none focus-visible:ring-2 focus-visible:ring-ring";
// Wider bodies get the roomier file panel.

// The editor keeps at least this much height when the results panel is tall.
const EDITOR_MIN_HEIGHT = 160;
/** The results panel's height while Run all shows its statements (02y, 02z). */
const RUN_ALL_RESULTS_HEIGHT = 330;

const NO_DATABASES: string[] = [];
/** Id prefix of SQL Astro suggests for the editor, as opposed to a repair. */
const ASTRO_SUGGESTION = "astro-";

/**
 * A repair asks Astro to review every run; a suggestion only when its run
 * fails, since a run that worked needs no follow-up turn.
 */
/** Where pinned tabs lived before they were saved with the workspace state. */
const LEGACY_PINNED_TABS_KEY = "lakespace:workspace-pinned-tabs";

function isAstroSuggestion(id: string): boolean {
  return id.startsWith(ASTRO_SUGGESTION);
}
const NO_EXPANDED: Record<string, boolean> = {};
const NO_SCHEMAS: { name: string }[] = [];

function useElementSize(element: HTMLElement | null) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize({ width, height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return size;
}

function getSqlForExecution(fallbackSql: string) {
  const editor = activeSqlEditorInstance;
  const liveSelection = editor?.getSelection();
  const selection =
    liveSelection && !liveSelection.isEmpty()
      ? liveSelection
      : activeSqlSelection && !activeSqlSelection.isEmpty()
        ? activeSqlSelection
        : null;
  const selectedSql =
    editor && selection
      ? (editor.getModel()?.getValueInRange(selection).trim() ?? "")
      : "";

  if (selectedSql) return selectedSql;
  // Without a selection, run the statement at the cursor (the one just
  // written when the cursor sits after it), not the whole file.
  const model = editor?.getModel();
  const position = editor?.getPosition();
  const source = model ? model.getValue() : fallbackSql;
  const statements = splitSqlStatements(source);
  const offset =
    model && position ? model.getOffsetAt(position) : source.length;
  return statementAtOffset(statements, offset)?.text ?? fallbackSql.trim();
}

const SQL_KEYWORDS = [
  // Core DQL
  "SELECT",
  "FROM",
  "WHERE",
  "AND",
  "OR",
  "NOT",
  "IN",
  "NOT IN",
  "BETWEEN",
  "LIKE",
  "IS NULL",
  "IS NOT NULL",
  "AS",
  "DISTINCT",
  "ALL",
  "ANY",
  "EXISTS",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "CAST",
  "COALESCE",
  "NULLIF",
  "IF",
  "IFNULL",
  // Joins
  "JOIN",
  "INNER JOIN",
  "LEFT JOIN",
  "RIGHT JOIN",
  "FULL OUTER JOIN",
  "CROSS JOIN",
  "ON",
  "USING",
  // Aggregation & Grouping
  "GROUP BY",
  "HAVING",
  "ORDER BY",
  "ASC",
  "DESC",
  "LIMIT",
  "OFFSET",
  "WITH ROLLUP",
  "WITH",
  // Set Operations
  "UNION",
  "UNION ALL",
  "INTERSECT",
  "EXCEPT",
  "MINUS",
  // Subquery
  "LATERAL",
  "TABLESAMPLE",
  // Window Functions
  "OVER",
  "PARTITION BY",
  "ROWS",
  "RANGE",
  "UNBOUNDED PRECEDING",
  "UNBOUNDED FOLLOWING",
  "CURRENT ROW",
  // DML
  "INSERT INTO",
  "INSERT INTO ... VALUES",
  "INSERT INTO ... SELECT",
  "UPDATE",
  "DELETE FROM",
  "DELETE",
  "MERGE INTO",
  "VALUES",
  "SET",
  "ON DUPLICATE KEY UPDATE",
  "ON CONFLICT DO UPDATE",
  "ON CONFLICT DO NOTHING",
  // DDL
  "CREATE TABLE",
  "CREATE VIEW",
  "CREATE MATERIALIZED VIEW",
  "CREATE INDEX",
  "CREATE DATABASE",
  "CREATE FUNCTION",
  "CREATE EXTERNAL TABLE",
  "CREATE ROUTINE LOAD",
  "CREATE PIPE",
  "CREATE RESOURCE",
  "CREATE STORAGE VOLUME",
  "ALTER TABLE",
  "ALTER VIEW",
  "ALTER DATABASE",
  "DROP TABLE",
  "DROP VIEW",
  "DROP DATABASE",
  "DROP INDEX",
  "DROP MATERIALIZED VIEW",
  "DROP FUNCTION",
  "TRUNCATE TABLE",
  "RENAME TABLE",
  "ADD COLUMN",
  "DROP COLUMN",
  "MODIFY COLUMN",
  // Transaction & Session
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "SET VARIABLE",
  "SET PROPERTY",
  "SET CATALOG",
  // Data Loading
  "LOAD LABEL",
  "CANCEL LOAD",
  "SHOW LOAD",
  "STREAM LOAD",
  "BROKER LOAD",
  "ROUTINE LOAD",
  "SHOW STREAM LOAD",
  "CANCEL STREAM LOAD",
  // Engine-specific
  "SHOW DATABASES",
  "SHOW TABLES",
  "SHOW COLUMNS",
  "SHOW CREATE TABLE",
  "SHOW PROCESSLIST",
  "SHOW VARIABLES",
  "SHOW BACKENDS",
  "SHOW FRONTENDS",
  "SHOW BROKER",
  "SHOW RESOURCES",
  "SHOW ROUTINE LOAD",
  "SHOW MATERIALIZED VIEWS",
  "SHOW PARTITIONS",
  "SHOW TABLET",
  "SHOW SNAPSHOT",
  "SHOW CATALOGS",
  "DESC",
  "DESCRIBE",
  "EXPLAIN",
  "EXPLAIN VERBOSE",
  "EXPLAIN COSTS",
  "EXPLAIN ANALYZE",
  "ANALYZE TABLE",
  "ANALYZE PROFILE",
  "KILL QUERY",
  "KILL CONNECTION",
  "GRANT",
  "REVOKE",
  "CREATE USER",
  "DROP USER",
  "ALTER USER",
  "CREATE ROLE",
  "DROP ROLE",
  "GRANT ROLE",
  "SHOW GRANTS",
  "SHOW ROLES",
  "ADMIN",
  "ADMIN SET",
  "ADMIN SHOW",
  "REFRESH",
  "REFRESH MATERIALIZED VIEW",
  "SUBMIT",
  "CANCEL",
  "RECOVER",
  "INSTALL",
  "UNINSTALL",
  "SHOW PLUGINS",
  // Aggregate Functions
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "COUNT(DISTINCT",
  "APPROX_COUNT_DISTINCT",
  "NDV",
  "GROUP_CONCAT",
  "BITMAP_UNION",
  "BITMAP_INTERSECT",
  "HLL_UNION",
  "HLL_CARDINALITY",
  "PERCENTILE_APPROX",
  "VARIANCE",
  "VAR_SAMP",
  "VAR_POP",
  "STDDEV",
  "STDDEV_SAMP",
  "STDDEV_POP",
  "ANY_VALUE",
  "BIT_AND",
  "BIT_OR",
  "BIT_XOR",
  // String Functions
  "CONCAT",
  "CONCAT_WS",
  "LENGTH",
  "CHAR_LENGTH",
  "LOWER",
  "UPPER",
  "LCASE",
  "UCASE",
  "LTRIM",
  "RTRIM",
  "TRIM",
  "LPAD",
  "RPAD",
  "SUBSTR",
  "SUBSTRING",
  "LEFT",
  "RIGHT",
  "REPLACE",
  "REVERSE",
  "REPEAT",
  "SPACE",
  "LOCATE",
  "INSTR",
  "POSITION",
  "HEX",
  "UNHEX",
  "ENCODE",
  "DECODE",
  "SPLIT",
  "SPLIT_PART",
  "REGEXP_REPLACE",
  "REGEXP_EXTRACT",
  "STR_TO_MAP",
  "PARSE_URL",
  "URL_ENCODE",
  "URL_DECODE",
  "CHAR",
  "ASCII",
  "FROM_BASE64",
  "TO_BASE64",
  "MONEY_FORMAT",
  "FORMAT",
  // Date/Time Functions
  "NOW",
  "CURDATE",
  "CURTIME",
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "DATE",
  "DATETIME",
  "TIMESTAMP",
  "DATE_ADD",
  "DATE_SUB",
  "DATE_DIFF",
  "DATEDIFF",
  "DATE_FORMAT",
  "DATE_TRUNC",
  "DATE_SLICE",
  "YEAR",
  "MONTH",
  "DAY",
  "HOUR",
  "MINUTE",
  "SECOND",
  "WEEK",
  "WEEKDAY",
  "DAYOFWEEK",
  "DAYOFYEAR",
  "QUARTER",
  "FROM_UNIXTIME",
  "UNIX_TIMESTAMP",
  "TO_DATE",
  "STR_TO_DATE",
  "TIME_TO_SEC",
  "SEC_TO_TIME",
  "MONTHS_ADD",
  "MONTHS_SUB",
  "YEARS_ADD",
  "YEARS_SUB",
  "HOURS_ADD",
  "HOURS_SUB",
  "MINUTES_ADD",
  "MINUTES_SUB",
  "SECONDS_ADD",
  "SECONDS_SUB",
  "MILLISECONDS_ADD",
  "LAST_DAY",
  "NEXT_DAY",
  "TIME_SLICE",
  "NOW",
  "UTC_TIMESTAMP",
  // Math Functions
  "ABS",
  "CEIL",
  "CEILING",
  "FLOOR",
  "ROUND",
  "TRUNCATE",
  "MOD",
  "POWER",
  "POW",
  "SQRT",
  "EXP",
  "LN",
  "LOG",
  "LOG2",
  "LOG10",
  "SIGN",
  "PI",
  "E",
  "RAND",
  "RANDOM",
  "SIN",
  "COS",
  "TAN",
  "ASIN",
  "ACOS",
  "ATAN",
  "ATAN2",
  "DEGREES",
  "RADIANS",
  "COT",
  "CONV",
  "BIN",
  "GREATEST",
  "LEAST",
  "WIDTH_BUCKET",
  "Pmod",
  // Conditional Functions
  "CASE WHEN",
  "IF",
  "IFNULL",
  "NULLIF",
  "COALESCE",
  "NVL",
  "NVL2",
  "DECODE",
  // JSON Functions
  "JSON_OBJECT",
  "JSON_ARRAY",
  "JSON_EXTRACT",
  "JSON_QUERY",
  "JSON_VALUE",
  "JSON_SET",
  "JSON_REPLACE",
  "JSON_REMOVE",
  "JSON_INSERT",
  "JSON_KEYS",
  "JSON_TYPE",
  "GET_JSON_STRING",
  "GET_JSON_INT",
  "GET_JSON_DOUBLE",
  "JSON_EACH",
  "PARSE_JSON",
  "TO_JSON",
  // Array Functions
  "ARRAY",
  "ARRAY_AGG",
  "ARRAY_CONCAT",
  "ARRAY_CONTAINS",
  "ARRAY_LENGTH",
  "ARRAY_SLICE",
  "ARRAY_DISTINCT",
  "ARRAY_SORT",
  "ARRAY_JOIN",
  "ARRAY_MAX",
  "ARRAY_MIN",
  "ARRAY_SUM",
  "ARRAY_AVG",
  "ARRAY_POSITION",
  "ARRAY_REMOVE",
  "ARRAY_MAP",
  "ARRAY_FILTER",
  "ARRAY_GENERATE",
  "ARRAY_TO_STRING",
  "ARRAYS_OVERLAP",
  "ARRAYS_INTERSECT",
  "CARDINALITY",
  // Map Functions
  "MAP",
  "MAP_KEYS",
  "MAP_VALUES",
  "MAP_CONCAT",
  "MAP_FROM_ARRAYS",
  "ELEMENT_AT",
  // Window Functions (named)
  "ROW_NUMBER",
  "RANK",
  "DENSE_RANK",
  "NTILE",
  "LAG",
  "LEAD",
  "FIRST_VALUE",
  "LAST_VALUE",
  "NTH_VALUE",
  "CUME_DIST",
  "PERCENT_RANK",
  // Bitmap Functions
  "BITMAP_EMPTY",
  "BITMAP_HASH",
  "BITMAP_HAS",
  "BITMAP_COUNT",
  "BITMAP_OR",
  "BITMAP_AND",
  "BITMAP_XOR",
  "BITMAP_NOT",
  "BITMAP_AGG",
  "TO_BITMAP",
  "BITMAP_FROM_STRING",
  "BITMAP_TO_STRING",
  "BITMAP_FROM_BINARY",
  "BITMAP_TO_BINARY",
  "BITMAP_FROM_ARRAY",
  "BITMAP_TO_ARRAY",
  "SUB_BITMAP",
  "BITMAP_MAX",
  "BITMAP_MIN",
  "BITMAP_ANDNOT",
  "BITMAP_SUBSET_LIMIT",
  "BITMAP_SUBSET_IN_RANGE",
  "BITMAP_REMOVE",
  // HLL Functions
  "HLL_EMPTY",
  "HLL_HASH",
  "HLL_UNION_AGG",
  "HLL_RAW_AGG",
  "HLL_MERGE",
  // Hash Functions
  "MD5",
  "MD5SUM",
  "MURMUR_HASH3_32",
  "MURMUR_HASH3_64",
  "XXHASH_32",
  "XXHASH_64",
  "SHA2",
  "SHA",
  // Utility
  "SLEEP",
  "UUID",
  "LAST_QUERY_ID",
  "CONNECTION_ID",
  "DATABASE",
  "SCHEMA",
  "VERSION",
  "CURRENT_USER",
  "SESSION_USER",
  "USER",
  // Table Function
  "UNNEST",
  "GENERATE",
  "FILES",
  // ML / AI functions
  "ML_PREDICT",
  "AI_COMPLETE",
];

/** "5 queries · 1,289 rows · 1,412 ms" once Run all finishes (02z). */
function runSummaryText(runSteps: RunStep[] | null, queryResults: QueryResponse[] | null): string | null {
  if (!runSteps) return null;
  const results = queryResults ?? [];
  const rows = results.reduce((sum, result) => sum + (result.success ? result.row_count : 0), 0);
  const ms = results.reduce((sum, result) => sum + Math.round(result.total_ms ?? result.elapsed_ms ?? 0), 0);
  const queries = runSteps.length;
  return `${queries} ${queries === 1 ? "query" : "queries"} · ${rows.toLocaleString("en-US")} ${rows === 1 ? "row" : "rows"} · ${ms.toLocaleString("en-US")} ms`;
}

/** The results header's note on when they came back, or how the run is going. */
function resultsWhenText(g: {
  running: boolean;
  runProgress: { current: number; total: number } | null;
  runSteps: RunStep[] | null;
  elapsedMs: number;
  runFailed: boolean;
  activeResult: QueryResponse | null;
  queryResults: QueryResponse[] | null;
  lastRunAt: number | null;
}): string {
  if (g.running)
    return g.runProgress && g.runSteps
      ? `Running ${g.runProgress.current} of ${g.runProgress.total} queries`
      : `Running · ${(g.elapsedMs / 1000).toFixed(1)} s`;
  if (g.runProgress) return `Running ${g.runProgress.current} of ${g.runProgress.total}`;
  if (g.runFailed && g.activeResult) return `Failed after ${Math.round(g.activeResult.elapsed_ms)} ms`;
  if (!g.queryResults) return "";
  return g.lastRunAt
    ? `Ran ${formatHistoryTime(new Date(g.lastRunAt).toISOString()).replace(/^Just now$/, "just now")}`
    : "From your last run";
}

/** The results panel's height: a Run all opens it 330 px tall, and the editor keeps its minimum. */
function visibleResultsHeightFor(
  g: { runSteps: RunStep[] | null; resultsResized: boolean; resultsHeight: number },
  gridHeight: number,
  sideBySide = false,
  historyHidden = false,
): number {
  // Two groups side by side (02s) open their results 278 px tall: five rows under the strip.
  // With Query history closed (02n, 02o) the results take its room: 330 px.
  const wanted = g.resultsResized
    ? g.resultsHeight
    : g.runSteps
      ? RUN_ALL_RESULTS_HEIGHT
      : sideBySide
        ? SIDE_BY_SIDE_RESULTS_HEIGHT
        : historyHidden
          ? RUN_ALL_RESULTS_HEIGHT
          : g.resultsHeight;
  return gridHeight > 0 ? Math.max(120, Math.min(wanted, gridHeight - EDITOR_MIN_HEIGHT)) : wanted;
}

const SIDE_BY_SIDE_RESULTS_HEIGHT = 278;

/** What one editor group owns (frames 02s–02v): its tabs, its run and its results. */
type WorkspaceGroupSlice = {
  openTabIds: string[];
  activeTabId: string | null;
  resultsHeight: number;
  resultsResized: boolean;
  lastRunAt: number | null;
  resultsCollapsed: boolean;
  runMenuHasSelection: boolean;
  resultsTab: "results" | "history" | "chart";
  resultsPane: "results" | "details" | "history";
  cursor: { line: number; column: number };
  runProgress: { current: number; total: number } | null;
  runSteps: RunStep[] | null;
  queryResults: QueryResponse[] | null;
  activeResultIdx: number;
  resultView: ResultView;
  filterRequest: { column: number | null; anchor: HTMLElement } | null;
  running: boolean;
  elapsedMs: number;
  /**
   * The role this group's queries run as, chosen from the user's roles (02s);
   * null runs as the session role. The server switches the session to it for
   * the run and back afterwards, and refuses a role the user no longer holds.
   */
  role: string | null;
};

function newGroupSlice(patch: Partial<WorkspaceGroupSlice> = {}): WorkspaceGroupSlice {
  return {
    openTabIds: [],
    activeTabId: null,
    // Fits the frame's six-row result with its distribution strip (02).
    resultsHeight: 307,
    resultsResized: false,
    lastRunAt: null,
    resultsCollapsed: false,
    runMenuHasSelection: false,
    resultsTab: "results",
    resultsPane: "results",
    cursor: { line: 1, column: 1 },
    runProgress: null,
    runSteps: null,
    queryResults: null,
    activeResultIdx: 0,
    resultView: EMPTY_VIEW,
    filterRequest: null,
    running: false,
    elapsedMs: 0,
    role: null,
    ...patch,
  };
}

/** Results from before a reload, so the first group shows them again. */
function cachedQueryResults(): QueryResponse[] | null {
  try {
    const cached = sessionStorage.getItem("lakespace:last-query-results");
    if (cached) return JSON.parse(cached) as QueryResponse[];
    // Backward compat: try old single-result key
    const old = sessionStorage.getItem("lakespace:last-query-result");
    if (old) {
      const r = JSON.parse(old) as QueryResponse;
      sessionStorage.removeItem("lakespace:last-query-result");
      sessionStorage.setItem("lakespace:last-query-results", JSON.stringify([r]));
      return [r];
    }
    return null;
  } catch {
    return null;
  }
}

export function WorkspacesPage() {
  // Editor groups (02s–02v): each owns its tabs, run and results; `group` is the focused one.
  const groups = useEditorGroups<WorkspaceGroupSlice>(() => newGroupSlice({ queryResults: cachedQueryResults() }));
  const group = groups.state.active;
  const groupRefs = groups.refsFor(group);
  const groupsUpdateAll = groups.updateAll;
  /** Drops tabs from every group, as when a file is deleted. */
  const dropTabsEverywhere = useCallback(
    (gone: (id: string) => boolean) => {
      groupsUpdateAll("openTabIds", (ids) => (ids.some(gone) ? ids.filter((id) => !gone(id)) : ids));
      groupsUpdateAll("activeTabId", (id) => (id && gone(id) ? null : id));
    },
    [groupsUpdateAll],
  );
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const search = workspacesRoute.useSearch();
  // The workspace panel stacks Workspace files over Database explorer (RULES
  // 10). Workspace files collapses to its header; Database explorer minimizes
  // to a label bar at the bottom. The line between them is dragged to resize,
  // and the size and the minimized state are kept per person in this browser.
  const [filesCollapsed, setFilesCollapsed] = useState(false);
  const splitUser = useAuthStore((state) => state.auth.user?.username ?? "");
  const {
    split: sidebarSplit,
    setFilesHeight,
    setDatabasesMinimized,
  } = useSidebarSplit(splitUser);
  const databasesCollapsed = sidebarSplit.databasesMinimized;
  const [workspacePanel, setWorkspacePanel] = useState<HTMLElement | null>(null);
  const [filesSection, setFilesSection] = useState<HTMLElement | null>(null);
  const sidebarTab: "workspaces" | "databases" =
    databasesCollapsed ? "workspaces" : "databases";
  const [secondaryCollapsed, setSecondaryCollapsed] = useState(false);
  // Overlay state for narrow bodies. Kept apart from secondaryCollapsed so a
  // narrow window never overwrites the persisted desktop preference.
  const [overlayPanelOpen, setOverlayPanelOpen] = useState(false);
  const [workspaceBody, setWorkspaceBody] = useState<HTMLDivElement | null>(
    null,
  );
  const [editorGrid, setEditorGrid] = useState<HTMLDivElement | null>(null);
  const workspaceBodySize = useElementSize(workspaceBody);
  const editorGridSize = useElementSize(editorGrid);
  const groupHeights = useElementHeights();
  // Medium windows (tablet, frame T3) use touch sizes and keep the files in a drawer.
  const medium = useMediaQuery("(min-width: 640px) and (max-width: 1023px)");
  // Beside the collapsed app sidebar the file panel is the ws_astro frames'
  // 220 px panel: no section collapse controls and no object search.
  const compactPanel = useSidebarState() === "collapsed" && !medium;
  // Phones (frame P7) show a Run all as a full screen over the editor.
  const compact = useMediaQuery("(max-width: 639px)");
  const [phoneRunAllOpen, setPhoneRunAllOpen] = useState(false);
  // P5: a phone opens a SQL file to read and run; Edit (or Back) leaves that file in the editor.
  const [phoneEditingId, setPhoneEditingId] = useState<string | null>(null);
  const filePanelOverlay =
    medium ||
    (workspaceBodySize.width > 0 &&
      workspaceBodySize.width < FILE_PANEL_OVERLAY_BELOW);
  const filePanelOpen = filePanelOverlay
    ? overlayPanelOpen
    : !secondaryCollapsed;
  const [workspaceSearch, setWorkspaceSearch] = useState("");
  const [databaseSearch, setDatabaseSearch] = useState("");
  const [tabs, setTabs] = useState<Record<string, WorkspaceTabState>>({});
  const [openTabIds, setOpenTabIds] = groups.field(group, "openTabIds");
  const [activeTabId, setActiveTabId] = groups.field(group, "activeTabId");
  // Pinned tabs are saved per person with the workspace state, so they follow
  // the person to another browser.
  const topBarActions = useTopBarActionsTarget();
  const [pinnedTabIds, setPinnedTabIds] = useState<ReadonlySet<string>>(() => new Set());
  const togglePinnedTab = useCallback((id: string) => {
    setPinnedTabIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    // Pinned tabs lead the strip in every group.
    groupsUpdateAll("openTabIds", (prev) => [
      ...prev.filter((tabId) => tabId === id ? !pinnedTabIdsRef.current.has(id) : pinnedTabIdsRef.current.has(tabId)),
      ...prev.filter((tabId) => !(tabId === id ? !pinnedTabIdsRef.current.has(id) : pinnedTabIdsRef.current.has(tabId))),
    ]);
  }, [groupsUpdateAll]);
  const pinnedTabIdsRef = useRef(pinnedTabIds);
  pinnedTabIdsRef.current = pinnedTabIds;
  const [expandedDatabases, setExpandedDatabases] = useState<
    Record<string, boolean>
  >({});
  const [expandedSchemas, setExpandedSchemas] = useState<
    Record<string, boolean>
  >({});
  const [schemasByDatabase, setSchemasByDatabase] = useState<
    Record<string, Array<{ name: string }>>
  >({});
  const [resultsHeight, setResultsHeight] = groups.field(group, "resultsHeight");
  const [resultsResized, setResultsResized] = groups.field(group, "resultsResized");
  // When results on screen came back; null for results restored from the session.
  const [lastRunAt, setLastRunAt] = groups.field(group, "lastRunAt");
  const [resultsCollapsed, setResultsCollapsed] = groups.field(group, "resultsCollapsed");
  const [runMenuHasSelection, setRunMenuHasSelection] = groups.field(group, "runMenuHasSelection");
  const swipeStartRef = useRef<number | null>(null);
  const [rowLimit, setRowLimit] = useRowLimit();
  const [resultsTab, setResultsTab] = groups.field(group, "resultsTab");
  const [isResizingResults, setIsResizingResults] = useState(false);
  const [historyFilter, setHistoryFilter] = useState<"file" | "all">("file");
  const [historyCollapsed, setHistoryCollapsed] = useState(false);
  // Closed entirely (02h), remembered for this viewer; the File menu opens it again.
  const [historyClosed, setHistoryClosedState] = useState(() => {
    try {
      return localStorage.getItem("lakespace.workspaces.query-history-closed") === "1";
    } catch {
      return false;
    }
  });
  const setHistoryClosed = (closed: boolean) => {
    setHistoryClosedState(closed);
    try {
      localStorage.setItem("lakespace.workspaces.query-history-closed", closed ? "1" : "0");
    } catch {
      // Private windows keep it for this page only.
    }
  };
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // Results shows the rows (as a table or a chart); Query details describes the run.
  // Run all (02y, 02z) swaps Query details for History and adds Chart as a tab.
  const [resultsPane, setResultsPane] = groups.field(group, "resultsPane");
  const [cursor] = groups.field(group, "cursor");
  // While Run all works through a script: which statement of how many.
  const [runProgress, setRunProgress] = groups.field(group, "runProgress");
  // The database a run left the session in (a USE moves it).
  const lastContextRef = groupRefs.lastContext;
  const stopRunAllRef = groupRefs.stopRunAll;
  // Run all's statements and their states (frames 02y, 02z); null for a single run.
  const [runSteps, setRunSteps] = groups.field(group, "runSteps");
  const onFail = useOnFail();
  const [queryResults, setQueryResults] = groups.field(group, "queryResults");
  const [lastExecutionByTab, setLastExecutionByTab] = useState<
    Record<string, WorkspaceExecutionFeedback>
  >({});
  const [activeResultIdx, setActiveResultIdx] = groups.field(group, "activeResultIdx");
  const activeResult = queryResults?.[activeResultIdx] ?? null;
  // Search, hidden columns and value filters narrow the rows on screen; a new
  // run starts from all of them again.
  const [resultView, setResultView] = groups.field(group, "resultView");
  const [filterRequest, setFilterRequest] = groups.field(group, "filterRequest");
  // A new result starts from all its rows; focusing the other group keeps its view.
  const viewGroupRef = useRef(group);
  useEffect(() => {
    if (viewGroupRef.current !== group) {
      viewGroupRef.current = group;
      return;
    }
    setResultView(EMPTY_VIEW);
    setFilterRequest(null);
    // A group switch is not a new result: the effect skips it above.
  }, [queryResults, activeResultIdx]);
  const shownResult = useMemo(
    () => applyView(activeResult, resultView),
    [activeResult, resultView],
  );
  /**
   * The Explain tab used to be a separate surface fed by a dedicated endpoint.
   * It is now folded into Results: an EXPLAIN run returns its plan as ordinary
   * rows, so the same panel decides how to render them. Detection reads the
   * statement the engine actually received (`original_sql`), not the editor
   * buffer, so re-running history entries behaves the same way.
   */
  const activeExplainPlan = activeResult
    ? explainPlanFromResult(activeResult)
    : null;
  const [running, setRunning] = groups.field(group, "running");
  const [elapsedMs, setElapsedMs] = groups.field(group, "elapsedMs");
  const [groupRole] = groups.field(group, "role");
  const abortRef = groupRefs.abort;
  const currentExecutionIdRef = groupRefs.currentExecutionId;
  const timerRef = groupRefs.timer;
  const [refreshing, setRefreshing] = useState(false);
  const [historyPanel, setHistoryPanel] = useState<{ space: WorkspaceSpace; tab: "all" | "file" } | null>(null);
  const [pastVersion, setPastVersion] = useState<PastVersion | null>(null);
  const [restoringVersion, setRestoringVersion] = useState(false);
  const [editorSettingsOpen, setEditorSettingsOpen] = useState(false);
  const [pendingDestructiveSql, setPendingDestructiveSql] =
    useState<QuerySnapshot | null>(null);

  const activeTab = activeTabId ? tabs[activeTabId] : null;
  // A past version (frame 02g) replaces the editor only in its own file's tab.
  const viewingPast = Boolean(pastVersion && activeTabId === pastVersion.entryId);
  // The authenticated session is the single source of truth for the active role.
  // Everything the workspace does, including execution and schema discovery,
  // must run under this role, otherwise the UI can show one role while the
  // engine runs under another. Tab state keeps a role field for persistence and
  // read-only display, but it is always this value.
  //
  const activeRole = useAuthStore((state) => state.auth.user?.activeRole);
  const sessionRole = activeRole ?? "";
  const deferredWorkspaceSearch = useDeferredValue(workspaceSearch);
  const deferredDatabaseSearch = useDeferredValue(databaseSearch);
  const dragRef = useRef<{ startY: number; startHeight: number } | null>(null);
  // Short windows cap the results panel so the editor stays usable; the
  // stored height comes back once there is room again.
  // Maximize (frame 02h) gives the results all the room the editor can spare;
  // pressing it again restores the height the person had.
  const restoreHeightRef = groupRefs.restoreHeight;
  const resultsMaximized = restoreHeightRef.current !== null;
  const toggleResultsMaximized = () => {
    if (restoreHeightRef.current !== null) {
      const previous = restoreHeightRef.current;
      restoreHeightRef.current = null;
      setResultsHeight(previous);
    } else {
      restoreHeightRef.current = resultsHeight;
      setResultsResized(true);
      setResultsHeight(Number.MAX_SAFE_INTEGER);
    }
  };
  // A Run all opens the results 330 px tall (02y, 02z) unless they were resized.
  const sideBySideGroups = groups.state.order.length > 1 && groups.state.direction === "row" && !medium;
  const visibleResultsHeight = visibleResultsHeightFor(
    { runSteps, resultsResized, resultsHeight },
    editorGridSize.height,
    sideBySideGroups,
    historyClosed && !medium && !compactPanel,
  );

  useEffect(() => {
    if (!filePanelOverlay) setOverlayPanelOpen(false);
  }, [filePanelOverlay]);

  function toggleFilePanel() {
    if (filePanelOverlay) setOverlayPanelOpen((prev) => !prev);
    else setSecondaryCollapsed((prev) => !prev);
  }
  const saveTimerRef = useRef<number | null>(null);
  const stateSaveTimerRef = useRef<number | null>(null);
  const editorContentRef = useRef("");
  const conflictedFilesRef = useRef(new Set<string>());
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef(activeTabId);

  // The database explorer opens on the catalog and database the first open
  // file runs in, so the tables a query reads are one glance away (frame 02).
  const revealedContextRef = useRef(false);
  useEffect(() => {
    if (revealedContextRef.current || !activeTab?.database) return;
    revealedContextRef.current = true;
    const { database, schema } = activeTab;
    setExpandedDatabases((prev) => ({ ...prev, [database]: true }));
    if (schema)
      setExpandedSchemas((prev) => ({ ...prev, [`${database}:${schema}`]: true }));
  }, [activeTab]);
  // Stable, so toggling one database re-renders that node, not all of them.
  const toggleDatabase = useCallback(
    (name: string) =>
      setExpandedDatabases((prev) => ({ ...prev, [name]: !prev[name] })),
    [],
  );
  const toggleSchema = useCallback(
    (key: string) =>
      setExpandedSchemas((prev) => ({ ...prev, [key]: !prev[key] })),
    [],
  );

  // Stable across keystrokes, so the memoized selector does not re-render
  // while only the SQL text changes.
  const selectDatabase = useCallback(
    async (value: string) => {
      if (!activeTabId) return;
      const schemas = await api.get<SchemaResponse>(
        `/objects/databases/${encodeURIComponent(value)}/schemas${sessionRole ? `?role=${encodeURIComponent(sessionRole)}` : ""}`,
      );
      setSchemasByDatabase((prev) => ({
        ...prev,
        [value]: schemas.schemas,
      }));
      setTabs((prev) => ({
        ...prev,
        [activeTabId]: {
          ...prev[activeTabId],
          database: value,
          schema: schemas.schemas[0]?.name ?? "default",
        },
      }));
    },
    [activeTabId, sessionRole],
  );
  const selectSchema = useCallback(
    (value: string) => {
      if (!activeTabId) return;
      setTabs((prev) => ({
        ...prev,
        [activeTabId]: {
          ...prev[activeTabId],
          schema: value,
        },
      }));
    },
    [activeTabId],
  );
  activeTabIdRef.current = activeTabId;
  const pendingRevealRef = useRef<{ tabId: string; sql: string } | null>(null);
  const handledTemplateRef = useRef<string | null>(null);

  const {
    open: assistantOpen,
    setOpen: setAssistantOpen,
    toggle: toggleAssistant,
    setBinding,
    attachQuery,
    proposedRewrite,
    setProposedRewrite,
    setFileChange,
    collapsedToPersist,
  } = useAssistant();
  // A1: "Write a query on sales_db.returns" names a table of the tab's schema
  // that its SQL does not read yet (same cache as Astro's @ menu).
  const welcomeTablesQuery = useQuery<{ tables?: { name: string }[] }>({
    queryKey: ["astro-mention-schema", activeTab?.database ?? null, activeTab?.schema ?? null],
    queryFn: () =>
      api.get<{ tables?: { name: string }[] }>(
        `/objects/databases/${encodeURIComponent(activeTab!.database!)}/schemas/${encodeURIComponent(activeTab!.schema!)}/tree`,
      ),
    enabled: Boolean(activeTab?.database && activeTab?.schema),
    staleTime: 60_000,
    retry: false,
  });
  const welcomeTable = useMemo(() => {
    const sql = (activeTab?.content ?? "").toLowerCase();
    const schema = activeTab?.schema;
    const table = (welcomeTablesQuery.data?.tables ?? []).find(
      (item) => !new RegExp(`\\b${item.name.toLowerCase().replace(/[^a-z0-9_]/g, "")}\\b`).test(sql),
    );
    return schema && table ? `${schema}.${table.name}` : null;
  }, [welcomeTablesQuery.data, activeTab?.content, activeTab?.schema]);
  const astroCapabilities = useMemo(
    () => [
      defineAstroCapability({
        name: "tab.open",
        risk: "safe",
        argsSchema: z
          .object({ tab: z.enum(["results", "history", "chart"]) })
          .strict(),
        execute: ({ tab }) => {
          if (tab === "history") {
            setHistoryCollapsed(false);
            return;
          }
          setResultsTab(tab);
          setResultsPane("results");
          setResultsCollapsed(false);
        },
      }),
      defineAstroCapability({
        name: "editor.focus",
        risk: "safe",
        argsSchema: z.object({}).strict(),
        execute: () => activeSqlEditorInstance?.focus(),
      }),
      // Astro's SQL becomes a suggested change in the open file: the person
      // sees the diff and accepts or dismisses it. Nothing runs or saves here.
      defineAstroCapability({
        name: "editor.propose_sql",
        risk: "draft",
        argsSchema: z
          .object({
            sql: z.string().trim().min(1).max(20_000),
            mode: z.enum(["replace", "insert"]),
          })
          .strict(),
        execute: ({ sql, mode }) => {
          const tabId = activeTabIdRef.current;
          const tab = tabId ? tabsRef.current[tabId] : undefined;
          if (!tabId || !tab) throw new Error("Open a SQL file first.");
          const before = tab.content;
          const editor = activeSqlEditorInstance;
          const selection = editor?.getSelection();
          const model = editor?.getModel();
          // The file keeps its own ending, so a replace adds no blank line.
          const ending = before.endsWith("\n") ? "\n" : "";
          let next: string;
          if (
            mode === "replace" &&
            selection &&
            model &&
            !selection.isEmpty()
          ) {
            // A selection is what the person pointed at: only it changes.
            const start = model.getOffsetAt(selection.getStartPosition());
            const end = model.getOffsetAt(selection.getEndPosition());
            next = before.slice(0, start) + sql + before.slice(end);
          } else if (mode === "insert" && before.trim()) {
            next = `${before.trimEnd()}\n\n${sql}${ending}`;
          } else {
            next = `${sql}${ending}`;
          }
          if (next === before)
            throw new Error("The SQL is already in the editor.");
          const id = `${ASTRO_SUGGESTION}${crypto.randomUUID()}`;
          setProposedRewrite({
            attachmentId: id,
            tabId,
            sourceContent: before,
            sql,
            hunks: buildRewriteHunks(before, next),
            sourceMessageId: id,
          });
        },
      }),
    ],
    [setProposedRewrite, setResultsTab, setResultsPane, setResultsCollapsed],
  );
  const { publishEvent: publishWorkspaceEvent, askAstro: askFromWorkspace } =
    useAstroSurface({
      id: "workspace.sql",
      route: "/workspaces",
      title: activeTab?.title ?? "SQL Workspace",
      context: () => {
        const editor = activeSqlEditorInstance;
        const selection = editor?.getSelection();
        const selectedText =
          selection && !selection.isEmpty()
            ? safeAstroSql(editor?.getModel()?.getValueInRange(selection) ?? "")
            : undefined;
        const cursor = editor?.getPosition();
        return {
          ...(activeTab
            ? {
                entity: {
                  type: "workspace_file",
                  id: activeTab.id,
                  name: activeTab.title,
                },
                editor: {
                  documentId: activeTab.id,
                  language: "sql",
                  selectedText,
                  // Sent as written, so the cursor's line matches the text.
                  text: editorTextForAstro(
                    editor?.getModel()?.getValue() ?? activeTab.content ?? "",
                  ),
                  cursor: cursor
                    ? { line: cursor.lineNumber, column: cursor.column }
                    : undefined,
                  dirty: activeTab.content !== activeTab.savedContent,
                },
              }
            : {}),
          ...(selectedText
            ? { selection: { type: "sql", text: selectedText } }
            : {}),
          execution:
            running && activeTab && currentExecutionIdRef.current
              ? {
                  type: "sql",
                  executionId: currentExecutionIdRef.current,
                  status: "running",
                }
              : activeTab
                ? lastExecutionByTab[activeTab.id]?.execution
                : undefined,
          view: {
            activeTab: resultsTab,
            filters: { historyScope: historyFilter, sidebar: sidebarTab },
            ...(activeTab && activeTab.content === activeTab.savedContent
              ? {
                  summary: {
                    savedAt:
                      workspaceTreeQuery.data?.entries.find((entry) => entry.id === activeTab.id)
                        ?.updated_at ?? null,
                  },
                }
              : {}),
          },
          domain: {
            database: activeTab?.database ?? null,
            schema: activeTab?.schema ?? null,
            role: sessionRole || null,
          },
        };
      },
      capabilities: activeTab ? astroCapabilities : [],
      suggestedActions: activeTab
        ? [
            {
              label: "Explain this SQL",
              prompt: "Explain the SQL in the current editor.",
              icon: "file-code" as const,
            },
            {
              label: "Check query performance",
              prompt: "Help me inspect the current query's performance.",
              icon: "gauge" as const,
            },
            ...(lastExecutionByTab[activeTab.id]?.execution.status === "error"
              ? [
                  {
                    label: "Fix query error",
                    prompt:
                      "Diagnose and fix the last failed query in this workspace.",
                    icon: "wrench" as const,
                  },
                ]
              : welcomeTable
                ? [
                    {
                      label: `Write a query on ${welcomeTable}`,
                      prompt: `Write a query on ${welcomeTable}.`,
                      icon: "table" as const,
                    },
                  ]
                : []),
          ]
        : [
            {
              label: "Get started",
              prompt: "Help me write my first SQL query in LakeSpace.",
            },
          ],
    });
  const threadsRef = useRef<Record<string, string>>({});
  const ensureThread = useCallback(async () => {
    if (!activeTabId) return null;
    const existing = threadsRef.current[activeTabId];
    if (existing) return existing;
    const thread = await createThread(activeTabId);
    threadsRef.current[activeTabId] = thread.thread_id;
    return thread.thread_id;
  }, [activeTabId]);

  const assistantContext = useMemo<TurnContext>(
    () => ({
      database: activeTab?.database ?? null,
      schema: activeTab?.schema ?? null,
      role: sessionRole || null,
    }),
    [activeTab?.database, activeTab?.schema, sessionRole],
  );

  const assistantOnError = useCallback(
    (message: string) => toast.error(message),
    [],
  );

  /**
   * Turns the assistant's proposed SQL into line hunks against the tab the
   * selection came from. Computed here (not in the provider) because the
   * editor's current text is the diff's "before" and only this surface has it.
   * If the referenced tab is gone the proposal is dropped.
   */
  const assistantOnProposedRewrite = useCallback(
    ({
      attachment,
      sql,
      messageId,
    }: {
      attachment: AttachedQuery;
      sql: string;
      messageId: string;
    }) => {
      const sourceTab = tabsRef.current[attachment.tabId];
      if (!sourceTab) return;
      const before = sourceTab.content;
      const next = replaceAttachedSql(
        before,
        attachment.sql,
        sql,
        attachment.startLine,
        attachment.endLine,
      );
      if (next === null) {
        toast.error(
          "The source SQL changed. Attach the current query to review a new fix.",
        );
        return;
      }
      setProposedRewrite({
        attachmentId: attachment.id,
        tabId: attachment.tabId,
        sourceContent: before,
        sql,
        hunks: buildRewriteHunks(before, next),
        sourceMessageId: messageId,
      });
    },
    [setProposedRewrite],
  );

  const assistantCanApproveUiAction = useCallback(
    ({ method, path }: { method: string; path: string }) => {
      if (!["PUT", "DELETE"].includes(method)) return true;
      const match = /^\/api\/v1\/workspaces\/files\/([^/]+)$/.exec(path);
      if (!match) return true;
      const tab = tabsRef.current[decodeURIComponent(match[1])];
      if (!tab || tab.content === tab.savedContent) return true;
      toast.error(
        "Save your unsaved SQL edits before approving this file action.",
      );
      return false;
    },
    [],
  );

  const assistantOnUiActionCompleted = useCallback(
    ({ method, path }: { method: string; path: string }) => {
      const match = /^\/api\/v1\/workspaces\/files\/([^/]+)$/.exec(path);
      if (!match) return;
      const id = decodeURIComponent(match[1]);
      if (method === "DELETE") {
        conflictedFilesRef.current.delete(id);
        setLastExecutionByTab((previous) => {
          const next = { ...previous };
          delete next[id];
          return next;
        });
        setTabs((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        dropTabsEverywhere((tabId) => tabId === id);
        return;
      }
      if (method !== "PUT" || !tabsRef.current[id]) return;
      void api.get<WorkspaceFileResponse>(`/workspaces/files/${id}`).then(
        (file) => {
          const current = tabsRef.current[id];
          if (!current) return;
          if (current.content !== current.savedContent) {
            conflictedFilesRef.current.add(id);
            toast.error(
              "The SQL file changed while local edits were open. Copy your draft, then reload.",
            );
            return;
          }
          conflictedFilesRef.current.delete(id);
          if (activeTabIdRef.current === id)
            editorContentRef.current = file.content;
          setTabs((prev) => {
            const tab = prev[id];
            if (!tab || tab.content !== tab.savedContent) return prev;
            return {
              ...prev,
              [id]: {
                ...tab,
                title: file.entry.name,
                content: file.content,
                savedContent: file.content,
              },
            };
          });
        },
        () => {
          conflictedFilesRef.current.add(id);
          toast.error("The SQL file was saved, but its tab could not refresh.");
        },
      );
    },
    [],
  );

  // The global panel owns open/closed and the conversation; the workspace
  // supplies only the per-file binding (thread + active tab context). With no
  // file open the binding is cleared so the provider's global conversation
  // applies, instead of the workspace claiming the global key and inheriting a
  // closed file's transcript.
  const activeTabTitle = activeTab?.title;
  useEffect(() => {
    if (!activeTabId) {
      setBinding(null);
      return;
    }
    setBinding({
      key: activeTabId,
      context: assistantContext,
      ensureThread,
      onError: assistantOnError,
      onProposedRewrite: assistantOnProposedRewrite,
      canApproveUiAction: assistantCanApproveUiAction,
      onUiActionCompleted: assistantOnUiActionCompleted,
      title: activeTabTitle,
    });
    return () => setBinding(null);
  }, [
    activeTabId,
    activeTabTitle,
    assistantContext,
    ensureThread,
    assistantOnError,
    assistantOnProposedRewrite,
    assistantCanApproveUiAction,
    assistantOnUiActionCompleted,
    setBinding,
  ]);

  const workspaceTreeQuery = useQuery<WorkspaceTreeResponse>({
    queryKey: ["workspace-tree"],
    queryFn: () => api.get<WorkspaceTreeResponse>("/workspaces/tree"),
  });

  const username = useAuthStore((state) => state.auth.user?.username ?? "");
  const personalSpace = useMemo<WorkspaceSpace>(
    () =>
      workspaceTreeQuery.data?.space ?? {
        id: PERSONAL,
        name: "Personal Workspace",
        kind: "personal",
        owner: username,
        permission: "owner",
      },
    [workspaceTreeQuery.data?.space, username],
  );
  const explorer = useExplorerController(personalSpace);

  const queryContextQuery = useQuery<QueryContextResponse>({
    queryKey: ["query-context"],
    queryFn: () => api.get<QueryContextResponse>("/query/context"),
  });

  const databasesQuery = useQuery<{ databases: Array<{ name: string }> }>({
    queryKey: ["object-databases"],
    queryFn: () =>
      api.get<{ databases: Array<{ name: string }> }>("/objects/databases"),
  });

  const historyQuery = useQuery<HistoryResponse>({
    queryKey: ["query-history", historyFilter === "file" ? activeTabId : "all"],
    queryFn: () =>
      api.get<HistoryResponse>(
        `/query/history?limit=50${historyFilter === "file" && activeTabId ? `&file_id=${encodeURIComponent(activeTabId)}` : "&files_only=true"}`,
      ),
    // Runs invalidate this query, so the open panel stays current without polling.
    enabled: !historyCollapsed && !(historyClosed && !medium && !compactPanel),
  });

  useEffect(() => {
    const tree = workspaceTreeQuery.data;
    const context = queryContextQuery.data;
    if (!tree || !context) return;
    setSecondaryCollapsed(tree.sidebar_collapsed);
    setOpenTabIds((prev) => (prev.length ? prev : tree.open_tabs));
    setPinnedTabIds((prev) => {
      if (prev.size) return prev;
      let pinned = tree.pinned_tabs ?? [];
      try {
        // Carry over pins this browser kept before they were saved per person.
        const legacy = localStorage.getItem(LEGACY_PINNED_TABS_KEY);
        if (legacy !== null) {
          if (!pinned.length) pinned = (JSON.parse(legacy) as string[]).filter((id) => tree.open_tabs.includes(id));
          localStorage.removeItem(LEGACY_PINNED_TABS_KEY);
        }
      } catch {
        // A blocked or malformed store only loses the old pins.
      }
      return pinned.length ? new Set(pinned) : prev;
    });
    setActiveTabId(
      (prev) => prev ?? tree.active_tab ?? tree.open_tabs[0] ?? null,
    );

    if (!tree.open_tabs.length) return;
    setTabs((prev) => {
      if (Object.keys(prev).length) return prev;
      const next = { ...prev };
      for (const id of tree.open_tabs) {
        const entry = tree.entries.find((item) => item.id === id);
        if (!entry) continue;
        next[id] = {
          id,
          title: entry.name,
          content: "",
          savedContent: "",
          database:
            tree.defaults.database ??
            context.defaults.database ??
            context.databases[0] ??
            "",
          schema:
            tree.defaults.schema ??
            context.defaults.schema ??
            context.schemas[0] ??
            "default",
          role: sessionRole,
          loaded: false,
        };
      }
      // Saved tabs can name files that were deleted since; restoring none of
      // them must keep the same state object, not hand out a new empty one.
      return Object.keys(next).length ? next : prev;
    });
  }, [queryContextQuery.data, workspaceTreeQuery.data]);

  useEffect(() => {
    if (!activeTabId) return;
    const tab = tabs[activeTabId];
    if (!tab || tab.loaded) return;
    void openTab(activeTabId);
  }, [activeTabId, tabs]);

  useEffect(() => {
    const templateId = search.template;
    const template = templateId ? getStarterTemplate(templateId) : undefined;
    // `?q=<sql>` without a file is SQL another page hands over, such as New
    // function's CREATE FUNCTION: it opens in a new worksheet of its own.
    const handed = !template && !search.file && search.q ? search.q : undefined;
    const key = template ? `template:${template.id}` : handed ? `q:${handed}` : null;
    // Cleared once the file opens, so the same link can start another file.
    if (!key) handledTemplateRef.current = null;
    const tree = workspaceTreeQuery.data;
    const context = queryContextQuery.data;
    if (!key || !tree || !context || handledTemplateRef.current === key) return;
    handledTemplateRef.current = key;

    void (template
      ? createStarterTemplateFile(template, tree.entries)
      : createWorksheetFile(search.title ?? "Untitled", handed ?? "", tree.entries))
      .then((response) => {
        setOpenTabIds((prev) => [...new Set([...prev, response.entry.id])]);
        setActiveTabId(response.entry.id);
        setTabs((prev) => ({
          ...prev,
          [response.entry.id]: {
            id: response.entry.id,
            title: response.entry.name,
            content: response.content,
            savedContent: response.content,
            database:
              tree.defaults.database ??
              context.defaults.database ??
              context.databases[0] ??
              "",
            schema:
              tree.defaults.schema ?? context.defaults.schema ?? "default",
            role: sessionRole,
            loaded: true,
          },
        }));
        void queryClient.invalidateQueries({ queryKey: ["workspace-tree"] });
        void navigate({
          to: "/workspaces",
          search: { file: response.entry.id },
          replace: true,
        });
      })
      .catch((error) => {
        handledTemplateRef.current = null;
        toast.error(
          error instanceof Error
            ? error.message
            : "Failed to create the worksheet.",
        );
      });
  }, [
    search.template,
    search.q,
    search.file,
    search.title,
    workspaceTreeQuery.data,
    queryContextQuery.data,
    queryClient,
    navigate,
    sessionRole,
  ]);

  // Deep links from Home's Recent work: `?file=<id>` opens that worksheet and
  // `?q=<sql>` selects the matching statement so the user lands on the query,
  // not just the file. Runs once per distinct link; the pending reveal is
  // consumed after the editor mounts the file content.
  useEffect(() => {
    if (!(workspaceTreeQuery.data && queryContextQuery.data)) return;
    const fileId = search.file;
    if (!fileId) return;
    setOpenTabIds((prev) => (prev.includes(fileId) ? prev : [...prev, fileId]));
    setActiveTabId(fileId);
    if (search.q) {
      pendingRevealRef.current = { tabId: fileId, sql: search.q };
    }
  }, [search.file, search.q, workspaceTreeQuery.data, queryContextQuery.data]);

  // 02xb "Show in editor": Astro's chip preview selects the attached SQL again.
  const [revealTick, setRevealTick] = useState(0);
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string; sql?: string }>).detail;
      if (!detail?.tabId || !detail.sql) return;
      pendingRevealRef.current = { tabId: detail.tabId, sql: detail.sql };
      const tabId = detail.tabId;
      setOpenTabIds((prev) => (prev.includes(tabId) ? prev : [...prev, tabId]));
      setActiveTabId(tabId);
      setRevealTick((tick) => tick + 1);
    };
    window.addEventListener(SHOW_ATTACHMENT_EVENT, show);
    return () => window.removeEventListener(SHOW_ATTACHMENT_EVENT, show);
  }, []);

  useEffect(() => {
    const pending = pendingRevealRef.current;
    if (!pending) return;
    if (activeTabId !== pending.tabId) return;
    const tab = tabs[pending.tabId];
    if (!tab?.loaded) return;
    pendingRevealRef.current = null;
    const sql = pending.sql;
    const frame = window.requestAnimationFrame(() => {
      revealSqlSelection(tab.content, sql);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeTabId, tabs, revealTick]);

  // Pre-load schemas when active tab's database changes
  useEffect(() => {
    if (!activeTab?.database || schemasByDatabase[activeTab.database]) return;
    void api
      .get<SchemaResponse>(
        `/objects/databases/${encodeURIComponent(activeTab.database)}/schemas${sessionRole ? `?role=${encodeURIComponent(sessionRole)}` : ""}`,
      )
      .then((response) => {
        setSchemasByDatabase((prev) => ({
          ...prev,
          [activeTab.database]: response.schemas,
        }));
      })
      .catch(() => {});
  }, [activeTab?.database, sessionRole]);

  useEffect(() => {
    if (!activeTab) return;
    if (!activeTab.loaded || activeTab.content === activeTab.savedContent)
      return;
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      void saveFile(
        activeTab.id,
        activeTab.content,
        activeTab.database,
        activeTab.schema,
        sessionRole,
      ).catch(() => {});
    }, 700);
    return () => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, [activeTab]);

  // Persist last query result to sessionStorage for page refresh recovery
  useEffect(() => {
    if (queryResults) {
      try {
        sessionStorage.setItem(
          "lakespace:last-query-results",
          JSON.stringify(queryResults),
        );
      } catch {
        // Ignore quota errors for large result sets
      }
    }
  }, [queryResults]);

  // The drag resizes the results of the group it started in.
  const resizeSettersRef = useRef({ setResultsResized, setResultsHeight });
  if (!dragRef.current) resizeSettersRef.current = { setResultsResized, setResultsHeight };
  useEffect(() => {
    const onMouseMove = (event: MouseEvent) => {
      if (!dragRef.current) return;
      const delta = dragRef.current.startY - event.clientY;
      resizeSettersRef.current.setResultsResized(true);
      resizeSettersRef.current.setResultsHeight(Math.max(180, dragRef.current.startHeight + delta));
    };
    const onMouseUp = () => {
      dragRef.current = null;
      setIsResizingResults(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, []);

  useEffect(() => {
    const handleBeforeUnload = () => {
      if (!activeTab) return;
      if (activeTab.loaded && activeTab.content !== activeTab.savedContent) {
        void saveFile(
          activeTab.id,
          activeTab.content,
          activeTab.database,
          activeTab.schema,
          sessionRole,
        );
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [activeTab, sessionRole]);

  const filteredEntries = useMemo(() => {
    const entries = workspaceTreeQuery.data?.entries ?? [];
    if (!deferredWorkspaceSearch) return entries;
    const query = deferredWorkspaceSearch.toLowerCase();
    const matchedPaths = new Set<string>();
    for (const entry of entries) {
      if (!entry.path.toLowerCase().includes(query)) continue;
      matchedPaths.add(entry.path);
      let currentParent = entry.parent_path;
      while (currentParent) {
        matchedPaths.add(currentParent);
        const parentEntry = entries.find((item) => item.path === currentParent);
        currentParent = parentEntry?.parent_path ?? "";
      }
    }
    return entries.filter((entry) => matchedPaths.has(entry.path));
  }, [deferredWorkspaceSearch, workspaceTreeQuery.data?.entries]);

  // The workspace each file was last opened from in the explorer, so the
  // breadcrumb names it even before every shared tree has loaded.
  const [openedFrom, setOpenedFrom] = useState<Record<string, WorkspaceSpace>>({});
  const noteSpaceOf = (id: string, space: WorkspaceSpace) =>
    setOpenedFrom((current) => (current[id]?.id === space.id ? current : { ...current, [id]: space }));
  // The top bar shows which workspace the open file lives in: Workspaces >
  // workspace > file (frames 02c, 02g, 02h, 02k, 02r). The phone file header
  // names the folder instead.
  const opened = activeTab ? openedFrom[activeTab.id] : undefined;
  const activeLocation = activeTab
    ? opened
      ? (() => {
          const entry = entriesIn(opened).find((item) => item.id === activeTab.id);
          return entry ? { space: opened, entry } : locateEntry(activeTab.id);
        })()
      : locateEntry(activeTab.id)
    : null;
  const activeEntry =
    activeLocation?.entry ??
    (activeTab
      ? (workspaceTreeQuery.data?.entries ?? []).find((item) => item.id === activeTab.id || item.path === activeTab.id)
      : undefined);
  const activeSpaceLabel = activeLocation
    ? activeLocation.space.kind === "personal"
      ? "My workspace"
      : activeLocation.space.name
    : activeEntry
      ? "My workspace"
      : null;
  const activeFolder = activeEntry?.parent_path.split("/").filter(Boolean).pop() ?? null;
  const activeFileName = activeEntry?.name ?? activeTab?.title ?? null;
  const breadcrumbTrail = useMemo(
    () => (activeFileName ? ["Workspaces", ...(activeSpaceLabel ? [activeSpaceLabel] : []), activeFileName] : null),
    [activeFileName, activeSpaceLabel],
  );
  usePageBreadcrumb(breadcrumbTrail);
  // In a shared workspace the toolbar names who saved the file last when it
  // was someone else (02g: "Saved by Sara M. · 14:32").
  const lastSave = useLastSave(activeTab?.id ?? null, activeLocation?.space.kind === "shared");

  const filteredDatabases = useMemo(() => {
    const databases = databasesQuery.data?.databases ?? [];
    if (!deferredDatabaseSearch) return databases;
    const query = deferredDatabaseSearch.toLowerCase();
    return databases.filter((db) => db.name.toLowerCase().includes(query));
  }, [databasesQuery.data?.databases, deferredDatabaseSearch]);

  const saveStateMutation = useMutation({
    mutationFn: (state: {
      open_tabs: string[];
      pinned_tabs: string[];
      active_tab: string | null;
      sidebar_collapsed: boolean;
      assistant_collapsed: boolean;
      last_database: string | null;
      last_schema: string | null;
      last_role: string | null;
    }) => api.put<{ success: boolean }>("/workspaces/state", state),
  });

  // Every group's tabs reopen next time, the focused group's first.
  const allOpenTabsKey = [
    ...new Set(groups.state.order.flatMap((id) => groups.state.slices[id]?.openTabIds ?? [])),
  ].join("\u0000");
  useEffect(() => {
    if (!workspaceTreeQuery.data || !queryContextQuery.data) return;
    const allOpenTabs = [...new Set([...openTabIds, ...(allOpenTabsKey ? allOpenTabsKey.split("\u0000") : [])])];
    if (stateSaveTimerRef.current) {
      window.clearTimeout(stateSaveTimerRef.current);
    }
    stateSaveTimerRef.current = window.setTimeout(() => {
      void saveStateMutation.mutateAsync({
        open_tabs: allOpenTabs,
        pinned_tabs: allOpenTabs.filter((id) => pinnedTabIds.has(id)),
        active_tab: activeTabId,
        sidebar_collapsed: secondaryCollapsed,
        assistant_collapsed: collapsedToPersist(),
        last_database: activeTab?.database ?? null,
        last_schema: activeTab?.schema ?? null,
        last_role: sessionRole || null,
      });
    }, 300);
    return () => {
      if (stateSaveTimerRef.current) {
        window.clearTimeout(stateSaveTimerRef.current);
      }
    };
  }, [
    activeTab?.database,
    activeTab?.schema,
    activeTabId,
    allOpenTabsKey,
    assistantOpen,
    collapsedToPersist,
    openTabIds,
    pinnedTabIds,
    queryContextQuery.data,
    secondaryCollapsed,
    sessionRole,
    workspaceTreeQuery.data,
  ]);

  async function openTab(id: string) {
    const entry = workspaceTreeQuery.data?.entries.find((item) => item.id === id);
    if (entry && isNotebookName(entry.name)) {
      // A notebook loads its own document; the SQL editor state stays empty
      // so the worksheet autosave never writes to the notebook file.
      setTabs((prev) => ({
        ...prev,
        [id]: {
          ...(prev[id] ?? { database: "", schema: "default", role: sessionRole }),
          id,
          title: entry.name,
          content: "",
          savedContent: "",
          loaded: true,
        } as WorkspaceTabState,
      }));
      return;
    }
    const file = await api.get<WorkspaceFileResponse>(
      `/workspaces/files/${id}`,
    );
    conflictedFilesRef.current.delete(id);
    const context = queryContextQuery.data;
    const defaults = workspaceTreeQuery.data?.defaults;
    editorContentRef.current = file.content;
    setTabs((prev) => ({
      ...prev,
      [id]: {
        id,
        title: file.entry.name,
        content: file.content,
        savedContent: file.content,
        database:
          prev[id]?.database ??
          defaults?.database ??
          context?.defaults.database ??
          context?.databases[0] ??
          "",
        schema:
          prev[id]?.schema ??
          defaults?.schema ??
          context?.defaults.schema ??
          "default",
        role: sessionRole,
        loaded: true,
        readOnly: file.space?.permission === "view",
      },
    }));
  }

  async function saveFile(
    id: string,
    content: string,
    database: string,
    schema: string,
    role: string,
    /** "astro" when the person accepted an Astro suggestion (02g history). */
    source: "person" | "astro" = "person",
  ) {
    if (tabs[id]?.readOnly) return false;
    if (conflictedFilesRef.current.has(id)) {
      toast.error(
        "Copy your local SQL edits, then reload this file before saving.",
      );
      return false;
    }
    const response = await api.put<WorkspaceFileResponse>(
      `/workspaces/files/${id}`,
      {
        content,
        database,
        schema,
        role,
        ...(source === "astro" ? { source } : {}),
      },
    );
    setTabs((prev) => ({
      ...prev,
      [id]: {
        ...prev[id],
        title: response.entry.name,
        savedContent: content,
      },
    }));
    await queryClient.invalidateQueries({ queryKey: ["workspace-tree"] });
    return true;
  }


  function entriesIn(space: WorkspaceSpace): WorkspaceEntry[] {
    if (space.kind === "personal") return workspaceTreeQuery.data?.entries ?? [];
    return (
      queryClient.getQueryData<WorkspaceTreeResponse>(["workspace-space-tree", space.id])
        ?.entries ?? []
    );
  }

  /** The workspace and tree entry behind an open file, from the trees already loaded. */
  function locateEntry(id: string): { space: WorkspaceSpace; entry: WorkspaceEntry } | null {
    const shared =
      queryClient
        .getQueryData<{ spaces?: WorkspaceSpace[] }>(["workspace-spaces"])
        ?.spaces?.filter((space) => space.kind === "shared") ?? [];
    for (const space of [personalSpace, ...shared]) {
      const entry = entriesIn(space).find((item) => item.id === id);
      if (entry) return { space, entry };
    }
    return null;
  }

  function refreshSpace(space: WorkspaceSpace) {
    return queryClient.invalidateQueries({
      queryKey:
        space.kind === "personal" ? ["workspace-tree"] : ["workspace-space-tree", space.id],
    });
  }

  /**
   * Save as task: a new SQL file beside this one holding a CREATE TASK draft
   * with this file's statements as its body. Running that statement creates
   * the task; it then runs as the role that created it.
   */
  async function saveAsTask(id: string) {
    const tab = tabs[id];
    const located = locateEntry(id);
    if (!tab) return;
    const space = located?.space ?? personalSpace;
    const parentPath = located?.entry.parent_path ?? "";
    const base = tab.title.replace(/\.sql$/i, "");
    const taskName = base.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "new_task";
    const body = tab.content.trim().replace(/;\s*$/, "");
    const content = `-- Creates the task ${taskName} from ${tab.title}. Run this statement to save it.\n-- Add a SCHEDULE to run it on its own; without one it runs with EXECUTE TASK.\nCREATE TASK ${taskName}\nAS BEGIN\n${body};\nEND;\n`;
    try {
      const response = await api.post<WorkspaceFileResponse>("/workspaces/files", {
        name: freeName(entriesIn(space), parentPath, `${base}_task`, ".sql"),
        parent_path: parentPath,
        content,
        space: space.id,
      });
      await refreshSpace(space);
      setOpenTabIds((prev) => [...new Set([...prev, response.entry.id])]);
      setActiveTabId(response.entry.id);
      toast.success(`Created ${response.entry.name}. Run it to save the task.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The task file could not be created.");
    }
  }

  /** Opens a saved version beside the one before it, read-only, in the file's tab. */
  async function showPastVersion(entry: WorkspaceEntry, version: FileVersion, versions: FileVersion[]) {
    try {
      openEntry(entry);
      setPastVersion(await loadPastVersion(entry.id, entry.name, version, versions));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That version could not be opened.");
    }
  }

  /** Restore saves the past version's text as the file's newest version. */
  async function restorePastVersion(past: PastVersion) {
    setRestoringVersion(true);
    try {
      await api.put<WorkspaceFileResponse>(`/workspaces/files/${encodeURIComponent(past.entryId)}`, {
        content: past.content,
      });
      setTabs((prev) =>
        prev[past.entryId]
          ? { ...prev, [past.entryId]: { ...prev[past.entryId], content: past.content, savedContent: past.content } }
          : prev,
      );
      if (activeTabId === past.entryId) editorContentRef.current = past.content;
      await queryClient.invalidateQueries({ queryKey: ["workspaces", "file-versions", past.entryId] });
      setPastVersion(null);
      toast.success(`Restored version ${past.version} of ${past.fileName}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The version could not be restored.");
    } finally {
      setRestoringVersion(false);
    }
  }

  /** Stores picked files in the folder last selected in the tree. */
  async function uploadToPlace(place: Place, files: File[]) {
    try {
      const stored = await uploadFiles(place.space.id, place.parentPath, files);
      await refreshSpace(place.space);
      toast.success(stored.length === 1 ? `Uploaded ${stored[0].name}` : `Uploaded ${stored.length} files`);
    } catch (error) {
      await refreshSpace(place.space);
      toast.error(error instanceof Error ? error.message : "The files could not be uploaded.");
    }
  }

  async function createNewFile(place: Place = explorer.place) {
    const fileName = freeName(entriesIn(place.space), place.parentPath, "Untitled", ".sql");
    try {
      const response = await api.post<WorkspaceFileResponse>(
        "/workspaces/files",
        {
          name: fileName,
          parent_path: place.parentPath,
          content: "",
          space: place.space.id,
        },
      );
      await refreshSpace(place.space);
      startTransition(() => {
        setOpenTabIds((prev) => [...new Set([...prev, response.entry.id])]);
        setActiveTabId(response.entry.id);
        setTabs((prev) => ({
          ...prev,
          [response.entry.id]: {
            id: response.entry.id,
            title: response.entry.name,
            content: "",
            savedContent: "",
            database:
              activeTab?.database ??
              queryContextQuery.data?.defaults.database ??
              queryContextQuery.data?.databases[0] ??
              "",
            schema:
              activeTab?.schema ??
              queryContextQuery.data?.defaults.schema ??
              "default",
            role: sessionRole,
            loaded: true,
          },
        }));
      });
    } catch (error) {
      // Surface the backend's classified reason (e.g. storage unavailable)
      // instead of swallowing it — see NOVA-137.
      toast.error(
        error instanceof Error ? error.message : "Failed to create file.",
      );
    }
  }

  async function createNewNotebook(place: Place = explorer.place) {
    const name = nextNotebookName(
      entriesIn(place.space)
        .filter((entry) => entry.parent_path === place.parentPath)
        .map((entry) => entry.name),
    );
    try {
      const response = await notebookApi.create(
        name,
        place.parentPath,
        undefined,
        place.space.id,
      );
      await refreshSpace(place.space);
      startTransition(() => {
        setOpenTabIds((prev) => [...new Set([...prev, response.entry.id])]);
        setActiveTabId(response.entry.id);
        setTabs((prev) => ({
          ...prev,
          [response.entry.id]: {
            id: response.entry.id,
            title: response.entry.name,
            content: "",
            savedContent: "",
            database: activeTab?.database ?? "",
            schema: activeTab?.schema ?? "default",
            role: sessionRole,
            loaded: true,
          },
        }));
      });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "The notebook could not be created",
      );
    }
  }

  /** Tabs of files that were deleted (with a folder or a workspace) close. */
  function closeDeletedTabs(entryIds: string[]) {
    const gone = new Set(entryIds);
    setLastExecutionByTab((previous) => {
      const next = { ...previous };
      for (const id of entryIds) delete next[id];
      return next;
    });
    // A deleted file leaves every group; each group then shows its next tab.
    groupsUpdateAll("activeTabId", (id, owner) =>
      id && gone.has(id)
        ? (groups.state.slices[owner]?.openTabIds.find((tabId) => !gone.has(tabId)) ?? null)
        : id,
    );
    groupsUpdateAll("openTabIds", (ids) => (ids.some((id) => gone.has(id)) ? ids.filter((id) => !gone.has(id)) : ids));
  }

  async function renameTabFile(
    tabId: string,
    newName: string,
  ): Promise<boolean> {
    const trimmed = newName.trim();
    if (!trimmed) return false;
    const tab = tabs[tabId];
    if (!tab) return false;
    if (trimmed === tab.title) return true;
    // Check uniqueness among open tabs
    const existingNames = Object.entries(tabs)
      .filter(([id]) => id !== tabId)
      .map(([, t]) => t.title.toLowerCase());
    if (existingNames.includes(trimmed.toLowerCase())) {
      toast.error(`A file named "${trimmed}" already exists.`);
      return false;
    }
    try {
      const response = await api.post<{ entry: WorkspaceEntry }>(
        "/workspaces/rename",
        { id: tabId, name: trimmed },
      );
      setTabs((prev) =>
        prev[tabId]
          ? { ...prev, [tabId]: { ...prev[tabId], title: response.entry.name } }
          : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ["workspace-tree"] });
      return true;
    } catch {
      toast.error("Failed to rename file.");
      return false;
    }
  }

  function recordQueryFeedback(
    tabId: string,
    executionId: string,
    sql: string,
    results: QueryResponse[],
    elapsed: number,
    correlationId?: string,
  ): WorkspaceExecutionFeedback {
    const feedback = summarizeQueryForAstro(executionId, sql, results, elapsed);
    setLastExecutionByTab((previous) => ({ ...previous, [tabId]: feedback }));
    publishWorkspaceEvent({
      source: "execution",
      type: feedback.eventType,
      executionId,
      correlationId,
      status: feedback.eventType === "query_completed" ? "success" : "failure",
      payload: { ...feedback.eventPayload, documentId: tabId },
    });
    return feedback;
  }

  /**
   * A USE in the run moves the tab to that database, so the selector shows it
   * and the next run starts there instead of failing with "No database
   * selected".
   */
  function followSessionContext(tabId: string, response: QueryResponse[]) {
    const last = [...response]
      .reverse()
      .find(
        (result) => result.success && result.context_database !== undefined,
      );
    if (!last) return;
    const database = last.context_database ?? null;
    const schema = last.context_schema ?? null;
    lastContextRef.current = { database, schema };
    setTabs((previous) => {
      const tab = previous[tabId];
      if (!tab || (tab.database || null) === database) return previous;
      return {
        ...previous,
        [tabId]: {
          ...tab,
          database: database ?? "",
          schema: schema ?? "default",
        },
      };
    });
  }

  /** Runs every statement of the file one after another, stopping at the first failure. */
  /** Runs every statement in the file in order; `from` starts at a later one (Run from here). */
  async function runAll(from = 0) {
    setPhoneRunAllOpen(true);
    if (!activeTab) return;
    const source = editorContentRef.current || activeTab.content;
    const statements = splitSqlStatements(source);
    if (!statements.length) return;
    if (hasTransactionControl(statements)) {
      // A transaction lasts one run: send the whole script together.
      setRunSteps(null);
      await runQuery(false, source);
      return;
    }
    const tabId = activeTab.id;
    let context = {
      database: activeTab.database || null,
      schema: activeTab.schema || null,
    };
    const keepFrom = Math.min(Math.max(0, from), statements.length - 1);
    // Run from here keeps the results of the statements above it.
    const kept = keepFrom > 0 && runSteps && runSteps.length === statements.length ? runSteps.slice(0, keepFrom) : [];
    const keptResults = kept.length ? (queryResults ?? []).slice(0, Math.max(0, ...kept.map((step) => (step.resultIndex ?? -1) + 1))) : [];
    let steps: RunStep[] = statements.map((statement, index) =>
      index < kept.length
        ? kept[index]
        : { ...statementLines(source, statement.start, statement.end), state: "waiting", resultIndex: null, startedAt: null },
    );
    const update = (index: number, patch: Partial<RunStep>) => {
      steps = steps.map((step, at) => (at === index ? { ...step, ...patch } : step));
      setRunSteps(steps);
    };
    setRunSteps(steps);
    setQueryResults(keptResults.length ? keptResults : null);
    setActiveResultIdx(0);
    stopRunAllRef.current = false;
    let produced = keptResults.length;
    const stopRest = (after: number) => {
      steps = steps.map((step, at) => (at > after && step.state === "waiting" ? { ...step, state: "not-run" } : step));
      setRunSteps(steps);
    };
    try {
      for (let index = kept.length; index < statements.length; index++) {
        if (stopRunAllRef.current) {
          stopRest(index - 1);
          break;
        }
        setRunProgress({ current: index + 1, total: statements.length });
        update(index, { state: "running", startedAt: Date.now() });
        const outcome = await runQuery(
          false,
          statements[index].text,
          undefined,
          { tabId, ...context },
          { append: true },
        );
        if (outcome === "success" || outcome === "error") {
          update(index, { state: outcome, resultIndex: produced });
          produced += 1;
        }
        if (outcome !== "success") {
          if (outcome === "error" && onFail === "continue" && !stopRunAllRef.current) continue;
          if (outcome !== "error") update(index, { state: "not-run" });
          stopRest(index);
          break;
        }
        context = lastContextRef.current ?? context;
      }
    } finally {
      setRunProgress(null);
    }
  }

  /** Runs the plan (EXPLAIN) or the cost estimate (EXPLAIN COSTS) of the statement at the cursor. */
  function explainStatement(prefix: "EXPLAIN" | "EXPLAIN COSTS") {
    if (!activeTab) return;
    const statement = getSqlForExecution(editorContentRef.current || activeTab.content)
      .replace(/;\s*$/, "")
      .trim();
    if (!statement) return;
    void runQuery(false, /^(explain|desc|describe)\b/i.test(statement) ? statement : `${prefix} ${statement}`);
  }

  async function runQuery(
    confirmDestructive = false,
    sqlOverride?: string,
    correlationId?: string,
    snapshot?: {
      tabId: string;
      database: string | null;
      schema: string | null;
    },
    options: { append?: boolean } = {},
  ): Promise<
    "success" | "error" | "cancelled" | "pending-confirmation" | undefined
  > {
    const append = options.append ?? false;
    const showResults = (results: QueryResponse[]) => {
      setLastRunAt(Date.now());
      if (!append) {
        setQueryResults(results);
        return;
      }
      setQueryResults((previous) => {
        const next = [...(previous ?? []), ...results];
        setActiveResultIdx(next.length - 1);
        return next;
      });
    };
    if (!activeTab) return;
    const sql =
      sqlOverride?.trim() ||
      getSqlForExecution(editorContentRef.current || activeTab.content);
    if (!sql) return;
    const requestSnapshot = snapshotQuery({
      sql,
      correlationId,
      ...(snapshot ?? {
        tabId: activeTab.id,
        database: activeTab.database || null,
        schema: activeTab.schema || null,
      }),
    });
    const executionId = crypto.randomUUID();
    currentExecutionIdRef.current = executionId;
    publishWorkspaceEvent({
      source: "execution",
      type: "query_started",
      executionId,
      correlationId,
      payload: { documentId: activeTab.id },
    });
    setRunning(true);
    lastContextRef.current = null;
    if (!append) {
      setQueryResults(null);
      setActiveResultIdx(0);
      setRunSteps(null);
    }
    setElapsedMs(0);
    const controller = new AbortController();
    abortRef.current = controller;
    const startTime = Date.now();
    timerRef.current = setInterval(
      () => setElapsedMs(Date.now() - startTime),
      100,
    );
    try {
      const response = await api.post<QueryResponse[]>(
        "/query/execute",
        {
          sql,
          database: requestSnapshot.database,
          schema: requestSnapshot.schema,
          max_rows: maxRowsFor(rowLimit),
          file_id: requestSnapshot.tabId,
          confirm_destructive: confirmDestructive,
          // Another group's role (02s): the server runs this request as it.
          ...(groupRole && groupRole !== sessionRole ? { group_role: groupRole } : {}),
        },
        controller.signal,
      );
      if (response.some((result) => result.needs_confirmation)) {
        if (activeTabIdRef.current === requestSnapshot.tabId) {
          setPendingDestructiveSql(requestSnapshot);
        } else {
          toast.error(
            "The active SQL file changed. Run the query again from that file.",
          );
        }
        return "pending-confirmation";
      }
      if (activeTabIdRef.current === requestSnapshot.tabId)
        showResults(response);
      followSessionContext(requestSnapshot.tabId, response);
      // A USE ROLE switched the whole session: show the new role everywhere,
      // and drop listings cached under the old one.
      const roleSwitch = roleSwitchFromResults(response);
      const signedIn = useAuthStore.getState().auth.user;
      if (roleSwitch && signedIn)
        useAuthStore.getState().auth.setUser({ ...signedIn, ...roleSwitch });
      const feedback = recordQueryFeedback(
        activeTab.id,
        executionId,
        sql,
        response,
        Date.now() - startTime,
        correlationId,
      );
      void queryClient.invalidateQueries({ queryKey: ["query-history"] });
      if (activeTab.content !== activeTab.savedContent) {
        try {
          await saveFile(
            activeTab.id,
            activeTab.content,
            activeTab.database,
            activeTab.schema,
            sessionRole,
          );
        } catch {
          toast.error("The query ran, but the SQL file could not be saved.");
        }
      }
      return feedback.execution.status === "success" ? "success" : "error";
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        showResults([
          {
            success: false,
            columns: [],
            rows: [],
            row_count: 0,
            affected_rows: 0,
            elapsed_ms: Date.now() - startTime,
            original_sql: sql,
            executed_sql: "",
            warnings: [
              `Query cancelled after ${((Date.now() - startTime) / 1000).toFixed(1)}s`,
            ],
            destructive: false,
            needs_confirmation: false,
          },
        ]);
        setLastExecutionByTab((previous) => {
          const next = { ...previous };
          delete next[activeTab.id];
          return next;
        });
        publishWorkspaceEvent({
          source: "execution",
          type: "query_cancelled",
          executionId,
          correlationId,
          payload: { documentId: activeTab.id },
        });
        return "cancelled";
      } else {
        // A refused statement still returns its results: show why it was refused.
        const failedResults: QueryResponse[] = refusedQueryResults(error) ?? [
          {
            success: false,
            columns: [],
            rows: [],
            row_count: 0,
            affected_rows: 0,
            elapsed_ms: 0,
            original_sql: sql,
            executed_sql: "",
            warnings: [error instanceof Error ? error.message : "Query failed"],
            destructive: false,
            needs_confirmation: false,
          },
        ];
        showResults(failedResults);
        recordQueryFeedback(
          activeTab.id,
          executionId,
          sql,
          failedResults,
          Date.now() - startTime,
          correlationId,
        );
        return "error";
      }
      void queryClient.invalidateQueries({ queryKey: ["query-history"] });
    } finally {
      if (timerRef.current) clearInterval(timerRef.current);
      abortRef.current = null;
      currentExecutionIdRef.current = null;
      setRunning(false);
    }
  }

  /**
   * Locates the statement referenced by a Home deep link inside the freshly
   * loaded worksheet and selects it, so the editor scrolls to and highlights
   * the query instead of dropping the cursor at line 1. Matching tolerates the
   * whitespace differences between the audited SQL and the saved file.
   */
  function revealSqlSelection(content: string, sql: string) {
    const editor = activeSqlEditorInstance;
    const model = editor?.getModel();
    if (!editor || !model) return;
    const needle = sql.trim();
    if (!needle) return;

    const haystack = content;
    let matchIndex = haystack.indexOf(needle);
    let matchLength = needle.length;

    if (matchIndex === -1) {
      // Whitespace-tolerant fallback: walk the source once, emitting the same
      // single-space collapse the needle uses, while remembering where each
      // emitted character came from. The first original index whose collapsed
      // stream matches the needle marks the selection start.
      const collapsedNeedle = needle.replace(/\s+/g, " ");
      const positions: number[] = [];
      let collapsedHaystack = "";
      for (let i = 0; i < haystack.length; i += 1) {
        const char = haystack[i];
        if (/\s/.test(char)) {
          if (collapsedHaystack.endsWith(" ")) continue;
          collapsedHaystack += " ";
        } else {
          collapsedHaystack += char;
        }
        positions.push(i);
      }
      const collapsedIndex = collapsedHaystack.indexOf(collapsedNeedle);
      if (collapsedIndex === -1) return;
      const startIndex = positions[collapsedIndex];
      const endIndex = positions[collapsedIndex + collapsedNeedle.length - 1];
      if (startIndex === undefined || endIndex === undefined) return;
      matchIndex = startIndex;
      matchLength = endIndex - startIndex + 1;
    }

    const start = model.getPositionAt(matchIndex);
    const end = model.getPositionAt(matchIndex + matchLength);
    editor.setSelection({
      startLineNumber: start.lineNumber,
      startColumn: start.column,
      endLineNumber: end.lineNumber,
      endColumn: end.column,
    });
    editor.revealRangeInCenter({
      startLineNumber: start.lineNumber,
      startColumn: start.column,
      endLineNumber: end.lineNumber,
      endColumn: end.column,
    });
    editor.focus();
  }

  /**
   * Attaches the editor's current selection (or the whole document when there
   * is none) to the assistant as a badge. The line range is 1-based inclusive
   * so the rewrite diff can locate it later.
   */
  function attachEditorSelectionToAssistant() {
    if (!activeTab) return;
    const editor = activeSqlEditorInstance;
    const model = editor?.getModel();
    const selection = editor?.getSelection();
    if (!editor || !model || !selection) return;
    const selectedSql = selection.isEmpty()
      ? ""
      : model.getValueInRange(selection);
    const rawSql = selectedSql || editor.getValue();
    const sql = rawSql.trim();
    if (!sql) {
      toast.error("Select a query to attach first");
      return;
    }
    const leading = rawSql.indexOf(sql);
    const startLine =
      (selection.isEmpty() ? 1 : selection.startLineNumber) +
      (rawSql.slice(0, leading).match(/\n/g)?.length ?? 0);
    const endLine = startLine + (sql.match(/\n/g)?.length ?? 0);
    attachQuery({
      sql,
      tabId: activeTab.id,
      fileName: activeTab.title,
      database: activeTab.database || null,
      schema: activeTab.schema || null,
      role: sessionRole || null,
      startLine,
      endLine,
    });
    // 02x: the chip in Astro's focused composer is the confirmation.
    if (!assistantOpen) toggleAssistant();
  }

  /** P6: a long-press selection on the phone's code acts through the editor's own actions. */
  function phoneLineAction(action: LineAction, [start, end]: LineRange) {
    const text = (editorContentRef.current || activeTab?.content || "").split("\n").slice(start - 1, end).join("\n");
    if (action === "copy") {
      void navigator.clipboard?.writeText(text).then(
        () => toast.success(start === end ? `Copied line ${start}` : `Copied lines ${start}–${end}`),
        () => toast.error("Could not copy the lines"),
      );
      return;
    }
    if (action === "run") {
      void runQuery(false, text);
      return;
    }
    const editor = activeSqlEditorInstance;
    const model = editor?.getModel();
    if (!editor || !model) return;
    editor.setSelection({ startLineNumber: start, startColumn: 1, endLineNumber: end, endColumn: model.getLineMaxColumn(end) });
    if (action === "ask") attachEditorSelectionToAssistant();
    else void editor.getAction(action === "comment" ? "editor.action.commentLine" : "editor.action.formatSelection")?.run();
    // Leave no selection behind, so Run keeps running the statement at the cursor.
    editor.setPosition({ lineNumber: start, column: 1 });
  }

  function askAboutWorkspaceQuery(prompt: string, sourceSql?: string) {
    if (!activeTab) return;
    const sql =
      sourceSql ??
      getSqlForExecution(editorContentRef.current || activeTab.content);
    const safeSql = safeAstroSql(sql);
    if (!safeSql) {
      void askFromWorkspace(prompt);
      return;
    }
    const content = activeTab.content;
    const model = activeSqlEditorInstance?.getModel();
    const liveSelection = activeSqlEditorInstance?.getSelection();
    const selection =
      liveSelection && !liveSelection.isEmpty()
        ? liveSelection
        : activeSqlSelection && !activeSqlSelection.isEmpty()
          ? activeSqlSelection
          : null;
    const selectedSql =
      selection && model ? model.getValueInRange(selection) : "";
    const selectedLine =
      selectedSql.trim() === safeSql && selection
        ? selection.startLineNumber +
          (selectedSql.slice(0, selectedSql.indexOf(safeSql)).match(/\n/g)
            ?.length ?? 0)
        : null;
    const index = content.indexOf(safeSql);
    const uniqueLine =
      index >= 0 && content.indexOf(safeSql, index + 1) === -1
        ? content.slice(0, index).split("\n").length
        : null;
    const startLine = selectedLine ?? uniqueLine;
    if (startLine === null) {
      void askFromWorkspace(prompt);
      return;
    }
    const endLine = startLine + safeSql.split("\n").length - 1;
    void askFromWorkspace(prompt, {
      sql: safeSql,
      tabId: activeTab.id,
      fileName: activeTab.title,
      database: activeTab.database || null,
      schema: activeTab.schema || null,
      role: sessionRole || null,
      startLine,
      endLine,
    });
  }

  async function approveProposedRewrite(runAfter = false, only?: number[]) {
    const proposal = proposedRewrite;
    if (!proposal) return;
    // Accepting some changes of the suggestion (02b) applies only those.
    const rewrite = only ? { ...proposal, hunks: proposal.hunks.filter((_, index) => only.includes(index)) } : proposal;
    const tab = tabs[rewrite.tabId];
    if (!tab) {
      setProposedRewrite(null);
      return;
    }
    const nextContent = applyCurrentRewrite(tab.content, rewrite);
    if (nextContent === null) {
      setProposedRewrite(null);
      toast.error(
        "The SQL changed after Astro proposed this rewrite. Request a new fix.",
      );
      return;
    }
    editorContentRef.current = nextContent;
    setTabs((prev) => ({
      ...prev,
      [rewrite.tabId]: { ...prev[rewrite.tabId], content: nextContent },
    }));
    setProposedRewrite(null);
    let saved = false;
    try {
      saved = await saveFile(
        rewrite.tabId,
        nextContent,
        tab.database,
        tab.schema,
        sessionRole,
        "astro",
      );
    } catch {
      toast.error(
        "The rewrite is in the editor, but the file could not be saved.",
      );
    }
    publishWorkspaceEvent({
      source: "assistant",
      type: "editor_patch_applied",
      artifactId: rewrite.sourceMessageId,
      correlationId: rewrite.sourceMessageId,
      status: "success",
      payload: { documentId: rewrite.tabId, persisted: saved },
    });
    if (saved)
      toast.success(
        runAfter ? "Rewrite applied. Running query…" : "Rewrite applied",
      );
    if (runAfter) {
      const outcome = await runQuery(
        false,
        rewrite.sql,
        rewrite.sourceMessageId,
      );
      if (
        outcome === "error" ||
        (outcome === "success" && !isAstroSuggestion(rewrite.sourceMessageId))
      ) {
        await askFromWorkspace(
          "Review the execution after the SQL rewrite. Report a verified fix only if the new query succeeded; if it failed, use the latest error to continue the repair.",
        );
      }
    }
  }

  function denyProposedRewrite() {
    if (proposedRewrite)
      publishWorkspaceEvent({
        source: "user",
        type: "editor_patch_rejected",
        artifactId: proposedRewrite.sourceMessageId,
        correlationId: proposedRewrite.sourceMessageId,
        payload: { documentId: proposedRewrite.tabId },
      });
    setProposedRewrite(null);
  }

  // 02b: the pending change of the file in view also shows in Astro's panel
  // as a card; its Accept and Reject are the review bar's Accept all and Reject all.
  const rewriteActionsRef = useRef({ accept: () => {}, reject: () => {} });
  rewriteActionsRef.current = {
    accept: () => void approveProposedRewrite(false),
    reject: denyProposedRewrite,
  };
  const changeInView = proposedRewrite && activeTab && proposedRewrite.tabId === activeTab.id ? proposedRewrite : null;
  const changeFileName = changeInView ? activeTab?.title ?? "" : "";
  useEffect(() => {
    if (!changeInView) {
      setFileChange(null);
      return;
    }
    const lines = reviewLines(changeInView);
    setFileChange({
      fileName: changeFileName,
      added: lines.filter((line) => line.kind === "added").length,
      removed: lines.filter((line) => line.kind === "removed").length,
      onAccept: () => rewriteActionsRef.current.accept(),
      onReject: () => rewriteActionsRef.current.reject(),
    });
  }, [changeInView, changeFileName, setFileChange]);
  useEffect(() => () => setFileChange(null), [setFileChange]);

  async function flushTabSave(tabId: string | null) {
    if (!tabId) return;
    if (conflictedFilesRef.current.has(tabId)) return;
    const tab = tabs[tabId];
    if (!tab || !tab.loaded || tab.content === tab.savedContent) return;
    await saveFile(tab.id, tab.content, tab.database, tab.schema, sessionRole);
  }

  async function exportToExcel() {
    if (!queryResults?.length) return;
    const baseName =
      activeTab?.title?.replace(/\.sql$/i, "") ?? "Query Results";
    const results = queryResults.filter((qr) => qr.columns.length);
    const names = safeSheetNames(
      results.map((qr) =>
        queryResults.length === 1 ? baseName : `Result ${queryResults.indexOf(qr) + 1}`,
      ),
    );
    const blob = await xlsxBlob(
      results.map((qr, index) => ({
        name: names[index],
        rows: [
          qr.columns,
          ...qr.rows.map((row) =>
            row.map((value) =>
              value !== null && typeof value === "object" ? JSON.stringify(value) : (value as XlsxCell),
            ),
          ),
        ],
      })),
    );
    const timestamp = new Date()
      .toISOString()
      .slice(0, 19)
      .replace(/[:T]/g, "-");
    saveBlob(blob, `${baseName}_${timestamp}.xlsx`);
  }

  function activateTab(nextTabId: string) {
    void flushTabSave(activeTabId);
    setActiveTabId(nextTabId);
  }

  /** Files open in a group other than the focused one. */
  function openInOtherGroups(): Set<string> {
    return new Set(
      groups.state.order
        .filter((id) => id !== group)
        .flatMap((id) => groups.state.slices[id]?.openTabIds ?? []),
    );
  }

  /** A tab state for a file from the tree, until its content loads. */
  function placeholderTab(entry: WorkspaceEntry): WorkspaceTabState {
    return {
      id: entry.id,
      title: entry.name,
      content: "",
      savedContent: "",
      database:
        activeTab?.database ??
        queryContextQuery.data?.defaults.database ??
        queryContextQuery.data?.databases[0] ??
        "",
      schema: activeTab?.schema ?? queryContextQuery.data?.defaults.schema ?? "default",
      role: sessionRole,
      loaded: false,
    };
  }

  /**
   * Opens a file in a new group beside (row) or under (column) the focused one,
   * or in the other group when there are two (02m Open to the side, 02s–02v).
   */
  function openInGroupBeside(fileId: string, direction: GroupDirection = "row", options: { before?: boolean; move?: boolean } = {}) {
    if (!fileId || medium || compact) return;
    void flushTabSave(activeTabId);
    if (options.move) {
      // The tab leaves this group; a group left empty closes.
      const rest = openTabIds.filter((id) => id !== fileId);
      if (!rest.length && groupOrder.length > 1) groups.close(group);
      else {
        setOpenTabIds(rest);
        if (activeTabId === fileId) setActiveTabId(rest[Math.max(0, openTabIds.indexOf(fileId) - 1)] ?? rest[0] ?? null);
      }
      if (!rest.length && groupOrder.length === 1) return;
    }
    const other = groupOrder.find((id) => id !== group);
    if (other) {
      const slice = groups.state.slices[other];
      groups.patch(other, {
        openTabIds: slice.openTabIds.includes(fileId) ? slice.openTabIds : [...slice.openTabIds, fileId],
        activeTabId: fileId,
      });
      groups.focus(other);
      return;
    }
    groups.split(direction, newGroupSlice({ openTabIds: [fileId], activeTabId: fileId }), options.before);
  }

  /** The other group's tabs join the focused group, and the other group closes. */
  function joinGroups() {
    const other = groupOrder.find((id) => id !== group);
    if (!other) return;
    const theirs = groups.state.slices[other]?.openTabIds ?? [];
    setOpenTabIds((prev) => [...new Set([...prev, ...theirs])]);
    groups.close(other);
  }

  /** Closes a group and its tabs there; files open elsewhere stay open. */
  function closeGroup(id: string = group) {
    if (groupOrder.length < 2) return;
    const closing = groups.state.slices[id]?.openTabIds ?? [];
    for (const tabId of closing) void flushTabSave(tabId);
    const kept = new Set(groupOrder.filter((other) => other !== id).flatMap((other) => groups.state.slices[other]?.openTabIds ?? []));
    setTabs((prev) => {
      const next = { ...prev };
      for (const tabId of closing) if (!kept.has(tabId)) delete next[tabId];
      return next;
    });
    groups.close(id);
  }

  /** Opens a file from the tree in the other group (02m). */
  function openEntryToSide(entry: WorkspaceEntry) {
    if (entry.entry_type !== "file" || !isEditableName(entry.name)) return;
    setTabs((prev) => (prev[entry.id] ? prev : { ...prev, [entry.id]: placeholderTab(entry) }));
    openInGroupBeside(entry.id, "row");
  }

  function openEntry(entry: WorkspaceEntry) {
    if (entry.entry_type !== "file") return;
    if (!isEditableName(entry.name)) {
      toast.message(`${entry.name} is a data file`, {
        description:
          "Read it from a notebook in the same folder, for example with read_csv or read_parquet",
      });
      return;
    }
    if (filePanelOverlay) setOverlayPanelOpen(false);
    setOpenTabIds((prev) => [...new Set([...prev, entry.id])]);
    activateTab(entry.id);
    setTabs((prev) => ({
      ...prev,
      [entry.id]:
        prev[entry.id] ??
        ({
          id: entry.id,
          title: entry.name,
          content: "",
          savedContent: "",
          database:
            activeTab?.database ??
            queryContextQuery.data?.defaults.database ??
            queryContextQuery.data?.databases[0] ??
            "",
          schema:
            activeTab?.schema ??
            queryContextQuery.data?.defaults.schema ??
            "default",
          role: sessionRole,
          loaded: false,
        } satisfies WorkspaceTabState),
    }));
  }

  /** Closes several tabs at once (the tab menu's Close other / to the right / saved / all). */
  function closeTabs(ids: string[]) {
    if (!ids.length) return;
    const closing = new Set(ids);
    for (const id of ids) void flushTabSave(id);
    setOpenTabIds((prev) => prev.filter((tabId) => !closing.has(tabId)));
    // A file still open in the other group keeps its contents.
    const elsewhere = openInOtherGroups();
    setTabs((prev) => {
      const next = { ...prev };
      for (const id of ids) if (!elsewhere.has(id)) delete next[id];
      return next;
    });
    if (activeTabId && closing.has(activeTabId)) {
      setActiveTabId(openTabIds.find((tabId) => !closing.has(tabId)) ?? null);
    }
  }

  /** Saves a copy beside a file ("name-2.sql") in the same workspace and opens it. */
  async function duplicateFile(id: string) {
    try {
      const file = await api.get<WorkspaceFileResponse>(`/workspaces/files/${id}`);
      const space = file.space ?? personalSpace;
      const dot = file.entry.name.lastIndexOf(".");
      const base = dot > 0 ? file.entry.name.slice(0, dot) : file.entry.name;
      const extension = dot > 0 ? file.entry.name.slice(dot) : "";
      const content = tabs[id]?.content ?? file.content;
      const response = await api.post<WorkspaceFileResponse>("/workspaces/files", {
        name: freeName(entriesIn(space), file.entry.parent_path, base, extension),
        parent_path: file.entry.parent_path,
        content,
        space: space.id,
      });
      await refreshSpace(space);
      setOpenTabIds((prev) => [...new Set([...prev, response.entry.id])]);
      setActiveTabId(response.entry.id);
      toast.success(`Saved a copy as ${response.entry.name}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The file could not be copied.");
    }
  }

  /** Other workspaces the person can edit, for the tab menu's "Move to workspace". */
  function moveTargetsFor(id: string): { id: string; name: string }[] {
    const from = locateEntry(id)?.space;
    if (!from || !canEditSpace(from)) return [];
    const shared =
      queryClient.getQueryData<{ spaces?: WorkspaceSpace[] }>(["workspace-spaces"])?.spaces?.filter(
        (space) => space.kind === "shared" && canEditSpace(space),
      ) ?? [];
    return [personalSpace, ...shared]
      .filter((space) => space.id !== from.id)
      .map((space) => ({ id: space.id, name: space.kind === "personal" ? "My workspace" : space.name }));
  }

  /** Moves a saved file to another workspace; the tab follows the file. */
  async function moveFileToSpace(id: string, spaceId: string) {
    const tab = tabs[id];
    const from = locateEntry(id)?.space;
    if (tab && tab.content !== tab.savedContent) {
      toast.error("Save the file before you move it");
      return;
    }
    try {
      const { entry, space } = await workspaceApi.moveToSpace(id, spaceId);
      if (from) await refreshSpace(from);
      await refreshSpace(space);
      const wasPinned = pinnedTabIds.has(id);
      groupsUpdateAll("openTabIds", (prev) => (prev.includes(id) ? prev.map((tabId) => (tabId === id ? entry.id : tabId)) : prev));
      setTabs((prev) => {
        const { [id]: moved, ...rest } = prev;
        return moved ? { ...rest, [entry.id]: { ...moved, id: entry.id } } : rest;
      });
      groupsUpdateAll("activeTabId", (prev) => (prev === id ? entry.id : prev));
      if (wasPinned)
        setPinnedTabIds((prev) => new Set([...prev].map((tabId) => (tabId === id ? entry.id : tabId))));
      toast.success(`Moved ${entry.name} to ${space.kind === "personal" ? "My workspace" : space.name}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The file could not be moved.");
    }
  }

  /** Opens the workspace panel and scrolls the file's row into view. */
  function revealFile(id: string) {
    activateTab(id);
    if (filePanelOverlay) setOverlayPanelOpen(true);
    else setSecondaryCollapsed(false);
    setFilesCollapsed(false);
    window.setTimeout(() => {
      document
        .querySelector(`[data-entry-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }, 50);
  }

  function copyFileLink(id: string) {
    const url = new URL(window.location.href);
    url.search = "";
    url.searchParams.set("file", id);
    void navigator.clipboard.writeText(url.toString());
    toast.success("Link copied");
  }

  function downloadSql(title: string, content: string) {
    const blob = new Blob([content], { type: "text/sql" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = title.endsWith(".sql") ? title : `${title}.sql`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function closeTab(id: string) {
    void flushTabSave(id);
    setOpenTabIds((prev) => prev.filter((tabId) => tabId !== id));
    if (!openInOtherGroups().has(id))
      setTabs((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    if (activeTabId === id) {
      const nextId = openTabIds.find((tabId) => tabId !== id) ?? null;
      setActiveTabId(nextId);
    }
  }

  function reorderTabs(fromId: string, toId: string) {
    if (fromId === toId) return;
    setOpenTabIds((prev) => {
      const fromIndex = prev.indexOf(fromId);
      const toIndex = prev.indexOf(toId);
      if (fromIndex === -1 || toIndex === -1) return prev;
      const next = [...prev];
      next.splice(fromIndex, 1);
      next.splice(toIndex, 0, fromId);
      return next;
    });
  }

  function startResultsResize(event: ReactMouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    restoreHeightRef.current = null;
    dragRef.current = {
      startY: event.clientY,
      startHeight: visibleResultsHeight,
    };
    setIsResizingResults(true);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  }

  const activeDirty = activeTab
    ? activeTab.content !== activeTab.savedContent
    : false;
  // With a search or filter on one result, the count is the rows still shown (02h).
  const narrowed = Boolean(resultView.search.trim() || resultView.filters.size);
  const totalRows =
    narrowed && queryResults?.length === 1 && shownResult
      ? shownResult.rows.length
      : (queryResults?.reduce((sum, r) => sum + r.row_count, 0) ?? 0);
  const totalMs = queryResults?.reduce((sum, r) => sum + r.elapsed_ms, 0) ?? 0;
  const lastRun = activeTab ? lastExecutionByTab[activeTab.id] : undefined;
  const runFailed = lastRun?.execution.status === "error";
  const failedResult =
    activeResult && !activeResult.success ? activeResult : null;
  // The Run all step whose result is shown, and whether to show it mid-run (02y).
  const selectedStep = runSteps?.findIndex((step) => step.resultIndex === activeResultIdx) ?? -1;
  const showStepWhileRunning = Boolean(runSteps && selectedStep >= 0 && activeResult);
  // The running statement's clock: elapsedMs restarts with each statement.
  const startTimeNow =
    (runSteps?.find((step) => step.state === "running")?.startedAt ?? 0) + elapsedMs;
  const problem = failedResult
    ? parseEngineProblem(
        failedResult.error ?? queryErrorMessages(failedResult)[0],
        failedResult.original_sql,
      )
    : null;
  const columnSuggestion = useColumnSuggestion(
    problem,
    failedResult?.original_sql ?? "",
    activeTab?.database ?? "",
    sessionRole,
  );
  const problemMarkerRaw =
    problem && activeTab && failedResult && activeTab.content.includes(failedResult.original_sql.trim())
      ? {
          ...problem,
          title: problem.column_ref
            ? `Unknown column '${problem.column_ref.split(".").pop()}'`
            : problem.table_ref
              ? `Unknown table '${problem.table_ref}'`
              : queryErrorMessages(failedResult)[0],
          detail:
            columnSuggestion.suggestion && columnSuggestion.table
              ? `${columnSuggestion.table.split(".").pop()} has ${columnSuggestion.suggestion}${columnSuggestion.detail ? ` · ${columnSuggestion.detail}` : ""}`
              : null,
        }
      : null;
  const problemMarkerKey = JSON.stringify(problemMarkerRaw);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on content, not identity
  const problemMarker = useMemo(() => problemMarkerRaw, [problemMarkerKey]);
  const replaceWithSuggestion =
    problemMarker && columnSuggestion.suggestion && activeTab
      ? () => {
          const lines = activeTab.content.split("\n");
          const offset = activeTab.content.indexOf(failedResult!.original_sql.trim());
          const before = activeTab.content.slice(0, offset).split("\n").length - 1;
          const index = before + problemMarker.line - 1;
          const text = lines[index] ?? "";
          const ref = problemMarker.column_ref ?? "";
          const at = text.indexOf(ref);
          if (at < 0) return;
          const prefix = ref.includes(".") ? ref.slice(0, ref.lastIndexOf(".") + 1) : "";
          lines[index] = `${text.slice(0, at)}${prefix}${columnSuggestion.suggestion}${text.slice(at + ref.length)}`;
          const content = lines.join("\n");
          editorContentRef.current = content;
          setTabs((prev) => ({ ...prev, [activeTab.id]: { ...prev[activeTab.id], content } }));
        }
      : null;
  // Query history, under the results or (during Run all) as their History tab.
  useEffect(() => {
    if (!runSteps && resultsPane === "history") setResultsPane("results");
  }, [runSteps, resultsPane]);
  const historyList = (
      <QueryHistory
        items={historyQuery.data?.items ?? []}
        loading={historyQuery.isLoading}
        fileName={
          groups.state.order.length > 1 && !medium && !compact
            ? (id) => (id ? (tabs[id]?.title ?? locateEntry(id)?.entry.name ?? null) : null)
            : undefined
        }
        onLoadSql={(sql) => {
          if (!activeTab) return;
          editorContentRef.current = sql;
          setTabs((prev) => ({
            ...prev,
            [activeTab.id]: {
              ...prev[activeTab.id],
              content: sql,
            },
          }));
        }}
        onReRun={(sql) => {
          if (!activeTab) return;
          editorContentRef.current = sql;
          setTabs((prev) => ({
            ...prev,
            [activeTab.id]: {
              ...prev[activeTab.id],
              content: sql,
            },
          }));
          void runQuery(false, sql);
        }}
      />
  );
  const runSummary = runSummaryText(runSteps, queryResults);
  const resultsWhen = resultsWhenText({ running, runProgress, runSteps, elapsedMs, runFailed, activeResult, queryResults, lastRunAt });

  // Medium (frame T3): the file drawer and its scrim cover the top bar too, so
  // they render at the document root beside the 76 px rail.
  const portalOnMedium = (node: React.ReactNode) => (medium ? createPortal(node, document.body) : node);

  const reviewingRewrite = Boolean(proposedRewrite && activeTab && proposedRewrite.tabId === activeTab.id);
  const failedView = failedResult ? (
    <QueryErrorView
      result={failedResult}
      role={sessionRole}
      queryId={failedResult.engine_query_ids?.[0] ?? failedResult.nova_execution_id ?? null}
      problem={problem}
      suggestion={columnSuggestion.suggestion}
      table={columnSuggestion.table}
      onReplace={replaceWithSuggestion}
      onAskFix={() =>
        askAboutWorkspaceQuery(
          "Fix the last failed query. Propose a SQL rewrite for review; verify it only after I apply and run it.",
          failedResult.original_sql,
        )
      }
      context={
        runSteps && selectedStep >= 0
          ? failedStepContext(runSteps, selectedStep, onFail)
          : undefined
      }
      onRunFrom={
        runSteps && selectedStep >= 0 && !running
          ? () => void runAll(selectedStep)
          : undefined
      }
    />
  ) : null;

  // ── Editor groups (02s–02v) ─────────────────────────────────────
  // The focused group's values, as its pane reads them.
  const activeView = {
    group,
    groupRole,
    openTabIds,
    activeTabId,
    lastRunAt,
    resultsCollapsed,
    runMenuHasSelection,
    resultsTab,
    resultsPane,
    cursor,
    runProgress,
    runSteps,
    queryResults,
    activeResultIdx,
    activeResult,
    resultView,
    filterRequest,
    shownResult,
    activeExplainPlan,
    running,
    elapsedMs,
    activeTab,
    viewingPast,
    resultsMaximized,
    visibleResultsHeight,
    activeDirty,
    totalRows,
    totalMs,
    lastRun,
    runFailed,
    failedResult,
    selectedStep,
    showStepWhileRunning,
    startTimeNow,
    problemMarker,
    runSummary,
    resultsWhen,
    reviewingRewrite,
    failedView,
    setEditorGrid: (element: HTMLDivElement | null) => {
      setEditorGrid(element);
      groupHeights.refFor(group)(element);
    },
  };
  type PaneView = typeof activeView;
  const groupOrder = groups.state.order;
  const groupsDirection = groups.state.direction;
  // Two groups need room for both; a tablet or phone shows the focused group only.
  const splitView = groupOrder.length > 1 && !medium && !compact;
  /**
   * The other group's pane, from its own slice. Pressing or focusing anything
   * in it focuses that group first, so its controls act on it.
   */
  // One group runs as the session role again: a group's own role ends with the split.
  const soleGroup = groupOrder.length === 1 ? groupOrder[0] : null;
  const soleGroupRole = soleGroup ? groups.state.slices[soleGroup]?.role : null;
  useEffect(() => {
    if (soleGroup && soleGroupRole) groups.patch(soleGroup, { role: null });
  }, [soleGroup, soleGroupRole, groups.patch]);
  const paneViewFor = (id: string): PaneView => {
    if (id === group) return activeView;
    const g = groups.state.slices[id];
    if (!g) return activeView;
    const tab = g.activeTabId ? (tabs[g.activeTabId] ?? null) : null;
    const result = g.queryResults?.[g.activeResultIdx] ?? null;
    const failed = result && !result.success ? result : null;
    const step = g.runSteps?.findIndex((item) => item.resultIndex === g.activeResultIdx) ?? -1;
    const executed = tab ? lastExecutionByTab[tab.id] : undefined;
    const failedRun = executed?.execution.status === "error";
    const shown = applyView(result, g.resultView);
    const narrowedRows = Boolean(g.resultView.search.trim() || g.resultView.filters.size);
    return {
      ...activeView,
      group: id,
      groupRole: g.role,
      openTabIds: g.openTabIds,
      activeTabId: g.activeTabId,
      lastRunAt: g.lastRunAt,
      resultsCollapsed: g.resultsCollapsed,
      runMenuHasSelection: g.runMenuHasSelection,
      resultsTab: g.resultsTab,
      resultsPane: g.resultsPane,
      cursor: g.cursor,
      runProgress: g.runProgress,
      runSteps: g.runSteps,
      queryResults: g.queryResults,
      activeResultIdx: g.activeResultIdx,
      activeResult: result,
      resultView: g.resultView,
      filterRequest: null,
      shownResult: shown,
      activeExplainPlan: result ? explainPlanFromResult(result) : null,
      running: g.running,
      elapsedMs: g.elapsedMs,
      activeTab: tab,
      viewingPast: Boolean(pastVersion && g.activeTabId === pastVersion.entryId),
      resultsMaximized: groups.refsFor(id).restoreHeight.current !== null,
      visibleResultsHeight: visibleResultsHeightFor(g, groupHeights.heights[id] ?? 0, sideBySideGroups),
      activeDirty: tab ? tab.content !== tab.savedContent : false,
      totalRows:
        narrowedRows && g.queryResults?.length === 1 && shown
          ? shown.rows.length
          : (g.queryResults?.reduce((sum, item) => sum + item.row_count, 0) ?? 0),
      totalMs: g.queryResults?.reduce((sum, item) => sum + item.elapsed_ms, 0) ?? 0,
      lastRun: executed,
      runFailed: failedRun,
      failedResult: failed,
      selectedStep: step,
      showStepWhileRunning: Boolean(g.runSteps && step >= 0 && result),
      startTimeNow: (g.runSteps?.find((item) => item.state === "running")?.startedAt ?? 0) + g.elapsedMs,
      problemMarker: null,
      runSummary: runSummaryText(g.runSteps, g.queryResults),
      resultsWhen: resultsWhenText({ ...g, runFailed: failedRun, activeResult: result }),
      reviewingRewrite: Boolean(proposedRewrite && tab && proposedRewrite.tabId === tab.id),
      failedView: failed ? (
        <QueryErrorView
          result={failed}
          role={sessionRole}
          queryId={failed.engine_query_ids?.[0] ?? failed.nova_execution_id ?? null}
          problem={null}
          suggestion={null}
          table={null}
          onReplace={null}
          onAskFix={() => {}}
        />
      ) : null,
      setEditorGrid: groupHeights.refFor(id),
    };
  };
  // A group whose last tab closed goes away; the other group takes the space.
  useEffect(() => {
    if (groupOrder.length < 2) return;
    const empty = groupOrder.find((id) => !groups.state.slices[id]?.openTabIds.length);
    if (empty) groups.close(empty);
  }, [groupOrder, groups.state.slices, groups.close]);
  // The file tree marks each group's file A or B (02s).
  const groupBadges = new Map<string, string>();
  groupOrder.forEach((id, index) => {
    const tabId = groups.state.slices[id]?.activeTabId;
    if (tabId && !groupBadges.has(tabId)) groupBadges.set(tabId, index === 0 ? "A" : "B");
  });
  const editorGroupCommands: EditorGroupCommands = {
    split: splitView,
    direction: groupsDirection,
    onSplit: (direction, id) => openInGroupBeside(id, direction),
    onMoveToOtherGroup: (id) => openInGroupBeside(id, groupsDirection, { move: true }),
    onJoinGroups: joinGroups,
    onCloseGroup: () => closeGroup(),
  };
  // ⌘\ splits right, ⌘K ⌘\ splits down, ⌃⌘→ moves the tab to the other
  // group and ⌘K W closes the group (the editor menu's shortcuts, 02v).
  const groupKeysRef = useRef({ commands: editorGroupCommands, activeTabId, enabled: !medium && !compact });
  groupKeysRef.current = { commands: editorGroupCommands, activeTabId, enabled: !medium && !compact };
  useEffect(() => {
    let chordAt = 0;
    const onKey = (event: KeyboardEvent) => {
      const { commands, activeTabId: tabId, enabled } = groupKeysRef.current;
      if (!enabled || !tabId) return;
      const mod = event.metaKey || event.ctrlKey;
      const chord = Date.now() - chordAt < 1500;
      const take = (run: () => void) => {
        event.preventDefault();
        event.stopPropagation();
        chordAt = 0;
        run();
      };
      if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
        chordAt = Date.now();
        return;
      }
      if (mod && !event.shiftKey && !event.altKey && event.key === "\\")
        take(() => commands.onSplit(chord ? "column" : "row", tabId));
      else if (chord && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "w" && commands.split)
        take(() => commands.onCloseGroup());
      else if (event.metaKey && event.ctrlKey && event.key === "ArrowRight")
        take(() => commands.onMoveToOtherGroup(tabId));
      else if (event.key !== "Meta" && event.key !== "Control") chordAt = 0;
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  function focusGroup(id: string) {
    if (id === group) return;
    // The file being edited saves before the other group takes the focus.
    if (activeTabId) void flushTabSave(activeTabId);
    groups.focus(id);
  }
  const [groupsBox, setGroupsBox] = useState<HTMLDivElement | null>(null);
  const [tabDrag, setTabDrag] = useState<TabDragOut | null>(null);
  const groupsBoxSize = useElementSize(groupsBox);
  const groupsSpan = groupsDirection === "row" ? groupsBoxSize.width : groupsBoxSize.height;
  const groupPaneStyle = (id: string): CSSProperties => {
    const share = groupOrder.indexOf(id) === 0 ? groups.state.ratio : 1 - groups.state.ratio;
    return groupsDirection === "row"
      ? { flex: `${share} 1 0px`, minWidth: Math.min(MIN_GROUP_SIZE, groupsSpan / 2) }
      : { flex: `${share} 1 0px`, minHeight: 0 };
  };
  const groupSplitter = (
    <GroupSplitter
      direction={groupsDirection}
      ratio={groups.state.ratio}
      total={groupsSpan}
      onRatio={groups.setRatio}
    />
  );
  /** The editor of the focused group, where a dragged tab can be dropped (02u). */
  const focusedEditorBox = () => {
    const element = document.querySelector(`[data-editor-group="${group}"] [data-editor-body]`);
    if (!element) return null;
    const { left, top, width, height } = element.getBoundingClientRect();
    return { left, top, width, height };
  };
  const tabDragBox = tabDrag ? focusedEditorBox() : null;
  const tabDropOverlay =
    tabDrag && tabDragBox && tabs[tabDrag.id] ? (
      <TabDropOverlay box={tabDragBox} x={tabDrag.x} y={tabDrag.y} grab={tabDrag.grab} name={tabs[tabDrag.id].title} />
    ) : null;
  function dropTab(drag: TabDragOut) {
    const box = focusedEditorBox();
    const target = box ? dropTargetAt(box, drag.x, drag.y) : null;
    if (!target) return;
    if (target === "here") {
      activateTab(drag.id);
      return;
    }
    openInGroupBeside(drag.id, target === "left" || target === "right" ? "row" : "column", {
      move: true,
      before: target === "left" || target === "up",
    });
  }

  const renderGroupPane = (v: PaneView) => {
    const { openTabIds, activeTabId, lastRunAt, resultsCollapsed, runMenuHasSelection, resultsTab, resultsPane, runProgress, runSteps, queryResults, activeResultIdx, activeResult, resultView, filterRequest, shownResult, activeExplainPlan, running, elapsedMs, activeTab, viewingPast, resultsMaximized, visibleResultsHeight, activeDirty, totalRows, totalMs, lastRun, runFailed, failedResult, selectedStep, showStepWhileRunning, startTimeNow, problemMarker, runSummary, resultsWhen, reviewingRewrite, failedView, setEditorGrid } = v;
    return (
          <section
          key={v.group}
          data-editor-group={v.group}
          aria-label={splitView ? `Editor group ${groupOrder.indexOf(v.group) + 1}` : undefined}
          onPointerDownCapture={() => focusGroup(v.group)}
          onFocusCapture={() => focusGroup(v.group)}
          style={splitView ? groupPaneStyle(v.group) : undefined}
          className="@container/editor flex min-h-0 min-w-0 flex-1 flex-col bg-surface"
        >
            {/* A tablet (T3) opens files from the drawer, without the tab row. */}
            <div className={cn("flex h-9 shrink-0 items-center gap-0.5 border-b border-border bg-subtle px-1.5", medium && "hidden")}>
              {!filePanelOpen ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Expand file panel"
                  aria-expanded={false}
                  onClick={toggleFilePanel}
                >
                  <PanelLeft />
                </Button>
              ) : null}
              <WorkspaceTabStrip
                tabWidth={reviewingRewrite ? 128 : 150}
                tabs={tabs}
                openTabIds={openTabIds}
                activeTabId={activeTabId}
                onActivate={activateTab}
                onClose={closeTab}
                onCloseMany={closeTabs}
                onCopyLink={copyFileLink}
                onReorder={reorderTabs}
                onRename={renameTabFile}
                onNewFile={() => void createNewFile()}
                onDuplicate={(id) => void duplicateFile(id)}
                onReveal={revealFile}
                pinnedIds={pinnedTabIds}
                onTogglePin={togglePinnedTab}
                moveTargets={moveTargetsFor}
                onMoveToSpace={(id, spaceId) => void moveFileToSpace(id, spaceId)}
                focused={splitView && v.group === group}
                onDragOut={medium || compact ? undefined : setTabDrag}
                onDropOut={dropTab}
                groupCommands={medium || compact ? undefined : editorGroupCommands}
              />
            </div>

            {activeTab && isNotebookName(activeTab.title) ? (
              <NotebookEditor
                key={activeTab.id}
                notebookId={activeTab.id}
                filePanelOpen={filePanelOpen}
                onToggleFilePanel={toggleFilePanel}
                onDeleted={closeDeletedTabs}
              />
            ) : activeTab ? (
              <>
                <div
                  role="toolbar"
                  aria-label="Editor toolbar"
                  className={cn(
                    "flex shrink-0 items-center",
                    medium ? "h-14 gap-2 border-b border-border-subtle px-3" : "h-[38px] gap-1.5 pr-2 pl-2.5",
                  )}
                >
                  {/* Medium (frame T3): Files sits in the top bar beside Search and Astro. */}
                  {medium && topBarActions
                    ? createPortal(
                        <button
                          type="button"
                          aria-label="Files"
                          aria-expanded={filePanelOpen}
                          onClick={toggleFilePanel}
                          className={cn(TAP_ICON, filePanelOpen && "bg-emphasis")}
                        >
                          <PanelLeft size={20} />
                        </button>,
                        topBarActions,
                      )
                    : null}
                  {medium && !(running || runProgress) ? (
                    <>
                      <button type="button" onClick={() => runQuery()} className={cn(TAP_BUTTON, "bg-primary text-primary-foreground hover:bg-primary-hover")}>
                        <Play size={18} />
                        Run
                      </button>
                      <button type="button" onClick={() => void runAll()} className={cn(TAP_BUTTON, "border border-input bg-surface text-foreground hover:bg-subtle")}>
                        <ListChecks size={18} />
                        Run all
                      </button>
                    </>
                  ) : (running || runProgress) && !runSteps ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        stopRunAllRef.current = true;
                        abortRef.current?.abort();
                      }}
                    >
                      <Square className="fill-status-danger text-status-danger" />
                      Stop
                    </Button>
                  ) : (
                    <div className="flex h-6 shrink-0 rounded-[7px] bg-primary text-primary-foreground">
                      <button
                        type="button"
                        aria-label="Run"
                        title="Run the selection, or the statement at the cursor (⌘↵)"
                        // During Run all the toolbar keeps Run (02y); Cancel is in the results.
                        disabled={Boolean(running || runProgress)}
                        className="flex w-[30px] items-center justify-center rounded-l-[7px] outline-none hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                        onClick={() => runQuery()}
                      >
                        <Play className="size-3" />
                      </button>
                      <span aria-hidden className="w-px bg-primary-foreground/30" />
                      <DropdownMenu
                        onOpenChange={(open) => {
                          if (open) setRunMenuHasSelection(!(activeSqlEditorInstance?.getSelection()?.isEmpty() ?? true));
                        }}
                      >
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            aria-label="More ways to run"
                            disabled={Boolean(running || runProgress)}
                            className="flex w-[22px] items-center justify-center rounded-r-[7px] outline-none hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                          >
                            <ChevronDown className="size-3" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" alignOffset={-31} sideOffset={4} className="w-[252px]">
                          <DropdownMenuItem onSelect={() => runQuery()}>
                            <Play className="size-3.5" />
                            Run statement
                            <DropdownMenuShortcut>⌘↵</DropdownMenuShortcut>
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => void runAll()}>
                            <Play className="size-3.5" />
                            Run all
                            <DropdownMenuShortcut>⇧⌘↵</DropdownMenuShortcut>
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={!runMenuHasSelection} onSelect={() => runQuery()}>
                            <TextCursorInput className="size-3.5" />
                            Run selection
                            <DropdownMenuShortcut>⌥↵</DropdownMenuShortcut>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem onSelect={() => explainStatement("EXPLAIN")}>
                            <ListTree className="size-3.5" />
                            Explain plan
                            <DropdownMenuShortcut>⌘E</DropdownMenuShortcut>
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => explainStatement("EXPLAIN COSTS")}>
                            <Gauge className="size-3.5" />
                            Estimate cost
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuLabel>Row limit</DropdownMenuLabel>
                          {ROW_LIMITS.map((limit) => (
                            <DropdownMenuItem
                              key={limit ?? "none"}
                              role="menuitemradio"
                              aria-checked={rowLimit === limit}
                              onSelect={() => setRowLimit(limit)}
                            >
                              <span aria-hidden className="size-3.5 shrink-0" />
                              <span className="flex-1">{rowLimitLabel(limit)}</span>
                              {limit === null ? (
                                <DropdownMenuShortcut>Up to {SERVER_ROW_CEILING.toLocaleString("en-US")}</DropdownMenuShortcut>
                              ) : null}
                              {rowLimit === limit ? <Check className="size-3.5 text-lake" /> : null}
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  )}
                  {medium ? null : compactPanel ? (
                  // ws_astro groupContext: one sparkle asks Astro; Format SQL is ⇧⌥F.
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Ask Astro about this query"
                    title="Ask Astro about the selection or this file"
                    onClick={attachEditorSelectionToAssistant}
                  >
                    <Sparkle />
                  </Button>
                  ) : (<>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Ask Astro about this query"
                    title="Ask Astro about the selection or this file"
                    onClick={attachEditorSelectionToAssistant}
                  >
                    <MessageSquare />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Format SQL"
                    title="Format SQL (⇧⌥F)"
                    onClick={() => {
                      activeSqlEditorInstance
                        ?.getAction("editor.action.formatDocument")
                        ?.run();
                    }}
                  >
                    <WandSparkles />
                  </Button>
                  </>)}
                  <span className="truncate type-caption text-muted-foreground">
                    {activeTab.readOnly
                      ? "View only"
                      : running
                        ? `Running as ${(v.groupRole ?? sessionRole) || "your role"}`
                        : activeDirty || reviewingRewrite
                          ? "Unsaved changes"
                          : null}
                    {!activeTab.readOnly && !running && !activeDirty && !reviewingRewrite ? (
                      lastSave && lastSave.user !== username ? (
                        <SavedBy name={lastSave.name} at={lastSave.at} />
                      ) : (
                        <SavedWhen
                          at={workspaceTreeQuery.data?.entries.find((entry) => entry.id === activeTab.id)?.updated_at}
                        />
                      )
                    ) : null}
                  </span>
                  <span className="flex-1" />
                  {/*
                    The role this group runs as. With one group it mirrors the
                    session role from the top bar, and switching it here switches
                    it everywhere. With two groups (02s) each group picks its own
                    role from the user's roles; the server runs that group's
                    queries as it and refuses a role the user no longer holds.
                  */}
                  {medium ? null : (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        aria-label={`Active role: ${(v.groupRole ?? sessionRole) || "No role"}`}
                        title="The role this query runs as"
                        className="flex h-[26px] shrink-0 items-center gap-[5px] rounded-[7px] border border-border bg-surface pr-1.5 pl-2 outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span aria-hidden className="size-1.5 rounded-full bg-status-success" />
                        <span className="type-caption text-ink-secondary">
                          {(v.groupRole ?? sessionRole) || "No role"}
                        </span>
                        <ChevronDown aria-hidden className="size-[11px] text-muted-foreground" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" sideOffset={6} className="w-56">
                      {groupOrder.length > 1 ? (
                        <RoleMenuItems
                          active={v.groupRole ?? sessionRole}
                          onSelect={(role) =>
                            groups.patch(v.group, { role: role === sessionRole ? null : role })
                          }
                        />
                      ) : (
                        <RoleMenuItems />
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  )}
                  <DatabaseSchemaSelector
                    touch={medium}
                    databases={queryContextQuery.data?.databases ?? NO_DATABASES}
                    selectedDatabase={activeTab.database}
                    schemas={
                      activeTab.database
                        ? (schemasByDatabase[activeTab.database] ?? NO_SCHEMAS)
                        : NO_SCHEMAS
                    }
                    selectedSchema={activeTab.schema}
                    onSelectDatabase={selectDatabase}
                    onSelectSchema={selectSchema}
                    role={sessionRole}
                    short={compactPanel}
                  />
                  {medium || compactPanel ? null : (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="icon-sm" variant="ghost" aria-label="File menu">
                        <Ellipsis />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" alignOffset={3} sideOffset={5} className="w-[230px]">
                      <DropdownMenuItem
                        onSelect={() =>
                          activeSqlEditorInstance
                            ?.getAction("editor.action.formatDocument")
                            ?.run()
                        }
                      >
                        <WandSparkles className="size-3.5" />
                        Format SQL
                        <DropdownMenuShortcut>⇧⌥F</DropdownMenuShortcut>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() => {
                          activeSqlEditorInstance?.focus();
                          activeSqlEditorInstance
                            ?.getAction("editor.action.commentLine")
                            ?.run();
                        }}
                      >
                        <Code className="size-3.5" />
                        Toggle comment
                        <DropdownMenuShortcut>⌘/</DropdownMenuShortcut>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() => {
                          activeSqlEditorInstance?.focus();
                          activeSqlEditorInstance
                            ?.getAction("editor.action.startFindReplaceAction")
                            ?.run();
                        }}
                      >
                        <Search className="size-3.5" />
                        Find and replace
                        <DropdownMenuShortcut>⌘F</DropdownMenuShortcut>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        disabled={!activeTab.content.trim()}
                        onSelect={() => void saveAsTask(activeTab.id)}
                      >
                        <Workflow className="size-3.5" />
                        Save as task
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => copyFileLink(activeTab.id)}>
                        <Link className="size-3.5" />
                        Copy link
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() => downloadSql(activeTab.title, activeTab.content)}
                      >
                        <Download className="size-3.5" />
                        Download .sql
                      </DropdownMenuItem>
                      {(() => {
                        const located = locateEntry(activeTab.id);
                        return located && canEditSpace(located.space) ? (
                          <DropdownMenuItem
                            onSelect={() => explorer.open({ kind: "move", ...located })}
                          >
                            <FolderClosed className="size-3.5" />
                            Move to…
                          </DropdownMenuItem>
                        ) : null;
                      })()}
                      <DropdownMenuSeparator />
                      {historyClosed ? (
                        <DropdownMenuItem onSelect={() => setHistoryClosed(false)}>
                          <History className="size-3.5" />
                          Show query history
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuItem onSelect={() => setEditorSettingsOpen(true)}>
                        <Settings className="size-3.5" />
                        Editor settings
                      </DropdownMenuItem>
                      {(() => {
                        const located = locateEntry(activeTab.id);
                        return located && canEditSpace(located.space) ? (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => explorer.open({ kind: "delete", ...located })}
                            >
                              <Trash2 className="size-3.5" />
                              Delete file
                            </DropdownMenuItem>
                          </>
                        ) : null;
                      })()}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  )}
                </div>

                <div
                  ref={setEditorGrid}
                  className="flex min-h-0 flex-1 flex-col overflow-hidden"
                >
                  {viewingPast && pastVersion ? (
                    <VersionBar
                      past={pastVersion}
                      canRestore={canEditSpace(locateEntry(pastVersion.entryId)?.space ?? personalSpace)}
                      restoring={restoringVersion}
                      onBack={() => setPastVersion(null)}
                      onRestore={() => void restorePastVersion(pastVersion)}
                    />
                  ) : null}
                  {/* A tablet keeps 300 px of code over the results (T3). */}
                  <div data-editor-body className={cn("overflow-hidden", medium ? "h-[300px] shrink-0" : "min-h-0 flex-1")}>
                    {viewingPast && pastVersion ? (
                      <VersionDiff past={pastVersion} />
                    ) : (
                    <MonacoSqlEditor
                      key={activeTab.id}
                      value={activeTab.content}
                      readOnly={activeTab.readOnly}
                      database={activeTab.database}
                      schema={activeTab.schema}
                      role={sessionRole}
                      onCursorChange={groups.field(v.group, "cursor")[1]}
                      active={v.group === group}
                      problem={problemMarker}
                      stepMarks={runSteps}
                      onChange={(value) => {
                        const content = value ?? "";
                        editorContentRef.current = content;
                        setTabs((prev) => ({
                          ...prev,
                          [activeTab.id]: {
                            ...prev[activeTab.id],
                            content,
                          },
                        }));
                      }}
                      onRun={() => runQuery()}
                      onRunAll={() => void runAll()}
                      onExplain={() => explainStatement("EXPLAIN")}
                      onAttachSelection={attachEditorSelectionToAssistant}
                      proposedRewrite={
                        proposedRewrite && proposedRewrite.tabId === activeTab.id
                          ? proposedRewrite
                          : null
                      }
                      onApproveRewrite={(hunks) => void approveProposedRewrite(false, hunks)}
                      onDenyRewrite={denyProposedRewrite}
                    />
                    )}
                  </div>

                  <section
                    aria-label="Results"
                    style={
                      resultsCollapsed || medium
                        ? undefined
                        : ({
                            height: `${visibleResultsHeight}px`,
                          } satisfies CSSProperties)
                    }
                    className={cn(
                      "relative flex flex-col overflow-hidden border-t border-border",
                      medium ? "min-h-0 flex-1 pt-4" : "shrink-0",
                      // A past version (02g) is read only and has no run: the diff takes the height.
                      viewingPast && "hidden",
                      isResizingResults
                        ? "transition-none"
                        : "transition-[height] duration-200 ease-in-out",
                    )}
                  >
                    {medium ? (
                      // The tablet's grip (T3): a 40 × 4 bar in the 16 px band over the results.
                      <span aria-hidden className="absolute inset-x-0 top-0 flex h-4 items-center justify-center">
                        <span className="h-1 w-10 rounded-full bg-[var(--border-strong)]" />
                      </span>
                    ) : null}
                    {!resultsCollapsed && !medium && (
                      <button
                        type="button"
                        aria-label="Resize results panel"
                        className="absolute inset-x-0 -top-px z-20 h-1.5 cursor-row-resize hover:bg-lake/30"
                        onMouseDown={startResultsResize}
                      />
                    )}
                    <div
                      role="tablist"
                      aria-label="Results panel"
                      className="flex h-8 shrink-0 items-stretch gap-[18px] border-b border-border px-3"
                    >
                      <PanelTab
                        active={resultsPane === "results" && (!runSteps || resultsTab !== "chart")}
                        onClick={() => {
                          setResultsPane("results");
                          if (runSteps) setResultsTab("results");
                          setResultsCollapsed(false);
                        }}
                      >
                        Results
                      </PanelTab>
                      {runSteps ? (
                        <>
                          <PanelTab
                            active={resultsPane === "history"}
                            onClick={() => {
                              setResultsPane("history");
                              setResultsCollapsed(false);
                            }}
                          >
                            History
                          </PanelTab>
                          <PanelTab
                            active={resultsPane === "results" && resultsTab === "chart"}
                            onClick={() => {
                              setResultsPane("results");
                              setResultsTab("chart");
                              setResultsCollapsed(false);
                            }}
                          >
                            Chart
                          </PanelTab>
                        </>
                      ) : splitView && resultsPane !== "details" ? null : (
                        // Two groups (02s, 02v) keep only Results; a single group
                        // also offers Query details.
                        <PanelTab
                          active={resultsPane === "details"}
                          onClick={() => {
                            setResultsPane("details");
                            setResultsCollapsed(false);
                          }}
                        >
                          Query details
                        </PanelTab>
                      )}
                      <span className="flex-1" />
                      {running && runProgress && runSteps ? (
                        // Run all (02y): which query of how many, and a Cancel that
                        // counts the running statement's seconds.
                        <span role="status" className="flex items-center gap-1.5 self-center type-caption text-foreground tabular-nums">
                          <LoaderCircle aria-hidden className="size-3.5 animate-spin text-lake motion-reduce:animate-none" />
                          {resultsWhen}
                          <Button
                            size="sm"
                            variant="secondary"
                            className="ml-1.5"
                            onClick={() => {
                              stopRunAllRef.current = true;
                              abortRef.current?.abort();
                            }}
                          >
                            <X />
                            Cancel {Math.floor(elapsedMs / 1000)}s
                          </Button>
                        </span>
                      ) : runSteps && !running && !runProgress && runSummary ? (
                        // A finished Run all (02z): totals and Export, which saves every result.
                        <span className="flex items-center gap-1.5 self-center">
                          <span className="type-caption text-ink-secondary tabular-nums">{runSummary}</span>
                          <Button size="sm" variant="ghost" onClick={() => void exportToExcel()}>
                            <Download />
                            Export
                          </Button>
                        </span>
                      ) : resultsWhen ? (
                        <span
                          role={running || runProgress ? "status" : undefined}
                          className={cn(
                            "self-center truncate type-caption tabular-nums",
                            running || runProgress
                              ? "text-lake"
                              : runFailed
                                ? "text-status-danger"
                                : "text-muted-foreground",
                          )}
                        >
                          {reviewingRewrite && queryResults && !running ? "From your last run" : resultsWhen}
                          {/* Collapsed (02v): how many rows wait under the header. */}
                          {resultsCollapsed && activeResult?.success && !running && !runSteps
                            ? ` · ${activeResult.row_count.toLocaleString("en-US")} ${activeResult.row_count === 1 ? "row" : "rows"}`
                            : null}
                        </span>
                      ) : null}
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="self-center"
                        aria-label={resultsCollapsed ? "Expand results" : "Collapse results"}
                        aria-expanded={!resultsCollapsed}
                        onClick={() => setResultsCollapsed((prev) => !prev)}
                      >
                        {resultsCollapsed ? <ChevronUp /> : <Minus />}
                      </Button>
                    </div>
                    {!resultsCollapsed && resultsPane === "history" && (
                      <div className="min-h-0 flex-1 overflow-y-auto">{historyList}</div>
                    )}
                    {!resultsCollapsed && resultsPane === "details" && (
                      <QueryDetails
                        result={activeResult}
                        role={sessionRole}
                        executionId={lastRun?.execution.executionId ?? null}
                        startedAt={
                          lastRunAt !== null
                            ? lastRunAt - (activeResult?.total_ms ?? activeResult?.elapsed_ms ?? 0)
                            : null
                        }
                        onAsk={() =>
                          askAboutWorkspaceQuery(
                            "Explain how the last query ran and how it could run faster.",
                            activeResult?.original_sql,
                          )
                        }
                      />
                    )}
                    {!resultsCollapsed && resultsPane === "results" && (
                      <div className="flex min-h-0 flex-1 flex-col">
                        {runSteps ? (
                          <RunAllStrip
                            steps={runSteps}
                            results={queryResults ?? []}
                            selected={Math.max(0, selectedStep)}
                            now={startTimeNow}
                            onSelect={(step) => {
                              const index = runSteps[step]?.resultIndex;
                              if (index !== null && index !== undefined) setActiveResultIdx(index);
                            }}
                          />
                        ) : null}
                        <div
                          className={cn(
                            "flex h-9 shrink-0 items-center gap-1.5 pr-2.5 pl-3",
                            ((failedResult && (queryResults?.length === 1 || runSteps)) ||
                              (running && (!showStepWhileRunning || runSteps))) &&
                              "hidden",
                          )}
                        >
                          <div
                            role="radiogroup"
                            aria-label="Show results as"
                            className="flex h-[26px] items-center gap-0.5 rounded-[7px] bg-muted p-0.5"
                          >
                            {(["results", "chart"] as const).map((view) => (
                              <button
                                key={view}
                                type="button"
                                role="radio"
                                aria-checked={resultsTab === view}
                                onClick={() => setResultsTab(view)}
                                className={cn(
                                  "flex h-[22px] items-center rounded-sm px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                  resultsTab === view
                                    ? "bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgb(24_24_27/0.08)]"
                                    : "type-caption text-ink-secondary hover:text-foreground",
                                )}
                              >
                                {view === "results" ? "Table" : "Chart"}
                              </button>
                            ))}
                          </div>
                          {activeResult?.columns.length &&
                          (resultView.filters.size > 0 || resultsTab === "chart") ? (
                            <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />
                          ) : null}
                          {activeResult?.columns.length &&
                          (resultView.filters.size > 0 || resultsTab === "chart") ? (
                            <FilterChips
                              result={activeResult}
                              view={resultView}
                              onRemove={(column) =>
                                setResultView((current) => {
                                  const filters = new Map(current.filters);
                                  filters.delete(column);
                                  return { ...current, filters };
                                })
                              }
                              onAdd={(anchor) => setFilterRequest({ column: null, anchor })}
                            />
                          ) : null}
                          {queryResults && queryResults.length > 1 && !runSteps ? (
                            <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
                              {queryResults.map((result, idx) => (
                                <button
                                  key={idx}
                                  type="button"
                                  aria-pressed={activeResultIdx === idx}
                                  onClick={() => setActiveResultIdx(idx)}
                                  className={cn(
                                    "flex h-[22px] shrink-0 items-center gap-1 rounded-sm px-2 type-caption outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                    activeResultIdx === idx
                                      ? "bg-selected text-foreground"
                                      : "text-ink-secondary hover:bg-muted",
                                  )}
                                >
                                  {!result.success ? (
                                    <span
                                      aria-label="Failed"
                                      className="size-1.5 rounded-full bg-status-danger"
                                    />
                                  ) : null}
                                  Result {idx + 1}
                                </button>
                              ))}
                            </div>
                          ) : null}
                          {activeExplainPlan !== null ? (
                            <span className="rounded-xs bg-selected px-1.5 type-caption text-lake">
                              Explain
                            </span>
                          ) : null}
                          <span className="flex-1" />
                          {activeResult?.columns.length && resultsTab === "results" ? (
                            <>
                              <ResultSearch
                                value={resultView.search}
                                onChange={(search) => setResultView((current) => ({ ...current, search }))}
                              />
                              <ColumnsMenu
                                columns={activeResult.columns}
                                hidden={resultView.hidden}
                                onChange={(hidden) => setResultView((current) => ({ ...current, hidden }))}
                              />
                            </>
                          ) : null}
                          {queryResults && queryResults.length > 0 ? (
                            <span className="flex shrink-0 items-center gap-1.5 type-caption tabular-nums">
                              {queryResults.length > 1 ? (
                                <>
                                  <span className="text-ink-secondary">
                                    {queryResults.length} statements
                                  </span>
                                  <span className="text-muted-foreground">·</span>
                                </>
                              ) : null}
                              <span className="text-ink-secondary">
                                {totalRows.toLocaleString()}{" "}
                                {totalRows === 1 ? "row" : "rows"}
                              </span>
                              <span className="text-muted-foreground">·</span>
                              <span className="text-ink-secondary">
                                {totalMs.toFixed(0)} ms
                              </span>
                              {queryResults.length === 1 && resultsTab !== "chart" ? <TimeSplit result={activeResult} /> : null}
                            </span>
                          ) : null}
                          {activeResult?.columns.length && resultsTab === "chart" ? (
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              aria-label="Download chart as image"
                              title="Download chart as image"
                              onClick={() => void downloadChartImage(activeTab?.title ?? "chart")}
                            >
                              <ImageDown />
                            </Button>
                          ) : null}
                          {activeResult?.columns.length ? (
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              aria-label="Download results"
                              title="Download as Excel"
                              onClick={() => void exportToExcel()}
                            >
                              <Download />
                            </Button>
                          ) : null}
                          {activeResult?.columns.length && resultsTab === "chart" ? (
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              aria-label={resultsMaximized ? "Restore results size" : "Maximize results"}
                              aria-pressed={resultsMaximized}
                              onClick={toggleResultsMaximized}
                            >
                              {resultsMaximized ? <Minimize2 /> : <Maximize2 />}
                            </Button>
                          ) : null}
                        </div>
                        {reviewingRewrite && activeResult?.success && resultsTab === "results" ? (
                          // Frame 02b: the grid still shows the query as it was before the suggestion.
                          <div className="shrink-0 px-3 pb-2">
                            <Alert variant="info">
                              <Info aria-hidden />
                              <AlertDescription>
                                These results are from the original query. Accept the changes, then run to refresh them.
                              </AlertDescription>
                            </Alert>
                          </div>
                        ) : null}
                        <div className="min-h-0 flex-1 overflow-auto">
                          {runSteps && activeResult && selectedStep >= 0 && !failedResult && resultsTab === "results" && activeExplainPlan === null ? (
                            <StepCaption step={runSteps[selectedStep]} result={activeResult} />
                          ) : null}
                          {running && !showStepWhileRunning ? (
                            <RunningResults
                              role={v.groupRole ?? sessionRole}
                              current={runProgress?.current ?? 1}
                              total={runProgress?.total ?? 1}
                              onCancel={() => {
                                stopRunAllRef.current = true;
                                abortRef.current?.abort();
                              }}
                              onBackground={() => setResultsCollapsed(true)}
                            />
                          ) : failedResult ? (
                            failedView
                          ) : resultsTab === "chart" ? (
                            <ChartVisualization fileId={activeTabId} queryResult={shownResult} sourceResult={activeResult} plotHeight={resultsMaximized ? undefined : 352} />
                          ) : activeExplainPlan !== null ? (
                            <div className="p-3">
                              <ExplainTreeView planText={activeExplainPlan} />
                            </div>
                          ) : (
                            <QueryResults
                              fileId={activeTabId}
                              queryResult={shownResult}
                              // Stacked groups (02v) leave the value strip out for height.
                              distribution={!runSteps && !reviewingRewrite && !(splitView && groupsDirection === "column")}
                              narrow={splitView && groupsDirection === "row"}
                              hiddenColumns={resultView.hidden}
                              onHideColumn={(column) =>
                                setResultView((current) => ({
                                  ...current,
                                  hidden: new Set([...current.hidden, column]),
                                }))
                              }
                              onFilterColumn={(column, anchor) => setFilterRequest({ column, anchor })}
                              onChartColumn={() => setResultsTab("chart")}
                            />
                          )}
                          {activeResult?.columns.length ? (
                            <FilterValuesPopover
                              result={activeResult}
                              request={filterRequest}
                              view={resultView}
                              onClose={() => setFilterRequest(null)}
                              onApply={(column, kept) =>
                                setResultView((current) => {
                                  const filters = new Map(current.filters);
                                  if (kept) filters.set(column, kept);
                                  else filters.delete(column);
                                  return { ...current, filters };
                                })
                              }
                            />
                          ) : null}
                        </div>
                        {runSteps ? (
                          <RunAllSummary
                            steps={runSteps}
                            results={queryResults ?? []}
                            onFail={onFail}
                            onFailChange={setOnFail}
                          />
                        ) : null}
                      </div>
                    )}
                  </section>

                  {splitView ? null : historySection}
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-1.5 p-6 text-center">
                <span className="type-title-section text-foreground">No file open</span>
                <span className="type-caption text-muted-foreground">
                  Open a file from the workspace panel, or add a SQL file to start querying.
                </span>
                <div className="mt-2 flex gap-1.5">
                  <Button size="sm" onClick={() => void createNewFile(explorer.place)}>
                    <Plus />
                    SQL file
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => void createNewNotebook(explorer.place)}>
                    <Plus />
                    Notebook
                  </Button>
                </div>
              </div>
            )}

            {splitView ? null : renderStatus(v)}
          </section>
    );
  };

  // The right of the status bar (frames 02, 02h, 02s–02z): each part its own
  // caption with a dot between. "Spaces 2" belongs to the one-group editor
  // beside the full app sidebar; the ws_astro frames leave it out.
  const statusParts = (v: PaneView, groupsLabel?: string) => {
    const { viewingPast, reviewingRewrite, cursor, problemMarker, running, runProgress, runSteps, elapsedMs } = v;
    if (viewingPast) return ["Viewing a past version", "Read only"];
    const parts = groupsLabel ? [groupsLabel] : [];
    if (reviewingRewrite) return [...parts, "Reviewing Astro changes", "SQL"];
    parts.push(`Ln ${cursor.line}, Col ${cursor.column}`);
    if (problemMarker) parts.push("1 problem");
    if (running && runProgress && runSteps) return [...parts, `Running ${runProgress.current} of ${runProgress.total}`, "SQL"];
    parts.push("SQL");
    if (running) return [...parts, `Running ${(elapsedMs / 1000).toFixed(1)} s`];
    if (!groupsLabel && !compactPanel) parts.push("Spaces 2");
    return parts;
  };
  const renderStatus = (v: PaneView, groupsLabel?: string) => {
    const { activeTab } = v;
    return activeTab && !isNotebookName(activeTab.title) && !medium ? (
              <div
                role="status"
                aria-label="Editor status"
                className="flex h-7 shrink-0 items-center gap-1 border-t border-border bg-subtle px-1.5"
              >
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={filePanelOpen ? "Collapse file panel" : "Expand file panel"}
                  aria-expanded={filePanelOpen}
                  onClick={toggleFilePanel}
                >
                  <PanelLeft />
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={resultsCollapsed ? "Show results" : "Hide results"}
                  aria-expanded={!resultsCollapsed}
                  onClick={() => setResultsCollapsed((prev) => !prev)}
                >
                  <PanelBottom />
                </Button>
                <span className="flex-1" />
                <span className="flex min-w-0 items-center gap-1 truncate type-caption text-muted-foreground tabular-nums">
                  {statusParts(v, groupsLabel).map((part, index) => (
                    <Fragment key={index}>
                      {index ? <span aria-hidden>·</span> : null}
                      <span className="truncate">{part}</span>
                    </Fragment>
                  ))}
                </span>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Keyboard shortcuts"
                  title="Keyboard shortcuts"
                  onClick={() => setShortcutsOpen(true)}
                >
                  <Keyboard />
                </Button>
              </div>
            ) : null;
  };

  // The File menu reopens it, so it closes only where that menu shows.
  const canCloseHistory = !medium && !compactPanel;
  const historySection = historyClosed && canCloseHistory ? null : (
  <section
    aria-label="Query history"
    className={cn("flex shrink-0 flex-col border-t border-border", (medium || runSteps || reviewingRewrite) && "hidden")}
  >
    <div className="flex h-8 shrink-0 items-stretch gap-[18px] border-b border-border px-3">
      <PanelTab active onClick={() => setHistoryCollapsed(false)}>
        Query history
      </PanelTab>
      <span className="flex-1" />
      <div
        role="radiogroup"
        aria-label="Query history scope"
        className="flex h-[26px] items-center gap-0.5 self-center rounded-[7px] bg-muted p-0.5"
      >
        {(["file", "all"] as const).map((scope) => (
          <button
            key={scope}
            type="button"
            role="radio"
            aria-checked={historyFilter === scope}
            onClick={() => {
              setHistoryFilter(scope);
              setHistoryCollapsed(false);
            }}
            className={cn(
              "flex h-[22px] items-center rounded-sm px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
              historyFilter === scope
                ? "bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgb(24_24_27/0.08)]"
                : "type-caption text-ink-secondary hover:text-foreground",
            )}
          >
            {scope === "file" ? (splitView ? "Current file" : "This file") : "All files"}
          </button>
        ))}
      </div>
      <Button
        size="icon-sm"
        variant="ghost"
        className="self-center"
        aria-label={historyCollapsed ? "Expand query history" : "Collapse query history"}
        aria-expanded={!historyCollapsed}
        onClick={() => setHistoryCollapsed((prev) => !prev)}
      >
        {historyCollapsed ? <Plus /> : <Minus />}
      </Button>
      {canCloseHistory ? (
        <Button
          size="icon-sm"
          variant="ghost"
          className="-ml-[14px] self-center"
          aria-label="Close query history"
          onClick={() => setHistoryClosed(true)}
        >
          <X />
        </Button>
      ) : null}
    </div>
    {historyCollapsed ? null : (
      <div className="max-h-[84px] overflow-y-auto">
        {historyList}
      </div>
    )}
  </section>
  );

  return (
    <div data-layout="fixed" className="flex h-full min-h-0 flex-col">
      {compact && phoneRunAllOpen && runSteps && activeTab ? (
        <PhoneRunAllResults
          title={activeTab.title}
          source={editorContentRef.current || activeTab.content}
          steps={runSteps}
          results={queryResults ?? []}
          selected={selectedStep}
          running={running}
          onFail={onFail}
          onFailChange={setOnFail}
          onSelect={(step) => {
            const index = runSteps[step]?.resultIndex;
            if (index !== null && index !== undefined) setActiveResultIdx(index);
          }}
          onBack={() => setPhoneRunAllOpen(false)}
          onRunAgain={() => void runAll()}
          onDownload={activeResult?.columns.length ? () => void exportToExcel() : null}
          errorView={failedView}
        />
      ) : null}
      {compact && activeTab && !isNotebookName(activeTab.title) && phoneEditingId !== activeTab.id ? (
        <PhoneSqlFile
          title={activeTab.title}
          subtitle={[
            activeFolder,
            sessionRole || null,
            // The engine database the file reads (frame: "sales_db"), else its catalog.
            (activeTab.schema && activeTab.schema !== "default" ? activeTab.schema : activeTab.database) || null,
          ]
            .filter(Boolean)
            .join(" · ")}
          source={activeTab.content}
          result={runSteps ? null : activeResult}
          ranAt={lastRunAt}
          running={running}
          readOnly={Boolean(activeTab.readOnly)}
          errorView={failedView}
          onBack={() => {
            setPhoneEditingId(activeTab.id);
            if (!filePanelOpen) toggleFilePanel();
          }}
          onEdit={() => setPhoneEditingId(activeTab.id)}
          onRun={() => void runQuery()}
          onRunAll={() => void runAll()}
          onLines={phoneLineAction}
          more={[
            { label: "Edit SQL", onSelect: () => setPhoneEditingId(activeTab.id) },
            { label: "Ask Astro about this file", onSelect: () => attachEditorSelectionToAssistant() },
            { label: "Download results", onSelect: exportToExcel, disabled: !activeResult?.columns.length },
          ]}
        />
      ) : null}
      <div
        ref={setWorkspaceBody}
        className="@container relative flex min-h-0 flex-1 overflow-hidden"
      >
        {filePanelOpen ? (
          portalOnMedium(
          <aside
            ref={setWorkspacePanel}
            aria-label="Workspace panel"
            className={cn(
              medium
                ? "fixed top-2 bottom-4 left-[84px] z-50 flex w-[320px] max-w-[calc(100vw-92px)] flex-col gap-1 overflow-hidden rounded-[16px] border border-border bg-surface px-2.5 py-2 shadow-[8px_0_32px_rgb(24_24_27/0.16)]"
                : cn("flex shrink-0 flex-col overflow-hidden border-r border-border bg-subtle", compactPanel ? "w-[220px]" : "w-[244px]"),
              filePanelOverlay && !medium &&
                "absolute inset-y-0 left-0 z-30 max-w-[calc(100cqw-1rem)] shadow-[0_8px_24px_rgb(24_24_27/0.1)]",
            )}
            onKeyDown={(event) => {
              if (filePanelOverlay && event.key === "Escape") {
                setOverlayPanelOpen(false);
              }
            }}
            // A swipe to the left closes the tablet drawer (T3).
            onTouchStart={(event) => {
              swipeStartRef.current = event.touches[0]?.clientX ?? null;
            }}
            onTouchEnd={(event) => {
              const start = swipeStartRef.current;
              swipeStartRef.current = null;
              const end = event.changedTouches[0]?.clientX;
              if (medium && start !== null && end !== undefined && start - end > 60) setOverlayPanelOpen(false);
            }}
          >
            <WorkspaceExplorer
              personal={personalSpace}
              personalEntries={filteredEntries}
              search={workspaceSearch}
              onSearchChange={setWorkspaceSearch}
              collapsed={filesCollapsed}
              onCollapsedChange={setFilesCollapsed}
              sectionRef={setFilesSection}
              {...(medium || filesCollapsed
                ? {}
                : databasesCollapsed && !compactPanel
                  ? // Database explorer is minimized: the files take the freed height.
                    { className: "max-h-none flex-1 border-b-0" }
                  : // The split handle draws the line between the sections.
                    {
                      className: "border-b-0",
                      style: filesSectionStyle(sidebarSplit.filesHeight),
                    })}
              touch={medium}
              compact={compactPanel}
              onClose={() => setOverlayPanelOpen(false)}
              addNew={
                <NewItemButton
                  touch={medium}
                  controller={explorer}
                  onSqlFile={(place) => void createNewFile(place)}
                  onNotebook={(place) => void createNewNotebook(place)}
                  onUpload={(place, files) => void uploadToPlace(place, files)}
                  onTemplate={(template) =>
                    void navigate({ to: "/workspaces", search: { template } })
                  }
                />
              }
              activeEntryId={activeTabId}
              controller={explorer}
              onNewSqlFile={(place) => void createNewFile(place)}
              onNewNotebook={(place) => void createNewNotebook(place)}
              onDeleted={closeDeletedTabs}
              onDuplicate={(entry) => void duplicateFile(entry.id)}
              onShowHistory={(entry, space) => {
                noteSpaceOf(entry.id, space);
                openEntry(entry);
                setPastVersion(null);
                setHistoryPanel({ space, tab: "file" });
              }}
              onOpenHistory={(space) => {
                setPastVersion(null);
                setHistoryPanel({ space, tab: "all" });
              }}
              onRenamed={(entryId, name) =>
                setTabs((prev) =>
                  prev[entryId]
                    ? { ...prev, [entryId]: { ...prev[entryId], title: name } }
                    : prev,
                )
              }
              onOpenToSide={
                medium || compact
                  ? undefined
                  : (entry, space) => {
                      noteSpaceOf(entry.id, space);
                      openEntryToSide(entry);
                    }
              }
              groupBadges={splitView ? groupBadges : undefined}
              onOpenFile={(entry, space) => {
                noteSpaceOf(entry.id, space);
                openEntry(entry);
                // On a tablet the drawer closes once a file opens (T3).
                if (medium) setOverlayPanelOpen(false);
              }}
            />
            {medium ? null : databasesCollapsed && !compactPanel ? (
              <DatabaseExplorerBar onExpand={() => setDatabasesMinimized(false)} />
            ) : (
            <>
            {filesCollapsed ? null : (
              <SidebarSplitHandle
                files={filesSection}
                panel={workspacePanel}
                onHeight={setFilesHeight}
              />
            )}
            <section
              aria-label="Database explorer"
              className="flex min-h-0 flex-1 flex-col gap-1.5 px-2 pt-2 pb-2.5"
            >
              {/* No switcher in this header: it hugs the 22 px icon buttons (kit wsPanel). */}
              <div className="flex h-[22px] shrink-0 items-center gap-1 pl-1">
                <h2 className="min-w-0 flex-1 truncate type-title-section text-foreground">
                  Database explorer
                </h2>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Refresh database explorer"
                  title="Refresh"
                  onClick={() => {
                    setRefreshing(true);
                    setTimeout(() => setRefreshing(false), 1000);
                    void queryClient.invalidateQueries({
                      queryKey: ["object-databases"],
                    });
                    void queryClient.invalidateQueries({
                      queryKey: ["db-schemas"],
                    });
                    void queryClient.invalidateQueries({
                      queryKey: ["schema-tree"],
                    });
                  }}
                >
                  <RefreshCw className={cn(refreshing && "animate-spin")} />
                </Button>
                {compactPanel ? null : (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Minimize database explorer"
                  title="Minimize"
                  aria-expanded
                  onClick={() => setDatabasesMinimized(true)}
                >
                  <Minus />
                </Button>
                )}
              </div>
                  {compactPanel ? null : (
                  <div className="flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-input bg-surface px-2 focus-within:border-lake focus-within:ring-[3px] focus-within:ring-lake/20">
                    <Search
                      aria-hidden
                      className="size-[13px] shrink-0 text-muted-foreground"
                    />
                    <input
                      aria-label="Search objects"
                      placeholder="Search objects"
                      value={databaseSearch}
                      onChange={(event) => setDatabaseSearch(event.target.value)}
                      className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground"
                    />
                  </div>
                  )}
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    <DatabaseExplorer
                      databases={filteredDatabases}
                      expandedDatabases={expandedDatabases}
                      expandedSchemas={expandedSchemas}
                      onToggleDatabase={toggleDatabase}
                      onToggleSchema={toggleSchema}
                      role={
                        sessionRole ||
                        queryContextQuery.data?.defaults.role ||
                        undefined
                      }
                      setSchemasByDatabase={setSchemasByDatabase}
                    />
                  </div>
            </section>
            </>
            )}
          </aside>,
          )
        ) : null}

        {filePanelOverlay && filePanelOpen &&
          portalOnMedium(
            <button
              type="button"
              aria-label="Close file panel"
              className={cn(
                medium ? "fixed inset-y-0 right-0 left-[76px] z-40 bg-[rgb(24_24_27/0.28)]" : "absolute inset-0 z-20 bg-foreground/10",
              )}
              onClick={() => setOverlayPanelOpen(false)}
            />,
          )}

        {splitView ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
            <div
              ref={setGroupsBox}
              data-groups-direction={groupsDirection}
              className={cn("relative flex min-h-0 flex-1", groupsDirection === "row" ? "flex-row" : "flex-col")}
            >
              {groupOrder.map((id, index) => (
                <Fragment key={id}>
                  {index > 0 ? groupSplitter : null}
                  {renderGroupPane(paneViewFor(id))}
                </Fragment>
              ))}
            </div>
            {/* Groups one over the other (02v) leave no height for Query history:
                each group keeps its own results, and the history comes back
                when the groups sit side by side again or are joined. */}
            {groupsDirection === "row" ? historySection : null}
            {renderStatus(paneViewFor(group), `${groupOrder.length} groups`)}
          </div>
        ) : (
          <>
            {renderGroupPane(paneViewFor(group))}
          </>
        )}
        {tabDropOverlay}
      <SqlShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        {historyPanel ? (
          <HistoryPanel
            key={`${historyPanel.space.id}-${historyPanel.tab}`}
            space={historyPanel.space}
            files={entriesIn(historyPanel.space).filter(
              (entry) => entry.entry_type === "file" && isEditableName(entry.name) && !isNotebookName(entry.name),
            )}
            activeEntryId={activeTabId}
            initialTab={historyPanel.tab}
            selected={pastVersion ? { entryId: pastVersion.entryId, version: pastVersion.version } : null}
            onSelect={(entry, version, versions) => void showPastVersion(entry, version, versions)}
            onClose={() => {
              setHistoryPanel(null);
              setPastVersion(null);
            }}
          />
        ) : null}
      </div>
      <EditorSettingsDialog open={editorSettingsOpen} onOpenChange={setEditorSettingsOpen} />
      <QueryConfirmationDialog
        pending={pendingDestructiveSql}
        onAssistantOpenChange={setAssistantOpen}
        onCancel={() => setPendingDestructiveSql(null)}
        onConfirm={(pending) => {
          setPendingDestructiveSql(null);
          if (pending && pending.tabId === activeTabId)
            void runQuery(
              true,
              pending.sql,
              pending.correlationId,
              pending,
            ).then((outcome) => {
              if (
                pending.correlationId &&
                (outcome === "error" ||
                  (outcome === "success" &&
                    !isAstroSuggestion(pending.correlationId)))
              )
                void askFromWorkspace(
                  "Review the execution after the SQL rewrite. Report a verified fix only if the new query succeeded; if it failed, use the latest error to continue the repair.",
                );
            });
          else
            toast.error(
              "The active SQL file changed. Run the query again from that file.",
            );
        }}
      />
    </div>
  );
}

/** SPEC Tab: 32 high, Body secondary; the active tab is Body/Medium with a 2 px ink underline. */
function PanelTab({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "-mb-px flex shrink-0 items-center border-b-2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "border-ink type-body-medium text-foreground"
          : "border-transparent type-body text-ink-secondary hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/**
 * Query details (frame 02n): what the last run was and where its time went.
 * Compile is LakeSpace's own work (parse, bind, policy), execute the engine round
 * trip and read rows the transfer of the result. Engine counters (rows
 * scanned, data read, peak memory) show when the engine reports them; LakeSpace
 * keeps no data cache, so there is no cache figure.
 */
function QueryDetails({
  result,
  role,
  executionId,
  startedAt,
  onAsk,
}: {
  result: QueryResponse | null;
  role: string;
  executionId: string | null;
  startedAt: number | null;
  onAsk: () => void;
}) {
  const [profileOpen, setProfileOpen] = useState(false);
  if (!result) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 type-body text-muted-foreground">
        Run a query to see its details
      </div>
    );
  }
  const database = result.context_database
    ? `${result.context_database}${result.context_schema ? `.${result.context_schema}` : ""}`
    : null;
  const queryId = result.engine_query_ids?.[0] ?? result.nova_execution_id ?? executionId;
  const started = startedAt
    ? `${new Date(startedAt).toDateString() === new Date().toDateString() ? "Today" : new Date(startedAt).toLocaleDateString()} ${new Date(startedAt).toLocaleTimeString([], { hour12: false })}`
    : null;
  const rows: Array<[string, React.ReactNode, boolean?]> = [
    ...(queryId ? ([["Query ID", queryId, true]] as Array<[string, string, boolean]>) : []),
    [
      "Status",
      <span
        key="status"
        className={cn(
          "inline-flex h-5 items-center gap-1.5 rounded-sm px-2 type-caption",
          result.success ? "bg-status-success-bg text-status-success" : "bg-status-danger-bg text-status-danger",
        )}
      >
        <span
          aria-hidden
          className={cn("size-1.5 rounded-full", result.success ? "bg-status-success" : "bg-status-danger")}
        />
        {result.success ? "Succeeded" : "Failed"}
      </span>,
    ],
    ["Run as", role || "No role", true],
    ...(database ? ([["Database", database, true]] as Array<[string, string, boolean]>) : []),
    ...(started ? ([["Started", started]] as Array<[string, string]>) : []),
    [
      result.columns.length ? "Rows returned" : "Rows affected",
      (result.columns.length ? result.row_count : result.affected_rows).toLocaleString(),
    ],
  ];
  const split = timeSplit(result);
  const total = Math.round(result.total_ms ?? result.elapsed_ms);
  // Queue shows when the engine reports the pool wait; Read rows when reading took time.
  const segments: Array<readonly [string, number, string]> = split
    ? [
        ["Compile", split.compile, "bg-chart-4"],
        ...(split.queue != null ? ([["Queue", split.queue, "bg-chart-2"]] as const) : []),
        ["Execute", split.execute, "bg-lake"],
        ...(split.queue == null || split.fetch > 0 ? ([["Read rows", split.fetch, split.queue != null ? "bg-chart-3" : "bg-chart-2"]] as const) : []),
      ]
    : [];
  const counters = statisticTiles(result.statistics);
  const stats: Array<[string, string]> = counters.length ? counters : [
    [result.columns.length ? "Rows returned" : "Rows affected", (result.columns.length ? result.row_count : result.affected_rows).toLocaleString()],
    ["Columns", result.columns.length.toLocaleString()],
    ["Total time", `${total.toLocaleString()} ms`],
    ["Statement", result.statement_kind ? result.statement_kind.toUpperCase() : "SQL"],
  ];
  return (
    <div className="flex min-h-0 flex-1 gap-6 overflow-auto px-4 py-3.5">
      <dl className="flex w-[340px] shrink-0 flex-col">
        {rows.map(([label, value, mono]) => (
          <div key={label} className="flex h-7 items-center gap-3">
            <dt className="w-28 shrink-0 type-body text-muted-foreground">{label}</dt>
            <dd className={cn("min-w-0 flex-1 truncate text-foreground", mono ? "type-mono" : "type-body")}>{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <h3 className="type-title-section text-foreground">Where the time went</h3>
        {split ? (
          <>
            <div className="flex h-2.5 overflow-hidden rounded-[5px] bg-muted" aria-hidden>
              {segments.map(([label, ms, tone]) => (
                <span key={label} className={cn("h-full", tone)} style={{ width: `${(ms / split.total) * 100}%` }} />
              ))}
            </div>
            <div className="flex flex-wrap gap-4">
              {segments.map(([label, ms, tone]) => (
                <span key={label} className="flex items-center gap-1.5 type-caption">
                  <span aria-hidden className={cn("size-2 rounded-[2px]", tone)} />
                  <span className="text-ink-secondary">{label}</span>
                  <span className="text-foreground tabular-nums">{ms.toLocaleString()} ms</span>
                </span>
              ))}
            </div>
          </>
        ) : (
          <p className="type-caption text-muted-foreground">This run did not report its time split.</p>
        )}
        <div className="flex overflow-hidden rounded-xl border border-border bg-surface">
          {stats.map(([label, value], index) => (
            <div key={label} className={cn("flex min-w-0 flex-1 flex-col gap-0.5 px-4 py-3", index > 0 && "border-l border-divider")}>
              <span className="type-caption text-muted-foreground">{label}</span>
              <span className="truncate type-title-page text-foreground tabular-nums">{value}</span>
            </div>
          ))}
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" onClick={() => setProfileOpen(true)}>
            <Activity />
            Open query profile
          </Button>
          <QueryProfileDialog open={profileOpen} onOpenChange={setProfileOpen} queryId={queryId} statistics={result.statistics} />
          {queryId ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                void navigator.clipboard.writeText(queryId);
                toast.success("Query ID copied");
              }}
            >
              <Copy />
              Copy query ID
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={onAsk}>
            <MessageSquare />
            Ask Astro why
          </Button>
        </div>
      </div>
    </div>
  );
}

const DatabaseExplorer = memo(function DatabaseExplorer({
  databases,
  expandedDatabases,
  expandedSchemas,
  onToggleDatabase,
  onToggleSchema,
  role,
  setSchemasByDatabase,
}: {
  databases: Array<{ name: string }>;
  expandedDatabases: Record<string, boolean>;
  expandedSchemas: Record<string, boolean>;
  onToggleDatabase: (name: string) => void;
  onToggleSchema: (key: string) => void;
  role?: string;
  setSchemasByDatabase: Dispatch<
    SetStateAction<Record<string, Array<{ name: string }>>>
  >;
}) {
  // A hosted warehouse (Snowflake) has the cloud glyph; other catalogs the database one (02).
  const hosted = useHostedCatalogs();
  return (
    <TablePopoverProvider>
      <div role="tree" aria-label="Database objects">
        <SidebarMenu className="gap-px">
          {databases.map((database) => (
            <DatabaseNode
              key={database.name}
              database={database.name}
              hosted={hosted.has(database.name)}
              expanded={expandedDatabases[database.name] ?? false}
              // Closed databases get one constant, so opening a schema
              // re-renders only the database that holds it.
              expandedSchemas={
                expandedDatabases[database.name] ? expandedSchemas : NO_EXPANDED
              }
              onToggleDatabase={onToggleDatabase}
              onToggleSchema={onToggleSchema}
              role={role}
              setSchemasByDatabase={setSchemasByDatabase}
            />
          ))}
        </SidebarMenu>
      </div>
    </TablePopoverProvider>
  );
});

const DatabaseNode = memo(function DatabaseNode({
  database,
  hosted = false,
  expanded,
  expandedSchemas,
  onToggleDatabase,
  onToggleSchema,
  role,
  setSchemasByDatabase,
}: {
  database: string;
  hosted?: boolean;
  expanded: boolean;
  expandedSchemas: Record<string, boolean>;
  onToggleDatabase: (name: string) => void;
  onToggleSchema: (key: string) => void;
  role?: string;
  setSchemasByDatabase: Dispatch<
    SetStateAction<Record<string, Array<{ name: string }>>>
  >;
}) {
  return (
    <Collapsible
      open={expanded}
      onOpenChange={() => onToggleDatabase(database)}
    >
      <SidebarMenuItem>
        <CollapsibleTrigger asChild>
          <button type="button" className={treeRow} style={treeIndent(0)}>
            <TreeChevron open={expanded} />
            {hosted ? (
              <Cloud className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Database className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">{database}</span>
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          {expanded ? (
            <DatabaseSchemas
              database={database}
              expandedSchemas={expandedSchemas}
              onToggleSchema={onToggleSchema}
              role={role}
              setSchemasByDatabase={setSchemasByDatabase}
            />
          ) : null}
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
});

/**
 * An open database's schemas. Its query exists only while the database is
 * open, instead of one idle query per listed database.
 */
function DatabaseSchemas({
  database,
  expandedSchemas,
  onToggleSchema,
  role,
  setSchemasByDatabase,
}: {
  database: string;
  expandedSchemas: Record<string, boolean>;
  onToggleSchema: (key: string) => void;
  role?: string;
  setSchemasByDatabase: Dispatch<
    SetStateAction<Record<string, Array<{ name: string }>>>
  >;
}) {
  const schemasQuery = useQuery<SchemaResponse>({
    queryKey: ["db-schemas", database, role],
    queryFn: () =>
      api.get<SchemaResponse>(
        `/objects/databases/${encodeURIComponent(database)}/schemas${role ? `?role=${encodeURIComponent(role)}` : ""}`,
      ),
  });

  useEffect(() => {
    if (schemasQuery.data) {
      setSchemasByDatabase((prev) =>
        prev[database] === schemasQuery.data.schemas
          ? prev
          : { ...prev, [database]: schemasQuery.data.schemas },
      );
    }
  }, [database, schemasQuery.data, setSchemasByDatabase]);

  return (
    <SidebarMenuSub className="mx-0 translate-x-0 gap-px border-l-0 px-0 py-px">
      {schemasQuery.data?.schemas.map((schema) => (
        <SchemaNode
          key={`${database}:${schema.name}`}
          database={database}
          schema={schema.name}
          expanded={expandedSchemas[`${database}:${schema.name}`] ?? false}
          onToggleSchema={onToggleSchema}
          role={role}
        />
      ))}
    </SidebarMenuSub>
  );
}

const SchemaNode = memo(function SchemaNode({
  database,
  schema,
  expanded,
  onToggleSchema,
  role,
}: {
  database: string;
  schema: string;
  expanded: boolean;
  onToggleSchema: (key: string) => void;
  role?: string;
}) {
  const schemaKey = `${database}:${schema}`;

  return (
    <Collapsible open={expanded} onOpenChange={() => onToggleSchema(schemaKey)}>
      <SidebarMenuItem>
        <CollapsibleTrigger asChild>
          <button type="button" className={treeRow} style={treeIndent(1)}>
            <TreeChevron open={expanded} />
            <Layers className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{schema}</span>
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          {expanded ? (
            <SchemaObjects database={database} schema={schema} role={role} />
          ) : null}
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
});

/** An open schema's objects; queried only while the schema is open. */
function SchemaObjects({
  database,
  schema,
  role,
}: {
  database: string;
  schema: string;
  role?: string;
}) {
  const treeQuery = useQuery<SchemaTreeResponse>({
    queryKey: ["schema-tree", database, schema, role],
    queryFn: () =>
      api.get<SchemaTreeResponse>(
        `/objects/databases/${encodeURIComponent(database)}/schemas/${encodeURIComponent(schema)}/tree${role ? `?role=${encodeURIComponent(role)}` : ""}`,
      ),
  });
  if (!treeQuery.data) return null;
  return (
    <SidebarMenuSub className="mx-0 translate-x-0 gap-px border-l-0 px-0 py-px">
      <ObjectGroup
        title="Tables"
        items={treeQuery.data.tables}
        database={database}
        schema={schema}
      />
      <ObjectGroup
        title="Views"
        items={treeQuery.data.views}
        database={database}
        schema={schema}
      />
      <ObjectGroup
        title="Materialized Views"
        items={treeQuery.data.materialized_views}
        database={database}
        schema={schema}
      />
      <ObjectGroup
        title="Stages"
        items={treeQuery.data.stages}
        database={database}
        schema={schema}
      />
    </SidebarMenuSub>
  );
}

function ObjectGroup({
  title,
  items,
  database,
  schema,
}: {
  title: string;
  items: Array<{ name: string }>;
  database: string;
  schema: string;
}) {
  const isTables = title === "Tables";
  // Tables start open, like the frame; the other groups open on demand.
  const [open, setOpen] = useState(isTables);
  if (!items.length) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <button type="button" className={treeRow} style={treeIndent(2)}>
          <TreeChevron open={open} />
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <span className="type-caption text-muted-foreground tabular-nums">
            {items.length}
          </span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-px pt-px">
        {items.map((item) => (
          <SidebarMenuSubItem
            key={item.name}
            draggable
            title="Drag into a notebook to add a preview query"
            onDragStart={(event) => {
              // A notebook turns this into a preview query; nothing is copied.
              event.dataTransfer.effectAllowed = "copy";
              event.dataTransfer.setData(
                NOVA_TABLE_MIME,
                JSON.stringify({ database, schema, name: item.name }),
              );
              event.dataTransfer.setData(
                "text/plain",
                [database, schema, item.name].filter(Boolean).join("."),
              );
            }}
          >
            {isTables ? (
              <TableItemWithPopover
                name={item.name}
                database={database}
                schema={schema}
                indent={treeIndent(3, true).paddingLeft}
              />
            ) : (
              <button type="button" className={treeRow} style={treeIndent(3, true)}>
                <Table2 className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{item.name}</span>
              </button>
            )}
          </SidebarMenuSubItem>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Database explorer rows share the file tree's geometry (kit `tree`). */
const treeRow =
  "flex h-6 w-full min-w-0 items-center gap-1.5 rounded-sm pr-2 text-left type-body text-ink-secondary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring";
function treeIndent(depth: number, leaf = false) {
  return { paddingLeft: 6 + depth * 14 + (leaf ? 18 : 0) };
}
function TreeChevron({ open }: { open: boolean }) {
  return (
    <ChevronRight
      aria-hidden
      className={cn(
        "size-3 shrink-0 text-muted-foreground transition-transform duration-200",
        open && "rotate-90",
      )}
    />
  );
}

/** Results body while a statement runs (frame 02o). */
function RunningResults({
  role,
  current,
  total,
  onCancel,
  onBackground,
}: {
  /** The role the statement runs as: its progress is the caller's statement under it. */
  role: string;
  current: number;
  total: number;
  onCancel: () => void;
  /** Folds the results panel away; the run goes on and its rows land there. */
  onBackground: () => void;
}) {
  const username = useAuthStore((state) => state.auth.user?.username ?? "");
  // The engine's running-statements list carries counters so far; other
  // engines report none, and the bar stays indeterminate.
  const active = useQuery({
    queryKey: ["workspaces", "running-progress"],
    queryFn: () => api.get<ActiveStatement[]>("/monitoring/queries/active"),
    refetchInterval: 1000,
    retry: false,
    staleTime: 0,
  });
  const progress = runningProgress(active.data, username, role);
  const line = progress ? progressLine(progress) : null;
  return (
    <div role="status" className="flex h-full flex-col items-center justify-center gap-2.5 p-4">
      <LoaderCircle aria-hidden className="size-5 animate-spin text-lake" />
      <span className="type-body-medium text-foreground">
        Running statement {current} of {total}
      </span>
      <div aria-hidden className="h-1.5 w-[320px] max-w-full overflow-hidden rounded-[3px] bg-muted">
        {line?.share != null ? (
          <div className="h-full rounded-[3px] bg-lake transition-[width]" style={{ width: `${line.share * 100}%` }} />
        ) : (
          <div className="h-full w-full rounded-[3px] bg-lake/60 motion-safe:animate-pulse" />
        )}
      </div>
      {line ? <span className="type-caption text-muted-foreground tabular-nums">{line.text}</span> : null}
      <div className="flex gap-2">
        <Button size="sm" variant="secondary" onClick={onCancel}>
          <X />
          Cancel query
        </Button>
        <Button size="sm" variant="ghost" onClick={onBackground}>
          Keep running in the background
        </Button>
      </div>
    </div>
  );
}

// Memoized: the page re-renders on every keystroke in the editor, and a large
// result or chart must not be redrawn when only the SQL text changed.
const QueryResults = memo(function QueryResults({
  fileId,
  queryResult,
  hiddenColumns,
  onHideColumn,
  onFilterColumn,
  onChartColumn,
  distribution = true,
  narrow = false,
}: {
  /** The SQL file the rows came from: its column formats (02q Format). */
  fileId?: string | null;
  queryResult: QueryResponse | null;
  /** In a group beside another (02s): the grid's narrow number columns. */
  narrow?: boolean;
  /** The value-range strip; a Run all shows each statement's rows without it (02y, 02z). */
  distribution?: boolean;
  hiddenColumns?: ReadonlySet<number>;
  onHideColumn?: (column: number) => void;
  onFilterColumn?: (column: number, anchor: HTMLElement) => void;
  onChartColumn?: (column: number) => void;
}) {
  const [page, setPage] = useState(1);
  const { formats: columnFormats, setFormat: setColumnFormat } = useColumnFormats(fileId ?? null);
  const [pageSize, setPageSize] = useState(100);
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    rowIdx: number;
    colIdx: number;
  } | null>(null);

  // Close context menu on click outside
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [ctxMenu]);

  function copyToClipboard(text: string) {
    navigator.clipboard.writeText(text);
    toast.success("Copied to clipboard");
  }

  function handleCellContext(
    e: React.MouseEvent,
    rowIdx: number,
    colIdx: number,
  ) {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ x: e.clientX, y: e.clientY, rowIdx, colIdx });
  }

  // Reset pagination on new results
  const prevRowCount = useRef(0);
  useEffect(() => {
    if (queryResult && queryResult.row_count !== prevRowCount.current) {
      setPage(1);
      setSortCol(null);
      prevRowCount.current = queryResult.row_count;
    }
  }, [queryResult]);

  if (!queryResult) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 p-4">
        <Play aria-hidden className="size-[18px] text-muted-foreground" />
        <span className="type-body text-muted-foreground">Run the query to see results</span>
        <kbd className="rounded-[5px] bg-muted px-1.5 type-caption text-muted-foreground">⌘↵</kbd>
      </div>
    );
  }

  if (!queryResult.success) {
    return (
      <div className="p-3">
        <div role="alert" className="flex gap-2.5 rounded-lg bg-status-danger-bg px-3.5 py-3">
          <CircleX aria-hidden className="mt-px size-4 shrink-0 text-status-danger" />
          <div className="flex min-w-0 flex-col gap-1">
            {queryErrorMessages(queryResult).map((message, i) => (
              <div key={i} className={i === 0 ? "type-body-medium text-foreground" : "type-caption text-ink-secondary"}>
                {message}
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (!queryResult.columns.length) {
    return (
      <div className="p-4 type-body text-foreground">
        Query completed. Affected rows: {queryResult.affected_rows.toLocaleString()}
      </div>
    );
  }

  // Sort rows
  const sortedRows =
    sortCol !== null
      ? [...queryResult.rows].sort((a, b) => {
          const av = a[sortCol],
            bv = b[sortCol];
          if (av === null && bv === null) return 0;
          if (av === null) return 1;
          if (bv === null) return -1;
          const cmp = av < bv ? -1 : av > bv ? 1 : 0;
          return sortDir === "asc" ? cmp : -cmp;
        })
      : queryResult.rows;

  // Paginate
  const totalPages = Math.max(1, Math.ceil(sortedRows.length / pageSize));
  const startIdx = (page - 1) * pageSize;
  const pageRows = sortedRows.slice(startIdx, startIdx + pageSize);

  // Warnings indicator (shown alongside data, not replacing it)
  const warningsBanner = queryResult.warnings?.length ? (
    <div className="border-b border-border bg-status-warning-bg px-3 py-2 type-caption text-warning-strong">
      {queryResult.warnings.map((w, i) => (
        <div key={i}>{w}</div>
      ))}
    </div>
  ) : null;
  const truncatedBanner = queryResult.truncated ? (
    <div className="border-b border-border bg-subtle px-3 py-2 type-caption text-muted-foreground">
      Showing the first {queryResult.row_count.toLocaleString()} rows. The
      query returned more; add a filter or LIMIT to see the rest.
    </div>
  ) : null;

  function handleSort(colIdx: number, direction?: "asc" | "desc") {
    if (direction) {
      setSortCol(colIdx);
      setSortDir(direction);
    } else if (sortCol === colIdx) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortCol(colIdx);
      setSortDir("asc");
    }
    setPage(1);
  }

  return (
    <div className="flex h-full flex-col">
      {warningsBanner}
      {truncatedBanner}
      <div className="min-h-0 flex-1 overflow-auto">
        {queryResult.vertical ? (
          <VerticalResult
            columns={queryResult.columns}
            rows={pageRows}
            firstRowNumber={startIdx + 1}
            onCellContextMenu={handleCellContext}
          />
        ) : (
          <ResultGrid
            columns={queryResult.columns}
            rows={pageRows}
            allRows={queryResult.rows}
            firstRowNumber={startIdx + 1}
            sortColumn={sortCol}
            sortDirection={sortDir}
            onSort={handleSort}
            onCellContextMenu={handleCellContext}
            distribution={distribution}
            narrow={narrow}
            columnTypes={queryResult.column_types}
            hiddenColumns={hiddenColumns}
            onHideColumn={onHideColumn}
            onFilterColumn={onFilterColumn}
            onChartColumn={onChartColumn}
            formats={columnFormats}
            onFormatColumn={fileId ? setColumnFormat : undefined}
          />
        )}
      </div>
      {/* Pagination: only when the rows need more than one page. */}
      {totalPages > 1 ? (
        <div className="flex h-8 shrink-0 items-center justify-between border-t border-border px-3 type-caption text-muted-foreground">
          <span className="tabular-nums">
            {(startIdx + 1).toLocaleString()}–
            {Math.min(startIdx + pageSize, sortedRows.length).toLocaleString()} of{" "}
            {sortedRows.length.toLocaleString()} rows
          </span>
          <div className="flex items-center gap-1.5">
            <select
              aria-label="Rows per page"
              className="h-[22px] rounded-sm border border-input bg-surface px-1.5 type-caption text-foreground"
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setPage(1);
              }}
            >
              <option value={25}>25 per page</option>
              <option value={50}>50 per page</option>
              <option value={100}>100 per page</option>
              <option value={250}>250 per page</option>
            </select>
            <span className="tabular-nums">
              Page {page} of {totalPages}
            </span>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Previous page"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              <ChevronLeft />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Next page"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              <ChevronRight />
            </Button>
          </div>
        </div>
      ) : null}
      {/* Right-click context menu */}
      {ctxMenu &&
        queryResult &&
        (() => {
          const { rowIdx, colIdx, x, y } = ctxMenu;
          const allRows = sortedRows;
          const cellVal = allRows[rowIdx]?.[colIdx];
          const row = allRows[rowIdx];
          const col = allRows.map((r) => r[colIdx]);
          const colName = queryResult.columns[colIdx];
          return (
            <div
              className="fixed z-[9999] min-w-[200px] rounded-lg border border-border bg-popover p-1 shadow-[0_8px_24px_rgb(24_24_27/0.1)]"
              style={{ left: x, top: y }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex h-7 items-center truncate px-2 type-caption text-muted-foreground">
                {colName} — Row {rowIdx + 1}
              </div>
              <button
                type="button"
                className="flex h-7 w-full items-center gap-2 rounded-sm px-2 type-body text-foreground hover:bg-muted"
                onClick={() => {
                  copyToClipboard(cellVal === null ? "NULL" : String(cellVal));
                  setCtxMenu(null);
                }}
              >
                <Copy className="size-3.5" /> Copy cell value
              </button>
              <button
                type="button"
                className="flex h-7 w-full items-center gap-2 rounded-sm px-2 type-body text-foreground hover:bg-muted"
                onClick={() => {
                  copyToClipboard(
                    row
                      .map((c) => (c === null ? "NULL" : String(c)))
                      .join("\t"),
                  );
                  setCtxMenu(null);
                }}
              >
                <Copy className="size-3.5" /> Copy row (TSV)
              </button>
              <button
                type="button"
                className="flex h-7 w-full items-center gap-2 rounded-sm px-2 type-body text-foreground hover:bg-muted"
                onClick={() => {
                  copyToClipboard(
                    col
                      .map((c) => (c === null ? "NULL" : String(c)))
                      .join("\n"),
                  );
                  setCtxMenu(null);
                }}
              >
                <Copy className="size-3.5" /> Copy column ({colName})
              </button>
              <div className="my-1 border-t border-divider" />
              <button
                type="button"
                className="flex h-7 w-full items-center gap-2 rounded-sm px-2 type-body text-foreground hover:bg-muted"
                onClick={() => {
                  const header = queryResult.columns.join("\t");
                  const body = allRows.map((r) =>
                    r.map((c) => (c === null ? "" : String(c))).join("\t"),
                  );
                  copyToClipboard([header, ...body].join("\n"));
                  setCtxMenu(null);
                }}
              >
                <Copy className="size-3.5" /> Copy all (CSV)
              </button>
            </div>
          );
        })()}
    </div>
  );
});

// ── Chart Visualization ─────────────────────────────────────────────
// Categorical series palette, read from tokens so dark mode stays correct.
// Literal calls keep each read inside the gate's A2 exemption.

function MonacoSqlEditor({
  value,
  readOnly = false,
  database,
  schema,
  role,
  onChange,
  onRun,
  onRunAll,
  onExplain,
  onAttachSelection,
  onCursorChange,
  problem,
  stepMarks,
  proposedRewrite,
  onApproveRewrite,
  onDenyRewrite,
  active = true,
}: {
  onCursorChange?: (cursor: { line: number; column: number }) => void;
  /** Where the last run failed: a red underline, a gutter dot and a hover card (02p). */
  problem?: (EngineProblem & { title: string; detail: string | null }) | null;
  /** Run all: a state mark beside each statement's first line (frames 02y, 02z). */
  stepMarks?: RunStep[] | null;
  value: string;
  readOnly?: boolean;
  database: string;
  schema: string;
  role: string;
  onChange: (value?: string) => void;
  onRun: () => void;
  onRunAll: () => void;
  onExplain: () => void;
  onAttachSelection: () => void;
  proposedRewrite: ProposedRewrite | null;
  /** Applies the suggestion, or only these of its changes. */
  onApproveRewrite: (hunks?: number[]) => void;
  onDenyRewrite: () => void;
  /** This editor belongs to the focused group: page commands act on it. */
  active?: boolean;
}) {
  const providerRef = useRef<{ dispose(): void } | null>(null);
  const completionRequestRef = useRef<{
    id: number;
    controller: AbortController;
  } | null>(null);
  const editorSettings = useEditorSettings();
  const onRunRef = useRef(onRun);
  onRunRef.current = onRun;
  const onRunAllRef = useRef(onRunAll);
  onRunAllRef.current = onRunAll;
  const onExplainRef = useRef(onExplain);
  onExplainRef.current = onExplain;
  const onAttachSelectionRef = useRef(onAttachSelection);
  onAttachSelectionRef.current = onAttachSelection;
  const onCursorChangeRef = useRef(onCursorChange);
  onCursorChangeRef.current = onCursorChange;
  const cursorListenerRef = useRef<{ dispose(): void } | null>(null);
  // Refs for completion provider — prevents stale closure (provider registered once at mount)
  const valueRef = useRef(value);
  valueRef.current = value;
  const databaseRef = useRef(database);
  databaseRef.current = database;
  const schemaRef = useRef(schema);
  schemaRef.current = schema;
  const roleRef = useRef(role);
  roleRef.current = role;
  const { resolvedTheme } = useTheme();

  // The mounted editor + its monaco namespace, kept so the diff effect and the
  // context-menu action created at mount can reach them without a re-mount.
  const editorRef = useRef<MonacoEditorInstance | null>(null);
  const selectionListenerRef = useRef<{ dispose(): void } | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  // Flips once `onMount` has handed us the namespace, so the theme effect below
  // also runs on the first paint instead of only on later theme toggles.
  const [monacoReady, setMonacoReady] = useState(false);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const rightClickSelectionRef = useRef<ReturnType<MonacoEditorInstance["getSelection"]>>(null);

  useEffect(() => {
    return () => {
      completionRequestRef.current?.controller.abort();
      providerRef.current?.dispose();
      selectionListenerRef.current?.dispose();
      selectionListenerRef.current = null;
      cursorListenerRef.current?.dispose();
      cursorListenerRef.current = null;
      // Another group's editor may hold the page commands; leave it.
      if (activeSqlEditorInstance && activeSqlEditorInstance === editorRef.current) {
        activeSqlEditorInstance = null;
        activeSqlSelection = null;
      }
    };
  }, []);

  // With two editor groups, the focused group's editor takes the page commands.
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const editor = editorRef.current;
    if (!active || !editor || activeSqlEditorInstance === editor) return;
    activeSqlEditorInstance = editor;
    const selection = editor.getSelection();
    activeSqlSelection = selection && !selection.isEmpty() ? selection : null;
  }, [active, monacoReady]);

  useEffect(() => {
    completionRequestRef.current?.controller.abort();
    completionRequestRef.current = null;
  }, [database, schema]);

  // Re-define and re-select the LakeSpace SQL theme on first mount and whenever the
  // resolved theme changes. `onMount` runs once, so without this the editor
  // keeps whatever was selected at mount and a later light/dark toggle never
  // repaints it.
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    const frame = requestAnimationFrame(() => {
      applyLakeSpaceSqlTheme(monaco, resolvedTheme === "dark");
    });
    return () => cancelAnimationFrame(frame);
  }, [resolvedTheme, monacoReady]);

  /**
   * Paints the proposed rewrite into the editor: replaced original lines in
   * red, proposed lines in green, inserted as whole-line decorations with a
   * margin marker so an empty proposed line still shows. Partial-line rewrites
   * naturally produce single-line hunks, so only the changed lines light up.
   */
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;

    const collection = editor.createDecorationsCollection();
    if (!proposedRewrite) {
      collection.clear();
      return () => collection.clear();
    }

    const decorations: import("monaco-editor").editor.IModelDeltaDecoration[] =
      [];
    for (const hunk of proposedRewrite.hunks) {
      // An insert has no original lines to mark red; its proposed lines are
      // shown in the overlay. Replace/delete light up the original range.
      if (hunk.kind === "insert") continue;
      decorations.push({
        range: new monaco.Range(hunk.startLine, 1, hunk.endLine, 1),
        options: {
          isWholeLine: true,
          className: "lakespace-rewrite-old-line",
          linesDecorationsClassName: "lakespace-rewrite-old-gutter",
        },
      });
    }

    collection.set(decorations);
    return () => collection.clear();
  }, [proposedRewrite]);

  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !problem) return;
    const model = editor.getModel();
    if (!model) return;
    // The statement may sit lower in the file than the line the engine counted.
    const text = model.getValue();
    const ref = problem.column_ref ?? problem.table_ref;
    let line = problem.line;
    if (ref && !model.getLineContent(Math.min(line, model.getLineCount())).includes(ref)) {
      const found = text.split("\n").findIndex((content) => content.includes(ref));
      if (found >= 0) line = found + 1;
    }
    if (line > model.getLineCount()) return;
    const content = model.getLineContent(line);
    const start = ref && content.includes(ref) ? content.indexOf(ref) + 1 : problem.column;
    const end = ref && content.includes(ref) ? start + ref.length : Math.max(problem.endColumn, start + 1);
    const collection = editor.createDecorationsCollection([
      {
        range: new monaco.Range(line, start, line, end),
        options: {
          inlineClassName: "lakespace-problem-underline",
          // One card: the title, then the hint in muted text (02p).
          hoverMessage: {
            value: `**${problem.title}**${problem.detail ? `\n\n${problem.detail}` : ""}`,
          },
        },
      },
      // In a Run all the failed step's gutter mark already shows the problem (02z).
      ...(stepMarks?.length
        ? []
        : [
            {
              range: new monaco.Range(line, 1, line, 1),
              options: { isWholeLine: true, linesDecorationsClassName: "lakespace-problem-dot" },
            },
          ]),
    ]);
    return () => collection.clear();
  }, [problem, stepMarks]);

  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !stepMarks?.length) return;
    const model = editor.getModel();
    if (!model) return;
    const collection = editor.createDecorationsCollection(
      stepMarks
        .filter((step) => step.line <= model.getLineCount())
        .map((step, index) => ({
          range: new monaco.Range(step.line, 1, step.line, 1),
          options: {
            lineNumberClassName: `lakespace-step lakespace-step-${step.state}`,
            lineNumberHoverMessage: { value: `Query ${index + 1}: ${step.state.replace("-", " ")}` },
          },
        })),
    );
    return () => collection.clear();
  }, [stepMarks]);

  // Colour tokens for the diff decorations live here because Monaco injects
  // them outside the module CSS scope.
  useEffect(() => {
    const styleId = "lakespace-rewrite-diff-styles";
    if (document.getElementById(styleId)) return;
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      .lakespace-rewrite-old-line { background: color-mix(in srgb, var(--destructive) 14%, transparent); }
      .lakespace-rewrite-old-gutter { border-left: 3px solid var(--destructive); }
      .lakespace-rewrite-new-line { background: color-mix(in srgb, var(--success) 14%, transparent); }
      .lakespace-rewrite-new-gutter { border-left: 3px solid var(--success); }
      .lakespace-problem-underline { text-decoration: underline 2px var(--status-danger); text-underline-offset: 3px; }
      ${STEP_MARK_STYLES}
      /* Line numbers end 36 px into the editor and the code starts 16 px later (frame 02). */
      .lakespace-sql-editor .monaco-editor .margin-view-overlays .line-numbers { width: 36px !important; }
      /* The problem card (02p): 260 px, 8/10 px padding, 2 px between its caption lines, 5 px under the line. */
      .lakespace-sql-editor .monaco-editor .monaco-hover { width: 260px !important; max-width: none !important; margin: 4px 0 0 -1px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-surface); box-shadow: var(--shadow-popover); color: var(--foreground); }
      .lakespace-sql-editor .monaco-editor .monaco-hover .hover-row .hover-contents { padding: 8px 10px !important; }
      .lakespace-sql-editor .monaco-editor .monaco-hover .markdown-hover p { margin: 0; font-family: var(--font-sans); font-size: 11px; line-height: 14px; }
      .lakespace-sql-editor .monaco-editor .monaco-hover .markdown-hover p + p { margin-top: 2px; color: var(--muted-foreground); }
      .lakespace-sql-editor .monaco-editor .monaco-hover .markdown-hover strong { font-weight: 500; }
      .lakespace-problem-dot::after { content: ""; position: absolute; left: -14px; top: 6px; width: 6px; height: 6px; border-radius: 9999px; background: var(--status-danger); }
    `;
    document.head.appendChild(style);
  }, []);

  async function provideCompletions(
    textUntilPosition: string,
    signal?: AbortSignal,
  ): Promise<CompletionResponse["items"]> {
    const curValue = valueRef.current;
    const curDb = databaseRef.current;
    const curSchema = schemaRef.current;
    const curRole = roleRef.current;

    // @stage context is exclusive: never mix stage suggestions with SQL
    // relations, keywords, or Monaco word-based suggestions.
    const stageContext = extractStageCompletionContext(textUntilPosition);
    if (stageContext) {
      const response = await api.get<CompletionResponse>(
        buildStageCompletionPath(curDb, stageContext),
        signal,
      );
      return response.items;
    }

    const relationContext = extractRelationCompletionContext(textUntilPosition);
    if (relationContext?.type === "database") {
      const [databases, objects] = await Promise.all([
        api.get<CompletionResponse>(
          `/query/completions?kind=database&role=${encodeURIComponent(curRole)}&prefix=${encodeURIComponent(relationContext.prefix)}`,
          signal,
        ),
        api.get<CompletionResponse>(
          `/query/completions?kind=object&database=${encodeURIComponent(curDb)}&schema=${encodeURIComponent(curSchema)}&role=${encodeURIComponent(curRole)}&prefix=${encodeURIComponent(relationContext.prefix)}`,
          signal,
        ),
      ]);
      return dedupeCompletionItems([...databases.items, ...objects.items]);
    }

    if (relationContext?.type === "schema") {
      // `sales_db.re` names a database of the current catalog (tables first,
      // 02r) or a catalog of its own (its databases); offer both.
      const [objects, schemas] = await Promise.all([
        api
          .get<CompletionResponse>(
            `/query/completions?kind=object&database=${encodeURIComponent(relationContext.database)}&role=${encodeURIComponent(curRole)}&prefix=${encodeURIComponent(relationContext.prefix)}`,
            signal,
          )
          .catch(() => ({ items: [] }) as CompletionResponse),
        api.get<CompletionResponse>(
          `/query/completions?kind=schema&database=${encodeURIComponent(relationContext.database)}&role=${encodeURIComponent(curRole)}&prefix=${encodeURIComponent(relationContext.prefix)}`,
          signal,
        ),
      ]);
      // Functions follow the tables and views (02r).
      const functions = await functionCompletions(relationContext.prefix);
      return dedupeCompletionItems([...objects.items, ...functions, ...schemas.items]);
    }

    if (relationContext?.type === "object") {
      const response = await api.get<CompletionResponse>(
        `/query/completions?kind=object&database=${encodeURIComponent(relationContext.database)}&schema=${encodeURIComponent(relationContext.schema)}&role=${encodeURIComponent(curRole)}&prefix=${encodeURIComponent(relationContext.prefix)}`,
        signal,
      );
      return response.items;
    }

    const aliasMatch = textUntilPosition.match(/([A-Za-z_][\w]*)\.$/);
    if (aliasMatch) {
      const tableName = resolveAliasTable(curValue, aliasMatch[1]);
      if (tableName) {
        const response = await api.get<CompletionResponse>(
          `/query/completions?kind=column&database=${encodeURIComponent(curDb)}&role=${encodeURIComponent(curRole)}&table=${encodeURIComponent(tableName)}`,
          signal,
        );
        return response.items;
      }
    }

    const objectMatch = textUntilPosition.match(
      /\b(FROM|JOIN|UPDATE|INTO|TABLE)\s+([A-Za-z0-9_]*)$/i,
    );
    if (objectMatch) {
      const response = await api.get<CompletionResponse>(
        `/query/completions?kind=object&database=${encodeURIComponent(curDb)}&role=${encodeURIComponent(curRole)}&prefix=${encodeURIComponent(objectMatch[2] ?? "")}`,
        signal,
      );
      return response.items;
    }

    // Expression context: suggest columns from tables in FROM/JOIN scope
    const expressionKeywords =
      /\b(?:SELECT|WHERE|AND|OR|ON|HAVING|GROUP\s+BY|ORDER\s+BY|SET|WHEN|THEN|ELSE)\s/i;
    if (expressionKeywords.test(textUntilPosition) && curDb) {
      const tables = extractTablesInScope(curValue);
      if (tables.length > 0) {
        // Fetch columns from all in-scope tables (limit to 5 to avoid too many requests)
        const limitedTables = tables.slice(0, 5);
        const allColumnItems: CompletionResponse["items"] = [];
        const fetches = limitedTables.map(async ({ tableName }) => {
          try {
            const response = await api.get<CompletionResponse>(
              `/query/completions?kind=column&database=${encodeURIComponent(curDb)}&role=${encodeURIComponent(curRole)}&table=${encodeURIComponent(tableName)}`,
              signal,
            );
            return response.items;
          } catch {
            return [];
          }
        });
        const results = await Promise.all(fetches);
        for (const items of results) {
          allColumnItems.push(...items);
        }
        // Deduplicate column labels
        const seenCols = new Set<string>();
        const uniqueCols = allColumnItems.filter((item) => {
          if (seenCols.has(item.label)) return false;
          seenCols.add(item.label);
          return true;
        });
        // Merge with keyword suggestions
        const keywordItems = SQL_KEYWORDS.filter((keyword) =>
          keyword
            .toLowerCase()
            .startsWith(lastWord(textUntilPosition).toLowerCase()),
        ).map((keyword) => ({ label: keyword, type: "keyword" }));
        const functions = await functionCompletions(lastWord(textUntilPosition));
        return [...uniqueCols, ...functions, ...keywordItems];
      }
    }

    const keywords = SQL_KEYWORDS.filter((keyword) =>
      keyword
        .toLowerCase()
        .startsWith(lastWord(textUntilPosition).toLowerCase()),
    ).map((keyword) => ({ label: keyword, type: "keyword" }));
    return [...keywords, ...(await functionCompletions(lastWord(textUntilPosition)))];
  }

  function handleMount(
    editor: Parameters<
      NonNullable<ComponentProps<typeof Editor>["onMount"]>
    >[0],
    monaco: Monaco,
  ) {
    if (activeRef.current) activeSqlEditorInstance = editor;
    editorRef.current = editor;
    monacoRef.current = monaco;
    setMonacoReady(true);
    // Remember the last non-empty selection. Clicking the Run button blurs the
    // editor and collapses the live selection, which would otherwise make the
    // fallback in `getSqlForExecution` run the whole buffer instead of the
    // highlighted text.
    selectionListenerRef.current?.dispose();
    if (activeRef.current) activeSqlSelection = null;
    selectionListenerRef.current = editor.onDidChangeCursorSelection(
      (event) => {
        if (activeSqlEditorInstance !== editor) return;
        activeSqlSelection = event.selection.isEmpty() ? null : event.selection;
      },
    );
    // The status bar shows the cursor position (RULES 10).
    cursorListenerRef.current?.dispose();
    cursorListenerRef.current = editor.onDidChangeCursorPosition((event) =>
      onCursorChangeRef.current?.({
        line: event.position.lineNumber,
        column: event.position.column,
      }),
    );
    // Define and select the LakeSpace SQL themes (shared with the version preview).
    applyLakeSpaceSqlTheme(monaco, resolvedTheme === "dark");

    providerRef.current?.dispose();
    providerRef.current = monaco.languages.registerCompletionItemProvider(
      "sql",
      {
        triggerCharacters: ["@", ".", " "],
        provideCompletionItems: async (
          model: Parameters<
            Monaco["languages"]["registerCompletionItemProvider"]
          >[1] extends {
            provideCompletionItems: infer T;
          }
            ? T extends (...args: infer A) => unknown
              ? A[0]
              : never
            : never,
          position: Parameters<
            Monaco["languages"]["registerCompletionItemProvider"]
          >[1] extends {
            provideCompletionItems: infer T;
          }
            ? T extends (...args: infer A) => unknown
              ? A[1]
              : never
            : never,
        ) => {
          // Each editor registers this provider; only its own file's model is answered,
          // or two open editors would list every suggestion twice.
          if (model !== editorRef.current?.getModel()) return { suggestions: [] };
          const textUntilPosition = model.getValueInRange({
            startLineNumber: 1,
            startColumn: 1,
            endLineNumber: position.lineNumber,
            endColumn: position.column,
          });
          completionRequestRef.current?.controller.abort();
          const request = {
            id: (completionRequestRef.current?.id ?? 0) + 1,
            controller: new AbortController(),
          };
          completionRequestRef.current = request;

          try {
            const items = await provideCompletions(
              textUntilPosition,
              request.controller.signal,
            );
            if (completionRequestRef.current?.id !== request.id) {
              return { suggestions: [] };
            }

            const stageContext =
              extractStageCompletionContext(textUntilPosition);
            const stageRange = stageContext
              ? getStageCompletionReplacementRange(
                  position.lineNumber,
                  position.column,
                  stageContext,
                )
              : undefined;

            // Tables and views name their database, so the details panel
            // can list their columns (02r).
            const relation = extractRelationCompletionContext(textUntilPosition);
            const relationDatabase =
              relation?.type === "schema"
                ? relation.database
                : relation?.type === "object"
                  ? relation.schema
                  : schemaRef.current || databaseRef.current;
            return {
              suggestions: items.map((item) => ({
                label:
                  getStageCompletionKind(item) === "file"
                    ? {
                        label: item.label,
                        description: getStageFileExtension(item) ?? "FILE",
                      }
                    : item.type === "object" && item.detail
                      ? { label: item.label, description: item.detail }
                      : item.label,
                ...lakespaceCompletionFields(item, {
                  catalog: relation?.type === "object" ? relation.database : databaseRef.current,
                  database: relationDatabase,
                }),
                kind:
                  item.type === "object" && item.detail === "view"
                    ? monaco.languages.CompletionItemKind.Interface
                    : item.type === "object" && item.detail?.includes("view")
                      ? monaco.languages.CompletionItemKind.Interface
                      : item.type === "object"
                        ? monaco.languages.CompletionItemKind.Struct
                        : item.type === "keyword"
                    ? monaco.languages.CompletionItemKind.Keyword
                    : item.type === "database"
                      ? monaco.languages.CompletionItemKind.Module
                      : item.type === "schema"
                        ? monaco.languages.CompletionItemKind.Folder
                        : item.type === "object"
                          ? monaco.languages.CompletionItemKind.Field
                          : item.type === "column"
                            ? monaco.languages.CompletionItemKind.Field
                            : getStageCompletionKind(item) === "stage"
                              ? monaco.languages.CompletionItemKind.Module
                              : getStageCompletionKind(item) === "folder"
                                ? monaco.languages.CompletionItemKind.Folder
                                : getStageCompletionKind(item) === "file"
                                  ? monaco.languages.CompletionItemKind.File
                                  : monaco.languages.CompletionItemKind
                                      .Variable,
                insertText: getStageCompletionInsertText(item),
                sortText:
                  item.type === "stage" ||
                  item.type === "stage_folder" ||
                  item.type === "stage_file"
                    ? getStageCompletionSortText(item)
                    : // Tables and views first, then functions (02r).
                      `${item.type === "object" ? 0 : item.type === "function" ? 1 : 2}${item.label}`,
                detail:
                  item.type === "object" || item.type === "function"
                    ? undefined
                    : item.type === "stage" ||
                  item.type === "stage_folder" ||
                  item.type === "stage_file"
                    ? formatStageCompletionDetail(item)
                    : item.detail,
                range:
                  item.type === "stage" ||
                  item.type === "stage_folder" ||
                  item.type === "stage_file"
                    ? stageRange
                    : undefined,
                command: shouldTriggerStageSuggestions(item)
                  ? {
                      id: "editor.action.triggerSuggest",
                      title: "Show stage contents",
                    }
                  : undefined,
              })),
            };
          } catch {
            return { suggestions: [] };
          }
        },
      },
    );

    // SQL Formatting — Format Document + Format Selection
    monaco.languages.registerDocumentFormattingEditProvider("sql", {
      provideDocumentFormattingEdits(model: any) {
        try {
          const formatted = formatSql(model.getValue());
          return [{ range: model.getFullModelRange(), text: formatted }];
        } catch {
          return [];
        }
      },
    });
    monaco.languages.registerDocumentRangeFormattingEditProvider("sql", {
      provideDocumentRangeFormattingEdits(model: any, range: any) {
        try {
          const text = model.getValueInRange(range);
          const formatted = formatSql(text);
          return [{ range, text: formatted }];
        } catch {
          return [];
        }
      },
    });
    // ⇧⌥F formats (the menu's shortcut); ⇧⌘F stays for earlier habits
    editor.addAction({
      id: "format-sql",
      label: "Format SQL",
      keybindings: [
        monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF,
        monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyF,
      ],
      run: (ed) => {
        ed.getAction("editor.action.formatDocument")?.run();
      },
    });

    // "Ask Astro" (frame 02w) in the editor's right-click menu, in the navigation
    // group so it sits above the native clipboard entries.
    editor.addAction({
      id: "attach-to-nova",
      label: "Ask Astro",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1,
      run: () => {
        onAttachSelectionRef.current();
      },
    });

    // Ctrl/Cmd+Enter to run query — DOM listener is more reliable than
    // Monaco's addCommand which can be swallowed by the keybinding service
    const editorDomNode = editor.getDomNode();
    if (editorDomNode) {
      const handler = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          // Shift runs every statement; plain runs the current one.
          if (e.shiftKey) onRunAllRef.current();
          else onRunRef.current();
        } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === "Enter") {
          // ⌥↵ runs the selection (the menu's "Run selection").
          if (!(editor.getSelection()?.isEmpty() ?? true)) {
            e.preventDefault();
            e.stopPropagation();
            onRunRef.current();
          }
        } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "e") {
          e.preventDefault();
          e.stopPropagation();
          onExplainRef.current();
        }
      };
      editorDomNode.addEventListener("keydown", handler, true);
    }
  }

  return (
    <div
      className="lakespace-sql-editor relative h-full min-h-0"
      onPointerDownCapture={(event) => {
        // Monaco moves the caret on a right click once its own menu is off;
        // keep the selection the person right-clicked inside (02w).
        if (event.button === 2) rightClickSelectionRef.current = editorRef.current?.getSelection() ?? null;
      }}
      onContextMenu={(event) => {
        // 02w: LakeSpace's menu in place of Monaco's.
        event.preventDefault();
        const kept = rightClickSelectionRef.current;
        const at = editorRef.current?.getTargetAtClientPoint(event.clientX, event.clientY)?.position;
        if (kept && !kept.isEmpty() && at && kept.containsPosition(at)) editorRef.current?.setSelection(kept);
        rightClickSelectionRef.current = null;
        const box = event.currentTarget.getBoundingClientRect();
        setMenuAt({ x: event.clientX - box.left, y: event.clientY - box.top });
      }}
      onKeyDown={(event) => {
        // Escape dismisses Astro's suggestion, unless the editor used the key
        // itself (closing its own suggestion list).
        if (
          event.key === "Escape" &&
          proposedRewrite &&
          !event.defaultPrevented
        )
          onDenyRewrite();
      }}
    >
      {monacoReady && editorRef.current ? (
        <EditorContextMenu
          editor={editorRef.current}
          anchor={menuAt}
          onClose={() => setMenuAt(null)}
          onAskAstro={() => onAttachSelectionRef.current()}
          onRunSelection={() => onRunRef.current()}
          schema={schema}
          readOnly={readOnly}
        />
      ) : null}
      <Editor
        height="100%"
        language="sql"
        theme={resolvedTheme === "dark" ? "lakespace-dark" : "lakespace-light"}
        value={value}
        onChange={onChange}
        onMount={handleMount}
        options={{
          readOnly,
          minimap: { enabled: false },
          hover: { above: false },
          fontSize: editorSettings.fontSize,
          lineNumbers: editorSettings.lineNumbers ? "on" : "off",
          fontFamily:
            "'Geist Mono', ui-monospace, monospace",
          // ">=" stays two characters, as typed and as the engine reads it.
          fontLigatures: false,
          fontWeight: "400",
          lineHeight: editorSettings.fontSize + 7,
          lineNumbersMinChars: 5,
          lineDecorationsWidth: 19,
          glyphMargin: false,
          folding: false,
          guides: { indentation: false },
          automaticLayout: true,
          wordWrap: editorSettings.wordWrap ? "on" : "off",
          wordBasedSuggestions: "off",
          suggest: {
            showWords: false,
          },
          // The frames draw the word at the caret without an occurrence box (02r).
          occurrencesHighlight: "off",
          suggestOnTriggerCharacters: true,
          scrollBeyondLastLine: false,
          // The current line has the lake tint (RULES 10).
          renderLineHighlight: "line",
          overviewRulerBorder: false,
          hideCursorInOverviewRuler: true,
          padding: { top: 10, bottom: 12 },
          contextmenu: false,
          // The frames draw a selection without whitespace dots (02w).
          renderWhitespace: "none",
        }}
      />
      {monacoReady && editorRef.current ? <SqlCompletionPopover editor={editorRef.current} role={role} /> : null}
      {proposedRewrite ? (
        // Frame 02b: the review takes the editor's place until every change is decided.
        <div className="absolute inset-0 z-10">
          <InlineRewriteReview rewrite={proposedRewrite} onRejectAll={onDenyRewrite} onAccept={onApproveRewrite} />
        </div>
      ) : null}
    </div>
  );
}

function dedupeCompletionItems(items: CompletionResponse["items"]) {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.type}:${item.label}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extractRelationCompletionContext(
  text: string,
):
  | { type: "database"; prefix: string }
  | { type: "schema"; database: string; prefix: string }
  | { type: "object"; database: string; schema: string; prefix: string }
  | null {
  const objectMatch = text.match(
    /\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]*)$/i,
  );
  if (objectMatch) {
    return {
      type: "object",
      database: objectMatch[1],
      schema: objectMatch[2],
      prefix: objectMatch[3] ?? "",
    };
  }

  const schemaMatch = text.match(
    /\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+([A-Za-z0-9_]+)\.([A-Za-z0-9_]*)$/i,
  );
  if (schemaMatch) {
    return {
      type: "schema",
      database: schemaMatch[1],
      prefix: schemaMatch[2] ?? "",
    };
  }

  const databaseMatch = text.match(
    /\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+([A-Za-z0-9_]*)$/i,
  );
  if (databaseMatch) {
    return {
      type: "database",
      prefix: databaseMatch[1] ?? "",
    };
  }

  return null;
}

function resolveAliasTable(sql: string, alias: string) {
  const regex =
    /\b(?:FROM|JOIN)\s+([A-Za-z0-9_.`]+)(?:\s+(?:AS\s+)?([A-Za-z0-9_]+))?/gi;
  let match: RegExpExecArray | null = regex.exec(sql);
  while (match) {
    if (match[2] === alias) {
      return match[1].replace(/`/g, "").split(".").pop() ?? null;
    }
    match = regex.exec(sql);
  }
  return null;
}

function extractTablesInScope(
  sql: string,
): Array<{ tableName: string; alias: string | null }> {
  const regex =
    /\b(?:FROM|JOIN)\s+([A-Za-z0-9_.`]+)(?:\s+(?:AS\s+)?([A-Za-z0-9_]+))?/gi;
  const tables: Array<{ tableName: string; alias: string | null }> = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null = regex.exec(sql);
  while (match) {
    const raw = match[1].replace(/`/g, "");
    const tableName = raw.split(".").pop() ?? raw;
    const alias = match[2] ?? null;
    if (!seen.has(tableName)) {
      seen.add(tableName);
      tables.push({ tableName, alias });
    }
    match = regex.exec(sql);
  }
  return tables;
}

function lastWord(text: string) {
  return text.split(/\s+/).pop() ?? "";
}

/** "Saved by Sara M. · 14:32" today, "Saved by Sara M. · Yesterday" before (02g). */
function SavedBy({ name, at }: { name: string; at: string }) {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  const when = today
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })
    : formatHistoryTime(at);
  return <>{`Saved by ${name} · ${when}`}</>;
}

/** "Saved 2 min ago", "Saved just now" (frames 02, 02p); kept current each minute. */
function SavedWhen({ at }: { at: string | null | undefined }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!at) return <>Saved</>;
  const when = formatHistoryTime(at, now);
  return <>{`Saved ${when === "Just now" ? "just now" : when}`}</>;
}
