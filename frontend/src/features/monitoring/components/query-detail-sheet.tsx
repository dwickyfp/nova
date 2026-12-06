import type { ReactNode } from 'react'
import { Copy, SquareTerminal } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetFooter } from '@/components/ui/sheet'
import { Callout, IconTile, SectionHeading, type Tone } from './lake-kit'
import {
  DrawerTitleRow,
  PropertyList,
  SqlBox,
  type Property,
} from './lake-overlays'

/**
 * Query detail drawer (frame 51d): a tile, "Status · duration" over the query
 * ID, the properties the API returns, any error, the full SQL and a footer
 * with Copy SQL and the view's own actions (Stop query on Running now).
 */
export function QueryDetailSheet({
  open,
  onOpenChange,
  queryId,
  eyebrow,
  tone = 'slate',
  properties,
  sql,
  error,
  actions,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  queryId: string
  eyebrow: ReactNode
  tone?: Tone
  properties: Property[]
  sql: string | null
  error?: string | null
  actions?: ReactNode
}) {
  const copySql = () => {
    if (!sql) return
    void navigator.clipboard
      ?.writeText(sql)
      .then(() => toast.success('SQL copied'))
      .catch(() => toast.error('Could not copy the SQL'))
  }
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className='sm:max-w-[460px]'>
        <DrawerTitleRow
          tile={<IconTile icon={SquareTerminal} tone={tone} />}
          eyebrow={eyebrow}
          title={`Query ${queryId}`}
        />
        <div className='flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-4'>
          {error ? (
            <Callout tone='danger' title='The query failed'>
              <span className='type-mono break-all'>{error}</span>
            </Callout>
          ) : null}
          <PropertyList items={properties} keyWidth={100} />
          <div className='h-px shrink-0 bg-divider' />
          <SectionHeading title='SQL' />
          {sql ? (
            <SqlBox sql={sql} />
          ) : (
            <p className='type-body text-muted-foreground'>No SQL text was recorded.</p>
          )}
        </div>
        <SheetFooter>
          <Button variant='outline' onClick={copySql} disabled={!sql}>
            <Copy />
            Copy SQL
          </Button>
          {actions}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
