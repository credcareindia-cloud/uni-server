/**
 * Data access for one estimate workspace (estimation.projects row `p<projectId>` and the tables
 * around it). The studio REST API and the MCP server both go through here, so a change made by an
 * agent and a change made in the app land in the same rows, bump the same version, and leave the
 * same activity trail.
 */
import { randomUUID } from 'node:crypto'
import { query, transaction } from './db.js'

export type Via = 'app' | 'mcp'

export interface Actor {
  userId: string
  name: string
  email: string
  via: Via
  /** AI client name for MCP calls, e.g. "Claude" or "ChatGPT". */
  client?: string
}

export function actorLabel(actor: Actor): string {
  return actor.via === 'mcp' ? `${actor.name} via ${actor.client || 'AI agent'}` : actor.name
}

// Bodies are the studio's own JSON; the server reads them loosely and never rewrites fields it does not own.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Body = Record<string, any>

export interface WorkspaceRow {
  id: string
  name: string
  version: number
  createdAt: string
  updatedAt: string
  changedBy: string | null
  body: Body
}

export const ENGINES = {
  foundation: 'foundation_engine',
  superstructure: 'superstructure_engine',
  architecture: 'architecture_engine',
  mep: 'mep_engine',
  dry_cost: 'dry_cost',
} as const

export type EngineName = keyof typeof ENGINES

export function workspaceId(projectId: number | string): string {
  const raw = String(projectId)
  return raw.startsWith('p') ? raw : `p${raw}`
}

function iso(value: unknown): string {
  return value ? new Date(value as string).toISOString() : ''
}

function rowToWorkspace(row: Record<string, unknown>): WorkspaceRow {
  return {
    id: String(row.id),
    name: String(row.name),
    version: Number(row.version ?? 0),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    changedBy: (row.changed_by as string | null) ?? null,
    body: (row.body as Body) ?? {},
  }
}

export async function readWorkspace(id: string): Promise<WorkspaceRow | null> {
  const result = await query('SELECT id, name, version, created_at, updated_at, changed_by, body FROM estimation.projects WHERE id = $1', [id])
  return result.rows[0] ? rowToWorkspace(result.rows[0]) : null
}

export async function workspaceVersion(id: string): Promise<{ version: number; changedBy: string | null; updatedAt: string } | null> {
  const result = await query('SELECT version, changed_by, updated_at FROM estimation.projects WHERE id = $1', [id])
  const row = result.rows[0]
  return row ? { version: Number(row.version), changedBy: row.changed_by ?? null, updatedAt: iso(row.updated_at) } : null
}

/** The same empty workspace the studio creates on first open; the app fills defaults on load. */
function emptyBody(name: string): Body {
  return {
    projectSetup: { projectName: name, floors: 1, disciplines: [], floorComponents: {}, floorMaterials: {}, completed: false },
    drawingScale: '',
    lines: [],
    tabs: [{ id: 'canvas', kind: 'canvas', title: 'Canvas' }],
    activeTabId: 'canvas',
    stageView: 'takeoff',
    priceSheet: [],
    status: 'idle',
    statusMessage: 'Drop a client drawing PDF to begin',
    activeDocumentId: null,
    projectContext: {},
    measurements: [],
    pageScales: {},
    measureTarget: null,
    revisions: [],
    documents: [],
    chat: { messages: [], worked: {}, mode: 'execute', model: 'gpt-6.1-sol' },
  }
}

export async function ensureWorkspace(id: string, name: string): Promise<WorkspaceRow> {
  const now = new Date().toISOString()
  await query(
    `INSERT INTO estimation.projects (id, name, created_at, updated_at, body, version) VALUES ($1, $2, $3, $3, $4::jsonb, 1)
     ON CONFLICT (id) DO NOTHING`,
    [id, name, now, JSON.stringify(emptyBody(name))],
  )
  const row = await readWorkspace(id)
  if (!row) throw new Error('Could not create the estimate workspace')
  return row
}

export async function logActivity(projectId: string, actor: Actor, action: string, summary: string, detail?: unknown) {
  await query(
    'INSERT INTO estimation.project_activity (project_id, actor, via, action, summary, detail) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
    [projectId, actorLabel(actor), actor.via, action, summary, detail == null ? null : JSON.stringify(detail)],
  )
}

/**
 * Changes the project body under a row lock and bumps the version. An open browser tab sees the new
 * version, reloads, and keeps working on the agent's change instead of overwriting it.
 */
export async function patchWorkspace<T>(
  id: string,
  actor: Actor,
  action: string,
  summary: string,
  mutate: (body: Body) => T,
): Promise<{ version: number; result: T }> {
  return transaction(async (tx) => {
    const locked = await tx.query('SELECT body FROM estimation.projects WHERE id = $1 FOR UPDATE', [id])
    if (!locked.rows[0]) throw new Error('This project has no estimate workspace yet.')
    const body = structuredClone(locked.rows[0].body as Body)
    const result = mutate(body)
    const updated = await tx.query(
      `UPDATE estimation.projects SET body = $2::jsonb, updated_at = now(), version = version + 1, changed_by = $3
       WHERE id = $1 RETURNING version`,
      [id, JSON.stringify(body), actorLabel(actor)],
    )
    await tx.query(
      'INSERT INTO estimation.project_activity (project_id, actor, via, action, summary, detail) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
      [id, actorLabel(actor), actor.via, action, summary, JSON.stringify(result ?? null)],
    )
    return { version: Number(updated.rows[0].version), result }
  })
}

export async function readEngine(id: string, engine: EngineName): Promise<{ state: Body | null; updatedAt: string | null }> {
  const result = await query(`SELECT state, updated_at FROM estimation.${ENGINES[engine]} WHERE project_id = $1`, [id])
  const row = result.rows[0]
  return { state: (row?.state as Body) ?? null, updatedAt: row ? iso(row.updated_at) : null }
}

// ——— estimate snapshot (computed by the app, read by agents) ———

export interface Snapshot {
  version: number
  computedAt: string
  data: Body
}

export async function readSnapshot(id: string): Promise<Snapshot | null> {
  const result = await query('SELECT version, computed_at, data FROM estimation.estimate_snapshot WHERE project_id = $1', [id])
  const row = result.rows[0]
  return row ? { version: Number(row.version), computedAt: iso(row.computed_at), data: row.data as Body } : null
}

export async function writeSnapshot(id: string, version: number, data: unknown) {
  await query(
    `INSERT INTO estimation.estimate_snapshot (project_id, version, computed_at, data) VALUES ($1, $2, now(), $3::jsonb)
     ON CONFLICT (project_id) DO UPDATE SET version = EXCLUDED.version, computed_at = now(), data = EXCLUDED.data`,
    [id, version, JSON.stringify(data)],
  )
}

/** Why the published estimate may not match the saved data, or null when it is current. */
export async function snapshotStaleness(id: string, snapshot: Snapshot | null, version: number): Promise<string | null> {
  if (!snapshot) return 'The estimate has not been calculated yet. Open the project in UniQube once so the app computes it.'
  if (snapshot.version < version) return 'Project data changed after the last calculation. Figures update the next time someone has the estimate open in UniQube.'
  const engines = await query(
    `SELECT max(updated_at) AS at FROM (
       SELECT updated_at FROM estimation.foundation_engine WHERE project_id = $1
       UNION ALL SELECT updated_at FROM estimation.superstructure_engine WHERE project_id = $1
       UNION ALL SELECT updated_at FROM estimation.architecture_engine WHERE project_id = $1
       UNION ALL SELECT updated_at FROM estimation.mep_engine WHERE project_id = $1
     ) engines`,
    [id],
  )
  const at = engines.rows[0]?.at ? new Date(engines.rows[0].at).getTime() : 0
  if (at > new Date(snapshot.computedAt).getTime() + 2000) return 'An engine was re-run after the last calculation. Figures update the next time someone has the estimate open in UniQube.'
  return null
}

// ——— memory and questions ———

export const MEMORY_KINDS = ['fact', 'decision', 'assumption', 'risk', 'client_input', 'instruction', 'question'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]
export const IMPORTANCE = ['low', 'normal', 'high', 'critical'] as const

export interface MemoryItem {
  id: string
  kind: MemoryKind
  title: string
  body: string
  importance: string
  pinned: boolean
  status: 'open' | 'resolved'
  answer: string | null
  answeredBy: string | null
  answeredAt: string | null
  author: string
  via: Via
  archived: boolean
  createdAt: string
  updatedAt: string
}

function rowToMemory(row: Record<string, unknown>): MemoryItem {
  return {
    id: String(row.id),
    kind: row.kind as MemoryKind,
    title: String(row.title),
    body: String(row.body ?? ''),
    importance: String(row.importance),
    pinned: Boolean(row.pinned),
    status: row.status === 'resolved' ? 'resolved' : 'open',
    answer: (row.answer as string | null) ?? null,
    answeredBy: (row.answered_by as string | null) ?? null,
    answeredAt: row.answered_at ? iso(row.answered_at) : null,
    author: String(row.author),
    via: row.via === 'mcp' ? 'mcp' : 'app',
    archived: Boolean(row.archived),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

export async function listMemory(
  projectId: string,
  options: { kind?: MemoryKind; search?: string; includeArchived?: boolean; openOnly?: boolean } = {},
): Promise<MemoryItem[]> {
  const where = ['project_id = $1']
  const params: unknown[] = [projectId]
  if (!options.includeArchived) where.push('archived = false')
  if (options.kind) {
    params.push(options.kind)
    where.push(`kind = $${params.length}`)
  }
  if (options.openOnly) where.push(`status = 'open'`)
  if (options.search?.trim()) {
    params.push(`%${options.search.trim()}%`)
    where.push(`(title ILIKE $${params.length} OR body ILIKE $${params.length} OR coalesce(answer, '') ILIKE $${params.length})`)
  }
  const result = await query(
    `SELECT * FROM estimation.project_memory WHERE ${where.join(' AND ')}
     ORDER BY pinned DESC, CASE importance WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, updated_at DESC`,
    params,
  )
  return result.rows.map(rowToMemory)
}

export async function createMemory(
  projectId: string,
  actor: Actor,
  input: { kind: MemoryKind; title: string; body?: string; importance?: string; pinned?: boolean },
): Promise<MemoryItem> {
  const id = `mem_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const result = await query(
    `INSERT INTO estimation.project_memory (id, project_id, kind, title, body, importance, pinned, author, via)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [id, projectId, input.kind, input.title.trim(), (input.body ?? '').trim(), input.importance ?? 'normal', Boolean(input.pinned), actorLabel(actor), actor.via],
  )
  const item = rowToMemory(result.rows[0])
  const what = item.kind === 'question' ? 'Asked the team' : `Saved ${item.kind.replace('_', ' ')}`
  await logActivity(projectId, actor, item.kind === 'question' ? 'question.ask' : 'memory.save', `${what}: ${item.title}`, { id })
  return item
}

export async function updateMemory(
  projectId: string,
  memoryId: string,
  actor: Actor,
  patch: { title?: string; body?: string; importance?: string; pinned?: boolean; archived?: boolean; answer?: string; status?: 'open' | 'resolved' },
): Promise<MemoryItem | null> {
  const sets: string[] = []
  const params: unknown[] = [memoryId, projectId]
  const add = (column: string, value: unknown) => {
    params.push(value)
    sets.push(`${column} = $${params.length}`)
  }
  if (patch.title != null) add('title', patch.title.trim())
  if (patch.body != null) add('body', patch.body.trim())
  if (patch.importance != null) add('importance', patch.importance)
  if (patch.pinned != null) add('pinned', patch.pinned)
  if (patch.archived != null) add('archived', patch.archived)
  if (patch.answer != null) {
    add('answer', patch.answer.trim())
    add('answered_by', actorLabel(actor))
    sets.push('answered_at = now()')
    if (patch.status == null) add('status', 'resolved')
  }
  if (patch.status != null) add('status', patch.status)
  if (!sets.length) return null
  sets.push('updated_at = now()')
  const result = await query(`UPDATE estimation.project_memory SET ${sets.join(', ')} WHERE id = $1 AND project_id = $2 RETURNING *`, params)
  if (!result.rows[0]) return null
  const item = rowToMemory(result.rows[0])
  const summary =
    patch.answer != null
      ? `Answered: ${item.title}`
      : patch.archived
        ? `Archived ${item.kind.replace('_', ' ')}: ${item.title}`
        : `Updated ${item.kind.replace('_', ' ')}: ${item.title}`
  await logActivity(projectId, actor, patch.answer != null ? 'question.answer' : 'memory.update', summary, { id: memoryId })
  return item
}

// ——— files kept by agents or people, with remarks ———

export const ATTACHMENT_CATEGORIES = ['drawing', 'specification', 'supplier_quote', 'calculation', 'correspondence', 'site', 'other'] as const
export type AttachmentCategory = (typeof ATTACHMENT_CATEGORIES)[number]
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

export interface AttachmentMeta {
  id: string
  name: string
  mimeType: string
  size: number
  category: AttachmentCategory
  remarks: string
  author: string
  via: Via
  createdAt: string
}

function rowToAttachment(row: Record<string, unknown>): AttachmentMeta {
  return {
    id: String(row.id),
    name: String(row.name),
    mimeType: String(row.mime_type),
    size: Number(row.size),
    category: row.category as AttachmentCategory,
    remarks: String(row.remarks ?? ''),
    author: String(row.author),
    via: row.via === 'mcp' ? 'mcp' : 'app',
    createdAt: iso(row.created_at),
  }
}

export async function listAttachments(projectId: string): Promise<AttachmentMeta[]> {
  const result = await query(
    'SELECT id, name, mime_type, size, category, remarks, author, via, created_at FROM estimation.project_attachments WHERE project_id = $1 ORDER BY created_at DESC',
    [projectId],
  )
  return result.rows.map(rowToAttachment)
}

export async function readAttachment(projectId: string, attachmentId: string): Promise<(AttachmentMeta & { bytes: Buffer }) | null> {
  const result = await query('SELECT * FROM estimation.project_attachments WHERE project_id = $1 AND id = $2', [projectId, attachmentId])
  const row = result.rows[0]
  return row ? { ...rowToAttachment(row), bytes: row.bytes as Buffer } : null
}

export async function createAttachment(
  projectId: string,
  actor: Actor,
  input: { name: string; mimeType: string; category: AttachmentCategory; remarks: string; bytes: Buffer },
): Promise<AttachmentMeta> {
  if (!input.bytes.length) throw new Error('The file is empty.')
  if (input.bytes.length > MAX_ATTACHMENT_BYTES) throw new Error(`Files are limited to ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.`)
  const id = `att_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const result = await query(
    `INSERT INTO estimation.project_attachments (id, project_id, name, mime_type, size, category, remarks, bytes, author, via)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, name, mime_type, size, category, remarks, author, via, created_at`,
    [id, projectId, input.name, input.mimeType, input.bytes.length, input.category, input.remarks.trim(), input.bytes, actorLabel(actor), actor.via],
  )
  const meta = rowToAttachment(result.rows[0])
  await logActivity(projectId, actor, 'file.upload', `Stored ${meta.name}${meta.remarks ? ` — ${meta.remarks.slice(0, 140)}` : ''}`, { id, category: meta.category, size: meta.size })
  return meta
}

export async function deleteAttachment(projectId: string, attachmentId: string, actor: Actor): Promise<boolean> {
  const result = await query('DELETE FROM estimation.project_attachments WHERE project_id = $1 AND id = $2 RETURNING name', [projectId, attachmentId])
  if (!result.rows[0]) return false
  await logActivity(projectId, actor, 'file.delete', `Removed ${result.rows[0].name}`, { id: attachmentId })
  return true
}

// ——— offers ———

export type OfferStatus = 'draft' | 'issued' | 'superseded'

export interface OfferContent {
  subject?: string
  coverNote?: string
  validUntil?: string
  paymentTerms?: string[]
  inclusions?: Array<{ description: string; included: boolean }>
  extraTerms?: string[]
  notes?: string
}

export interface OfferRecord {
  id: string
  label: string
  status: OfferStatus
  content: OfferContent
  totals: Body | null
  snapshotVersion: number | null
  /** Revision the offer was issued on. */
  revisionId: string | null
  revisionLabel: string | null
  author: string
  via: Via
  issuedBy: string | null
  issuedAt: string | null
  createdAt: string
  updatedAt: string
}

function rowToOffer(row: Record<string, unknown>): OfferRecord {
  return {
    id: String(row.id),
    label: String(row.label),
    status: (row.status as OfferStatus) ?? 'draft',
    content: (row.content as OfferContent) ?? {},
    totals: (row.totals as Body | null) ?? null,
    snapshotVersion: row.snapshot_version == null ? null : Number(row.snapshot_version),
    revisionId: (row.revision_id as string | null) ?? null,
    revisionLabel: row.revision_number == null ? null : `R${row.revision_number}`,
    author: String(row.author),
    via: row.via === 'mcp' ? 'mcp' : 'app',
    issuedBy: (row.issued_by as string | null) ?? null,
    issuedAt: row.issued_at ? iso(row.issued_at) : null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

export async function listOffers(projectId: string): Promise<OfferRecord[]> {
  const result = await query(
    `SELECT o.*, r.number AS revision_number FROM estimation.offers o
     LEFT JOIN estimation.revisions r ON r.id = o.revision_id
     WHERE o.project_id = $1 ORDER BY o.created_at DESC`,
    [projectId],
  )
  return result.rows.map(rowToOffer)
}

export async function readOffer(projectId: string, offerId: string): Promise<OfferRecord | null> {
  const result = await query('SELECT * FROM estimation.offers WHERE project_id = $1 AND id = $2', [projectId, offerId])
  return result.rows[0] ? rowToOffer(result.rows[0]) : null
}

export async function createOffer(projectId: string, actor: Actor, content: OfferContent, snapshot: Snapshot | null): Promise<OfferRecord> {
  const count = await query('SELECT count(*)::int AS n FROM estimation.offers WHERE project_id = $1', [projectId])
  const label = `Draft ${Number(count.rows[0]?.n ?? 0) + 1}`
  const id = `off_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const totals = snapshot ? offerTotals(snapshot.data) : null
  const result = await query(
    `INSERT INTO estimation.offers (id, project_id, label, status, content, totals, snapshot_version, author, via)
     VALUES ($1, $2, $3, 'draft', $4::jsonb, $5::jsonb, $6, $7, $8) RETURNING *`,
    [id, projectId, label, JSON.stringify(content), totals ? JSON.stringify(totals) : null, snapshot?.version ?? null, actorLabel(actor), actor.via],
  )
  await logActivity(projectId, actor, 'offer.draft', `Drafted offer ${label}${content.subject ? `: ${content.subject}` : ''}`, { id })
  return rowToOffer(result.rows[0])
}

export async function updateOffer(
  projectId: string,
  offerId: string,
  actor: Actor,
  patch: { content?: OfferContent; status?: OfferStatus; refreshTotals?: Snapshot | null },
): Promise<OfferRecord | null> {
  const current = await readOffer(projectId, offerId)
  if (!current) return null
  const content = patch.content ? { ...current.content, ...patch.content } : current.content
  const issuing = patch.status === 'issued' && current.status !== 'issued'
  const totals = patch.refreshTotals ? offerTotals(patch.refreshTotals.data) : current.totals
  const result = await query(
    `UPDATE estimation.offers SET content = $3::jsonb, status = $4, totals = $5::jsonb, snapshot_version = $6,
       issued_by = CASE WHEN $7 THEN $8 ELSE issued_by END, issued_at = CASE WHEN $7 THEN now() ELSE issued_at END, updated_at = now()
     WHERE project_id = $1 AND id = $2 RETURNING *`,
    [
      projectId,
      offerId,
      JSON.stringify(content),
      patch.status ?? current.status,
      totals ? JSON.stringify(totals) : null,
      patch.refreshTotals ? patch.refreshTotals.version : current.snapshotVersion,
      issuing,
      actorLabel(actor),
    ],
  )
  const offer = rowToOffer(result.rows[0])
  const what = issuing ? 'Issued' : patch.status === 'superseded' ? 'Superseded' : 'Updated'
  await logActivity(projectId, actor, issuing ? 'offer.issue' : 'offer.update', `${what} offer ${offer.label}`, { id: offerId })
  return offer
}

export async function deleteOffer(projectId: string, offerId: string, actor: Actor): Promise<boolean> {
  const result = await query(`DELETE FROM estimation.offers WHERE project_id = $1 AND id = $2 AND status <> 'issued' RETURNING label`, [projectId, offerId])
  if (!result.rows[0]) return false
  await logActivity(projectId, actor, 'offer.delete', `Deleted offer ${result.rows[0].label}`, { id: offerId })
  return true
}

/** The money an offer was drafted against, frozen so a later change to the estimate is visible. */
export function offerTotals(data: Body): Body {
  const estimate = (data.estimate ?? {}) as Body
  return {
    currency: data.currency ?? 'AED',
    sellRounded: estimate.sellRounded ?? null,
    sellTotal: estimate.sellTotal ?? null,
    directTotal: estimate.direct?.total ?? null,
    aedPerSqft: estimate.aedPerSqft ?? null,
    gfaM2: estimate.gfaM2 ?? null,
    boq: Array.isArray(estimate.boq) ? estimate.boq.map((row: Body) => ({ system: row.system, label: row.label, amount: row.amount })) : [],
    gateReady: data.gate?.ready ?? null,
    blockers: data.gate?.blockers ?? [],
  }
}

// ——— activity ———

export interface ActivityItem {
  id: number
  actor: string
  via: Via
  action: string
  summary: string
  at: string
}

export async function listActivity(projectId: string, limit = 50): Promise<ActivityItem[]> {
  const result = await query(
    'SELECT id, actor, via, action, summary, at FROM estimation.project_activity WHERE project_id = $1 ORDER BY at DESC LIMIT $2',
    [projectId, Math.max(1, Math.min(200, limit))],
  )
  return result.rows.map((row) => ({
    id: Number(row.id),
    actor: String(row.actor),
    via: row.via === 'mcp' ? 'mcp' : 'app',
    action: String(row.action),
    summary: String(row.summary),
    at: iso(row.at),
  }))
}

// ——— company price library ———

export async function readLibrary(): Promise<Body[]> {
  const result = await query('SELECT rows FROM estimation.price_sheet WHERE id = $1', ['default'])
  return Array.isArray(result.rows[0]?.rows) ? (result.rows[0].rows as Body[]) : []
}

/** Row-level change so two people (or a person and an agent) editing different rates do not overwrite each other. */
export async function patchLibrary(upsert: Body[], remove: string[]): Promise<number> {
  return transaction(async (tx) => {
    const locked = await tx.query('SELECT rows FROM estimation.price_sheet WHERE id = $1 FOR UPDATE', ['default'])
    const rows: Body[] = Array.isArray(locked.rows[0]?.rows) ? locked.rows[0].rows : []
    const drop = new Set(remove)
    const byId = new Map(rows.filter((row) => !drop.has(String(row.id))).map((row) => [String(row.id), row]))
    for (const row of upsert) {
      if (!row || typeof row.id !== 'string') continue
      byId.set(row.id, { ...(byId.get(row.id) ?? {}), ...row })
    }
    const next = [...byId.values()]
    await tx.query(
      `INSERT INTO estimation.price_sheet (id, rows, updated_at) VALUES ('default', $1::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET rows = EXCLUDED.rows, updated_at = now()`,
      [JSON.stringify(next)],
    )
    return next.length
  })
}

export async function deleteWorkspaceExtras(projectId: string) {
  for (const table of ['estimate_snapshot', 'project_memory', 'project_attachments', 'offers', 'project_activity', 'revisions', 'revision_files']) {
    await query(`DELETE FROM estimation.${table} WHERE project_id = $1`, [projectId])
  }
}
