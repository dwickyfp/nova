import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, CircleCheck, Copy, Download, Info } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { SqlText } from './semantic-metric-inspector'
import { definitionToYaml, documentToYaml } from './semantic-yaml'
import { semanticViewsApi, type SemanticVersion, type SemanticViewDetail } from './semantic-views-api'

/** The line of a metric's expression in the YAML, 1-based; 0 when it is not there. */
export function metricExpressionLine(lines: string[], metric: string | null): number {
  if (!metric) return 0
  const metrics = lines.indexOf('metrics:')
  if (metrics < 0) return 0
  const start = lines.findIndex((line, index) => index > metrics && line.trim() === `- name: ${metric}`)
  if (start < 0) return 0
  for (let index = start + 1; index < lines.length && !lines[index].startsWith('  - '); index += 1) {
    if (/^\s+(- )?expression: /.test(lines[index])) return index + 1
  }
  return 0
}

/** A YAML line; an expression's SQL is coloured as the frame's editor colours it. */
function YamlLine({ line }: { line: string }) {
  const match = /^(\s*(?:- )?expression: )(.+)$/.exec(line)
  if (!match) return <>{line}</>
  // A quoted scalar keeps its quotes plain and colours the SQL inside; the text stays exactly as in the file.
  const quoted = /^'(.*)'$/.exec(match[2])
  if (!quoted) return <>{match[1]}<SqlText sql={match[2]} /></>
  return <>{match[1]}'<SqlText sql={quoted[1]} />'</>
}

/**
 * Frame 15c: the version's definition as Ossie YAML, read only, with Copy and
 * Download. Edit turns it into an editor whose save adds a new draft version.
 */
export function YamlTab({ view, version, metric, editing, onEditingChange, onSaved }: {
  view: SemanticViewDetail
  version: SemanticVersion
  metric: string | null
  editing: boolean
  onEditingChange: (editing: boolean) => void
  onSaved: (version: number) => void
}) {
  const queryClient = useQueryClient()
  const migration = version.validation?.migration
  // An imported legacy version shows its untouched original, for review.
  const legacy = migration?.raw_definition_preserved === true
  const text = useMemo(() => legacy ? documentToYaml(migration?.raw_definition ?? version.definition)
    : definitionToYaml(version.definition), [legacy, migration, version.definition])
  const lines = useMemo(() => text.replace(/\n$/, '').split('\n'), [text])
  const [cursor, setCursor] = useState(() => metricExpressionLine(lines, metric) || 1)
  const [draft, setDraft] = useState(text)
  const [note, setNote] = useState('')
  const highlighted = metricExpressionLine(lines, metric)
  const highlightRef = useRef<HTMLLIElement>(null)
  // Open on the selected metric's expression, which can sit far down a long file.
  useEffect(() => { highlightRef.current?.scrollIntoView?.({ block: 'center' }) }, [highlighted])
  const fileName = `${view.name}.yaml`
  const column = (lines[cursor - 1]?.search(/\S/) ?? 0) + 1

  const save = useMutation({
    mutationFn: () => semanticViewsApi.addVersion(view.id, draft, note.trim() || undefined),
    onSuccess: async (created) => {
      toast.success(`Saved as draft version ${created.version}. Check it and make it live in Versions.`)
      await queryClient.invalidateQueries({ queryKey: ['intelligence', 'semantic'] })
      onEditingChange(false)
      onSaved(created.version)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const copy = () => void navigator.clipboard?.writeText(text)
    .then(() => toast.success('YAML copied'), () => toast.error('Could not copy the YAML'))
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }))
    const link = Object.assign(document.createElement('a'), { href: url, download: fileName })
    link.click()
    URL.revokeObjectURL(url)
  }

  const valid = version.validation?.valid
  const status = editing
    ? { icon: Info, tone: 'text-ink-secondary', text: 'Editing · saving adds a new draft version for you to check.' }
    : legacy ? { icon: AlertCircle, tone: 'text-status-warning', text: 'Legacy format · read only. Choose Edit to start a supported Ossie 0.1.1 version from it.' }
    : valid === true ? { icon: CircleCheck, tone: 'text-status-success', text: 'Valid · read only. Choose Edit to change it.' }
      : valid === false ? { icon: AlertCircle, tone: 'text-status-danger', text: 'Has problems · read only. Open Versions to see them.' }
        : { icon: Info, tone: 'text-ink-secondary', text: 'Not checked yet · read only. Choose Edit to change it.' }

  return <div className='flex min-h-0 flex-1 flex-col'>
    <div className='flex h-9 shrink-0 items-center gap-2 border-b border-border ps-6 pe-5'>
      <span className='min-w-0 flex-1 truncate type-caption text-ink-secondary'>{fileName} · version {version.version}{legacy ? ' · original imported definition' : ''}</span>
      {editing ? <>
        <Input aria-label='What changed' placeholder='What changed' value={note} maxLength={200}
          onChange={(event) => setNote(event.target.value)} className='h-[22px] w-[240px] type-caption' />
        <Button size='sm' variant='ghost' onClick={() => { setDraft(text); setNote(''); onEditingChange(false) }}>Cancel</Button>
        <Button size='sm' disabled={save.isPending || !draft.trim() || draft === text} onClick={() => save.mutate()}>Save as draft</Button>
      </> : <>
        <Button size='sm' variant='ghost' onClick={copy}><Copy />Copy</Button>
        <Button size='sm' variant='ghost' onClick={download}><Download />Download</Button>
      </>}
    </div>
    {editing ? <textarea aria-label={`Edit ${fileName}`} value={draft} spellCheck={false}
      onChange={(event) => setDraft(event.target.value)}
      className='min-h-0 flex-1 resize-none bg-surface py-[11px] ps-[52px] pe-6 font-mono text-xs leading-[18px] text-foreground outline-none' />
      : <div className='min-h-0 flex-1 overflow-auto py-[11px]' role='region' aria-label={`${fileName}, read only`}>
        <ol className='min-w-max font-mono text-xs leading-[18px]'>
          {lines.map((line, index) => <li key={index} ref={index + 1 === highlighted ? highlightRef : undefined} onClick={() => setCursor(index + 1)}
            className={cn('flex h-[18px]', index + 1 === highlighted && 'bg-selected')}>
            <span aria-hidden='true' className='w-[42px] shrink-0 pe-3.5 text-end text-muted-foreground tabular-nums select-none'>{index + 1}</span>
            <span className='ps-2.5 pe-6 whitespace-pre text-foreground'><YamlLine line={line} /></span>
          </li>)}
        </ol>
      </div>}
    <div className='flex h-7 shrink-0 items-center gap-1.5 border-t border-border bg-canvas ps-6 pe-5'>
      <status.icon aria-hidden='true' className={cn('size-3.5', status.tone)} />
      <span className='min-w-0 flex-1 truncate type-caption text-ink-secondary'>{status.text}</span>
      {editing ? null : <span className='type-caption text-ink-secondary tabular-nums'>Ln {cursor}, Col {column}</span>}
    </div>
  </div>
}
