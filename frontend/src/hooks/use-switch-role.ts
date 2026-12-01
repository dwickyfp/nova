import { useCallback } from 'react'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'

/**
 * Switch the session's active role. The page reloads afterwards so every cache
 * and in-flight result scoped to the previous role is discarded.
 */
export function useSwitchRole() {
  const user = useAuthStore((state) => state.auth.user)
  const setUser = useAuthStore((state) => state.auth.setUser)
  return useCallback(
    async (role: string) => {
      if (!user || role === user.activeRole) return
      const result = await api.post<{
        username: string
        roles: string[]
        active_role: string
        security_context_version: number
        session_id: string
      }>('/auth/switch-role', { role })
      setUser({
        username: result.username,
        roles: result.roles,
        activeRole: result.active_role,
        securityContextVersion: result.security_context_version,
      })
      window.location.reload()
    },
    [setUser, user]
  )
}
