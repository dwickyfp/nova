import { getInstanceByDom } from 'echarts/core'
import { describe, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { NATIVE_DASHBOARD_CHANGED } from './events'
import { BAR_CHART, BAR_WIDGET, chartWidget, commit, echartsIn, frame, geometry, installQaEditor, KPI_CHART, KPI_WIDGET, mount,
  operations, otherUserCommits, PAGE, queries, REVENUE_CHART, server, setWidgets, textWidget, calls, DASHBOARD, wait } from './qa-editor-harness'

// Dashboard editor QA scenarios timed by the wall clock: a frame-stall budget and
// a hundred container resizes waited out frame by frame. Other test files running
// alongside take the processor away, so these run in the "perf" project, one file
// at a time (`pnpm test:perf`), against the same fake server as qa-editor.test.tsx.

installQaEditor()

describe('QA grid', { timeout: 30_000 }, () => {
  it('NDV-CHART-015 / NDV-CACHE-012: resizing chart widgets redraws locally and never re-queries', async () => {
    setWidgets([
      chartWidget(KPI_WIDGET, KPI_CHART, { x: 0, y: 0, w: 3, h: 2 }),
      chartWidget(BAR_WIDGET, BAR_CHART, { x: 3, y: 0, w: 6, h: 3 }),
    ])
    const screen = await mount()
    await expect.element(screen.getByTestId('kpi-value')).toHaveTextContent('15,257')
    // Editing reads the draft, which is its own query; measure from there.
    await screen.getByRole('button', { name: 'Edit' }).click()
    await expect.poll(() => queries().filter(call => call.body?.draft === true).length).toBe(2)
    await expect.element(screen.getByTestId('kpi-value')).toHaveTextContent('15,257')
    const { host, chart } = await echartsIn(BAR_WIDGET)
    const before = queries().length
    // Selecting the chart docks its Format pane, which rescales the page; measure once that settles.
    await screen.getByRole('heading', { name: 'Revenue by region' }).click()
    await expect.poll(() => Math.abs(chart.getWidth() - host.clientWidth)).toBeLessThanOrEqual(1)
    await wait(200)
    const width = chart.getWidth()
    const height = chart.getHeight()

    // A committed resize of the bar chart: one column wider, then one baseline row taller.
    await userEvent.keyboard('{Alt>}{Shift>}{ArrowRight}{/Shift}{/Alt}')
    await userEvent.keyboard('{Alt>}{Shift>}{ArrowDown}{/Shift}{/Alt}')
    await expect.poll(() => operations.length).toBe(2)
    expect(operations[1]).toMatchObject({ changes: [{ op: 'elements.arrange', placements: [
      { element_id: BAR_WIDGET, geometry: { x: 306, y: 6, w: 688, h: 212, rotation: 0 } },
    ] }] })
    // ECharts follows its container: the same drawing is resized in place.
    await expect.poll(() => chart.getWidth()).toBeGreaterThan(width)
    await expect.poll(() => chart.getHeight()).toBeGreaterThan(height)
    expect(getInstanceByDom(host)).toBe(chart)
    expect(queries()).toHaveLength(before)

    // One hundred container resizes with unchanged data and filters.
    for (let index = 0; index < 100; index += 1) {
      frame(screen).style.width = `${index % 2 ? 1200 : 1000}px`
      await new Promise(requestAnimationFrame)
    }
    frame(screen).style.width = '1100px'
    await expect.poll(() => Math.abs(chart.getWidth() - host.clientWidth)).toBeLessThanOrEqual(1)
    await wait(300)
    expect(queries()).toHaveLength(before)
    await expect.element(screen.getByTestId('kpi-value')).toHaveTextContent('15,257')
  })
})

describe('QA Astro layout plan', { timeout: 40_000 }, () => {
  it('NDV-PERF-008: a twenty-step layout revision from Astro lands in place without a frame stall', async () => {
    const ids = Array.from({ length: 20 }, (_, index) => `ffffffff-0000-4000-8000-1000000000${String(index).padStart(2, '0')}`)
    // Four charts among sixteen notes, stacked one per row.
    setWidgets(ids.map((id, index) => index % 5 === 0
      ? chartWidget(id, index === 0 ? KPI_CHART : index === 5 ? REVENUE_CHART : BAR_CHART, { x: 0, y: index * 3, w: 6, h: 3 })
      : textWidget(id, `Note ${index}`, { x: 0, y: index * 3, w: 6, h: 3 })))
    await page.viewport(1280, 1400)
    const screen = await mount(1200, 1300)
    await expect.element(screen.getByText('Note 19')).toBeInTheDocument()
    await wait(500)
    const target = ids.map((id, index) => ({ id, layout: { x: (index % 2) * 6, y: Math.floor(index / 2) * 3, w: 6, h: 3 } }))
    // Astro's one batch: every widget moves in a single committed revision.
    otherUserCommits(() => commit([{ op: 'layout.apply', page_id: PAGE, placements: target.map(item => ({ widget_id: item.id, layout: item.layout })) }]))
    const long: number[] = []
    const observer = new PerformanceObserver(list => { for (const entry of list.getEntries()) long.push(entry.duration) })
    observer.observe({ type: 'longtask', buffered: false })
    const started = performance.now()
    window.dispatchEvent(new CustomEvent(NATIVE_DASHBOARD_CHANGED, { detail: { dashboard_id: DASHBOARD, revision: server.revision } }))
    await expect.poll(() => target.every(({ id, layout }) => {
      const cell = geometry(id)
      return cell.x === layout.x && cell.y === layout.y && cell.w === layout.w && cell.h === layout.h
    }), { timeout: 10_000 }).toBe(true)
    const applied = performance.now() - started
    await wait(600)
    observer.disconnect()
    // Every widget is where the plan put it, drawn in place, after one reload.
    for (const { id, layout } of target) {
      expect(geometry(id)).toEqual(layout)
    }
    const reads = calls.filter(call => call.method === 'GET' && call.url.includes(`/viz/dashboards/${DASHBOARD}`) && !call.url.includes('/events'))
    expect(reads.length).toBeGreaterThan(0)
    // No main-thread task long enough to freeze the page (a stall is ~200 ms or more).
    console.info(`PERF-008 apply ${Math.round(applied)} ms, long tasks ${JSON.stringify(long.map(Math.round))}`)
    expect(Math.max(0, ...long)).toBeLessThan(200)
    expect(applied).toBeLessThan(3000)
  })
})
