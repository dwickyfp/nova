export type ExplorerNodeType =
  | 'catalog'
  | 'database'
  | 'group'
  | 'table'
  | 'view'
  | 'materialized_view'
  | 'function'
  | 'pipe'
  | 'stream'
  | 'routine_load'
  | 'stage'
  | 'task'
  | 'entity'
  | 'semantic_view'
  | 'feature_view'

export type ExplorerNode = {
  id: string
  label: string
  type: ExplorerNodeType
  path: string[]
  metadata: Array<{ label: string; value: string }>
  children?: ExplorerNode[]
  /** Database name for lazy-load nodes */
  database?: string
  /** Catalog a database node belongs to; external databases need this to list tables */
  catalog?: string
  /** For a group node: the kind of object it lists, which picks its icon. */
  kind?: ExplorerNodeType
}

// API response types
export type CatalogInfo = {
  name: string
  type: string
  comment: string | null
  databases: string[]
  /** Created through LakeSpace; only these can be dropped from the UI. */
  managed?: boolean
  /** Who first recorded it in the LakeSpace Catalog: `nova` or `engine`. */
  source?: string | null
  /** Outcome of the last metadata sync: `ok` or `error`. */
  sync_status?: string | null
  last_sync_at?: string | null
  /** The system the catalog reads: `internal` (LakeSpace), `postgres`, `snowflake`, ... */
  source_type?: string
  source_label?: string
  /** Explorer groups the catalog shows, in order (`tables`, `views`, ...). */
  object_groups?: string[]
  /** How the catalog's connection signs in ("password", "access token"); method name only. */
  sign_in_method?: string | null
}

export type CatalogsResponse = {
  catalogs: CatalogInfo[]
}

export type TableSummary = {
  name: string
  table_model: string | null
  engine: string | null
  row_count: number | null
  data_size: number | null
  create_time: string | null
  /** When the engine last wrote to the table. */
  update_time?: string | null
}

export type ViewSummary = {
  name: string
  definer: string | null
  is_updatable: string | null
}

export type MVSummary = {
  name: string
  refresh_type: string | null
  is_active: boolean | null
  last_refresh_state: string | null
  table_rows: number | null
  query_rewrite_status: string | null
}

export type FunctionSummary = {
  name: string
  routine_type: string | null
  definer: string | null
  created: string | null
  signature?: string | null
  return_type?: string | null
  /** SQL, Python, Java or AI (a body calling an AI function). */
  language?: string | null
}

/** Frame 07: statements that called each function over `days`. */
export type FunctionsUsageResponse = {
  days: number
  scope: 'all' | 'own'
  /** `calls`: evaluations from the engine's query records; null when not reported. */
  functions: { name: string; queries: number; calls?: number | null }[]
}

export type PipeSummary = {
  name: string
  state: string | null
  target_table: string | null
  load_status: string | null
  last_error: string | null
  created_time: string | null
}

export type PipeDetailResponse = {
  name: string
  database: string
  pipe_id: string | null
  state: string | null
  target_table: string | null
  properties: Record<string, string>
  load_status: string | null
  last_error: string | null
  created_time: string | null
  create_ddl: string | null
}

export type ViewDetailResponse = {
  name: string
  database: string
  definition: string | null
  definer: string | null
  security_type: string | null
  is_updatable: string | null
  create_ddl: string | null
}

export type MVDetailResponse = {
  name: string
  database: string
  definition: string | null
  refresh_type: string | null
  is_active: string | null
  inactive_reason: string | null
  task_name: string | null
  last_refresh_state: string | null
  last_refresh_error_message: string | null
  last_refresh_start_time: string | null
  last_refresh_finished_time: string | null
  last_refresh_duration: number | null
  table_rows: number | null
  query_rewrite_status: string | null
  creator: string | null
}

export type FunctionDetailResponse = {
  name: string
  database: string
  routine_type: string | null
  definition: string | null
  definer: string | null
  created: string | null
  last_altered: string | null
  is_deterministic: string | null
  sql_data_access: string | null
  comment: string | null
  signature: string | null
  return_type: string | null
  function_type: string | null
  properties: string | null
  create_ddl: string | null
}

/** Frame 04p: statements that called a function and what uses it (`calls` is not counted). */
export type FunctionInsightsResponse = {
  days: number
  scope: 'all' | 'own'
  calls: number | null
  queries: number
  errors: number
  per_day: { day: string; value: number }[]
  popularity: number
  used_in: { kind: string; label: string }[]
}

/** Frame 04q: a Semantic View read from the Explorer; usage is the caller's own. */
export type SemanticViewInsightsResponse = {
  days: number
  scope: 'own'
  status: string
  owner: string | null
  version: number | null
  table_count: number
  metrics: { name: string; description: string; expression: string }[]
  dimensions: { name: string; description: string; expression: string }[]
  yaml: string
  most_used_metrics: { label: string; count: number }[]
  popularity: number
  /** `channel`: astro, chat (an agent), dashboard or sql; picks the row icon. */
  asked_through: { label: string; count: number; channel?: 'astro' | 'chat' | 'dashboard' | 'sql' | null }[]
}

export type StageSummary = {
  name: string
  storage_connection: string | null
  base_prefix: string | null
  created_at: string | null
}

export type TaskSummary = {
  id: string
  name: string
  schedule_kind: string | null
  schedule_expr: string | null
  timezone: string | null
  overlap_policy: string | null
  /** The next scheduled run (UTC); null when suspended, manual or unknown. */
  next_run_at?: string | null
}

export type EntitySummary = {
  id: string
  name: string
  schema_name: string
  relation: string
  key_columns: string[]
}

export type SemanticViewSummary = {
  id: string
  name: string
  schema_name: string
  status: string
  active_version: number | null
}

export type FeatureViewSummary = {
  name: string
  entity_id: string
  status: string
  active_version: number | null
}

export type DatabaseObjectsResponse = {
  database: string
  tables: TableSummary[]
  views: ViewSummary[]
  materialized_views: MVSummary[]
  functions: FunctionSummary[]
  pipes: PipeSummary[]
  /** Change streams of LakeSpace's catalog the caller may read. */
  streams?: StreamSummary[]
  /** Routine loads whose target table the caller can see. */
  routine_loads?: RoutineLoadSummary[]
  stages: StageSummary[]
  tasks: TaskSummary[]
  entities: EntitySummary[]
  semantic_views: SemanticViewSummary[]
  feature_views: FeatureViewSummary[]
  summary: Record<string, number>
}

export type ColumnInfo = {
  name: string
  ordinal_position: number
  data_type: string
  column_type: string | null
  is_nullable: string | null
  column_key: string | null
  column_default: string | null
  extra: string | null
  column_comment: string | null
  numeric_precision: number | null
  numeric_scale: number | null
  character_maximum_length: number | null
}

export type TableProperties = {
  table_model: string | null
  primary_key: string | null
  partition_key: string | null
  distribute_key: string | null
  distribute_type: string | null
  distribute_bucket: string | number | null
  sort_key: string | null
  properties: Record<string, string>
  create_ddl: string | null
}

export type PartitionInfo = {
  name: string
  partition_id: number | null
  partition_key: string | null
  partition_value: string | null
  row_count: number | null
  data_size: number | null
  storage_size: number | null
  buckets: number | null
  replication_num: number | null
  visible_version: number | null
  data_version: number | null
}

export type TableDetailResponse = {
  name: string
  database: string
  catalog?: string
  columns: ColumnInfo[]
  properties: TableProperties
  partitions: PartitionInfo[]
  row_count: number | null
  data_size: number | null
  /** `table`, `view`, or `materialized_view`; a source catalog describes all three. */
  object_type?: string
  /** The source's own name for the kind (`Dynamic table`, `Foreign table`, ...). */
  kind?: string | null
  /** When the engine last wrote to the table. */
  update_time?: string | null
}

export type RankedItem = { label: string; count: number; service?: boolean }

/** One write to a table, from its Iceberg snapshot summary. */
export type TableSnapshot = {
  committed_at: string
  operation: string | null
  added_records: number | null
  deleted_records: number | null
  total_records: number | null
}

/** `/explorer/databases/{db}/tables/{t}/history`: `available` is false for tables without snapshots. */
export type TableHistoryResponse = { available: boolean; snapshots: TableSnapshot[] }

/** `/explorer/databases/{db}/tables/{t}/usage`: `own` when the role reads only its own audit rows. */
export type TableUsageResponse = {
  days: number
  scope: 'all' | 'own'
  total_queries: number
  readers: number
  top_queries: RankedItem[]
  top_roles: RankedItem[]
  top_people: RankedItem[]
  writes_per_day: { day: string; value: number }[]
  changes: { text: string; user_name: string | null; event_time: string }[]
  /** Median and slowest statement time in ms; null when no statement recorded one. */
  median_ms?: number | null
  slowest_ms?: number | null
}

export type TableUsageRow = { name: string; queries: number; readers: number; owner: string | null; policies: string[] }

export type DatabaseUsageResponse = {
  days: number
  scope: 'all' | 'own'
  tables: TableUsageRow[]
  /** Objects created, changed or dropped in the database, newest first. */
  changes?: Array<{ text: string; user_name: string | null; event_time: string }>
}

export type TableAccessResponse = {
  scope: 'all' | 'own'
  grants: { role: string; privileges: string[]; how: string; members: number | null; granted_by: string | null }[]
  rules: { name: string; kind: string; target: string; roles: string[]; except_roles: string[]; edited: string | null }[]
}

export type StreamSummary = {
  name: string
  source: string
  mode: string
  owner_role: string | null
  status: string
  created_at: string | null
}

export type RoutineLoadSummary = {
  name: string
  table_name: string
  connection_name: string
  topic: string
  data_format: string
  owner_role: string
  state: string
}

export type RoutineLoadDetailResponse = RoutineLoadSummary & {
  database: string
  engine_state: string | null
  pause_reason: string | null
  loaded_rows: number | null
  error_rows: number | null
  received_bytes: number | null
  /** The engine's current load rate, rows per second. */
  rows_per_second?: number | null
  partitions: { partition: string; lag: number | null }[]
  error_urls: string[]
  reason_of_state_changed: string | null
  create_ddl: string | null
  created_at: string | null
}

/** Load progress into a routine load's table, from the pipes that load it (frame 04n). */
export type RoutineLoadProgress = {
  database: string
  table: string
  pipes: string[]
  hours: number
  bucket_seconds: number
  /** Oldest first; the last step ends now. Empty when no pipe loads the table. */
  rows_per_second: number[]
  rows_today: number | null
  waiting_files: number
  waiting_since: string | null
  larger_than_usual: boolean
}

export type TableActionKind = 'drop' | 'truncate' | 'rename'
export type TableActionTarget = { kind: TableActionKind; database: string; table: string; rowCount?: number | null }
