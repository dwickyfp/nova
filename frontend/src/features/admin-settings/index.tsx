import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { LakePage, PAGE_TABS_LIST } from '@/features/monitoring/components/lake-kit'
import { type SettingsTab, variablesQueryOptions } from './api'
import { VariablesTab } from './variables-tab'

const TABS: { value: SettingsTab; label: string }[] = [
  { value: 'session', label: 'Session' },
  { value: 'global', label: 'Global' },
]

export function AdminSettingsPage({
  tab = 'session',
  onTabChange,
}: {
  tab?: SettingsTab
  onTabChange?: (tab: SettingsTab) => void
}) {
  const queryClient = useQueryClient()

  // Both lists are small; loading them in the background makes switching
  // tabs instant.
  useEffect(() => {
    void queryClient.prefetchQuery(variablesQueryOptions('session'))
    void queryClient.prefetchQuery(variablesQueryOptions('global'))
  }, [queryClient])

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => onTabChange?.(value as SettingsTab)}
      className='flex min-h-0 flex-1 flex-col gap-0'
    >
      <LakePage
        title='Admin Settings'
        description='Engine variables for your session or for everyone.'
        tabs={
          <TabsList className={PAGE_TABS_LIST}>
            {TABS.map((item) => (
              <TabsTrigger key={item.value} value={item.value}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        }
      >
        <TabsContent value='session' className='mt-0 min-w-0'>
          <VariablesTab scope='session' />
        </TabsContent>
        <TabsContent value='global' className='mt-0 min-w-0'>
          <VariablesTab scope='global' />
        </TabsContent>
      </LakePage>
    </Tabs>
  )
}
