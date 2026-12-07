import { useState } from 'react'
import { Plus } from 'lucide-react'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ModelsTab } from './models-tab'
import { PredictTab } from './predict-tab'
import { AliasesTab } from './aliases-tab'

export function MLModels() {
  const [activeTab, setActiveTab] = useState('models')
  const [trainOpen, setTrainOpen] = useState(false)

  return (
    <>
      <Header className='pb-2.5'>
        <PageHeader
          className='w-full'
          title='ML Models'
          description='Trained models, their versions and the aliases that serve them.'
          actions={
            <Button
              onClick={() => {
                setActiveTab('models')
                setTrainOpen(true)
              }}
            >
              <Plus />
              Train model
            </Button>
          }
        />
      </Header>

      <Main fixed fluid className='p-0 [header+&]:pt-0'>
        <Tabs value={activeTab} onValueChange={setActiveTab} className='flex min-h-0 flex-1 flex-col gap-0'>
          <TabsList className='w-full max-w-full shrink-0 justify-start overflow-x-auto px-5 [scrollbar-width:none] [&>[role=tab]]:flex-none'>
            <TabsTrigger value='models'>Models</TabsTrigger>
            <TabsTrigger value='predict'>Predict</TabsTrigger>
            <TabsTrigger value='aliases'>Aliases</TabsTrigger>
          </TabsList>
          <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-5'>
            <TabsContent value='models'>
              <ModelsTab trainOpen={trainOpen} onTrainOpenChange={setTrainOpen} />
            </TabsContent>
            <TabsContent value='predict'>
              <PredictTab />
            </TabsContent>
            <TabsContent value='aliases'>
              <AliasesTab />
            </TabsContent>
          </div>
        </Tabs>
      </Main>
    </>
  )
}
