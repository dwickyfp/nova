import { api } from '@/lib/api-client'

export interface BuiltinFunction {
  name: string
  category: string
  signature: string
  return_type: string
  description: string
}

export interface FunctionCategory {
  name: string
  count: number
}

export interface BuiltinFunctionsResponse {
  functions: BuiltinFunction[]
  categories: FunctionCategory[]
  count: number
}

export interface UserDefinedFunction {
  name: string
  database: string
  /** The function's schema on LakeSpace; StarRocks functions have none. */
  schema_name?: string | null
  function_type: string
  scope: string
  args: string
  return_type: string
  body: string | null
}

export interface UDFListResponse {
  functions: UserDefinedFunction[]
  databases: string[]
  count: number
}

// Paths are relative to the api-client base (/api/v1), which owns the prefix.
// The router serves built-ins at the module root; there is no /functions/builtin.
export const fetchBuiltinFunctions = async (): Promise<BuiltinFunctionsResponse> =>
  api.get<BuiltinFunctionsResponse>('/functions')

export const fetchUDFs = async (): Promise<UDFListResponse> => {
  const res = await api.get<UDFListResponse>('/functions/udf')
  return { ...res, databases: res.databases ?? [] }
}

/** Databases the caller's active role can use, for choosing where a new UDF goes. */
export const fetchCreatableDatabases = async (): Promise<string[]> => {
  const res = await api.get<{ databases?: string[] }>('/query/context')
  return res.databases ?? []
}

/** LakeSpace's own AI and ML functions; the engine registers them and they stay. */
export const BUILTIN_UDFS = new Set([
  'AI_COMPLETE', 'AI_SENTIMENT', 'AI_CLASSIFY', 'AI_SUMMARIZE',
  'AI_EXTRACT', 'AI_TRANSLATE', 'AI_FILTER', 'ML_PREDICT',
])

const PLAIN = /^[A-Za-z_][A-Za-z0-9_]*$/
const ident = (name: string) => (PLAIN.test(name) ? name : `\`${name.replace(/`/g, '``')}\``)
// LakeSpace folds an unquoted name to lowercase, so any other name is double-quoted.
const LOWER = /^[a-z_][a-z0-9_]*$/
const quoted = (name: string) => (LOWER.test(name) ? name : `"${name.replace(/"/g, '""')}"`)

/**
 * DROP FUNCTION for one listed function. It runs in a SQL file on the caller's
 * session, like any other statement, so the engine's own authorization decides.
 * A LakeSpace function (it has a schema) is named database.schema.name without
 * its argument types; a StarRocks overload is named by its argument types.
 */
export function dropFunctionSql(fn: Pick<UserDefinedFunction, 'database' | 'schema_name' | 'name' | 'args'>): string {
  if (fn.schema_name) return `DROP FUNCTION ${quoted(fn.database)}.${quoted(fn.schema_name)}.${quoted(fn.name)};`
  return `DROP FUNCTION ${ident(fn.database)}.${ident(fn.name)}(${(fn.args ?? '').trim()});`
}
