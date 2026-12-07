import {
  Activity,
  ArrowLeftRight,
  Book,
  BookOpen,
  Boxes,
  Brain,
  BrainCircuit,
  ChartLine,
  CloudUpload,
  Cpu,
  Database,
  FileCode,
  Fingerprint,
  FolderTree,
  Gauge,
  House,
  Layers,
  Network,
  Plug,
  ScanSearch,
  ScrollText,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  Shapes,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  UserCog,
  Users,
  Workflow,
  Wrench,
} from 'lucide-react'
import { type NavLink, type NavSection, type SidebarData } from '../types'

/** The LakeSpace sidebar (RULES §10c). Every route is unchanged. */
export const sidebarData: SidebarData = {
  top: [
    { title: 'Home', url: '/', icon: House },
    // LakeStudio is a full-page surface; it opens beside the console.
    { title: 'Studio', url: '/studio', icon: Sparkles, newTab: true },
  ],
  sections: [
    {
      key: 'develop',
      title: 'Develop',
      icon: FileCode,
      defaultOpen: true,
      items: [
        { title: 'Workspaces', url: '/workspaces', icon: FileCode },
        { title: 'Database Explorer', url: '/database-explorer', icon: FolderTree },
        { title: 'Tasks', url: '/tasks', icon: Workflow },
        { title: 'Connections', url: '/connections', icon: Plug },
      ],
    },
    {
      key: 'ai',
      title: 'AI',
      icon: Sparkles,
      defaultOpen: true,
      items: [
        { title: 'Agents', url: '/agents', icon: BrainCircuit },
        { title: 'Skills', url: '/agents/skills', icon: Book },
        { title: 'Tools', url: '/agents/tools', icon: Wrench },
        { title: 'AI Search', url: '/ai-search', icon: ScanSearch },
      ],
    },
    {
      key: 'semantics',
      title: 'Semantics',
      icon: Layers,
      items: [
        { title: 'Semantic Views', url: '/semantic-views', icon: Layers },
        { title: 'Business Ontology', url: '/business-ontology', icon: Network },
      ],
    },
    {
      key: 'ml',
      title: 'Machine learning',
      icon: Brain,
      items: [
        { title: 'Entities', url: '/entities', icon: Fingerprint },
        { title: 'Feature Store', url: '/feature-store', icon: Boxes },
        { title: 'ML Models', url: '/ml-models', icon: Brain },
      ],
    },
    {
      key: 'governance',
      title: 'Governance',
      icon: Shield,
      items: [
        { title: 'Users', url: '/users', icon: Users },
        { title: 'Roles', url: '/roles', icon: UserCog },
        { title: 'Data Access', url: '/access-control', icon: ShieldCheck },
        { title: 'Audit', url: '/monitoring/audit', icon: ScrollText },
      ],
    },
    {
      key: 'monitor',
      title: 'Monitor',
      icon: Activity,
      items: [
        { title: 'Queries', url: '/monitoring/queries', icon: Terminal },
        { title: 'Data Loads', url: '/monitoring/loads', icon: CloudUpload },
        { title: 'AI Monitoring', url: '/monitoring/ai', icon: ChartLine },
        { title: 'Cluster Monitor', url: '/monitoring/cluster', icon: Server },
        { title: 'Production Health', url: '/monitoring/health', icon: Gauge },
      ],
    },
    {
      key: 'admin',
      title: 'Admin',
      icon: Settings,
      items: [
        { title: 'AI Providers', url: '/ai-providers', icon: Cpu },
        { title: 'Admin Settings', url: '/settings', icon: SlidersHorizontal },
        { title: 'Migration', url: '/migration', icon: ArrowLeftRight },
      ],
    },
  ],
  bottom: [{ title: 'Docs', url: '/docs', icon: BookOpen, newTab: true }],
}

const sectionItems = (key: string) =>
  sidebarData.sections.find((section) => section.key === key)?.items ?? []

/**
 * The medium (640 to 1023 px) rail, frames T1 to T4 (mkit SPACE_RAIL): eight
 * labelled destinations. A destination with several pages opens a menu of
 * them, so every sidebar page stays one menu away: Studio is in Agents,
 * machine learning in Semantics, and Docs in the account menu.
 */
export const tabletRail: ({ link: NavLink } | { section: NavSection })[] = [
  { link: { title: 'Home', url: '/', icon: House } },
  { link: { title: 'Workspaces', url: '/workspaces', icon: FileCode } },
  {
    section: {
      key: 'explorer',
      title: 'Explorer',
      icon: Database,
      items: sectionItems('develop').filter((item) => item.url !== '/workspaces'),
    },
  },
  {
    section: {
      key: 'ai',
      title: 'Agents',
      icon: BrainCircuit,
      items: [...sidebarData.top.filter((item) => item.url === '/studio'), ...sectionItems('ai')],
    },
  },
  {
    section: {
      key: 'semantics',
      title: 'Semantics',
      icon: Shapes,
      items: [...sectionItems('semantics'), ...sectionItems('ml')],
    },
  },
  { section: { key: 'monitor', title: 'Monitor', icon: Activity, items: sectionItems('monitor') } },
  { section: { key: 'governance', title: 'Govern', icon: Shield, items: sectionItems('governance') } },
  { section: { key: 'admin', title: 'Admin', icon: Settings, items: sectionItems('admin') } },
]

/** Path without query or hash. */
function pathOf(href: string) {
  return href.split(/[?#]/)[0] || '/'
}

/**
 * The one nav link a path belongs to: an exact match, else the longest link
 * URL that prefixes the path. `/agents/tools` selects Tools, not Agents, and an
 * agent's detail page keeps Agents selected.
 */
/**
 * Pages reached from another page rather than from the sidebar. They are not
 * drawn in the navigation, but the top bar breadcrumb still names them under
 * the section they belong to.
 */
const offNavLinks: { sectionKey: string; link: NavLink }[] = [
  { sectionKey: 'develop', link: { title: 'Stages', url: '/stages', icon: FolderTree } },
  { sectionKey: 'develop', link: { title: 'Functions', url: '/functions', icon: FileCode } },
]

/**
 * Pages that belong to no section, such as Profile from the account menu. They
 * sit under a nav URL (`/settings`) but must not mark that item as current.
 */
const unlistedPaths = ['/settings/profile']

export function activeNavLink(href: string): { link: NavLink; section: NavSection | null } | null {
  const path = pathOf(href)
  if (unlistedPaths.some((url) => path === url || path.startsWith(`${url}/`))) return null
  let best: { link: NavLink; section: NavSection | null } | null = null
  const consider = (link: NavLink, section: NavSection | null) => {
    const url = String(link.url)
    const hit = url === '/' ? path === '/' : path === url || path.startsWith(`${url}/`)
    if (hit && (!best || url.length > String(best.link.url).length)) best = { link, section }
  }
  for (const link of [...sidebarData.top, ...sidebarData.bottom]) consider(link, null)
  for (const section of sidebarData.sections) for (const link of section.items) consider(link, section)
  for (const { sectionKey, link } of offNavLinks) {
    consider(link, sidebarData.sections.find((section) => section.key === sectionKey) ?? null)
  }
  return best
}
