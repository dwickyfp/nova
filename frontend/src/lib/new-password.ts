export const NEW_PASSWORD_RULE = 'Use 12 to 1024 characters, including a number'
/** Checked by the server, which keeps the account's last three passwords. */
export const PASSWORD_HISTORY_NOTE = "You can't reuse any of your last three passwords."

export function validNewPassword(value: string) {
  const length = Array.from(value).length
  return length >= 12 && length <= 1024 && /[0-9]/.test(value) && !value.includes('\0')
}
