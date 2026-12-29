/**
 * Every file UniQube holds for a project, behind one id scheme so agents can list, read and link
 * them without knowing where each one is stored:
 *   doc:<id>    PDF uploaded to the estimate (estimation.project_files)
 *   att:<id>    file kept by a person or agent with remarks (estimation.project_attachments)
 *   pdoc:<id>   project document in UniQube (S3, ProjectDocument)
 *   quote:<id>  drawing sent with the quote request (S3, QuoteRequest)
 *   dwg:<id>    sheet exported from Revit (S3, ProjectDrawing)
 *   rev:<id>    drawing kept in an estimate revision, including ones since replaced (estimation.revision_files)
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { prisma } from '../config/database.js'
import { storageService } from '../config/storage.js'
import { query } from '../studio/db.js'
import { listAttachments, readAttachment, type Body } from '../studio/workspace.js'
import { readKeptDrawing } from '../studio/revisions.js'
import { publicApiUrl } from './config.js'
import { drawingNameKey } from './documentIds.js'

export { drawingNameKey, mapAttachmentToListedId } from './documentIds.js'

export interface SourceFile {
  id: string
  name: string
  kind: 'estimate_pdf' | 'agent_file' | 'project_document' | 'quote_drawing' | 'revit_sheet'
  category: string
  mimeType: string
  size: number | null
  pageCount: number | null
  remarks: string | null
  addedBy: string | null
  addedAt: string | null
  /** Pages with no text layer (scanned) or poor text: searching will miss them. */
  unreadablePages: number | null
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  dwg: 'application/acad',
  dxf: 'application/dxf',
  csv: 'text/csv',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

export function mimeFor(name: string, fallback = 'application/octet-stream'): string {
  return MIME_BY_EXT[name.split('.').pop()?.toLowerCase() ?? ''] ?? fallback
}

export async function listSources(projectId: number, workspaceId: string, body: Body | null): Promise<SourceFile[]> {
  const out: SourceFile[] = []
  const docs: Body[] = Array.isArray(body?.documents) ? body!.documents : []
  if (docs.length) {
    const sizes = await query('SELECT doc_id, size FROM estimation.project_files WHERE project_id = $1', [workspaceId])
    const sizeOf = new Map(sizes.rows.map((r) => [String(r.doc_id), Number(r.size)]))
    for (const d of docs) {
      out.push({
        id: `doc:${d.id}`,
        name: String(d.name || d.sourceName || d.id),
        kind: 'estimate_pdf',
        category: String(d.category || 'drawing'),
        mimeType: 'application/pdf',
        size: sizeOf.get(String(d.id)) ?? null,
        pageCount: d.analysis?.pageCount ?? null,
        remarks: d.status === 'error' ? `Did not read: ${d.error || 'unknown error'}` : null,
        addedBy: null,
        addedAt: d.analysis?.analyzedAt ?? null,
        unreadablePages: d.analysis ? Number(d.analysis.scannedCount || 0) + Number(d.analysis.poorCount || 0) : null,
      })
    }
  }
  for (const a of await listAttachments(workspaceId)) {
    out.push({ id: `att:${a.id}`, name: a.name, kind: 'agent_file', category: a.category, mimeType: a.mimeType, size: a.size, pageCount: null, remarks: a.remarks || null, addedBy: a.author, addedAt: a.createdAt, unreadablePages: null })
  }
  const [documents, quotes, sheets] = await Promise.all([
    prisma.projectDocument.findMany({ where: { projectId }, orderBy: { createdAt: 'desc' } }),
    prisma.quoteRequest.findMany({ where: { projectId, drawingKey: { not: null } }, orderBy: { createdAt: 'desc' } }),
    prisma.projectDrawing.findMany({ where: { projectId }, orderBy: { createdAt: 'desc' }, take: 200 }),
  ])
  for (const d of documents) {
    out.push({ id: `pdoc:${d.id}`, name: d.name || d.originalFilename, kind: 'project_document', category: String(d.category).toLowerCase(), mimeType: d.mimeType, size: Number(d.sizeBytes), pageCount: null, remarks: null, addedBy: null, addedAt: d.createdAt.toISOString(), unreadablePages: null })
  }
  const imported = new Set(docs.flatMap((d) => [d.name, d.sourceName]).filter(Boolean).map((n) => String(n).toLowerCase()))
  for (const q of quotes) {
    const name = q.drawingName || 'drawing'
    if (imported.has(name.toLowerCase())) continue
    out.push({ id: `quote:${q.id}`, name, kind: 'quote_drawing', category: 'drawing', mimeType: mimeFor(name), size: null, pageCount: null, remarks: q.note ? `Client note: ${q.note}` : null, addedBy: `${q.name} <${q.email}>`, addedAt: q.createdAt.toISOString(), unreadablePages: null })
  }
  for (const s of sheets) {
    const key = s.dwgStorageKey || s.dxfStorageKey
    if (!key) continue
    out.push({ id: `dwg:${s.id}`, name: [s.sheetNumber, s.name].filter(Boolean).join(' '), kind: 'revit_sheet', category: String(s.kind).toLowerCase(), mimeType: s.dwgStorageKey ? 'application/acad' : 'application/dxf', size: Number(s.sizeBytes), pageCount: null, remarks: s.viewType, addedBy: null, addedAt: s.createdAt.toISOString(), unreadablePages: null })
  }
  return out
}

export interface LoadedFile {
  name: string
  mimeType: string
  bytes: Buffer
}

function pdfName(name: string): string {
  return name.toLowerCase().endsWith('.pdf') ? name : `${name}.pdf`
}

function sameFileName(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = drawingNameKey(a)
  return Boolean(left && left === drawingNameKey(b))
}

/**
 * Studio chat can attach a drawing before its bytes are stored in estimation.project_files.
 * Recover the same project's already-stored PDF by filename, or the only stored drawing PDF.
 */
async function loadStoredDrawingPdf(projectId: number, nameHint: string | null): Promise<LoadedFile | null> {
  const [documents, quotes] = await Promise.all([
    prisma.projectDocument.findMany({ where: { projectId }, orderBy: { createdAt: 'desc' } }),
    prisma.quoteRequest.findMany({ where: { projectId, drawingKey: { not: null } }, orderBy: { createdAt: 'desc' } }),
  ])
  const pdfDocs = documents.filter((doc) => doc.mimeType === 'application/pdf' || /\.pdf$/i.test(doc.originalFilename || doc.name))
  const pdfQuotes = quotes.filter((quote) => quote.drawingKey?.startsWith('quotes/') && /\.pdf$/i.test(quote.drawingName || 'drawing.pdf'))

  const namedDoc = nameHint
    ? pdfDocs.find((doc) => sameFileName(doc.originalFilename, nameHint) || sameFileName(doc.name, nameHint))
    : null
  if (namedDoc) {
    return { name: namedDoc.originalFilename || namedDoc.name, mimeType: namedDoc.mimeType || 'application/pdf', bytes: await storageService.downloadFile(namedDoc.storageKey) }
  }
  const namedQuote = nameHint
    ? pdfQuotes.find((quote) => sameFileName(quote.drawingName, nameHint))
    : null
  if (namedQuote?.drawingKey) {
    const name = namedQuote.drawingName || 'drawing.pdf'
    return { name, mimeType: mimeFor(name, 'application/pdf'), bytes: await storageService.downloadFile(namedQuote.drawingKey) }
  }

  const uniqueNames = new Set(
    [...pdfDocs.map((doc) => drawingNameKey(doc.originalFilename || doc.name)), ...pdfQuotes.map((quote) => drawingNameKey(quote.drawingName || 'drawing.pdf'))],
  )
  if (uniqueNames.size !== 1) return null
  if (pdfDocs[0]) {
    return { name: pdfDocs[0].originalFilename || pdfDocs[0].name, mimeType: pdfDocs[0].mimeType || 'application/pdf', bytes: await storageService.downloadFile(pdfDocs[0].storageKey) }
  }
  const quote = pdfQuotes[0]
  if (!quote?.drawingKey) return null
  const name = quote.drawingName || 'drawing.pdf'
  return { name, mimeType: mimeFor(name, 'application/pdf'), bytes: await storageService.downloadFile(quote.drawingKey) }
}

/** Bytes of one file. Returns null when the id is not part of this project. */
export async function loadSource(projectId: number, workspaceId: string, body: Body | null, ref: string): Promise<LoadedFile | null> {
  const sep = ref.indexOf(':')
  const kind = sep === -1 ? 'doc' : ref.slice(0, sep)
  const id = sep === -1 ? ref : ref.slice(sep + 1)
  if (!id) return null
  if (kind === 'doc') {
    const result = await query('SELECT bytes FROM estimation.project_files WHERE project_id = $1 AND doc_id = $2', [workspaceId, id])
    const doc = (body?.documents ?? []).find((d: Body) => String(d.id) === id)
    const name = String(doc?.sourceName || doc?.name || '')
    if (result.rows[0]) {
      const fileName = name || `${id}.pdf`
      return { name: pdfName(fileName), mimeType: 'application/pdf', bytes: result.rows[0].bytes as Buffer }
    }
    return loadStoredDrawingPdf(projectId, name || null)
  }
  if (kind === 'rev') {
    const kept = await readKeptDrawing(workspaceId, id)
    return kept ? { name: kept.name, mimeType: 'application/pdf', bytes: kept.bytes } : null
  }
  if (kind === 'att') {
    const file = await readAttachment(workspaceId, id)
    return file ? { name: file.name, mimeType: file.mimeType, bytes: file.bytes } : null
  }
  if (kind === 'pdoc') {
    const doc = await prisma.projectDocument.findFirst({ where: { id, projectId } })
    return doc ? { name: doc.originalFilename || doc.name, mimeType: doc.mimeType, bytes: await storageService.downloadFile(doc.storageKey) } : null
  }
  if (kind === 'quote') {
    const q = await prisma.quoteRequest.findFirst({ where: { id, projectId } })
    if (!q?.drawingKey || !q.drawingKey.startsWith('quotes/')) return null
    const name = q.drawingName || 'drawing'
    return { name, mimeType: mimeFor(name), bytes: await storageService.downloadFile(q.drawingKey) }
  }
  if (kind === 'dwg') {
    const s = await prisma.projectDrawing.findFirst({ where: { id, projectId } })
    const key = s?.dwgStorageKey || s?.dxfStorageKey
    if (!s || !key) return null
    return { name: `${s.sheetNumber || s.stableKey}.${s.dwgStorageKey ? 'dwg' : 'dxf'}`, mimeType: s.dwgStorageKey ? 'application/acad' : 'application/dxf', bytes: await storageService.downloadFile(key) }
  }
  return null
}

// ——— signed download links, so a chat client can open a drawing without a UniQube login ———

const LINK_TTL_SECONDS = 30 * 60

function linkSecret(): string {
  const secret = process.env.MCP_LINK_SECRET || process.env.JWT_SECRET
  if (!secret) throw new Error('JWT_SECRET is not set')
  return secret
}

function sign(payload: string): string {
  return createHmac('sha256', linkSecret()).update(payload).digest('base64url')
}

export function signedFileUrl(projectId: number, ref: string): { url: string; expiresAt: string } {
  const exp = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS
  const payload = Buffer.from(JSON.stringify({ p: projectId, r: ref, e: exp })).toString('base64url')
  return { url: `${publicApiUrl()}/mcp/files/${payload}.${sign(payload)}`, expiresAt: new Date(exp * 1000).toISOString() }
}

export function readFileLink(token: string): { projectId: number; ref: string } | null {
  const [payload, signature] = token.split('.')
  if (!payload || !signature) return null
  const expected = Buffer.from(sign(payload))
  const given = Buffer.from(signature)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { p: number; r: string; e: number }
    if (data.e < Date.now() / 1000) return null
    return { projectId: data.p, ref: data.r }
  } catch {
    return null
  }
}
