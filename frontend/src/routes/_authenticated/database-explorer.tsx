import { z } from 'zod'
import { createFileRoute } from '@tanstack/react-router'
import { DatabaseExplorerPage } from '@/features/database-explorer'

/** `?catalog&database&object` opens one table, as the command menu's Tables do (frame 80). */
const searchSchema = z.object({
  catalog: z.string().optional(),
  database: z.string().optional(),
  object: z.string().optional(),
})

export const Route = createFileRoute('/_authenticated/database-explorer')({
  validateSearch: searchSchema,
  component: DatabaseExplorerPage,
})
