/**
 * The Explorer's route for one stage, or for one of its actions. The catalog
 * travels with every call: two catalogs may each hold a stage with the same
 * schema and name, and the server answers 404 when it cannot tell them apart.
 */
export function stageUrl(
  stage: { catalog?: string | null; database: string; name: string },
  action = '',
  query: Record<string, string | number | null | undefined> = {},
): string {
  const path = `/explorer/databases/${encodeURIComponent(stage.database)}/stages/${encodeURIComponent(stage.name)}`
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined && value !== '') params.set(key, String(value))
  }
  if (stage.catalog) params.set('catalog', stage.catalog)
  const search = params.toString()
  return `${path}${action ? `/${action}` : ''}${search ? `?${search}` : ''}`
}
