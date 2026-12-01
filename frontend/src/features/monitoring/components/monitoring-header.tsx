import type { ReactNode } from 'react'
import { PageTitle } from './lake-kit'

/**
 * A monitoring view's header. Inside the Queries tabs the tab already names
 * the view and the page header carries the description, so an embedded view
 * shows only its actions, right-aligned above its toolbar.
 */
export function MonitoringHeader({
  embedded = false,
  title,
  description,
  actions,
}: {
  embedded?: boolean
  title: string
  description: string
  actions?: ReactNode
}) {
  if (embedded) {
    return actions ? (
      <div className='flex flex-wrap items-center justify-end gap-2'>{actions}</div>
    ) : null
  }
  return (
    <div className='flex items-center gap-2.5'>
      <PageTitle title={title} description={description} actions={actions} />
    </div>
  )
}
