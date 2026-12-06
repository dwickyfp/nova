import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUpRight, Eye, Info, Minus, Pencil, Plus, Share2, SquareFunction, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { nativeDocuments } from '../documents'
import { InfoCallout, InitialsAvatar, TileHeader } from '../lake-kit'
import type { PublishChange } from './publish-changes'

const ICON: Record<PublishChange['kind'], typeof Plus> = {
  added: Plus, changed: Pencil, removed: Minus, calculation: SquareFunction, connector: ArrowUpRight,
}

/**
 * D10 Publish changes: the change list against the published version, who
 * sees it (set in Share), then Publish version N. Publishing only moves the
 * draft to the published version.
 *
 * "Notify people with access" and "Preview as role" are drawn as the frame
 * places them but stay off: LakeStudio has no channel to send the note yet,
 * and a role preview needs governed impersonation that is not available yet.
 * Each says why in place.
 */
export function PublishDialog({ open, onOpenChange, onPublish, version, previous, changes, dashboardId, epoch, onManageSharing }: {
  open: boolean; onOpenChange: (open: boolean) => void; onPublish: () => Promise<void>
  /** The draft revision that becomes the published version. */
  version: number
  /** The published revision the changes are measured against, when there is one. */
  previous?: number
  changes: PublishChange[]
  dashboardId: string
  epoch: number
  /** Opens Share; only for people who can manage access. */
  onManageSharing?: () => void
}) {
  const [busy, setBusy] = useState(false)
  const grants = useQuery({
    queryKey: ['native-dataviz', 'grants', epoch, dashboardId],
    queryFn: ({ signal }) => nativeDocuments(epoch).grants('dashboards', dashboardId, { signal }),
    enabled: open && Boolean(onManageSharing), retry: false,
  })
  const subjects = [...new Map((grants.data?.grants ?? []).map(grant => [`${grant.subject_type}:${grant.subject_id}`, grant])).values()]
  const editors = [...new Set((grants.data?.grants ?? []).filter(grant => grant.permission === 'edit').map(grant => grant.subject_id))]
  const roles = subjects.filter(subject => subject.subject_type === 'role').length
  const people = subjects.length - roles
  const sharedWith = [people ? `${people} ${people === 1 ? 'person' : 'people'}` : '', roles ? `${roles} ${roles === 1 ? 'role' : 'roles'}` : ''].filter(Boolean).join(' and ')

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className='sm:top-[90px] sm:max-h-[calc(100dvh-106px)] sm:max-w-[560px] sm:translate-y-0 sm:overflow-y-auto sm:data-[state=closed]:zoom-out-100 sm:data-[state=open]:zoom-in-100'>
      <TileHeader tile={<Upload />}>
        <DialogTitle>Publish changes</DialogTitle>
        <DialogDescription>Everyone this dashboard is shared with sees version {version}. Who has access is set in Share, per role.</DialogDescription>
      </TileHeader>
      <section aria-labelledby='publish-changes' className='flex flex-col gap-1.5 rounded-[12px] border border-border bg-subtle px-3 py-2.5'>
        <h3 id='publish-changes' className='type-body-medium text-foreground'>
          {previous ? `Changes since version ${previous}` : 'What viewers will see first'}
        </h3>
        {changes.length ? <ul className='flex flex-col gap-1.5'>
          {changes.slice(0, 8).map((change, index) => {
            const Icon = ICON[change.kind]
            return <li key={index} className='flex min-w-0 items-center gap-1.5'>
              <Icon aria-hidden className='size-3 shrink-0 text-muted-foreground' />
              <span className='min-w-0 flex-1 truncate type-caption text-ink-secondary' title={change.text}>{change.text}</span>
            </li>
          })}
          {changes.length > 8 && <li className='ps-[18px] type-caption text-muted-foreground'>and {changes.length - 8} more</li>}
        </ul> : <p className='type-caption text-muted-foreground'>The draft matches the published version.</p>}
      </section>
      {onManageSharing && <div className='flex min-h-[52px] items-center gap-2.5 rounded-lg border border-border px-3 py-2'>
        {subjects.length > 0 && <span aria-hidden className='flex shrink-0 items-center'>
          {(subjects.length > 3 ? subjects.slice(0, 2) : subjects).map((subject, index) =>
            <InitialsAvatar key={`${subject.subject_type}:${subject.subject_id}`} name={subject.subject_id} size={24} ring className={cn(index > 0 && '-ms-[8px]')} />)}
          {subjects.length > 3 && <span className='-ms-[8px] inline-flex size-6 items-center justify-center rounded-full bg-muted type-caption-medium text-ink-secondary tabular-nums ring-2 ring-surface'>{subjects.length - 2}+</span>}
        </span>}
        <span className='flex min-w-0 flex-1 flex-col'>
          <span className='truncate type-body-medium text-foreground'>
            {grants.isPending ? 'Checking who has access…' : grants.isError ? 'Who sees it' : sharedWith ? `Shared with ${sharedWith}` : 'Not shared yet'}
          </span>
          <span className='truncate type-caption text-muted-foreground'>
            {editors.length ? `${editors.slice(0, 2).join(' and ')}${editors.length > 2 ? ` and ${editors.length - 2} more` : ''} can edit the draft too`
              : sharedWith ? 'Nobody else can edit the draft' : 'Only you can open it until you share it'}
          </span>
        </span>
        <Button variant='ghost' size='sm' onClick={onManageSharing}><Share2 />Manage sharing</Button>
      </div>}
      <div className='flex items-center gap-3'>
        <span className='flex min-w-0 flex-1 flex-col'>
          <span id='publish-notify-label' className='type-body text-muted-foreground'>Notify people with access</span>
          <span id='publish-notify-reason' className='type-caption text-muted-foreground'>Not available yet: LakeStudio can’t send this note.</span>
        </span>
        <Switch checked={false} disabled aria-labelledby='publish-notify-label' aria-describedby='publish-notify-reason' />
      </div>
      <InfoCallout icon={<Info />}>People who have the dashboard open keep their view until they refresh. Row filters and masks follow each person’s role.</InfoCallout>
      <DialogFooter>
        <span className='flex min-w-0 items-center gap-2 sm:me-auto'>
          <Button variant='ghost' size='sm' disabled aria-describedby='publish-preview-reason'><Eye />Preview as role</Button>
          <span id='publish-preview-reason' className='truncate type-caption text-muted-foreground'>Not available yet</span>
        </span>
        <Button variant='ghost' onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button disabled={busy} onClick={async () => { setBusy(true); try { await onPublish() } finally { setBusy(false) } }}>{busy ? 'Publishing…' : `Publish version ${version}`}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
