import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Layers, LayoutDashboard, Table, Trash2, TriangleAlert, Workflow, type LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { getLineage, resolveSecurable } from './catalog-metadata-api'
import { tableActionSql } from './helpers'
import { lineageCaption, lineageIcon } from './table-insights'

import type { TableActionTarget } from './types'

export type { TableActionTarget }

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

type Dependent = { key: string; label: string; kind: string; icon: LucideIcon }

function dependentIcon(kind: string): LucideIcon {
  if (/dashboard|chart/i.test(kind)) return LayoutDashboard
  if (/task/i.test(kind)) return Workflow
  if (/semantic/i.test(kind)) return Layers
  return Table
}

/** What reads from the table: catalog references and downstream lineage the caller can see. */
function useDependents(target: TableActionTarget | null) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery({
    queryKey: ['explorer', 'dependents', epoch, target?.catalog, target?.database, target?.table],
    enabled: target?.kind === 'drop' || target?.kind === 'rename',
    retry: false,
    queryFn: async (): Promise<Dependent[]> => {
      if (!target) return []
      const securable = await resolveSecurable(target.catalog, target.database, target.table)
      const lineage = await getLineage(securable.id, target.catalog, target.database, target.table).catch(() => null)
      const used = securable.used_by.map((item) => ({
        key: `${item.owner_type}:${item.owner_id}`,
        label: item.label,
        kind: item.owner_type.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
        icon: dependentIcon(item.owner_type),
      }))
      const downstream = (lineage?.downstream ?? [])
        .filter((node) => node.status === 'live')
        // Kit 04g: each dependent says what it is, as the Lineage tab does.
        .map((node) => ({ key: node.id, label: node.full_name, kind: lineageCaption(node), icon: lineageIcon(node.statement_kind) }))
      const named = new Set(used.map((item) => item.label))
      return [...used, ...downstream.filter((item) => !named.has(item.label))]
    },
  })
}

/**
 * Frame 04g and its Truncate and Rename siblings. Each runs one statement as
 * the caller through the query service, so ACCOUNTADMIN guards and the engine's
 * policy store refuse what the role may not do; the refusal is shown as is.
 */
export function TableActionDialog({
  target,
  onOpenChange,
  onDone,
}: {
  target: TableActionTarget | null
  onOpenChange: (open: boolean) => void
  onDone: (target: TableActionTarget) => void
}) {
  const [typed, setTyped] = useState('')
  const [newName, setNewName] = useState('')
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dependents = useDependents(target)

  if (!target) return null
  const qualified = `${target.database}.${target.table}`
  const drop = target.kind === 'drop'
  const rename = target.kind === 'rename'
  const ready = rename ? NAME_PATTERN.test(newName) && newName !== target.table : typed === target.table
  const rows = target.rowCount != null ? `${target.rowCount.toLocaleString()} rows` : 'its rows'

  const run = async () => {
    setRunning(true)
    setError(null)
    try {
      await api.post('/query/execute', { sql: tableActionSql(target, newName), database: target.database })
      toast.success(drop ? `Dropped ${qualified}` : rename ? `Renamed ${qualified} to ${newName}` : `Truncated ${qualified}`)
      onDone(target)
      close(false)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The statement could not run.')
    } finally {
      setRunning(false)
    }
  }

  const close = (open: boolean) => {
    if (!open) {
      setTyped('')
      setNewName('')
      setError(null)
    }
    onOpenChange(open)
  }

  const items = dependents.data ?? []

  return (
    <Dialog open onOpenChange={close}>
      <DialogContent placement='top' className='top-[150px] gap-0 p-0 sm:max-w-[480px]'>
        <DialogHeader className='flex-row items-start gap-3 px-5 pt-4 pb-3'>
          {rename ? null : (
            <span aria-hidden='true' className='flex size-7 shrink-0 items-center justify-center rounded-md bg-status-danger-bg text-status-danger'>
              <TriangleAlert className='size-4' />
            </span>
          )}
          <div className='flex min-w-0 flex-col gap-0.5'>
            <DialogTitle>{drop ? `Drop ${qualified}?` : rename ? `Rename ${qualified}` : `Truncate ${qualified}?`}</DialogTitle>
            <DialogDescription>
              {drop
                ? `This deletes the table and all ${rows}.`
                : rename
                  ? 'Queries, views and tasks that name the old table stop working.'
                  : `This deletes all ${rows} and keeps the table and its columns.`}
            </DialogDescription>
          </div>
        </DialogHeader>
        <div className='flex flex-col gap-3 border-b border-divider px-5 pb-5'>
          {drop || rename ? (
            dependents.isLoading ? (
              <p className='type-caption text-muted-foreground'>Checking what reads from this table…</p>
            ) : items.length > 0 ? (
              <>
                <p className='type-body text-foreground'>These read from the table and will stop working:</p>
                <ul className='divide-y divide-divider overflow-hidden rounded-lg border border-border'>
                  {items.map((item) => (
                    <li key={item.key} className='flex h-[34px] items-center gap-2 px-3'>
                      <item.icon aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                      <span className='min-w-0 flex-1 truncate type-body text-foreground'>{item.label}</span>
                      <span className='type-caption text-muted-foreground'>{item.kind}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className='type-caption text-muted-foreground'>Nothing you can see reads from this table.</p>
            )
          ) : null}
          {drop ? (
            <p className='type-caption text-muted-foreground'>
              An administrator can restore a dropped table for 24 hours. After that it is gone.
            </p>
          ) : null}
          {rename ? (
            <label className='flex flex-col gap-1.5'>
              <span className='type-caption text-ink-secondary'>New name</span>
              <Input autoFocus value={newName} onChange={(event) => setNewName(event.target.value.trim())} />
            </label>
          ) : (
            <label className='flex flex-col gap-1.5'>
              <span className='type-caption text-ink-secondary'>Type {target.table} to confirm</span>
              <Input autoFocus value={typed} onChange={(event) => setTyped(event.target.value)} />
            </label>
          )}
          {error ? (
            <p role='alert' className='rounded-md bg-status-danger-bg px-2.5 py-2 type-caption text-status-danger'>
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter className='px-5 py-3'>
          <Button variant='ghost' onClick={() => close(false)}>
            Cancel
          </Button>
          <Button variant={rename ? 'default' : 'destructive'} disabled={!ready || running} onClick={() => void run()}>
            {rename ? null : <Trash2 />}
            {drop ? 'Drop table' : rename ? 'Rename' : 'Truncate table'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
