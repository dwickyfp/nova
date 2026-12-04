import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { FileText, Search } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { cn } from '@/lib/utils'
import { Command as CommandPrimitive } from 'cmdk'
import {
  docsLink,
  docsPages,
  docsPath,
  docsSections,
  searchDocs,
  type DocsPage,
} from './content'

const groupClass =
  'p-0 **:[[cmdk-group-heading]]:flex **:[[cmdk-group-heading]]:h-7 **:[[cmdk-group-heading]]:items-center **:[[cmdk-group-heading]]:px-2.5 **:[[cmdk-group-heading]]:py-0 **:[[cmdk-group-heading]]:type-caption **:[[cmdk-group-heading]]:font-normal **:[[cmdk-group-heading]]:text-muted-foreground'
const itemClass =
  "h-7 gap-2 rounded-sm px-2 py-0 type-body text-foreground data-[selected=true]:bg-muted data-[selected=true]:text-foreground max-sm:min-h-11 [&_svg:not([class*='size-'])]:size-3.5"

const sectionTitle = new Map(docsSections.map((s) => [s.id, s.title]))

export function DocsSearch({ className }: { className?: string }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const navigate = useNavigate()

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target
      const typing =
        target instanceof Element &&
        target.closest('input, textarea, [contenteditable="true"]') !== null
      if ((event.key === 'k' && (event.metaKey || event.ctrlKey)) || (event.key === '/' && !typing)) {
        event.preventDefault()
        setOpen((value) => !value)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const hits = useMemo(() => searchDocs(query), [query])
  const suggestions = useMemo(
    () => docsSections.map((section) => section.pages[0]).filter(Boolean),
    [],
  )

  function go(page: DocsPage, hash?: string) {
    setOpen(false)
    setQuery('')
    void navigate({ ...docsLink(page), hash })
  }

  return (
    <>
      <button
        type='button'
        onClick={() => setOpen(true)}
        aria-keyshortcuts='Meta+K Control+K /'
        className={cn(
          'flex h-[26px] w-[220px] min-w-0 shrink items-center gap-1.5 rounded-(--radius-nav) border border-shell bg-surface ps-2 pe-[5px] text-start transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
          className,
        )}
      >
        <Search className='size-[13px] shrink-0 text-muted-foreground' aria-hidden />
        <span className='min-w-0 flex-1 truncate type-body text-muted-foreground max-sm:sr-only'>Search docs</span>
        <kbd className='hidden h-4 shrink-0 items-center rounded-xs bg-muted px-[5px] font-sans type-caption text-muted-foreground sm:inline-flex'>
          ⌘K
        </kbd>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        {/* Same overlay as 80 Command menu: 600 wide, 120 from the top. */}
        <DialogContent
          placement='center'
          showCloseButton={false}
          className='top-[120px] flex max-h-[min(560px,calc(100dvh-140px))] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-[600px] data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100'
        >
          <DialogTitle className='sr-only'>Search docs</DialogTitle>
          <DialogDescription className='sr-only'>
            {`Search ${docsPages.length} documentation pages`}
          </DialogDescription>
          <Command shouldFilter={false} loop className='min-h-0 flex-1 rounded-none bg-transparent'>
            <div className='flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border px-4'>
              <Search aria-hidden className='size-4 shrink-0 text-muted-foreground' />
              <CommandPrimitive.Input
                data-slot='command-input'
                placeholder='Search, for example "create user" or "stage"'
                value={query}
                onValueChange={setQuery}
                className='h-full min-w-0 flex-1 bg-transparent type-body text-foreground outline-hidden placeholder:text-muted-foreground'
              />
              <kbd className='inline-flex h-4 shrink-0 items-center rounded-xs bg-muted px-[5px] font-sans type-caption text-muted-foreground'>
                esc
              </kbd>
            </div>
            <CommandList className='max-h-none min-h-0 flex-1 scroll-py-1.5 p-1.5'>
              {query.trim() === '' ? (
                <CommandGroup heading='Start with a section' className={groupClass}>
                  {suggestions.map((page) => (
                    <CommandItem
                      key={docsPath(page)}
                      value={docsPath(page)}
                      onSelect={() => go(page)}
                      className={itemClass}
                    >
                      <FileText aria-hidden />
                      <span className='truncate'>{sectionTitle.get(page.section)}</span>
                      <span className='ms-auto truncate type-caption text-muted-foreground'>{page.title}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : (
                <>
                  <CommandEmpty className='py-8 text-center type-body text-muted-foreground'>
                    No page mentions “{query.trim()}”. Try a shorter or different word.
                  </CommandEmpty>
                  {hits.length > 0 && (
                    <CommandGroup
                      heading={`${hits.length} result${hits.length === 1 ? '' : 's'}`}
                      className={groupClass}
                    >
                      {hits.map(({ page, heading, snippet }) => (
                        <CommandItem
                          key={docsPath(page)}
                          value={docsPath(page)}
                          onSelect={() => go(page, heading?.id)}
                          className={cn(itemClass, 'h-auto flex-col items-start gap-0.5 py-1.5')}
                        >
                          <span className='flex w-full items-center gap-2'>
                            <FileText className='shrink-0' aria-hidden />
                            <span className='truncate type-body-medium'>{page.title}</span>
                            <span className='ms-auto shrink-0 type-caption text-muted-foreground'>
                              {sectionTitle.get(page.section)}
                            </span>
                          </span>
                          {heading && (
                            <span className='ps-[22px] type-caption text-foreground'>{heading.text}</span>
                          )}
                          <span className='line-clamp-2 ps-[22px] type-caption text-muted-foreground'>{snippet}</span>
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  )}
                </>
              )}
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>
    </>
  )
}
