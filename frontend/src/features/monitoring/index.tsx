import { Outlet } from '@tanstack/react-router'

/**
 * Monitor pages draw their own header row and body inside the content
 * surface (LakePage), so the layout only hosts the route.
 */
export function MonitoringLayout() {
  return <Outlet />
}
