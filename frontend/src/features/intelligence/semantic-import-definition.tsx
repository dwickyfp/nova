import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Textarea } from '@/components/ui/textarea'
import { metadataApi, splitDatabase } from '@/features/agents/metadata-api'
import { semanticViewsApi } from './semantic-views-api'

/**
 * Import an existing Ossie YAML or JSON definition as a draft view. It lives
 * beside the builder; the Semantic Views list (frame 14) only lists views.
 */
export function SemanticImportDefinition() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [database, setDatabase] = useState('')
  const [definition, setDefinition] = useState('')
  const databases = useQuery({
    queryKey: ['intelligence', 'databases', 'import'],
    queryFn: () => metadataApi.listDatabases(true),
  })
  const create = useMutation({
    mutationFn: () => {
      const { catalog, database: schema } = splitDatabase(database)
      return semanticViewsApi.create({ name: name.trim(), database: catalog, schema_name: schema, definition })
    },
    onSuccess: (view) => {
      toast.success(`"${view.name}" saved as a draft. Check it, then make it live.`)
      void queryClient.invalidateQueries({ queryKey: ['intelligence', 'semantic'] })
      void navigate(view.id
        ? { to: '/semantic-views/$viewId', params: { viewId: view.id } }
        : { to: '/semantic-views' })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  return (
    <details className='rounded-xl border bg-surface px-4 py-3.5'>
      <summary className='cursor-pointer type-title-section'>Import a definition (advanced)</summary>
      <p className='mt-1 mb-3 type-caption text-muted-foreground'>
        If you already have an Ossie YAML or JSON definition, paste it here. It is saved as a draft for you to check.
      </p>
      <div className='grid gap-3 md:grid-cols-2'>
        <label className='flex flex-col gap-1.5'>
          <span className='type-caption text-ink-secondary'>View name</span>
          <Input value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <div className='flex flex-col gap-1.5'>
          <span className='type-caption text-ink-secondary'>Database</span>
          <SearchableSelect label='Semantic View database' options={databases.data ?? []}
            value={database} onChange={setDatabase} allowEmpty={false} emptyLabel='Choose database'
            className='h-7 w-full justify-start' />
        </div>
        <label className='flex flex-col gap-1.5 md:col-span-2'>
          <span className='type-caption text-ink-secondary'>Ossie definition (YAML or JSON)</span>
          <Textarea rows={9} value={definition} onChange={(event) => setDefinition(event.target.value)} />
        </label>
        {/* Secondary: the page header's Create draft stays the one primary button. */}
        <Button variant='outline' className='justify-self-start' disabled={create.isPending || !name.trim() || !database || !definition}
          onClick={() => create.mutate()}>Import as draft</Button>
      </div>
    </details>
  )
}
