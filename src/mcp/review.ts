/**
 * Rule-based review of one estimate: everything a careful estimator would check before trusting the
 * numbers. Agents get these findings as evidence to reason from; nothing here changes data.
 * Rate age rules match the studio (lib/rateStatus.ts): 90 days, 30 for steel, aluminium and copper.
 */
import type { Body, MemoryItem, Snapshot } from '../studio/workspace.js'

export type Severity = 'critical' | 'warning' | 'info'

export interface Finding {
  severity: Severity
  area: 'offer' | 'engines' | 'lines' | 'rates' | 'inputs' | 'documents' | 'benchmarks' | 'team' | 'data'
  title: string
  detail: string
  action: string
}

const RATE_MAX_AGE_DAYS = 90
const VOLATILE_MAX_AGE_DAYS = 30
const VOLATILE = /\b(steel|lgs|hrs|aluminium|aluminum|rebar|copper|cable|sandwich)\b/i

function daysSince(value: unknown, today: Date): number | null {
  if (typeof value !== 'string' || !value) return null
  const t = Date.parse(value)
  return Number.isFinite(t) ? Math.floor((today.getTime() - t) / 86_400_000) : null
}

export function rateProblem(row: Body, today: Date): string | null {
  const name = row.variantLabel || row.materialLabel || row.id
  const status = row.status ?? 'listed'
  if (status === 'seed') return `${name}: placeholder rate, not a real price`
  const free = Boolean(row.zeroRated) && Number(row.unitPrice) === 0
  if (!free && !(Number(row.unitPrice) > 0)) return `${name}: unpriced`
  if (typeof row.validUntil === 'string' && row.validUntil && Date.parse(row.validUntil) < Date.parse(today.toISOString().slice(0, 10))) return `${name}: quote valid until ${row.validUntil}`
  const age = daysSince(row.rateDate, today)
  if (status !== 'verified' || age == null) return `${name}: not verified by a person`
  const limit = VOLATILE.test(`${row.componentLabel} ${row.materialLabel} ${row.variantLabel}`) ? VOLATILE_MAX_AGE_DAYS : RATE_MAX_AGE_DAYS
  if (age > limit) return `${name}: checked ${age} days ago (limit ${limit})`
  return null
}

function listed(items: string[], max = 6): string {
  return items.length <= max ? items.join('; ') : `${items.slice(0, max).join('; ')} and ${items.length - max} more`
}

export interface ReviewInput {
  body: Body
  snapshot: Snapshot | null
  staleness: string | null
  engines: Record<'foundation' | 'superstructure' | 'architecture' | 'mep', Body | null>
  memory: MemoryItem[]
  today?: Date
}

export function reviewEstimate(input: ReviewInput): Finding[] {
  const today = input.today ?? new Date()
  const out: Finding[] = []
  const add = (f: Finding) => out.push(f)
  const ctx: Body = input.body.projectContext ?? {}
  const lines: Body[] = Array.isArray(input.body.lines) ? input.body.lines : []
  const sheet: Body[] = Array.isArray(input.body.priceSheet) ? input.body.priceSheet : []
  const docs: Body[] = Array.isArray(input.body.documents) ? input.body.documents : []
  const measurements: Body[] = Array.isArray(input.body.measurements) ? input.body.measurements : []
  const scales: Body = input.body.pageScales ?? {}
  const estimate: Body = input.snapshot?.data?.estimate ?? {}
  const gate: Body | null = input.snapshot?.data?.gate ?? null

  // Data currency
  if (input.staleness) add({ severity: 'warning', area: 'data', title: 'Figures may be out of date', detail: input.staleness, action: 'Open the estimate in UniQube so the app recalculates, then review again.' })

  // Offer gate, exactly as the app evaluates it
  if (gate) {
    for (const text of gate.blockers ?? []) add({ severity: 'critical', area: 'offer', title: 'Offer blocked', detail: String(text), action: 'Clear this before an offer can be issued.' })
    for (const text of gate.warnings ?? []) add({ severity: 'warning', area: 'offer', title: 'Offer warning', detail: String(text), action: 'Check whether this is acceptable for the offer.' })
  }

  // Engines
  const sup = input.engines.superstructure
  const supResult = sup?.result
  if (!supResult) add({ severity: 'critical', area: 'engines', title: 'Super structure not run', detail: 'Steel weight is still a kg/m² ratio.', action: 'Add the floor plan PDF, or open the project in UniQube so the quantities are worked out.' })
  else {
    const acknowledged = new Set<string>(sup?.overrides?.acknowledged ?? [])
    const red = (supResult.flags ?? []).filter((f: Body) => f.severity === 'red')
    const amber = (supResult.flags ?? []).filter((f: Body) => f.severity === 'amber' && !acknowledged.has(f.key))
    if (red.length) add({ severity: 'critical', area: 'engines', title: `Super structure: ${red.length} red flag${red.length === 1 ? '' : 's'}`, detail: listed(red.map((f: Body) => `${f.code}: ${f.message}`)), action: 'Engineer resolves each flag in the Super structure engine.' })
    if (amber.length) add({ severity: 'warning', area: 'engines', title: `Super structure: ${amber.length} point${amber.length === 1 ? '' : 's'} to know`, detail: listed(amber.map((f: Body) => `${f.code}: ${f.message}`)), action: 'Check these are acceptable for the offer.' })
    if (Array.isArray(supResult.missingInputs) && supResult.missingInputs.length) add({ severity: 'warning', area: 'inputs', title: 'Super structure inputs missing', detail: listed(supResult.missingInputs.map(String)), action: 'Fill the inputs in the engine settings.' })
  }
  const fnd = input.engines.foundation?.result
  if (fnd) {
    const stops = (fnd.flags ?? []).filter((f: Body) => f.severity === 'stop')
    if (stops.length) add({ severity: 'warning', area: 'engines', title: `Sub structure: ${stops.length} stop flag${stops.length === 1 ? '' : 's'}`, detail: listed(stops.map((f: Body) => `${f.code}: ${f.message}`)), action: 'Engineer resolves them in the Sub structure engine (foundation is reference only on the offer).' })
  }
  for (const [name, state] of [['Architecture', input.engines.architecture], ['MEP', input.engines.mep]] as const) {
    const result = state?.result
    if (!result) continue
    const red = (result.flags ?? []).filter((f: Body) => f.level === 'red')
    if (red.length) add({ severity: 'critical', area: 'engines', title: `${name}: ${red.length} red flag${red.length === 1 ? '' : 's'}`, detail: listed(red.map((f: Body) => String(f.text))), action: `Resolve in the ${name} engine.` })
  }

  // Bill lines
  const live = lines.filter((l) => Number(l.quantity) > 0)
  const unpriced = live.filter((l) => !(Boolean(l.zeroRated) && Number(l.unitPrice) === 0) && !(Number(l.unitPrice) > 0))
  if (unpriced.length) add({ severity: 'critical', area: 'lines', title: `${unpriced.length} line${unpriced.length === 1 ? '' : 's'} with quantity but no rate`, detail: listed(unpriced.map((l) => `${l.tag || l.id} ${l.type || ''} (${l.quantity} ${l.unit})`.trim())), action: 'Find a rate (search_prices) or ask the team.' })
  const unconfirmed = live.filter((l) => !l.confirmed)
  if (unconfirmed.length) add({ severity: 'warning', area: 'lines', title: `${unconfirmed.length} line${unconfirmed.length === 1 ? '' : 's'} not confirmed`, detail: listed(unconfirmed.map((l) => `${l.tag || l.id}${l.source === 'ai' ? ' (from an agent)' : ''}`)), action: 'A person confirms each line in the app.' })
  const tags = new Map<string, number>()
  for (const l of live) if (l.tag) tags.set(String(l.tag), (tags.get(String(l.tag)) ?? 0) + 1)
  const dupes = [...tags.entries()].filter(([, n]) => n > 1).map(([t, n]) => `${t} ×${n}`)
  if (dupes.length) add({ severity: 'warning', area: 'lines', title: 'Repeated line tags', detail: listed(dupes), action: 'Check for double counting.' })
  const zeroQty = lines.filter((l) => !(Number(l.quantity) > 0))
  if (zeroQty.length) add({ severity: 'info', area: 'lines', title: `${zeroQty.length} line${zeroQty.length === 1 ? '' : 's'} with zero quantity`, detail: listed(zeroQty.map((l) => String(l.tag || l.id))), action: 'Remove them or measure the quantity.' })

  // Rates used by lines
  const rows = new Map(sheet.map((r) => [String(r.id), r]))
  const rateIssues = new Set<string>()
  for (const l of live) {
    const row = l.rateRowId ? rows.get(String(l.rateRowId)) : undefined
    const problem = row ? rateProblem(row, today) : null
    if (problem) rateIssues.add(problem)
  }
  if (rateIssues.size) add({ severity: 'critical', area: 'rates', title: `${rateIssues.size} rate${rateIssues.size === 1 ? '' : 's'} on the bill cannot be quoted yet`, detail: listed([...rateIssues]), action: 'Get a current supplier price (set_price), then a person verifies it in the price sheet.' })
  const commercials: Body = ctx.commercials ?? {}
  const reviewedAge = daysSince(commercials.ratesReviewedAt, today)
  if (!gate && (commercials.includeSteelAllowance ?? true) && (reviewedAge == null || reviewedAge > VOLATILE_MAX_AGE_DAYS)) {
    add({ severity: 'critical', area: 'rates', title: 'Steel, site and logistics rates need review', detail: reviewedAge == null ? 'Never reviewed.' : `Reviewed ${reviewedAge} days ago (limit ${VOLATILE_MAX_AGE_DAYS}).`, action: 'Check LGS/HRS per kg, installation and container rates against current quotes.' })
  }

  // Inputs the engines and the offer rely on
  if (!String(ctx.client ?? '').trim()) add({ severity: 'critical', area: 'inputs', title: 'Client is missing', detail: 'The offer cannot be addressed.', action: 'Set the client (update_project_info) or ask the team.' })
  if (!String(ctx.location ?? '').trim()) add({ severity: 'warning', area: 'inputs', title: 'Location is missing', detail: 'Transport and logistics depend on it.', action: 'Set the site location.' })
  const job: Body = ctx.jobInputs ?? {}
  const missingJob = [
    ['doorHeightMm', 'door height'],
    ['windowHeightMm', 'window head height'],
    ['plinthAboveNglMm', 'plinth above NGL'],
    ['soilBearingKpa', 'soil bearing capacity'],
    ['lineLoadKnM', 'wall line load'],
    ['coolingWm2', 'cooling load'],
  ].filter(([key]) => job[key] == null || job[key] === '').map(([, label]) => label)
  if (missingJob.length) add({ severity: 'warning', area: 'inputs', title: 'Settings not filled', detail: listed(missingJob), action: 'Read them from the drawings or specification, or ask the team.' })
  if (!job.quoteValidUntil) add({ severity: 'info', area: 'inputs', title: 'No offer validity date', detail: 'The offer will state 30 days.', action: 'Set a validity date if the client asked for one.' })
  const floors: Body[] = Array.isArray(ctx.floors) ? ctx.floors : []
  const noArea = floors.filter((f) => !(Number(f.areaM2) > 0))
  // With a plan, areas come from the measured footprint.
  if (noArea.length && !(Number((ctx.measured as Body | undefined)?.footprintM2) > 0)) add({ severity: 'warning', area: 'inputs', title: 'Floor areas missing', detail: listed(noArea.map((f) => String(f.name ?? `Level ${f.level}`))), action: 'Allowances are sized from built-up area; take it from the area statement.' })
  if (!String(ctx.scopeNotes ?? '').trim()) add({ severity: 'info', area: 'inputs', title: 'No scope notes', detail: 'Nothing records what the client asked to include or exclude.', action: 'Record scope decisions in memory or scope notes.' })

  // Documents
  if (!docs.length) add({ severity: 'critical', area: 'documents', title: 'No drawings uploaded', detail: 'Nothing to measure from.', action: 'Upload the client drawings in the app.' })
  const failed = docs.filter((d) => d.status === 'error')
  if (failed.length) add({ severity: 'warning', area: 'documents', title: 'Documents that did not read', detail: listed(failed.map((d) => `${d.name}${d.error ? `: ${d.error}` : ''}`)), action: 'Re-upload a clean PDF.' })
  const scanned = docs.filter((d) => Number(d.analysis?.scannedCount) + Number(d.analysis?.poorCount) > 0)
  if (scanned.length) add({ severity: 'info', area: 'documents', title: 'Scanned or poor pages', detail: listed(scanned.map((d) => `${d.name}: ${Number(d.analysis.scannedCount) + Number(d.analysis.poorCount)} page(s)`)), action: 'Text on these pages is not searchable; measurements need checking by eye.' })
  const unscaled = measurements.filter((m) => m.kind !== 'dims' && !scales[`${m.fileId}:${m.pageNumber}`])
  if (unscaled.length) add({ severity: 'critical', area: 'documents', title: `${unscaled.length} measurement${unscaled.length === 1 ? '' : 's'} on pages with no scale`, detail: listed(unscaled.map((m) => `${m.label || m.elementId} (${m.fileName} p${m.pageNumber})`)), action: 'Set the page scale in the app before trusting these quantities.' })

  // Benchmarks
  for (const check of Array.isArray(estimate.benchmarks) ? estimate.benchmarks : []) {
    if (check.status === 'low' || check.status === 'high') {
      add({ severity: 'warning', area: 'benchmarks', title: `${check.label} is ${check.status}`, detail: `${check.value} ${check.unit} against ${check.low}–${check.high}. ${check.note ?? ''}`.trim(), action: 'Find which input drives it before quoting.' })
    }
  }
  const area = Array.isArray(estimate.floorAreas) ? estimate.floorAreas : []
  const assumed = area.filter((f: Body) => f.source === 'assumed' || f.source === 'none')
  if (assumed.length) add({ severity: 'warning', area: 'inputs', title: 'Built-up area not stated', detail: listed(assumed.map((f: Body) => `${f.name}: ${f.source}`)), action: 'Allowances and AED/sqft rest on it.' })

  // Team
  const open = input.memory.filter((m) => m.kind === 'question' && m.status === 'open')
  if (open.length) add({ severity: open.some((q) => q.importance === 'critical' || q.importance === 'high') ? 'critical' : 'warning', area: 'team', title: `${open.length} question${open.length === 1 ? '' : 's'} to the team unanswered`, detail: listed(open.map((q) => q.title)), action: 'Wait for answers or ask the user directly.' })
  const risks = input.memory.filter((m) => m.kind === 'risk' && (m.importance === 'critical' || m.importance === 'high'))
  if (risks.length) add({ severity: 'warning', area: 'team', title: 'Recorded risks', detail: listed(risks.map((r) => r.title)), action: 'Check each one is reflected in the price or the offer terms.' })

  const order: Record<Severity, number> = { critical: 0, warning: 1, info: 2 }
  return out.sort((a, b) => order[a.severity] - order[b.severity])
}
