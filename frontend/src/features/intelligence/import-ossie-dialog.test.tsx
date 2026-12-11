import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/styles/index.css'
import { ApiError } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { ExportOssieButton } from './export-ossie-button'
import { ImportOssieDialog } from './import-ossie-dialog'

const mocks = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), delete: vi.fn(), navigate: vi.fn(), toast: { error: vi.fn(), success: vi.fn() },
}))
vi.mock('sonner', () => ({ toast: mocks.toast }))
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/api-client')>(), api: mocks,
}))
vi.mock('@/features/agents/metadata-api', () => ({
  metadataApi: { listDatabases: () => Promise.resolve(['tpcds.public', 'tpcds.staging']) },
}))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tanstack/react-router')>(), useNavigate: () => mocks.navigate,
}))

const YAML = 'version: "0.1.1"\nsemantic_model:\n  - name: retail\n'
const valid = {
  valid: true, name: 'retail', errors: [], created: false, published: false, view: null,
  warnings: [{ path: 'semantic_model[0].custom_extensions[0]', message: 'The SNOWFLAKE extension is kept but not used' }],
  status: 'The Ossie YAML is valid for creating semantic view tpcds.public.retail. No object has been created yet.',
}

function show(onOpenChange = vi.fn()) {
  render(<QueryClientProvider client={new QueryClient()}><ImportOssieDialog open onOpenChange={onOpenChange} /></QueryClientProvider>)
  return onOpenChange
}

describe('ImportOssieDialog (Semantic Views list)', () => {
  beforeEach(() => {
    mocks.post.mockReset()
    mocks.navigate.mockReset()
    useAuthStore.getState().auth.setUser({ username: 'dwicky', roles: ['ANALYST'], activeRole: 'ANALYST' })
  })

  it('validates first, then creates the view and opens it', async () => {
    mocks.post.mockImplementation((path: string) => Promise.resolve(path.endsWith('/validate') ? valid
      : { ...valid, created: true, published: true, view: { id: 'v1' },
          status: 'Semantic view tpcds.public.retail was successfully created from Ossie YAML.' }))
    const onOpenChange = show()
    const create = page.getByRole('button', { name: 'Create', exact: true })
    await expect.element(create).toBeDisabled()
    await userEvent.fill(page.getByRole('textbox', { name: 'Ossie YAML' }), YAML)
    await userEvent.click(page.getByRole('button', { name: 'Validate' }))
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/semantic-views/ossie/validate',
      { schema_name: 'tpcds.public', yaml: YAML }))
    await expect.element(page.getByRole('status')).toHaveTextContent('No object has been created yet')
    await expect.element(page.getByRole('list', { name: 'Warnings' })).toHaveTextContent('semantic_model[0].custom_extensions[0]')
    await userEvent.click(create)
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/semantic-views/ossie/import',
      { schema_name: 'tpcds.public', yaml: YAML }))
    await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: '/semantic-views/$viewId', params: { viewId: 'v1' } }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('lists each error with its YAML path and keeps Create disabled', async () => {
    mocks.post.mockResolvedValue({
      ...valid, valid: false, warnings: [], status: 'The Ossie YAML has problems; nothing was created',
      errors: [{ path: 'semantic_model[0].datasets[0].source', message: 'A SQL query source is not supported; name a table' }],
    })
    show()
    await userEvent.fill(page.getByRole('textbox', { name: 'Ossie YAML' }), YAML)
    await userEvent.click(page.getByRole('button', { name: 'Validate' }))
    const errors = page.getByRole('list', { name: 'Errors' })
    await expect.element(errors).toHaveTextContent('semantic_model[0].datasets[0].source')
    await expect.element(errors).toHaveTextContent('A SQL query source is not supported')
    await expect.element(page.getByRole('button', { name: 'Create', exact: true })).toBeDisabled()
  })

  it('shows the errors of a create the server refused, such as a view made meanwhile', async () => {
    mocks.post.mockImplementation((path: string) => path.endsWith('/validate') ? Promise.resolve(valid)
      : Promise.reject(new ApiError(422, 'Unprocessable', {
        ...valid, valid: false, warnings: [], status: 'The Ossie YAML has problems; nothing was created',
        errors: [{ path: 'semantic_model[0].name', message: 'A semantic view tpcds.public.retail already exists' }],
      })))
    const onOpenChange = show()
    await userEvent.fill(page.getByRole('textbox', { name: 'Ossie YAML' }), YAML)
    await userEvent.click(page.getByRole('button', { name: 'Validate' }))
    await userEvent.click(page.getByRole('button', { name: 'Create', exact: true }))
    await expect.element(page.getByRole('list', { name: 'Errors' })).toHaveTextContent('semantic_model[0].name')
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('asks for a new check after the YAML or the database changes', async () => {
    mocks.post.mockResolvedValue(valid)
    show()
    await userEvent.fill(page.getByRole('textbox', { name: 'Ossie YAML' }), YAML)
    await userEvent.click(page.getByRole('button', { name: 'Validate' }))
    const create = page.getByRole('button', { name: 'Create', exact: true })
    await expect.element(create).toBeEnabled()
    await userEvent.click(page.getByRole('combobox', { name: 'Database' }))
    await userEvent.click(page.getByRole('option', { name: 'tpcds.staging' }))
    await expect.element(create).toBeDisabled()
    await userEvent.click(page.getByRole('button', { name: 'Validate' }))
    await vi.waitFor(() => expect(mocks.post).toHaveBeenLastCalledWith('/semantic-views/ossie/validate',
      { schema_name: 'tpcds.staging', yaml: YAML }))
    await expect.element(create).toBeEnabled()
    await userEvent.fill(page.getByRole('textbox', { name: 'Ossie YAML' }), '')
    await expect.element(page.getByRole('button', { name: 'Validate' })).toBeDisabled()
  })

  it('reads an uploaded file into the editor', async () => {
    show()
    const input = page.getByLabelText('Upload an Ossie YAML file')
    await userEvent.upload(input, new File([YAML], 'retail.ossie.yaml', { type: 'application/yaml' }))
    await expect.element(page.getByRole('textbox', { name: 'Ossie YAML' })).toHaveValue(YAML)
    await expect.element(page.getByText('retail.ossie.yaml')).toBeVisible()
  })

  it('shows a refusal that is not a check result as a message', async () => {
    mocks.post.mockRejectedValue(new Error('Network is unreachable'))
    show()
    await userEvent.fill(page.getByRole('textbox', { name: 'Ossie YAML' }), YAML)
    await userEvent.click(page.getByRole('button', { name: 'Validate' }))
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Network is unreachable'))
    await expect.element(page.getByRole('button', { name: 'Create', exact: true })).toBeDisabled()
  })
})

describe('ExportOssieButton (frame 15)', () => {
  it('downloads the view as Ossie YAML', async () => {
    mocks.get.mockReset().mockResolvedValue({
      name: 'retail', full_name: 'tpcds.public.retail', version: 2, filename: 'retail.ossie.yaml', yaml: YAML,
    })
    const clicked: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.download)
    })
    render(<QueryClientProvider client={new QueryClient()}><ExportOssieButton viewId='v 1' /></QueryClientProvider>)
    await userEvent.click(page.getByRole('button', { name: 'Export Ossie YAML' }))
    await vi.waitFor(() => expect(clicked).toEqual(['retail.ossie.yaml']))
    expect(mocks.toast.success).toHaveBeenCalledWith('Downloaded retail.ossie.yaml')
    expect(mocks.get).toHaveBeenCalledWith('/semantic-views/v%201/ossie')
    click.mockRestore()
  })
})
