import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  SquareFunction,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  Callout,
  LakeEmpty,
  SectionHeading,
  Segmented,
  SkeletonRows,
  TableCard,
  Toolbar,
  ToolbarSearch,
  ToolbarSpacer,
} from '@/features/monitoring/components/lake-kit'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useQuery } from '@tanstack/react-query'
import { StatusBadge } from '@/components/ui/status-badge'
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
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'

// ── Types ──────────────────────────────────────────────────────

type FunctionType =
  | 'complete'
  | 'sentiment'
  | 'classify'
  | 'summarize'
  | 'extract'
  | 'translate'
  | 'filter'
  | 'embed'

type Alias = {
  id: string
  alias_name: string
  function_type: string
  provider_id: string
  provider_name: string | null
  model_id: string | null
  model_name: string | null
  system_prompt: string | null
  default_params: Record<string, unknown> | null
  is_default: boolean
  is_active: boolean
  created_at: string | null
  updated_at: string | null
  created_by: string | null
}

type UDFStatusItem = {
  function_name: string
  function_type: string
  alias_name: string | null
  provider_name: string | null
  model_name: string | null
  registered: boolean
  error: string | null
}

type ProviderOption = {
  id: string
  name: string
  type: string
}

type ModelOption = {
  id: string
  name: string
  type: string
  display_name: string | null
}

// ── Constants ───────────────────────────────────────────────────

const FUNCTION_TYPES: { value: FunctionType; label: string; udfName: string }[] =
  [
    { value: 'complete', label: 'Complete', udfName: 'AI_COMPLETE' },
    { value: 'sentiment', label: 'Sentiment', udfName: 'AI_SENTIMENT' },
    { value: 'classify', label: 'Classify', udfName: 'AI_CLASSIFY' },
    { value: 'summarize', label: 'Summarize', udfName: 'AI_SUMMARIZE' },
    { value: 'extract', label: 'Extract', udfName: 'AI_EXTRACT' },
    { value: 'translate', label: 'Translate', udfName: 'AI_TRANSLATE' },
    { value: 'filter', label: 'Filter', udfName: 'AI_FILTER' },
    { value: 'embed', label: 'Embed', udfName: 'AI_EMBED' },
  ]

export const SQL_FUNCTION_COUNT = FUNCTION_TYPES.length
/** Functions with a model come first; then the order SQL users meet them in. */
const DISPLAY_ORDER: FunctionType[] = ['complete', 'classify', 'extract', 'summarize', 'sentiment', 'translate', 'embed', 'filter']

/** What each function does, in the words the Functions table uses. */
const FUNCTION_PURPOSE: Record<FunctionType, string> = {
  complete: 'Answers a prompt with text',
  sentiment: 'Rates how positive text sounds',
  classify: 'Picks one label from a list',
  summarize: 'Shortens text to a summary',
  extract: 'Pulls named fields out of text',
  translate: 'Translates text',
  filter: 'Says whether text matches a condition',
  embed: 'Turns text into a vector',
}

const emptyAliasForm = {
  alias_name: '',
  function_type: 'complete' as FunctionType,
  provider_id: '',
  model_id: '',
  system_prompt: '',
  default_params: '',
  is_default: true,
}

// ── Helpers ─────────────────────────────────────────────────────

function getUDFName(functionType: string): string {
  return (
    FUNCTION_TYPES.find((ft) => ft.value === functionType)?.udfName ??
    `AI_${functionType.toUpperCase()}`
  )
}

function getFunctionTypeLabel(functionType: string): string {
  return (
    FUNCTION_TYPES.find((ft) => ft.value === functionType)?.label ??
    functionType
  )
}

// ── Component ───────────────────────────────────────────────────

export function FunctionsTab() {
  const [aliases, setAliases] = useState<Alias[]>([])
  const [udfStatuses, setUdfStatuses] = useState<UDFStatusItem[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [stateFilter, setStateFilter] = useState<'all' | 'on' | 'off'>('all')
  const [functionSearch, setFunctionSearch] = useState('')
  const [toggling, setToggling] = useState<string | null>(null)
  const usage = useQuery({
    queryKey: ['ai', 'function-usage', 7],
    queryFn: () => api.get<{ days: number; calls: Record<string, number> }>('/ai/aliases/usage?days=7'),
    retry: false,
    staleTime: 60_000,
  })

  // Provider/model options for the form
  const [providerOptions, setProviderOptions] = useState<ProviderOption[]>([])
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([])

  // Dialog state
  const [aliasDialogOpen, setAliasDialogOpen] = useState(false)
  const [aliasEditMode, setAliasEditMode] = useState<'create' | 'edit'>(
    'create'
  )
  const [editingAliasId, setEditingAliasId] = useState<string | null>(null)

  const [deleteDialog, setDeleteDialog] = useState<Alias | null>(null)

  // Form state
  const [aliasForm, setAliasForm] = useState({ ...emptyAliasForm })
  const [submitting, setSubmitting] = useState(false)

  // Register UDFs state
  const [registering, setRegistering] = useState(false)

  // ── Data fetching ─────────────────────────────────────────────

  const fetchAliases = useCallback(async () => {
    try {
      const res = await api.get<{ aliases: Alias[]; count: number }>(
        '/ai/aliases'
      )
      setAliases(res.aliases)
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to load function aliases'
      )
    }
  }, [])

  const fetchUDFStatus = useCallback(async () => {
    try {
      const res = await api.get<{
        functions: UDFStatusItem[]
        total: number
        registered: number
        failed: number
      }>('/ai/aliases/udf-status')
      setUdfStatuses(res.functions)
    } catch {
      // UDF status is non-critical; silently fail
    }
  }, [])

  const fetchProviderOptions = useCallback(async () => {
    try {
      const res = await api.get<{
        providers: ProviderOption[]
        count: number
      }>('/ai/providers')
      setProviderOptions(res.providers)
    } catch {
      // Non-critical
    }
  }, [])

  const fetchModelOptions = useCallback(
    async (providerId: string) => {
      if (!providerId) {
        setModelOptions([])
        return
      }
      try {
        const res = await api.get<{
          models: ModelOption[]
          count: number
        }>(`/ai/providers/${providerId}/models`)
        setModelOptions(res.models)
      } catch {
        setModelOptions([])
      }
    },
    []
  )

  const fetchAll = useCallback(async () => {
    setLoading(true)
    await Promise.all([fetchAliases(), fetchUDFStatus(), fetchProviderOptions()])
    setLoading(false)
  }, [fetchAliases, fetchUDFStatus, fetchProviderOptions])

  useEffect(() => {
    fetchAll()
  }, [fetchAll])

  // When provider changes in the form, fetch models
  useEffect(() => {
    if (aliasDialogOpen && aliasForm.provider_id) {
      fetchModelOptions(aliasForm.provider_id)
    }
  }, [aliasDialogOpen, aliasForm.provider_id, fetchModelOptions])

  // ── Build UDF status map ──────────────────────────────────────

  const udfStatusMap = useMemo(() => {
    const map = new Map<string, UDFStatusItem>()
    for (const s of udfStatuses) {
      map.set(s.function_type, s)
    }
    return map
  }, [udfStatuses])

  // ── Filtering ─────────────────────────────────────────────────

  const filtered = useMemo(() => {
    let result = aliases
    if (typeFilter) {
      result = result.filter((a) => a.function_type === typeFilter)
    }
    if (search.trim()) {
      const q = search.toLowerCase()
      result = result.filter(
        (a) =>
          a.alias_name.toLowerCase().includes(q) ||
          a.function_type.toLowerCase().includes(q) ||
          (a.provider_name ?? '').toLowerCase().includes(q) ||
          (a.model_name ?? '').toLowerCase().includes(q) ||
          getUDFName(a.function_type).toLowerCase().includes(q)
      )
    }
    return result
  }, [aliases, search, typeFilter])

  // ── One row per SQL function (frame 60b) ─────────────────────

  const functionRows = useMemo(
    () =>
      [...FUNCTION_TYPES]
        .sort((a, b) => DISPLAY_ORDER.indexOf(a.value) - DISPLAY_ORDER.indexOf(b.value))
        .map((ft) => {
        const alias =
          aliases.find((a) => a.function_type === ft.value && a.is_default) ?? null
        return {
          ...ft,
          sqlName: ft.udfName.toLowerCase(),
          alias,
          on: Boolean(alias?.is_active),
          status: udfStatusMap.get(ft.value) ?? null,
          calls: usage.data ? (usage.data.calls[ft.udfName] ?? 0) : null,
        }
      })
        .sort((a, b) => Number(!a.alias) - Number(!b.alias)),
    [aliases, udfStatusMap, usage.data]
  )
  const onCount = functionRows.filter((row) => row.on).length
  const shownFunctions = functionRows.filter(
    (row) =>
      (stateFilter === 'all' || (stateFilter === 'on') === row.on) &&
      (!functionSearch.trim() ||
        `${row.sqlName} ${FUNCTION_PURPOSE[row.value]} ${row.alias?.model_name ?? ''} ${row.alias?.provider_name ?? ''}`
          .toLowerCase()
          .includes(functionSearch.trim().toLowerCase()))
  )

  const setAliasActive = async (alias: Alias, active: boolean) => {
    setToggling(alias.id)
    try {
      await api.put(`/ai/aliases/${alias.id}`, { is_active: active })
      toast.success(
        `${getUDFName(alias.function_type).toLowerCase()} turned ${active ? 'on' : 'off'}`
      )
      await fetchAliases()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to change the function')
    } finally {
      setToggling(null)
    }
  }

  const openAliasFor = (functionType: FunctionType) => {
    setAliasForm({ ...emptyAliasForm, function_type: functionType })
    setAliasEditMode('create')
    setEditingAliasId(null)
    setModelOptions([])
    setAliasDialogOpen(true)
  }

  // ── Alias Dialog ──────────────────────────────────────────────

  const openCreateAliasDialog = () => {
    setAliasForm({ ...emptyAliasForm })
    setAliasEditMode('create')
    setEditingAliasId(null)
    setModelOptions([])
    setAliasDialogOpen(true)
  }

  const openEditAliasDialog = (alias: Alias) => {
    setAliasForm({
      alias_name: alias.alias_name,
      function_type: alias.function_type as FunctionType,
      provider_id: alias.provider_id,
      model_id: alias.model_id ?? '',
      system_prompt: alias.system_prompt ?? '',
      default_params: alias.default_params
        ? JSON.stringify(alias.default_params)
        : '',
      is_default: alias.is_default,
    })
    setAliasEditMode('edit')
    setEditingAliasId(alias.id)
    setAliasDialogOpen(true)
  }

  const handleSaveAlias = async () => {
    if (!aliasForm.alias_name.trim()) {
      toast.error('Alias name is required')
      return
    }
    if (!aliasForm.provider_id) {
      toast.error('Provider is required')
      return
    }
    setSubmitting(true)
    try {
      const body: Record<string, unknown> = {
        alias_name: aliasForm.alias_name.trim(),
        function_type: aliasForm.function_type,
        provider_id: aliasForm.provider_id,
        is_default: aliasForm.is_default,
      }
      if (aliasForm.model_id) {
        body.model_id = aliasForm.model_id
      }
      if (aliasForm.system_prompt.trim()) {
        body.system_prompt = aliasForm.system_prompt.trim()
      }
      if (aliasForm.default_params.trim()) {
        body.default_params = JSON.parse(aliasForm.default_params)
      }

      if (aliasEditMode === 'edit' && editingAliasId) {
        await api.put(`/ai/aliases/${editingAliasId}`, body)
        toast.success(`Alias '${aliasForm.alias_name}' updated`)
      } else {
        await api.post('/ai/aliases', body)
        toast.success(`Alias '${aliasForm.alias_name}' created`)
      }

      setAliasDialogOpen(false)
      await Promise.all([fetchAliases(), fetchUDFStatus()])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save alias')
    } finally {
      setSubmitting(false)
    }
  }

  // ── Delete ────────────────────────────────────────────────────

  const handleDelete = async () => {
    if (!deleteDialog) return
    setSubmitting(true)
    try {
      await api.delete(`/ai/aliases/${deleteDialog.id}`)
      toast.success(`Alias '${deleteDialog.alias_name}' deleted`)
      setDeleteDialog(null)
      await Promise.all([fetchAliases(), fetchUDFStatus()])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete alias')
    } finally {
      setSubmitting(false)
    }
  }

  // ── Register UDFs ─────────────────────────────────────────────

  const handleRegisterUDFs = async () => {
    setRegistering(true)
    try {
      const result = await api.post<{
        success: boolean
        registered: number
        failed: number
        details: UDFStatusItem[]
      }>('/ai/aliases/register-udfs')
      if (result.success) {
        toast.success(
          `Registered ${result.registered} UDF(s)`
        )
      } else {
        toast.warning(
          `Registered ${result.registered}, failed ${result.failed} UDF(s)`
        )
      }
      await fetchUDFStatus()
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to register UDFs'
      )
    } finally {
      setRegistering(false)
    }
  }

  // ── Summary stats ─────────────────────────────────────────────

  const totalUDFCount = udfStatuses.length
  const failedCount = udfStatuses.filter((s) => !s.registered).length

  // ── Render ────────────────────────────────────────────────────


  return (
    <div className='flex flex-col gap-4'>
      <Callout
        tone={failedCount > 0 ? 'warning' : 'info'}
        action={
          failedCount > 0 ? (
            <Button variant='outline' size='sm' onClick={handleRegisterUDFs} disabled={registering}>
              {registering ? <Loader2 className='animate-spin' /> : <RefreshCw />}
              Register all
            </Button>
          ) : undefined
        }
      >
        Call these inside SQL, for example{' '}
        SELECT ai_classify(review, 'refund,delivery') FROM reviews.
        They run as the caller's role, and each call counts in AI Monitoring.
        {failedCount > 0
          ? ` ${failedCount} of ${totalUDFCount} functions could not be registered.`
          : ''}
      </Callout>

      <Toolbar>
        <ToolbarSearch value={functionSearch} onChange={setFunctionSearch} placeholder='Search functions' />
        <Segmented
          label='Function state'
          items={[
            { value: 'all' as const, label: 'All', count: functionRows.length },
            { value: 'on' as const, label: 'On', count: onCount },
            { value: 'off' as const, label: 'Off', count: functionRows.length - onCount },
          ]}
          value={stateFilter}
          onChange={setStateFilter}
        />
      </Toolbar>

      <TableCard>
        {loading ? (
          <SkeletonRows rows={8} label='Loading SQL AI functions' />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className='ps-2.5'>Function</TableHead>
                <TableHead className='hidden md:table-cell'>What it does</TableHead>
                <TableHead className='w-[220px]'>Model</TableHead>
                <TableHead className='hidden w-[100px] text-right sm:table-cell'>Calls · 7 d</TableHead>
                <TableHead className='w-[80px]'>Enabled</TableHead>
                <TableHead className='w-[44px] pe-2.5'>
                  <span className='sr-only'>Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shownFunctions.map((row) => (
                <TableRow key={row.value} className='h-10'>
                  <TableCell className='ps-2.5'>
                    <span className='flex items-center gap-2'>
                      <span className='type-mono text-foreground'>{row.sqlName}</span>
                      {row.status && !row.status.registered ? (
                        <StatusBadge tone='danger' title={row.status.error ?? undefined}>
                          Not registered
                        </StatusBadge>
                      ) : null}
                    </span>
                  </TableCell>
                  <TableCell className='hidden text-ink-secondary md:table-cell'>
                    {FUNCTION_PURPOSE[row.value]}
                  </TableCell>
                  <TableCell className='max-w-0'>
                    {row.alias ? (
                      <span className='flex min-w-0 flex-col'>
                        <span className='truncate text-foreground'>
                          {row.alias.model_name ?? 'Provider default'}
                        </span>
                        <span className='truncate type-caption text-muted-foreground'>
                          {row.alias.provider_name ?? '—'}
                        </span>
                      </span>
                    ) : (
                      <span className='text-muted-foreground'>Not set</span>
                    )}
                  </TableCell>
                  <TableCell className='hidden text-right tabular-nums sm:table-cell'>
                    {row.calls ? row.calls.toLocaleString('en-US') : '—'}
                  </TableCell>
                  <TableCell>
                    <Switch
                      aria-label={`${row.sqlName} enabled`}
                      checked={row.on}
                      disabled={!row.alias || toggling === row.alias.id}
                      onCheckedChange={(on) => row.alias && setAliasActive(row.alias, on)}
                    />
                  </TableCell>
                  <TableCell className='pe-2.5 text-right'>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant='ghost' size='icon-sm' aria-label={`Actions for ${row.sqlName}`}>
                          <MoreHorizontal />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align='end' className='rounded-lg'>
                        {row.alias ? (
                          <DropdownMenuItem onClick={() => row.alias && openEditAliasDialog(row.alias)}>
                            <Pencil />
                            Change model
                          </DropdownMenuItem>
                        ) : null}
                        <DropdownMenuItem onClick={() => openAliasFor(row.value)}>
                          <Plus />
                          {row.alias ? 'Add another alias' : 'Choose a model'}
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

      <SectionHeading
        title='Function aliases'
        count={aliases.length}
        description='Each alias maps a function to a provider and model. SQL uses the default alias unless a query names another.'
        className='mt-2'
        right={
          // The warning callout above already offers Register all after a failure.
          failedCount > 0 ? undefined : (
            <Button variant='ghost' onClick={handleRegisterUDFs} disabled={registering}>
              {registering ? <Loader2 className='animate-spin' /> : <RefreshCw />}
              Register all
            </Button>
          )
        }
      />

      <Toolbar>
        <ToolbarSearch value={search} onChange={setSearch} placeholder='Search aliases' />
        <Segmented
          label='Function type'
          items={[
            { value: '', label: 'All' },
            ...FUNCTION_TYPES.map((ft) => ({ value: ft.value, label: ft.label })),
          ]}
          value={typeFilter}
          onChange={setTypeFilter}
        />
        <ToolbarSpacer />
        <span className='type-caption text-muted-foreground'>
          {filtered.length} {filtered.length === 1 ? 'alias' : 'aliases'}
        </span>
        <Button variant='outline' onClick={openCreateAliasDialog}>
          <Plus />
          Add function alias
        </Button>
      </Toolbar>

      <TableCard>
        {loading ? (
          <SkeletonRows rows={4} label='Loading function aliases' />
        ) : filtered.length === 0 ? (
          <LakeEmpty
            icon={SquareFunction}
            title='No function aliases yet'
            description='Map SQL functions such as AI_COMPLETE to a provider and model.'
            action={
              <Button variant='outline' onClick={openCreateAliasDialog}>
                <Plus />
                Create your first alias
              </Button>
            }
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className='ps-2.5'>SQL function</TableHead>
                <TableHead className='hidden w-[120px] lg:table-cell'>Type</TableHead>
                <TableHead>Alias</TableHead>
                <TableHead className='hidden md:table-cell'>Provider</TableHead>
                <TableHead className='hidden lg:table-cell'>Model</TableHead>
                <TableHead className='w-[90px]'>Default</TableHead>
                <TableHead className='w-[110px]'>Registration</TableHead>
                <TableHead className='w-[52px] pe-2.5'>
                  <span className='sr-only'>Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((alias) => {
                const udfStatus = udfStatusMap.get(alias.function_type)
                const isRegistered = udfStatus?.registered ?? false
                return (
                  <TableRow key={alias.id} className={cn(!alias.is_active && 'opacity-50')}>
                    <TableCell className='ps-2.5'>
                      <span className='type-mono'>{getUDFName(alias.function_type)}</span>
                    </TableCell>
                    <TableCell className='hidden text-ink-secondary lg:table-cell'>
                      {getFunctionTypeLabel(alias.function_type)}
                    </TableCell>
                    <TableCell className='max-w-0'>
                      <span className='block truncate'>{alias.alias_name}</span>
                    </TableCell>
                    <TableCell className='hidden max-w-0 md:table-cell'>
                      <span className='block truncate text-ink-secondary'>
                        {alias.provider_name ?? '—'}
                      </span>
                    </TableCell>
                    <TableCell className='hidden max-w-0 lg:table-cell'>
                      <span className='block truncate type-mono text-ink-secondary'>
                        {alias.model_name ?? '—'}
                      </span>
                    </TableCell>
                    <TableCell>
                      {alias.is_default ? (
                        <StatusBadge tone='info'>Default</StatusBadge>
                      ) : (
                        <span className='text-muted-foreground'>—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {alias.is_default ? (
                        <StatusBadge
                          tone={isRegistered ? 'success' : 'danger'}
                          title={isRegistered ? undefined : (udfStatus?.error ?? 'Not registered')}
                        >
                          {isRegistered ? 'Registered' : 'Failed'}
                        </StatusBadge>
                      ) : (
                        <span className='text-muted-foreground'>—</span>
                      )}
                    </TableCell>
                    <TableCell className='pe-2.5 text-right'>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant='ghost'
                            size='icon-sm'
                            aria-label={`Actions for ${alias.alias_name}`}
                          >
                            <MoreHorizontal />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align='end' className='rounded-lg'>
                          <DropdownMenuItem onClick={() => openEditAliasDialog(alias)}>
                            <Pencil />
                            Edit alias
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            variant='destructive'
                            onClick={() => setDeleteDialog(alias)}
                          >
                            <Trash2 />
                            Delete alias
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )}
      </TableCard>

      {/* Alias Dialog (Create + Edit) */}
      <Dialog open={aliasDialogOpen} onOpenChange={setAliasDialogOpen}>
        <DialogContent className='max-w-lg'>
          <DialogHeader>
            <DialogTitle>
              {aliasEditMode === 'edit'
                ? 'Edit function alias'
                : 'Create function alias'}
            </DialogTitle>
            <DialogDescription>
              {aliasEditMode === 'edit'
                ? 'Update the alias mapping from a SQL function to a provider and model.'
                : 'Map an LLM function type (e.g. Complete, Sentiment) to a specific provider and model. This registers a SQL UDF.'}
            </DialogDescription>
          </DialogHeader>
          <div className='space-y-4 py-2'>
            <div className='grid grid-cols-2 gap-4'>
              <div className='space-y-2'>
                <Label htmlFor='alias-name'>Alias name</Label>
                <Input
                  id='alias-name'
                  placeholder='e.g. default_complete'
                  value={aliasForm.alias_name}
                  onChange={(e) =>
                    setAliasForm((f) => ({
                      ...f,
                      alias_name: e.target.value,
                    }))
                  }
                />
              </div>
              <div className='space-y-2'>
                <Label htmlFor='alias-type'>Function Type</Label>
                <Select
                  value={aliasForm.function_type}
                  onValueChange={(v) =>
                    setAliasForm((f) => ({
                      ...f,
                      function_type: v as FunctionType,
                    }))
                  }
                >
                  <SelectTrigger id='alias-type'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FUNCTION_TYPES.map((ft) => (
                      <SelectItem key={ft.value} value={ft.value}>
                        <span className='flex items-center gap-2'>
                          {ft.label}
                          <span className='font-mono text-xs text-muted-foreground'>
                            ({ft.udfName})
                          </span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className='grid grid-cols-2 gap-4'>
              <div className='space-y-2'>
                <Label htmlFor='alias-provider'>Provider</Label>
                <Select
                  value={aliasForm.provider_id}
                  onValueChange={(v) =>
                    setAliasForm((f) => ({
                      ...f,
                      provider_id: v,
                      model_id: '',
                    }))
                  }
                >
                  <SelectTrigger id='alias-provider'>
                    <SelectValue placeholder='Select provider' />
                  </SelectTrigger>
                  <SelectContent>
                    {providerOptions.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className='space-y-2'>
                <Label htmlFor='alias-model'>Model (optional)</Label>
                <Select
                  value={aliasForm.model_id || '_none'}
                  onValueChange={(v) =>
                    setAliasForm((f) => ({
                      ...f,
                      model_id: v === '_none' ? '' : v,
                    }))
                  }
                >
                  <SelectTrigger id='alias-model'>
                    <SelectValue placeholder='Select model' />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='_none'>None (use provider default)</SelectItem>
                    {modelOptions.map((m) => (
                      <SelectItem key={m.id} value={m.id}>
                        {m.display_name ?? m.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className='space-y-2'>
              <Label htmlFor='alias-prompt'>System prompt (optional)</Label>
              <Textarea
                id='alias-prompt'
                placeholder='Replaces the default system prompt'
                value={aliasForm.system_prompt}
                onChange={(e) =>
                  setAliasForm((f) => ({
                    ...f,
                    system_prompt: e.target.value,
                  }))
                }
                rows={3}
                className='text-xs'
              />
            </div>

            <div className='space-y-2'>
              <Label htmlFor='alias-params'>
                Default params (JSON, optional)
              </Label>
              <Input
                id='alias-params'
                placeholder='{"temperature": 0.7}'
                value={aliasForm.default_params}
                onChange={(e) =>
                  setAliasForm((f) => ({
                    ...f,
                    default_params: e.target.value,
                  }))
                }
              />
            </div>

            <div className='flex items-center gap-2'>
              <input
                type='checkbox'
                id='alias-default'
                checked={aliasForm.is_default}
                onChange={(e) =>
                  setAliasForm((f) => ({
                    ...f,
                    is_default: e.target.checked,
                  }))
                }
                className='size-4 rounded border-border'
              />
              <Label htmlFor='alias-default' className='cursor-pointer text-sm'>
                Set as default alias for this function type
              </Label>
            </div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setAliasDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleSaveAlias} disabled={submitting}>
              {submitting && (
                <Loader2 className='mr-2 size-3.5 animate-spin' />
              )}
              {aliasEditMode === 'edit' ? 'Save changes' : 'Create alias'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation */}
      <Dialog
        open={!!deleteDialog}
        onOpenChange={(open) => !open && setDeleteDialog(null)}
      >
        <DialogContent className='max-w-md'>
          <DialogHeader>
            <DialogTitle>Delete function alias</DialogTitle>
            <DialogDescription>
              Delete function alias "{deleteDialog?.alias_name}"? This will
              remove the alias mapping. If it was the default alias for{' '}
              <span className='font-mono'>
                {deleteDialog && getUDFName(deleteDialog.function_type)}
              </span>
              , the UDF may need to be re-registered.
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
              {submitting && (
                <Loader2 className='mr-2 size-3.5 animate-spin' />
              )}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
