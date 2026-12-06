import { createContext, useContext, useEffect, useState } from 'react'
import { CommandMenu } from '@/components/command-menu'

type SearchContextType = {
  open: boolean
  setOpen: React.Dispatch<React.SetStateAction<boolean>>
}

const SearchContext = createContext<SearchContextType | null>(null)

type SearchProviderProps = {
  children: React.ReactNode
  /** Binds ⌘K / Ctrl K. LakeStudio keeps ⌘K for New chat and opens search from its button. */
  shortcut?: boolean
}

export function SearchProvider({ children, shortcut = true }: SearchProviderProps) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!shortcut) return
    const down = (e: KeyboardEvent) => {
      if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        setOpen((open) => !open)
      }
    }
    document.addEventListener('keydown', down)
    return () => document.removeEventListener('keydown', down)
  }, [shortcut])

  return (
    <SearchContext value={{ open, setOpen }}>
      {children}
      <CommandMenu />
    </SearchContext>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export const useSearch = () => {
  const searchContext = useContext(SearchContext)

  if (!searchContext) {
    // Return a safe fallback instead of throwing, so the component
    // can render gracefully when SearchProvider is not yet mounted
    // (e.g. during route transitions or hot-reload in development).
    return { open: false, setOpen: () => {} } as SearchContextType
  }

  return searchContext
}
