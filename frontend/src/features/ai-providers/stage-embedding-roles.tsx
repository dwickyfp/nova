import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api } from '@/lib/api-client'

type Allowance = { roles: string[] }

export function StageEmbeddingRoles({ providerId }: { providerId: string }) {
  const client = useQueryClient()
  const [role, setRole] = useState('')
  const path = `/ai/providers/${encodeURIComponent(providerId)}/stage-embedding-roles`
  const queryKey = ['stage-embedding-roles', providerId]
  const grants = useQuery({ queryKey, queryFn: () => api.get<Allowance>(path) })
  const change = useMutation({
    mutationFn: (body: { role: string; allowed: boolean }) => api.put<Allowance>(path, body),
    onSuccess: (updated) => {
      client.setQueryData(queryKey, updated)
      setRole('')
    },
  })

  return <section className='space-y-2'>
    <Label htmlFor='stage-embedding-role'>Stage file embedding access</Label>
    <p className='type-caption text-muted-foreground'>These roles may send stage file text to this provider for indexing.</p>
    {grants.isLoading && <p role='status'>Loading roles…</p>}
    {grants.isError && <p role='alert'>Could not load allowed roles. <Button type='button' variant='ghost' onClick={() => grants.refetch()}>Retry</Button></p>}
    {grants.data?.roles.map(name => <div key={name} className='flex items-center justify-between'>
      <span className='type-mono'>{name}</span>
      <Button type='button' size='sm' variant='outline' disabled={change.isPending}
        aria-label={`Revoke access for ${name}`} onClick={() => change.mutate({ role: name, allowed: false })}>Revoke</Button>
    </div>)}
    <div className='flex items-center gap-2'>
      <Input id='stage-embedding-role' placeholder='Role name' value={role} maxLength={128} onChange={e => setRole(e.target.value)} />
      <Button type='button' variant='outline' disabled={!role.trim() || !grants.data || change.isPending}
        onClick={() => change.mutate({ role: role.trim(), allowed: true })}>Allow role</Button>
    </div>
    {change.error && <p role='alert' className='type-caption text-destructive'>{change.error.message}</p>}
  </section>
}
