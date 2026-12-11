import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useAuthStore } from '@/stores/auth-store'
import { AlertCircle, Ellipsis, FolderOpen, HardDrive, Plus, Trash2 } from 'lucide-react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadingLines } from '@/components/ui/loading-overlay'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { StageBrowser } from './stage-browser'
import { formatModified } from './stage-format'
import { TableFooterBar } from './stage-ui'
import {
  createStage,
  deleteStage,
  fetchStages,
  type Stage,
  type StageCreatePayload,
} from './api'

const PAGE_SIZE = 50

const emptyForm: StageCreatePayload = {
  name: '',
  database_name: '',
  schema_name: '',
  storage_connection: '',
  base_prefix: '',
}

export function StagesPage() {
  const securityEpoch = useAuthStore((state) => state.securityEpoch)
  const canChoosePrefix = useAuthStore((state) => state.auth.user?.activeRole === 'ACCOUNTADMIN')
  return (
    <StageManager
      key={securityEpoch}
      securityEpoch={securityEpoch}
      canChoosePrefix={canChoosePrefix}
    />
  )
}

function StageManager({ securityEpoch, canChoosePrefix }: {
  securityEpoch: number
  canChoosePrefix: boolean
}) {
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState<Stage | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [form, setForm] = useState<StageCreatePayload>({ ...emptyForm })
  const [dropTarget, setDropTarget] = useState<Stage | null>(null)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(PAGE_SIZE)

  const stagesQuery = useQuery({
    queryKey: ['stages', securityEpoch],
    queryFn: fetchStages,
  })

  useEffect(() => {
    if (stagesQuery.error) {
      toast.error('Failed to load stages', {
        description: stagesQuery.error.message,
      })
    }
  }, [stagesQuery.error])

  const createMutation = useMutation({
    mutationFn: createStage,
    onSuccess: (stage) => {
      toast.success(`Stage "${stage.name}" created`, {
        description: `Scope: ${stage.database_name}.${stage.schema_name}`,
      })
      setCreateOpen(false)
      setForm({ ...emptyForm })
      queryClient.invalidateQueries({ queryKey: ['stages'] })
    },
    onError: (err: Error) => toast.error('Could not create stage', { description: err.message }),
  })

  const dropMutation = useMutation({
    mutationFn: (id: string) => deleteStage(id),
    onSuccess: () => {
      toast.success('Stage deleted')
      setDropTarget(null)
      setSelected(null)
      queryClient.invalidateQueries({ queryKey: ['stages'] })
    },
    onError: (err: Error) => toast.error('Could not delete stage', { description: err.message }),
  })

  const openCreate = () => {
    setForm({ ...emptyForm })
    setCreateOpen(true)
  }

  const stages = stagesQuery.data?.stages ?? []
  const total = stages.length
  const pageStart = (page - 1) * pageSize
  const pageItems = stages.slice(pageStart, pageStart + pageSize)

  const createDisabled =
    !form.name.trim() || !form.database_name.trim() || !form.schema_name.trim() || !form.storage_connection.trim()

  const dialogs = (
    <>
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className='sm:max-w-[500px]'>
          <DialogHeader>
            <DialogTitle>Create stage</DialogTitle>
            <DialogDescription>
              A named place for files that queries read with FROM @name.
            </DialogDescription>
          </DialogHeader>
          <div className='grid gap-3.5'>
            <div className='grid gap-1.5'>
              <Label htmlFor='stage-name'>Name</Label>
              <Input
                id='stage-name'
                maxLength={128}
                className='type-mono'
                value={form.name}
                onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
                placeholder='finance_stage'
                autoComplete='off'
              />
              <p className='type-caption text-muted-foreground'>
                Queries read it as{' '}
                <code className='type-mono'>@{form.name || 'finance_stage'}.file.csv</code>
              </p>
            </div>
            <div className='grid gap-3 sm:grid-cols-2'>
              <div className='grid gap-1.5'>
                <Label htmlFor='stage-database'>Database</Label>
                <Input
                  id='stage-database'
                  maxLength={128}
                  value={form.database_name}
                  onChange={(event) =>
                    setForm((prev) => ({ ...prev, database_name: event.target.value }))
                  }
                  placeholder='sales_db'
                  autoComplete='off'
                />
              </div>
              <div className='grid gap-1.5'>
                <Label htmlFor='stage-schema'>Schema</Label>
                <Input
                  id='stage-schema'
                  maxLength={128}
                  value={form.schema_name}
                  onChange={(event) =>
                    setForm((prev) => ({ ...prev, schema_name: event.target.value }))
                  }
                  placeholder='bronze'
                  autoComplete='off'
                />
              </div>
            </div>
            <div className='grid gap-1.5'>
              <Label htmlFor='stage-connection'>Storage connection</Label>
              <Input
                id='stage-connection'
                maxLength={128}
                value={form.storage_connection}
                onChange={(event) =>
                  setForm((prev) => ({ ...prev, storage_connection: event.target.value }))
                }
                placeholder='production'
                autoComplete='off'
              />
              <p className='type-caption text-muted-foreground'>
                A configured connection name. LakeSpace creates a separate folder for each new
                stage.
              </p>
            </div>
            {canChoosePrefix && (
              <div className='grid gap-1.5'>
                <Label htmlFor='stage-prefix'>
                  Base prefix <span className='text-muted-foreground'>(optional)</span>
                </Label>
                <Input
                  id='stage-prefix'
                  maxLength={512}
                  aria-describedby='stage-prefix-help'
                  value={form.base_prefix ?? ''}
                  onChange={(event) =>
                    setForm((prev) => ({ ...prev, base_prefix: event.target.value }))
                  }
                  placeholder='datalake/bronze/stage1'
                  autoComplete='off'
                />
                <p id='stage-prefix-help' className='type-caption text-muted-foreground'>
                  ACCOUNTADMIN can register an existing folder. Leave this empty for a new folder.
                </p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant='ghost' onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={createDisabled || createMutation.isPending}
              onClick={() => createMutation.mutate(form)}
            >
              {createMutation.isPending ? 'Creating…' : 'Create stage'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(dropTarget)}
        onOpenChange={(open) => {
          if (!open) setDropTarget(null)
        }}
        title={`Delete @${dropTarget?.name ?? ''}?`}
        desc={
          <span>
            This removes the stage registration, so queries that read from @
            {dropTarget?.name ?? ''} stop working. Files already stored under the stage folder
            are not deleted.
          </span>
        }
        destructive
        confirmText='Delete stage'
        isLoading={dropMutation.isPending}
        handleConfirm={() => {
          if (dropTarget) dropMutation.mutate(dropTarget.id)
        }}
      />
    </>
  )

  if (selected) {
    return (
      <>
        <StageBrowser
          stage={selected}
          onBack={() => setSelected(null)}
          onDelete={() => setDropTarget(selected)}
        />
        {dialogs}
      </>
    )
  }

  return (
    <>
      <Header>
        <PageHeader
          className='flex-1'
          title='Stages'
          description='Named folders in object storage. Upload files and query them with @stage references.'
          actions={
            <Button onClick={openCreate}>
              <Plus />
              Create stage
            </Button>
          }
        />
      </Header>
      <Main fixed fluid className='min-h-0'>
        {stagesQuery.isLoading ? (
          <LoadingLines rows={5} />
        ) : stagesQuery.isError ? (
          <EmptyState
            variant='error'
            icon={AlertCircle}
            title='Could not load stages'
            description='The stage service did not respond. Check the connection and retry.'
            action={
              <Button variant='outline' size='sm' onClick={() => void stagesQuery.refetch()}>
                Retry
              </Button>
            }
          />
        ) : stages.length === 0 ? (
          <EmptyState
            icon={HardDrive}
            title='No stages yet'
            description='A stage is a named folder bound to a database and schema. Create one to upload and query files.'
            action={
              <Button variant='outline' size='sm' onClick={openCreate}>
                <Plus />
                Create stage
              </Button>
            }
          />
        ) : (
          <div className='flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-surface'>
            <div className='min-h-0 overflow-auto'>
              <table className='w-full min-w-[640px]'>
                <thead>
                  <tr>
                    <Th>Stage</Th>
                    <Th>Database</Th>
                    <Th>Storage connection</Th>
                    <Th className='w-[120px]'>Created</Th>
                    <Th className='w-11'>
                      <span className='sr-only'>Actions</span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {pageItems.map((stage) => (
                    <tr
                      key={stage.id}
                      className='h-[34px] cursor-pointer border-b border-divider transition-colors last:border-0 hover:bg-subtle'
                      onClick={() => setSelected(stage)}
                    >
                      <td className='px-2.5'>
                        <button
                          type='button'
                          className='flex min-w-0 items-center gap-2 rounded-xs text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                          onClick={(event) => {
                            event.stopPropagation()
                            setSelected(stage)
                          }}
                        >
                          <HardDrive aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                          <span className='truncate type-body-medium text-foreground'>@{stage.name}</span>
                        </button>
                      </td>
                      <td className='px-2.5 type-mono text-ink-secondary'>
                        {stage.database_name}.{stage.schema_name}
                      </td>
                      <td className='px-2.5 type-body text-foreground'>{stage.storage_connection}</td>
                      <td className='px-2.5 type-body whitespace-nowrap text-foreground'>
                        {formatModified(stage.created_at)}
                      </td>
                      <td className='px-2.5 text-right'>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant='ghost'
                              size='icon-sm'
                              aria-label={`Actions for @${stage.name}`}
                              onClick={(event) => event.stopPropagation()}
                            >
                              <Ellipsis />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end' onClick={(event) => event.stopPropagation()}>
                            <DropdownMenuItem onClick={() => setSelected(stage)}>
                              <FolderOpen />
                              Browse files
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem variant='destructive' onClick={() => setDropTarget(stage)}>
                              <Trash2 />
                              Delete stage…
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <TableFooterBar
              page={page}
              pageSize={pageSize}
              total={total}
              onPageChange={setPage}
              onPageSizeChange={(value) => {
                setPageSize(value)
                setPage(1)
              }}
            />
          </div>
        )}
      </Main>
      {dialogs}
    </>
  )
}

function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <th
      scope='col'
      className={cn(
        'h-[30px] border-b border-border px-2.5 text-left type-caption font-normal text-muted-foreground',
        className
      )}
    >
      {children}
    </th>
  )
}
