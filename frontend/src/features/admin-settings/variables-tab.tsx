import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { AlertCircle, MoreHorizontal, Pencil, RotateCcw, SearchX, SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog'
import { RadioGroup } from '@/components/ui/radio-group'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { StatusBadge } from '@/components/ui/status-badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  Callout,
  IconTile,
  LakeEmpty,
  Segmented,
  SkeletonRows,
  TableCard,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
} from '@/features/monitoring/components/lake-kit'
import { DialogTitleRow, OptionCard } from '@/features/monitoring/components/lake-overlays'
import {
  isVariableChanged,
  setVariable,
  variablesQueryOptions,
  type VariableItem,
  type VariableScope,
} from './api'

export function VariablesTab({ scope }: { scope: VariableScope }) {
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [view, setView] = useState<'all' | 'changed'>('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [editing, setEditing] = useState<VariableItem | null>(null)
  const [draftValue, setDraftValue] = useState('')
  const [applyTo, setApplyTo] = useState<VariableScope>(scope)

  const variablesQuery = useQuery(variablesQueryOptions(scope))
  // The Session tab sets each value beside the global one it overrides (61a).
  const globalQuery = useQuery({
    ...variablesQueryOptions('global'),
    enabled: scope === 'session',
  })
  const globalValues = useMemo(
    () =>
      new Map(
        (globalQuery.data?.variables ?? []).map((variable) => [variable.name, variable.value])
      ),
    [globalQuery.data]
  )
  const isSession = scope === 'session'
  // Why the engine reports no account values, when it cannot; nothing can
  // then be saved for everyone either.
  const accountNote = isSession ? globalQuery.data?.note : variablesQuery.data?.note
  const accountOpen = !accountNote

  useEffect(() => {
    if (variablesQuery.error) {
      toast.error('Failed to load variables', {
        description: variablesQuery.error.message,
      })
    }
  }, [variablesQuery.error])

  // Search and pages work on the loaded list, so they answer at once.
  const term = search.trim().toLowerCase()
  const matching = useMemo(
    () =>
      (variablesQuery.data?.variables ?? []).filter((variable) =>
        variable.name.toLowerCase().includes(term)
      ),
    [variablesQuery.data, term]
  )
  const changedMatching = useMemo(() => matching.filter(isVariableChanged), [matching])
  const shown = view === 'changed' ? changedMatching : matching
  const total = shown.length
  const items = shown.slice((page - 1) * pageSize, page * pageSize)

  const updateMutation = useMutation({
    mutationFn: ({ variable, reset }: { variable: VariableItem; reset: boolean }) => {
      const value = draftValue.trim()
      return setVariable(
        reset || value === ''
          ? { scope: applyTo, name: variable.name, reset: true }
          : { scope: applyTo, name: variable.name, value }
      )
    },
    onSuccess: (updated) => {
      toast.success(updated.message)
      setEditing(null)
      void queryClient.invalidateQueries({ queryKey: ['variables'] })
    },
    onError: (err: Error) =>
      toast.error('Could not set variable', { description: err.message }),
  })

  const clearFilters = () => {
    setSearch('')
    setView('all')
    setPage(1)
  }

  return (
    <div className='flex flex-col gap-4'>
      {isSession ? (
        <Callout tone='info'>
          Session values are what your queries start with.{' '}
          {accountOpen
            ? 'A value set here does not carry over to your later queries; use Global for a lasting change.'
            : 'A value set here does not carry over to your later queries.'}
        </Callout>
      ) : null}
      <Toolbar>
        <ToolbarSearch
          value={search}
          onChange={(value) => {
            setSearch(value)
            setPage(1)
          }}
          placeholder='Search variables'
          className='sm:w-[300px]'
        />
        <Segmented
          label='Show variables'
          items={[
            { value: 'all', label: 'All', count: matching.length },
            { value: 'changed', label: 'Changed', count: changedMatching.length },
          ]}
          value={view}
          onChange={(value) => {
            setView(value)
            setPage(1)
          }}
        />
      </Toolbar>

      <TableCard>
        {variablesQuery.isLoading ? (
          <SkeletonRows rows={6} label='Loading variables' />
        ) : variablesQuery.isError ? (
          <LakeEmpty
            icon={AlertCircle}
            title='Could not load variables'
            description={variablesQuery.error?.message || 'The variables could not be read. Check the connection and retry.'}
            action={
              <Button variant='outline' onClick={() => void variablesQuery.refetch()}>
                Retry
              </Button>
            }
          />
        ) : items.length === 0 && !term && view === 'all' && variablesQuery.data?.note ? (
          <LakeEmpty
            icon={SlidersHorizontal}
            title={`No ${scope} values to show`}
            description={variablesQuery.data.note}
          />
        ) : items.length === 0 ? (
          <LakeEmpty
            icon={SearchX}
            title={
              term || view === 'changed'
                ? 'No variables match'
                : `No ${scope} variables reported`
            }
            description={
              term || view === 'changed'
                ? 'Clear the filters to list every variable in this scope.'
                : 'The engine returned an empty list for this scope.'
            }
            action={
              term || view === 'changed' ? (
                <Button variant='outline' onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className='ps-2.5'>Variable</TableHead>
                  <TableHead className='w-[19%]'>{isSession ? 'This session' : 'Value'}</TableHead>
                  <TableHead className='hidden w-[19%] sm:table-cell'>
                    {isSession ? 'Global' : 'Default'}
                  </TableHead>
                  <TableHead className='hidden w-[120px] md:table-cell'>
                    <span className='sr-only'>State</span>
                  </TableHead>
                  <TableHead className='w-[56px] pe-2.5'>
                    <span className='sr-only'>Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((variable) => {
                  const changed = isVariableChanged(variable)
                  const globalValue = isSession ? globalValues.get(variable.name) : undefined
                  const sessionOnly = globalValue !== undefined && globalValue !== variable.value
                  return (
                    <TableRow key={variable.name}>
                      <TableCell className='max-w-0 ps-2.5'>
                        <span className='block truncate type-mono text-ink-secondary'>{variable.name}</span>
                      </TableCell>
                      <TableCell className='max-w-0'>
                        <span className='block truncate type-mono text-ink-secondary' title={variable.value}>
                          {variable.value || '—'}
                        </span>
                      </TableCell>
                      <TableCell className='hidden max-w-0 sm:table-cell'>
                        <span className='block truncate type-mono text-muted-foreground'>
                          {isSession ? (globalValue ?? '—') : (variable.default ?? '—')}
                        </span>
                      </TableCell>
                      <TableCell className='hidden md:table-cell'>
                        {sessionOnly ? (
                          <StatusBadge tone='info'>Session only</StatusBadge>
                        ) : changed ? (
                          <StatusBadge tone='warning'>Changed</StatusBadge>
                        ) : null}
                      </TableCell>
                      <TableCell className='pe-2.5 text-right'>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant='ghost'
                              size='icon-sm'
                              aria-label={`Actions for ${variable.name}`}
                            >
                              <MoreHorizontal />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end' className='rounded-lg'>
                            <DropdownMenuItem
                              onClick={() => {
                                setDraftValue(variable.value)
                                setApplyTo(scope)
                                setEditing(variable)
                              }}
                            >
                              <Pencil />
                              Edit value
                            </DropdownMenuItem>
                            {changed ? (
                              <DropdownMenuItem
                                onClick={() => {
                                  setDraftValue('')
                                  setApplyTo(scope)
                                  setEditing(variable)
                                }}
                              >
                                <RotateCcw />
                                Reset to default
                              </DropdownMenuItem>
                            ) : null}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <TableFooterBar
              page={page}
              pageSize={pageSize}
              total={total}
              onPageChange={setPage}
              onPageSizeChange={(value) => {
                setPageSize(value)
                setPage(1)
              }}
              pageSizes={[25, 50, 100]}
            />
          </>
        )}
      </TableCard>

      {isSession || !accountOpen ? null : (
        <p className='type-caption text-muted-foreground'>
          Global values affect every session on this engine.
        </p>
      )}

      <Dialog
        open={Boolean(editing)}
        onOpenChange={(open) => {
          if (!open) setEditing(null)
        }}
      >
        <DialogContent placement='top' className='top-[150px]'>
          <DialogTitleRow
            tile={<IconTile icon={SlidersHorizontal} tone='slate' />}
            title={`Edit ${editing?.name ?? ''}`}
            description={
              editing?.default != null
                ? `Default ${editing.default}. Leave the value empty to reset it.`
                : 'Leave the value empty to reset it to the engine default.'
            }
          />
          <div className='flex flex-col gap-3.5'>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='variable-value'>Value</Label>
              <Input
                id='variable-value'
                value={draftValue}
                onChange={(event) => setDraftValue(event.target.value)}
                autoComplete='off'
                className='type-mono'
              />
            </div>
            {accountOpen ? (
              <div className='flex flex-col gap-1.5'>
                <span id='variable-apply-to' className='type-caption text-ink-secondary'>
                  Apply to
                </span>
                <RadioGroup
                  aria-labelledby='variable-apply-to'
                  value={applyTo}
                  onValueChange={(value) => setApplyTo(value as VariableScope)}
                  className='gap-2'
                >
                  <OptionCard
                    value='session'
                    selected={applyTo === 'session'}
                    title='My session'
                    description='One connection only. Your later queries do not keep it.'
                  />
                  <OptionCard
                    value='global'
                    selected={applyTo === 'global'}
                    title='Everyone'
                    description='New sessions for every user. Open sessions keep their value.'
                  />
                </RadioGroup>
              </div>
            ) : null}
            {applyTo === 'global' ? (
              <Callout tone='warning'>
                This changes the engine for every new session. The change is recorded in
                Audit as you.
              </Callout>
            ) : null}
          </div>
          <DialogFooter>
            {editing && isVariableChanged(editing) ? (
              <Button
                variant='ghost'
                className='sm:me-auto'
                disabled={updateMutation.isPending}
                onClick={() => {
                  if (editing) updateMutation.mutate({ variable: editing, reset: true })
                }}
              >
                <RotateCcw />
                Reset to default
              </Button>
            ) : null}
            <Button variant='ghost' onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button
              disabled={updateMutation.isPending}
              onClick={() => {
                if (editing) updateMutation.mutate({ variable: editing, reset: false })
              }}
            >
              {updateMutation.isPending
                ? 'Saving…'
                : applyTo === 'global'
                  ? 'Save for everyone'
                  : 'Save for my session'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
