import { useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { LakePage, PAGE_TABS_LIST, TabCount } from '@/features/monitoring/components/lake-kit'
import { FunctionsTab, SQL_FUNCTION_COUNT } from './functions-tab'
import { ProvidersTab, type ProvidersTabHandle } from './providers-tab'

export function AIProviders() {
  const [activeTab, setActiveTab] = useState('providers')
  const providers = useRef<ProvidersTabHandle>(null)
  const [providerCount, setProviderCount] = useState<number | null>(null)

  return (
    <Tabs
      value={activeTab}
      onValueChange={setActiveTab}
      className='flex min-h-0 flex-1 flex-col gap-0'
    >
      <LakePage
        title='AI Providers'
        description='Model providers, keys and the default assistant model.'
        actions={
          <Button
            onClick={() => {
              setActiveTab('providers')
              providers.current?.openCreate()
            }}
          >
            <Plus />
            Add provider
          </Button>
        }
        tabs={
          <TabsList className={PAGE_TABS_LIST}>
            <TabsTrigger value='providers'>
              Providers
              {providerCount !== null ? <TabCount>{providerCount}</TabCount> : null}
            </TabsTrigger>
            <TabsTrigger value='functions'>
              SQL AI functions
              <TabCount>{SQL_FUNCTION_COUNT}</TabCount>
            </TabsTrigger>
          </TabsList>
        }
      >
        {/* Kept mounted so Add provider works from either tab. */}
        <TabsContent value='providers' forceMount className='mt-0 data-[state=inactive]:hidden'>
          <ProvidersTab handle={providers} onCount={setProviderCount} />
        </TabsContent>
        <TabsContent value='functions' className='mt-0'>
          <FunctionsTab />
        </TabsContent>
      </LakePage>
    </Tabs>
  )
}
