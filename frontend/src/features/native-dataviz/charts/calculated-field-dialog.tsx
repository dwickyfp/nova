import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, CircleAlert, CircleCheck, Layers, Pencil, RefreshCw, ShieldCheck, Sparkle, Sparkles, SquareFunction } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import type { CalculatedField, CalculationDraft, CalculationResult, CalculationWindow, DatasetField, DatasetQueryResult, FunctionDoc, NumberFormat, QueryContext } from '../contracts'
import { Segmented, TileHeader } from '../lake-kit'
import { calculationApi } from './calculation-api'
import { useDatasetDefinition } from './chart-data'
import { nativeDocuments } from '../documents'

// LakeSpace D5 "Calculated field, formula" and D5b "Calculated field, describe it".
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const PILLS = ['SUM', 'AVG', 'COUNTD', 'IF', 'DATETRUNC', 'ZN', 'WINDOW_SUM']
type Mode = 'formula' | 'describe'
type FormatChoice = 'number' | 'currency' | 'percent'

function currencySymbol(code: string) {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol' })
      .formatToParts(0).find(part => part.type === 'currency')?.value ?? code
  } catch { return code }
}

/** The identifier being typed just before the caret, and where it starts. */
function wordAt(text: string, caret: number) {
  const match = /[A-Za-z_][A-Za-z0-9_]*$/.exec(text.slice(0, caret))
  if (!match) return null
  // Inside a [field] reference the editor suggests fields, never functions.
  const open = text.lastIndexOf('[', caret)
  const field = open >= 0 && text.lastIndexOf(']', caret - 1) < open
  return { word: match[0], start: caret - match[0].length, field }
}

type Suggestion = { label: string; insert: string; detail: string; doc?: string }

export type CalculatedFieldDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  context: QueryContext
  dataset: { id: string; revision: number; title: string }
  /** Saved fields of this dashboard; a name must not repeat one of them. */
  existing: CalculatedField[]
  /** The field being edited, or null for a new one. */
  editing: CalculatedField | null
  saving: boolean
  onSave: (field: CalculatedField) => void
}

/** A preview window in the caption's words: "last 30 days", "previous month", "year to date". */
function windowWords(window: CalculationWindow): string {
  const { unit, count = 1, mode = 'rolling' } = window.relative
  if (mode === 'to_date') return `${unit} to date`
  const span = count === 1 ? unit : `${count} ${unit}s`
  return mode === 'previous' ? `previous ${span}` : `last ${span}`
}

export function CalculatedFieldDialog(props: CalculatedFieldDialogProps) {
  return <Dialog open={props.open} onOpenChange={props.onOpenChange}>
    {props.open && <DialogBody {...props} />}
  </Dialog>
}

function DialogBody({ onOpenChange, context, dataset, existing, editing, saving, onSave }: CalculatedFieldDialogProps) {
  const epoch = useAuthStore(state => state.securityEpoch)
  const definition = useDatasetDefinition(dataset.id, dataset.revision)
  const fields = useMemo(() => (definition.data?.fields ?? []) as DatasetField[], [definition.data])
  const api = useMemo(() => calculationApi(epoch), [epoch])
  const nameId = useId()
  const formatId = useId()
  const box = useRef<HTMLTextAreaElement>(null)
  const statusId = useId()
  const currency = fields.find(field => field.currency)?.currency ?? 'USD'
  const [mode, setMode] = useState<Mode>('formula')
  const [name, setName] = useState(editing?.name ?? '')
  const [format, setFormat] = useState<FormatChoice>((editing?.format?.kind as FormatChoice | undefined) ?? 'number')
  const [formula, setFormula] = useState(editing?.formula ?? '')
  const [caret, setCaret] = useState(0)
  // D5: the suggestions open under the caret, kept inside the formula box.
  const [anchorX, setAnchorX] = useState(0)
  useEffect(() => {
    const node = box.current
    if (!node) return
    const style = getComputedStyle(node)
    const context = document.createElement('canvas').getContext('2d')
    if (!context) return
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    const before = node.value.slice(0, caret).split('\n').pop() ?? ''
    const x = node.offsetLeft + parseFloat(style.paddingLeft) + context.measureText(before).width
    const room = (node.parentElement?.clientWidth ?? 0) - 360
    setAnchorX(Math.max(0, Math.min(Math.round(x), room)))
  }, [caret, formula])
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [result, setResult] = useState<CalculationResult | null>(null)
  const [checking, setChecking] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [draft, setDraft] = useState<CalculationDraft | null>(null)
  const [drafting, setDrafting] = useState(false)
  const [draftError, setDraftError] = useState<string | null>(null)
  const draftRefs = draft?.check.references?.length ?? 0
  const draftNotes = draft?.notes ?? []
  const functions = useQuery({
    queryKey: ['native-dataviz', 'calc-functions', epoch],
    queryFn: ({ signal }) => api.functions(signal),
    staleTime: Infinity, retry: false,
  })
  const byDimension = fields.find(field => field.logical_type === 'string' && field.semantic_role === 'dimension')
  // D5b: the preview covers the last 30 days of the dataset's first date field, and the caption says so.
  const windowField = fields.find(field => field.logical_type === 'date' || field.logical_type === 'timestamp')?.field_id
  const previewWindow = useMemo<CalculationWindow | undefined>(() => windowField
    ? { field_id: windowField, relative: { unit: 'day', count: 30 } } : undefined, [windowField])
  // D5: until the formula is valid the Preview lists the first three values it will be shown by,
  // read through the same governed query as the canvas (no measure, so nothing is computed).
  const byValues = useQuery({
    queryKey: ['native-dataviz', 'calc-preview-values', epoch, dataset.id, dataset.revision, context.draft ?? true, byDimension?.field_id],
    queryFn: ({ signal }) => nativeDocuments(epoch).queryDataset(dataset.id, {
      revision: dataset.revision, draft: context.draft ?? true, dimensions: [{ field_id: byDimension!.field_id }],
      sort: [{ column: 'd0', direction: 'asc' }], limit: 3,
    }, { signal }),
    enabled: Boolean(byDimension) && mode === 'formula',
    staleTime: 60_000, retry: false,
  })

  // Check as the author types: the server parses, types and previews the formula as the caller.
  useEffect(() => {
    if (!formula.trim()) { setResult(null); return }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setChecking(true)
      api.check(dataset.id, {
        revision: dataset.revision, draft: context.draft ?? true, context, formula,
        ...(editing ? { name: editing.name } : {}),
        ...(byDimension ? { preview_by: byDimension.field_id } : {}),
        ...(previewWindow ? { preview_window: previewWindow } : {}),
      }, controller.signal).then(setResult, error => {
        if (!controller.signal.aborted) setResult({ valid: false, problem: { message: error instanceof Error ? error.message : 'The formula could not be checked.', start: 0, end: 0 } })
      }).finally(() => { if (!controller.signal.aborted) setChecking(false) })
    }, 350)
    return () => { clearTimeout(timer); controller.abort() }
  }, [api, formula, dataset.id, dataset.revision, context, editing, byDimension, previewWindow])

  const typed = wordAt(formula, caret)
  const suggestions = useMemo<Suggestion[]>(() => {
    if (!typed || dismissed || mode !== 'formula') return []
    const lower = typed.word.toLowerCase()
    if (typed.field) {
      return fields.filter(field => field.name.toLowerCase().startsWith(lower)).slice(0, 6)
        .map(field => ({ label: field.name, insert: field.name, detail: field.logical_type }))
    }
    // D5: the closest names first, then those sharing at least two leading letters (COUNTD, COUNT, COALESCE).
    const shared = (name: string) => { let at = 0; while (at < lower.length && name[at] === lower[at]) at += 1; return at }
    return (functions.data ?? []).map((item: FunctionDoc) => ({ item, near: shared(item.name.toLowerCase()) }))
      .filter(({ item, near }) => item.name.toLowerCase().startsWith(lower) || near >= Math.min(2, lower.length))
      .sort((a, b) => b.near - a.near || a.item.name.localeCompare(b.item.name)).slice(0, 6)
      .map(({ item }) => item).map(item => ({ label: item.name, insert: `${item.name}(`, detail: `${item.syntax} → ${item.returns}`, doc: item.description }))
  }, [typed, dismissed, mode, fields, functions.data])
  const chosen = suggestions[Math.min(active, suggestions.length - 1)]

  const insert = (text: string, start = caret, end = caret) => {
    const next = formula.slice(0, start) + text + formula.slice(end)
    const at = start + text.length
    setFormula(next)
    setCaret(at)
    setDismissed(false)
    requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(at, at) })
  }
  const accept = (item: Suggestion) => typed && insert(item.insert, typed.start, caret)

  const writeFormula = () => {
    setDrafting(true)
    setDraftError(null)
    api.draft(dataset.id, { revision: dataset.revision, draft: context.draft ?? true, context, description: prompt.trim(), ...(name && NAME.test(name) ? { name } : {}),
      ...(byDimension ? { preview_by: byDimension.field_id } : {}), ...(previewWindow ? { preview_window: previewWindow } : {}) })
      .then(setDraft, error => setDraftError(error instanceof Error ? error.message : 'Astro could not write a formula.'))
      .finally(() => setDrafting(false))
  }

  const duplicate = existing.some(item => item.name === name && item.calculation_id !== editing?.calculation_id)
  const nameProblem = !name ? null : !NAME.test(name) ? 'Use letters, digits and underscores; start with a letter.' : duplicate ? 'Another calculated field has this name.' : null
  const valid = Boolean(result?.valid)
  const numberFormat: NumberFormat = format === 'currency' ? { kind: 'currency', currency, decimals: 0 } : format === 'percent' ? { kind: 'percent', decimals: 1 } : { kind: 'number', decimals: 2 }
  const lines = formula.split('\n')
  const preview = result?.valid && result.preview ? result.preview : null
  // On Describe it, the line under Astro's formula reports the server's check of that formula.
  const drafted = mode === 'describe' && draft && formula !== draft.formula ? draft.check : null
  const shownResult = drafted ?? result
  const status = !drafted && !formula.trim() ? null : !drafted && checking && !result ? { tone: 'muted', text: 'Checking…' }
    : shownResult?.valid ? { tone: 'success', text: `Valid · returns ${shownResult.returns ?? 'a value'}` }
      : shownResult?.problem ? { tone: 'warning', text: `Incomplete · ${shownResult.problem.message}` } : null

  // D5: 680 wide, 64 from the top, so the suggestions below the formula stay on screen.
  return <DialogContent className='top-16 translate-y-0 sm:top-16 sm:max-w-[680px]'>
    {/* TileHeader is the dialog's header: 16 / 12 / 14 / 20 around a 28 px tile. */}
    <TileHeader tile={<SquareFunction />}>
      <DialogTitle>{editing ? 'Edit calculated field' : 'New calculated field'}</DialogTitle>
      <DialogDescription>Added to this dashboard. A steward can add it to {dataset.title} so other dashboards can use it.</DialogDescription>
    </TileHeader>
    <div className='flex min-w-0 flex-col gap-3.5'>
      <div className='flex items-end gap-3'>
        <div className='flex min-w-0 flex-1 flex-col gap-1.5'>
          <Label htmlFor={nameId} className='type-caption text-muted-foreground'>Name</Label>
          <Input id={nameId} value={name} maxLength={64} placeholder='avg_basket_members'
            aria-invalid={Boolean(nameProblem)} onChange={event => setName(event.target.value)} />
        </div>
        <div className='flex w-[200px] shrink-0 flex-col gap-1.5'>
          <Label htmlFor={formatId} className='type-caption text-muted-foreground'>Format</Label>
          <Select value={format} onValueChange={value => setFormat(value as FormatChoice)}>
            <SelectTrigger id={formatId} className='w-full'><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value='number'>Number</SelectItem>
              <SelectItem value='currency'>{`Currency · ${currencySymbol(currency)}`}</SelectItem>
              <SelectItem value='percent'>Percent</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      {nameProblem && <p role='alert' className='-mt-1.5 type-caption text-status-danger'>{nameProblem}</p>}
      <Segmented label='How to write it' value={mode} onChange={setMode} className='self-start'
        items={[{ value: 'formula', label: 'Formula' }, { value: 'describe', label: 'Describe it' }]} />

      {mode === 'formula' ? <>
        <div className='relative'>
          <div className='flex overflow-hidden rounded-[10px] border border-input bg-surface py-1.5 focus-within:border-lake focus-within:ring-[0.5px] focus-within:ring-lake focus-within:ring-inset'>
            <div aria-hidden className='flex shrink-0 flex-col ps-2.5 text-end type-mono text-muted-foreground/70'>
              {lines.map((_, index) => <span key={index} className='h-5 leading-5'>{index + 1}</span>)}
            </div>
            <textarea ref={box} aria-label='Formula' spellCheck={false} value={formula} rows={lines.length}
              aria-autocomplete='list' aria-expanded={suggestions.length > 0} aria-invalid={Boolean(result && !result.valid)}
              className='min-w-0 flex-1 resize-none bg-transparent ps-2.5 pe-2.5 type-mono leading-5 text-foreground outline-none'
              onChange={event => { setFormula(event.target.value); setCaret(event.target.selectionStart); setDismissed(false); setActive(0) }}
              onSelect={event => setCaret(event.currentTarget.selectionStart)}
              onKeyDown={event => {
                if (!suggestions.length) return
                if (event.key === 'Tab' || event.key === 'Enter') { event.preventDefault(); if (chosen) accept(chosen) }
                else if (event.key === 'ArrowDown') { event.preventDefault(); setActive((active + 1) % suggestions.length) }
                else if (event.key === 'ArrowUp') { event.preventDefault(); setActive((active - 1 + suggestions.length) % suggestions.length) }
                else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setDismissed(true) }
              }} />
          </div>
          {suggestions.length > 0 && <div role='listbox' aria-label='Suggestions'
            style={{ left: anchorX }}
            className='absolute top-full z-10 mt-0.5 flex w-[360px] max-w-full flex-col gap-px rounded-[10px] border border-border bg-surface p-1 shadow-lg'>
            {suggestions.map((item, index) => <button key={item.label} type='button' role='option' aria-selected={item === chosen}
              onMouseDown={event => { event.preventDefault(); accept(item) }}
              className={cn('flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-start', item === chosen ? 'bg-selected' : 'hover:bg-subtle')}>
              <SquareFunction aria-hidden className={cn('size-[13px] shrink-0', item === chosen ? 'text-lake' : 'text-muted-foreground')} />
              <span className='type-mono text-foreground'>{item.label}</span>
              <span className='min-w-0 flex-1 truncate text-end type-caption text-muted-foreground'>{item.detail}</span>
              <span className='sr-only'>{index + 1} of {suggestions.length}</span>
            </button>)}
            {chosen?.doc && <p className='rounded-md bg-subtle px-2 py-1.5 type-caption text-ink-secondary'>{chosen.doc}</p>}
          </div>}
        </div>
        <div className='flex flex-wrap items-center gap-1.5'>
          <span className='type-caption text-muted-foreground'>Functions</span>
          {PILLS.map(item => <button key={item} type='button' onClick={() => insert(`${item}(`)}
            className='inline-flex h-5 items-center rounded-full bg-muted px-2 type-mono text-foreground outline-none hover:bg-emphasis focus-visible:ring-2 focus-visible:ring-ring'>{item}</button>)}
        </div>
      </> : <>
        <div className='flex flex-col gap-2 rounded-[10px] border border-input bg-surface px-3 py-2.5 focus-within:border-lake'>
          <textarea aria-label='Describe the field' rows={1} maxLength={1000} value={prompt} placeholder='Average basket size for members only'
            className='resize-none bg-transparent type-body text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground'
            onChange={event => setPrompt(event.target.value)} />
          <div className='flex items-center gap-1.5'>
            <span className='inline-flex h-5 items-center gap-1 rounded-full bg-muted px-2 type-caption text-ink-secondary'>
              <Layers aria-hidden className='size-3' />{dataset.title}
            </span>
            <Button variant='secondary' size='sm' className='ms-auto' disabled={prompt.trim().length < 3 || drafting} onClick={writeFormula}>
              <Sparkles />{drafting ? 'Writing…' : 'Write formula'}
            </Button>
          </div>
        </div>
        {draftError && <p role='alert' className='type-caption text-status-danger'>{draftError}</p>}
        {draft && <section aria-label='Astro wrote this formula' className='flex flex-col gap-2.5 rounded-[10px] bg-lake-subtle px-3.5 py-3'>
          <div className='flex items-center gap-1.5'>
            <Sparkle aria-hidden className='size-[13px] text-lake' />
            <h3 className='flex-1 type-body-medium text-foreground'>Astro wrote this formula</h3>
            <span className='type-caption text-muted-foreground'>Uses {draftRefs} {draftRefs === 1 ? 'field' : 'fields'}</span>
          </div>
          <div className='flex flex-col overflow-x-auto rounded-[10px] border border-input bg-surface py-1.5'>
            {draft.formula.split('\n').map((line, index) => <div key={index} className='flex h-5 items-center gap-2.5 px-2.5 type-mono whitespace-pre'>
              <span aria-hidden className='text-muted-foreground/70'>{index + 1}</span><span className='text-foreground'>{line}</span>
            </div>)}
          </div>
          {draftNotes.length > 0 && <ul className='flex flex-col gap-1'>
            {draftNotes.map(note => <li key={note} className='flex items-center gap-1.5 type-caption text-ink-secondary'>
              <span aria-hidden className='size-1 shrink-0 rounded-full bg-muted-foreground' />{note}
            </li>)}
          </ul>}
          <div className='flex gap-1.5'>
            <Button size='sm' disabled={!draft.check.valid} onClick={() => setFormula(draft.formula)}><Check />Use formula</Button>
            <Button size='sm' variant='secondary' onClick={() => { setFormula(draft.formula); setMode('formula') }}><Pencil />Edit formula</Button>
            <Button size='sm' variant='ghost' disabled={drafting} onClick={writeFormula}><RefreshCw />Try again</Button>
          </div>
        </section>}
      </>}

      {status && <p id={statusId} role='status' className='flex items-center gap-1.5'>
        {status.tone === 'success' ? <CircleCheck aria-hidden className='size-3.5 text-status-success' /> : <CircleAlert aria-hidden className={cn('size-3.5', status.tone === 'warning' ? 'text-status-warning' : 'text-muted-foreground')} />}
        <span className={cn('min-w-0 flex-1 type-body', status.tone === 'success' ? 'text-status-success' : status.tone === 'warning' ? 'text-status-warning' : 'text-muted-foreground')}>{status.text}</span>
        {suggestions.length > 0 ? <span className='type-caption text-muted-foreground'>Tab to insert</span>
          // D5b: the value over every row the caller may read, named by Astro's scope when it wrote the formula.
          : shownResult?.valid && shownResult.total?.rows[0] && <span className='type-caption text-muted-foreground tabular-nums'>
            {formatCell(shownResult.total.rows[0][shownResult.total.rows[0].length - 1], numberFormat)} for {(mode === 'describe' && draft?.scope) || 'all rows'}{shownResult.window ? `, ${windowWords(shownResult.window)}` : ''}
          </span>}
      </p>}

      {/* K.card: 12 / 14 padding, 8 between rows, radius 12, a border; the heading is Title/Section over a caption, 2 apart. */}
      {mode === 'formula' && <section aria-label='Preview' className='flex flex-col gap-2 rounded-[12px] border border-border bg-subtle px-3.5 py-3'>
        <div className='flex flex-col gap-0.5'><h3 className='type-title-section text-foreground'>Preview</h3><p className='type-caption text-muted-foreground'>Shown when the formula is valid</p></div>
        {preview ? preview.rows.map((row, index) => <div key={index} className='flex gap-2 type-body'>
          <span className='min-w-0 flex-1 truncate text-foreground'>{row.length > 1 ? String(row[0]?.value ?? 'No value') : 'All rows'}</span>
          <span className='type-mono text-foreground tabular-nums'>{formatCell(row[row.length - 1], numberFormat)}</span>
        </div>) : [0, 1, 2].map(index => <div key={index} className='flex items-center gap-2'>
          {byValues.data?.rows[index]
            ? <span className='min-w-0 flex-1 truncate type-body text-foreground'>{String(byValues.data.rows[index][0]?.value ?? 'No value')}</span>
            : <span className='h-2.5 flex-1' />}
          <span aria-hidden className='h-2.5 w-[70px] rounded-full bg-emphasis' />
        </div>)}
      </section>}
    </div>
    <DialogFooter className='items-center sm:justify-start'>
      <p className='me-auto flex items-center gap-1.5 type-caption text-muted-foreground'>
        <ShieldCheck aria-hidden className='size-[13px] text-status-success' />Runs as your role. Row filters and masks still apply.
      </p>
      <Button variant='ghost' onClick={() => onOpenChange(false)}>Cancel</Button>
      {/* D5 draws Add field ready: an incomplete field is not saved, the field that needs work takes focus. */}
      <Button disabled={saving} aria-describedby={status && !valid ? statusId : undefined}
        onClick={() => {
          if (!name || nameProblem) { document.getElementById(nameId)?.focus(); return }
          if (!valid || checking) { setMode('formula'); requestAnimationFrame(() => box.current?.focus()); return }
          onSave({
          calculation_id: editing?.calculation_id ?? crypto.randomUUID(), name, dataset_id: dataset.id, formula, format: numberFormat,
          ...(editing?.description ? { description: editing.description } : {}),
          })
        }}>{saving ? 'Saving…' : editing ? 'Save field' : 'Add field'}</Button>
    </DialogFooter>
  </DialogContent>
}

function formatCell(cell: DatasetQueryResult['rows'][number][number] | undefined, format: NumberFormat) {
  if (!cell) return 'No value'
  const value = Number(cell.value)
  if (!Number.isFinite(value)) return String(cell.value)
  // The symbol the Format menu names (Currency · Rp), then grouped digits: Rp 191,280.
  if (format.kind === 'currency' && format.currency) {
    return `${currencySymbol(format.currency)} ${new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value)}`
  }
  if (format.kind === 'percent') return new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(value)
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value)
}
