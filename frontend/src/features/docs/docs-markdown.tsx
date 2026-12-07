import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Link } from '@tanstack/react-router'
import hljs from 'highlight.js/lib/core'
import sql from 'highlight.js/lib/languages/sql'
import python from 'highlight.js/lib/languages/python'
import bash from 'highlight.js/lib/languages/bash'
import json from 'highlight.js/lib/languages/json'
import yaml from 'highlight.js/lib/languages/yaml'
import { Check, Copy, Info, Lightbulb, TriangleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'
import { docsLink, parseDocsHref, slugify } from './content'

hljs.registerLanguage('sql', sql)
hljs.registerLanguage('python', python)
hljs.registerLanguage('bash', bash)
hljs.registerLanguage('sh', bash)
hljs.registerLanguage('json', json)
hljs.registerLanguage('yaml', yaml)

function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && 'props' in node) {
    return textOf((node.props as { children?: ReactNode }).children)
  }
  return ''
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [copied, setCopied] = useState(false)
  const normalized = language.toLowerCase()
  const html = useMemo(() => {
    if (!normalized || !hljs.getLanguage(normalized)) return null
    try {
      return hljs.highlight(code, { language: normalized }).value
    } catch {
      return null
    }
  }, [code, normalized])

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }, [code])

  const lines = code.split('\n')
  // 70 code card: bg/subtle, radius 12, a 37 px line-number gutter and 11/18
  // mono. Copy sits in the corner and shows on hover or focus.
  return (
    <div className='group/code relative my-3.5 overflow-hidden rounded-xl border border-border bg-subtle'>
      <button
        type='button'
        onClick={() => void copy()}
        className='absolute end-2 top-2 inline-flex h-[22px] items-center gap-1 rounded-(--radius-nav) border border-border bg-surface px-1.5 type-caption text-ink-secondary opacity-0 transition-opacity group-hover/code:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [@media(hover:none)]:opacity-100'
        aria-label={copied ? 'Copied' : 'Copy code'}
      >
        {copied ? <Check aria-hidden className='size-3' /> : <Copy aria-hidden className='size-3' />}
        {copied ? 'Copied' : 'Copy'}
      </button>
      <div className='flex overflow-x-auto py-3.5 font-mono text-[11px] leading-[18px]'>
        <div aria-hidden className='w-[37px] shrink-0 text-end text-muted-foreground select-none'>
          {lines.map((_, index) => (
            <div key={index}>{index + 1}</div>
          ))}
        </div>
        <pre className='min-w-0 flex-1 ps-4 pe-4'>
          {html ? (
            <code className='hljs' dangerouslySetInnerHTML={{ __html: html }} />
          ) : (
            <code>{code}</code>
          )}
        </pre>
      </div>
    </div>
  )
}

const CALLOUTS = {
  note: { icon: Info, label: 'Note', className: 'bg-status-info-bg', iconClass: 'text-status-info' },
  tip: { icon: Lightbulb, label: 'Tip', className: 'bg-status-success-bg', iconClass: 'text-status-success' },
  warning: { icon: TriangleAlert, label: 'Warning', className: 'bg-status-warning-bg', iconClass: 'text-status-warning' },
} as const

type CalloutKind = keyof typeof CALLOUTS

/** `> **Note:** …` → "note"; any other blockquote stays a quote. */
export function calloutKind(text: string): CalloutKind | null {
  const match = /^\s*(note|tip|warning)\s*:/i.exec(text)
  return match ? (match[1].toLowerCase() as CalloutKind) : null
}

function Heading({ level, children }: { level: 2 | 3; children: ReactNode }) {
  const id = slugify(textOf(children))
  const Tag = level === 2 ? 'h2' : 'h3'
  return (
    <Tag
      id={id}
      className={cn(
        'group/heading scroll-mt-6 text-foreground',
        'first:mt-0',
        level === 2 ? 'mt-6 mb-3.5 type-title-section' : 'mt-5 mb-2 type-body-medium',
      )}
    >
      {children}
      <a
        href={`#${id}`}
        aria-label='Link to this section'
        className='ms-2 text-muted-foreground opacity-0 transition-opacity group-hover/heading:opacity-100 focus-visible:opacity-100'
      >
        #
      </a>
    </Tag>
  )
}

const components: Components = {
  h1: ({ children }) => <Heading level={2}>{children}</Heading>,
  h2: ({ children }) => <Heading level={2}>{children}</Heading>,
  h3: ({ children }) => <Heading level={3}>{children}</Heading>,
  h4: ({ children }) => <h4 className='mt-4 mb-1.5 type-body-medium'>{children}</h4>,
  p: ({ children }) => <p className='my-3.5 first:mt-0'>{children}</p>,
  ul: ({ children }) => <ul className='my-3.5 list-disc space-y-1 ps-5'>{children}</ul>,
  ol: ({ children }) => <ol className='my-3.5 list-decimal space-y-1 ps-5'>{children}</ol>,
  li: ({ children }) => <li className='ps-1'>{children}</li>,
  hr: () => <hr className='my-7 border-divider' />,
  strong: ({ children }) => <strong className='font-medium text-foreground'>{children}</strong>,
  img: ({ src, alt }) => (
    <img src={typeof src === 'string' ? src : undefined} alt={alt ?? ''} className='my-3.5 rounded-xl border border-border' />
  ),
  a: ({ href = '', children }) => {
    const className = 'text-lake underline underline-offset-2 hover:no-underline'
    const internal = parseDocsHref(href)
    if (internal) {
      return internal.section && internal.slug ? (
        <Link
          {...docsLink({ section: internal.section, slug: internal.slug })}
          hash={internal.hash}
          className={className}
        >
          {children}
        </Link>
      ) : (
        <Link to='/docs' className={className}>
          {children}
        </Link>
      )
    }
    if (href.startsWith('/examples/docs/')) {
      return <a href={href} download className={className}>{children}</a>
    }
    if (href.startsWith('#')) {
      return <a href={href} className={className}>{children}</a>
    }
    return (
      <a href={href} target='_blank' rel='noreferrer noopener' className={className}>
        {children}
      </a>
    )
  },
  code: ({ className, children }) => {
    const match = /language-([\w-]+)/.exec(className ?? '')
    const text = String(children).replace(/\n$/, '')
    if (match || text.includes('\n')) {
      return <CodeBlock code={text} language={match?.[1] ?? ''} />
    }
    return (
      <code className='rounded-xs bg-muted px-1 py-px font-mono text-[11px]'>
        {children}
      </code>
    )
  },
  pre: ({ children }) => <>{children}</>,
  blockquote: ({ children }) => {
    const kind = calloutKind(textOf(children))
    if (!kind) {
      return (
        <blockquote className='my-3.5 border-s-2 border-border ps-3.5 text-ink-secondary'>
          {children}
        </blockquote>
      )
    }
    const { icon: Icon, label, className, iconClass } = CALLOUTS[kind]
    return (
      <aside
        aria-label={label}
        className={cn('my-3.5 flex gap-2.5 rounded-lg px-3 py-2.5', className)}
      >
        <Icon className={cn('mt-0.5 size-3.5 shrink-0', iconClass)} aria-hidden />
        <div className='min-w-0 flex-1 [&>p]:my-0 [&>p+p]:mt-2'>{children}</div>
      </aside>
    )
  },
  table: ({ children }) => (
    <div className='my-3.5 overflow-x-auto rounded-xl border border-border'>
      <table className='w-full border-collapse type-body'>{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead>{children}</thead>,
  th: ({ children }) => (
    <th scope='col' className='h-[30px] border-b border-border px-2.5 text-start align-middle type-caption font-normal text-muted-foreground'>
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className='border-b border-divider px-2.5 py-[11px] align-top [tr:last-child_&]:border-b-0'>
      {children}
    </td>
  ),
}

export const DocsMarkdown = memo(function DocsMarkdown({ children }: { children: string }) {
  return (
    <div className='docs-markdown type-body text-foreground break-words'>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  )
})
