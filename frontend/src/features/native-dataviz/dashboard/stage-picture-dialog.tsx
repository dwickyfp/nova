import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Folder, Image as ImageIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { formatBytes } from '@/features/stages/api'
import { stagePictures, type UploadedImage } from './images'

export type StageChoice = { id: string; name: string }

/**
 * D12 "From a stage": a picture already on a stage the viewer's role may read,
 * such as `@brand_assets`. It is copied into the dashboard like an upload.
 */
export function StagePictureDialog({ open, onOpenChange, stages, initialStage, add, onAdd }: {
  open: boolean; onOpenChange: (open: boolean) => void; stages: StageChoice[]; initialStage?: string
  add: (stageId: string, path: string) => Promise<UploadedImage>
  onAdd: (image: UploadedImage, alt: string, stageId: string) => void
}) {
  const epoch = useAuthStore(state => state.securityEpoch)
  const [stageId, setStageId] = useState(initialStage ?? stages[0]?.id ?? '')
  const [prefix, setPrefix] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [alt, setAlt] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const listing = useQuery({
    queryKey: ['native-dataviz', 'stage-pictures', epoch, stageId, prefix],
    queryFn: () => stagePictures(stageId, prefix, epoch),
    enabled: open && Boolean(stageId), retry: false,
  })
  const go = (next: string) => { setPrefix(next); setPicked(null) }
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!picked || !alt.trim() || busy) return
    setBusy(true)
    setProblem(null)
    try {
      onAdd(await add(stageId, picked), alt.trim(), stageId)
      onOpenChange(false)
    } catch (error) {
      setProblem(error instanceof Error && error.message ? error.message : 'The picture could not be added. Try again.')
    } finally {
      setBusy(false)
    }
  }
  const crumbs = prefix ? prefix.split('/') : []
  const data = listing.data
  return <Dialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next) }}>
    <DialogContent className='sm:max-w-md'>
      <DialogHeader>
        <DialogTitle>Add an image from a stage</DialogTitle>
        <DialogDescription>A PNG, JPEG, WebP or SVG picture up to 5 MB on a stage your role can read. Everyone who can view this dashboard sees it.</DialogDescription>
      </DialogHeader>
      <form className='grid gap-4' onSubmit={submit}>
        {!stages.length ? <p className='type-body text-muted-foreground'>Your role cannot read any stage yet.</p> : <>
          <div className='grid gap-1.5'>
            <Label htmlFor='stage-picture-stage'>Stage</Label>
            <Select value={stageId} onValueChange={next => { setStageId(next); go('') }} disabled={busy}>
              <SelectTrigger id='stage-picture-stage' className='w-full'><SelectValue /></SelectTrigger>
              <SelectContent>{stages.map(stage => <SelectItem key={stage.id} value={stage.id}><span className='type-mono'>@{stage.name}</span></SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className='grid gap-1.5'>
            <nav aria-label='Folder' className='flex min-w-0 flex-wrap items-center gap-1 type-caption text-muted-foreground'>
              <button type='button' className='rounded-xs hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring outline-none' onClick={() => go('')}>
                @{stages.find(stage => stage.id === stageId)?.name}</button>
              {crumbs.map((part, index) => <span key={index} className='flex items-center gap-1'><ChevronRight aria-hidden className='size-3' />
                <button type='button' className='rounded-xs hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring outline-none'
                  onClick={() => go(crumbs.slice(0, index + 1).join('/'))}>{part}</button></span>)}
            </nav>
            <ul role='listbox' aria-label='Pictures on the stage' className='max-h-56 overflow-y-auto rounded-md border border-border'>
              {listing.isPending && <li className='px-3 py-2 type-caption text-muted-foreground'>Reading the stage…</li>}
              {listing.isError && <li role='alert' className='px-3 py-2 type-caption text-status-danger'>
                {listing.error instanceof Error && listing.error.message ? listing.error.message : 'The stage could not be read.'}</li>}
              {data?.folders?.map(folder => <li key={folder} role='option' aria-selected={false} tabIndex={0}
                onClick={() => go(prefix ? `${prefix}/${folder}` : folder)}
                onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); go(prefix ? `${prefix}/${folder}` : folder) } }}
                className='flex h-8 cursor-pointer items-center gap-2 px-3 type-body outline-none hover:bg-subtle focus-visible:bg-subtle'>
                <Folder aria-hidden className='size-3.5 text-muted-foreground' />{folder}</li>)}
              {data?.pictures?.map(item => <li key={item.path} role='option' aria-selected={picked === item.path} tabIndex={0}
                onClick={() => setPicked(item.path)}
                onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setPicked(item.path) } }}
                className={cn('flex h-8 cursor-pointer items-center gap-2 px-3 type-body outline-none hover:bg-subtle focus-visible:bg-subtle',
                  picked === item.path && 'bg-selected text-lake')}>
                <ImageIcon aria-hidden className='size-3.5 text-muted-foreground' /><span className='min-w-0 flex-1 truncate'>{item.name}</span>
                <span className='type-caption text-muted-foreground tabular-nums'>{formatBytes(item.size)}</span></li>)}
              {data && !data.folders?.length && !data.pictures?.length && <li className='px-3 py-2 type-caption text-muted-foreground'>No pictures here.</li>}
            </ul>
          </div>
          <div className='grid gap-1.5'>
            <Label htmlFor='stage-picture-alt'>Description for screen readers</Label>
            <Textarea id='stage-picture-alt' value={alt} maxLength={1000} rows={2} disabled={busy} required
              placeholder='What the picture shows, such as “Nusa Retail logo”' onChange={event => setAlt(event.target.value)} />
          </div>
        </>}
        {problem && <p role='alert' className='type-body text-status-danger'>{problem}</p>}
        <DialogFooter>
          <Button type='button' variant='outline' disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type='submit' disabled={!picked || !alt.trim() || busy}>{busy ? 'Adding…' : 'Add image'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
