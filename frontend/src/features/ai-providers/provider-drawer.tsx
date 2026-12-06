import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Cpu, KeyRound, Lock, MoreHorizontal, Pencil, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api-client'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Sheet, SheetContent, SheetFooter } from '@/components/ui/sheet'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DrawerTitleRow, PropertyList } from '@/features/monitoring/components/lake-overlays'
import { StatusBadge } from '@/components/ui/status-badge'
import { IconTile } from '@/features/monitoring/components/lake-kit'

export type DrawerProvider = {
  id: string
  name: string
  type: string
  typeLabel: string
  endpoint: string
  has_api_key: boolean
  is_active: boolean
  agents_enabled?: boolean
  sql_functions_enabled?: boolean
  created_at: string | null
  created_by: string | null
  models: { id: string; name: string; type: string; is_active: boolean }[]
}

/** Official endpoints offered as "<type> default". OpenAI compatible has none. */
const DEFAULT_ENDPOINTS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
}
const CUSTOM = 'custom'

type Usage = {
  summary: {
    activities: number
    failed_activities: number
    p50_duration_ms: number | null
    last_failed_at: string | null
  }
}

function sameEndpoint(a: string, b: string) {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '')
}

function addedOn(value: string | null) {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function errorsLabel(usage: Usage['summary']) {
  if (!usage.activities) return '0%'
  const rate = (usage.failed_activities / usage.activities) * 100
  const percent = `${rate < 1 && rate > 0 ? rate.toFixed(1) : Math.round(rate)}%`
  if (!usage.last_failed_at) return percent
  const at = new Date(usage.last_failed_at).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
  })
  return `${percent} · last at ${at}`
}

/**
 * Frame 60d: a provider's settings drawer. "Turn off" stops every use of the
 * provider, Astro included. The two switches limit an active provider to
 * Astro alone or keep it away from SQL AI functions; the backend enforces both.
 */
export function ProviderDrawer({
  provider,
  open,
  onOpenChange,
  isDefaultProvider,
  onSaved,
  onEditAll,
  onDelete,
}: {
  provider: DrawerProvider
  open: boolean
  onOpenChange: (open: boolean) => void
  isDefaultProvider: boolean
  onSaved: () => Promise<void> | void
  onEditAll: () => void
  onDelete: () => void
}) {
  const officialEndpoint = DEFAULT_ENDPOINTS[provider.type]
  const [name, setName] = useState(provider.name)
  const [endpointChoice, setEndpointChoice] = useState(CUSTOM)
  const [endpoint, setEndpoint] = useState(provider.endpoint)
  const [replacingKey, setReplacingKey] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [agents, setAgents] = useState(provider.agents_enabled !== false)
  const [sqlFunctions, setSqlFunctions] = useState(provider.sql_functions_enabled !== false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setName(provider.name)
    setEndpoint(provider.endpoint)
    setEndpointChoice(
      officialEndpoint && sameEndpoint(provider.endpoint, officialEndpoint) ? 'default' : CUSTOM
    )
    setReplacingKey(false)
    setApiKey('')
    setAgents(provider.agents_enabled !== false)
    setSqlFunctions(provider.sql_functions_enabled !== false)
  }, [provider, officialEndpoint])

  const llmModels = provider.models.filter((model) => model.type === 'llm' || model.type === 'embedding')
  const modelNames = llmModels.map((model) => model.name)
  const usage = useQuery({
    queryKey: ['ai-provider-usage', provider.id, modelNames.join('\u001f')],
    enabled: open && modelNames.length > 0,
    queryFn: () => {
      const params = new URLSearchParams({ days: '7', limit: '1' })
      modelNames.forEach((model) => params.append('models', model))
      return api.get<Usage>(`/monitoring/ai/usage?${params}`)
    },
    retry: false,
  })

  const resolvedEndpoint =
    endpointChoice === 'default' && officialEndpoint ? officialEndpoint : endpoint.trim()

  const save = async (patch: Record<string, unknown>, done: string) => {
    setSaving(true)
    try {
      await api.put(`/ai/providers/${provider.id}`, patch)
      toast.success(done)
      await onSaved()
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save the provider')
      return false
    } finally {
      setSaving(false)
    }
  }

  const handleSave = async () => {
    if (!name.trim() || !resolvedEndpoint) {
      toast.error('Name and endpoint are required')
      return
    }
    const patch: Record<string, unknown> = {
      name: name.trim(),
      endpoint: resolvedEndpoint,
      agents_enabled: agents,
      sql_functions_enabled: sqlFunctions,
    }
    if (replacingKey && apiKey.trim()) patch.api_key = apiKey.trim()
    if (await save(patch, `Provider '${name.trim()}' saved`)) onOpenChange(false)
  }

  const handleTurnOff = async () => {
    if (provider.is_active && isDefaultProvider) {
      toast.error(
        'This provider serves the default assistant model. Choose another default model before turning it off.'
      )
      return
    }
    await save(
      { is_active: !provider.is_active },
      provider.is_active ? `Provider '${provider.name}' turned off` : `Provider '${provider.name}' turned on`
    )
  }

  const usageSummary = usage.data?.summary
  const unavailable = usage.isError ? 'Unavailable' : null
  const added = addedOn(provider.created_at)

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className='sm:max-w-[440px]' aria-describedby={undefined}>
        <DrawerTitleRow
          bordered={false}
          title={provider.name}
          eyebrow={`${provider.typeLabel} · ${provider.is_active ? 'active' : 'off'}`}
          tile={<IconTile icon={Cpu} tone={provider.is_active ? 'lake' : 'slate'} />}
          actions={
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant='ghost' size='icon-sm' aria-label={`More actions for ${provider.name}`}>
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end' className='rounded-lg'>
                <DropdownMenuItem onClick={onEditAll}>
                  <Pencil />
                  Edit type and parameters
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant='destructive' onClick={onDelete}>
                  <Trash2 />
                  Delete provider
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          }
        />
        <Tabs defaultValue='settings' className='flex min-h-0 flex-1 flex-col gap-0'>
          <TabsList indicatorVariant='underline' className='w-full px-4'>
            <TabsTrigger value='settings'>Settings</TabsTrigger>
            <TabsTrigger value='models'>
              Models <span className='text-muted-foreground'>{provider.models.length}</span>
            </TabsTrigger>
            <TabsTrigger value='usage'>Usage</TabsTrigger>
          </TabsList>
          <TabsContent
            value='settings'
            className='flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-[18px]'
          >
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='provider-drawer-name'>Name</Label>
              <Input id='provider-drawer-name' value={name} onChange={(event) => setName(event.target.value)} />
            </div>
            <div className='flex flex-col gap-2 rounded-xl border border-border px-3.5 py-3'>
              <div className='flex items-center gap-2'>
                <span className='flex-1 type-body-medium text-foreground'>API key</span>
                {provider.has_api_key ? (
                  <StatusBadge tone='success'>Stored</StatusBadge>
                ) : (
                  <StatusBadge tone='neutral'>Not set</StatusBadge>
                )}
              </div>
              {replacingKey ? (
                <Input
                  aria-label='New API key'
                  type='password'
                  autoComplete='off'
                  placeholder='Paste the new key'
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                />
              ) : (
                <div className='flex h-7 items-center gap-1.5 rounded-lg bg-muted px-2.5 text-muted-foreground'>
                  <Lock aria-hidden='true' className='size-[13px] shrink-0' />
                  <span className='truncate type-mono'>
                    {provider.has_api_key ? '••••••••••••••••' : 'No key stored'}
                  </span>
                </div>
              )}
              <p className='max-w-[360px] type-caption text-muted-foreground'>
                {replacingKey
                  ? 'Replaces the stored key when you save.'
                  : `${provider.created_by && added ? `Added by ${provider.created_by} on ${added}. ` : ''}The key is encrypted and cannot be shown or copied.`}
              </p>
              {!replacingKey ? (
                <Button variant='outline' size='sm' className='self-start' onClick={() => setReplacingKey(true)}>
                  <KeyRound />
                  Replace key
                </Button>
              ) : null}
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='provider-drawer-endpoint'>Endpoint</Label>
              <Select value={officialEndpoint ? endpointChoice : CUSTOM} onValueChange={setEndpointChoice}>
                <SelectTrigger id='provider-drawer-endpoint' className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {officialEndpoint ? (
                    <SelectItem value='default'>{provider.typeLabel} default</SelectItem>
                  ) : null}
                  <SelectItem value={CUSTOM}>Custom endpoint</SelectItem>
                </SelectContent>
              </Select>
              {endpointChoice === CUSTOM || !officialEndpoint ? (
                <Input
                  aria-label='Endpoint address'
                  className='type-mono'
                  value={endpoint}
                  onChange={(event) => setEndpoint(event.target.value)}
                />
              ) : null}
            </div>
            {/* kit toggleRow: each row is its own body child, hugging its text. */}
            <label className='flex items-center gap-3'>
              <span className='flex min-w-0 flex-1 flex-col'>
                <span className='type-body text-foreground'>Agents can use this provider</span>
                <span className='type-caption text-muted-foreground'>
                  Astro can always use the default provider
                </span>
              </span>
              <Switch checked={agents} onCheckedChange={setAgents} />
            </label>
            <label className='flex items-center gap-3'>
              <span className='flex-1 type-body text-foreground'>SQL AI functions can use this provider</span>
              <Switch checked={sqlFunctions} onCheckedChange={setSqlFunctions} />
            </label>
            <Separator />
            <PropertyList
              keyWidth={110}
              items={[
                {
                  label: 'Calls · 7 d',
                  value: unavailable ?? usageSummary?.activities.toLocaleString('en-US') ?? (modelNames.length ? '' : '0'),
                },
                { label: 'Errors', value: unavailable ?? (usageSummary ? errorsLabel(usageSummary) : '') },
                {
                  label: 'p50 latency',
                  value:
                    unavailable ??
                    (usageSummary?.p50_duration_ms != null
                      ? `${(usageSummary.p50_duration_ms / 1000).toFixed(1)} s`
                      : ''),
                },
              ]}
            />
          </TabsContent>
          <TabsContent value='models' className='min-h-0 flex-1 overflow-y-auto px-[18px] py-2'>
            {provider.models.length === 0 ? (
              <p className='py-3 type-body text-muted-foreground'>No models on this provider yet.</p>
            ) : (
              provider.models.map((model) => (
                <div key={model.id} className='flex min-h-[34px] items-center justify-between gap-2 border-b border-border'>
                  <span className='type-mono text-foreground'>{model.name}</span>
                  <StatusBadge tone={model.is_active ? 'success' : 'neutral'}>
                    {model.is_active ? 'Active' : 'Off'}
                  </StatusBadge>
                </div>
              ))
            )}
          </TabsContent>
          <TabsContent value='usage' className='flex flex-col gap-2 px-[18px] py-[18px] type-body'>
            <p className='text-muted-foreground'>
              Counts cover Astro, agents and SQL AI functions that used this provider's models in the past seven days.
            </p>
            <a className='self-start text-lake underline' href='/monitoring/ai'>
              Open AI Monitoring
            </a>
          </TabsContent>
        </Tabs>
        <SheetFooter className='flex-row items-center justify-between border-t border-border'>
          <Button variant='ghost' onClick={handleTurnOff} disabled={saving}>
            {provider.is_active ? 'Turn off' : 'Turn on'}
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            Save
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
