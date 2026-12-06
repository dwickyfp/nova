import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Fingerprint, Plus, X } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api-client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useAuthStore } from '@/stores/auth-store'
import { IconTile } from './lake-kit'

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
export const KEY_TYPES = ['VARCHAR', 'BIGINT', 'INT', 'DATE', 'DATETIME'] as const
type KeyType = (typeof KEY_TYPES)[number]
const MAX_KEYS = 8

/**
 * Frame 18a: a new entity is a name, a description, its key columns with a
 * type each, and the role that owns it. No source table is needed yet; a
 * feature view binds one later. Until then only the owner role (and roles
 * that inherit it) and admins can see the entity.
 */
export function NewEntityDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.auth.user)
  const roles = [...new Set([user?.activeRole, ...(user?.roles ?? [])].filter((role): role is string => Boolean(role)))]
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [keys, setKeys] = useState<{ column: string; type: KeyType }[]>([{ column: '', type: 'VARCHAR' }])
  const [ownerRole, setOwnerRole] = useState(user?.activeRole ?? '')

  const reset = () => {
    setName(''); setDescription(''); setKeys([{ column: '', type: 'VARCHAR' }]); setOwnerRole(user?.activeRole ?? '')
  }
  const close = (next: boolean) => { if (!next) reset(); onOpenChange(next) }
  const columns = keys.map((key) => key.column.trim())
  const nameValid = NAME.test(name)
  const keysValid = columns.every((column) => NAME.test(column))
    && new Set(columns.map((column) => column.toLowerCase())).size === columns.length
  const create = useMutation({
    mutationFn: () => api.post('/entities', {
      name, description: description.trim(), key_columns: columns,
      key_types: keys.map((key) => key.type), owner_role: ownerRole,
    }),
    onSuccess: async () => {
      toast.success(`Entity ${name} created`)
      await queryClient.invalidateQueries({ queryKey: ['intelligence', 'entities'] })
      close(false)
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const setKey = (index: number, change: Partial<{ column: string; type: KeyType }>) =>
    setKeys((current) => current.map((key, at) => at === index ? { ...key, ...change } : key))

  return <Dialog open={open} onOpenChange={close}>
    <DialogContent placement='top' className='top-[110px] flex max-h-[calc(100dvh-144px)] flex-col sm:max-w-[500px]'>
      <DialogHeader className='shrink-0 flex-row items-center gap-2.5'>
        <IconTile icon={Fingerprint} tone='lake' />
        <div className='flex min-w-0 flex-col gap-0.5'>
          <DialogTitle>New entity</DialogTitle>
          <DialogDescription>Features describe an entity. Its key joins features to training and serving data.</DialogDescription>
        </div>
      </DialogHeader>
      <div className='-mx-5 flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 pt-1'>
        <label className='flex flex-col gap-1.5'>
          <span className='type-caption text-ink-secondary'>Name</span>
          <Input value={name} onChange={(event) => setName(event.target.value)} aria-invalid={name !== '' && !nameValid} />
          {name !== '' && !nameValid ? <span className='type-caption text-status-danger'>Use letters, digits and underscores, starting with a letter.</span> : null}
        </label>
        <label className='flex flex-col gap-1.5'>
          <span className='type-caption text-ink-secondary'>Description</span>
          <Input value={description} maxLength={4096} onChange={(event) => setDescription(event.target.value)} />
        </label>
        <fieldset className='flex flex-col gap-1.5'>
          <legend className='mb-1.5 type-caption text-ink-secondary'>Key columns</legend>
          <ul className='overflow-hidden rounded-[10px] border border-border'>
            {keys.map((key, index) => <li key={index} className='flex h-9 items-center gap-2 border-b border-divider ps-3 pe-2 last:border-0'>
              <input aria-label={`Key column ${index + 1}`} value={key.column} spellCheck={false}
                onChange={(event) => setKey(index, { column: event.target.value })}
                className='min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground' placeholder='column_name' />
              <Select value={key.type} onValueChange={(value) => setKey(index, { type: value as KeyType })}>
                <SelectTrigger aria-label={`Type of key column ${index + 1}`} className='w-[110px] shrink-0'><SelectValue /></SelectTrigger>
                <SelectContent>{KEY_TYPES.map((type) => <SelectItem key={type} value={type}>{type}</SelectItem>)}</SelectContent>
              </Select>
              <Button variant='ghost' size='icon-sm' aria-label={`Remove key column ${index + 1}`}
                // Removing the only key leaves one empty row, since an entity needs a key.
                onClick={() => setKeys((current) => current.length === 1 ? [{ column: '', type: 'VARCHAR' }]
                  : current.filter((_, at) => at !== index))}><X /></Button>
            </li>)}
          </ul>
          <Button variant='ghost' size='sm' className='self-start' disabled={keys.length >= MAX_KEYS}
            onClick={() => setKeys((current) => [...current, { column: '', type: 'VARCHAR' }])}><Plus />Add key column</Button>
          <span className='type-caption text-muted-foreground'>Use two columns when one is not unique, such as store_id and date.</span>
        </fieldset>
        <div className='flex flex-col gap-1.5'>
          <span id='entity-owner-role' className='type-caption text-ink-secondary'>Owner role</span>
          <Select value={ownerRole} onValueChange={setOwnerRole}>
            <SelectTrigger aria-labelledby='entity-owner-role' className='w-full'><SelectValue placeholder='Choose a role' /></SelectTrigger>
            <SelectContent>{roles.map((role) => <SelectItem key={role} value={role}>{role}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      </div>
      <DialogFooter className='shrink-0'>
        <Button variant='ghost' onClick={() => close(false)}>Cancel</Button>
        <Button disabled={create.isPending || !nameValid || !keysValid || !ownerRole} onClick={() => create.mutate()}>Create entity</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
