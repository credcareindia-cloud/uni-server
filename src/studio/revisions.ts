/**
 * Estimate revisions, kept like commits. The live estimate (estimation.projects) is the working copy;
 * a revision freezes everything the figures depend on: the project body (lines, rates, measurements,
 * project information), every engine result, the dry cost, the calculated estimate and the drawings.
 * Drawing bytes are copied into revision_files, so a drawing replaced by a newer issue stays readable.
 */
import { createHash, randomUUID } from 'node:crypto'
import { query, transaction, type Tx } from './db.js'
import { ENGINES, actorLabel, type Actor, type Body, type EngineName } from './workspace.js'

export const REVISION_REASONS = ['new_drawings', 'client_change', 'engineering', 'pricing', 'offer_issued', 'checkpoint', 'auto', 'fresh_start'] as const
export type RevisionReason = (typeof REVISION_REASONS)[number]

export const REASON_LABELS: Record<RevisionReason, string> = {
  new_drawings: 'New drawings or revision from client',
  client_change: 'Client change of scope',
  engineering: 'Engineering change',
  pricing: 'Pricing update',
  offer_issued: 'Offer issued',
  checkpoint: 'Checkpoint',
  auto: 'Saved automatically',
  fresh_start: 'New estimate started',
}

export class RevisionError extends Error {}

/** Body keys that only describe the screen, not the estimate. Changing them does not need a revision. */
const SCREEN_KEYS = new Set(['tabs', 'activeTabId', 'stageView', 'status', 'statusMessage', 'activeDocumentId', 'measureTarget', 'chat', 'revisions', 'analyzeProgress'])

const ENGINE_NAMES = Object.keys(ENGINES) as EngineName[]
const LIST_LIMIT = 150

type Engines = Partial<Record<EngineName, Body | null>>

export interface RevisionSummary {
  id: string
  number: number
  label: string
  title: string
  reason: RevisionReason
  reasonLabel: string
  notes: string
  parentId: string | null
  author: string
  via: 'app' | 'mcp'
  createdAt: string
  summary: Body
  offers: Array<{ id: string; label: string; status: string }>
}

export interface WorkingStatus {
  baseRevisionId: string | null
  baseLabel: string | null
  /** True when the estimate differs from the revision it started from (or no revision exists yet). */
  changed: boolean
  documentsAdded: Array<{ id: string; name: string }>
  documentsRemoved: Array<{ id: string; name: string }>
  summary: Body
}

// ——— helpers ———

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Body)
      .sort()
      .filter((key) => (value as Body)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stable((value as Body)[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

function estimateContent(body: Body): Body {
  return Object.fromEntries(Object.entries(body ?? {}).filter(([key]) => !SCREEN_KEYS.has(key)))
}

function fingerprintOf(body: Body, engines: Engines): string {
  return createHash('sha1').update(stable({ estimate: estimateContent(body), engines })).digest('hex')
}

function label(number: number) {
  return `R${number}`
}

function iso(value: unknown): string {
  return value ? new Date(value as string).toISOString() : ''
}

function docsOf(body: Body): Body[] {
  return Array.isArray(body?.documents) ? body.documents : []
}

function docName(doc: Body): string {
  return String(doc.name || doc.sourceName || doc.id)
}

function num(value: unknown): number | null {
  const n = Number(value)
  return value == null || value === '' || !Number.isFinite(n) ? null : n
}

function round(value: number | null, digits = 2): number | null {
  return value == null ? null : Math.round(value * 10 ** digits) / 10 ** digits
}

async function readEngines(tx: Tx, ws: string): Promise<Engines> {
  const out: Engines = {}
  for (const name of ENGINE_NAMES) {
    const result = await tx.query(`SELECT state FROM estimation.${ENGINES[name]} WHERE project_id = $1`, [ws])
    out[name] = (result.rows[0]?.state as Body) ?? null
  }
  return out
}

async function readCurrentEstimate(tx: Tx, ws: string, version: number): Promise<{ data: Body | null; current: boolean }> {
  const result = await tx.query('SELECT version, data FROM estimation.estimate_snapshot WHERE project_id = $1', [ws])
  const row = result.rows[0]
  if (!row) return { data: null, current: false }
  return { data: row.data as Body, current: Number(row.version) >= version }
}

/** The numbers a person scans in a revision list: totals, BOQ by system, counts and drawings. */
function summarize(body: Body, engines: Engines, estimateData: Body | null, current: boolean): Body {
  const est = (estimateData?.estimate ?? null) as Body | null
  const lines: Body[] = Array.isArray(body?.lines) ? body.lines : []
  return {
    currency: estimateData?.currency ?? body?.projectContext?.commercials?.currency ?? 'AED',
    calculated: Boolean(est),
    calculatedForThisVersion: Boolean(est) && current,
    sell: num(est?.sellRounded ?? est?.sellTotal),
    direct: num(est?.direct?.total),
    perSqft: round(num(est?.aedPerSqft)),
    gfaM2: round(num(est?.gfaM2)),
    boq: Array.isArray(est?.boq) ? est!.boq.map((row: Body) => ({ system: row.system, label: row.label, amount: num(row.amount) })) : [],
    offerReady: estimateData?.gate?.ready ?? null,
    blockers: Array.isArray(estimateData?.gate?.blockers) ? estimateData!.gate.blockers.length : null,
    client: body?.projectContext?.client || null,
    lines: lines.length,
    unconfirmedLines: lines.filter((line) => !line.confirmed).length,
    unpricedLines: lines.filter((line) => !(Boolean(line.zeroRated) && Number(line.unitPrice) === 0) && !(Number(line.unitPrice) > 0)).length,
    measurements: Array.isArray(body?.measurements) ? body.measurements.length : 0,
    documents: docsOf(body).map((doc) => ({ id: String(doc.id), name: docName(doc), category: doc.category ?? null, pages: doc.analysis?.pageCount ?? null })),
    engines: Object.fromEntries(
      ENGINE_NAMES.map((name) => {
        const state = engines[name]
        return [name, { ran: Boolean(state?.result ?? (name === 'dry_cost' ? state : null)), approved: Boolean(state?.overrides?.approvedAt) }]
      }),
    ),
  }
}

function rowToSummary(row: Body, offers: RevisionSummary['offers'] = []): RevisionSummary {
  const reason = (REVISION_REASONS as readonly string[]).includes(row.reason) ? (row.reason as RevisionReason) : 'checkpoint'
  return {
    id: String(row.id),
    number: Number(row.number),
    label: label(Number(row.number)),
    title: String(row.title),
    reason,
    reasonLabel: REASON_LABELS[reason],
    notes: String(row.notes ?? ''),
    parentId: (row.parent_id as string | null) ?? null,
    author: String(row.author),
    via: row.via === 'mcp' ? 'mcp' : 'app',
    createdAt: iso(row.created_at),
    summary: (row.summary as Body) ?? {},
    offers,
  }
}

async function activity(tx: Tx, ws: string, actor: Actor, action: string, summary: string, detail: unknown) {
  await tx.query(
    'INSERT INTO estimation.project_activity (project_id, actor, via, action, summary, detail) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
    [ws, actorLabel(actor), actor.via, action, summary, JSON.stringify(detail ?? null)],
  )
}

interface Locked {
  body: Body
  version: number
  baseRevisionId: string | null
}

async function lockProject(tx: Tx, ws: string): Promise<Locked> {
  const result = await tx.query('SELECT body, version, base_revision_id FROM estimation.projects WHERE id = $1 FOR UPDATE', [ws])
  const row = result.rows[0]
  if (!row) throw new RevisionError('This project has no estimate yet. Open it in UniQube first.')
  return { body: (row.body as Body) ?? {}, version: Number(row.version), baseRevisionId: (row.base_revision_id as string | null) ?? null }
}

async function baseFingerprint(tx: Tx, ws: string, baseId: string | null): Promise<{ fingerprint: string; number: number } | null> {
  if (!baseId) return null
  const result = await tx.query('SELECT fingerprint, number FROM estimation.revisions WHERE project_id = $1 AND id = $2', [ws, baseId])
  return result.rows[0] ? { fingerprint: String(result.rows[0].fingerprint), number: Number(result.rows[0].number) } : null
}

interface NewRevision {
  title: string
  reason: RevisionReason
  notes?: string
}

/** Writes one revision of `body` and the current engines. Caller holds the project row lock. */
async function insertRevision(
  tx: Tx,
  ws: string,
  actor: Actor,
  input: NewRevision,
  state: { body: Body; version: number; parentId: string | null; engines?: Engines; fingerprint?: string },
): Promise<RevisionSummary> {
  const engines = state.engines ?? (await readEngines(tx, ws))
  const estimate = await readCurrentEstimate(tx, ws, state.version)
  const next = await tx.query('SELECT coalesce(max(number), -1) + 1 AS n FROM estimation.revisions WHERE project_id = $1', [ws])
  const number = Number(next.rows[0].n)
  const docIds = docsOf(state.body).map((doc) => String(doc.id))
  if (docIds.length) {
    await tx.query(
      `INSERT INTO estimation.revision_files (project_id, doc_id, bytes, size)
       SELECT project_id, doc_id, bytes, size FROM estimation.project_files WHERE project_id = $1 AND doc_id = ANY($2::text[])
       ON CONFLICT (project_id, doc_id) DO NOTHING`,
      [ws, docIds],
    )
  }
  const kept = docIds.length
    ? await tx.query('SELECT doc_id FROM estimation.revision_files WHERE project_id = $1 AND doc_id = ANY($2::text[])', [ws, docIds])
    : { rows: [] as Body[] }
  const id = `rev_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const summary = summarize(state.body, engines, estimate.data, estimate.current)
  const result = await tx.query(
    `INSERT INTO estimation.revisions (id, project_id, number, title, reason, notes, parent_id, source_version, fingerprint, body, engines, estimate, summary, file_ids, author, via)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14::text[], $15, $16) RETURNING *`,
    [
      id,
      ws,
      number,
      input.title.trim().slice(0, 200) || REASON_LABELS[input.reason],
      input.reason,
      (input.notes ?? '').trim().slice(0, 8000),
      state.parentId,
      state.version,
      state.fingerprint ?? fingerprintOf(state.body, engines),
      JSON.stringify(state.body),
      JSON.stringify(engines),
      estimate.data ? JSON.stringify(estimate.data) : null,
      JSON.stringify(summary),
      kept.rows.map((row) => String(row.doc_id)),
      actorLabel(actor),
      actor.via,
    ],
  )
  const saved = rowToSummary(result.rows[0])
  await activity(tx, ws, actor, 'revision.save', `Saved revision ${saved.label}: ${saved.title}`, { id, number, reason: input.reason })
  return saved
}

// ——— public API ———

/** Freeze the working copy as the next revision. Refuses when nothing changed since the last one. */
export async function createRevision(ws: string, actor: Actor, input: NewRevision & { allowUnchanged?: boolean }): Promise<RevisionSummary> {
  return transaction(async (tx) => {
    const project = await lockProject(tx, ws)
    const engines = await readEngines(tx, ws)
    const fingerprint = fingerprintOf(project.body, engines)
    const base = await baseFingerprint(tx, ws, project.baseRevisionId)
    if (base && base.fingerprint === fingerprint && !input.allowUnchanged) {
      throw new RevisionError(`Nothing has changed since ${label(base.number)}.`)
    }
    const saved = await insertRevision(tx, ws, actor, input, { body: project.body, version: project.version, parentId: project.baseRevisionId, engines, fingerprint })
    await tx.query('UPDATE estimation.projects SET base_revision_id = $2 WHERE id = $1', [ws, saved.id])
    return saved
  })
}

/**
 * Called before a save that drops drawings: keeps the state that still had them as a revision, so a
 * replaced drawing is never lost. Does nothing when every dropped drawing is already in a revision.
 */
export async function keepDroppedDrawings(ws: string, actor: Actor, keepIds: string[]): Promise<RevisionSummary | null> {
  return transaction(async (tx) => {
    const found = await tx.query('SELECT body, version, base_revision_id FROM estimation.projects WHERE id = $1 FOR UPDATE', [ws])
    const row = found.rows[0]
    if (!row) return null
    const body = (row.body as Body) ?? {}
    const keep = new Set(keepIds)
    const dropped = docsOf(body).filter((doc) => !keep.has(String(doc.id)))
    if (!dropped.length) return null
    const saved = await tx.query('SELECT doc_id FROM estimation.revision_files WHERE project_id = $1 AND doc_id = ANY($2::text[])', [
      ws,
      dropped.map((doc) => String(doc.id)),
    ])
    const have = new Set(saved.rows.map((r) => String(r.doc_id)))
    const unsaved = dropped.filter((doc) => !have.has(String(doc.id)))
    if (!unsaved.length) return null
    const names = unsaved.map(docName)
    return insertRevision(
      tx,
      ws,
      actor,
      {
        title: `Before removing ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`,
        reason: 'auto',
        notes: 'Saved automatically because drawings were removed from the estimate.',
      },
      { body, version: Number(row.version), parentId: (row.base_revision_id as string | null) ?? null },
    )
  })
}

/** Revision an issued offer belongs to: the current one when nothing changed, otherwise a new one. */
export async function revisionForIssue(ws: string, actor: Actor, offerLabel: string): Promise<RevisionSummary> {
  return transaction(async (tx) => {
    const project = await lockProject(tx, ws)
    const engines = await readEngines(tx, ws)
    const fingerprint = fingerprintOf(project.body, engines)
    const base = await baseFingerprint(tx, ws, project.baseRevisionId)
    if (base && base.fingerprint === fingerprint) {
      const row = await tx.query('SELECT * FROM estimation.revisions WHERE id = $1', [project.baseRevisionId])
      return rowToSummary(row.rows[0])
    }
    const saved = await insertRevision(
      tx,
      ws,
      actor,
      { title: `Offer ${offerLabel} issued`, reason: 'offer_issued' },
      { body: project.body, version: project.version, parentId: project.baseRevisionId, engines, fingerprint },
    )
    await tx.query('UPDATE estimation.projects SET base_revision_id = $2 WHERE id = $1', [ws, saved.id])
    return saved
  })
}

export async function listRevisions(ws: string): Promise<RevisionSummary[]> {
  const [rows, offers] = await Promise.all([
    query(
      `SELECT id, project_id, number, title, reason, notes, parent_id, summary, author, via, created_at
       FROM estimation.revisions WHERE project_id = $1 ORDER BY number DESC`,
      [ws],
    ),
    query('SELECT id, label, status, revision_id FROM estimation.offers WHERE project_id = $1 AND revision_id IS NOT NULL', [ws]),
  ])
  const byRevision = new Map<string, RevisionSummary['offers']>()
  for (const offer of offers.rows) {
    const list = byRevision.get(String(offer.revision_id)) ?? []
    list.push({ id: String(offer.id), label: String(offer.label), status: String(offer.status) })
    byRevision.set(String(offer.revision_id), list)
  }
  return rows.rows.map((row) => rowToSummary(row, byRevision.get(String(row.id)) ?? []))
}

interface Side {
  label: string
  body: Body
  engines: Engines
  summary: Body
}

async function readFull(ws: string, revisionId: string): Promise<(Side & { row: Body }) | null> {
  const result = await query('SELECT * FROM estimation.revisions WHERE project_id = $1 AND id = $2', [ws, revisionId])
  const row = result.rows[0]
  if (!row) return null
  return { label: label(Number(row.number)), body: row.body as Body, engines: row.engines as Engines, summary: row.summary as Body, row }
}

async function readWorking(ws: string): Promise<(Side & { version: number; baseRevisionId: string | null; fingerprint: string }) | null> {
  return transaction(async (tx) => {
    const result = await tx.query('SELECT body, version, base_revision_id FROM estimation.projects WHERE id = $1', [ws])
    const row = result.rows[0]
    if (!row) return null
    const body = (row.body as Body) ?? {}
    const version = Number(row.version)
    const engines = await readEngines(tx, ws)
    const estimate = await readCurrentEstimate(tx, ws, version)
    return {
      label: 'Working copy',
      body,
      engines,
      version,
      baseRevisionId: (row.base_revision_id as string | null) ?? null,
      fingerprint: fingerprintOf(body, engines),
      summary: summarize(body, engines, estimate.data, estimate.current),
    }
  })
}

export async function workingStatus(ws: string): Promise<WorkingStatus | null> {
  const working = await readWorking(ws)
  if (!working) return null
  const base = working.baseRevisionId ? await readFull(ws, working.baseRevisionId) : null
  const before = new Map(base ? docsOf(base.body).map((doc) => [String(doc.id), docName(doc)]) : [])
  const now = new Map(docsOf(working.body).map((doc) => [String(doc.id), docName(doc)]))
  return {
    baseRevisionId: base ? String(base.row.id) : null,
    baseLabel: base ? base.label : null,
    changed: !base || String(base.row.fingerprint) !== working.fingerprint,
    documentsAdded: base ? [...now].filter(([id]) => !before.has(id)).map(([id, name]) => ({ id, name })) : [],
    documentsRemoved: base ? [...before].filter(([id]) => !now.has(id)).map(([id, name]) => ({ id, name })) : [],
    summary: working.summary,
  }
}

/** One revision with its bill lines, for reading without restoring. */
export async function revisionDetail(ws: string, revisionId: string) {
  const full = await readFull(ws, revisionId)
  if (!full) return null
  const offers = await query('SELECT id, label, status FROM estimation.offers WHERE project_id = $1 AND revision_id = $2', [ws, revisionId])
  const lines: Body[] = Array.isArray(full.body.lines) ? full.body.lines : []
  return {
    ...rowToSummary(full.row, offers.rows.map((o) => ({ id: String(o.id), label: String(o.label), status: String(o.status) }))),
    projectContext: full.body.projectContext ?? {},
    lines: lines.map((line) => ({
      id: line.id,
      tag: line.tag,
      system: line.system,
      type: line.type,
      floor: line.floor ?? null,
      quantity: num(line.quantity),
      unit: line.unit,
      unitPrice: num(line.unitPrice),
      amount: round((num(line.quantity) ?? 0) * (num(line.unitPrice) ?? 0)),
      confirmed: Boolean(line.confirmed),
      source: line.source,
    })),
    fileIds: (full.row.file_ids as string[]) ?? [],
  }
}

export async function readRevisionFile(ws: string, revisionId: string, docId: string): Promise<{ name: string; bytes: Buffer } | null> {
  const full = await readFull(ws, revisionId)
  if (!full || !((full.row.file_ids as string[]) ?? []).includes(docId)) return null
  const result = await query('SELECT bytes FROM estimation.revision_files WHERE project_id = $1 AND doc_id = $2', [ws, docId])
  if (!result.rows[0]) return null
  const doc = docsOf(full.body).find((d) => String(d.id) === docId)
  const name = String(doc?.sourceName || doc?.name || docId)
  return { name: name.toLowerCase().endsWith('.pdf') ? name : `${name}.pdf`, bytes: result.rows[0].bytes as Buffer }
}

/** Any drawing that was ever part of a revision of this project. */
export async function readKeptDrawing(ws: string, docId: string): Promise<{ name: string; bytes: Buffer } | null> {
  const result = await query(
    `SELECT f.bytes, r.body FROM estimation.revision_files f
     JOIN estimation.revisions r ON r.project_id = f.project_id AND f.doc_id = ANY(r.file_ids)
     WHERE f.project_id = $1 AND f.doc_id = $2 ORDER BY r.number DESC LIMIT 1`,
    [ws, docId],
  )
  const row = result.rows[0]
  if (!row) return null
  const doc = docsOf(row.body as Body).find((d) => String(d.id) === docId)
  const name = String(doc?.sourceName || doc?.name || docId)
  return { name: name.toLowerCase().endsWith('.pdf') ? name : `${name}.pdf`, bytes: row.bytes as Buffer }
}

// ——— compare ———

function change(from: number | null, to: number | null) {
  return { from, to, change: from == null || to == null ? null : round(to - from) }
}

function flatten(value: unknown, prefix: string, out: Map<string, string>, depth = 0) {
  if (value && typeof value === 'object' && !Array.isArray(value) && depth < 3) {
    for (const [key, inner] of Object.entries(value as Body)) flatten(inner, prefix ? `${prefix}.${key}` : key, out, depth + 1)
    return
  }
  out.set(prefix, stable(value))
}

function short(text: string | undefined): unknown {
  if (text == null) return null
  const value = JSON.parse(text)
  const shown = typeof value === 'string' ? value : text
  return shown.length > 160 ? `${shown.slice(0, 160)}…` : value
}

const LINE_FIELDS = ['tag', 'system', 'type', 'floor', 'quantity', 'unit', 'unitPrice', 'confirmed'] as const

function priceName(row: Body): string {
  return [row.componentLabel, row.materialLabel, row.variantLabel].filter(Boolean).join(' · ') || String(row.id)
}

function capped<T>(items: T[]) {
  return { count: items.length, items: items.slice(0, LIST_LIMIT) }
}

export function diff(a: Side, b: Side) {
  const sa = a.summary
  const sb = b.summary

  const boqA = new Map<string, Body>((sa.boq ?? []).map((row: Body) => [String(row.system), row]))
  const boqB = new Map<string, Body>((sb.boq ?? []).map((row: Body) => [String(row.system), row]))
  const boq = [...new Set([...boqA.keys(), ...boqB.keys()])]
    .map((system) => ({ system, label: boqB.get(system)?.label ?? boqA.get(system)?.label ?? system, ...change(num(boqA.get(system)?.amount) ?? 0, num(boqB.get(system)?.amount) ?? 0) }))
    .filter((row) => row.change !== 0)

  const linesA = new Map<string, Body>((Array.isArray(a.body.lines) ? a.body.lines : []).map((line: Body) => [String(line.id), line]))
  const linesB = new Map<string, Body>((Array.isArray(b.body.lines) ? b.body.lines : []).map((line: Body) => [String(line.id), line]))
  const amount = (line: Body | undefined) => (line ? round((num(line.quantity) ?? 0) * (num(line.unitPrice) ?? 0)) : null)
  const lineView = (line: Body) => ({ id: line.id, tag: line.tag, system: line.system, type: line.type, quantity: num(line.quantity), unit: line.unit, unitPrice: num(line.unitPrice), amount: amount(line) })
  const added = [...linesB.values()].filter((line) => !linesA.has(String(line.id))).map(lineView)
  const removed = [...linesA.values()].filter((line) => !linesB.has(String(line.id))).map(lineView)
  const changed: Body[] = []
  for (const [id, before] of linesA) {
    const after = linesB.get(id)
    if (!after) continue
    const fields: Body = {}
    for (const field of LINE_FIELDS) {
      if (stable(before[field]) !== stable(after[field])) fields[field] = { from: before[field] ?? null, to: after[field] ?? null }
    }
    if (Object.keys(fields).length) changed.push({ id, tag: after.tag, system: after.system, type: after.type, changes: fields, ...change(amount(before), amount(after)) })
  }

  const ratesA = new Map<string, Body>((Array.isArray(a.body.priceSheet) ? a.body.priceSheet : []).map((row: Body) => [String(row.id), row]))
  const ratesB = new Map<string, Body>((Array.isArray(b.body.priceSheet) ? b.body.priceSheet : []).map((row: Body) => [String(row.id), row]))
  const rates: Body[] = []
  for (const [id, after] of ratesB) {
    const before = ratesA.get(id)
    if (!before) {
      rates.push({ id, name: priceName(after), unit: after.unit, from: null, to: num(after.unitPrice), status: after.status ?? null })
    } else if (num(before.unitPrice) !== num(after.unitPrice) || (before.status ?? null) !== (after.status ?? null)) {
      rates.push({ id, name: priceName(after), unit: after.unit, from: num(before.unitPrice), to: num(after.unitPrice), statusFrom: before.status ?? null, status: after.status ?? null })
    }
  }
  for (const [id, before] of ratesA) if (!ratesB.has(id)) rates.push({ id, name: priceName(before), unit: before.unit, from: num(before.unitPrice), to: null })

  const docsA = new Map(docsOf(a.body).map((doc) => [String(doc.id), docName(doc)]))
  const docsB = new Map(docsOf(b.body).map((doc) => [String(doc.id), docName(doc)]))

  const infoA = new Map<string, string>()
  const infoB = new Map<string, string>()
  flatten({ projectContext: a.body.projectContext ?? {}, projectSetup: a.body.projectSetup ?? {} }, '', infoA)
  flatten({ projectContext: b.body.projectContext ?? {}, projectSetup: b.body.projectSetup ?? {} }, '', infoB)
  const info = [...new Set([...infoA.keys(), ...infoB.keys()])]
    .filter((key) => infoA.get(key) !== infoB.get(key))
    .map((key) => ({ field: key, from: short(infoA.get(key)), to: short(infoB.get(key)) }))

  const engines = ENGINE_NAMES.filter((name) => stable(a.engines[name] ?? null) !== stable(b.engines[name] ?? null)).map((name) => ({
    engine: name,
    before: a.engines[name] ? { ranAt: a.engines[name]?.result?.ranAt ?? null, approvedAt: a.engines[name]?.overrides?.approvedAt ?? null } : null,
    after: b.engines[name] ? { ranAt: b.engines[name]?.result?.ranAt ?? null, approvedAt: b.engines[name]?.overrides?.approvedAt ?? null } : null,
  }))

  return {
    from: a.label,
    to: b.label,
    currency: sb.currency ?? sa.currency ?? 'AED',
    totals: {
      sell: change(num(sa.sell), num(sb.sell)),
      direct: change(num(sa.direct), num(sb.direct)),
      perSqft: change(num(sa.perSqft), num(sb.perSqft)),
      gfaM2: change(num(sa.gfaM2), num(sb.gfaM2)),
      lines: change(sa.lines ?? 0, sb.lines ?? 0),
      measurements: change(sa.measurements ?? 0, sb.measurements ?? 0),
    },
    figuresComparable: Boolean(sa.calculated && sb.calculated),
    boq,
    lines: { added: capped(added), removed: capped(removed), changed: capped(changed) },
    rates: capped(rates),
    documents: {
      added: [...docsB].filter(([id]) => !docsA.has(id)).map(([id, name]) => ({ id, name })),
      removed: [...docsA].filter(([id]) => !docsB.has(id)).map(([id, name]) => ({ id, name })),
    },
    projectInfo: capped(info),
    engines,
  }
}

/** `from`/`to` are revision ids or "working". */
export async function compareRevisions(ws: string, from: string, to: string) {
  const load = async (ref: string): Promise<Side> => {
    if (ref === 'working') {
      const working = await readWorking(ws)
      if (!working) throw new RevisionError('This project has no estimate yet.')
      return working
    }
    const full = await readFull(ws, ref)
    if (!full) throw new RevisionError(`Revision ${ref} was not found in this project.`)
    return { ...full, label: `${full.label} ${full.row.title}` }
  }
  return diff(await load(from), await load(to))
}

// ——— restore and start again ———

async function writeEngines(tx: Tx, ws: string, engines: Engines) {
  for (const name of ENGINE_NAMES) {
    const state = engines[name]
    if (state) {
      await tx.query(
        `INSERT INTO estimation.${ENGINES[name]} (project_id, state, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (project_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
        [ws, JSON.stringify(state)],
      )
    } else {
      await tx.query(`DELETE FROM estimation.${ENGINES[name]} WHERE project_id = $1`, [ws])
    }
  }
}

async function checkpointIfChanged(tx: Tx, ws: string, actor: Actor, project: Locked, title: string): Promise<RevisionSummary | null> {
  const engines = await readEngines(tx, ws)
  const fingerprint = fingerprintOf(project.body, engines)
  const base = await baseFingerprint(tx, ws, project.baseRevisionId)
  if (base && base.fingerprint === fingerprint) return null
  const hasWork = docsOf(project.body).length > 0 || (Array.isArray(project.body.lines) && project.body.lines.length > 0) || Object.values(engines).some(Boolean)
  if (!hasWork) return null
  return insertRevision(tx, ws, actor, { title, reason: 'checkpoint', notes: 'Saved automatically so no work is lost.' }, {
    body: project.body,
    version: project.version,
    parentId: project.baseRevisionId,
    engines,
    fingerprint,
  })
}

/**
 * Make a revision the working copy again. Unsaved work is kept first as its own revision, the same
 * way git refuses to drop uncommitted changes.
 */
export async function restoreRevision(ws: string, actor: Actor, revisionId: string) {
  return transaction(async (tx) => {
    const project = await lockProject(tx, ws)
    const found = await tx.query('SELECT * FROM estimation.revisions WHERE project_id = $1 AND id = $2', [ws, revisionId])
    const target = found.rows[0]
    if (!target) throw new RevisionError('That revision was not found in this project.')
    const name = label(Number(target.number))
    const checkpoint = await checkpointIfChanged(tx, ws, actor, project, `Before going back to ${name}`)
    const body = { ...(target.body as Body) }
    for (const key of SCREEN_KEYS) if (key in project.body && key !== 'activeDocumentId') body[key] = project.body[key]
    const updated = await tx.query(
      `UPDATE estimation.projects SET body = $2::jsonb, version = version + 1, updated_at = now(), changed_by = $3, base_revision_id = $4
       WHERE id = $1 RETURNING version`,
      [ws, JSON.stringify(body), actorLabel(actor), revisionId],
    )
    const version = Number(updated.rows[0].version)
    await writeEngines(tx, ws, (target.engines as Engines) ?? {})
    const fileIds = (target.file_ids as string[]) ?? []
    if (fileIds.length) {
      await tx.query(
        `INSERT INTO estimation.project_files (project_id, doc_id, bytes, size)
         SELECT project_id, doc_id, bytes, size FROM estimation.revision_files WHERE project_id = $1 AND doc_id = ANY($2::text[])
         ON CONFLICT (project_id, doc_id) DO NOTHING`,
        [ws, fileIds],
      )
    }
    if (target.estimate) {
      await tx.query(
        `INSERT INTO estimation.estimate_snapshot (project_id, version, computed_at, data) VALUES ($1, $2, now(), $3::jsonb)
         ON CONFLICT (project_id) DO UPDATE SET version = EXCLUDED.version, computed_at = now(), data = EXCLUDED.data`,
        [ws, version, JSON.stringify(target.estimate)],
      )
    } else {
      await tx.query('DELETE FROM estimation.estimate_snapshot WHERE project_id = $1', [ws])
    }
    await activity(tx, ws, actor, 'revision.restore', `Went back to ${name}: ${target.title}`, { id: revisionId, checkpoint: checkpoint?.id ?? null })
    return { version, restored: rowToSummary(target), checkpoint }
  })
}

/**
 * Start a new estimate for the same project. Project information, client inputs and rates stay;
 * bill lines, measurements and engine results start empty. The previous work stays as a revision.
 */
export async function startFresh(ws: string, actor: Actor, options: { keepDocuments: boolean }) {
  return transaction(async (tx) => {
    const project = await lockProject(tx, ws)
    const checkpoint = await checkpointIfChanged(tx, ws, actor, project, 'Before starting a new estimate')
    const body: Body = { ...project.body, lines: [], measurements: [], measureTarget: null }
    if (!options.keepDocuments) {
      body.documents = []
      body.pageScales = {}
      body.activeDocumentId = null
    }
    const updated = await tx.query(
      `UPDATE estimation.projects SET body = $2::jsonb, version = version + 1, updated_at = now(), changed_by = $3, base_revision_id = NULL
       WHERE id = $1 RETURNING version`,
      [ws, JSON.stringify(body), actorLabel(actor)],
    )
    await writeEngines(tx, ws, {})
    await tx.query('DELETE FROM estimation.estimate_snapshot WHERE project_id = $1', [ws])
    await activity(tx, ws, actor, 'revision.fresh', options.keepDocuments ? 'Started a new estimate with the same drawings' : 'Started a new estimate', {
      checkpoint: checkpoint?.id ?? null,
    })
    return { version: Number(updated.rows[0].version), checkpoint }
  })
}

export async function linkOfferToRevision(ws: string, offerId: string, revisionId: string) {
  await query('UPDATE estimation.offers SET revision_id = $3 WHERE project_id = $1 AND id = $2', [ws, offerId, revisionId])
}

export async function deleteRevisions(ws: string) {
  await query('DELETE FROM estimation.revisions WHERE project_id = $1', [ws])
  await query('DELETE FROM estimation.revision_files WHERE project_id = $1', [ws])
}
