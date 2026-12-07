import { Toaster as Sonner, ToasterProps } from 'sonner'
import { CircleCheck, CircleX, Info, TriangleAlert } from 'lucide-react'
import { useTheme } from '@/context/theme-provider'

// SPEC "Toast": 340 wide, padding 0 10 0 14, gap 10, radius 12, white with a
// 1 px border/default edge and the popover shadow. A 16 px status icon, a
// Body/Medium title over a Caption muted body, and a 14 px close at the end.
export function Toaster({ ...props }: ToasterProps) {
  const { theme = 'system' } = useTheme()

  return (
    <Sonner
      theme={theme as ToasterProps['theme']}
      className='toaster group [&_div[data-content]]:w-full'
      style={
        {
          '--width': '340px',
          '--normal-bg': 'var(--popover)',
          '--normal-text': 'var(--popover-foreground)',
          '--normal-border': 'var(--border)',
          '--border-radius': 'var(--radius-card)',
        } as React.CSSProperties
      }
      icons={{
        success: <CircleCheck className='size-4 text-status-success' />,
        error: <CircleX className='size-4 text-status-danger' />,
        warning: <TriangleAlert className='size-4 text-status-warning' />,
        info: <Info className='size-4 text-status-info' />,
      }}
      closeButton
      toastOptions={{
        classNames: {
          toast:
            'min-h-[50px] gap-2.5! py-2! ps-3.5! pe-2.5! shadow-md! font-sans!',
          icon: 'm-0! size-4!',
          content: 'gap-0!',
          closeButton:
            'static! order-last ms-auto size-3.5! shrink-0 transform-none! rounded-xs! border-0! bg-transparent! text-muted-foreground! hover:text-foreground! [&>svg]:size-3.5!',
          title: 'type-body-medium! text-foreground',
          description: 'type-caption! text-muted-foreground!',
        },
      }}
      {...props}
    />
  )
}
