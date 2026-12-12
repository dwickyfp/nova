import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Laptop, SquareTerminal } from 'lucide-react'
import { api, errorDetail } from '@/lib/api-client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { StatusBadge } from '@/components/ui/status-badge'
import { useAuthStore } from '@/stores/auth-store'

type SignIn = { reference: string; current: boolean; device: string; active_role: string; signed_in_at: string }

export function SignedInSessions() {
  const username = useAuthStore(state => state.auth.user?.username)
  const query = useQuery({
    queryKey: ['profile-sessions', username],
    queryFn: () => api.get<{ sessions: SignIn[] }>('/auth/profile/sessions'),
    staleTime: 0,
  })
  const [targets, setTargets] = useState<SignIn[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const sessions = query.data?.sessions ?? []
  const others = sessions.filter(row => !row.current)
  function review(rows: SignIn[]) {
    setError('')
    setTargets(rows)
  }
  async function revoke() {
    setSaving(true)
    try {
      await api.post('/auth/profile/sessions/revoke', { references: targets.map(row => row.reference) })
      setTargets([])
      await query.refetch()
    } catch (failure) {
      setError(errorDetail(failure, 'Could not sign out the selected sessions.'))
      await query.refetch()
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className='w-full max-w-[640px] rounded-xl border border-border bg-surface px-5 py-4'>
      <div className='mb-2 flex flex-wrap items-center gap-3'>
        <div className='min-w-0 flex-1'>
          <h2 className='type-title-section'>Signed-in sessions</h2>
          <p className='type-caption text-muted-foreground'>Signing out ends the Console session and clears its saved password.</p>
        </div>
        <Button variant='outline' size='sm' disabled={!others.length} onClick={() => review(others)}>Sign out of other sessions</Button>
      </div>
      {query.isError && <Button variant='ghost' size='sm' onClick={() => void query.refetch()}>Retry loading sessions</Button>}
      {sessions.map(row => (
        <div key={row.reference} className='flex items-center gap-2.5 border-t border-divider py-2 max-sm:min-h-11'>
          <Laptop className='size-4 text-muted-foreground' />
          <div className='min-w-0 flex-1'>
            <p className='type-body-medium'>{row.device}</p>
            <p className='type-caption text-muted-foreground'>
              {row.signed_in_at && <>Signed in {new Date(row.signed_in_at).toLocaleString()} · </>}Role {row.active_role}
            </p>
          </div>
          {row.current ? <StatusBadge tone='success'>This device</StatusBadge> :
            <Button variant='ghost' size='sm' onClick={() => review([row])}>Sign out</Button>}
        </div>
      ))}
      <div className='flex items-center gap-2.5 border-t border-divider py-2 max-sm:min-h-11'>
        <SquareTerminal className='size-4 text-muted-foreground' />
        <div><p className='type-body-medium'>Direct SQL clients · DBeaver</p>
          <p className='type-caption text-muted-foreground'>Close direct SQL connections in the SQL client.</p></div>
      </div>
      <Dialog open={targets.length > 0} onOpenChange={open => { if (!open && !saving) setTargets([]) }}>
        <DialogContent placement='top' className='top-[200px] sm:max-w-[440px]'>
          <DialogHeader>
            <DialogTitle>Sign out of {targets.length} other {targets.length === 1 ? 'session' : 'sessions'}?</DialogTitle>
            <DialogDescription>{targets.map(row => row.device).join(', ')} will be signed out.</DialogDescription>
          </DialogHeader>
          <p className='type-body'>Queries running from those Console sessions are stopped. You stay signed in here.</p>
          {error && <p role='alert'>{error}</p>}
          <DialogFooter><Button variant='ghost' disabled={saving} onClick={() => setTargets([])}>Cancel</Button>
            <Button disabled={saving} onClick={() => void revoke()}>Sign out others</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
