import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ThemeProvider } from '@/context/theme-provider'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { SettingsPage } from './index'
import '@/styles/index.css'

afterEach(() => vi.restoreAllMocks())

const profile = { username: 'dwicky', first_name: 'Dwicky', last_name: 'F', email: 'd@example.com' }

function mount() {
  useAuthStore.getState().auth.setUser({ username: 'dwicky', roles: ['ANALYST'], activeRole: 'ANALYST' })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <SettingsPage />
      </ThemeProvider>
    </QueryClientProvider>
  )
}

it('edits the profile and saves only changed details', async () => {
  vi.spyOn(api, 'get').mockResolvedValue(profile)
  const put = vi.spyOn(api, 'put').mockImplementation(async (_path, body) => ({ ...profile, ...(body as object) }))
  const screen = await mount()

  await expect.element(screen.getByRole('heading', { name: 'Profile' })).toBeVisible()
  await expect.element(screen.getByLabelText('Username')).toHaveValue('dwicky')
  const save = screen.getByRole('button', { name: 'Save' })
  await expect.element(save).toBeDisabled()

  await screen.getByLabelText('Last name').fill('Feriansyah')
  await expect.element(screen.getByRole('button', { name: 'Cancel' })).toBeVisible()
  await save.click()
  expect(put).toHaveBeenCalledWith('/auth/profile', {
    first_name: 'Dwicky',
    last_name: 'Feriansyah',
    email: 'd@example.com',
  })
})

it('switches the appearance from the profile', async () => {
  vi.spyOn(api, 'get').mockResolvedValue(profile)
  const screen = await mount()
  const dark = screen.getByRole('radio', { name: 'Dark' })
  await dark.click()
  await expect.element(dark).toBeChecked()
  await screen.getByRole('radio', { name: 'System' }).click()
})

it('offers a retry when the profile cannot load', async () => {
  const get = vi.spyOn(api, 'get').mockRejectedValue(new Error('down'))
  const screen = await mount()
  await expect.element(screen.getByRole('alert')).toHaveTextContent('Your profile could not be loaded')
  get.mockResolvedValue(profile)
  await screen.getByRole('button', { name: 'Try again' }).click()
  await expect.element(screen.getByLabelText('Username')).toHaveValue('dwicky')
})

it('changes the password from the Security tab and shows a refusal', async () => {
  vi.spyOn(api, 'get').mockResolvedValue(profile)
  const post = vi.spyOn(api, 'post')
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify({ detail: 'Current password is incorrect' }), { status: 401 }))
  const screen = await mount()

  await screen.getByRole('tab', { name: 'Security' }).click()
  await screen.getByRole('button', { name: 'Change password' }).click()
  await expect.element(screen.getByRole('dialog', { name: 'Change password' })).toBeVisible()
  const submit = screen.getByRole('dialog').getByRole('button', { name: 'Change password' })
  await expect.element(submit).toBeDisabled()
  // The server refuses the last three passwords; the dialog says so up front.
  await expect
    .element(screen.getByRole('dialog').getByText("You can't reuse any of your last three passwords."))
    .toBeVisible()

  await screen.getByLabelText('Current password').fill('old-secret-1')
  await screen.getByLabelText('New password', { exact: true }).fill('new-secret-22')
  await screen.getByLabelText('Confirm new password').fill('new-secret-2')
  await expect.element(submit).toBeDisabled()
  await screen.getByLabelText('Confirm new password').fill('new-secret-22')
  await expect.element(submit).toBeEnabled()
  await submit.click()

  await expect.element(screen.getByRole('alert')).toHaveTextContent('Current password is incorrect.')
  const [url, init] = fetchSpy.mock.calls[0]
  expect(url).toBe('/api/v1/auth/change-password')
  expect(JSON.parse(String(init?.body))).toEqual({
    current_password: 'old-secret-1',
    new_password: 'new-secret-22',
    confirm_password: 'new-secret-22',
  })
  // The shared client is not used, so a 401 here does not sign you out.
  expect(post).not.toHaveBeenCalled()
  await expect.element(screen.getByRole('dialog', { name: 'Change password' })).toBeVisible()
})

it('confirms only other Console sessions and keeps the SQL client outside the request', async () => {
  const other = { reference: 'opaque-reference', current: false, device: 'Edge on Windows', active_role: 'FINANCE', signed_in_at: '' }
  vi.spyOn(api, 'get').mockImplementation(async path => path === '/auth/profile/sessions'
    ? { sessions: [{ ...other, reference: 'this', current: true, device: 'Chrome on macOS' }, other] }
    : profile)
  const post = vi.spyOn(api, 'post').mockResolvedValue({ signed_out: 1 })
  const screen = await mount()
  await screen.getByRole('tab', { name: 'Security' }).click()
  await screen.getByRole('button', { name: 'Sign out of other sessions' }).click()
  await expect.element(screen.getByRole('dialog')).toHaveTextContent('Edge on Windows')
  await screen.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(post).not.toHaveBeenCalled()
  await screen.getByRole('button', { name: 'Sign out of other sessions' }).click()
  await screen.getByRole('button', { name: 'Sign out others' }).click()
  expect(post).toHaveBeenCalledWith('/auth/profile/sessions/revoke', { references: ['opaque-reference'] })
  await expect.element(screen.getByText(/Close direct SQL connections in the SQL client/)).toBeVisible()
})
