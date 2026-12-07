export const NEW_PASSWORD_RULE = 'Use 12 to 1024 characters, including a number'

export function validNewPassword(value: string) {
  const length = Array.from(value).length
  return length >= 12 && length <= 1024 && /[0-9]/.test(value) && !value.includes('\0')
}
