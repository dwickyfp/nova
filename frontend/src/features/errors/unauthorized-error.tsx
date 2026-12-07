import { useNavigate, useRouter } from '@tanstack/react-router'
import { LockKeyhole } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ErrorScreen } from './error-screen'

export function UnauthorisedError() {
  const navigate = useNavigate()
  const { history } = useRouter()
  return (
    <ErrorScreen
      icon={LockKeyhole}
      title='Sign in to continue'
      description='Your session has ended or you are not signed in. Sign in with your LakeSpace username and password.'
      actions={
        <>
          <Button variant='ghost' onClick={() => history.go(-1)}>
            Go back
          </Button>
          <Button variant='secondary' onClick={() => navigate({ to: '/sign-in' })}>
            Sign in
          </Button>
        </>
      }
    />
  )
}
