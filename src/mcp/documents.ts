/**
 * Text of the PDFs held for a project, page by page, for agents to read and search. Pages are
 * extracted once per file version and kept in a small in-process cache.
 */
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'

const require = createRequire(import.meta.url)
type PageData = { rotate?: number; getTextContent: (options?: Record<string, unknown>) => Promise<{ items: Array<{ str: string; transform: number[] }> }> }
const pdfParse = require('pdf-parse') as (
  data: Buffer,
  options?: { pagerender?: (page: PageData) => Promise<string>; max?: number },
) => Promise<{ text: string; numpages: number }>

const CACHE_LIMIT = 24
const cache = new Map<string, string[]>()

/**
 * Lines in reading order: group text items by their baseline, left to right. Drawing sheets are often
 * stored sideways with a rotation flag, so positions are turned to how the page is shown first.
 * Otherwise a schedule comes out column by column.
 */
async function renderPage(page: PageData): Promise<string> {
  const content = await page.getTextContent({ normalizeWhitespace: true, disableCombineTextItems: false })
  const turn = (((page.rotate ?? 0) % 360) + 360) % 360
  const items = content.items
    .filter((item) => item.str?.trim())
    .map((item) => {
      const [a, b, , , x, y] = item.transform
      const [px, py] = turn === 90 ? [y, -x] : turn === 180 ? [-x, -y] : turn === 270 ? [-y, x] : [x, y]
      return { x: px, y: py, size: Math.hypot(a, b) || 1, s: item.str }
    })
    .sort((p, q) => q.y - p.y)
  const rows: Array<{ y: number; items: typeof items }> = []
  for (const item of items) {
    const row = rows[rows.length - 1]
    if (row && row.y - item.y <= Math.max(0.5, item.size * 0.25)) row.items.push(item)
    else rows.push({ y: item.y, items: [item] })
  }
  return rows
    .map((row) => row.items.sort((p, q) => p.x - q.x).map((i) => i.s).join(' ').replace(/\s+/g, ' ').trim())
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

/** Parts of a sheet to zoom into. Each covers 60% of the width and height, so neighbours overlap. */
export const PAGE_AREAS = ['full', 'top_left', 'top_right', 'bottom_left', 'bottom_right', 'centre'] as const
export type PageArea = (typeof PAGE_AREAS)[number]
const AREA_SHARE = 0.6
const AREA_START: Record<Exclude<PageArea, 'full'>, [number, number]> = {
  top_left: [0, 0],
  top_right: [1 - AREA_SHARE, 0],
  bottom_left: [0, 1 - AREA_SHARE],
  bottom_right: [1 - AREA_SHARE, 1 - AREA_SHARE],
  centre: [(1 - AREA_SHARE) / 2, (1 - AREA_SHARE) / 2],
}

/** One PDF page, or part of it, as a PNG, longest side `maxPx`, for drawings whose meaning is not in the text layer. */
export async function pdfPageImage(bytes: Buffer, pageNumber: number, maxPx = 1600, area: PageArea = 'full'): Promise<{ png: Buffer; pageCount: number }> {
  const [{ createCanvas }, pdfjs] = await Promise.all([import('@napi-rs/canvas'), import('pdfjs-dist/legacy/build/pdf.mjs')])
  const root = require.resolve('pdfjs-dist/package.json').replace(/package\.json$/, '')
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), standardFontDataUrl: `${root}standard_fonts/`, cMapUrl: `${root}cmaps/`, cMapPacked: true, verbosity: 0 })
  const pdf = await task.promise
  try {
    if (pageNumber < 1 || pageNumber > pdf.numPages) throw new Error(`This document has ${pdf.numPages} page${pdf.numPages === 1 ? '' : 's'}.`)
    const page = await pdf.getPage(pageNumber)
    const base = page.getViewport({ scale: 1 })
    const share = area === 'full' ? 1 : AREA_SHARE
    const [left, top] = area === 'full' ? [0, 0] : AREA_START[area]
    const scale = maxPx / (Math.max(base.width, base.height) * share)
    const viewport = page.getViewport({ scale, offsetX: -left * base.width * scale, offsetY: -top * base.height * scale })
    const canvas = createCanvas(Math.ceil(viewport.width * share), Math.ceil(viewport.height * share))
    const context = canvas.getContext('2d')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    await page.render({ canvasContext: context as never, viewport }).promise
    return { png: canvas.toBuffer('image/png'), pageCount: pdf.numPages }
  } finally {
    await task.destroy()
  }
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
