import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import '@/styles/index.css'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from './alert-dialog'

function Confirmation({ placement }: { placement?: 'anchored' | 'center' }) {
  return (
    <AlertDialog open>
      <AlertDialogContent placement={placement}>
        <AlertDialogTitle>Delete role?</AlertDialogTitle>
        <AlertDialogDescription>The role loses its grants.</AlertDialogDescription>
      </AlertDialogContent>
    </AlertDialog>
  )
}

const content = () => document.querySelector('[data-slot=alert-dialog-content]')!

describe('AlertDialogContent', () => {
  afterEach(async () => {
    await cleanup()
  })

  it('opens 120 px from the top on a wide screen, as every dialog does', async () => {
    await page.viewport(1440, 900)
    await render(<Confirmation />)
    await expect.poll(() => Math.round(content().getBoundingClientRect().top)).toBe(120)
  })

  it('can still be centred', async () => {
    await page.viewport(1440, 900)
    await render(<Confirmation placement='center' />)
    await expect
      .poll(() => {
        const rect = content().getBoundingClientRect()
        return Math.round(rect.top + rect.height / 2)
      })
      .toBe(450)
  })
})
