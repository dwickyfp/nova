'use client'

import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { XIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot='dialog' {...props} />
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot='dialog-trigger' {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot='dialog-portal' {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot='dialog-close' {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot='dialog-overlay'
      className={cn(
        'fixed inset-0 z-50 bg-[var(--scrim-dialog)] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0',
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  placement = 'anchored',
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  /**
   * `anchored` (the default) puts the dialog 120 px from the top from the sm
   * breakpoint up, as the design's dialog() helper does, and keeps it inside
   * the viewport. `top` anchors a tall wizard 56 px from the top. `center`
   * centres it vertically.
   */
  placement?: 'anchored' | 'center' | 'top'
}) {
  return (
    <DialogPortal data-slot='dialog-portal'>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot='dialog-content'
        // A dialog that sets its own zero padding lays out header and footer
        // itself, so their full-bleed negative margins are switched off.
        data-flush={/(^|\s)(p|px)-0(\s|$)/.test(className ?? '') || undefined}
        className={cn(
          'group/dialog fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-3.5 overflow-hidden rounded-3xl border border-border bg-surface px-5 pb-[18px] shadow-xl duration-200 sm:max-w-[480px] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95',
          placement === 'anchored' &&
            'sm:top-[120px] sm:max-h-[calc(100dvh-136px)] sm:translate-y-0 sm:overflow-y-auto sm:data-[state=closed]:zoom-out-100 sm:data-[state=open]:zoom-in-100',
          placement === 'top' &&
            'top-14 translate-y-0 data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100',
          className
        )}
        {...props}
      >
        {children}
        {/* The design's header centres the close button on the title block:
            16 px down, then (18 − 22) / 2 for a title alone or (34 − 22) / 2
            with a description under it. */}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot='dialog-close'
            className="absolute inset-e-3 top-3.5 group-has-[[data-slot=dialog-description]]/dialog:top-[22px] inline-flex size-[22px] items-center justify-center rounded-md text-ink-secondary transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            {/* Every dialog header in the design draws a 16 px x. */}
            <XIcon />
            <span className='sr-only'>Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='dialog-header'
      className={cn(
        // A visually hidden header keeps sr-only's zero padding and size.
        !className?.includes('sr-only') && '-mx-5 flex flex-col gap-0.5 pt-4 pr-10 pl-5 text-start group-data-[flush]/dialog:mx-0',
        className
      )}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='dialog-footer'
      className={cn(
        '-mx-5 -mb-[18px] mt-1 flex min-h-[52px] group-data-[flush]/dialog:mx-0 group-data-[flush]/dialog:mb-0 flex-col-reverse gap-2 border-t border-border py-3 pr-4 pl-5 sm:flex-row sm:items-center sm:justify-end sm:py-0',
        className
      )}
      {...props}
    />
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot='dialog-title'
      className={cn('type-title-section text-foreground', className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot='dialog-description'
      className={cn('type-caption text-muted-foreground', className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
