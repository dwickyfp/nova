import { useCallback, useEffect, useState } from 'react'
import { Loader2, MoreHorizontal, Plus, Tags, Trash2 } from 'lucide-react'
import { ContextChip } from '@/features/intelligence/lake-kit'
import { trainedAt } from './model-format'
import { toast } from 'sonner'
import { EmptyState } from '@/components/ui/empty-state'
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
import { api } from '@/lib/api-client'
import {
  aliasKey,
  listScopedAliases,
  scopeQuery,
  type ScopedAlias as Alias,
} from './model-scope'

type ModelInfo = {
  model_id: string
  model_name: string
  latest_version: number | null
  database_name?: string | null
}

export function AliasesTab() {
  const [aliases, setAliases] = useState<Alias[]>([])
  const [models, setModels] = useState<ModelInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')

  const [dialogOpen, setDialogOpen] = useState(false)
  const [deleteDialog, setDeleteDialog] = useState<Alias | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const [form, setForm] = useState({
    alias_name: '',
    model_id: '',
    version: '1',
  })

  const fetchAliases = useCallback(async (known: ModelInfo[]) => {
    try {
      setAliases(await listScopedAliases(known))
    } catch {
      toast.error('Failed to load aliases')
    }
  }, [])

  const fetchModels = useCallback(async () => {
    try {
      const res = await api.get<{ models: ModelInfo[]; count: number }>(
        '/ml/models'
      )
      setModels(res.models)
      return res.models
    } catch {
      return []
    }
  }, [])

  useEffect(() => {
    fetchModels()
      .then(fetchAliases)
      .finally(() => setLoading(false))
  }, [fetchAliases, fetchModels])

  const filtered = aliases.filter(
    (a) =>
      a.alias_name.toLowerCase().includes(search.toLowerCase()) ||
      (a.model_name ?? '').toLowerCase().includes(search.toLowerCase())
  )

  const openCreateDialog = () => {
    setForm({ alias_name: '', model_id: '', version: '1' })
    setDialogOpen(true)
  }

  const handleSubmit = async () => {
    if (!form.alias_name.trim()) {
      toast.error('Alias name is required')
      return
    }
    if (!form.model_id) {
      toast.error('Please select a model')
      return
    }
    setSubmitting(true)
    try {
      await api.post('/ml/aliases', {
        alias_name: form.alias_name.trim(),
        model_id: form.model_id,
        version: parseInt(form.version, 10),
        database_name:
          models.find((m) => m.model_id === form.model_id)?.database_name ||
          null,
      })
      toast.success('Alias saved successfully')
      setDialogOpen(false)
      fetchAliases(models)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save alias')
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteDialog) return
    setSubmitting(true)
    try {
      await api.delete(
        `/ml/aliases/${encodeURIComponent(deleteDialog.alias_name)}${scopeQuery(deleteDialog.database_name)}`
      )
      toast.success('Alias deleted')
      setDeleteDialog(null)
      fetchAliases(models)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete alias')
    } finally {
      setSubmitting(false)
    }
  }

  // Get available versions for selected model
  const selectedModel = models.find((m) => m.model_id === form.model_id)
  const availableVersions = selectedModel?.latest_version
    ? Array.from({ length: selectedModel.latest_version }, (_, i) => i + 1)
    : [1]

  if (loading) {
    return (
      <div className='flex items-center justify-center py-12'>
        <Loader2 aria-label='Loading aliases' className='size-4 animate-spin text-muted-foreground' />
      </div>
    )
  }

  const th = 'h-[30px] border-b border-border px-2.5 text-start type-caption font-normal whitespace-nowrap text-muted-foreground'

  return (
    <div className='flex flex-col gap-3'>
      <div className='flex flex-wrap items-center gap-2'>
        <Input
          type='search'
          aria-label='Search aliases'
          placeholder='Search aliases'
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className='h-[26px] w-full sm:w-[220px]'
        />
        <span className='flex-1' />
        <span className='type-caption text-muted-foreground tabular-nums'>
          {filtered.length} {filtered.length === 1 ? 'alias' : 'aliases'}
        </span>
        <Button variant='outline' onClick={openCreateDialog}>
          <Plus />
          New alias
        </Button>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          icon={Tags}
          title={search ? 'No aliases match' : 'No aliases yet'}
          description={
            search
              ? 'Clear the search to see every alias.'
              : 'An alias names the model version that predictions use, so callers keep working when you deploy a new version.'
          }
          action={
            search ? undefined : (
              <Button variant='outline' onClick={openCreateDialog}>
                <Plus />
                New alias
              </Button>
            )
          }
        />
      ) : (
        <div className='overflow-x-auto rounded-xl border border-border bg-surface'>
          <table className='w-full'>
            <thead>
              <tr>
                <th className={th}>Alias</th>
                <th className={th}>Model</th>
                <th className={th}>Database</th>
                <th className={th}>Version</th>
                <th className={th}>Created</th>
                <th className={`${th} w-10`}><span className='sr-only'>Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((alias) => (
                <tr key={aliasKey(alias)} className='h-[34px] border-b border-divider last:border-0 hover:bg-subtle'>
                  <td className='px-2.5 font-mono text-xs text-foreground'>{alias.alias_name}</td>
                  <td className='px-2.5 type-body text-foreground'>{alias.model_name ?? '—'}</td>
                  <td className='px-2.5 type-body text-ink-secondary'>{alias.database_name ?? '—'}</td>
                  <td className='px-2.5'>
                    <ContextChip label='Version' value={`v${alias.version}`} />
                  </td>
                  <td className='px-2.5 type-body text-ink-secondary'>{trainedAt(alias.created_at)}</td>
                  <td className='px-2.5 text-end'>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant='ghost' size='icon-sm' aria-label={`More for ${alias.alias_name}`}>
                          <MoreHorizontal />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align='end'>
                        <DropdownMenuItem variant='destructive' onClick={() => setDeleteDialog(alias)}>
                          <Trash2 />
                          Delete alias
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New alias</DialogTitle>
            <DialogDescription>
              Name a model version for predictions. Saving an existing name moves it to this version.
            </DialogDescription>
          </DialogHeader>
          <div className='flex flex-col gap-3.5'>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='alias-name'>Alias name</Label>
              <Input
                id='alias-name'
                placeholder='churn_prod'
                value={form.alias_name}
                onChange={(e) => setForm((prev) => ({ ...prev, alias_name: e.target.value }))}
              />
            </div>
            <div className='grid gap-2 sm:grid-cols-[minmax(0,1fr)_120px]'>
              <div className='flex min-w-0 flex-col gap-1.5'>
                <Label htmlFor='alias-model'>Model</Label>
                <Select
                  value={form.model_id}
                  onValueChange={(v) => setForm((prev) => ({ ...prev, model_id: v, version: '1' }))}
                >
                  <SelectTrigger id='alias-model' className='w-full'>
                    <SelectValue placeholder='Choose a model' />
                  </SelectTrigger>
                  <SelectContent>
                    {models.map((m) => (
                      <SelectItem key={m.model_id} value={m.model_id}>
                        {m.model_name}
                        {m.database_name ? <span className='ms-1.5 text-muted-foreground'>{m.database_name}</span> : null}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className='flex min-w-0 flex-col gap-1.5'>
                <Label htmlFor='alias-version'>Version</Label>
                <Select value={form.version} onValueChange={(v) => setForm((prev) => ({ ...prev, version: v }))}>
                  <SelectTrigger id='alias-version' className='w-full'>
                    <SelectValue placeholder='Version' />
                  </SelectTrigger>
                  <SelectContent>
                    {availableVersions.map((v) => (
                      <SelectItem key={v} value={String(v)}>
                        v{v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant='ghost' onClick={() => setDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleSubmit} disabled={submitting}>
              {submitting ? <Loader2 className='animate-spin' /> : null}
              Save alias
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!deleteDialog} onOpenChange={(open) => !open && setDeleteDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete alias</DialogTitle>
            <DialogDescription>
              Delete {deleteDialog?.alias_name}? Predictions that use it stop working. The model and its versions stay.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='ghost' onClick={() => setDeleteDialog(null)}>
              Cancel
            </Button>
            <Button variant='destructive' onClick={handleDelete} disabled={submitting}>
              {submitting ? <Loader2 className='animate-spin' /> : null}
              Delete alias
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
