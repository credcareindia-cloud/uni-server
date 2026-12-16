/**
 * Text of the PDFs held for a project, page by page, for agents to read and search. Pages are
 * extracted once per file version and kept in a small in-process cache.
 */
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'

const require = createRequire(import.meta.url)
type PageData = { getTextContent: (options?: Record<string, unknown>) => Promise<{ items: Array<{ str: string; transform: number[] }> }> }
const pdfParse = require('pdf-parse') as (
  data: Buffer,
  options?: { pagerender?: (page: PageData) => Promise<string>; max?: number },
) => Promise<{ text: string; numpages: number }>

const CACHE_LIMIT = 24
const cache = new Map<string, string[]>()

/** Lines in reading order: group text items by their baseline, left to right. */
async function renderPage(page: PageData): Promise<string> {
  const content = await page.getTextContent({ normalizeWhitespace: true, disableCombineTextItems: false })
  const rows = new Map<number, Array<{ x: number; s: string }>>()
  for (const item of content.items) {
    if (!item.str?.trim()) continue
    const y = Math.round(item.transform[5])
    const row = rows.get(y) ?? []
    row.push({ x: item.transform[4], s: item.str })
    rows.set(y, row)
  }
  return [...rows.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([, items]) => items.sort((a, b) => a.x - b.x).map((i) => i.s).join(' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

export async function pdfPages(bytes: Buffer): Promise<string[]> {
  const key = createHash('sha1').update(bytes).digest('hex')
  const hit = cache.get(key)
  if (hit) return hit
  const pages: string[] = []
  await pdfParse(bytes, {
    pagerender: async (page) => {
      const text = await renderPage(page).catch(() => '')
      pages.push(text)
      return text
    },
  })
  cache.set(key, pages)
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string)
  return pages
}

export function isPdf(bytes: Buffer, mimeType?: string): boolean {
  return mimeType === 'application/pdf' || bytes.subarray(0, 5).toString('latin1') === '%PDF-'
}

/** "1-3,7" → [1,2,3,7], clamped to the page count. Empty means every page. */
export function parsePages(spec: string | undefined, count: number): number[] {
  if (!spec?.trim()) return Array.from({ length: count }, (_, i) => i + 1)
  const out = new Set<number>()
  for (const part of spec.split(',')) {
    const [a, b] = part.split('-').map((n) => Number.parseInt(n.trim(), 10))
    if (!Number.isFinite(a)) continue
    const end = Number.isFinite(b) ? b : a
    for (let p = Math.max(1, a); p <= Math.min(count, end); p += 1) out.add(p)
  }
  return [...out].sort((x, y) => x - y)
}

export interface PageHit {
  page: number
  snippet: string
  score: number
}

/** Pages that mention every word of the query, best first, with a short snippet around the first match. */
export function searchPages(pages: string[], q: string, limit = 8): PageHit[] {
  const words = q.toLowerCase().split(/\s+/).filter((w) => w.length > 1)
  if (!words.length) return []
  const hits: PageHit[] = []
  pages.forEach((text, index) => {
    const lower = text.toLowerCase()
    if (!words.every((w) => lower.includes(w))) return
    const score = words.reduce((sum, w) => sum + lower.split(w).length - 1, 0)
    const at = lower.indexOf(words[0])
    const snippet = text.slice(Math.max(0, at - 160), at + 240).replace(/\s+/g, ' ').trim()
    hits.push({ page: index + 1, snippet, score })
  })
  return hits.sort((a, b) => b.score - a.score).slice(0, limit)
}
