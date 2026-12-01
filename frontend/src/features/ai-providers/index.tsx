import { useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { LakePage, PAGE_TABS_LIST } from '@/features/monitoring/components/lake-kit'
import { FunctionsTab } from './functions-tab'
import { ProvidersTab, type ProvidersTabHandle } from './providers-tab'

export function AIProviders() {
  const [activeTab, setActiveTab] = useState('providers')
  const providers = useRef<ProvidersTabHandle>(null)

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
          activeTab === 'providers' ? (
            <Button onClick={() => providers.current?.openCreate()}>
              <Plus />
              Add provider
            </Button>
          ) : null
        }
        tabs={
          <TabsList className={PAGE_TABS_LIST}>
            <TabsTrigger value='providers'>Providers</TabsTrigger>
            <TabsTrigger value='functions'>SQL AI functions</TabsTrigger>
          </TabsList>
        }
      >
        <TabsContent value='providers' className='mt-0'>
          <ProvidersTab handle={providers} />
        </TabsContent>
        <TabsContent value='functions' className='mt-0'>
          <FunctionsTab />
        </TabsContent>
      </LakePage>
    </Tabs>
  )
}
