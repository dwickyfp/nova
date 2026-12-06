import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import '@/styles/index.css'
import { PhoneAppBar, PhoneLargeTitle, useOwnPhoneHeader, usePhoneHeaderOwned } from './phone-header'

function Owner() {
  useOwnPhoneHeader()
  return null
}
function Probe() {
  return <span>{usePhoneHeaderOwned() ? 'owned' : 'shell'}</span>
}

describe('phone header', () => {
  it('draws the P2 app bar at 52 px with a working back target', async () => {
    await page.viewport(390, 766)
    const onBack = vi.fn()
    const screen = await render(<PhoneAppBar title='sales_db' subtitle='default_catalog · database' onBack={onBack} backLabel='Back to default_catalog' />)
    const bar = document.querySelector('[data-slot="phone-app-bar"]')!.getBoundingClientRect()
    expect(bar.height).toBe(52)
    await expect.element(screen.getByRole('heading', { name: 'sales_db' })).toBeVisible()
    await screen.getByRole('button', { name: 'Back to default_catalog' }).click()
    expect(onBack).toHaveBeenCalledOnce()
  })

  it('draws the P1 large title at 20/26', async () => {
    await page.viewport(390, 766)
    const screen = await render(<PhoneLargeTitle title='Home' subtitle='Good morning, Dwicky · ANALYST' />)
    const title = getComputedStyle(screen.getByRole('heading', { name: 'Home' }).element())
    expect([title.fontSize, title.lineHeight]).toEqual(['20px', '26px'])
  })

  it('shrinks the large title into a 44 px bar once it scrolls away (P1b)', async () => {
    await page.viewport(390, 766)
    await render(
      <div data-testid='scroller' style={{ height: 600, overflow: 'auto' }}>
        <PhoneLargeTitle title='Home' subtitle='Good morning' />
        <div style={{ height: 2000 }} />
      </div>
    )
    const bar = () => document.querySelector('[aria-hidden][class*="fixed"]')!
    expect(bar().getAttribute('aria-hidden')).toBe('true')
    document.querySelector('[data-testid="scroller"]')!.scrollTop = 600
    await expect.poll(() => bar().getAttribute('aria-hidden')).toBe('false')
    expect(bar().getBoundingClientRect().height).toBe(44)
    expect(bar().textContent).toBe('Home')
  })

  it('hides itself from 640 px', async () => {
    await page.viewport(820, 900)
    await render(<PhoneAppBar title='orders' />)
    expect(getComputedStyle(document.querySelector('[data-slot="phone-app-bar"]')!).display).toBe('none')
  })

  it('tells the shell while a page owns the phone header', async () => {
    const screen = await render(<><Probe /><Owner /></>)
    await expect.element(screen.getByText('owned')).toBeVisible()
    screen.unmount()
    const again = await render(<Probe />)
    await expect.element(again.getByText('shell')).toBeVisible()
  })
})
