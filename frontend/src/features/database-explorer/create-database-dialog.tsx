import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError, api } from '@/lib/api-client'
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
import { Label } from '@/components/ui/label'

// ASCII letters, digits, _ and $, not starting with a digit. Kept in lockstep
// with the backend's `is_identifier` allow-list so the dialog refuses an
// invalid name before it ever reaches the API.
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/

const emptyForm = { name: '' }

export function CreateDatabaseDialog({
  catalog,
  open,
  onOpenChange,
  onCreated,
}: {
  /** The LakeSpace (internal) catalog the database is created in. */
  catalog: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (name: string) => void
}) {
  const [form, setForm] = useState({ ...emptyForm })
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open) {
      setForm({ ...emptyForm })
      setSubmitting(false)
    }
  }, [open])

  const name = form.name.trim()
  const nameInvalid = name.length > 0 && !IDENTIFIER.test(name)
  const createDisabled = !name || nameInvalid || submitting

  const handleCreate = async () => {
    if (createDisabled) return
    setSubmitting(true)
    try {
      await api.post(`/explorer/catalogs/${encodeURIComponent(catalog)}/databases`, { name })
      toast.success(`Database "${name}" created`)
      onOpenChange(false)
      onCreated?.(name)
    } catch (err) {
      toast.error(
        err instanceof ApiError ? err.message : 'Could not create the database'
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>Create database</DialogTitle>
          <DialogDescription>
            A database in <span className='font-mono'>{catalog}</span> holds tables, queried as{' '}
            <span className='font-mono'>{catalog}.database.table</span>.
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-4 py-2'>
          <div className='space-y-2'>
            <Label htmlFor='database-name'>Database name</Label>
            <Input
              id='database-name'
              placeholder='analytics'
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleCreate()
              }}
              aria-invalid={nameInvalid}
              autoFocus
            />
            <p className={nameInvalid ? 'type-caption text-status-danger' : 'type-caption text-muted-foreground'}>
              {nameInvalid
                ? 'Use letters, digits, and underscores, starting with a letter.'
                : 'Lower-case letters, digits, and underscores read best in SQL.'}
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button variant='ghost' onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleCreate} disabled={createDisabled}>
            {submitting ? <Loader2 className='animate-spin' /> : null}
            Create database
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
