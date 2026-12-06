import { useCallback } from 'react'
import { api } from '@/lib/api-client'
import { useAuthStore, type AuthUser } from '@/stores/auth-store'

export async function switchSessionRole(role: string): Promise<AuthUser> {
  const { auth, securityEpoch } = useAuthStore.getState()
  if (!auth.user?.roles.includes(role)) throw new Error('This role is no longer assigned to you.')
  if (auth.user.activeRole === role) return auth.user
  const result = await api.request<{
    username: string
    roles: string[]
    active_role: string
    security_context_version: number
  }>('/auth/switch-role', { method: 'POST', body: JSON.stringify({ role }), securityEpoch })
  if (result.username !== auth.user.username || result.active_role !== role) {
    throw new Error('The requested role was not activated.')
  }
  const user = {
    username: result.username,
    roles: result.roles,
    activeRole: result.active_role,
    securityContextVersion: result.security_context_version,
  }
  auth.setUser(user)
  return user
}

export function useSwitchRole() {
  return useCallback(async (role: string) => {
    if (useAuthStore.getState().auth.user?.activeRole === role) return
    await switchSessionRole(role)
    window.location.reload()
  }, [])
}
