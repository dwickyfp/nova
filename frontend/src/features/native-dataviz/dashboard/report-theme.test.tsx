import { afterEach, describe, expect, it, vi } from 'vitest'
import { page as browser } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import type { DashboardTheme } from '../contracts'
import { ReportThemeContext, themeColor, themedTokens, themeVars } from '../charts/report-theme'
import type { VizTokens } from '../charts/echart-host'
import { ThemeItem } from './theme-popover'
import '@/styles/index.css'

// D3: a report theme is the customer's own brand colours, applied only inside the dashboard page.

const NUSA: DashboardTheme = { name: 'Nusa Retail', series: ['#1A66CC', '#F59E0B', '#0EA5B7'], page: '#F5F6F8', card_border: '#E6E8EC', warning: '#F59E0B' }
afterEach(async () => { await cleanup() })

describe('report theme', () => {
  it('puts the brand series first, keeps the rest, and maps the tokens it replaces', () => {
    const tokens = { series: ['a', 'b', 'c', 'd'], mark: 'm' } as unknown as VizTokens
    expect(themedTokens(tokens, NUSA)).toMatchObject({ series: ['#1A66CC', '#F59E0B', '#0EA5B7', 'd'], mark: '#1A66CC' })
    expect(themedTokens(tokens, null)).toBe(tokens)
    expect([themeColor('border', NUSA), themeColor('status-warning', NUSA), themeColor('chart-2', NUSA), themeColor('card', NUSA)])
      .toEqual(['#E6E8EC', '#F59E0B', '#F59E0B', undefined])
    expect(themeVars(null)).toEqual({})
  })

  it('draws a card border and warning in the brand colours inside a themed page only', async () => {
    const screen = await render(<div>
      <div data-testid='page' style={themeVars(NUSA)}><span data-testid='card' className='border border-border text-status-warning'>x</span></div>
      <span data-testid='outside' className='border border-border'>y</span>
    </div>)
    const style = (id: string) => getComputedStyle(screen.getByTestId(id).element())
    expect(style('card').borderTopColor).toBe('rgb(230, 232, 236)')
    expect(style('card').color).toBe('rgb(245, 158, 11)')
    expect(style('outside').borderTopColor).not.toBe('rgb(230, 232, 236)')
  })

  it('sets a theme from the insert bar, refuses a bad colour, and goes back to LakeSpace', async () => {
    const onApply = vi.fn()
    const screen = await render(<ThemeItem theme={null} iconOnly={false} disabled={false} onApply={onApply} />)
    await screen.getByRole('button', { name: 'Theme' }).click()
    const dialog = browser.getByRole('dialog', { name: 'Report theme' })
    await expect.element(dialog.getByRole('button', { name: 'Use LakeSpace colours' })).toBeDisabled()
    await expect.element(dialog.getByRole('button', { name: 'Apply theme' })).toBeDisabled()
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Nusa Retail')
    await dialog.getByRole('textbox', { name: 'Card border', exact: true }).fill('#E6E8E')
    await expect.element(dialog.getByRole('button', { name: 'Apply theme' })).toBeDisabled()
    await dialog.getByRole('textbox', { name: 'Card border', exact: true }).fill('#e6e8ec')
    await dialog.getByRole('textbox', { name: 'Series 2', exact: true }).fill('#F59E0B')
    await dialog.getByRole('button', { name: 'Apply theme' }).click()
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ name: 'Nusa Retail', card_border: '#E6E8EC' }))
    expect((onApply.mock.calls[0][0] as DashboardTheme).series).toHaveLength(5)
    expect((onApply.mock.calls[0][0] as DashboardTheme).series[1]).toBe('#F59E0B')
    await cleanup()
    const again = await render(<ReportThemeContext.Provider value={NUSA}><ThemeItem theme={NUSA} iconOnly={false} disabled={false} onApply={onApply} /></ReportThemeContext.Provider>)
    await again.getByRole('button', { name: 'Theme' }).click()
    await expect.element(browser.getByRole('textbox', { name: 'Name' })).toHaveValue('Nusa Retail')
    await browser.getByRole('button', { name: 'Use LakeSpace colours' }).click()
    expect(onApply).toHaveBeenLastCalledWith(null)
  })
})
