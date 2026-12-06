import { useMemo, useState } from 'react'
import {
  Book,
  Boxes,
  ChartLine,
  DollarSign,
  Landmark,
  Search,
  Truck,
  Users,
  Workflow,
  type LucideIcon,
} from 'lucide-react'
import { IconTile, SegmentedFilter, Tag, type TileTone } from '@/features/intelligence/lake-kit'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

type Category = 'Finance' | 'Sales' | 'Operations'

export type AgentTemplate = {
  name: string
  description: string
  category: Category
  tone: TileTone
  icon: LucideIcon
  /** How the agent should answer; the person picks the data. */
  instructions: string
  questions: string[]
}

/** Frame 10b: templates set instructions and starter questions. You pick the data. */
const AGENT_TEMPLATES: AgentTemplate[] = [
  {
    name: 'Revenue analyst', description: 'Revenue, margin and growth by region and plan', category: 'Sales',
    tone: 'lake', icon: ChartLine,
    instructions: 'Answer questions about revenue, margin and orders by region and plan.\nAlways state the period you used. Round money to whole dollars.',
    questions: ['Which region grew fastest last quarter?', 'What is our net revenue this month vs plan?'],
  },
  {
    name: 'Month-end close', description: 'Explains variances against budget', category: 'Finance',
    tone: 'green', icon: Book,
    instructions: 'Explain month-end variances against budget, largest first.\nName the account and the period for every figure.',
    questions: ['Which accounts are furthest from budget this month?', 'Why is operating expense above plan?'],
  },
  {
    name: 'Stockout watch', description: 'Items that run out within two weeks', category: 'Operations',
    tone: 'amber', icon: Boxes,
    instructions: 'Find items that run out within two weeks at the current sales rate.\nSay which warehouse and the days of cover left.',
    questions: ['Which items run out in the next two weeks?', 'Which warehouses have the least cover?'],
  },
  {
    name: 'Account health', description: 'Accounts at risk and the reason', category: 'Sales',
    tone: 'teal', icon: Users,
    instructions: 'List accounts at risk and the signal behind each one.\nRank by revenue at risk.',
    questions: ['Which accounts are most at risk this month?', 'Why did usage drop for our top accounts?'],
  },
  {
    name: 'Spend control', description: 'Spend by cost centre and vendor', category: 'Finance',
    tone: 'rose', icon: DollarSign,
    instructions: 'Break spend down by cost centre and vendor.\nFlag spend above budget and say by how much.',
    questions: ['Which cost centres are over budget?', 'Who are our ten largest vendors this quarter?'],
  },
  {
    name: 'Pipeline review', description: 'Deals by stage, slipped and won', category: 'Sales',
    tone: 'lake', icon: Workflow,
    instructions: 'Review deals by stage. Call out deals that slipped and deals won this period.',
    questions: ['Which deals slipped this month?', 'How much pipeline is in late stages?'],
  },
  {
    name: 'Cash forecast', description: 'Cash in and out for the next 13 weeks', category: 'Finance',
    tone: 'green', icon: Landmark,
    instructions: 'Forecast cash in and out week by week for the next 13 weeks.\nState the assumptions you used.',
    questions: ['What is our cash position in eight weeks?', 'Which weeks have the largest outflows?'],
  },
  {
    name: 'Supplier lead times', description: 'Late suppliers and open orders', category: 'Operations',
    tone: 'amber', icon: Truck,
    instructions: 'Track supplier lead times and open purchase orders.\nName the supplier and how late each order is.',
    questions: ['Which suppliers are late this month?', 'Which open orders are past due?'],
  },
]

type Filter = 'all' | Category

export function AgentTemplatesDialog({
  open,
  onOpenChange,
  onUse,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onUse: (template: AgentTemplate) => void
}) {
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [chosen, setChosen] = useState(AGENT_TEMPLATES[0].name)
  const count = (category: Category) => AGENT_TEMPLATES.filter((t) => t.category === category).length
  const shown = useMemo(() => {
    const term = search.trim().toLowerCase()
    return AGENT_TEMPLATES.filter(
      (t) =>
        (filter === 'all' || t.category === filter) &&
        (!term || t.name.toLowerCase().includes(term) || t.description.toLowerCase().includes(term))
    )
  }, [search, filter])
  const selected = AGENT_TEMPLATES.find((t) => t.name === chosen)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:top-20 sm:max-w-[760px]'>
        <DialogHeader>
          <DialogTitle>Start from a template</DialogTitle>
          <DialogDescription>
            Templates set instructions, starter questions and tools. You pick the data.
          </DialogDescription>
        </DialogHeader>
        <div className='mt-1 flex flex-wrap items-center gap-2'>
          <div className='relative w-[260px] max-w-full'>
            <Search
              aria-hidden='true'
              className='pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground'
            />
            <Input
              aria-label='Search templates'
              placeholder='Search templates'
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className='h-[26px] ps-7'
            />
          </div>
          <SegmentedFilter
            label='Template category'
            value={filter}
            onChange={setFilter}
            items={[
              { value: 'all', label: 'All', count: AGENT_TEMPLATES.length },
              { value: 'Finance', label: 'Finance', count: count('Finance') },
              { value: 'Sales', label: 'Sales', count: count('Sales') },
              { value: 'Operations', label: 'Operations', count: count('Operations') },
            ]}
          />
        </div>
        <div
          role='radiogroup'
          aria-label='Templates'
          className='grid max-h-[234px] grid-cols-1 gap-2.5 overflow-y-auto sm:grid-cols-[repeat(3,230px)]'
        >
          {shown.map((t) => {
            const on = t.name === chosen
            return (
              <button
                key={t.name}
                type='button'
                role='radio'
                aria-checked={on}
                onClick={() => setChosen(t.name)}
                onDoubleClick={() => onUse(t)}
                className={cn(
                  'flex h-[112px] flex-col gap-2 rounded-xl border px-3.5 py-3 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  on ? 'border-[1.5px] border-lake bg-selected' : 'border-border bg-surface hover:bg-subtle'
                )}
              >
                <span className='flex items-center gap-2'>
                  <IconTile icon={t.icon} tone={t.tone} />
                  <span className='flex-1' />
                  <Tag>{t.category}</Tag>
                </span>
                <span className='type-body-medium text-foreground'>{t.name}</span>
                <span className='type-caption text-muted-foreground'>{t.description}</span>
              </button>
            )
          })}
        </div>
        <DialogFooter>
          <Button type='button' variant='ghost' onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type='button' disabled={!selected} onClick={() => selected && onUse(selected)}>
            Use template
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
