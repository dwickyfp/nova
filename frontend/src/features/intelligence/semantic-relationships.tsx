import { MoreHorizontal, Plus, Table } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { cn } from '@/lib/utils'
import { CountPill } from './lake-kit'
import type { SemanticDefinition } from './semantic-views-api'

type Relationship = NonNullable<SemanticDefinition['relationships']>[number]

const CARDINALITY: Record<string, string> = {
  many_to_one: 'many to one', one_to_many: 'one to many', one_to_one: 'one to one', many_to_many: 'many to many',
}
const cardinality = (value: string | undefined) => CARDINALITY[String(value ?? '').toLowerCase()] ?? 'unknown match'
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

const NODE_W = 250
const NODE_H = 52
const ROW_GAP = 132
const PAD_Y = 23

/**
 * Frame 15b diagram: the most joined table in the middle, the tables it looks
 * up on the left and the tables that look it up on the right; any other join
 * sits in the column of its nearer end. Each line carries its match type.
 */
function Diagram({ datasets, relationships }: { datasets: NonNullable<SemanticDefinition['datasets']>; relationships: Relationship[] }) {
  const degree = new Map<string, number>()
  for (const rel of relationships) for (const end of [rel.from, rel.to]) if (end) degree.set(end, (degree.get(end) ?? 0) + 1)
  const hub = [...degree].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? datasets[0]?.name
  const left: string[] = []
  const right: string[] = []
  for (const rel of relationships) {
    if (rel.from === hub && rel.to && !left.includes(rel.to)) left.push(rel.to)
    else if (rel.to === hub && rel.from && !right.includes(rel.from)) right.push(rel.from)
  }
  for (const dataset of datasets) {
    if (dataset.name !== hub && !left.includes(dataset.name) && !right.includes(dataset.name)) {
      (left.length <= right.length ? left : right).push(dataset.name)
    }
  }
  const rows = Math.max(left.length, right.length, 1)
  // The frame's 230 px canvas includes its 1 px border.
  const height = PAD_Y * 2 + NODE_H + (rows - 1) * ROW_GAP - 2
  // A shorter column is centred against the taller one.
  const column = (names: string[]) => names.map((name, index) => ({
    name, y: PAD_Y + index * ROW_GAP + (rows - names.length) * ROW_GAP / 2,
  }))
  const leftNodes = column(left)
  const rightNodes = column(right)
  // Columns as drawn on the 1153 px canvas.
  const x = { left: 40, hub: 420, right: 820 }
  const place = new Map<string, { x: number; y: number }>([
    ...leftNodes.map((node) => [node.name, { x: x.left, y: node.y }] as const),
    ...rightNodes.map((node) => [node.name, { x: x.right, y: node.y }] as const),
    [hub, { x: x.hub, y: PAD_Y + (rows - 1) * ROW_GAP / 2 }],
  ])
  const keys = (name: string) => {
    const dataset = datasets.find((item) => item.name === name)
    const own = dataset?.primary_key ?? []
    const joined = relationships.flatMap((rel) => rel.from === name ? rel.from_columns ?? [] : [])
    return [...new Set([...own, ...joined])]
  }
  const edges = relationships.flatMap((rel) => {
    const a = rel.from && place.get(rel.from)
    const b = rel.to && place.get(rel.to)
    if (!a || !b) return []
    const [l, r] = a.x <= b.x ? [a, b] : [b, a]
    const x1 = l.x + NODE_W
    const y1 = l.y + NODE_H / 2
    const x2 = r.x === l.x ? r.x + NODE_W : r.x
    const y2 = r.y + NODE_H / 2
    return [{ key: rel.name, x1, y1, x2, y2, label: cardinality(rel.cardinality) }]
  })
  return <div className='overflow-x-auto rounded-xl border border-border bg-canvas'>
    <div className='relative min-w-[1110px]' style={{ height }} role='img'
      aria-label={`How the tables join: ${relationships.map((rel) => `${rel.from} to ${rel.to}, ${cardinality(rel.cardinality)}`).join('; ')}`}>
      <svg className='absolute inset-0 size-full' aria-hidden='true'>
        {edges.map((edge) => <line key={edge.key} x1={edge.x1} y1={edge.y1} x2={edge.x2} y2={edge.y2} className='stroke-input' strokeWidth={1.25} />)}
      </svg>
      {edges.map((edge) => <span key={`${edge.key}-label`} aria-hidden='true'
        className='absolute flex h-5 -translate-x-1/2 -translate-y-1/2 items-center rounded-[10px] border border-border bg-surface px-2 type-caption text-ink-secondary whitespace-nowrap'
        style={{ left: (edge.x1 + edge.x2) / 2, top: (edge.y1 + edge.y2) / 2 }}>{edge.label}</span>)}
      {[...place].map(([name, at]) => <div key={name}
        className={cn('absolute flex items-center gap-2.5 rounded-[10px] bg-surface px-3',
          name === hub ? 'border-[1.5px] border-lake' : 'border border-border')}
        style={{ left: at.x, top: at.y, width: NODE_W, height: NODE_H }}>
        <span aria-hidden='true' className={cn('flex size-7 shrink-0 items-center justify-center rounded-md',
          name === hub ? 'bg-selected text-lake' : 'bg-muted text-ink-secondary')}><Table className='size-3.5' /></span>
        <div className='flex min-w-0 flex-col'>
          <span className='truncate font-mono text-[11px] leading-[15px] text-foreground'>{name}</span>
          <span className='truncate type-caption text-muted-foreground'>{keys(name).join(' · ') || 'No key'}</span>
        </div>
      </div>)}
    </div>
  </div>
}

const TH = 'h-[30px] border-b border-border px-2.5 text-start type-caption font-normal whitespace-nowrap text-muted-foreground'
const TD = 'h-[34px] px-2.5 align-middle'

/** Frame 15b: the join diagram and the Joins table. */
export function RelationshipsTab({ definition, onEdit }: { definition: SemanticDefinition; onEdit: () => void }) {
  const relationships = Array.isArray(definition.relationships) ? definition.relationships : []
  const datasets = Array.isArray(definition.datasets) ? definition.datasets : []
  const joinOn = (rel: Relationship) => (rel.from_columns ?? []).map((column, index) =>
    `${rel.from}.${column} = ${rel.to}.${rel.to_columns?.[index] ?? column}`).join(' AND ')
  if (!relationships.length) {
    return <EmptyState icon={Table} title='No relationships defined'
      description='Relationships tell agents how to join the tables in this view.'
      action={<Button variant='outline' size='sm' onClick={onEdit}><Plus />Add relationship</Button>} />
  }
  return <div className='flex flex-col gap-5'>
    <Diagram datasets={datasets} relationships={relationships} />
    <div className='flex flex-col gap-3'>
      <div className='flex h-[26px] items-center gap-2'>
        <h2 className='type-title-section text-foreground'>Joins</h2>
        <CountPill value={relationships.length} />
        <span className='flex-1' />
        <Button variant='outline' size='sm' onClick={onEdit}><Plus />Add relationship</Button>
      </div>
      <div className='overflow-x-auto rounded-xl border border-border bg-surface'>
        <table className='w-full min-w-[720px]'>
          <thead><tr>
            <th className={cn(TH, 'w-[180px]')}>From</th><th className={cn(TH, 'w-[180px]')}>To</th>
            <th className={TH}>Join on</th><th className={cn(TH, 'w-[140px]')}>Type</th><th className={cn(TH, 'w-[40px]')}><span className='sr-only'>Actions</span></th>
          </tr></thead>
          <tbody>{relationships.map((rel) => <tr key={rel.name} className='border-b border-divider last:border-0'>
            <td className={cn(TD, 'font-mono text-xs text-foreground')}>{rel.from}</td>
            <td className={cn(TD, 'font-mono text-xs text-foreground')}>{rel.to}</td>
            <td className={cn(TD, 'font-mono text-xs text-foreground')}>{joinOn(rel)}</td>
            <td className={cn(TD, 'type-body text-foreground')}>{sentence(cardinality(rel.cardinality))}</td>
            <td className={cn(TD, 'pe-2 text-end')}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant='ghost' size='icon-sm' aria-label={`Actions for ${rel.name}`}><MoreHorizontal /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='end'>
                  <DropdownMenuItem onSelect={() => {
                    void navigator.clipboard?.writeText(joinOn(rel)).then(() => toast.success('Join copied'), () => toast.error('Could not copy'))
                  }}>Copy join</DropdownMenuItem>
                  <DropdownMenuItem onSelect={onEdit}>Edit in YAML</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </td>
          </tr>)}</tbody>
        </table>
      </div>
    </div>
  </div>
}
