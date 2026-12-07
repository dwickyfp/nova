import * as React from 'react'
import * as TabsPrimitive from '@radix-ui/react-tabs'
import { cn } from '@/lib/utils'

function Tabs({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-slot='tabs'
      className={cn('flex flex-col gap-2', className)}
      {...props}
    />
  )
}

function TabsList({
  className,
  children,
  indicatorVariant = 'underline',
  ref: forwardedRef,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> & {
  indicatorVariant?: 'pill' | 'underline'
}) {
  const listRef = React.useRef<HTMLDivElement>(null)
  const [indicator, setIndicator] = React.useState<{
    x: number
    y: number
    width: number
    height: number
    radius: string
  } | null>(null)

  React.useImperativeHandle(
    forwardedRef,
    () => listRef.current as HTMLDivElement
  )

  const updateIndicator = React.useCallback(() => {
    const list = listRef.current
    const activeTab = list?.querySelector<HTMLElement>(
      '[role="tab"][data-state="active"]'
    )

    if (!list || !activeTab) {
      setIndicator(null)
      return
    }

    const listRect = list.getBoundingClientRect()
    const tabRect = activeTab.getBoundingClientRect()
    const nextIndicator = {
      x: tabRect.left - listRect.left + list.scrollLeft,
      y:
        (indicatorVariant === 'underline' ? tabRect.bottom - 2 : tabRect.top) -
        listRect.top +
        list.scrollTop,
      width: tabRect.width,
      height: indicatorVariant === 'underline' ? 2 : tabRect.height,
      radius:
        indicatorVariant === 'underline'
          ? '0px'
          : window.getComputedStyle(activeTab).borderRadius,
    }

    setIndicator((current) =>
      current &&
      current.x === nextIndicator.x &&
      current.y === nextIndicator.y &&
      current.width === nextIndicator.width &&
      current.height === nextIndicator.height &&
      current.radius === nextIndicator.radius
        ? current
        : nextIndicator
    )
  }, [indicatorVariant])

  React.useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return

    updateIndicator()

    const mutationObserver = new MutationObserver(updateIndicator)
    mutationObserver.observe(list, {
      attributes: true,
      childList: true,
      subtree: true,
      attributeFilter: ['data-state'],
    })

    const resizeObserver = new ResizeObserver(updateIndicator)
    resizeObserver.observe(list)
    list
      .querySelectorAll<HTMLElement>('[role="tab"]')
      .forEach((tab) => resizeObserver.observe(tab))
    list.addEventListener('scroll', updateIndicator, { passive: true })

    return () => {
      mutationObserver.disconnect()
      resizeObserver.disconnect()
      list.removeEventListener('scroll', updateIndicator)
    }
  }, [children, updateIndicator])

  return (
    <TabsPrimitive.List
      ref={listRef}
      data-slot='tabs-list'
      data-variant={indicatorVariant}
      className={cn(
        // underline: LakeSpace Tab (SPEC.md › Tab): 32 high, 2 px ink underline,
        // a bottom border/default line under the strip. pill: Segment (SPEC.md ›
        // Segment): 22 high items on a muted r7 track, the active one white with a
        // 1 px soft shadow.
        indicatorVariant === 'underline'
          ? 'group/tabs relative isolate inline-flex h-8 w-fit items-stretch justify-start gap-[18px] border-b border-border text-ink-secondary'
          : 'group/tabs relative isolate inline-flex h-[26px] w-fit items-center justify-center gap-0.5 rounded-(--radius-nav) bg-muted p-0.5 text-ink-secondary',
        className
      )}
      {...props}
    >
      {indicator && (
        <span
          aria-hidden='true'
          data-slot='tabs-indicator'
          className={cn(
            'pointer-events-none absolute left-0 top-0 z-0 transition-[transform,width,height] duration-200 ease-out motion-reduce:transition-none',
            indicatorVariant === 'underline'
              ? 'bg-ink'
              : 'bg-surface shadow-[0_1px_2px_rgba(24,24,27,0.08)]'
          )}
          style={{
            width: indicator.width,
            height: indicator.height,
            borderRadius: indicator.radius,
            transform: `translate3d(${indicator.x}px, ${indicator.y}px, 0)`,
          }}
        />
      )}
      {children}
    </TabsPrimitive.List>
  )
}

// The active underline Tab draws its 2 px border inside the 32 px box (SPEC
// "Tab · State=Active"), so its label sits 1 px higher than the others.
function TabsTrigger({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot='tabs-trigger'
      className={cn(
        "relative z-10 inline-flex items-center justify-center gap-[5px] whitespace-nowrap bg-transparent text-ink-secondary transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 hover:text-foreground data-[state=active]:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 group-data-[variant=underline]/tabs:h-8 group-data-[variant=underline]/tabs:type-body group-data-[variant=underline]/tabs:data-[state=active]:type-body-medium group-data-[variant=underline]/tabs:data-[state=active]:pb-0.5 group-data-[variant=pill]/tabs:h-[22px] group-data-[variant=pill]/tabs:rounded-sm group-data-[variant=pill]/tabs:px-2 group-data-[variant=pill]/tabs:type-caption group-data-[variant=pill]/tabs:data-[state=active]:type-caption-medium",
        className
      )}
      {...props}
    />
  )
}

function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot='tabs-content'
      className={cn('flex-1 outline-none', className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent }
