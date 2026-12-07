import { useNavigate, useRouter } from '@tanstack/react-router'
import { CircleX } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ErrorScreen } from './error-screen'

type GeneralErrorProps = React.HTMLAttributes<HTMLDivElement> & {
  /** Hides the actions, for places that only report the failure. */
  minimal?: boolean
}

export function GeneralError({ className, minimal = false }: GeneralErrorProps) {
  const navigate = useNavigate()
  const { history } = useRouter()
  return (
    <ErrorScreen
      className={className}
      icon={CircleX}
      tone='danger'
      title='Something went wrong'
      description='This page stopped working. Go back and try again, or start from Home.'
      actions={
        minimal ? undefined : (
          <>
            <Button variant='ghost' onClick={() => history.go(-1)}>
              Go back
            </Button>
            <Button variant='secondary' onClick={() => navigate({ to: '/' })}>
              Go to Home
            </Button>
          </>
        )
      }
    />
  )
}
