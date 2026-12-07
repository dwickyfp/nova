/**
 * Switch role: ⌥⌘R on a Mac, Ctrl+Alt+R elsewhere (frame 82 draws ⌘R, which
 * is the browser's reload, so Option is added; coordinator decision).
 */
export const ROLE_SHORTCUT_LABEL =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌥⌘R' : 'Ctrl+Alt+R'

export function isRoleShortcut(event: KeyboardEvent): boolean {
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
  return event.code === 'KeyR' && event.altKey && !event.shiftKey && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
}
