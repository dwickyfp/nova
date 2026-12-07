import { type LinkProps } from '@tanstack/react-router'

type NavLink = {
  title: string
  url: LinkProps['to'] | (string & {})
  icon: React.ElementType
  badge?: string
  /**
   * Open the URL in a new browser tab instead of routing in place. Used for a
   * full-page surface that sits alongside the console (LakeStudio, Docs).
   */
  newTab?: boolean
}

/** One sidebar section (RULES §10c): a Caption label that opens and closes. */
type NavSection = {
  key: string
  title: string
  /** Icon for the collapsed rail, where a section is one button. */
  icon: React.ElementType
  /** Open when nothing else decides it (Develop and AI). */
  defaultOpen?: boolean
  items: NavLink[]
}

type SidebarData = {
  /** Home and Studio, above the sections. */
  top: NavLink[]
  sections: NavSection[]
  /** Docs, at the bottom above the account card. */
  bottom: NavLink[]
}

export type { SidebarData, NavSection, NavLink }
