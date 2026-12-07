import { MCP_OAUTH_CALLBACK_PATH, mcpApi, type McpAuthMode, type McpSignInInput } from '../api'

/** The message the callback page sends to the window that opened it. */
export const SIGNED_IN_MESSAGE = 'lakespace:mcp-signed-in'

export function callbackUrl(): string {
  return `${window.location.origin}${MCP_OAUTH_CALLBACK_PATH}`
}

/**
 * Start the person's own sign-in to an MCP server. The authorization page
 * opens in a small window; when the browser blocks it, this page goes there
 * instead and the callback brings the person back to Tools.
 */
export async function signInToServer(serverId: string): Promise<'window' | 'redirect'> {
  const { authorization_url: url } = await mcpApi.startOAuth(serverId)
  const opened = window.open(url, 'lakespace-mcp-sign-in', 'popup,width=520,height=680')
  if (opened) return 'window'
  window.location.assign(url)
  return 'redirect'
}

/** Resolve when the callback window reports a finished sign-in for this server. */
export function waitForSignIn(serverId: string, timeoutMs = 10 * 60 * 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (value: boolean) => {
      window.removeEventListener('message', listen)
      window.clearTimeout(timer)
      resolve(value)
    }
    const listen = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return
      const data = event.data as { type?: string; serverId?: string } | null
      if (data?.type === SIGNED_IN_MESSAGE && data.serverId === serverId) done(true)
    }
    const timer = window.setTimeout(() => done(false), timeoutMs)
    window.addEventListener('message', listen)
  })
}

export type HeaderRow = { name: string; value: string }

function headerMap(rows: HeaderRow[]): Record<string, string> {
  return Object.fromEntries(rows.filter((row) => row.name.trim()).map((row) => [row.name.trim(), row.value]))
}

export type SignInDraft = {
  mode: McpAuthMode
  headers: HeaderRow[]
  clientId: string
  clientSecret: string
}

export const EMPTY_SIGN_IN: SignInDraft = {
  mode: 'oauth',
  headers: [{ name: 'Authorization', value: '' }],
  clientId: '',
  clientSecret: '',
}

export function signInBody(draft: SignInDraft): McpSignInInput {
  if (draft.mode === 'token') {
    const headers = headerMap(draft.headers.filter((row) => row.value))
    return { mode: 'token', ...(Object.keys(headers).length ? { auth_headers: headers } : {}) }
  }
  if (draft.mode === 'none') return { mode: 'none' }
  return {
    mode: 'oauth',
    redirect_uri: callbackUrl(),
    ...(draft.clientId.trim() ? { client_id: draft.clientId.trim() } : {}),
    ...(draft.clientSecret ? { client_secret: draft.clientSecret } : {}),
  }
}

