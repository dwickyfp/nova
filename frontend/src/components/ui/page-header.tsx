import { cn } from '@/lib/utils'

type PageHeaderProps = Omit<React.ComponentProps<'div'>, 'title'> & {
  title: React.ReactNode
  description?: React.ReactNode
  /** Page-level actions, aligned to the trailing edge. */
  actions?: React.ReactNode
  /** A small secondary back button before the title, on detail pages. */
  back?: React.ReactNode
  /** A 28 px icon tile before the title. */
  leading?: React.ReactNode
  /** A status badge after the title. */
  badge?: React.ReactNode
}

// SPEC page header (kit.mjs `header`): optional back button and icon tile,
// then the title (Title/Page, badge 8 px after it) over a Caption
// description, and the actions on the right. Gap 10, vertically centred.
// The design's header ends 14 px below and the body starts 4 px further,
// so 2 px of bottom padding turns a page's 16 px gap into the 18 it draws.
// Inside the layout <Header> that header's 14 px bottom padding and the body's
// 4 px top padding already make the 18, so the extra 2 px is dropped there.
function PageHeader({
  title,
  description,
  actions,
  back,
  leading,
  badge,
  className,
  children,
  ...props
}: PageHeaderProps) {
  return (
    <div
      data-slot='page-header'
      className={cn(
        'flex flex-col gap-2.5 pb-0.5 [header>&]:pb-0 sm:flex-row sm:items-center sm:justify-between',
        className
      )}
      {...props}
    >
      <div className='flex min-w-0 flex-1 items-center gap-2.5'>
        {back}
        {leading}
        <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
          <div className='flex min-w-0 items-center gap-2'>
            <h1 className='truncate type-title-page text-foreground'>{title}</h1>
            {badge}
          </div>
          {description ? (
            <p className='type-caption text-muted-foreground'>{description}</p>
          ) : null}
          {children}
        </div>
      </div>
      {actions ? (
        <div className='flex shrink-0 flex-wrap items-center gap-2'>{actions}</div>
      ) : null}
    </div>
  )
}

export { PageHeader }
