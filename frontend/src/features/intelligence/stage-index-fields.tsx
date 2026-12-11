import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { fetchStages } from '@/features/stages/api'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

export type SourceForm = {
  stage_id: string
  prefix: string
  execution_role: string
  file_types: string[]
  refresh: string
}
type FieldsProps = { value: SourceForm; onChange: (v: SourceForm) => void }
const formats = [['pdf', 'PDF'], ['md', 'Markdown'], ['docx', 'Word']]

export function StageSourceCard({ value, onChange, selected, onSelect }: FieldsProps & {
  selected: boolean; onSelect: () => void
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value)
  const user = useAuthStore(s => s.auth.user)
  const epoch = useAuthStore(s => s.securityEpoch)
  const stages = useQuery({ queryKey: ['intelligence', 'stage-sources', epoch], queryFn: () => fetchStages() })
  const name = stages.data?.stages.find(stage => stage.id === value.stage_id)?.name
  return <Popover open={open} onOpenChange={next => {
    if (next) { setDraft(value); onSelect() }
    setOpen(next)
  }}>
    <PopoverTrigger asChild><button type="button" aria-pressed={selected}
      className={cn('rounded-lg border px-3 py-2 text-start', selected && 'border-lake bg-selected')}>
      <span className="block type-body-medium">Files in a stage</span>
      <span className="block truncate type-caption text-muted-foreground">
        {name ? `@${name}${value.prefix ? '/' + value.prefix : ''}` : 'Choose a stage and folder'}
      </span>
    </button></PopoverTrigger>
    <PopoverContent align="start" className="grid w-72 gap-3">
      <div className="flex flex-col gap-1.5"><Label htmlFor="search-source-stage">Stage</Label>
        <Select value={draft.stage_id} onValueChange={stage_id => setDraft({...draft, stage_id, prefix:''})}>
          <SelectTrigger id="search-source-stage" className="w-full"><SelectValue placeholder="Choose a stage" /></SelectTrigger>
          <SelectContent>{stages.data?.stages.map(stage => <SelectItem key={stage.id} value={stage.id}>@{stage.name} · {stage.database_name}.{stage.schema_name}</SelectItem>)}</SelectContent>
        </Select>
        {stages.isError && <button type="button" onClick={() => void stages.refetch()}>Could not load stages. Retry</button>}
      </div>
      <div className="flex flex-col gap-1.5"><Label htmlFor="search-source-folder">Folder</Label>
        <Input id="search-source-folder" value={draft.prefix} placeholder="Entire stage"
          onChange={e => setDraft({...draft, prefix:e.target.value})} /></div>
      <div className="flex flex-col gap-1.5"><Label htmlFor="search-execution-role">Run as role</Label>
        <Select value={draft.execution_role} onValueChange={execution_role => setDraft({...draft, execution_role})}>
          <SelectTrigger id="search-execution-role" className="w-full"><SelectValue placeholder="Choose one of your roles" /></SelectTrigger>
          <SelectContent>{user?.roles.map(role => <SelectItem key={role} value={role}>{role}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <Button size="sm" disabled={!draft.stage_id || !draft.execution_role} onClick={() => {
        onChange({...value, stage_id:draft.stage_id, prefix:draft.prefix.trim(), execution_role:draft.execution_role})
        setOpen(false)
      }}>Apply</Button>
    </PopoverContent>
  </Popover>
}

export function StageIndexFields({ value, onChange }: FieldsProps) {
  return <div className="grid gap-3 sm:grid-cols-2">
    <div className="flex flex-col gap-1.5"><Label htmlFor="search-file-types">File types</Label>
      <Popover><PopoverTrigger asChild><Button id="search-file-types" variant="outline" className="h-7 w-full justify-between font-normal">
        {formats.filter(([ext]) => value.file_types.includes(ext)).map(([,label]) => label).join(', ') || 'Select file types'}<ChevronDown />
      </Button></PopoverTrigger><PopoverContent align="start" className="w-48 space-y-2">
        {formats.map(([ext,label]) => <label key={ext} className="flex items-center gap-2 type-body">
          <input type="checkbox" checked={value.file_types.includes(ext)} onChange={e => onChange({...value, file_types:
            e.target.checked ? [...value.file_types,ext] : value.file_types.filter(x => x !== ext)})} />{label}
        </label>)}
      </PopoverContent></Popover>
    </div>
    <div className="flex flex-col gap-1.5"><Label htmlFor="search-refresh">Refresh</Label>
      <Select value={value.refresh} onValueChange={refresh => onChange({...value, refresh})}>
        <SelectTrigger id="search-refresh" className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="manual">Manual</SelectItem><SelectItem value="hourly">Hourly</SelectItem><SelectItem value="daily">Every day at 06:00</SelectItem></SelectContent>
      </Select>
    </div>
  </div>
}
