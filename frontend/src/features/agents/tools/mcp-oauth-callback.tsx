import { useEffect, useRef, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'
import { Callout } from '@/features/monitoring/components/lake-kit'
import { mcpApi } from '../api'
import { SIGNED_IN_MESSAGE } from './mcp-sign-in'

/**
 * Where an MCP server's authorization page sends the person back. The page
 * hands the code to LakeSpace, which checks it belongs to this person's
 * sign-in; the code itself is never shown or kept in the address bar.
 */
export function McpOAuthCallback() {
  const [state, setState] = useState<{ status: 'working' } | { status: 'done'; name: string } | { status: 'failed'; error: string }>({ status: 'working' })
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    const params = new URLSearchParams(window.location.search)
    window.history.replaceState(null, '', window.location.pathname)
    const code = params.get('code')
    const stateParam = params.get('state')
    if (params.get('error') || !code || !stateParam) {
      setState({ status: 'failed', error: 'The sign-in was cancelled or refused. Start it again from Tools.' })
      return
    }
    mcpApi
      .finishOAuth({ code, state: stateParam, ...(params.get('iss') ? { iss: params.get('iss')! } : {}) })
      .then((server) => {
        setState({ status: 'done', name: server.name })
        if (window.opener && window.opener !== window) {
          window.opener.postMessage({ type: SIGNED_IN_MESSAGE, serverId: server.server_id }, window.location.origin)
          window.close()
        }
      })
      .catch((error: Error) => setState({ status: 'failed', error: error.message }))
  }, [])

  return (
    <main className='flex min-h-svh items-center justify-center bg-background p-6'>
      <div className='flex w-full max-w-[420px] flex-col gap-3'>
        {state.status === 'working' ? (
          <Callout title='Finishing sign-in…' />
        ) : state.status === 'done' ? (
          <Callout tone='success' title={`Signed in to ${state.name}`}>
            Agents can now use its tools as you.
          </Callout>
        ) : (
          <Callout tone='danger' title='Sign-in did not finish'>{state.error}</Callout>
        )}
        {state.status !== 'working' ? (
          <Button asChild variant='outline' className='self-start'>
            <Link to='/agents/tools'>Back to Tools</Link>
          </Button>
        ) : null}
      </div>
    </main>
  )
}
