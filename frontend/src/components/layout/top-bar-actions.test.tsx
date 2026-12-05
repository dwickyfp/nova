import { createPortal } from 'react-dom'
import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import { setTopBarActionsTarget, useTopBarActionsTarget } from './top-bar-actions'

function Page() {
  const target = useTopBarActionsTarget()
  return target ? createPortal(<button type='button'>Files</button>, target) : <p>No slot</p>
}

describe('top bar actions slot', () => {
  it('lets a page render its own action into the top bar once the bar mounts', async () => {
    const screen = await render(
      <>
        <header aria-label='Top bar'>
          <div ref={setTopBarActionsTarget} className='contents' />
        </header>
        <Page />
      </>
    )
    await expect.element(screen.getByRole('banner').getByRole('button', { name: 'Files' })).toBeVisible()
    screen.unmount()
    setTopBarActionsTarget(null)
  })
})
