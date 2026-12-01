import { useNavigate, useRouter } from '@tanstack/react-router'
import { ShieldX } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ErrorScreen } from './error-screen'

export function ForbiddenError() {
  const navigate = useNavigate()
  const { history } = useRouter()
  return (
    <ErrorScreen
      icon={ShieldX}
      title='You do not have access to this page'
      description='Your active role cannot open it. Switch to another role, or ask an administrator for access.'
      actions={
        <>
          <Button variant='ghost' onClick={() => history.go(-1)}>
            Go back
          </Button>
          <Button variant='secondary' onClick={() => navigate({ to: '/' })}>
            Go to Home
          </Button>
        </>
      }
    />
  )
}
