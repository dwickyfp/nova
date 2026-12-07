import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import '@/styles/index.css'
import { LoadErrorCard } from './load-error-card'

describe('LoadErrorCard (frame 83)', () => {
  it('announces the failure, says what is safe and retries', async () => {
    const retry = vi.fn()
    const screen = await render(
      <LoadErrorCard title='Agents could not load' onRetry={retry} healthLink={false}>
        The service did not answer within 10 seconds. Your agents are safe.
      </LoadErrorCard>
    )
    const card = screen.getByRole('alert')
    await expect.element(card).toHaveTextContent('Agents could not load')
    await screen.getByRole('button', { name: 'Try again' }).click()
    expect(retry).toHaveBeenCalledOnce()

    const style = getComputedStyle(card.element())
    expect(style.paddingTop).toBe('14px')
    expect(style.paddingLeft).toBe('16px')
    expect(style.borderRadius).toBe('12px')
    expect(style.borderTopWidth).toBe('0px')
  })

  it('disables Try again while it retries', async () => {
    const screen = await render(
      <LoadErrorCard title='Agents could not load' onRetry={() => {}} retrying healthLink={false}>
        Try again in a moment.
      </LoadErrorCard>
    )
    await expect.element(screen.getByRole('button', { name: 'Try again' })).toBeDisabled()
  })
})
