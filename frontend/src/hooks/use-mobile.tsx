import * as React from 'react'

/**
 * RULES §5b: Compact is under 640 px. Below it the sidebar is a sheet opened
 * from the bottom tab bar's Menu; from 640 up it is a rail or the sidebar.
 */
const MOBILE_BREAKPOINT = 640
const MOBILE_QUERY = `(max-width: ${MOBILE_BREAKPOINT - 1}px)`

/** True while `query` matches; false on the server. */
export function useMediaQuery(query: string) {
  return React.useSyncExternalStore(
    (callback) => {
      const mql = window.matchMedia(query)
      mql.addEventListener('change', callback)
      return () => mql.removeEventListener('change', callback)
    },
    () => window.matchMedia(query).matches,
    () => false
  )
}

export function useIsMobile() {
  return useMediaQuery(MOBILE_QUERY)
}
