import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { api, ApiError } from '@/lib/api-client'
import { StageUploadDialog, timeLeft, uploadStatus } from './stage-upload-dialog'

vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: { uploadWithProgress: vi.fn() },
}))

const file = (name: string, size: number) => new File([new Uint8Array(size)], name)

describe('upload status', () => {
  it('estimates the time left once the rate settles', () => {
    expect(timeLeft(0, 100, 5000)).toBeNull()
    expect(timeLeft(50, 100, 500)).toBeNull()
    expect(timeLeft(50, 100, 40_000)).toBe('40 s left')
    expect(timeLeft(10, 100, 60_000)).toBe('9 min left')
  })

  it('names a finished and a stopped upload', () => {
    const base = { file: file('a.csv', 2048), loaded: 2048, startedAt: 0 }
    expect(uploadStatus({ ...base, state: 'done', error: null }, 1)).toBe('2.0 KB · Uploaded')
    expect(uploadStatus({ ...base, state: 'error', error: 'Connection lost' }, 1)).toBe('Stopped · connection lost')
  })
})

describe('StageUploadDialog', () => {
  it('uploads chosen files into the chosen folder, reports each outcome and retries a stopped one', async () => {
    const upload = vi.mocked(api.uploadWithProgress)
    upload.mockImplementation(async (_path, form, onProgress) => {
      if ((form.get('filename') as string).includes('events')) {
        // 06a: the connection drops after 31 % was sent.
        onProgress(310, 1000)
        throw new Error('Connection lost')
      }
      return {} as never
    })
    const uploaded = vi.fn()
    render(<StageUploadDialog open onOpenChange={() => {}} database='sales_db' stage='raw_stage' folder={['crm']} onUploaded={uploaded} />)

    await expect.element(page.getByText('Files can be queried as soon as they finish.')).toBeVisible()
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!
    const transfer = new DataTransfer()
    transfer.items.add(file('accounts_sync.json', 1024))
    transfer.items.add(file('events_eu.parquet', 1024))
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))

    await expect.element(page.getByText('1.0 KB · Uploaded')).toBeVisible()
    await expect.element(page.getByText('Stopped · connection lost')).toBeVisible()
    // 06a: a stopped upload keeps a red bar at the share it reached.
    const stopped = page.getByRole('progressbar', { name: 'events_eu.parquet progress' })
    await expect.element(stopped).toHaveAttribute('aria-valuenow', '30')
    expect(stopped.element().firstElementChild?.className).toContain('bg-danger')
    await expect.element(page.getByText('2 files · 2.0 KB')).toBeVisible()
    expect(upload.mock.calls[0][0]).toBe('/explorer/databases/sales_db/stages/raw_stage/files')
    expect(upload.mock.calls.map(([, form]) => form.get('filename'))).toEqual(['crm/accounts_sync.json', 'crm/events_eu.parquet'])
    expect(uploaded).toHaveBeenCalledTimes(1)

    upload.mockResolvedValue({} as never)
    await page.getByRole('button', { name: 'Retry events_eu.parquet' }).click()
    await expect.element(page.getByText('Stopped · connection lost')).not.toBeInTheDocument()
    expect(uploaded).toHaveBeenCalledTimes(2)
  })

  it('offers to replace a file the stage already holds and resends it with overwrite', async () => {
    const upload = vi.mocked(api.uploadWithProgress)
    upload.mockReset()
    upload.mockImplementation(async (_path, form) => {
      if (form.get('overwrite') !== 'true') throw new ApiError(409, 'file crm/orders.csv already exists in stage raw_stage')
      return {} as never
    })
    const uploaded = vi.fn()
    render(<StageUploadDialog open onOpenChange={() => {}} database='sales_db' stage='raw_stage' folder={['crm']} onUploaded={uploaded} />)

    await expect.element(page.getByText('Files can be queried as soon as they finish.')).toBeVisible()
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!
    const transfer = new DataTransfer()
    transfer.items.add(file('orders.csv', 512))
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))

    await expect.element(page.getByText('Already in this folder')).toBeVisible()
    expect(uploaded).not.toHaveBeenCalled()
    await page.getByRole('button', { name: 'Replace orders.csv' }).click()
    await expect.element(page.getByText('512 B · Uploaded')).toBeVisible()
    expect(upload.mock.calls.map(([, form]) => form.get('overwrite'))).toEqual(['false', 'true'])
    expect(uploaded).toHaveBeenCalledTimes(1)
  })

  it('shows the reason a refused upload stopped', async () => {
    const upload = vi.mocked(api.uploadWithProgress)
    upload.mockReset()
    upload.mockRejectedValue(new ApiError(413, 'big.parquet is larger than 2,097,152 bytes, the largest file this LakeSpace gateway accepts in a stage'))
    render(<StageUploadDialog open onOpenChange={() => {}} database='sales_db' stage='raw_stage' folder={[]} onUploaded={() => {}} />)

    await expect.element(page.getByText('Files can be queried as soon as they finish.')).toBeVisible()
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!
    const transfer = new DataTransfer()
    transfer.items.add(file('big.parquet', 64))
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))

    await expect
      .element(page.getByText('Stopped · big.parquet is larger than 2,097,152 bytes, the largest file this LakeSpace gateway accepts in a stage'))
      .toBeVisible()
    expect(page.getByRole('button', { name: 'Replace big.parquet' }).query()).toBeNull()
  })
})
