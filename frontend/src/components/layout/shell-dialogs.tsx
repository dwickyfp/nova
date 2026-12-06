import { useEffect, useState } from 'react'
import { ConnectionInfoDialog } from '@/components/connection-info-dialog'
import { CustomizeSidebarDialog } from './customize-sidebar'

export type ShellDialog = 'customize-sidebar' | 'connection-details'
const EVENT = 'lakespace:shell-dialog'

/**
 * Opens a shell dialog from anywhere: the sidebar's context menu and the
 * command menu open Customize sidebar (S5); the command menu opens Connection
 * details (frame 82 has no Information item).
 */
export function openShellDialog(name: ShellDialog) {
  window.dispatchEvent(new CustomEvent<ShellDialog>(EVENT, { detail: name }))
}

export function ShellDialogs() {
  const [open, setOpen] = useState<ShellDialog | null>(null)
  useEffect(() => {
    const onOpen = (event: Event) => setOpen((event as CustomEvent<ShellDialog>).detail)
    window.addEventListener(EVENT, onOpen)
    return () => window.removeEventListener(EVENT, onOpen)
  }, [])
  const close = (next: boolean) => {
    if (!next) setOpen(null)
  }
  return (
    <>
      {open === 'customize-sidebar' ? <CustomizeSidebarDialog open onOpenChange={close} /> : null}
      <ConnectionInfoDialog open={open === 'connection-details'} onOpenChange={close} />
    </>
  )
}
