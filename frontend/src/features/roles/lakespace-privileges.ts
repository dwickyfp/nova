/**
 * The LakeSpace engine's privilege targets as the Access pages offer and list
 * them: object kinds, ALL and FUTURE scopes, each kind's privileges, and the
 * GRANT the role API runs for one request.
 */

/** Object kinds in the order the form offers them, with the scope the API names. */
export const KINDS = [
  { label: 'Table', scope: 'TABLE', plural: 'tables' },
  { label: 'View', scope: 'VIEW', plural: 'views' },
  { label: 'Dynamic table', scope: 'DYNAMIC TABLE', plural: 'dynamic tables' },
  { label: 'Stream', scope: 'STREAM', plural: 'streams' },
  { label: 'Stage', scope: 'STAGE', plural: 'stages' },
  { label: 'Task', scope: 'TASK', plural: 'tasks' },
  { label: 'Pipe', scope: 'PIPE', plural: 'pipes' },
  { label: 'Model', scope: 'MODEL', plural: 'models' },
  { label: 'Schema', scope: 'DATABASE', plural: 'schemas' },
  { label: 'Database', scope: 'CATALOG', plural: 'databases' },
] as const
export type Kind = (typeof KINDS)[number]

/** Privileges per kind, as the engine's grammar lists them (governance.md section 2). */
export const PRIVILEGES: Record<Kind['scope'], readonly string[]> = {
  TABLE: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  VIEW: ['SELECT'],
  'DYNAMIC TABLE': ['SELECT', 'OPERATE', 'MONITOR'],
  STREAM: ['SELECT'],
  STAGE: ['READ', 'WRITE', 'USAGE'],
  TASK: ['OPERATE', 'MONITOR'],
  PIPE: ['OPERATE', 'MONITOR'],
  MODEL: ['USAGE'],
  DATABASE: ['USAGE', 'MONITOR', 'CREATE TABLE', 'CREATE VIEW', 'CREATE DYNAMIC TABLE', 'CREATE STREAM',
    'CREATE STAGE', 'CREATE TASK', 'CREATE PIPE', 'CREATE FUNCTION'],
  CATALOG: ['USAGE', 'MONITOR', 'CREATE SCHEMA'],
}

/** Kinds a grant can cover all or all future objects of. */
export const SCOPED = new Set<string>(['TABLE', 'VIEW', 'STREAM', 'STAGE', 'TASK', 'PIPE', 'MODEL'])
export type Reach = 'one' | 'ALL' | 'FUTURE'
/** Radix Select needs a value for "no schema": the whole database. */
export const WHOLE_DATABASE = '*'

export type LakeSpaceGrant = {
  privilege: string
  scope: string
  selector_mode: 'specific'
  catalog: string
  database: string | null
  object_name: string | null
  with_grant_option: boolean
}

const PLAIN = /^[A-Za-z_][A-Za-z0-9_$]*$/
/** A LakeSpace identifier as the role API writes it: plain names fold to lowercase, every name is quoted. */
function ident(name: string) {
  const value = PLAIN.test(name) ? name.toLowerCase() : name
  return `"${value.replace(/"/g, '""')}"`
}

/** The GRANT the role API runs for one request (users/lakespace_roles.py privilege_statement). */
export function grantStatement(role: string, grant: LakeSpaceGrant): string {
  const { scope, catalog, database, object_name: name } = grant
  let target: string
  if (scope === 'CATALOG') target = `DATABASE ${ident(catalog)}`
  else if (scope === 'DATABASE') target = `SCHEMA ${ident(catalog)}.${ident(database ?? '')}`
  else if (scope.startsWith('ALL ') || scope.startsWith('FUTURE ')) {
    const [which, ...kind] = scope.split(' ')
    const within = database ? `SCHEMA ${ident(catalog)}.${ident(database)}` : `DATABASE ${ident(catalog)}`
    target = `${which} ${kind.join(' ')}S IN ${within}`
  } else if (scope === 'MODEL') {
    // A model may have no schema; it is named by what it has.
    target = `MODEL ${[catalog, database, name].filter(Boolean).map((part) => ident(part as string)).join('.')}`
  } else target = `${scope} ${ident(catalog)}.${ident(database ?? '')}.${ident(name ?? '')}`
  const option = grant.with_grant_option ? ' WITH GRANT OPTION' : ''
  return `GRANT ${grant.privilege} ON ${target} TO ROLE ${ident(role.toLowerCase())}${option};`
}

/** A listed LakeSpace privilege's kind: "All tables", "Future stages", "Dynamic table", "Schema". */
export function lakespaceKindLabel(objectType: string | null | undefined): string {
  const type = (objectType ?? '').toUpperCase()
  const [which, ...rest] = type.split(' ')
  if ((which === 'ALL' || which === 'FUTURE') && rest.length) {
    const kind = KINDS.find((item) => item.scope === rest.join(' '))
    const plural = kind?.plural ?? `${rest.join(' ').toLowerCase()}s`
    return `${which === 'ALL' ? 'All' : 'Future'} ${plural}`
  }
  if (type === 'SYSTEM') return 'Account'
  return KINDS.find((item) => item.scope === type)?.label ?? (type ? type.charAt(0) + type.slice(1).toLowerCase() : '—')
}

/** A listed LakeSpace privilege's object: database.schema.name, with ".*" for an ALL or FUTURE scope. */
export function lakespaceObjectPath(row: {
  OBJECT_CATALOG?: string | null; OBJECT_DATABASE?: string | null; OBJECT_NAME?: string | null; OBJECT_TYPE?: string | null
}): string {
  const path = [row.OBJECT_CATALOG, row.OBJECT_DATABASE, row.OBJECT_NAME].filter(Boolean).join('.')
  const scoped = /^(ALL|FUTURE) /.test((row.OBJECT_TYPE ?? '').toUpperCase())
  if (!path) return row.OBJECT_TYPE?.toUpperCase() === 'SYSTEM' ? 'Account' : '—'
  return scoped ? `${path}.*` : path
}
