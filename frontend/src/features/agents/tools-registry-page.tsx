import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import { useAuthStore } from '@/stores/auth-store'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { mcpApi, toolPoliciesApi, toolsApi } from './api'
import { AddMcpServerDialog } from './tools/add-mcp-server-dialog'
import { BuiltinToolsTab } from './tools/builtin-tools-tab'
import { McpServersTab } from './tools/mcp-servers-tab'

const SECURITY_ADMINS = new Set(['ACCOUNTADMIN', 'SECURITYADMIN', 'security_admin'])

/**
 * Frames 13 and 13a–13c: the actions agents may take. Built-in tools run
 * inside LakeSpace; MCP servers supply the rest. A security admin decides
 * which tools agents may call and how each call is approved; an active
 * ACCOUNTADMIN manages the servers.
 */
export function ToolsRegistryPage() {
  const [tab, setTab] = useState<'builtin' | 'mcp'>('mcp')
  const [adding, setAdding] = useState(false)
  const role = useAuthStore((state) => state.auth.user?.activeRole)
  const canManage = role === 'ACCOUNTADMIN'
  const canSetPolicy = SECURITY_ADMINS.has(role ?? '')
  const policies = useQuery({ queryKey: ['tool-policies'], queryFn: () => toolPoliciesApi.list() })
  const servers = useQuery({ queryKey: ['mcp-servers'], queryFn: () => mcpApi.list() })
  const tools = useQuery({ queryKey: ['tools'], queryFn: () => toolsApi.list() })

  return (
    <>
      <Header fixed />
      <Main fixed fluid className='p-0'>
        <PageHeader
          className='shrink-0 px-5 pt-4 pb-2.5'
          title='Tools'
          description='Actions agents may take. Every call asks for consent unless you allow it.'
          actions={canManage ? (
            <Button onClick={() => { setTab('mcp'); setAdding(true) }}>
              <Plus />
              Add MCP server
            </Button>
          ) : undefined}
        />
        <Tabs value={tab} onValueChange={(value) => setTab(value as typeof tab)} className='flex min-h-0 flex-1 flex-col gap-0'>
          <TabsList className='h-8 w-full max-w-full shrink-0 justify-start gap-[18px] overflow-x-auto px-5 [scrollbar-width:none] [&>[role=tab]]:flex-none'>
            <TabsTrigger value='builtin'>
              Built-in
              {policies.data ? <span className='type-caption text-muted-foreground tabular-nums'>{policies.data.builtins.length}</span> : null}
            </TabsTrigger>
            <TabsTrigger value='mcp'>
              MCP servers
              {servers.data ? <span className='type-caption text-muted-foreground tabular-nums'>{servers.data.servers.length}</span> : null}
            </TabsTrigger>
          </TabsList>
          <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-4'>
            <TabsContent value='builtin'>
              <BuiltinToolsTab data={policies.data} loading={policies.isPending} editable={canSetPolicy} />
            </TabsContent>
            <TabsContent value='mcp'>
              <McpServersTab
                servers={servers.data?.servers ?? []}
                tools={tools.data?.tools ?? []}
                policies={policies.data}
                loading={servers.isPending}
                error={servers.error}
                retry={() => void servers.refetch()}
                canManage={canManage}
                onAdd={() => setAdding(true)}
              />
            </TabsContent>
          </div>
        </Tabs>
        {canManage ? <AddMcpServerDialog open={adding} onOpenChange={setAdding} /> : null}
      </Main>
    </>
  )
}
