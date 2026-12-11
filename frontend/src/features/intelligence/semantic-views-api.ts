import { api } from '@/lib/api-client'

export type SemanticExpression = string | {
  dialects?: { dialect: string; expression: string }[]
}

export type SemanticDefinition = {
  version?: string
  name?: string
  description?: string
  datasets?: {
    name: string
    source?: string
    description?: string
    primary_key?: string[]
    unique_keys?: (string[] | string)[]
    grain?: { keys?: string[] }
    synonyms?: string[]
    ai_context?: unknown
    fields?: {
      name: string
      expression?: SemanticExpression
      datatype?: string
      description?: string
      kind?: string
      dimension?: { is_time?: boolean } | null
      synonyms?: string[]
      sample_values?: unknown[]
      search_strategy?: string
      ai_context?: unknown
    }[]
  }[]
  metrics?: {
    name: string
    expression?: SemanticExpression
    datatype?: string
    description?: string
    base_dataset?: string
    grain?: Record<string, unknown>
    additivity?: string
    dependencies?: string[]
    default_time_dimension?: string
    allowed_dimensions?: string[]
    non_additive_dimensions?: string[]
    synonyms?: string[]
    owner_domain?: string
    supporting_domains?: string[]
    authority?: string
    format?: string
    currency?: string
    unit?: string
    filters?: unknown[]
    visibility?: string
    preferred_relationship_path?: string[]
    ai_context?: unknown
    /** The name people read (frame 15 Display name); the metric name when unset. */
    label?: string
    certified?: boolean
  }[]
  relationships?: {
    name: string
    from?: string
    to?: string
    from_columns?: string[]
    to_columns?: string[]
    cardinality?: string
    preferred?: boolean
    ai_context?: unknown
  }[]
  named_filters?: {
    name: string
    expression?: SemanticExpression
    description?: string
    dataset?: string
    synonyms?: string[]
    ai_context?: unknown
  }[]
  verified_queries?: VerifiedQuery[]
  hierarchies?: Record<string, string[]>
  entities?: Record<string, unknown>
  ai_context?: unknown
  question_routing_instructions?: string
  query_generation_instructions?: string
  [key: string]: unknown
}

export type VerifiedQuery = {
  verified_query_id?: string
  question: string
  semantic_plan: Record<string, unknown>
  verified_sql: string
  expected_result_signature?: string | null
  tags?: string[]
  verified_by?: string
  [key: string]: unknown
}

export type SemanticView = {
  id: string
  name: string
  catalog_name: string
  database_name: string
  /** Metrics the view defines; list responses only. */
  metric_count?: number
  /** The first metric names the view defines (Studio @ menu); list responses only. */
  metric_names?: string[]
  /** What the view covers, from its definition; list responses only. */
  description?: string
  /** Dimensions and distinct source tables the view defines; list responses only. */
  dimension_count?: number
  table_count?: number
  /** Everyone's semantic queries of the view in the last seven days; list responses only. */
  queries_7d?: number
  schema_name: string
  owner_name: string
  visibility?: 'PUBLIC' | 'PRIVATE'
  active_version: number | null
  status: string
  created_at: string
  updated_at: string
  news_enabled?: boolean
  /** Present only for a caller who can manage the view. */
  news_config?: NewsConfig | null
  news_updated_by?: string | null
  news_updated_at?: string | null
}

export type NewsConfig = {
  execution_role: string
  execution_user?: string | null
  metrics: string[]
  count_metric: string
  slice_dimensions: string[]
  time_dimension: string
  timezone?: string
  baseline_weeks?: number
  relative_threshold?: number
  minimum_samples?: number
  max_stories?: number
  cadence_minutes?: number
  narrative?: 'template' | 'model'
  /** The masthead name; readers see "News" when it is empty. */
  paper_name?: string | null
  /** A dimension whose leading value per slice marks business events on the lead chart. */
  event_dimension?: string | null
}

export type NewsDefaults = NewsConfig & {
  available: { metrics: string[]; dimensions: string[]; time_dimensions: string[] }
}

export type SemanticValidation = {
  valid: boolean
  errors: string[]
  warnings: string[]
  migration?: {
    source?: string
    legacy_version?: string
    raw_definition_preserved?: boolean
    raw_definition?: Record<string, unknown> | null
  } | null
  regression?: {
    changed: number
    cases: {
      verified_query_id: string
      question: string
      status: string
    }[]
  } | null
  fingerprint?: string
  baseline_version?: number | null
}

export type SemanticVersion = {
  view_id: string
  version: number
  status: string
  definition: SemanticDefinition
  fingerprint: string
  validation: SemanticValidation | null
  created_at: string | null
  validated_at: string | null
  activated_at: string | null
  /** Who saved the version; null for imported and earlier versions (frame 15d). */
  created_by?: string | null
  change_note?: string | null
  /** The earlier version a restore copied. */
  restored_from?: number | null
  /** Everyone's dashboards using the metrics this version changed or dropped. */
  dashboards_affected?: number
}

export type MetricPlace = {
  kind: 'agent' | 'dashboard' | 'sql_file'
  id: string
  name: string
  owner: string | null
  widgets: number | null
}

/** Where one metric is used: everyone's count, and the places the caller can open. */
export type MetricPlaces = { metric: string; total: number; places: MetricPlace[] }

export type SemanticQueryResult = {
  columns: string[]
  rows: unknown[][]
  sql: string
  truncated?: boolean
  elapsed_ms?: number
  time_context?: { current?: { start: string; end: string } } | null
}

export type SemanticViewDetail = SemanticView & { versions: SemanticVersion[] }

export type SemanticPreview = {
  view_id: string
  version: number
  model_fingerprint: string
  semantic_plan: Record<string, unknown>
  generated_sql: string
  /** Who wrote the plan: the model planner, or a verified query. */
  plan_source?: string
  relationship_path: string[]
  warnings: string[]
}

export type SemanticQuality = {
  view_id: string
  version: number
  model_fingerprint: string
  valid: boolean
  errors: string[]
  findings: {
    code: string
    severity: string
    message: string
    object_name: string | null
  }[]
  quality: Record<string, unknown>
  verified_queries?: VerifiedQuery[]
  quality_lab?: {
    total: number
    matched: number
    changed: number
    unevaluated?: number
    cases: { verified_query_id: string; question: string; status: string }[]
  } | null
}

/** One problem in an Ossie YAML, at its YAML path (`semantic_model[0].datasets[1].source`). */
export type OssieProblem = { path: string; message: string }

/** The answer to validating or importing an Ossie YAML. */
export type OssieImportResult = {
  valid: boolean
  name: string | null
  errors: OssieProblem[]
  warnings: OssieProblem[]
  created: boolean
  published: boolean
  status: string
  view: { id: string } | null
}

export type OssieExport = { name: string; full_name: string; version: number; filename: string; yaml: string }

const viewPath = (id: string) => `/semantic-views/${encodeURIComponent(id)}`

export const semanticViewsApi = {
  list: ({ signal }: { signal?: AbortSignal } = {}) => api.get<SemanticView[]>('/semantic-views', signal),
  get: (id: string, signal?: AbortSignal) => api.get<SemanticViewDetail>(viewPath(id), signal),
  /** `database` and `schema_name` are the two parts of a picker's `catalog.database`. */
  create: (body: { name: string; database: string; schema_name: string; definition: string }) =>
    api.post<SemanticViewDetail>('/semantic-views', body),
  addVersion: (id: string, definition: string, changeNote?: string) =>
    api.post<SemanticVersion>(`${viewPath(id)}/versions`, { definition, change_note: changeNote || undefined }),
  restore: (id: string, version: number, acknowledgeRegressions = false) =>
    api.post<SemanticViewDetail>(`${viewPath(id)}/versions/${version}/restore`, {
      acknowledge_regressions: acknowledgeRegressions,
    }),
  metricUsage: (id: string, signal?: AbortSignal) =>
    api.get<Record<string, number>>(`${viewPath(id)}/metric-usage`, signal),
  metricPlaces: (id: string, metric: string, signal?: AbortSignal) =>
    api.get<MetricPlaces>(`${viewPath(id)}/metrics/${encodeURIComponent(metric)}/places`, signal),
  validate: (id: string, version: number) =>
    api.post<SemanticValidation>(`${viewPath(id)}/versions/${version}/validate`, {}),
  publish: (id: string, version: number, acknowledgeRegressions: boolean) =>
    api.post<SemanticViewDetail>(`${viewPath(id)}/versions/${version}/publish`, {
      acknowledge_regressions: acknowledgeRegressions,
    }),
  preview: (id: string, version: number, question: string) =>
    api.post<SemanticPreview>(`${viewPath(id)}/versions/${version}/preview`, { question }),
  saveVerifiedQuery: (id: string, baseVersion: number, body: {
    question: string
    semantic_plan: Record<string, unknown>
    verified_sql: string
  }) => api.post<SemanticVersion>(
    `${viewPath(id)}/versions/${baseVersion}/verified-queries`, body,
  ),
  quality: (id: string, version: number) =>
    api.get<SemanticQuality>(`${viewPath(id)}/versions/${version}/quality`),
  query: (id: string, body: {
    metrics: string[]
    dimensions: string[]
    named_filters: string[]
    version: number | null
  }) => api.post<Record<string, unknown>>(`${viewPath(id)}/query`, body),
  /** One metric, optionally broken down and over a period (frame 15e preview). */
  previewMetric: (id: string, body: {
    metric: string
    dimension: string | null
    range: string | null
    version: number
  }, signal?: AbortSignal) => api.post<SemanticQueryResult>(`${viewPath(id)}/query`, {
    metrics: [body.metric],
    dimensions: body.dimension ? [body.dimension] : [],
    named_filters: [],
    time: body.range ? { range: body.range } : null,
    order_by: [{ field: body.metric, direction: 'desc' }],
    limit: 50,
    version: body.version,
  }, signal),
  newsDefaults: (id: string) => api.get<NewsDefaults>(`${viewPath(id)}/news/defaults`),
  setNews: (id: string, body: { enabled: boolean; config?: NewsConfig }) =>
    api.put<SemanticViewDetail>(`${viewPath(id)}/news`, body),
  deprecate: (id: string) => api.post(`${viewPath(id)}/deprecate`, {}),
  remove: (id: string) => api.delete(viewPath(id)),
  /** Every check of an Ossie YAML import, as the active role; nothing is created. */
  validateOssie: (schemaName: string, yaml: string) =>
    api.post<OssieImportResult>('/semantic-views/ossie/validate', { schema_name: schemaName, yaml }),
  /** Creates and publishes a view from an Ossie YAML; a refusal comes back as an ApiError with the result as its body. */
  importOssie: (schemaName: string, yaml: string) =>
    api.post<OssieImportResult>('/semantic-views/ossie/import', { schema_name: schemaName, yaml }),
  exportOssie: (id: string) => api.get<OssieExport>(`${viewPath(id)}/ossie`),
}
