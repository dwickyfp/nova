import React from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Command as CommandPrimitive } from 'cmdk'
import {
  CornerDownLeft,
  FileCode,
  Laptop,
  MessageSquare,
  Moon,
  PanelLeft,
  PlugZap,
  Search,
  Sun,
  Table,
  Terminal,
} from 'lucide-react'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { useSearch } from '@/context/search-provider'
import { useTheme } from '@/context/theme-provider'
import { ASK_ASTRO_EVENT } from '@/features/assistant/assistant-provider'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { sidebarData } from './layout/data/sidebar-data'
import { openShellDialog, ShellDialogs } from './layout/shell-dialogs'

type TableResult = { catalog: string; database: string; name: string; kind: string; label: string }
type FileResult = { id: string; name: string; path: string }
export type SearchResults = { query: string; tables: TableResult[]; files: FileResult[] }

/** Tables the caller's role lists and the caller's own files (frame 80). */
export const globalSearchApi = {
  search: (q: string, signal?: AbortSignal) =>
    api.get<SearchResults>(`/search?q=${encodeURIComponent(q)}`, signal),
}

/** SPEC Kbd: 16 high, padding 0 5, radius 5, Caption muted on bg/muted. */
function Kbd({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <kbd
      className={`inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-[5px] bg-muted px-[5px] font-sans type-caption text-muted-foreground ${className ?? ''}`}
    >
      {children}
    </kbd>
  )
}

// 80 Command menu: group labels are Caption muted in a 28 px row (padding
// 0 10); items are SPEC Menu items (28 high, padding 0 8, gap 8, radius 6,
// 14 px muted icon, Body); the highlighted item is bg/muted with ↵ on the right.
const groupClass =
  'p-0 pb-px **:[[cmdk-group-items]]:flex **:[[cmdk-group-items]]:flex-col **:[[cmdk-group-items]]:gap-px **:[[cmdk-group-heading]]:flex **:[[cmdk-group-heading]]:h-7 **:[[cmdk-group-heading]]:items-center **:[[cmdk-group-heading]]:px-2.5 **:[[cmdk-group-heading]]:py-0 **:[[cmdk-group-heading]]:type-caption **:[[cmdk-group-heading]]:font-normal **:[[cmdk-group-heading]]:text-muted-foreground'
const itemClass =
  "group/item h-7 gap-2 rounded-sm px-2 py-0 type-body text-foreground data-[selected=true]:bg-muted data-[selected=true]:text-foreground max-sm:h-11 [&_svg:not([class*='size-'])]:size-3.5 [&_svg]:text-muted-foreground"
// SPEC "Menu item / described": 40 high, gap 10, a 26 px tile, Body/Medium
// over a Caption description, an 18 px Kbd.
const describedClass =
  'group/item h-10 gap-2.5 rounded-sm px-2 py-0 data-[selected=true]:bg-muted max-sm:h-12'

function EnterHint() {
  return (
    <CornerDownLeft
      aria-hidden='true'
      className='ms-auto size-3 text-muted-foreground opacity-0 group-data-[selected=true]/item:opacity-100'
    />
  )
}

/** Every word of the query appears in the text (pages and settings). */
export function matches(text: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const haystack = text.toLowerCase()
  return words.every((word) => haystack.includes(word))
}

function useDebounced(value: string, delay = 150) {
  const [debounced, setDebounced] = React.useState(value)
  React.useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(timer)
  }, [value, delay])
  return debounced
}

/** A new SQL file that reads ``table``, named after it and opened in the editor. */
async function newQueryOn(table: TableResult): Promise<string> {
  const base = table.name.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60) || 'query'
  const tree = await api.get<{ entries: Array<{ name: string; parent_path: string }> }>('/workspaces/tree')
  const taken = new Set(tree.entries.filter((entry) => entry.parent_path === '').map((entry) => entry.name.toLowerCase()))
  let name = `${base}.sql`
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}-${n}.sql`
  const content = `SELECT *\nFROM ${table.catalog === 'default_catalog' ? '' : `${table.catalog}.`}${table.database}.${table.name}\nLIMIT 100;\n`
  const created = await api.post<{ entry: { id: string } }>('/workspaces/files', { name, parent_path: '', content })
  return created.entry.id
}

export function CommandMenu() {
  const navigate = useNavigate()
  const { setTheme } = useTheme()
  const { open, setOpen } = useSearch()
  const epoch = useAuthStore((state) => state.securityEpoch)
  const [query, setQuery] = React.useState('')
  const term = useDebounced(query.trim())
  const newTab = React.useRef(false)

  const results = useQuery({
    queryKey: ['global-search', epoch, term],
    queryFn: ({ signal }) => globalSearchApi.search(term, signal),
    enabled: open && term.length >= 2,
    staleTime: 30_000,
    retry: false,
  })
  const tables = term.length >= 2 ? (results.data?.tables ?? []) : []
  const files = term.length >= 2 ? (results.data?.files ?? []) : []
  const typed = query.trim()

  const runCommand = React.useCallback(
    (command: () => unknown) => {
      setOpen(false)
      setQuery('')
      command()
    },
    [setOpen]
  )
  const go = (href: string, external = false) => {
    if (external || newTab.current) window.open(href, '_blank', 'noopener')
    else void navigate({ href })
  }
  const askAstro = () =>
    runCommand(() =>
      window.dispatchEvent(
        new CustomEvent(ASK_ASTRO_EVENT, {
          detail: tables[0] ? `Tell me about ${tables[0].label}.` : `Tell me about ${typed}.`,
        })
      )
    )
  // A query reads a data object, so the action exists only when a table, view
  // or materialized view matched; a page or setting never offers it.
  const queryTable = tables[0]
  const newQuery = () => {
    if (!queryTable) return
    runCommand(() =>
      void newQueryOn(queryTable).then((id) => go(`/workspaces?file=${encodeURIComponent(id)}`))
    )
  }

  const pageGroups = [
    { key: 'go', title: 'Go to', items: [...sidebarData.top, ...sidebarData.bottom] },
    ...sidebarData.sections,
  ]
    .map((group) => ({ ...group, items: group.items.filter((item) => !typed || matches(`${group.title} ${item.title}`, typed)) }))
    .filter((group) => group.items.length > 0)
  const settings = [
    { id: 'light', label: 'Light', icon: Sun, run: () => setTheme('light') },
    { id: 'dark', label: 'Dark', icon: Moon, run: () => setTheme('dark') },
    { id: 'system', label: 'System', icon: Laptop, run: () => setTheme('system') },
    { id: 'customize', label: 'Customize sidebar', icon: PanelLeft, run: () => openShellDialog('customize-sidebar') },
    { id: 'connection', label: 'Connection details', icon: PlugZap, run: () => openShellDialog('connection-details') },
  ].filter((item) => !typed || matches(`Theme settings ${item.label}`, typed))

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) setQuery('')
          setOpen(next)
        }}
      >
        {/* 600 wide, 120 from the top, dialog radius and shadow (80). */}
        <DialogContent
          placement='center'
          showCloseButton={false}
          className='top-[120px] flex max-h-[min(560px,calc(100dvh-140px))] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-[600px] data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100'
        >
          <DialogTitle className='sr-only'>Search</DialogTitle>
          <DialogDescription className='sr-only'>
            Find tables, your files, pages and settings.
          </DialogDescription>
          <Command
            className='min-h-0 flex-1 rounded-none bg-transparent'
            loop
            shouldFilter={false}
            onKeyDown={(event) => {
              newTab.current = event.key === 'Enter' && (event.metaKey || event.ctrlKey)
              if (typed && event.altKey && !event.metaKey && !event.ctrlKey) {
                if (event.code === 'KeyN') {
                  event.preventDefault()
                  askAstro()
                } else if (event.code === 'KeyQ') {
                  event.preventDefault()
                  newQuery()
                }
              }
            }}
          >
            <div className='flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border px-4'>
              <Search aria-hidden='true' className='size-4 shrink-0 text-muted-foreground' />
              <CommandPrimitive.Input
                data-slot='command-input'
                placeholder='Search tables, files and pages'
                value={query}
                onValueChange={setQuery}
                className='h-full min-w-0 flex-1 bg-transparent type-body text-foreground outline-hidden placeholder:text-muted-foreground'
              />
              <Kbd>esc</Kbd>
            </div>
            <CommandList className='max-h-none min-h-0 flex-1 scroll-py-1.5 p-1.5'>
              <CommandEmpty className='py-8 text-center type-body text-muted-foreground'>
                {results.isFetching ? 'Searching…' : 'Nothing matches.'}
              </CommandEmpty>
              {tables.length ? (
                <CommandGroup heading='Tables' className={groupClass}>
                  {tables.map((table) => (
                    <CommandItem
                      key={`${table.catalog}.${table.database}.${table.name}`}
                      value={`table ${table.catalog}.${table.database}.${table.name}`}
                      className={itemClass}
                      onSelect={() =>
                        runCommand(() =>
                          go(
                            `/database-explorer?${new URLSearchParams({ catalog: table.catalog, database: table.database, object: table.name })}`
                          )
                        )
                      }
                    >
                      <Table aria-hidden='true' />
                      <span className='min-w-0 flex-1 truncate'>{table.label}</span>
                      <EnterHint />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {files.length ? (
                <CommandGroup heading='Files' className={groupClass}>
                  {files.map((file) => (
                    <CommandItem
                      key={file.id}
                      value={`file ${file.id}`}
                      className={itemClass}
                      onSelect={() => runCommand(() => go(`/workspaces?file=${encodeURIComponent(file.id)}`))}
                    >
                      <FileCode aria-hidden='true' />
                      <span className='min-w-0 flex-1 truncate'>{file.name}</span>
                      <EnterHint />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {pageGroups.map((group) => (
                <CommandGroup key={group.key} heading={group.title} className={groupClass}>
                  {group.items.map((navItem) => (
                    <CommandItem
                      key={String(navItem.url)}
                      value={`page ${group.title} ${navItem.title}`}
                      className={itemClass}
                      onSelect={() => runCommand(() => go(String(navItem.url), !!navItem.newTab))}
                    >
                      <navItem.icon aria-hidden='true' />
                      <span className='min-w-0 flex-1 truncate'>{navItem.title}</span>
                      <EnterHint />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ))}
              {settings.length ? (
                <CommandGroup heading='Settings' className={groupClass}>
                  {settings.map((item) => (
                    <CommandItem key={item.id} value={`setting ${item.id}`} className={itemClass} onSelect={() => runCommand(item.run)}>
                      <item.icon aria-hidden='true' />
                      <span className='flex-1'>{item.label}</span>
                      <EnterHint />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {typed.length >= 2 ? (
                <CommandGroup heading='Actions' className={groupClass}>
                  {(
                    [
                      ['ask', `Ask Astro about ${typed}`, tables.length ? 'Opens Astro with this table in context' : 'Opens Astro with your question', MessageSquare, 'N', askAstro],
                      ...(queryTable
                        ? [['query', `New query on ${queryTable.label}`, 'Opens the SQL editor', Terminal, 'Q', newQuery] as const]
                        : []),
                    ] as const
                  ).map(([id, label, description, Icon, key, run]) => (
                    <CommandItem key={id} value={`action ${id}`} className={describedClass} onSelect={run} aria-keyshortcuts={`Alt+${key}`}>
                      <span aria-hidden='true' className='flex size-[26px] shrink-0 items-center justify-center rounded-[7px] border border-border bg-surface [&_svg]:size-3.5 [&_svg]:text-ink-secondary'>
                        <Icon />
                      </span>
                      <span className='flex min-w-0 flex-1 flex-col'>
                        <span className='truncate type-body-medium text-foreground'>{label}</span>
                        <span className='truncate type-caption text-muted-foreground'>{description}</span>
                      </span>
                      <Kbd className='size-[18px] px-0'>{key}</Kbd>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
            </CommandList>
            <div className='flex h-9 shrink-0 items-center gap-3.5 border-t border-border bg-subtle px-4 max-sm:hidden'>
              <span className='flex items-center gap-1.5 type-caption text-muted-foreground'>
                <Kbd>↑↓</Kbd>
                Move
              </span>
              <span className='flex items-center gap-1.5 type-caption text-muted-foreground'>
                <Kbd>↵</Kbd>
                Open
              </span>
              <span className='flex items-center gap-1.5 type-caption text-muted-foreground'>
                <Kbd>⌘↵</Kbd>
                Open in new tab
              </span>
            </div>
          </Command>
        </DialogContent>
      </Dialog>
      <ShellDialogs />
    </>
  )
}
