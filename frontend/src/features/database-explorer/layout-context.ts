import { createContext, useContext } from 'react'

/**
 * Which explorer layout an object page renders in. `tablet` is the Medium
 * split (frame T2): the 268 px list beside a compact detail pane.
 */
export type ExplorerLayout = 'desktop' | 'tablet'

export const ExplorerLayoutContext = createContext<ExplorerLayout>('desktop')

export const useExplorerLayout = () => useContext(ExplorerLayoutContext)
