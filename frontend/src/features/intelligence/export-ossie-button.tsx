import { useMutation } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { semanticViewsApi } from './semantic-views-api'

/** Saves text as a file named `filename` in the browser's downloads. */
function saveText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

/**
 * Export Ossie YAML (frame 15 header): downloads the view's live version, or
 * the latest version for its managers, as an Apache Ossie semantic model.
 */
export function ExportOssieButton({ viewId }: { viewId: string }) {
  const exported = useMutation({
    mutationFn: () => semanticViewsApi.exportOssie(viewId),
    onSuccess: (file) => {
      saveText(file.filename, file.yaml)
      toast.success(`Downloaded ${file.filename}`)
    },
    onError: (error: Error) => toast.error(error.message),
  })
  return (
    <Button variant='outline' disabled={exported.isPending} onClick={() => exported.mutate()}>
      <Download />Export Ossie YAML
    </Button>
  )
}
