import { StageEmbeddingRoles } from './stage-embedding-roles'
import {
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useState,
} from 'react'
import {
  CheckCircle2,
  ChevronLeft,
  Cpu,
  KeyRound,
  Loader2,
  Lock,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  Trash2,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import { DialogTitleRow } from '@/features/monitoring/components/lake-overlays'
import { useQuery } from '@tanstack/react-query'
import { ProviderDrawer } from './provider-drawer'
import { Badge } from '@/components/ui/badge'
import { StatusBadge } from '@/components/ui/status-badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  ContextChip,
  IconTile,
  LakeEmpty,
  ListRow,
  SectionHeading,
  Segmented,
  SkeletonRows,
  TableCard,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
} from '@/features/monitoring/components/lake-kit'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { DialogSteps } from '@/features/intelligence/new-semantic-view-dialog'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { DefaultModelControl } from './default-model-control'
import { WebSearchKeyControl } from './web-search-key-control'

// ── Types ──────────────────────────────────────────────────────

type ProviderType = 'openai' | 'anthropic' | 'openai_compatible'
type ModelType = 'llm' | 'embedding'

type AIProvider = {
  id: string
  name: string
  type: ProviderType
  endpoint: string
  has_api_key: boolean
  api_key_masked: string | null
  default_params: Record<string, unknown> | null
  is_active: boolean
  agents_enabled?: boolean
  sql_functions_enabled?: boolean
  created_at: string | null
  created_by: string | null
}

type AIModel = {
  id: string
  provider_id: string
  name: string
  display_name: string | null
  type: ModelType
  max_tokens: number | null
  logical_alias: string | null
  revision: string | null
  dimensions: number | null
  modality: string | null
  metric: string | null
  default_params: Record<string, unknown> | null
  is_active: boolean
  created_at: string | null
  created_by: string | null
}

type ProviderWithModels = AIProvider & {
  models: AIModel[]
  model_count: number
}

// ── Constants ───────────────────────────────────────────────────

const PROVIDER_TYPES: { value: ProviderType; label: string }[] = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'openai_compatible', label: 'OpenAI compatible' },
]

/** What each provider type is, and where it answers unless told otherwise. */
const PROVIDER_INFO: Record<ProviderType, { caption: string; endpoint: string }> = {
  anthropic: {
    caption: 'Claude models through the Anthropic API',
    endpoint: 'https://api.anthropic.com/v1',
  },
  openai: {
    caption: 'GPT models through the OpenAI API',
    endpoint: 'https://api.openai.com/v1',
  },
  openai_compatible: {
    caption: 'Any server that speaks the OpenAI API, such as vLLM or Ollama',
    endpoint: '',
  },
}
const WIZARD_STEPS = ['Provider', 'Connection', 'Models'] as const

const MODEL_TYPES: { value: ModelType; label: string }[] = [
  { value: 'llm', label: 'LLM' },
  { value: 'embedding', label: 'Embedding' },
]

const emptyProviderForm = {
  name: '',
  type: 'anthropic' as ProviderType,
  endpoint: PROVIDER_INFO.anthropic.endpoint,
  api_key: '',
  default_params: '',
}

const emptyModelForm = {
  name: '',
  display_name: '',
  type: 'llm' as ModelType,
  max_tokens: '4096',
  logical_alias: '',
  revision: '',
  dimensions: '',
  metric: 'cosine',
  default_params: '',
}

// ── Component ───────────────────────────────────────────────────

export type ProvidersTabHandle = { openCreate: () => void }

export function ProvidersTab({
  handle,
  onCount,
}: {
  handle?: Ref<ProvidersTabHandle>
  /** Reports how many providers exist, for the page's tab count. */
  onCount?: (count: number) => void
} = {}) {
  const [providers, setProviders] = useState<ProviderWithModels[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null)
  const [drawerProviderId, setDrawerProviderId] = useState<string | null>(null)
  const defaultModel = useQuery({
    queryKey: ['ai-default-model'],
    queryFn: () => api.get<{ model_id: string | null }>('/ai/default-model'),
    retry: false,
  })

  // Dialog state
  const [providerDialogOpen, setProviderDialogOpen] = useState(false)
  const [providerEditMode, setProviderEditMode] = useState<'create' | 'edit'>(
    'create'
  )
  const [editingProviderId, setEditingProviderId] = useState<string | null>(
    null
  )
  const [replacingKey, setReplacingKey] = useState(false)
  const editingProvider =
    providerEditMode === 'edit'
      ? providers.find((provider) => provider.id === editingProviderId) ?? null
      : null

  const [modelDialogOpen, setModelDialogOpen] = useState(false)
  const [modelEditMode, setModelEditMode] = useState<'create' | 'edit'>(
    'create'
  )
  const [editingModelId, setEditingModelId] = useState<string | null>(null)
  const [modelDialogProvider, setModelDialogProvider] =
    useState<ProviderWithModels | null>(null)

  const [deleteDialog, setDeleteDialog] = useState<
    | { kind: 'provider'; provider: ProviderWithModels }
    | { kind: 'model'; provider: ProviderWithModels; model: AIModel }
    | null
  >(null)

  // Form state
  const [providerForm, setProviderForm] = useState({ ...emptyProviderForm })
  const [modelForm, setModelForm] = useState({ ...emptyModelForm })
  const [submitting, setSubmitting] = useState(false)

  // Add provider wizard: 0 Provider, 1 Connection, 2 Models.
  const [providerStep, setProviderStep] = useState(0)
  const [customEndpoint, setCustomEndpoint] = useState(false)
  const [pickedModels, setPickedModels] = useState<Set<string>>(new Set())

  // Test connection state
  const [testing, setTesting] = useState(false)
  const [testMs, setTestMs] = useState<number | null>(null)
  const [testResult, setTestResult] = useState<{
    success: boolean
    message: string
    models: string[]
  } | null>(null)

  // ── Data fetching ─────────────────────────────────────────────

  const fetchAllModels = useCallback(async () => {
    setLoading(true)
    try {
      const providerRes = await api.get<{
        providers: AIProvider[]
        count: number
      }>('/ai/providers')

      const allProviders: ProviderWithModels[] = []
      for (const p of providerRes.providers) {
        const modelRes = await api.get<{ models: AIModel[]; count: number }>(
          `/ai/providers/${p.id}/models`
        )
        allProviders.push({
          ...p,
          models: modelRes.models,
          model_count: modelRes.models.length,
        })
      }

      setProviders(allProviders)
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to load AI providers'
      )
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchAllModels()
  }, [fetchAllModels])

  // ── Filtering + Pagination ────────────────────────────────────

  const filtered = useMemo(() => {
    let result = providers
    if (typeFilter) {
      const selectedType = PROVIDER_TYPES.find(
        (type) => type.label === typeFilter
      )?.value
      result = result.filter((provider) => provider.type === selectedType)
    }
    if (search.trim()) {
      const q = search.toLowerCase()
      result = result.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.endpoint.toLowerCase().includes(q) ||
          p.models.some((m) => m.name.toLowerCase().includes(q))
      )
    }
    return result
  }, [providers, search, typeFilter])

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const currentPage = Math.min(page, totalPages)
  const paginated = filtered.slice(
    (currentPage - 1) * pageSize,
    currentPage * pageSize
  )

  // ── Provider Actions ──────────────────────────────────────────

  const openCreateProviderDialog = () => {
    setProviderForm({ ...emptyProviderForm })
    setTestResult(null)
    setProviderStep(0)
    setCustomEndpoint(false)
    setPickedModels(new Set())
    setProviderEditMode('create')
    setEditingProviderId(null)
    setReplacingKey(false)
    setProviderDialogOpen(true)
  }

  const openEditProviderDialog = (provider: ProviderWithModels) => {
    setProviderForm({
      name: provider.name,
      type: provider.type,
      endpoint: provider.endpoint,
      // The API never returns the stored key; leave blank to keep it unchanged.
      api_key: '',
      default_params: provider.default_params
        ? JSON.stringify(provider.default_params)
        : '',
    })
    setTestResult(null)
    setProviderEditMode('edit')
    setEditingProviderId(provider.id)
    setReplacingKey(false)
    setProviderDialogOpen(true)
  }

  const handleSaveProvider = async () => {
    if (!providerForm.name.trim() || !providerForm.endpoint.trim()) {
      toast.error('Name and endpoint are required')
      return
    }
    setSubmitting(true)
    try {
      const body: Record<string, unknown> = {
        name: providerForm.name.trim(),
        type: providerForm.type,
        endpoint: providerForm.endpoint.trim(),
      }
      if (providerForm.api_key.trim()) {
        body.api_key = providerForm.api_key.trim()
      }
      if (providerForm.default_params.trim()) {
        body.default_params = JSON.parse(providerForm.default_params)
      }

      if (providerEditMode === 'edit' && editingProviderId) {
        await api.put(`/ai/providers/${editingProviderId}`, body)
        toast.success(`Provider '${providerForm.name}' updated`)
      } else {
        const created = await api.post<{ id: string }>('/ai/providers', body)
        // Models picked from the connection test are registered as LLMs;
        // their type and limits can be changed on the provider afterwards.
        const failed: string[] = []
        for (const name of pickedModels) {
          try {
            await api.post(`/ai/providers/${created.id}/models`, {
              provider_id: created.id,
              name,
              type: 'llm',
            })
          } catch {
            failed.push(name)
          }
        }
        if (failed.length > 0) {
          toast.error(
            `Provider '${providerForm.name}' created, but ${failed.join(', ')} could not be added`
          )
        } else {
          toast.success(`Provider '${providerForm.name}' created`)
        }
      }

      setProviderDialogOpen(false)
      await fetchAllModels()
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to save provider'
      )
    } finally {
      setSubmitting(false)
    }
  }

  // ── Model Actions ─────────────────────────────────────────────

  const openCreateModelDialog = (provider: ProviderWithModels) => {
    setModelDialogProvider(provider)
    setModelForm(emptyModelForm)
    setModelEditMode('create')
    setEditingModelId(null)
    setModelDialogOpen(true)
  }

  const openEditModelDialog = (
    provider: ProviderWithModels,
    model: AIModel
  ) => {
    setModelDialogProvider(provider)
    setModelForm({
      name: model.name,
      display_name: model.display_name ?? '',
      type: model.type,
      max_tokens: model.max_tokens ? String(model.max_tokens) : '',
      logical_alias: model.logical_alias ?? '',
      revision: model.revision ?? '',
      dimensions: model.dimensions ? String(model.dimensions) : '',
      metric: model.metric ?? 'cosine',
      default_params: model.default_params
        ? JSON.stringify(model.default_params)
        : '',
    })
    setModelEditMode('edit')
    setEditingModelId(model.id)
    setModelDialogOpen(true)
  }

  const handleSaveModel = async () => {
    if (!modelDialogProvider) return
    if (!modelForm.name.trim()) {
      toast.error('Model name is required')
      return
    }
    if (
      modelForm.type === 'embedding' &&
      (!modelForm.logical_alias.trim() ||
        !modelForm.revision.trim() ||
        !Number.isInteger(Number(modelForm.dimensions)) ||
        Number(modelForm.dimensions) <= 0)
    ) {
      toast.error('Alias, revision, and positive dimensions are required')
      return
    }
    setSubmitting(true)
    try {
      const body: Record<string, unknown> = {
        name: modelForm.name.trim(),
        type: modelForm.type,
      }
      if (modelForm.display_name.trim()) {
        body.display_name = modelForm.display_name.trim()
      }
      if (modelForm.type === 'llm' && modelForm.max_tokens) {
        body.max_tokens = parseInt(modelForm.max_tokens, 10)
      }
      if (modelForm.type === 'embedding') {
        body.logical_alias = modelForm.logical_alias.trim()
        body.revision = modelForm.revision.trim()
        body.dimensions = Number(modelForm.dimensions)
        body.modality = 'text'
        body.metric = modelForm.metric
      }
      if (modelForm.default_params.trim()) {
        body.default_params = JSON.parse(modelForm.default_params)
      }

      if (modelEditMode === 'edit' && editingModelId) {
        await api.put(`/ai/models/${editingModelId}`, body)
        toast.success(`Model '${modelForm.name}' updated`)
      } else {
        body.provider_id = modelDialogProvider.id
        await api.post(`/ai/providers/${modelDialogProvider.id}/models`, body)
        toast.success(`Model '${modelForm.name}' created`)
      }

      setModelDialogOpen(false)
      setModelDialogProvider(null)
      await fetchAllModels()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save model')
    } finally {
      setSubmitting(false)
    }
  }

  // ── Test Connection ───────────────────────────────────────────

  const handleTestConnection = async () => {
    if (!providerForm.endpoint.trim()) {
      toast.error('Endpoint is required to test connection')
      return
    }
    setTesting(true)
    setTestResult(null)
    setTestMs(null)
    const started = performance.now()
    try {
      const result = await api.post<{
        success: boolean
        message: string
        models: string[]
      }>('/ai/test-connection', {
        type: providerForm.type,
        endpoint: providerForm.endpoint.trim(),
        api_key: providerForm.api_key.trim() || null,
      })
      setTestResult(result)
      setTestMs(Math.round(performance.now() - started))
      if (result.success) setPickedModels(new Set(result.models))
      if (result.success) {
        toast.success(result.message)
      } else {
        toast.error(result.message)
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to test connection'
      setTestResult({ success: false, message: msg, models: [] })
      toast.error(msg)
    } finally {
      setTesting(false)
    }
  }

  // ── Delete ────────────────────────────────────────────────────

  const handleDelete = async () => {
    if (!deleteDialog) return
    setSubmitting(true)
    try {
      if (deleteDialog.kind === 'provider') {
        await api.delete(`/ai/providers/${deleteDialog.provider.id}`)
        toast.success(`Provider '${deleteDialog.provider.name}' deleted`)
      } else {
        await api.delete(`/ai/models/${deleteDialog.model.id}`)
        toast.success(`Model '${deleteDialog.model.name}' deleted`)
      }
      setDeleteDialog(null)
      await fetchAllModels()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete')
    } finally {
      setSubmitting(false)
    }
  }

  // ── Render ────────────────────────────────────────────────────

  const typeOptions = useMemo(() => PROVIDER_TYPES.map((t) => t.label), [])

  useImperativeHandle(handle, () => ({ openCreate: openCreateProviderDialog }))
  useEffect(() => {
    if (!loading) onCount?.(providers.length)
  }, [loading, providers.length, onCount])

  const selectedProvider =
    filtered.find((provider) => provider.id === expandedProvider) ??
    paginated[0] ??
    null
  const defaultProviderId =
    providers.find((provider) =>
      provider.models.some((model) => model.id === defaultModel.data?.model_id)
    )?.id ?? null
  const drawerSource = providers.find((provider) => provider.id === drawerProviderId)
  const drawerProvider = drawerSource
    ? {
        ...drawerSource,
        typeLabel:
          PROVIDER_TYPES.find((item) => item.value === drawerSource.type)?.label ?? drawerSource.type,
      }
    : null

  const testBlock = (
            <div className='flex flex-col gap-2'>
              <div className='flex flex-wrap items-center gap-2.5'>
                <Button
                  variant='outline'
                  size='sm'
                  onClick={handleTestConnection}
                  disabled={testing || !providerForm.endpoint.trim()}
                >
                  {testing ? <Loader2 className='animate-spin' /> : <Plug />}
                  {testing ? 'Testing…' : 'Test connection'}
                </Button>
                {testResult ? (
                  <span
                    role='status'
                    className={cn(
                      'flex min-w-0 items-center gap-1.5 type-caption',
                      testResult.success ? 'text-ink-secondary' : 'text-status-danger'
                    )}
                  >
                    {testResult.success ? (
                      <CheckCircle2 aria-hidden='true' className='size-3.5 shrink-0 text-status-success' />
                    ) : (
                      <XCircle aria-hidden='true' className='size-3.5 shrink-0' />
                    )}
                    <span className='min-w-0'>
                      {testResult.success
                        ? `Connected${testMs === null ? '' : ` in ${testMs} ms`} · ${testResult.models.length} ${testResult.models.length === 1 ? 'model' : 'models'} available`
                        : testResult.message}
                    </span>
                  </span>
                ) : null}
              </div>
              {providerEditMode === 'edit' && testResult?.success && testResult.models.length > 0 ? (
                <div className='flex flex-wrap gap-1'>
                  {testResult.models.slice(0, 15).map((m) => (
                    <Badge key={m} variant='secondary' className='type-mono'>
                      {m}
                    </Badge>
                  ))}
                  {testResult.models.length > 15 && (
                    <span className='type-caption text-muted-foreground'>
                      +{testResult.models.length - 15} more
                    </span>
                  )}
                </div>
              ) : null}
            </div>
  )

  const typeLabel = (type: ProviderType) =>
    PROVIDER_TYPES.find((item) => item.value === type)?.label ?? type
  const chooseType = (type: ProviderType) => {
    setTestResult(null)
    setPickedModels(new Set())
    const custom = !PROVIDER_INFO[type].endpoint
    setCustomEndpoint(custom)
    setProviderForm((f) => ({
      ...f,
      type,
      endpoint: custom ? '' : PROVIDER_INFO[type].endpoint,
    }))
  }
  const connectionReady =
    providerForm.name.trim() !== '' && providerForm.endpoint.trim() !== ''

  const wizardFields = (
    <div className='flex flex-col gap-3.5'>
      <DialogSteps step={providerStep} labels={WIZARD_STEPS} className='-mt-2 flex-wrap gap-y-1' />
      {providerStep === 0 ? (
        <div role='radiogroup' aria-label='Provider' className='flex flex-col gap-2'>
          {PROVIDER_TYPES.map((t) => {
            const checked = providerForm.type === t.value
            return (
              <button
                key={t.value}
                type='button'
                role='radio'
                aria-checked={checked}
                onClick={() => chooseType(t.value)}
                className={cn(
                  'flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  checked ? 'border-lake bg-lake-subtle' : 'border-border hover:bg-subtle'
                )}
              >
                <IconTile icon={Cpu} tone={checked ? 'lake' : 'slate'} size={24} />
                <span className='flex min-w-0 flex-1 flex-col'>
                  <span className='type-body-medium text-foreground'>{t.label}</span>
                  <span className='type-caption text-muted-foreground'>{PROVIDER_INFO[t.value].caption}</span>
                </span>
              </button>
            )
          })}
        </div>
      ) : null}
      {providerStep === 1 ? (
        <>
          <div className='flex items-center gap-2.5 rounded-lg border border-divider bg-subtle px-3 py-2.5'>
            <IconTile icon={Cpu} tone='lake' size={24} />
            <div className='flex min-w-0 flex-1 flex-col'>
              <span className='type-body-medium text-foreground'>{typeLabel(providerForm.type)}</span>
              <span className='type-caption text-muted-foreground'>{PROVIDER_INFO[providerForm.type].caption}</span>
            </div>
            <Button variant='ghost' size='sm' onClick={() => setProviderStep(0)}>
              Change
            </Button>
          </div>
          <div className='flex flex-col gap-1.5'>
            <Label htmlFor='provider-name'>Name</Label>
            <Input
              id='provider-name'
              placeholder='e.g. anthropic_main'
              value={providerForm.name}
              onChange={(e) => setProviderForm((f) => ({ ...f, name: e.target.value }))}
            />
          </div>
          <div className='flex flex-col gap-1.5'>
            <Label htmlFor='provider-apikey'>API key</Label>
            <div className='relative'>
              <Input
                id='provider-apikey'
                type='password'
                autoComplete='off'
                placeholder={providerForm.type === 'openai_compatible' ? 'Optional' : 'sk-...'}
                className='pe-8 type-mono'
                value={providerForm.api_key}
                onChange={(e) => {
                  setTestResult(null)
                  setProviderForm((f) => ({ ...f, api_key: e.target.value }))
                }}
              />
              <Lock
                aria-hidden='true'
                className='pointer-events-none absolute end-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground'
              />
            </div>
            <p className='type-caption text-muted-foreground'>
              Stored encrypted when you save. Nobody can read it back, including you.
            </p>
          </div>
          <div className='flex flex-col gap-1.5'>
            <Label htmlFor='provider-endpoint-choice'>Endpoint</Label>
            {PROVIDER_INFO[providerForm.type].endpoint ? (
              <Select
                value={customEndpoint ? 'custom' : 'default'}
                onValueChange={(v) => {
                  setTestResult(null)
                  const custom = v === 'custom'
                  setCustomEndpoint(custom)
                  setProviderForm((f) => ({
                    ...f,
                    endpoint: custom ? '' : PROVIDER_INFO[f.type].endpoint,
                  }))
                }}
              >
                <SelectTrigger id='provider-endpoint-choice' className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='default'>{typeLabel(providerForm.type)} default</SelectItem>
                  <SelectItem value='custom'>Custom endpoint</SelectItem>
                </SelectContent>
              </Select>
            ) : null}
            {customEndpoint ? (
              <Input
                id={PROVIDER_INFO[providerForm.type].endpoint ? 'provider-endpoint' : 'provider-endpoint-choice'}
                aria-label={PROVIDER_INFO[providerForm.type].endpoint ? 'Endpoint URL' : undefined}
                placeholder='https://models.example.com/v1'
                value={providerForm.endpoint}
                onChange={(e) => {
                  setTestResult(null)
                  setProviderForm((f) => ({ ...f, endpoint: e.target.value }))
                }}
              />
            ) : null}
          </div>
          {testBlock}
        </>
      ) : null}
      {providerStep === 2 ? (
        <>
          <div className='flex flex-col gap-1.5'>
            <span className='type-body-medium text-foreground'>Models to add</span>
            {testResult?.success && testResult.models.length > 0 ? (
              <ul aria-label='Models to add' className='flex max-h-56 flex-col overflow-y-auto rounded-lg border border-border'>
                {testResult.models.map((model) => (
                  <li key={model} className='border-b border-divider last:border-b-0'>
                    <label className='flex h-8 items-center gap-2.5 px-3'>
                      <Checkbox
                        checked={pickedModels.has(model)}
                        onCheckedChange={(on) =>
                          setPickedModels((current) => {
                            const next = new Set(current)
                            if (on === true) next.add(model)
                            else next.delete(model)
                            return next
                          })
                        }
                      />
                      <span className='min-w-0 truncate type-mono text-foreground'>{model}</span>
                    </label>
                  </li>
                ))}
              </ul>
            ) : (
              <p className='type-caption text-muted-foreground'>
                Test the connection to pick models from the provider, or add them later from the provider's menu.
              </p>
            )}
            <p className='type-caption text-muted-foreground'>
              Models are added as text models. Change a model's type or limits from the provider afterwards.
            </p>
          </div>
          <div className='flex flex-col gap-1.5'>
            <Label htmlFor='provider-params'>Default parameters</Label>
            <Input
              id='provider-params'
              className='type-mono'
              placeholder='{"temperature": 0.7}'
              value={providerForm.default_params}
              onChange={(e) => setProviderForm((f) => ({ ...f, default_params: e.target.value }))}
            />
            <p className='type-caption text-muted-foreground'>Optional, as JSON.</p>
          </div>
        </>
      ) : null}
    </div>
  )

  const providerFields = (
<div className='flex flex-col gap-3.5'>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='provider-name'>Name</Label>
              <Input
                id='provider-name'
                placeholder='e.g. anthropic_main'
                value={providerForm.name}
                onChange={(e) =>
                  setProviderForm((f) => ({ ...f, name: e.target.value }))
                }
              />
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='provider-type'>Type</Label>
              <Select
                value={providerForm.type}
                onValueChange={(v) => {
                  setTestResult(null)
                  setProviderForm((f) => ({
                    ...f,
                    type: v as ProviderType,
                  }))
                }}
              >
                <SelectTrigger id='provider-type' className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PROVIDER_TYPES.map((t) => (
                    <SelectItem key={t.value} value={t.value}>
                      {t.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {editingProvider?.has_api_key && !replacingKey ? (
              <div className='flex flex-col gap-2 rounded-lg border border-border p-3.5'>
                <div className='flex items-center justify-between gap-2'>
                  <span className='type-body-medium text-foreground'>API key</span>
                  <StatusBadge tone='success'>Stored</StatusBadge>
                </div>
                <div className='flex h-8 items-center gap-2 rounded-md bg-subtle px-2.5 text-muted-foreground'>
                  <Lock aria-hidden='true' className='size-3.5 shrink-0' />
                  <span className='truncate type-mono'>
                    ••••••••••••••••
                  </span>
                </div>
                <p className='type-caption text-muted-foreground'>
                  The key is encrypted and cannot be shown or copied.
                </p>
                <Button
                  variant='outline'
                  size='sm'
                  className='self-start'
                  onClick={() => setReplacingKey(true)}
                >
                  <KeyRound />
                  Replace key
                </Button>
              </div>
            ) : (
              <div className='flex flex-col gap-1.5'>
                <Label htmlFor='provider-apikey'>
                  {editingProvider?.has_api_key ? 'New API key' : 'API key'}
                </Label>
                <div className='relative'>
                  <Input
                    id='provider-apikey'
                    type='password'
                    autoComplete='off'
                    placeholder='sk-...'
                    className='pe-8'
                    value={providerForm.api_key}
                    onChange={(e) =>
                      setProviderForm((f) => ({
                        ...f,
                        api_key: e.target.value,
                      }))
                    }
                  />
                  <Lock
                    aria-hidden='true'
                    className='pointer-events-none absolute end-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground'
                  />
                </div>
                <p className='type-caption text-muted-foreground'>
                  {editingProvider?.has_api_key
                    ? 'Replaces the stored key when you save. Leave it empty to keep the stored key.'
                    : 'Stored encrypted when you save. Nobody can read it back, including you.'}
                </p>
              </div>
            )}
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='provider-endpoint'>Endpoint</Label>
              <Input
                id='provider-endpoint'
                placeholder='https://api.openai.com/v1'
                value={providerForm.endpoint}
                onChange={(e) =>
                  setProviderForm((f) => ({
                    ...f,
                    endpoint: e.target.value,
                  }))
                }
              />
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='provider-params'>Default parameters</Label>
              <Input
                id='provider-params'
                className='type-mono'
                placeholder='{"temperature": 0.7}'
                value={providerForm.default_params}
                onChange={(e) =>
                  setProviderForm((f) => ({
                    ...f,
                    default_params: e.target.value,
                  }))
                }
              />
              <p className='type-caption text-muted-foreground'>Optional, as JSON.</p>
            </div>

            {providerEditMode === 'edit' && editingProviderId && <StageEmbeddingRoles key={editingProviderId} providerId={editingProviderId} />}

            {testBlock}
          </div>
  )

  return (
    <div className='flex flex-col gap-4'>
      <div className='grid gap-4 lg:grid-cols-2'>
        <DefaultModelControl providers={providers} loading={loading} />
        <WebSearchKeyControl />
      </div>

      {providers.length > 5 ? (
        <Toolbar>
          <ToolbarSearch
            value={search}
            onChange={(value) => {
              setSearch(value)
              setPage(1)
            }}
            placeholder='Search providers or models'
          />
          <Segmented
            label='Provider type'
            items={[
              { value: '', label: 'All' },
              ...typeOptions.map((label) => ({ value: label, label })),
            ]}
            value={typeFilter}
            onChange={(value) => {
              setTypeFilter(value)
              setPage(1)
            }}
          />
        </Toolbar>
      ) : null}

      <section aria-label='Providers' className='flex flex-col gap-2'>
        {loading ? (
          <SkeletonRows rows={3} height={52} label='Loading providers' />
        ) : paginated.length === 0 ? (
          <div className='rounded-xl border border-border'>
            <LakeEmpty
              icon={Plug}
              title={providers.length === 0 ? 'No AI providers yet' : 'No providers match'}
              description={
                providers.length === 0
                  ? 'Add a provider to give Astro, agents and SQL AI functions a model.'
                  : 'Try another search or type.'
              }
              action={
                providers.length === 0 ? (
                  <Button variant='outline' onClick={openCreateProviderDialog}>
                    <Plus />
                    Add your first provider
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <ul className='flex flex-col gap-1.5'>
            {paginated.map((provider) => {
              const typeLabel =
                PROVIDER_TYPES.find((t) => t.value === provider.type)?.label ?? provider.type
              const modelNames = provider.models
                .filter((m) => m.is_active)
                .map((m) => m.display_name || m.name)
              return (
                <li key={provider.id}>
                  <ListRow
                    selected={selectedProvider?.id === provider.id}
                    onOpen={() => { setExpandedProvider(provider.id); setDrawerProviderId(provider.id) }}
                    tile={
                      <IconTile
                        icon={Cpu}
                        size={28}
                        tone={provider.is_active ? (provider.type === 'anthropic' ? 'lake' : 'teal') : 'slate'}
                      />
                    }
                    name={provider.name}
                    description={
                      <span title={provider.endpoint}>
                        {typeLabel} ·{' '}
                        {provider.has_api_key ? 'key stored' : 'no key needed'}
                      </span>
                    }
                    context={
                      <ContextChip
                        name='Models'
                        value={
                          modelNames.length > 0 && modelNames.length <= 2
                            ? modelNames.join(', ')
                            : provider.model_count === 1
                              ? '1 model'
                              : `${provider.model_count} models`
                        }
                      />
                    }
                    stats={
                      <span className='truncate type-mono text-muted-foreground'>
                        {provider.endpoint}
                      </span>
                    }
                    end={
                      <>
                        <StatusBadge tone={provider.is_active ? 'success' : 'neutral'}>
                          {provider.is_active ? 'Active' : 'Off'}
                        </StatusBadge>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant='ghost'
                              size='icon-sm'
                              aria-label={`Actions for ${provider.name}`}
                            >
                              <MoreHorizontal />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end' className='rounded-lg'>
                            <DropdownMenuItem onClick={() => openEditProviderDialog(provider)}>
                              <Pencil />
                              Edit provider
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => openCreateModelDialog(provider)}>
                              <Plus />
                              Add model
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant='destructive'
                              onClick={() => setDeleteDialog({ kind: 'provider', provider })}
                            >
                              <Trash2 />
                              Delete provider
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </>
                    }
                  />
                </li>
              )
            })}
          </ul>
        )}
        {filtered.length > pageSize ? (
          <div className='overflow-hidden rounded-xl border border-border'>
            <TableFooterBar
              page={currentPage}
              pageSize={pageSize}
              total={filtered.length}
              onPageChange={setPage}
              onPageSizeChange={(value) => {
                setPageSize(value)
                setPage(1)
              }}
            />
          </div>
        ) : null}
      </section>

      {!loading && selectedProvider ? (
        <section
          aria-label={`Models on ${selectedProvider.name}`}
          className='flex flex-col gap-3'
        >
          <SectionHeading
            title={`Models on ${selectedProvider.name}`}
            count={selectedProvider.models.length}
            right={
              <Button variant='outline' onClick={() => openCreateModelDialog(selectedProvider)}>
                <Plus />
                Add model
              </Button>
            }
          />
          <TableCard>
            {selectedProvider.models.length === 0 ? (
              <LakeEmpty
                icon={Cpu}
                title='No models yet'
                description='Add a model this provider serves.'
              />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className='ps-2.5'>Model</TableHead>
                    <TableHead className='hidden w-[220px] md:table-cell'>Display name</TableHead>
                    <TableHead className='hidden w-[100px] sm:table-cell'>Type</TableHead>
                    <TableHead className='w-[130px] text-right'>Max tokens / size</TableHead>
                    <TableHead className='w-[100px]'>Status</TableHead>
                    <TableHead className='w-[52px] pe-2.5'>
                      <span className='sr-only'>Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {selectedProvider.models.map((model) => (
                    <TableRow key={model.id} className='h-10'>
                      <TableCell className='ps-2.5'>
                        <span className='block truncate type-mono'>{model.name}</span>
                      </TableCell>
                      <TableCell className='hidden md:table-cell'>
                        <span className='block truncate'>{model.display_name ?? '—'}</span>
                        {model.type === 'embedding' && model.logical_alias ? (
                          <span className='block truncate type-caption text-muted-foreground'>
                            {model.logical_alias} · {model.revision}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className='hidden sm:table-cell'>
                        <Badge variant='secondary'>
                          {MODEL_TYPES.find((t) => t.value === model.type)?.label ?? model.type}
                        </Badge>
                      </TableCell>
                      <TableCell className='text-right tabular-nums'>
                        {model.type === 'embedding'
                          ? model.dimensions
                            ? `${model.dimensions.toLocaleString()} dims`
                            : '—'
                          : (model.max_tokens?.toLocaleString() ?? '—')}
                      </TableCell>
                      <TableCell>
                        <StatusBadge tone={model.is_active ? 'success' : 'neutral'}>
                          {model.is_active ? 'Active' : 'Off'}
                        </StatusBadge>
                      </TableCell>
                      <TableCell className='pe-2.5 text-right'>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant='ghost'
                              size='icon-sm'
                              aria-label={`Actions for ${model.name}`}
                            >
                              <MoreHorizontal />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end' className='rounded-lg'>
                            <DropdownMenuItem
                              onClick={() => openEditModelDialog(selectedProvider, model)}
                            >
                              <Pencil />
                              Edit model
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant='destructive'
                              onClick={() =>
                                setDeleteDialog({
                                  kind: 'model',
                                  provider: selectedProvider,
                                  model,
                                })
                              }
                            >
                              <Trash2 />
                              Delete model
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </TableCard>
        </section>
      ) : null}

      {drawerProvider ? (
        <ProviderDrawer
          provider={drawerProvider}
          open={drawerProviderId !== null}
          onOpenChange={(next) => { if (!next) setDrawerProviderId(null) }}
          isDefaultProvider={defaultProviderId === drawerProvider.id}
          onSaved={fetchAllModels}
          onEditAll={() => { const target = providers.find((item) => item.id === drawerProvider.id); setDrawerProviderId(null); if (target) openEditProviderDialog(target) }}
          onDelete={() => { const target = providers.find((item) => item.id === drawerProvider.id); setDrawerProviderId(null); if (target) setDeleteDialog({ kind: 'provider', provider: target }) }}
        />
      ) : null}
      {(
        <Dialog open={providerDialogOpen} onOpenChange={setProviderDialogOpen}>
        <DialogContent placement='top' className='top-[90px] sm:max-w-[540px]'>
          <DialogTitleRow
            title={providerEditMode === 'edit' ? 'Edit provider' : 'Add provider'}
            description={
              providerEditMode === 'edit'
                ? 'Change how LakeSpace connects to this provider.'
                : 'Connect a model provider for Astro, agents and SQL AI functions.'
            }
          />
          {providerEditMode === 'edit' ? providerFields : wizardFields}
          <DialogFooter className='sm:items-center'>
            {providerEditMode === 'create' && providerStep > 0 ? (
              <Button
                variant='ghost'
                className='sm:me-auto'
                onClick={() => setProviderStep((step) => step - 1)}
              >
                <ChevronLeft />
                Back
              </Button>
            ) : null}
            <Button
              variant='ghost'
              onClick={() => setProviderDialogOpen(false)}
            >
              Cancel
            </Button>
            {providerEditMode === 'create' && providerStep < 2 ? (
              <Button
                disabled={providerStep === 1 && !connectionReady}
                onClick={() => setProviderStep((step) => step + 1)}
              >
                Continue
              </Button>
            ) : (
              <Button onClick={handleSaveProvider} disabled={submitting}>
                {submitting && <Loader2 className='animate-spin' />}
                {providerEditMode === 'edit' ? 'Save changes' : 'Create provider'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}

      {/* Model Dialog (Create + Edit) */}
      <Dialog open={modelDialogOpen} onOpenChange={setModelDialogOpen}>
        <DialogContent className='sm:max-w-[480px]'>
          <DialogHeader>
            <DialogTitle>
              {modelEditMode === 'edit' ? 'Edit model' : 'Add model'}
              {modelDialogProvider && (
                <span className='ml-1.5 text-muted-foreground'>
                  {modelEditMode === 'edit'
                    ? `· ${modelDialogProvider.name}`
                    : `to ${modelDialogProvider.name}`}
                </span>
              )}
            </DialogTitle>
            <DialogDescription>
              {modelEditMode === 'edit'
                ? 'Update model configuration.'
                : 'Register an LLM or embedding model under this provider.'}
            </DialogDescription>
          </DialogHeader>
          <div className='flex flex-col gap-3.5'>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='model-name'>Model name</Label>
              <Input
                id='model-name'
                placeholder='e.g. gpt-4o, claude-sonnet-4'
                value={modelForm.name}
                onChange={(e) =>
                  setModelForm((f) => ({ ...f, name: e.target.value }))
                }
              />
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='model-display'>Display name (optional)</Label>
              <Input
                id='model-display'
                placeholder='e.g. GPT-4o (128K context)'
                value={modelForm.display_name}
                onChange={(e) =>
                  setModelForm((f) => ({
                    ...f,
                    display_name: e.target.value,
                  }))
                }
              />
            </div>
            <div className='grid grid-cols-2 gap-3'>
              <div className='flex flex-col gap-1.5'>
                <Label htmlFor='model-type'>Type</Label>
                <Select
                  value={modelForm.type}
                  disabled={modelEditMode === 'edit'}
                  onValueChange={(v) =>
                    setModelForm((f) => ({ ...f, type: v as ModelType }))
                  }
                >
                  <SelectTrigger id='model-type'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MODEL_TYPES.map((t) => (
                      <SelectItem key={t.value} value={t.value}>
                        {t.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {modelForm.type === 'llm' && (
                <div className='flex flex-col gap-1.5'>
                  <Label htmlFor='model-tokens'>Max tokens</Label>
                  <Input
                    id='model-tokens'
                    type='number'
                    placeholder='4096'
                    value={modelForm.max_tokens}
                    onChange={(e) =>
                      setModelForm((f) => ({
                        ...f,
                        max_tokens: e.target.value,
                      }))
                    }
                  />
                </div>
              )}
            </div>
            {modelForm.type === 'embedding' && (
              <div className='flex flex-col gap-3.5 rounded-lg border border-border p-3'>
                <div className='flex flex-col gap-1.5'>
                  <Label htmlFor='model-alias'>Logical alias</Label>
                  <Input
                    id='model-alias'
                    placeholder='lakespace.embedding.default'
                    value={modelForm.logical_alias}
                    onChange={(e) =>
                      setModelForm((f) => ({
                        ...f,
                        logical_alias: e.target.value,
                      }))
                    }
                  />
                </div>
                <div className='grid grid-cols-2 gap-3'>
                  <div className='flex flex-col gap-1.5'>
                    <Label htmlFor='model-revision'>Revision</Label>
                    <Input
                      id='model-revision'
                      placeholder='2026-09'
                      value={modelForm.revision}
                      onChange={(e) =>
                        setModelForm((f) => ({
                          ...f,
                          revision: e.target.value,
                        }))
                      }
                    />
                  </div>
                  <div className='flex flex-col gap-1.5'>
                    <Label htmlFor='model-dimensions'>Dimensions</Label>
                    <Input
                      id='model-dimensions'
                      type='number'
                      min={1}
                      placeholder='1536'
                      value={modelForm.dimensions}
                      onChange={(e) =>
                        setModelForm((f) => ({
                          ...f,
                          dimensions: e.target.value,
                        }))
                      }
                    />
                  </div>
                </div>
                <div className='flex flex-col gap-1.5'>
                  <Label htmlFor='model-metric'>Distance metric</Label>
                  <Select
                    value={modelForm.metric}
                    onValueChange={(v) =>
                      setModelForm((f) => ({ ...f, metric: v }))
                    }
                  >
                    <SelectTrigger id='model-metric'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value='cosine'>Cosine</SelectItem>
                      <SelectItem value='l2'>L2</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='model-params'>
                Default Params (JSON, optional)
              </Label>
              <Input
                id='model-params'
                placeholder='{"temperature": 0.7}'
                value={modelForm.default_params}
                onChange={(e) =>
                  setModelForm((f) => ({
                    ...f,
                    default_params: e.target.value,
                  }))
                }
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setModelDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleSaveModel} disabled={submitting}>
              {submitting && <Loader2 className='animate-spin' />}
              {modelEditMode === 'edit' ? 'Save changes' : 'Create model'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation */}
      <Dialog
        open={!!deleteDialog}
        onOpenChange={(open) => !open && setDeleteDialog(null)}
      >
        <DialogContent className='sm:max-w-[440px]'>
          <DialogHeader>
            <DialogTitle>
              {deleteDialog?.kind === 'provider' ? 'Delete provider' : 'Delete model'}
            </DialogTitle>
            <DialogDescription>
              {deleteDialog?.kind === 'provider'
                ? `Delete provider "${deleteDialog.provider.name}"? This will also delete all ${deleteDialog.provider.model_count} model(s) under it.`
                : `Delete model "${deleteDialog?.model.name}" from "${deleteDialog?.provider.name}"?`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setDeleteDialog(null)}>
              Cancel
            </Button>
            <Button
              variant='destructive'
              onClick={handleDelete}
              disabled={submitting}
            >
              {submitting && <Loader2 className='animate-spin' />}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
