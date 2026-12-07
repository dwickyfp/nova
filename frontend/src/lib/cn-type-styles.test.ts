import { describe, expect, it } from 'vitest'
import { cn } from './utils'

describe('cn with LakeSpace type styles', () => {
  it('lets a later type style replace earlier size, leading and weight', () => {
    expect(cn('text-sm leading-5 font-medium', 'type-caption')).toBe(
      'type-caption'
    )
  })

  it('keeps only the last type style', () => {
    expect(cn('type-body', 'type-caption')).toBe('type-caption')
  })

  it('leaves text colour and a later weight alone', () => {
    expect(cn('type-body text-foreground', 'text-muted-foreground')).toBe(
      'type-body text-muted-foreground'
    )
    expect(cn('type-body', 'font-medium')).toBe('type-body font-medium')
  })
})
