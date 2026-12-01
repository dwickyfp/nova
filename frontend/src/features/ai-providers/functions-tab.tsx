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
  LakeEmpty,
  Segmented,
  SkeletonRows,
  TableCard,
  Toolbar,
  ToolbarSearch,
  ToolbarSpacer,
} from '@/features/monitoring/components/lake-kit'
import { Button } from '@/components/ui/button'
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
  const [showUdfStatus, setShowUdfStatus] = useState(false)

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

  const registeredCount = udfStatuses.filter((s) => s.registered).length
  const totalUDFCount = udfStatuses.length
  const failedCount = udfStatuses.filter((s) => !s.registered).length

  // ── Render ────────────────────────────────────────────────────


  return (
    <div className='flex flex-col gap-4'>
      <div className='flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3'>
        <div className='flex min-w-0 flex-col'>
          <span className='type-body-medium text-foreground'>SQL function registration</span>
          <span className='type-caption text-muted-foreground'>
            {registeredCount} of {totalUDFCount} registered
            {failedCount > 0 ? ` · ${failedCount} failed` : ''}
          </span>
        </div>
        {failedCount > 0 ? <StatusBadge tone='danger'>{failedCount} failed</StatusBadge> : null}
        <div className='ms-auto flex items-center gap-2'>
          <Button variant='ghost' onClick={() => setShowUdfStatus(!showUdfStatus)}>
            {showUdfStatus ? 'Hide details' : 'Show details'}
          </Button>
          <Button variant='outline' onClick={handleRegisterUDFs} disabled={registering}>
            {registering ? <Loader2 className='animate-spin' /> : <RefreshCw />}
            Register all
          </Button>
        </div>
      </div>

      {showUdfStatus && udfStatuses.length > 0 && (
        <TableCard>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className='ps-2.5'>Function</TableHead>
                <TableHead className='w-[140px]'>Type</TableHead>
                <TableHead className='hidden md:table-cell'>Provider and model</TableHead>
                <TableHead className='w-[120px] pe-2.5'>State</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {udfStatuses.map((status) => (
                <TableRow key={status.function_name}>
                  <TableCell className='ps-2.5'>
                    <span className='type-mono'>{status.function_name}</span>
                  </TableCell>
                  <TableCell>{getFunctionTypeLabel(status.function_type)}</TableCell>
                  <TableCell className='hidden max-w-0 md:table-cell'>
                    <span className='block truncate text-ink-secondary'>
                      {status.provider_name
                        ? `${status.provider_name}${status.model_name ? ` · ${status.model_name}` : ''}`
                        : '—'}
                    </span>
                  </TableCell>
                  <TableCell className='pe-2.5'>
                    <StatusBadge
                      tone={status.registered ? 'success' : 'danger'}
                      title={!status.registered ? (status.error ?? undefined) : undefined}
                    >
                      {status.registered ? 'Registered' : 'Failed'}
                    </StatusBadge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableCard>
      )}

      <Toolbar>
        <ToolbarSearch value={search} onChange={setSearch} placeholder='Search functions' />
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
