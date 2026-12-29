/** Studio document titles often drop the .pdf suffix; list_documents keeps it. */
export function drawingNameKey(name: string | null | undefined): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\.pdf$/i, '')
}

/**
 * Chat attachments currently send the in-memory studio id (`doc:…`). Tools can only
 * read ids from list_documents. Prefer a listed id that already has bytes.
 */
export function mapAttachmentToListedId(
  attachment: { documentId: string; name: string },
  listed: Array<{ id: string; name: string; size?: number | null }>,
): string {
  const exact = listed.find((row) => row.id === attachment.documentId)
  if (exact && (exact.size == null || exact.size > 0) && !attachment.documentId.startsWith('doc:')) return exact.id
  if (exact && exact.size != null && exact.size > 0) return exact.id
  const key = drawingNameKey(attachment.name)
  const matches = listed.filter((row) => drawingNameKey(row.name) === key)
  const storedStudio = matches.find((row) => row.id.startsWith('doc:') && (row.size ?? 0) > 0)
  if (storedStudio) return storedStudio.id
  const projectDoc = matches.find((row) => row.id.startsWith('pdoc:'))
  if (projectDoc) return projectDoc.id
  const quote = matches.find((row) => row.id.startsWith('quote:'))
  if (quote) return quote.id
  return matches[0]?.id ?? attachment.documentId
}
