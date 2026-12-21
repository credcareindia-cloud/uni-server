/**
 * Studio REST routes for the shared workspace: version polling, the computed estimate snapshot,
 * project memory and team questions, kept files, offer drafts and the activity trail.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { prisma } from '../config/database.js'
import {
  ATTACHMENT_CATEGORIES,
  IMPORTANCE,
  MEMORY_KINDS,
  createAttachment,
  createMemory,
  deleteAttachment,
  deleteOffer,
  listActivity,
  listAttachments,
  listMemory,
  listOffers,
  readOffer,
  patchLibrary,
  readAttachment,
  readSnapshot,
  snapshotStaleness,
  updateMemory,
  updateOffer,
  workspaceVersion,
  writeSnapshot,
  type Actor,
  type AttachmentCategory,
  type MemoryKind,
  type OfferContent,
  type OfferStatus,
} from './workspace.js'
import {
  REVISION_REASONS,
  RevisionError,
  compareRevisions,
  createRevision,
  linkOfferToRevision,
  listRevisions,
  readRevisionFile,
  restoreRevision,
  revisionDetail,
  revisionForIssue,
  startFresh,
  workingStatus,
  type RevisionReason,
} from './revisions.js'
import {
  SYSTEM_CATALOG,
  isEstimationSystem,
  listSystemEstimates,
  readSystemEstimate,
  saveSystemEstimate,
  type SystemInputs,
} from './systemEstimates.js'

const ID = /^[A-Za-z0-9_-]{1,80}$/

type AuthedRequest = IncomingMessage & { user?: { id: string; email: string } }

const names = new Map<string, string>()

export async function appActor(req: IncomingMessage): Promise<Actor> {
  const user = (req as AuthedRequest).user
  if (!user) return { userId: 'unknown', name: 'UniQube user', email: '', via: 'app' }
  let name = names.get(user.id)
  if (!name) {
    const row = await prisma.user.findUnique({ where: { id: user.id }, select: { name: true } }).catch(() => null)
    name = row?.name || user.email
    names.set(user.id, name)
  }
  return { userId: user.id, name, email: user.email, via: 'app' }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const raw = (await readBody(req)).toString('utf8')
  return (raw ? JSON.parse(raw) : {}) as T
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

/** Handles `/api/price-sheet` PATCH and `/api/projects/:id/<sub>` routes. Returns false when the path is not ours. */
export async function handleWorkspaceRequest(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> {
  const method = req.method ?? 'GET'

  if (parts.length === 2 && parts[1] === 'price-sheet' && method === 'PATCH') {
    const body = await readJson<{ upsert?: unknown; remove?: unknown }>(req)
    const upsert = Array.isArray(body.upsert) ? body.upsert.filter((row) => row && typeof row === 'object') : []
    const remove = Array.isArray(body.remove) ? body.remove.filter((id): id is string => typeof id === 'string') : []
    const count = await patchLibrary(upsert as Array<Record<string, unknown>>, remove)
    send(res, 200, { ok: true, count })
    return true
  }

  if (parts[1] !== 'projects' || parts.length < 4) return false
  const projectId = parts[2]
  if (!ID.test(projectId)) return false
  const sub = parts[3]
  const itemId = parts[4]
  if (itemId && !ID.test(itemId)) return false

  if (sub === 'system-estimates') {
    if (parts.length === 4 && method === 'GET') {
      send(res, 200, { systems: SYSTEM_CATALOG, estimates: await listSystemEstimates(projectId) })
      return true
    }
    const system = parts[4]
    if (parts.length === 5 && system && isEstimationSystem(system)) {
      if (method === 'GET') {
        send(res, 200, await readSystemEstimate(projectId, system))
        return true
      }
      if (method === 'PUT') {
        const body = await readJson<{ inputs?: unknown }>(req)
        const inputs = body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs) ? body.inputs as SystemInputs : {}
        send(res, 200, await saveSystemEstimate(projectId, system, inputs, await appActor(req)))
        return true
      }
    }
    send(res, 400, { error: 'Choose lgs, precast, hybrid or pods.' })
    return true
  }

  if (sub === 'version' && parts.length === 4 && method === 'GET') {
    const current = await workspaceVersion(projectId)
    if (!current) {
      send(res, 200, { version: 0, changedBy: null, updatedAt: null, snapshotStale: false })
      return true
    }
    const stale = await snapshotStaleness(projectId, await readSnapshot(projectId), current.version)
    send(res, 200, { ...current, snapshotStale: stale != null })
    return true
  }

  if (sub === 'snapshot' && parts.length === 4) {
    if (method === 'GET') {
      send(res, 200, await readSnapshot(projectId))
      return true
    }
    if (method === 'PUT') {
      const body = await readJson<{ version?: unknown; data?: unknown }>(req)
      const version = Number(body.version)
      if (!Number.isFinite(version) || !body.data || typeof body.data !== 'object') {
        send(res, 400, { error: 'Snapshot needs a version and data.' })
        return true
      }
      const current = await workspaceVersion(projectId)
      // A tab that has not caught up with an agent's change must not publish figures for the old data.
      if (current && version < current.version) {
        send(res, 409, { error: 'The project changed since these figures were computed.', version: current.version })
        return true
      }
      await writeSnapshot(projectId, version, body.data)
      send(res, 200, { ok: true })
      return true
    }
  }

  if (sub === 'memory') {
    if (parts.length === 4 && method === 'GET') {
      send(res, 200, await listMemory(projectId, { includeArchived: false }))
      return true
    }
    if (parts.length === 4 && method === 'POST') {
      const body = await readJson<{ kind?: string; title?: string; body?: string; importance?: string; pinned?: boolean }>(req)
      const kind = MEMORY_KINDS.includes(body.kind as MemoryKind) ? (body.kind as MemoryKind) : 'fact'
      if (!body.title?.trim()) {
        send(res, 400, { error: 'A title is required.' })
        return true
      }
      const importance = (IMPORTANCE as readonly string[]).includes(body.importance ?? '') ? body.importance : 'normal'
      send(res, 200, await createMemory(projectId, await appActor(req), { kind, title: body.title, body: body.body, importance, pinned: body.pinned }))
      return true
    }
    if (parts.length === 5 && method === 'PATCH') {
      const body = await readJson<{ title?: string; body?: string; importance?: string; pinned?: boolean; archived?: boolean; answer?: string; status?: 'open' | 'resolved' }>(req)
      const item = await updateMemory(projectId, itemId, await appActor(req), body)
      send(res, item ? 200 : 404, item ?? { error: 'Not found.' })
      return true
    }
  }

  if (sub === 'attachments') {
    if (parts.length === 4 && method === 'GET') {
      send(res, 200, await listAttachments(projectId))
      return true
    }
    if (parts.length === 4 && method === 'POST') {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const name = (url.searchParams.get('name') || 'file').slice(0, 200)
      const category = (ATTACHMENT_CATEGORIES as readonly string[]).includes(url.searchParams.get('category') ?? '')
        ? (url.searchParams.get('category') as AttachmentCategory)
        : 'other'
      const remarks = (url.searchParams.get('remarks') || '').slice(0, 4000)
      const bytes = await readBody(req)
      const meta = await createAttachment(projectId, await appActor(req), {
        name,
        mimeType: String(req.headers['content-type'] || 'application/octet-stream'),
        category,
        remarks,
        bytes,
      })
      send(res, 200, meta)
      return true
    }
    if (parts.length === 5 && method === 'GET') {
      const file = await readAttachment(projectId, itemId)
      if (!file) {
        send(res, 404, { error: 'File not found.' })
        return true
      }
      res.statusCode = 200
      res.setHeader('Content-Type', file.mimeType)
      res.setHeader('Content-Disposition', `attachment; filename="${file.name.replace(/[^\w.\- ]+/g, '_')}"`)
      res.end(file.bytes)
      return true
    }
    if (parts.length === 5 && method === 'DELETE') {
      const ok = await deleteAttachment(projectId, itemId, await appActor(req))
      send(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'File not found.' })
      return true
    }
  }

  if (sub === 'offers') {
    if (parts.length === 4 && method === 'GET') {
      send(res, 200, await listOffers(projectId))
      return true
    }
    if (parts.length === 5 && method === 'PATCH') {
      const body = await readJson<{ status?: OfferStatus; content?: OfferContent; refreshTotals?: boolean }>(req)
      const status = body.status && ['draft', 'issued', 'superseded'].includes(body.status) ? body.status : undefined
      const snapshot = body.refreshTotals ? await readSnapshot(projectId) : undefined
      const actor = await appActor(req)
      const before = status === 'issued' ? await readOffer(projectId, itemId) : null
      const offer = await updateOffer(projectId, itemId, actor, { status, content: body.content, refreshTotals: snapshot })
      if (offer && before && before.status !== 'issued') {
        const revision = await revisionForIssue(projectId, actor, offer.label)
        await linkOfferToRevision(projectId, offer.id, revision.id)
        offer.revisionId = revision.id
      }
      send(res, offer ? 200 : 404, offer ?? { error: 'Offer not found.' })
      return true
    }
    if (parts.length === 5 && method === 'DELETE') {
      const ok = await deleteOffer(projectId, itemId, await appActor(req))
      send(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Only a draft that has not been issued can be deleted.' })
      return true
    }
  }

  if (sub === 'revisions') {
    try {
      return await handleRevisions(req, res, projectId, parts, method)
    } catch (error) {
      if (error instanceof RevisionError) {
        send(res, 400, { error: error.message })
        return true
      }
      throw error
    }
  }

  if (sub === 'activity' && parts.length === 4 && method === 'GET') {
    const url = new URL(req.url ?? '/', 'http://localhost')
    send(res, 200, await listActivity(projectId, Number(url.searchParams.get('limit')) || 50))
    return true
  }

  return false
}

async function handleRevisions(req: IncomingMessage, res: ServerResponse, projectId: string, parts: string[], method: string): Promise<boolean> {
  const itemId = parts[4]
  if (parts.length === 4 && method === 'GET') {
    const [working, revisions] = await Promise.all([workingStatus(projectId), listRevisions(projectId)])
    send(res, 200, { working, revisions })
    return true
  }
  if (parts.length === 4 && method === 'POST') {
    const body = await readJson<{ title?: string; reason?: string; notes?: string }>(req)
    const reason = (REVISION_REASONS as readonly string[]).includes(body.reason ?? '') ? (body.reason as RevisionReason) : 'checkpoint'
    send(res, 200, await createRevision(projectId, await appActor(req), { title: String(body.title ?? ''), reason, notes: body.notes }))
    return true
  }
  if (parts.length === 5 && itemId === 'compare' && method === 'GET') {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const from = url.searchParams.get('from') || ''
    const to = url.searchParams.get('to') || 'working'
    if (!ID.test(from) || !ID.test(to)) {
      send(res, 400, { error: 'Choose two revisions to compare.' })
      return true
    }
    send(res, 200, await compareRevisions(projectId, from, to))
    return true
  }
  if (parts.length === 5 && itemId === 'fresh' && method === 'POST') {
    const body = await readJson<{ keepDocuments?: boolean }>(req)
    send(res, 200, await startFresh(projectId, await appActor(req), { keepDocuments: body.keepDocuments !== false }))
    return true
  }
  if (parts.length === 5 && method === 'GET') {
    const detail = await revisionDetail(projectId, itemId)
    send(res, detail ? 200 : 404, detail ?? { error: 'Revision not found.' })
    return true
  }
  if (parts.length === 6 && parts[5] === 'restore' && method === 'POST') {
    send(res, 200, await restoreRevision(projectId, await appActor(req), itemId))
    return true
  }
  if (parts.length === 7 && parts[5] === 'files' && ID.test(parts[6]) && method === 'GET') {
    const file = await readRevisionFile(projectId, itemId, parts[6])
    if (!file) {
      send(res, 404, { error: 'File not found.' })
      return true
    }
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `inline; filename="${file.name.replace(/[^\w.\- ]+/g, '_')}"`)
    res.end(file.bytes)
    return true
  }
  return false
}
