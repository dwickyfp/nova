import type { QueryStatistics } from "./query-progress";

export type WorkspaceEntry = {
  id: string;
  name: string;
  parent_path: string;
  path: string;
  entry_type: "file" | "folder";
  size_bytes: number;
  /** When the file was last saved, by anyone. */
  updated_at?: string | null;
};

export type WorkspaceTreeResponse = {
  root_name: string;
  /** The workspace this tree belongs to, with the person's permission there. */
  space?: import("./explorer/api").WorkspaceSpace;
  entries: WorkspaceEntry[];
  open_tabs: string[];
  /** Open tabs the person pinned; absent from servers before pinning was saved. */
  pinned_tabs?: string[];
  active_tab: string | null;
  sidebar_collapsed: boolean;
  /** Added with the Stage B assistant field; absent until that lands. */
  assistant_collapsed?: boolean;
  defaults: {
    database?: string | null;
    schema?: string | null;
    role?: string | null;
  };
};

export type WorkspaceFileResponse = {
  entry: WorkspaceEntry;
  content: string;
  space?: import("./explorer/api").WorkspaceSpace;
};

export type QueryContextResponse = {
  roles: string[];
  databases: string[];
  schemas: string[];
  defaults: {
    database?: string | null;
    schema?: string | null;
    role?: string | null;
  };
};

export type QueryResponse = {
  success: boolean;
  /** The database the session is in once this statement ran (USE moves it). */
  context_database?: string | null;
  context_schema?: string | null;
  columns: string[];
  rows: Array<Array<string | number | boolean | null>>;
  row_count: number;
  affected_rows: number;
  elapsed_ms: number;
  /** The SQL type of each column ("BIGINT", "DECIMAL(18,2)"); empty when unknown. */
  column_types?: string[];
  /** The whole run as LakeSpace measured it, and its parts: LakeSpace's own work
   * (parse, bind, policy), the engine round trip, and reading rows. */
  total_ms?: number | null;
  lakespace_ms?: number | null;
  engine_roundtrip_ms?: number | null;
  fetch_ms?: number | null;
  /** Of the engine round trip, the wait for a place in the workload pool; absent when not reported. */
  queue_ms?: number | null;
  lakespace_execution_id?: string | null;
  engine_query_ids?: string[];
  /** Engine counters for the run (LakeSpace engine only); absent elsewhere. */
  statistics?: QueryStatistics | null;
  original_sql: string;
  executed_sql: string;
  warnings: string[];
  destructive?: boolean;
  needs_confirmation?: boolean;
  /** More rows exist than the worksheet's row limit returned. */
  truncated?: boolean;
  /** The statement ended with `\G`: show one record per block. */
  vertical?: boolean;
  /** Engine or pipeline error text when `success` is false. */
  error?: string | null;
  error_code?: string | null;
  /** The LakeSpace engine's own error when it refused or failed the statement. */
  engine_error?: EngineError | null;
  statement_kind?: string | null;
  effects?: Record<string, boolean> | null;
  execution_failure?: {
    atomicity: string;
    completed_steps: number[];
    failed_step: number | null;
    outcome: string;
    partial_effects_possible: boolean;
  } | null;
};

/** The engine's code (`LAKESPACE_INVALID_PROPERTY`), SQLSTATE, message, fix and position. */
export type EngineError = {
  code: string;
  sqlstate?: string | null;
  message: string;
  hint?: string | null;
  line?: number | null;
  column?: number | null;
};

export type SchemaResponse = {
  schemas: Array<{ name: string }>;
};

export type SchemaTreeResponse = {
  database: string;
  schema: string;
  tables: Array<{ name: string; type: string }>;
  views: Array<{ name: string; type: string }>;
  materialized_views: Array<{ name: string; type: string }>;
  stages: Array<{ id: string; name: string; type: string }>;
};

export type WorkspaceTabState = {
  id: string;
  title: string;
  content: string;
  savedContent: string;
  database: string;
  schema: string;
  role: string;
  loaded: boolean;
  /** In a workspace shared with this person to view only: no edits, no saves. */
  readOnly?: boolean;
};

export type HistoryItem = {
  query_id: string;
  event_time: string;
  sql_text: string;
  status: string;
  duration_ms: number | null;
  rows_affected: number | null;
  error_message: string | null;
  file_id: string | null;
  database_name: string | null;
  schema_name: string | null;
};

export type HistoryResponse = {
  items: HistoryItem[];
  total: number;
};

export type FileVersion = {
  id: string;
  entry_id: string;
  version: number;
  size_bytes: number;
  etag: string | null;
  created_at: string | null;
  /** Who saved the change that replaced this content, and the role active then. */
  edited_by?: string | null;
  edited_role?: string | null;
  /** The editor's preferred name (members of the workspace only). */
  edited_by_name?: string | null;
  /** "astro" when the save accepted an Astro suggestion. */
  edit_source?: "person" | "astro";
};

/** Something that happened in a workspace besides a content save (frame 02g). */
export type WorkspaceEvent = {
  id: number;
  entry_id: string | null;
  event_type: "created" | "renamed" | "moved" | "deleted" | "shared" | "access" | "unshared";
  actor: string;
  actor_name?: string | null;
  actor_role?: string | null;
  detail: {
    name?: string;
    path?: string;
    type?: string;
    from?: string;
    from_path?: string;
    kind?: "role" | "user";
    principal?: string;
    permission?: "view" | "edit";
  };
  created_at: string | null;
};

export type FileVersionsResponse = {
  versions: FileVersion[];
};

export type FileVersionResponse = {
  version: FileVersion;
  content: string;
};
