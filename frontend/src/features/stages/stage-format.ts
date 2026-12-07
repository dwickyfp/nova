export const PAGE_SIZES = [25, 50, 100]

/** "Today 06:02", "Yesterday", "Nov 01": the short form the frames use. */
export function formatModified(value: string | null, now = new Date()) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diff = Math.round((day(now) - day(date)) / 86_400_000)
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (diff === 0) return `Today ${time}`
  if (diff === 1) return 'Yesterday'
  const sameYear = date.getFullYear() === now.getFullYear()
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: '2-digit',
    ...(sameYear ? {} : { year: 'numeric' }),
  })
}

/** File format from the extension, as the Format column and filter show it. */
export function fileFormat(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const known: Record<string, string> = {
    csv: 'CSV',
    tsv: 'TSV',
    parquet: 'Parquet',
    json: 'JSON',
    jsonl: 'JSON',
    ndjson: 'JSON',
    orc: 'ORC',
    avro: 'Avro',
    txt: 'Text',
    gz: 'Gzip',
  }
  return known[ext] ?? (ext ? ext.toUpperCase() : 'File')
}
