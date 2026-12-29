/**
 * Finds bill lines and dry-cost rows that describe the same item, so an agent changes the existing
 * one instead of billing it twice. Used by the MCP tools and the in-app AI chat.
 */
import type { Body } from './workspace.js'

const FILLER = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'with', 'for', 'in', 'on', 'at', 'by', 'incl', 'including', 'as', 'per', 'nr', 'no', 'mm', 'm', 'm2', 'm3', 'supply', 'install', 'installation', 'fix'])
const UNIT: Record<string, string> = {
  'm²': 'm2', sqm: 'm2', 'sq.m': 'm2', 'm³': 'm3', cum: 'm3', lm: 'm', rm: 'm', mtr: 'm',
  no: 'nr', nos: 'nr', 'no.': 'nr', pcs: 'nr', pc: 'nr', ea: 'nr', each: 'nr', unit: 'nr', units: 'nr', item: 'ls', sum: 'ls', lot: 'ls', kgs: 'kg', ton: 't', tonne: 't',
}

export function normalUnit(unit: unknown): string {
  const text = String(unit ?? '').trim().toLowerCase()
  return UNIT[text] ?? UNIT[text.replace(/\.$/, '')] ?? text.replace(/\.$/, '')
}

function words(text: string): { terms: Set<string>; numbers: Set<string> } {
  const terms = new Set<string>()
  const numbers = new Set<string>()
  for (const raw of text.toLowerCase().replace(/m²/g, 'm2').replace(/m³/g, 'm3').split(/[^a-z0-9.]+/)) {
    const word = raw.replace(/^\.+|\.+$/g, '')
    if (!word || FILLER.has(word)) continue
    const size = /^(\d+(?:\.\d+)?)(?:mm)?$/.exec(word)
    if (size) numbers.add(size[1])
    else terms.add(word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word)
  }
  return { terms, numbers }
}

/** 0 to 1. Different sizes (100 mm against 150 mm) are different items whatever the words say. */
export function sameItemScore(a: string, b: string): number {
  const x = words(a)
  const y = words(b)
  if (!x.terms.size || !y.terms.size) return 0
  if (x.numbers.size && y.numbers.size && ([...x.numbers].some((n) => !y.numbers.has(n)) || [...y.numbers].some((n) => !x.numbers.has(n)))) return 0
  const shared = [...x.terms].filter((w) => y.terms.has(w)).length
  return shared / (x.terms.size + y.terms.size - shared)
}

const SAME = 0.75

function clean(value: unknown) {
  return String(value ?? '').trim().toLowerCase()
}

function sizesDiffer(a: Body, b: Body) {
  return (['widthMm', 'heightMm'] as const).some((key) => Number(a[key]) > 0 && Number(b[key]) > 0 && Math.abs(Number(a[key]) - Number(b[key])) > 1)
}

/** "Door D05" with no tag of its own is still D05. Only codes with a letter and a digit count. */
function namesTag(line: Body, tag: string) {
  return /[a-z]/.test(tag) && /\d/.test(tag) && !clean(line.tag) && clean(line.type).split(/[^a-z0-9.-]+/).includes(tag)
}

/** The reason two bill lines look like the same item, or null when they are different. */
export function sameLine(a: Body, b: Body): string | null {
  if (a.floor != null && b.floor != null && Number(a.floor) !== Number(b.floor)) return null
  if (sizesDiffer(a, b)) return null
  const tag = clean(a.tag)
  const units = [normalUnit(a.unit), normalUnit(b.unit)]
  // A door counted in one line and measured by area in another is still billed twice.
  const sameUnit = units[0] === units[1] || (units.includes('nr') && units.includes('m2') && Boolean(tag || clean(b.tag)))
  if (!sameUnit) return null
  if (tag && tag === clean(b.tag)) return `same tag ${String(b.tag).trim()}`
  if (tag && clean(b.tag)) return null
  if (namesTag(a, clean(b.tag)) || namesTag(b, tag)) return `same tag ${String(a.tag || b.tag).trim()}`
  if (units[0] !== units[1]) return null
  return sameItemScore(`${a.type ?? ''}`, `${b.type ?? ''}`) >= SAME ? 'same description' : null
}

export function findSameLine(lines: Body[], candidate: Body): { line: Body; why: string } | null {
  for (const line of lines) {
    if (candidate.id && line.id === candidate.id) continue
    const why = sameLine(candidate, line)
    if (why) return { line, why }
  }
  return null
}

export function duplicateGroups(lines: Body[]): Array<{ why: string; lines: Body[] }> {
  const used = new Set<string>()
  const groups: Array<{ why: string; lines: Body[] }> = []
  lines.forEach((line, index) => {
    if (used.has(line.id)) return
    let why = ''
    const same = lines.slice(index + 1).filter((other) => {
      if (used.has(other.id)) return false
      const reason = sameLine(line, other)
      if (reason) why ||= reason
      return Boolean(reason)
    })
    if (!same.length) return
    for (const item of [line, ...same]) used.add(item.id)
    groups.push({ why, lines: [line, ...same] })
  })
  return groups
}

export function findSameRow(rows: Body[], candidate: Body): Body | null {
  return (
    rows.find((row) => {
      if (row.id === candidate.id) return false
      if (normalUnit(row.unit) !== normalUnit(candidate.unit)) return false
      const code = clean(candidate.code)
      if (code && code === clean(row.code)) return true
      return sameItemScore(String(row.description ?? ''), String(candidate.description ?? '')) >= SAME
    }) ?? null
  )
}
