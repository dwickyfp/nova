import { useNavigate, useRouter } from '@tanstack/react-router'
import { FileQuestion } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ErrorScreen } from './error-screen'

export function NotFoundError() {
  const navigate = useNavigate()
  const { history } = useRouter()
  return (
    <ErrorScreen
      icon={FileQuestion}
      title='Page not found'
      description='This page does not exist or was moved. Check the address, or go back to where you were.'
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
