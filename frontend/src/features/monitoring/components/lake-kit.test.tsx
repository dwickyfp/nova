import { Database } from 'lucide-react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { IconTile as IntelligenceTile, SkeletonListRows } from '@/features/intelligence/lake-kit'
import { FilterChip, IconTile, LakeEmpty } from './lake-kit'
import '@/styles/index.css'

// Each expected number is the component sheet's (docs/design/lakespace/SPEC.md).
const box = (element: Element) => {
  const rect = element.getBoundingClientRect()
  return { width: rect.width, height: rect.height, radius: getComputedStyle(element).borderTopLeftRadius }
}
const colourOf = (variable: string) => {
  const probe = document.createElement('span')
  probe.style.color = `var(${variable})`
  document.body.append(probe)
  const colour = getComputedStyle(probe).color
  probe.remove()
  return colour
}

describe.each(['light', 'dark'])('LakeSpace kit parts against the component sheet, %s', (theme) => {
  beforeEach(() => { document.documentElement.classList.toggle('dark', theme === 'dark') })
  afterEach(async () => {
    await cleanup()
    document.documentElement.classList.remove('dark')
  })

  it('draws a 24 px icon tile at radius 6 with a 14 px icon in both kits', async () => {
    const { container } = await render(<div>
      <IconTile icon={Database} size={24} />
      <IntelligenceTile icon={Database} size={24} />
      <IconTile icon={Database} />
    </div>)
    const [monitoring, intelligence, standard] = [...container.querySelectorAll('span[aria-hidden]')]
    for (const tile of [monitoring, intelligence]) {
      expect(box(tile)).toEqual({ width: 24, height: 24, radius: '6px' })
      expect(box(tile.querySelector('svg')!)).toMatchObject({ width: 14, height: 14 })
    }
    expect(box(standard)).toEqual({ width: 28, height: 28, radius: '8px' })
    expect(box(standard.querySelector('svg')!)).toMatchObject({ width: 16, height: 16 })
  })

  it('draws the filter chip plus icon in text/muted and its label in text/secondary', async () => {
    const { container } = await render(<FilterChip label='Owner' />)
    const chip = container.querySelector('button')!
    expect(getComputedStyle(chip.querySelector('svg')!).color).toBe(colourOf('--text-muted'))
    expect(getComputedStyle(chip).color).toBe(colourOf('--text-secondary'))
    expect(colourOf('--text-muted')).toBe(theme === 'dark' ? 'rgb(154, 154, 163)' : 'rgb(106, 106, 117)')
  })

  it('draws the empty-state icon in text/secondary on a 36 px muted tile', async () => {
    const { container } = await render(<LakeEmpty title='No automations yet' />)
    const tile = container.querySelector('svg')!.parentElement!
    expect(box(tile)).toEqual({ width: 36, height: 36, radius: '10px' })
    expect(getComputedStyle(tile).color).toBe(colourOf('--text-secondary'))
  })

  it('draws skeleton lines 140 and 200 wide', async () => {
    const { container } = await render(<div style={{ width: 520 }}><SkeletonListRows count={1} /></div>)
    const lines = [...container.querySelectorAll('.bg-emphasis, .h-2')].map((line) => box(line))
    expect(lines).toEqual([{ width: 140, height: 10, radius: '5px' }, { width: 200, height: 8, radius: '4px' }])
  })
})
