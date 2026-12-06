import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleAlert, CircleCheck, CirclePlus, GitBranch, Pencil } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { StatusBadge } from '@/components/ui/status-badge'
import { IconTile } from '@/features/intelligence/lake-kit'
import { cn } from '@/lib/utils'
import { ontologyApi, type ReleaseSummary } from './api'
import { useOntologyKey } from './model'

const day = (value: string | null) =>
  value ? new Date(value).toLocaleDateString('en-US', { month: 'short', day: '2-digit' }) : ''

function summary(release: ReleaseSummary): string {
  if (release.note.trim()) return release.note.trim()
  const counts = release.member_counts
  const part = (count: number | undefined, word: string) => `${count ?? 0} ${word}${count === 1 ? '' : 's'}`
  return [part(counts.concept, 'concept'), part(counts.relation, 'relation'), part(counts.domain, 'domain')].join(' · ')
}

/**
 * Frame 16b: the next release's changes and checks, and the published
 * releases with the live one marked. An administrator publishes the draft
 * (prepare, then publish) or rolls the live alias back to an earlier release.
 */
export function ReleasesDrawer({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const queryClient = useQueryClient()
  const draft = useQuery({
    queryKey: useOntologyKey('release-draft'),
    queryFn: ontologyApi.releaseDraft,
    enabled: open,
    retry: false,
  })
  const releases = useQuery({ queryKey: useOntologyKey('releases'), queryFn: ontologyApi.releases, enabled: open })
  const current = useQuery({ queryKey: useOntologyKey('release-current'), queryFn: ontologyApi.currentRelease, enabled: open })
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['ontology'] })
  const next = draft.data
  // The server decides who publishes and rolls back (administrators).
  const admin = next?.can_publish ?? false
  const publish = useMutation({
    mutationFn: async () => {
      const prepared = await ontologyApi.prepareRelease(`Release v${next?.sequence ?? ''}`.trim())
      if (prepared.status === 'BLOCKED') throw new Error(prepared.issues?.[0] ?? 'The release has blocking issues')
      return ontologyApi.publishRelease(prepared.id)
    },
    onSuccess: (release) => { toast.success(`v${release.sequence} is live`); void refresh() },
    onError: (error: Error) => toast.error(error.message),
  })
  const rollback = useMutation({
    mutationFn: (release: ReleaseSummary) => ontologyApi.rollback(release.id, `Roll back to v${release.sequence}`),
    onSuccess: (_moved, release) => { toast.success(`v${release.sequence} is live again`); void refresh() },
    onError: (error: Error) => toast.error(error.message),
  })
  const liveId = current.data?.release?.id ?? null
  const published = (releases.data ?? []).filter((release) => release.status === 'PUBLISHED')
    .sort((a, b) => b.sequence - a.sequence)
  const pending = next && next.changes.length > 0

  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent side='right' className='sm:max-w-[460px]'>
      <SheetHeader className='flex-row items-center justify-start gap-2.5'>
        <IconTile icon={GitBranch} tone='lake' />
        <div className='flex min-w-0 flex-col'>
          <SheetDescription>Business Ontology</SheetDescription>
          <SheetTitle>Releases</SheetTitle>
        </div>
      </SheetHeader>
      <div className='flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-4'>
        {pending ? <section aria-label={`v${next.sequence} draft`} className='flex flex-col gap-2 rounded-xl border border-lake bg-surface px-4 py-3.5'>
          <div className='flex items-center gap-2'>
            <h3 className='flex-1 type-body-medium text-foreground'>v{next.sequence} · draft</h3>
            <StatusBadge tone='info'>Not published</StatusBadge>
          </div>
          <ul className='flex flex-col gap-2'>
            {next.changes.map((change) => <li key={change.text} className='flex items-center gap-2'>
              {change.kind === 'added' ? <CirclePlus aria-hidden className='size-3.5 text-status-success' /> : <Pencil aria-hidden className='size-3.5 text-muted-foreground' />}
              <span className='type-body text-foreground'>{change.text}</span>
            </li>)}
          </ul>
          <p className='flex items-center gap-1.5'>
            {next.checks.passed ? <CircleCheck aria-hidden className='size-3.5 shrink-0 text-status-success' /> : <CircleAlert aria-hidden className='size-3.5 shrink-0 text-status-warning' />}
            <span className='type-caption text-muted-foreground'>
              {next.checks.passed ? 'Checks passed: the graph is consistent and every metric is bound'
                : [...next.checks.issues, ...next.checks.unbound.map((name) => `${name} has no bound metric`)][0]}
            </span>
          </p>
        </section> : next ? <p className='type-caption text-muted-foreground'>Nothing new since the live release.</p> : null}

        <h3 className='flex h-[18px] items-center type-title-section text-foreground'>Published</h3>
        {published.length ? <ul aria-label='History' className='overflow-hidden rounded-xl border border-border'>
          {published.map((release) => <li key={release.id} className='flex h-[52px] items-center gap-2.5 border-b border-divider px-3 last:border-0'>
            <span className='w-6 shrink-0 font-mono text-[11px] text-foreground'>v{release.sequence}</span>
            <span className='flex min-w-0 flex-1 flex-col'>
              <span className='truncate type-body text-foreground'>{summary(release)}</span>
              <span className='type-caption text-muted-foreground'>{release.actor.principal} · {day(release.published_at)}</span>
            </span>
            {release.id === liveId ? <StatusBadge tone='success'>Live</StatusBadge>
              : admin ? <Button variant='ghost' size='sm' disabled={rollback.isPending} onClick={() => rollback.mutate(release)}>Roll back</Button> : null}
          </li>)}
        </ul> : <p className='type-caption text-muted-foreground'>No release is published yet.</p>}
      </div>
      <SheetFooter className='justify-between'>
        <span className='type-caption text-muted-foreground'>Agents and Astro read the live release</span>
        {next ? <Button className={cn(!admin && 'hidden')} disabled={!admin || !pending || !next.checks.passed || publish.isPending}
          onClick={() => publish.mutate()}>Publish v{next.sequence}</Button> : null}
      </SheetFooter>
    </SheetContent>
  </Sheet>
}
