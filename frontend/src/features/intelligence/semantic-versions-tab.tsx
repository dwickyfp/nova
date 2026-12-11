import { useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { GitCompareArrows, History, Search } from 'lucide-react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import { AppliedFilterChip, FilterChip } from '@/features/native-dataviz/lake-kit'
import { cn } from '@/lib/utils'
import { Initials } from './lake-kit'
import { ValidationSummary } from './semantic-view-glance'
import { changeSummary, definitionToYaml, lineDiff } from './semantic-yaml'
import { semanticViewsApi, type SemanticVersion, type SemanticViewDetail } from './semantic-views-api'

const TH = 'h-[29px] border-b border-border px-2.5 text-start type-caption font-normal whitespace-nowrap text-muted-foreground'

function when(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return '—'
  const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return `${day}, ${time}`
}

function CompareDialog({ open, onOpenChange, versions, current }: {
  open: boolean; onOpenChange: (open: boolean) => void; versions: SemanticVersion[]; current: number
}) {
  const sorted = [...versions].sort((a, b) => b.version - a.version)
  const [after, setAfter] = useState(String(current))
  const [before, setBefore] = useState(String(sorted.find((item) => item.version < current)?.version ?? current))
  const pick = (value: string) => sorted.find((item) => String(item.version) === value)
  const diff = useMemo(() => {
    const a = pick(before)
    const b = pick(after)
    return a && b ? lineDiff(definitionToYaml(a.definition), definitionToYaml(b.definition)) : []
  }, [before, after, versions])
  const changed = diff.filter((line) => line.kind !== 'same').length
  const choose = (label: string, value: string, onChange: (value: string) => void) =>
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className='w-[150px]'><SelectValue /></SelectTrigger>
      <SelectContent>{sorted.map((item) => <SelectItem key={item.version} value={String(item.version)}>Version {item.version}</SelectItem>)}</SelectContent>
    </Select>
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className='flex max-h-[85vh] flex-col sm:max-w-[760px]'>
      <DialogHeader>
        <DialogTitle>Compare versions</DialogTitle>
        <DialogDescription>Lines removed from the first version are red; lines the second adds are green.</DialogDescription>
      </DialogHeader>
      <div className='flex flex-wrap items-center gap-2'>
        {choose('First version', before, setBefore)}<span className='type-caption text-muted-foreground'>to</span>{choose('Second version', after, setAfter)}
        <span className='ms-auto type-caption text-muted-foreground'>{changed ? `${changed} changed line${changed === 1 ? '' : 's'}` : 'No differences'}</span>
      </div>
      <pre className='min-h-0 flex-1 overflow-auto rounded-xl border border-border bg-surface py-2 font-mono text-xs leading-[18px]'>
        {diff.map((line, index) => <div key={index} className={cn('px-3 whitespace-pre',
          line.kind === 'added' && 'bg-status-success-bg text-status-success',
          line.kind === 'removed' && 'bg-status-danger-bg text-status-danger')}>
          <span aria-hidden='true' className='inline-block w-4 select-none'>{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ''}</span>
          <span className='sr-only'>{line.kind === 'added' ? 'Added: ' : line.kind === 'removed' ? 'Removed: ' : ''}</span>{line.text}
        </div>)}
      </pre>
    </DialogContent>
  </Dialog>
}

/**
 * Frame 15d: every version with what changed, who saved it and when it was
 * published. Restore publishes an old definition as a new version; drafts are
 * checked and made live here.
 */
export function VersionsTab({ view, selected, onSelect }: {
  view: SemanticViewDetail
  selected: number | null
  onSelect: (version: number) => void
}) {
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [author, setAuthor] = useState<string | null>(null)
  const [authorOpen, setAuthorOpen] = useState(false)
  const [compareOpen, setCompareOpen] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const [confirm, setConfirm] = useState<{ kind: 'restore' | 'publish'; version: number; regressions: number } | null>(null)
  const versions = useMemo(() => [...view.versions].sort((a, b) => b.version - a.version), [view.versions])
  const previous = (version: number) => versions.find((item) => item.version < version)
  const legacy = (version: SemanticVersion) => version.validation?.migration?.raw_definition_preserved === true
  const rows = versions.map((version) => {
    if (legacy(version)) {
      return { version, title: 'Imported in a legacy format', detail: 'Legacy format: add a supported Ossie 0.1.1 version. This one is for review only.' }
    }
    const dashboards = version.dashboards_affected
    const impact = dashboards ? ` · ${dashboards} ${dashboards === 1 ? 'dashboard' : 'dashboards'} affected` : ''
    const summary = changeSummary(previous(version.version)?.definition, version.definition) + impact
    return { version, title: version.change_note || summary, detail: version.change_note ? summary : '' }
  })
  const authors = [...new Set(versions.map((version) => version.created_by).filter((name): name is string => Boolean(name)))].sort()
  const q = search.trim().toLowerCase()
  const shown = rows.filter((row) => (!author || row.version.created_by === author)
    && (!q || `${row.title} ${row.detail} ${row.version.version}`.toLowerCase().includes(q)))

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['intelligence', 'semantic'] })
  const fail = (error: Error) => toast.error(error.message)
  const restore = useMutation({
    mutationFn: ({ version, acknowledge }: { version: number; acknowledge: boolean }) =>
      semanticViewsApi.restore(view.id, version, acknowledge),
    onSuccess: async (_, { version }) => { toast.success(`Version ${version} is live again as a new version`); await refresh() },
    onError: fail,
  })
  const check = useMutation({
    mutationFn: (version: number) => semanticViewsApi.validate(view.id, version),
    onSuccess: async (report) => { toast[report.valid ? 'success' : 'error'](report.valid ? 'Check passed. Make it live when ready.' : 'The check found problems.'); await refresh() },
    onError: fail,
  })
  const publish = useMutation({
    mutationFn: ({ version, acknowledge }: { version: number; acknowledge: boolean }) =>
      semanticViewsApi.publish(view.id, version, acknowledge),
    onSuccess: async (_, { version }) => { toast.success(`Version ${version} is live`); await refresh() },
    onError: fail,
  })
  const busy = restore.isPending || check.isPending || publish.isPending
  const live = view.active_version
  const regressions = (version: SemanticVersion) => version.validation?.regression?.changed ?? 0

  const action = (version: SemanticVersion) => {
    if (version.version === live) return <StatusBadge tone='success'>Current</StatusBadge>
    if (legacy(version)) return null
    if (version.status === 'DRAFT') {
      return <Button size='sm' variant='link' disabled={busy} onClick={(event) => { event.stopPropagation(); check.mutate(version.version) }}>Check</Button>
    }
    if (version.status === 'VALIDATED') {
      return <Button size='sm' variant='link' disabled={busy} onClick={(event) => {
        event.stopPropagation()
        if (regressions(version) && !(acknowledged && version.version === selected)) setConfirm({ kind: 'publish', version: version.version, regressions: regressions(version) })
        else publish.mutate({ version: version.version, acknowledge: regressions(version) > 0 })
      }}>Make live</Button>
    }
    if (view.status === 'DEPRECATED') return null
    return <Button size='sm' variant='link' disabled={busy} onClick={(event) => {
      event.stopPropagation()
      setConfirm({ kind: 'restore', version: version.version, regressions: 0 })
    }}>Restore</Button>
  }

  return <div className='flex flex-col gap-4'>
    <div className='flex flex-wrap items-center gap-2'>
      <div className='relative w-full sm:w-[220px]'>
        <Search aria-hidden='true' className='pointer-events-none absolute start-2 top-1/2 size-[13px] -translate-y-1/2 text-muted-foreground' />
        <Input type='search' aria-label='Search changes' placeholder='Search changes' value={search}
          onChange={(event) => setSearch(event.target.value)} className='h-[26px] w-full rounded-(--radius-nav) border-shell ps-[27px]' />
      </div>
      {author ? <AppliedFilterChip name='Author' value={author} onClear={() => setAuthor(null)} clearLabel='Clear the author filter' />
        : <Popover open={authorOpen} onOpenChange={setAuthorOpen}>
          <PopoverTrigger asChild><FilterChip label='Author' aria-haspopup='listbox' aria-expanded={authorOpen} /></PopoverTrigger>
          <PopoverContent align='start' className='w-[200px] p-1'>
            <ul role='listbox' aria-label='Author'>
              {authors.length ? authors.map((name) => <li key={name} role='option' aria-selected={false}>
                <button type='button' onClick={() => { setAuthor(name); setAuthorOpen(false) }}
                  className='flex h-7 w-full items-center gap-2 rounded-md px-2 text-start type-body hover:bg-subtle'>
                  <Initials name={name} />{name}
                </button>
              </li>) : <li className='px-2 py-1.5 type-caption text-muted-foreground'>No recorded authors yet</li>}
            </ul>
          </PopoverContent>
        </Popover>}
      <span className='flex-1' />
      <Button variant='outline' size='sm' disabled={versions.length < 2} onClick={() => setCompareOpen(true)}><GitCompareArrows />Compare</Button>
    </div>
    {shown.length === 0 ? <EmptyState icon={History} title={versions.length ? 'No versions match' : 'No versions saved'}
      description={versions.length ? 'Clear the search or the author filter.' : 'Every change to this view is saved as a new version.'} /> :
      <div className='overflow-x-auto rounded-xl border border-border bg-surface'>
        <table className='w-full min-w-[720px]'>
          <thead><tr>
            <th className={cn(TH, 'w-[90px]')}>Version</th><th className={TH}>Change</th>
            <th className={cn(TH, 'w-[130px]')}>Author</th><th className={cn(TH, 'w-[140px]')}>Published</th>
            <th className={cn(TH, 'w-[100px]')}><span className='sr-only'>Status</span></th>
          </tr></thead>
          <tbody>{shown.map(({ version, title, detail }) => <tr key={version.version}
            aria-selected={selected === version.version} tabIndex={0}
            aria-label={`Version ${version.version}: ${title}`}
            onClick={() => onSelect(version.version)}
            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(version.version) } }}
            className={cn('cursor-pointer border-b border-divider outline-none last:border-0 focus-visible:bg-subtle',
              selected === version.version ? 'bg-selected' : 'hover:bg-subtle')}>
            <td className='h-11 px-2.5 type-body text-foreground tabular-nums'>{version.version}</td>
            <td className='px-2.5 py-1'>
              <div className='flex flex-col'>
                <span className='truncate type-body text-foreground'>{title}</span>
                {detail ? <span className='truncate type-caption text-muted-foreground'>{detail}</span> : null}
              </div>
            </td>
            <td className='px-2.5'>{version.created_by
              ? <span className='flex items-center gap-2 type-body text-foreground'><Initials name={version.created_by} />{version.created_by}</span>
              : <span className='type-body text-muted-foreground'>—</span>}</td>
            <td className='px-2.5 type-body text-foreground tabular-nums'>
              {version.activated_at ? when(version.activated_at) : <span className='text-muted-foreground'>{version.status === 'DRAFT' ? 'Draft' : version.status === 'VALIDATED' ? 'Checked' : '—'}</span>}
            </td>
            <td className='px-2.5'>{action(version)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    {(() => {
      const chosen = versions.find((item) => item.version === selected)
      return chosen && chosen.version !== live && chosen.validation && !legacy(chosen) && ['DRAFT', 'VALIDATED'].includes(chosen.status)
        ? <section aria-label={`Check of version ${chosen.version}`} className='rounded-xl border border-border bg-surface px-4 py-3'>
          <ValidationSummary validation={chosen.validation} acknowledged={acknowledged} onAcknowledge={setAcknowledged} />
        </section> : null
    })()}
    <p className='type-caption text-muted-foreground'>Restoring publishes the old definition as a new version. Agents and dashboards use it from their next query.</p>
    {compareOpen ? <CompareDialog open onOpenChange={setCompareOpen} versions={versions} current={selected ?? live ?? versions[0]?.version ?? 1} /> : null}
    <ConfirmDialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null) }}
      title={confirm?.kind === 'restore' ? `Restore version ${confirm.version}` : `Make version ${confirm?.version} live`}
      desc={confirm?.kind === 'restore'
        ? 'This publishes its definition as a new version. Agents and dashboards use it from their next query.'
        : `${confirm?.regressions} approved example${confirm?.regressions === 1 ? '' : 's'} give a different answer with this version. Make it live anyway?`}
      confirmText={confirm?.kind === 'restore' ? 'Restore' : 'Make live'}
      isLoading={busy}
      handleConfirm={() => {
        if (!confirm) return
        const { kind, version } = confirm
        setConfirm(null)
        if (kind === 'restore') restore.mutate({ version, acknowledge: true })
        else publish.mutate({ version, acknowledge: true })
      }} />
  </div>
}

