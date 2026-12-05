import { useState } from 'react'
import { Check, Search } from 'lucide-react'
import { useSwitchRole } from '@/hooks/use-switch-role'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import {
  DropdownMenuItem,
  DropdownMenuLabel,
} from '@/components/ui/dropdown-menu'

/**
 * The role list shared by the top-bar role switcher and the account menu
 * (frame 82): "Find a role", "Your roles" and a check on the active one.
 */
export function RoleMenuItems({
  active: activeRole,
  onSelect,
}: {
  /** The role to check instead of the session's, such as an editor group's (02s). */
  active?: string
  /** Chooses a role without switching the session. */
  onSelect?: (role: string) => void
} = {}) {
  const user = useAuthStore((state) => state.auth.user)
  const switchRole = useSwitchRole()
  const [query, setQuery] = useState('')
  const roles = (user?.roles ?? []).filter((role) =>
    role.toLowerCase().includes(query.toLowerCase())
  )
  return (
    <>
      <div className='p-0.5'>
        <label className='flex h-7 items-center gap-1.5 rounded-md border border-input bg-surface px-2 focus-within:border-lake focus-within:ring-[3px] focus-within:ring-lake/18'>
          <Search aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
          <input
            aria-label='Find a role'
            placeholder='Find a role'
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            // Typing must not move focus to a matching item.
            onKeyDown={(event) => event.stopPropagation()}
            className='min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground'
          />
        </label>
      </div>
      <DropdownMenuLabel>Your roles</DropdownMenuLabel>
      <div className='max-h-[204px] overflow-y-auto'>
        {roles.length === 0 ? (
          <p className='flex h-7 items-center px-2 type-body text-muted-foreground'>
            No roles found
          </p>
        ) : (
          roles.map((role) => {
            const active = role === (activeRole ?? user?.activeRole)
            return (
              <DropdownMenuItem
                key={role}
                title={role}
                className={cn('h-8', active && 'bg-muted focus:bg-muted')}
                onSelect={() =>
                  onSelect ? onSelect(role) : void switchRole(role)
                }
              >
                <span className='min-w-0 flex-1 truncate'>{role}</span>
                {active ? (
                  <Check aria-label='Active role' className='text-lake' />
                ) : null}
              </DropdownMenuItem>
            )
          })
        )}
      </div>
    </>
  )
}
