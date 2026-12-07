import { Wrench } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ErrorScreen } from './error-screen'

export function MaintenanceError() {
  return (
    <ErrorScreen
      icon={Wrench}
      title='LakeSpace is under maintenance'
      description='It is not available at the moment. Try again in a few minutes.'
      actions={
        <Button variant='secondary' onClick={() => window.location.reload()}>
          Try again
        </Button>
      }
    />
  )
}
