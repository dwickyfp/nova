import { useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FileUp } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useAuthStore } from '@/stores/auth-store'
import { metadataApi } from '@/features/agents/metadata-api'
import { IconTile } from './lake-kit'
import { semanticViewsApi, type OssieImportResult, type OssieProblem } from './semantic-views-api'

const SCHEMA = /^[A-Za-z_][A-Za-z0-9_]*$/
/** The largest Ossie YAML the import reads, as the server does. */
const MAX_BYTES = 1_000_000

function isResult(value: unknown): value is OssieImportResult {
  return Boolean(value) && typeof value === 'object' && Array.isArray((value as OssieImportResult).errors)
}

/** "semantic_model[0].datasets[1].source — The active role cannot read …", one row per problem. */
function Problems({ label, items, tone }: { label: string; items: OssieProblem[]; tone: 'danger' | 'warning' }) {
  if (items.length === 0) return null
  return (
    <div className='flex flex-col gap-1.5'>
      <p className='type-body-medium text-foreground'>{label}</p>
      <ul aria-label={label} className='max-h-[176px] overflow-y-auto rounded-[10px] border border-border'>
        {items.map((item, index) => (
          <li key={`${item.path}-${index}`} className='flex items-start gap-2 border-b border-divider px-3 py-2 last:border-b-0'>
            <span aria-hidden='true' className={cn('mt-[5px] size-1.5 shrink-0 rounded-full',
              tone === 'danger' ? 'bg-status-danger' : 'bg-status-warning')} />
            <span className='flex min-w-0 flex-col gap-0.5'>
              <span className='break-all type-mono text-ink-secondary'>{item.path || 'Whole document'}</span>
              <span className='type-body text-foreground'>{item.message}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * Import Ossie YAML (Semantic Views list). The person uploads or pastes one
 * Apache Ossie semantic model, picks the database and schema, validates it and
 * then creates the view. Every check runs as the active role: the role needs
 * CREATE SEMANTIC VIEW on the schema and must be able to read each source
 * table. Problems are listed with their YAML path.
 */
export function ImportOssieDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const role = useAuthStore((state) => state.auth.user?.activeRole) ?? 'your role'
  const file = useRef<HTMLInputElement>(null)
  const [database, setDatabase] = useState('')
  const [schema, setSchema] = useState('public')
  const [yaml, setYaml] = useState('')
  const [fileName, setFileName] = useState('')
  const [result, setResult] = useState<OssieImportResult | null>(null)
  /** The schema and text the shown result is for; editing either asks for a new check. */
  const [checked, setChecked] = useState('')

  const databases = useQuery({
    queryKey: ['intelligence', 'semantic-ossie', 'databases'],
    queryFn: ({ signal }) => metadataApi.listDatabases(false, signal),
    enabled: open,
  })
  const chosenDatabase = database || databases.data?.[0] || ''
  const target = `${chosenDatabase}.${schema.trim()}`
  const key = `${target}\n${yaml}`
  const schemaValid = SCHEMA.test(schema.trim())
  const ready = Boolean(chosenDatabase) && schemaValid && yaml.trim() !== ''
  const current = result !== null && checked === key

  const reset = () => {
    setDatabase(''); setSchema('public'); setYaml(''); setFileName(''); setResult(null); setChecked('')
  }
  const close = (next: boolean) => {
    onOpenChange(next)
    if (!next) reset()
  }

  const answer = (outcome: OssieImportResult) => {
    setResult(outcome)
    setChecked(key)
  }
  const failed = (error: Error) => {
    if (error instanceof ApiError && isResult(error.body)) answer(error.body)
    else toast.error(error.message)
  }

  const validate = useMutation({
    mutationFn: () => semanticViewsApi.validateOssie(target, yaml),
    onSuccess: answer,
    onError: failed,
  })
  const create = useMutation({
    mutationFn: () => semanticViewsApi.importOssie(target, yaml),
    onSuccess: (outcome) => {
      void queryClient.invalidateQueries({ queryKey: ['intelligence', 'semantic'] })
      toast.success(outcome.status)
      close(false)
      if (outcome.view?.id) void navigate({ to: '/semantic-views/$viewId', params: { viewId: outcome.view.id } })
    },
    onError: failed,
  })

  const pick = async (picked: File | undefined) => {
    if (!picked) return
    if (picked.size > MAX_BYTES) {
      toast.error('The file is larger than 1 MB. Split the model or remove unused fields.')
      return
    }
    setYaml(await picked.text())
    setFileName(picked.name)
  }

  const busy = validate.isPending || create.isPending
  const canCreate = current && Boolean(result?.valid) && !busy

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent placement='top' className='top-16 flex max-h-[calc(100dvh-80px)] flex-col sm:max-w-[640px]'>
        <DialogHeader className='flex-row items-center gap-2.5 pb-0'>
          <IconTile icon={FileUp} tone='lake' />
          <div className='flex min-w-0 flex-col gap-0.5'>
            <DialogTitle>Import Ossie YAML</DialogTitle>
            <DialogDescription>Create a semantic view from an Apache Ossie semantic model.</DialogDescription>
          </div>
        </DialogHeader>
        <div className='-mx-5 flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5'>
          <div className='flex gap-2'>
            <div className='flex min-w-0 flex-1 flex-col gap-1.5'>
              <span id='ossie-import-database' className='type-caption text-ink-secondary'>Database</span>
              <Select value={chosenDatabase} onValueChange={setDatabase}>
                <SelectTrigger aria-labelledby='ossie-import-database' className='w-full'><SelectValue placeholder='Choose a database' /></SelectTrigger>
                <SelectContent>
                  {(databases.data ?? []).map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <label className='flex min-w-0 flex-1 flex-col gap-1.5'>
              <span className='type-caption text-ink-secondary'>Schema</span>
              <Input value={schema} aria-invalid={!schemaValid} onChange={(event) => setSchema(event.target.value)} />
            </label>
          </div>
          {!schemaValid ? <p className='-mt-2 type-caption text-status-danger'>Use letters, digits and underscores, starting with a letter.</p> : null}
          <div className='flex flex-col gap-1.5'>
            <div className='flex items-center gap-2'>
              <label htmlFor='ossie-import-yaml' className='type-caption text-ink-secondary'>Ossie YAML</label>
              <span className='flex-1' />
              {fileName ? <span className='min-w-0 truncate type-caption text-muted-foreground'>{fileName}</span> : null}
              <Button variant='outline' size='sm' onClick={() => file.current?.click()}><FileUp />Upload file</Button>
              <input ref={file} type='file' accept='.yaml,.yml,application/yaml,text/yaml,text/plain' className='hidden'
                aria-label='Upload an Ossie YAML file'
                onChange={(event) => { void pick(event.target.files?.[0]); event.target.value = '' }} />
            </div>
            <Textarea id='ossie-import-yaml' rows={12} spellCheck={false} value={yaml}
              placeholder={'version: "0.1.1"\nsemantic_model:\n  - name: sales\n    datasets: …'}
              className='max-h-[320px] type-mono'
              onChange={(event) => { setYaml(event.target.value); setFileName('') }} />
          </div>
          <p className='type-caption text-muted-foreground'>
            The view is created as {role}. It needs the CREATE SEMANTIC VIEW privilege on the schema and read access to each table.
          </p>
          {current && result ? <>
            <div role='status' className={cn('flex items-center gap-2 rounded-lg px-3 py-2.5 type-body text-ink-secondary',
              result.valid ? 'bg-status-success-bg' : 'bg-status-danger-bg')}>
              <span aria-hidden='true' className={cn('size-1.5 shrink-0 rounded-full', result.valid ? 'bg-status-success' : 'bg-status-danger')} />
              {result.status}
            </div>
            <Problems label='Errors' items={result.errors} tone='danger' />
            <Problems label='Warnings' items={result.warnings} tone='warning' />
          </> : null}
        </div>
        <DialogFooter className='sm:justify-start'>
          <span className='type-caption text-muted-foreground'>
            {current ? result?.valid ? 'Checked. Nothing is created until you click Create.' : 'Fix the errors, then validate again.'
              : 'Validate first. Nothing is created until you click Create.'}
          </span>
          <span className='flex-1' />
          <Button variant='ghost' onClick={() => close(false)}>Cancel</Button>
          <Button variant='outline' disabled={!ready || busy} onClick={() => validate.mutate()}>Validate</Button>
          <Button disabled={!canCreate} onClick={() => create.mutate()}>Create</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
