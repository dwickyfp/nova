import { z } from 'zod'
import { api } from '@/lib/api-client'
import schema from '../contracts/schema'
import type { CalculationCheck, CalculationDraft, CalculationDraftRequest, CalculationResult, FunctionDoc } from '../contracts'

function contract<T>(name: keyof typeof schema.$defs): z.ZodType<T> {
  return z.fromJSONSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $ref: `#/$defs/${name}`,
    $defs: schema.$defs as Record<string, z.core.JSONSchema.JSONSchema>,
  }) as z.ZodType<T>
}

const checkSchema = contract<CalculationCheck>('CalculationCheck')
const resultSchema = contract<CalculationResult>('CalculationResult')
const draftRequestSchema = contract<CalculationDraftRequest>('CalculationDraftRequest')
const draftSchema = contract<CalculationDraft>('CalculationDraft')
const functionsSchema = z.array(contract<FunctionDoc>('FunctionDoc'))
const uuid = z.uuid()

function parsed<T>(shape: z.ZodType<T>, value: unknown, direction: 'request' | 'response'): T {
  const result = shape.safeParse(value)
  if (!result.success) throw new Error(`Invalid calculation ${direction}`)
  return result.data
}

function datasetPath(datasetId: string) {
  return `/viz/datasets/${parsed(uuid, datasetId, 'request').toLowerCase()}/calculations`
}

/**
 * The formula editor's server calls. Each one runs as the caller under the
 * active role: the check reads the dashboard's other calculated fields and a
 * three-row preview through the governed query path; the draft is one bounded
 * assistant call whose formula the server checks before returning it.
 */
export function calculationApi(securityEpoch: number) {
  return {
    async check(datasetId: string, body: CalculationCheck, signal?: AbortSignal) {
      const response = await api.request<unknown>(`${datasetPath(datasetId)}/check`, {
        method: 'POST', body: JSON.stringify(parsed(checkSchema, body, 'request')), securityEpoch, cache: 'no-store', signal,
      })
      return parsed(resultSchema, response, 'response')
    },
    async draft(datasetId: string, body: CalculationDraftRequest, signal?: AbortSignal) {
      const response = await api.request<unknown>(`${datasetPath(datasetId)}/draft`, {
        method: 'POST', body: JSON.stringify(parsed(draftRequestSchema, body, 'request')), securityEpoch, cache: 'no-store', signal,
      })
      return parsed(draftSchema, response, 'response')
    },
    async functions(signal?: AbortSignal) {
      const response = await api.request<unknown>('/viz/calculations/functions', { securityEpoch, signal })
      return parsed(functionsSchema, response, 'response')
    },
  }
}
