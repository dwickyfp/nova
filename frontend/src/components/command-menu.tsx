import React from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Command as CommandPrimitive } from 'cmdk'
import { CornerDownLeft, Laptop, Moon, Search, Sun } from 'lucide-react'
import { useSearch } from '@/context/search-provider'
import { useTheme } from '@/context/theme-provider'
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

/** SPEC Kbd: 16 high, padding 0 5, radius 5, Caption muted on bg/muted. */
function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className='inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-[5px] bg-muted px-[5px] font-sans type-caption text-muted-foreground'>
      {children}
    </kbd>
  )
}

// 80 Command menu: group labels are Caption muted in a 28 px row (padding
// 0 10); items are SPEC Menu items (28 high, padding 0 8, gap 8, radius 6,
// 14 px muted icon, Body); the highlighted item is bg/muted with ↵ on the right.
const groupClass =
  'p-0 **:[[cmdk-group-heading]]:flex **:[[cmdk-group-heading]]:h-7 **:[[cmdk-group-heading]]:items-center **:[[cmdk-group-heading]]:px-2.5 **:[[cmdk-group-heading]]:py-0 **:[[cmdk-group-heading]]:type-caption **:[[cmdk-group-heading]]:font-normal **:[[cmdk-group-heading]]:text-muted-foreground'
const itemClass =
  "group/item h-7 gap-2 rounded-sm px-2 py-0 type-body text-foreground data-[selected=true]:bg-muted data-[selected=true]:text-foreground max-sm:h-11 [&_svg:not([class*='size-'])]:size-3.5"

function EnterHint() {
  return (
    <CornerDownLeft
      aria-hidden='true'
      className='ms-auto size-3 text-muted-foreground opacity-0 group-data-[selected=true]/item:opacity-100'
    />
  )
}

export function CommandMenu() {
  const navigate = useNavigate()
  const { setTheme } = useTheme()
  const { open, setOpen } = useSearch()

  const runCommand = React.useCallback(
    (command: () => unknown) => {
      setOpen(false)
      command()
    },
    [setOpen]
  )

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {/* 600 wide, 120 from the top, dialog radius and shadow (80). */}
      <DialogContent
        placement='center'
        showCloseButton={false}
        className='top-[120px] flex max-h-[min(560px,calc(100dvh-140px))] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-[600px] data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100'
      >
        <DialogTitle className='sr-only'>Search</DialogTitle>
        <DialogDescription className='sr-only'>
          Go to a page or change the theme.
        </DialogDescription>
        <Command className='min-h-0 flex-1 rounded-none bg-transparent' loop>
          <div className='flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border px-4'>
            <Search aria-hidden='true' className='size-4 shrink-0 text-muted-foreground' />
            <CommandPrimitive.Input
              data-slot='command-input'
              placeholder='Search pages and settings'
              className='h-full min-w-0 flex-1 bg-transparent type-body text-foreground outline-hidden placeholder:text-muted-foreground'
            />
            <Kbd>esc</Kbd>
          </div>
          <CommandList className='max-h-none min-h-0 flex-1 scroll-py-1.5 p-1.5'>
            <CommandEmpty className='py-8 text-center type-body text-muted-foreground'>
              No pages or settings match.
            </CommandEmpty>
            {[
              {
                key: 'go',
                title: 'Go to',
                items: [...sidebarData.top, ...sidebarData.bottom],
              },
              ...sidebarData.sections,
            ].map((group) => (
              <CommandGroup key={group.key} heading={group.title} className={groupClass}>
                {group.items.map((navItem) => (
                  <CommandItem
                    key={String(navItem.url)}
                    value={`${group.title} ${navItem.title}`}
                    className={itemClass}
                    onSelect={() => {
                      runCommand(() =>
                        navItem.newTab
                          ? window.open(String(navItem.url), '_blank', 'noopener')
                          : navigate({ to: navItem.url })
                      )
                    }}
                  >
                    <navItem.icon aria-hidden='true' />
                    <span className='min-w-0 flex-1 truncate'>{navItem.title}</span>
                    <EnterHint />
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
            <CommandGroup heading='Theme' className={groupClass}>
              <CommandItem className={itemClass} onSelect={() => runCommand(() => setTheme('light'))}>
                <Sun aria-hidden='true' />
                <span className='flex-1'>Light</span>
                <EnterHint />
              </CommandItem>
              <CommandItem className={itemClass} onSelect={() => runCommand(() => setTheme('dark'))}>
                <Moon aria-hidden='true' />
                <span className='flex-1'>Dark</span>
                <EnterHint />
              </CommandItem>
              <CommandItem className={itemClass} onSelect={() => runCommand(() => setTheme('system'))}>
                <Laptop aria-hidden='true' />
                <span className='flex-1'>System</span>
                <EnterHint />
              </CommandItem>
            </CommandGroup>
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
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  )
}
