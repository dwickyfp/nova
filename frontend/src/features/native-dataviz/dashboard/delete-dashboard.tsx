import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { IconTile } from '@/components/ui/lake-kit'
import { ApiError } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { nativeDocuments } from '../documents'

/** The dashboard to delete: its draft revision is the one the delete expects. */
export type DeletingDashboard = { id: string; title: string; revision: number }

function refusal(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 409) return 'This dashboard changed since you opened it. Reload it and try again.'
    if ([401, 403].includes(error.status)) return 'Only the owner can delete this dashboard.'
    if (error.status === 404) return 'This dashboard no longer exists.'
    if (error.status === 503) return 'Deleting is paused for maintenance. Try again later.'
  }
  return null
}

/**
 * Confirms and deletes a dashboard, like Drop role: a danger tile, what the
 * delete removes, and a destructive button. ``onDeleted`` runs once the server
 * confirms; the dashboard lists are refreshed first.
 */
export function DeleteDashboardDialog({ dashboard, onClose, onDeleted }: {
  dashboard: DeletingDashboard | null; onClose: () => void; onDeleted: (id: string) => void
}) {
  const epoch = useAuthStore(state => state.securityEpoch)
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)

  async function remove(target: DeletingDashboard) {
    setBusy(true)
    const documents = nativeDocuments(epoch)
    const operationId = crypto.randomUUID()
    try {
      try {
        await documents.remove('dashboards', target.id, { operation_id: operationId, expected_revision: target.revision })
      } catch (error) {
        // A refusal is final. Any other failure may have deleted it before the reply
        // was lost, so ask for this operation's receipt instead of sending it again.
        if (refusal(error) !== null || (error instanceof ApiError && error.status < 500)) throw error
        const found = await documents.receipt(operationId).catch((lookup: unknown) =>
          lookup instanceof ApiError && lookup.status === 404 ? null : undefined)
        if (found === null) throw error
        if (found === undefined) {
          await client.invalidateQueries({ queryKey: ['native-dataviz', 'dashboards'] })
          toast.error('The delete could not be confirmed. The list was refreshed to show what is saved.')
          onClose()
          return
        }
      }
      await client.invalidateQueries({ queryKey: ['native-dataviz', 'dashboards'] })
      toast.success(`Deleted ${target.title}`)
      onDeleted(target.id)
    } catch (error) {
      toast.error(refusal(error) ?? 'The dashboard could not be deleted. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  return <Dialog open={dashboard !== null} onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent className='sm:max-w-[440px]'>
      <DialogHeader className='flex-row items-start gap-2.5'>
        <IconTile icon={Trash2} tone='rose' />
        <div className='flex flex-col gap-0.5'>
          <DialogTitle>Delete {dashboard?.title}</DialogTitle>
          <DialogDescription>
            The dashboard, its pages and its published version are removed for everyone who can
            open it. Its charts and datasets stay. This cannot be undone and is recorded in Audit.
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogFooter>
        <Button variant='ghost' onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant='destructive' disabled={busy || !dashboard} onClick={() => { if (dashboard) void remove(dashboard) }}>
          {busy ? 'Deleting…' : 'Delete dashboard'}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
