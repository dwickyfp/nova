import { createFileRoute } from '@tanstack/react-router'
import FunctionsPage from '@/features/functions'

export const Route = createFileRoute('/_authenticated/functions/')({
  component: FunctionsPage,
})
