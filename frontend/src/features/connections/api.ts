import { api } from '@/lib/api-client'
import type { CatalogDetail } from '@/features/external-catalogs/api'
import type { SourceType } from './sources'

export type ConnectorType = SourceType

/**
 * A connection as the console shows it. The endpoint, the secret reference,
 * and any credential stay on the server: only the name, type, and whether
 * credentials are present come back.
 */
export type ConnectionSummary = {
  name: string
  connector_type: string
  /** `managed`: entered through LakeSpace. `external`: a secret store reference. `none`: not needed. */
  credential_source: 'managed' | 'external' | 'none' | string
  has_credentials: boolean
  /** A write credential is set: notebooks may write to its catalogs where Ranger allows. */
  writable?: boolean
  owner: string | null
  comment: string | null
  catalogs: string[]
  /** Kafka connections: the roles that may create routine loads from it. */
  roles?: string[]
  created_at: string | null
  updated_at: string | null
}

export type ConnectionList = {
  connections: ConnectionSummary[]
  count: number
}

/** Write-only: sent once, stored encrypted, never returned. */
export type ConnectionCredentials = {
  username: string
  password: string
}

export type CreateConnectionInput = {
  name: string
  connector_type: ConnectorType
  endpoint: string
  comment?: string
} & (
  | { credentials: ConnectionCredentials; secret_ref?: undefined }
  | { secret_ref: string; credentials?: undefined }
  /** A source that needs no credential, such as a PLAINTEXT Kafka cluster. */
  | { credentials?: undefined; secret_ref?: undefined }
)

export type CreateForeignCatalogInput = {
  name: string
  connection: string
  comment?: string
}

const BASE = '/catalog/connections'

export function fetchConnections() {
  return api.get<ConnectionList>(BASE)
}

export function createConnection(input: CreateConnectionInput) {
  return api.post<ConnectionSummary>(BASE, input)
}

export function setConnectionCredentials(name: string, credentials: ConnectionCredentials) {
  return api.put<ConnectionSummary>(
    `${BASE}/${encodeURIComponent(name)}/credentials`,
    credentials
  )
}

/** The account notebooks write to this source with (Postgres, Snowflake). */
export function setConnectionWriteCredentials(name: string, credentials: ConnectionCredentials) {
  return api.put<ConnectionSummary>(
    `${BASE}/${encodeURIComponent(name)}/write-credentials`,
    credentials
  )
}

export function clearConnectionWriteCredentials(name: string) {
  return api.delete<ConnectionSummary>(`${BASE}/${encodeURIComponent(name)}/write-credentials`)
}

/** Source types LakeSpace can write to from notebooks. */
export const WRITABLE_TYPES = new Set(['postgres', 'snowflake'])

/** The roles that may create routine loads from a Kafka connection (replaces the list). */
export function setConnectionRoles(name: string, roles: string[]) {
  return api.put<ConnectionSummary>(`${BASE}/${encodeURIComponent(name)}/roles`, { roles })
}

export function deleteConnection(name: string) {
  return api.delete<{ success: boolean; message: string }>(
    `${BASE}/${encodeURIComponent(name)}`
  )
}

export function createForeignCatalog(input: CreateForeignCatalogInput) {
  return api.post<CatalogDetail>('/catalog/foreign-catalogs', input)
}

/** A LakeSpace (internal) catalog: a name only; the server holds the storage. */
export function createInternalCatalog(input: { name: string }) {
  return api.post<unknown>('/explorer/catalogs', input)
}
