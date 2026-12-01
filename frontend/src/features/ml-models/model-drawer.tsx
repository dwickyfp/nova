import { useEffect, useMemo, useState } from 'react'
import { ArrowDownRight, ArrowUpRight, Brain, ChevronRight, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetTitle,
} from '@/components/ui/sheet'
import { StatusBadge } from '@/components/ui/status-badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { IconTile } from '@/features/intelligence/lake-kit'
import {
  algorithmLabel,
  formatMetric,
  lowerIsBetter,
  metricLabel,
  modelStatus,
  modelTypeLabel,
  numericMetrics,
  trainedAt,
  type ModelInfo,
  type ModelVersion,
} from './model-format'
import { scopeQuery, type ScopedAlias } from './model-scope'

/**
 * 20b: a model's versions, metrics, the aliases that serve it and what it
 * was trained from. Deploy moves the model's alias to the selected version.
 */
export function ModelDrawer({
  model,
  aliases,
  onOpenChange,
  onDeployed,
}: {
  model: ModelInfo | null
  aliases: ScopedAlias[]
  onOpenChange: (open: boolean) => void
  onDeployed: () => void | Promise<void>
}) {
  const [versions, setVersions] = useState<ModelVersion[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [deploying, setDeploying] = useState(false)

  const modelId = model?.model_id
  const database = model?.database_name

  useEffect(() => {
    if (!modelId) return
    let cancelled = false
    setVersions(null)
    setError(null)
    setSelected(null)
    api
      .get<{ model: ModelInfo; versions: ModelVersion[] }>(`/ml/models/${modelId}${scopeQuery(database)}`)
      .then((res) => {
        if (cancelled) return
        const sorted = [...res.versions].sort((a, b) => b.version - a.version)
        setVersions(sorted)
        setSelected(sorted[0]?.version ?? null)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load versions')
      })
    return () => {
      cancelled = true
    }
  }, [modelId, database])

  const modelAliases = useMemo(
    () => (model ? aliases.filter((a) => a.model_id === model.model_id) : []),
    [aliases, model]
  )
  const servingVersions = new Set(modelAliases.map((a) => a.version))
  const primaryAlias = modelAliases[0] ?? null

  const current = versions?.find((v) => v.version === selected) ?? null
  // Compare with the version the alias serves, else the one before.
  const baseline =
    versions?.find((v) => v.version !== selected && primaryAlias && v.version === primaryAlias.version) ??
    versions?.find((v) => selected !== null && v.version < selected && v.metrics) ??
    null

  const metricKeys = numericMetrics(current?.metrics).slice(0, 2).map((m) => m.key)

  const canDeploy =
    !!current &&
    !!primaryAlias &&
    current.status?.toLowerCase() === 'ready' &&
    primaryAlias.version !== current.version

  const deploy = async () => {
    if (!model || !current || !primaryAlias) return
    setDeploying(true)
    try {
      await api.post('/ml/aliases', {
        alias_name: primaryAlias.alias_name,
        model_id: model.model_id,
        version: current.version,
        database_name: model.database_name || null,
      })
      toast.success(`${primaryAlias.alias_name} now serves ${model.model_name} v${current.version}`)
      await onDeployed()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to deploy the version')
    } finally {
      setDeploying(false)
    }
  }

  const footerNote = !primaryAlias
    ? 'No alias serves this model. Add one on the Aliases tab.'
    : current && primaryAlias.version !== current.version
      ? `Deploying moves ${primaryAlias.alias_name} from v${primaryAlias.version} for every caller`
      : `${primaryAlias.alias_name} serves v${primaryAlias.version}`

  return (
    <Sheet open={!!model} onOpenChange={onOpenChange}>
      <SheetContent className='sm:max-w-[520px]'>
        {model ? (
          <>
            <div className='flex min-h-[50px] shrink-0 items-center gap-2.5 ps-4 pe-12'>
              <IconTile icon={Brain} tone='lake' />
              <div className='flex min-w-0 flex-col'>
                <SheetDescription className='truncate'>
                  Model · {algorithmLabel(model.algorithm).toLowerCase()}
                </SheetDescription>
                <SheetTitle className='truncate'>{model.model_name}</SheetTitle>
              </div>
            </div>

            <Tabs defaultValue='versions' className='flex min-h-0 flex-1 flex-col gap-0'>
              <TabsList className='w-full shrink-0 justify-start px-4'>
                <TabsTrigger value='versions'>Versions</TabsTrigger>
                <TabsTrigger value='metrics'>Metrics</TabsTrigger>
                <TabsTrigger value='serving'>Serving</TabsTrigger>
                <TabsTrigger value='lineage'>Lineage</TabsTrigger>
              </TabsList>

              <div className='min-h-0 flex-1 overflow-y-auto px-[18px] py-4'>
                <TabsContent value='versions' className='flex flex-col gap-3.5'>
                  {error ? (
                    <EmptyState variant='error' title='Versions did not load' description={error} />
                  ) : versions === null ? (
                    <div className='flex justify-center py-8'>
                      <Loader2 className='size-4 animate-spin text-muted-foreground' aria-label='Loading versions' />
                    </div>
                  ) : versions.length === 0 ? (
                    <EmptyState title='No versions yet' description='A version appears when training finishes.' />
                  ) : (
                    <>
                      <div className='overflow-hidden rounded-xl border border-border'>
                        <table className='w-full'>
                          <thead>
                            <tr className='border-b border-border'>
                              <th className='h-[30px] px-2.5 text-start type-caption font-normal text-muted-foreground'>Version</th>
                              <th className='h-[30px] px-2.5 text-start type-caption font-normal text-muted-foreground'>Trained</th>
                              {metricKeys.map((key) => (
                                <th key={key} className='h-[30px] px-2.5 text-end type-caption font-normal text-muted-foreground'>
                                  {metricLabel(key)}
                                </th>
                              ))}
                              <th className='h-[30px] px-2.5 text-start type-caption font-normal text-muted-foreground'>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {versions.map((v) => {
                              const status = modelStatus(v.status, servingVersions.has(v.version))
                              const active = v.version === selected
                              return (
                                <tr
                                  key={v.version}
                                  aria-selected={active}
                                  tabIndex={0}
                                  onClick={() => setSelected(v.version)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault()
                                      setSelected(v.version)
                                    }
                                  }}
                                  className={cn(
                                    'h-[34px] cursor-pointer border-b border-divider outline-none last:border-0 focus-visible:bg-subtle',
                                    active ? 'bg-selected' : 'hover:bg-subtle'
                                  )}
                                >
                                  <td className='px-2.5 type-body-medium text-foreground'>v{v.version}</td>
                                  <td className='px-2.5 type-body text-foreground'>{trainedAt(v.created_at)}</td>
                                  {metricKeys.map((key) => (
                                    <td key={key} className='px-2.5 text-end type-body text-foreground tabular-nums'>
                                      {formatMetric(v.metrics?.[key])}
                                    </td>
                                  ))}
                                  <td className='px-2.5'>
                                    <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>

                      {current && baseline ? (
                        <Comparison current={current} baseline={baseline} />
                      ) : null}

                      {current ? (
                        <p className='type-caption text-muted-foreground'>
                          v{current.version} trained on{' '}
                          {current.training_rows != null ? `${current.training_rows.toLocaleString()} rows` : 'an unknown number of rows'}
                          {model.database_name ? ` from ${model.database_name}` : ''}
                          {current.created_by ? ` by ${current.created_by}` : ''}
                          {current.framework ? ` with ${current.framework}` : ''}.
                        </p>
                      ) : null}
                    </>
                  )}
                </TabsContent>

                <TabsContent value='metrics' className='flex flex-col gap-3.5'>
                  {numericMetrics(model.latest_metrics).length === 0 ? (
                    <EmptyState title='No metrics yet' description='Metrics appear when a version finishes training.' />
                  ) : (
                    <>
                      <h3 className='type-title-section text-foreground'>v{model.latest_version} on the test rows</h3>
                      <dl className='flex flex-col gap-2.5 rounded-xl border border-border px-4 py-3.5'>
                        {numericMetrics(model.latest_metrics).map((m) => (
                          <div key={m.key} className='flex items-center gap-2'>
                            <dt className='flex-1 type-body text-ink-secondary'>{metricLabel(m.key)}</dt>
                            <dd className='type-body-medium text-foreground tabular-nums'>{formatMetric(m.value)}</dd>
                          </div>
                        ))}
                      </dl>
                    </>
                  )}
                </TabsContent>

                <TabsContent value='serving' className='flex flex-col gap-3.5'>
                  {modelAliases.length === 0 ? (
                    <EmptyState
                      title='Not serving yet'
                      description='Point an alias at a version on the Aliases tab to use it for predictions.'
                    />
                  ) : (
                    <div className='overflow-hidden rounded-xl border border-border'>
                      {modelAliases.map((a) => (
                        <div key={a.alias_name} className='flex h-[34px] items-center gap-2 border-b border-divider px-3 last:border-0'>
                          <span className='flex-1 truncate font-mono text-xs text-foreground'>{a.alias_name}</span>
                          <span className='type-body text-ink-secondary'>v{a.version}</span>
                          <span className='w-24 text-end type-caption text-muted-foreground'>{trainedAt(a.created_at)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </TabsContent>

                <TabsContent value='lineage' className='flex flex-col gap-3.5'>
                  <dl className='grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-2'>
                    {[
                      ['Type', modelTypeLabel(model.model_type)],
                      ['Target', model.target_column ?? '—'],
                      ['Database', model.database_name ?? 'None'],
                      ['Created by', model.created_by ?? '—'],
                      ['Created', trainedAt(model.created_at)],
                    ].map(([k, v]) => (
                      <div key={k} className='contents'>
                        <dt className='type-body text-ink-secondary'>{k}</dt>
                        <dd className='min-w-0 truncate type-body text-foreground'>{v}</dd>
                      </div>
                    ))}
                  </dl>
                  {model.feature_columns?.length ? (
                    <div className='flex flex-col gap-1.5'>
                      <h3 className='type-title-section text-foreground'>Features</h3>
                      <div className='flex flex-wrap gap-1'>
                        {model.feature_columns.map((c) => (
                          <span key={c} className='inline-flex h-5 items-center rounded-sm border border-border px-1.5 font-mono text-[11px] text-foreground'>
                            {c}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {model.training_sql ? (
                    <div className='flex flex-col gap-1.5'>
                      <h3 className='type-title-section text-foreground'>Training query</h3>
                      <pre className='max-h-56 overflow-auto rounded-md border border-border bg-subtle px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground'>
                        {model.training_sql}
                      </pre>
                    </div>
                  ) : null}
                  {model.hyperparameters && Object.keys(model.hyperparameters).length > 0 ? (
                    <div className='flex flex-col gap-1.5'>
                      <h3 className='type-title-section text-foreground'>Hyperparameters</h3>
                      <pre className='rounded-md border border-border bg-subtle px-3 py-2 font-mono text-xs text-foreground'>
                        {JSON.stringify(model.hyperparameters, null, 2)}
                      </pre>
                    </div>
                  ) : null}
                </TabsContent>
              </div>
            </Tabs>

            <SheetFooter className='justify-between'>
              <span className='min-w-0 truncate type-caption text-muted-foreground'>{footerNote}</span>
              <Button onClick={deploy} disabled={!canDeploy || deploying}>
                {deploying ? <Loader2 className='animate-spin' /> : null}
                Deploy {current ? `v${current.version}` : ''}
              </Button>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

function Comparison({ current, baseline }: { current: ModelVersion; baseline: ModelVersion }) {
  const rows = numericMetrics(current.metrics).filter(
    (m) => typeof baseline.metrics?.[m.key] === 'number'
  )
  if (rows.length === 0) return null
  return (
    <section className='flex flex-col gap-3.5'>
      <h3 className='type-title-section text-foreground'>
        v{current.version} compared with v{baseline.version}
      </h3>
      <div className='flex flex-col gap-2.5 rounded-xl border border-border px-4 py-3.5'>
        {rows.map((m) => {
          const before = baseline.metrics?.[m.key] as number
          const better = lowerIsBetter(m.key) ? m.value < before : m.value > before
          const same = m.value === before
          return (
            <div key={m.key} className='flex items-center gap-2'>
              <span className='flex-1 type-body text-ink-secondary'>{metricLabel(m.key)}</span>
              <span className='type-body text-muted-foreground tabular-nums'>{formatMetric(before)}</span>
              <ChevronRight aria-hidden='true' className='size-3 text-muted-foreground' />
              <span className='w-11 text-end type-body-medium text-foreground tabular-nums'>{formatMetric(m.value)}</span>
              {same ? (
                <span className='size-3.5' />
              ) : better ? (
                <ArrowUpRight aria-label='Better' className='size-3.5 text-status-success' />
              ) : (
                <ArrowDownRight aria-label='Worse' className='size-3.5 text-status-danger' />
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}
