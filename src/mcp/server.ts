/**
 * The UniQube estimation MCP server. AI clients (Claude, ChatGPT, Cursor) read project data,
 * drawings, rates and the published estimate, and propose changes. People keep the decisions that
 * matter: agents never verify a rate, confirm a bill line or issue an offer.
 */
import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { prisma } from '../config/database.js'
import { query } from '../studio/db.js'
import {
  ATTACHMENT_CATEGORIES,
  ENGINES,
  IMPORTANCE,
  MAX_ATTACHMENT_BYTES,
  MEMORY_KINDS,
  createAttachment,
  createMemory,
  createOffer,
  ensureWorkspace,
  listActivity,
  listMemory,
  listOffers,
  patchLibrary,
  patchWorkspace,
  readEngine,
  readLibrary,
  readOffer,
  readSnapshot,
  readWorkspace,
  snapshotStaleness,
  workspaceVersion,
  updateMemory,
  updateOffer,
  workspaceId,
  type Actor,
  type Body,
  type EngineName,
  type OfferContent,
} from '../studio/workspace.js'
import {
  REVISION_REASONS,
  RevisionError,
  compareRevisions,
  createRevision,
  listRevisions,
  restoreRevision,
  revisionDetail,
  workingStatus,
} from '../studio/revisions.js'
import {
  SYSTEM_CATALOG,
  isEstimationSystem,
  readSystemEstimate,
  saveSystemEstimate,
  systemEstimateSummaries,
  type SystemInputs,
} from '../studio/systemEstimates.js'
import { DryCostError, dryCostTotals, readDryCost, removeDryCostRow, rowAmount, setDryCostRows, type DryCostInput } from '../studio/dryCostSheet.js'
import { duplicateGroups, findSameLine, normalUnit } from '../studio/lineMatch.js'
import { mcpUserFrom, type McpUser } from './auth.js'
import { appUrl } from './config.js'
import { isPdf, parsePages, pdfPageImage, PAGE_AREAS, pdfPages, searchPages } from './documents.js'
import { rateProblem, reviewEstimate } from './review.js'
import { listSources, loadSource, mimeFor, signedFileUrl } from './sources.js'

const INSTRUCTIONS = `UniQube is the system of record for UNIQUBE estimates. There are four estimation systems:
- LGS buildings: the priced estimate is the drawing studio (take-off, engines, rates, commercials). get_estimate reads those figures. The factory programme sits in the same LGS studio as a preliminary page. get_system_estimate with system lgs reads that programme only: 30,000 sq ft per day and about 150 walls per shift. Do not treat its total as the drawing selling price.
- Precast buildings: walls, slabs, stairs and cores, with concrete, rebar, crane, transport and factory days at about one villa (450 m²) per day.
- Selective hybrids: floor area split across a precast shell, LGS infill and any site-built remainder, plus pods and interface connections. Factory days follow the slowest engine.
- Factory-built pods: bathroom and kitchen pods from the floor schedule, priced for frame, MEP, finishes, fixtures, transport and install. Factory labour uses the assembly crew of 106 people at 30 pods per day, across floor works, assembly and testing, tiling, sanitary and electrical, and dispatch.
Start with list_estimation_systems, then get_system_estimate. save_system_estimate recalculates the total on the server; send inputs, not a sell price.
An LGS drawing estimate is built from four things, in order:
1. Client inputs: drawings, specifications, the quote request and answers to questions.
2. Quantities the app measures from the floor plan for sub structure, super structure, architecture and MEP. It does this by itself when a plan is added, and the team can change any value. There is no approval step.
3. Those quantities, plus any lines added by hand, priced from the rate library. get_estimate gives the bill totals by section; pass include: ['bill'] for every line. Rates whose source is a UAE market figure still need confirming by UNIQUBE. Foundations, finishes and MEP count in the offer only when the team switches them on.
4. UNIQUBE commercials (overhead, margin, finance, contingency, design, commission) applied on top.
The app calculates the estimate; you read the published figures with get_estimate. You cannot run the engines. When rerunNeeded is true, values changed after the last run, so tell the user to press Rerun in UniQube. Beam, cable, pipe and AC sizes are for pricing, not an engineering design.

How to work:
- Start with list_projects, then get_project. For precast, hybrid or pods, read get_system_estimate before advising on price. Read pinned memory before advising: it holds decisions the team already made.
- Cite sources: document id and page for anything read from a drawing, supplier and date for any price.
- Use review_estimate to find gaps before an offer: unpriced or unconfirmed lines, stale rates, missing inputs, red flags, benchmarks out of range.
- Record anything the next person must know with remember (facts, decisions, assumptions, risks, client inputs). Ask the team with ask_team when only they can decide.
- Never bill the same item twice. Read the lines already there before adding; upsert_line_item refuses a line that matches an existing one and gives you its id so you can change it. find_duplicate_lines lists repeats already in the bill.
- Dry cost is the direct material and labour cost behind the bill. Its quantities follow the bill and the engines, so you fill rates, crews and missing rows with set_dry_cost_rows, not quantities that come from elsewhere.
- Drawings carry meaning the text layer does not (plans, symbols, scanned sheets). Use view_document_page to look at a page.
- Store supplier quotes, calculations or correspondence you produce with upload_file and say what they are in remarks.
- Estimates are versioned like git. The live estimate is the working copy; revisions (R0, R1 …) are frozen copies with their drawings, rates, engine results and totals. Use list_revisions and compare_revisions to explain what changed between issues of the drawings or offers; drawings from older revisions open with read_document using their rev: id. Save a revision with save_revision when the user finishes a round of changes. restore_revision keeps unsaved work as a revision first, but confirm with the user before restoring.
- Your changes are proposals. Prices you set are "listed" until a person verifies them; lines you add stay unconfirmed until a person confirms them; offers you write are drafts until a person issues them in UniQube.
- Every change is recorded with the user's name and your client name. Confirm with the user before bulk changes.`

export class ToolError extends Error {}

type Access = { project: { id: number; name: string; status: string; stage: string; buildSystem: string; description: string | null; metadata: unknown; createdAt: Date; updatedAt: Date }; ws: string }

function isAdmin(user: McpUser): boolean {
  return user.role === 'ADMIN' || user.permissions.includes('admin')
}

function accessWhere(user: McpUser): Body {
  const where: Body = { organizationId: user.organizationId }
  if (!isAdmin(user)) where.OR = [{ createdBy: user.userId }, { members: { some: { userId: user.userId } } }]
  return where
}

export async function openProject(user: McpUser, projectId: number, need: 'view' | 'edit'): Promise<Access> {
  const permission = need === 'edit' ? 'estimate.edit' : 'estimate.view'
  if (!user.permissions.includes(permission)) throw new ToolError(`Your UniQube account does not have "${need === 'edit' ? 'Edit' : 'View'} estimates" permission.`)
  const project = await prisma.project.findFirst({
    where: { ...accessWhere(user), id: projectId },
    select: { id: true, name: true, status: true, stage: true, buildSystem: true, description: true, metadata: true, createdAt: true, updatedAt: true },
  })
  if (!project) throw new ToolError(`Project ${projectId} was not found, or you are not a member of it.`)
  return { project: { ...project, status: String(project.status), stage: String(project.stage), buildSystem: String(project.buildSystem) }, ws: workspaceId(project.id) }
}

function actorOf(user: McpUser): Actor {
  return { userId: user.userId, name: user.name, email: user.email, via: 'mcp', client: user.client }
}

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }] }
}

function round(value: unknown, digits = 2): number | null {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n * 10 ** digits) / 10 ** digits : null
}

function clip(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length <= max ? text : `${text.slice(0, max)}… [cut at ${max} characters]`
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'item'
}

const projectId = z.number().int().positive().describe('UniQube project id (from list_projects)')
const readOnly = { readOnlyHint: true, openWorldHint: false } as const
const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const

function lineView(l: Body) {
  return {
    id: l.id,
    tag: l.tag,
    system: l.system,
    element: l.element ?? null,
    type: l.type,
    floor: l.floor ?? null,
    quantity: l.quantity,
    unit: l.unit,
    unitPrice: l.unitPrice,
    amount: round(Number(l.quantity) * Number(l.unitPrice)),
    widthMm: l.widthMm || null,
    heightMm: l.heightMm || null,
    lengthMm: l.lengthMm ?? null,
    areaM2: l.areaM2 ?? null,
    rateRowId: l.rateRowId ?? null,
    source: l.source,
    confirmed: Boolean(l.confirmed),
    pageRef: l.pageRef ?? null,
    notes: l.notes || '',
  }
}

function priceView(row: Body, today = new Date()) {
  const problem = rateProblem(row, today)
  return {
    id: row.id,
    discipline: row.discipline,
    component: row.componentLabel,
    material: row.materialLabel,
    variant: row.variantLabel,
    unit: row.unit,
    unitPrice: row.unitPrice,
    zeroRated: Boolean(row.zeroRated),
    rateKind: row.zeroRated && Number(row.unitPrice) === 0 ? 'free' : Number(row.unitPrice) > 0 ? 'priced' : 'unpriced',
    currency: row.currency || 'AED',
    materialCost: row.materialCost ?? null,
    fabCost: row.fabCost ?? null,
    installCost: row.installCost ?? null,
    labourCost: row.labourCost ?? null,
    procurementAllowance: row.procurementAllowance ?? null,
    specification: row.specification ?? null,
    supplier: row.supplier ?? null,
    validUntil: row.validUntil ?? null,
    qtyMin: row.qtyMin ?? null,
    qtyMax: row.qtyMax ?? null,
    taxBasis: row.taxBasis ?? null,
    deliveryBasis: row.deliveryBasis ?? null,
    scopeBasis: row.scopeBasis ?? null,
    version: row.version ?? 1,
    status: row.status ?? 'listed',
    rateDate: row.rateDate ?? null,
    rateSource: row.rateSource ?? null,
    quotable: !problem,
    issue: problem,
    notes: row.notes || '',
  }
}

/** The MEP state without its drawing coordinates: thousands of points that say nothing in text. */
function mepWithoutDrawing(state: Body): Body {
  const { marks, routes, ...inputs } = (state.inputs ?? {}) as Body
  const runs = new Map<string, { sheet: string; kind: string; size: string; wire?: string; runs: number; metresOnPlan: number; metresUpAndDown: number }>()
  for (const route of Array.isArray(routes) ? (routes as Body[]) : []) {
    const key = [route.drawingId, route.kind, route.size, route.wire].join('|')
    const row = runs.get(key) ?? { sheet: String(route.drawingId ?? ''), kind: String(route.kind ?? ''), size: String(route.size ?? ''), ...(route.wire ? { wire: `${route.wire} mm²` } : {}), runs: 0, metresOnPlan: 0, metresUpAndDown: 0 }
    row.runs += 1
    row.metresOnPlan += Number(route.lengthM) || 0
    row.metresUpAndDown += Number(route.dropM) || 0
    runs.set(key, row)
  }
  return {
    ...state,
    inputs: { ...inputs, symbolsOnPlan: Array.isArray(marks) ? marks.length : 0, runsOnPlan: [...runs.values()].map((row) => ({ ...row, metresOnPlan: round(row.metresOnPlan), metresUpAndDown: round(row.metresUpAndDown) })) },
  }
}

/** Direct cost of the measured bill, before markups. A line replaced by an added line is not counted twice. */
function billSummary(bill: unknown) {
  if (!Array.isArray(bill) || !bill.length) return null
  const lines = (bill as Body[]).filter((line) => line.leftOut !== 'takeoff')
  const sum = (rows: Body[]) => round(rows.reduce((total, line) => total + (Number(line.amount) || 0), 0))
  return {
    wholeBuilding: sum(lines),
    inThisOffer: sum(lines.filter((line) => line.inOffer)),
    sections: [...new Set(lines.map((line) => String(line.section)))].map((section) => {
      const rows = lines.filter((line) => line.section === section)
      return { section, wholeBuilding: sum(rows), inThisOffer: sum(rows.filter((line) => line.inOffer)), lines: rows.length, unpriced: rows.filter((line) => line.rate == null).length }
    }),
  }
}

function billLines(bill: unknown) {
  if (!Array.isArray(bill)) return []
  return (bill as Body[]).map((line) => ({
    section: line.section, group: line.group, code: line.code, description: line.description, unit: line.unit,
    qty: round(line.qty), wastePct: line.waste, rate: line.rate, amount: round(line.amount), rateId: line.rowId ?? line.commercial ?? null,
    inOffer: Boolean(line.inOffer), ...(line.leftOut ? { leftOut: line.leftOut } : {}), note: line.note,
  }))
}

async function engineSummary(ws: string, engine: EngineName) {
  const { state, updatedAt } = await readEngine(ws, engine)
  if (!state) return { engine, ran: false }
  const result: Body | null = state.result ?? null
  const flags: Body[] = Array.isArray(result?.flags) ? result!.flags : []
  const red = flags.filter((f) => f.severity === 'red' || f.severity === 'stop' || f.level === 'red').length
  return {
    engine,
    ran: Boolean(result),
    ranAt: result?.ranAt ?? null,
    savedAt: updatedAt,
    redFlags: red,
    otherFlags: flags.length - red,
    blocked: Boolean(result?.blocked),
  }
}

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: 'uniqube-estimation', title: 'UniQube Estimation', version: '1.0.0' }, { instructions: INSTRUCTIONS })

  function tool<S extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; input: S; annotations: Body },
    run: (args: z.objectOutputType<S, z.ZodTypeAny>, user: McpUser) => Promise<unknown>,
  ) {
    const register = server.registerTool.bind(server) as unknown as (name: string, config: Body, cb: unknown) => void
    register(
      name,
      { title: config.title, description: config.description, inputSchema: config.input, annotations: { title: config.title, ...config.annotations } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (args: any, extra: any): Promise<CallToolResult> => {
        try {
          const out = await run(args, mcpUserFrom(extra.authInfo))
          return out && typeof out === 'object' && 'content' in (out as Body) ? (out as CallToolResult) : ok(out)
        } catch (error) {
          const message = error instanceof ToolError || error instanceof RevisionError || error instanceof DryCostError ? error.message : `UniQube could not do that: ${error instanceof Error ? error.message : String(error)}`
          return { isError: true, content: [{ type: 'text', text: message }] }
        }
      },
    )
  }

  // ——— reading ———

  tool(
    'list_projects',
    {
      title: 'List projects',
      description: 'Projects you can see in UniQube, newest activity first, with the current estimate total and open questions.',
      input: {
        search: z.string().optional().describe('Part of the project name or description'),
        stage: z.enum(['TENDER', 'PROJECT']).optional().describe('TENDER = estimating, PROJECT = won and running'),
        limit: z.number().int().min(1).max(100).default(25),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      if (!user.permissions.includes('estimate.view')) throw new ToolError('Your UniQube account does not have "View estimates" permission.')
      const where: Body = accessWhere(user)
      if (args.stage) where.stage = args.stage
      if (args.search?.trim()) {
        const and = [{ OR: [{ name: { contains: args.search.trim(), mode: 'insensitive' } }, { description: { contains: args.search.trim(), mode: 'insensitive' } }] }]
        where.AND = where.OR ? [{ OR: where.OR }, ...and] : and
        delete where.OR
      }
      const projects = await prisma.project.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        take: 500,
        select: { id: true, displayNumber: true, name: true, status: true, stage: true, buildSystem: true, updatedAt: true },
      })
      const ids = projects.map((p) => workspaceId(p.id))
      const est = ids.length
        ? await query(
            `SELECT p.id, p.updated_at, p.body->'projectContext'->>'client' AS client,
               s.data->'estimate'->>'sellRounded' AS sell, s.data->>'currency' AS currency, s.data->'gate'->>'ready' AS ready,
               (SELECT count(*)::int FROM estimation.project_memory m WHERE m.project_id = p.id AND m.kind = 'question' AND m.status = 'open' AND NOT m.archived) AS open_questions
             FROM estimation.projects p LEFT JOIN estimation.estimate_snapshot s ON s.project_id = p.id WHERE p.id = ANY($1::text[])`,
            [ids],
          )
        : { rows: [] as Body[] }
      const byId = new Map<string, Body>(est.rows.map((r: Body) => [String(r.id), r] as [string, Body]))
      const systemById = await systemEstimateSummaries(ids)
      return {
        projects: projects
          .map((p) => {
          const e = byId.get(workspaceId(p.id))
          return {
            projectId: p.id,
            number: p.displayNumber,
            name: p.name,
            stage: p.stage,
            status: p.status,
            buildSystem: p.buildSystem,
            systemEstimates: systemById.get(workspaceId(p.id)) ?? [],
            client: e?.client || null,
            estimateStarted: Boolean(e),
            sellTotal: e?.sell ? Number(e.sell) : null,
            currency: e?.currency ?? null,
            offerReady: e?.ready == null ? null : e.ready === 'true',
            openQuestions: e?.open_questions ?? 0,
            lastChange: new Date(Math.max(p.updatedAt.getTime(), e?.updated_at ? new Date(e.updated_at).getTime() : 0)).toISOString(),
          }
        })
          .sort((a, b) => b.lastChange.localeCompare(a.lastChange))
          .slice(0, args.limit),
      }
    },
  )

  tool(
    'get_project',
    {
      title: 'Get project',
      description: 'Everything about one project in a single call: client and job information, floors, settings, commercials, engine status, headline estimate, pinned memory, open questions, files and offers. Call this first.',
      input: { projectId },
      annotations: readOnly,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'view')
      const row = await readWorkspace(ws)
      const body = row?.body ?? null
      const ctx: Body = body?.projectContext ?? {}
      const [snapshot, engines, memory, offers, quote, members] = await Promise.all([
        readSnapshot(ws),
        Promise.all((['foundation', 'superstructure', 'architecture', 'mep'] as EngineName[]).map((e) => engineSummary(ws, e))),
        listMemory(ws),
        listOffers(ws),
        prisma.quoteRequest.findFirst({ where: { projectId: project.id }, orderBy: { createdAt: 'desc' } }),
        prisma.projectMember.findMany({ where: { projectId: project.id }, select: { role: true, user: { select: { name: true, email: true } } } }),
      ])
      const sources = await listSources(project.id, ws, body)
      const estimate: Body = snapshot?.data?.estimate ?? {}
      const lines: Body[] = Array.isArray(body?.lines) ? body!.lines : []
      return {
        projectId: project.id,
        name: project.name,
        stage: project.stage,
        status: project.status,
        buildSystem: project.buildSystem,
        systemEstimates: (await systemEstimateSummaries([ws])).get(ws) ?? [],
        estimationUrls: {
          lgs: `${appUrl()}/projects/${project.id}/estimate`,
          precast: `${appUrl()}/projects/${project.id}/estimate/precast`,
          hybrid: `${appUrl()}/projects/${project.id}/estimate/hybrid`,
          pods: `${appUrl()}/projects/${project.id}/estimate/pods`,
        },
        description: project.description,
        team: members.map((m) => ({ name: m.user.name || m.user.email, role: m.role })),
        quoteRequest: quote ? { from: quote.name, email: quote.email, projectName: quote.projectName, note: quote.note, source: quote.source, status: quote.status, receivedAt: quote.createdAt.toISOString() } : null,
        estimateStarted: Boolean(row),
        version: row?.version ?? null,
        lastChangedBy: row?.changedBy ?? null,
        lastChangedAt: row?.updatedAt ?? null,
        info: {
          client: ctx.client ?? '',
          consultant: ctx.consultant ?? '',
          projectNumber: ctx.projectNumber ?? '',
          location: ctx.location ?? '',
          buildingType: ctx.buildingType ?? '',
          description: ctx.description ?? '',
          scopeNotes: ctx.scopeNotes ?? '',
          drawingScale: body?.drawingScale ?? '',
        },
        floors: ctx.floors ?? [],
        settings: ctx.jobInputs ?? {},
        commercials: ctx.commercials ?? {},
        engines,
        estimate: snapshot
          ? {
              currency: snapshot.data.currency ?? 'AED',
              sellRounded: estimate.sellRounded ?? null,
              directCost: round(estimate.direct?.total),
              aedPerSqft: round(estimate.aedPerSqft),
              gfaM2: round(estimate.gfaM2),
              offerReady: snapshot.data.gate?.ready ?? null,
              blockers: snapshot.data.gate?.blockers ?? [],
              computedAt: snapshot.computedAt,
              stale: await snapshotStaleness(ws, snapshot, row?.version ?? 0),
            }
          : null,
        bill: { lines: lines.length, unconfirmed: lines.filter((l) => !l.confirmed).length, unpriced: lines.filter((l) => Number(l.quantity) > 0 && !(Boolean(l.zeroRated) && Number(l.unitPrice) === 0) && !(Number(l.unitPrice) > 0)).length },
        pinnedMemory: memory.filter((m) => m.pinned || m.importance === 'critical').map((m) => ({ id: m.id, kind: m.kind, title: m.title, body: m.body, importance: m.importance })),
        openQuestions: memory.filter((m) => m.kind === 'question' && m.status === 'open').map((m) => ({ id: m.id, title: m.title, importance: m.importance, askedBy: m.author })),
        memoryCount: memory.length,
        files: sources.map((s) => ({ id: s.id, name: s.name, kind: s.kind, category: s.category, pages: s.pageCount })),
        offers: offers.map((o) => ({ id: o.id, label: o.label, status: o.status, total: o.totals?.sellRounded ?? null, author: o.author, updatedAt: o.updatedAt })),
        appUrl: `${appUrl()}/projects/${project.id}/estimate`,
      }
    },
  )

  tool(
    'get_estimate',
    {
      title: 'Get estimate',
      description: 'The estimate as UniQube last calculated it: totals, cost by system, allowances, mark-up stack, floor areas, benchmark checks, warnings and whether the offer can go. Says when the figures are out of date.',
      input: {
        projectId,
        include: z.array(z.enum(['bill', 'cbd', 'qto'])).optional().describe('Add every measured bill line with quantity, rate and amount (bill), the detailed cost breakdown (cbd) or the quantity take-off (qto). Large.'),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      const [row, snapshot] = await Promise.all([readWorkspace(ws), readSnapshot(ws)])
      if (!snapshot) return { calculated: false, note: 'This estimate has not been calculated yet. Someone needs to open it in UniQube once.' }
      const e: Body = snapshot.data.estimate ?? {}
      const out: Body = {
        calculated: true,
        computedAt: snapshot.computedAt,
        stale: await snapshotStaleness(ws, snapshot, row?.version ?? 0),
        currency: snapshot.data.currency ?? 'AED',
        sellRounded: e.sellRounded,
        sellTotal: round(e.sellTotal),
        costTotal: round(e.costTotal),
        usdTotal: round(e.usdTotal),
        aedPerSqft: round(e.aedPerSqft),
        usdPerSqft: round(e.usdPerSqft),
        gfaM2: round(e.gfaM2),
        gfaSqft: round(e.gfaSqft),
        floorAreas: e.floorAreas,
        direct: e.direct,
        markups: e.stack,
        systems: e.systems,
        allowances: e.allowances,
        boq: e.boq,
        benchmarks: e.benchmarks,
        warnings: e.warnings,
        lineCount: e.lineCount,
        unconfirmedCount: e.unconfirmedCount,
        offerGate: snapshot.data.gate ?? null,
        measuredBill: billSummary(e.bill),
        rerunNeeded: Boolean(row?.body.projectContext?.rerun || snapshot.data.rerunNeeded),
      }
      if (args.include?.includes('bill')) out.bill = billLines(e.bill)
      if (args.include?.includes('cbd')) out.cbd = e.cbd
      if (args.include?.includes('qto')) out.qto = e.qto
      return out
    },
  )

  tool(
    'get_engine_results',
    {
      title: 'Get engine results',
      description: 'Inputs, changes by the team, flags and quantities from one engine. The app runs all engines by itself when a plan is added; after a change the team presses Rerun. MEP also lists every conduit, cable, pipe and duct type with its runs and metres, and each circuit and AC unit.',
      input: {
        projectId,
        engine: z.enum(['foundation', 'superstructure', 'architecture', 'mep', 'dry_cost']).describe('foundation = sub structure, superstructure = LGS/HRS frame, dry_cost = installation labour'),
        maxChars: z.number().int().min(2000).max(200000).default(60000),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      const { state, updatedAt } = await readEngine(ws, args.engine as keyof typeof ENGINES)
      if (!state) return { engine: args.engine, ran: false, note: 'This engine has not been opened for this project.' }
      // Quantities first, so a long reply is cut in the inputs and not in the figures.
      const { result, ...inputs } = args.engine === 'mep' ? mepWithoutDrawing(state) : state
      return ok(clip({ engine: args.engine, savedAt: updatedAt, result: result ?? null, ...inputs }, args.maxChars))
    },
  )

  tool(
    'list_line_items',
    {
      title: 'List bill lines',
      description: 'Measured and priced bill lines (the take-off). Filter to find unpriced, unconfirmed or agent-added lines.',
      input: {
        projectId,
        search: z.string().optional().describe('Words from the tag, type, system, element or notes. Lines with every word, or with any of them when none has all'),
        filter: z.enum(['all', 'unconfirmed', 'unpriced', 'from_agents']).default('all'),
        floor: z.number().int().optional(),
        limit: z.number().int().min(1).max(500).default(200),
        offset: z.number().int().min(0).default(0),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      const row = await readWorkspace(ws)
      let lines: Body[] = Array.isArray(row?.body.lines) ? row!.body.lines : []
      if (args.filter === 'unconfirmed') lines = lines.filter((l) => !l.confirmed)
      if (args.filter === 'unpriced') lines = lines.filter((l) => Number(l.quantity) > 0 && !(Boolean(l.zeroRated) && Number(l.unitPrice) === 0) && !(Number(l.unitPrice) > 0))
      if (args.filter === 'from_agents') lines = lines.filter((l) => l.source === 'ai')
      if (args.floor != null) lines = lines.filter((l) => l.floor === args.floor)
      if (args.search?.trim()) {
        // Every word first. If no line has them all ("D03 D05"), lines with any of them.
        const terms = args.search.toLowerCase().split(/[\s,;]+/).filter(Boolean)
        const has = (l: Body, term: string) => `${l.tag} ${l.type} ${l.system} ${l.element ?? ''} ${l.notes}`.toLowerCase().includes(term)
        const all = lines.filter((l) => terms.every((term) => has(l, term)))
        lines = all.length ? all : lines.filter((l) => terms.some((term) => has(l, term)))
      }
      return { total: lines.length, offset: args.offset, lines: lines.slice(args.offset, args.offset + args.limit).map(lineView) }
    },
  )

  tool(
    'list_documents',
    {
      title: 'List documents',
      description: 'Every file UniQube holds for the project: estimate drawings, project documents, the quote request drawing, Revit sheets and files stored by people or agents, with remarks.',
      input: { projectId },
      annotations: readOnly,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'view')
      const row = await readWorkspace(ws)
      return { documents: await listSources(project.id, ws, row?.body ?? null) }
    },
  )

  tool(
    'read_document',
    {
      title: 'Read document',
      description: 'Text of a PDF page by page (title blocks, schedules, notes, dimensions), or the content of a text, CSV or image file. Always returns a 30-minute download link for the original. Scanned pages have no text: open the link instead.',
      input: {
        projectId,
        documentId: z.string().describe('Id from list_documents, e.g. doc:abc or att:xyz'),
        pages: z.string().optional().describe('Pages to read, e.g. "1-3,7". Default: all pages.'),
        maxChars: z.number().int().min(1000).max(150000).default(40000),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'view')
      const row = await readWorkspace(ws)
      const file = await loadSource(project.id, ws, row?.body ?? null, args.documentId)
      if (!file) throw new ToolError(`No document ${args.documentId} in this project. Use list_documents.`)
      const link = signedFileUrl(project.id, args.documentId)
      if (isPdf(file.bytes, file.mimeType)) {
        const all = await pdfPages(file.bytes)
        const wanted = parsePages(args.pages, all.length)
        let budget = args.maxChars
        const pages: Array<{ page: number; text: string }> = []
        for (const p of wanted) {
          if (budget <= 0) break
          const text = all[p - 1] || '[no text layer on this page: scanned or vector-only, open the download link]'
          pages.push({ page: p, text: text.slice(0, budget) })
          budget -= text.length
        }
        const more = wanted.filter((p) => !pages.some((x) => x.page === p))
        return { name: file.name, pageCount: all.length, pages, unreadPages: more.length ? more : undefined, download: link }
      }
      if (/^text\/|json|csv|xml/.test(file.mimeType)) return { name: file.name, text: clip(file.bytes.toString('utf8'), args.maxChars), download: link }
      if (/^image\/(png|jpeg|webp|gif)$/.test(file.mimeType) && file.bytes.length <= 4 * 1024 * 1024) {
        return { content: [{ type: 'text', text: JSON.stringify({ name: file.name, download: link }) }, { type: 'image', data: file.bytes.toString('base64'), mimeType: file.mimeType }] }
      }
      return { name: file.name, mimeType: file.mimeType, size: file.bytes.length, note: 'This file type has no readable text here. Open the download link.', download: link }
    },
  )

  tool(
    'view_document_page',
    {
      title: 'Look at a drawing page',
      description: 'A picture of one PDF page or image file, to read plans, symbols, schedules drawn as lines, and scanned sheets. Use read_document first when the text layer is enough. Before you quote a size or quantity in small print, look again with area set to the part of the sheet it is on.',
      input: {
        projectId,
        documentId: z.string().describe('Id from list_documents'),
        page: z.number().int().positive().default(1),
        area: z.enum(PAGE_AREAS).default('full').describe('Zoom into one part of a PDF page to read small text'),
        maxPx: z.number().int().min(600).max(2400).default(1600).describe('Longest side in pixels'),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'view')
      const row = await readWorkspace(ws)
      const file = await loadSource(project.id, ws, row?.body ?? null, args.documentId)
      if (!file) throw new ToolError(`No document ${args.documentId} in this project. Use list_documents.`)
      if (isPdf(file.bytes, file.mimeType)) {
        const { png, pageCount } = await pdfPageImage(file.bytes, args.page, args.maxPx, args.area)
        return { content: [{ type: 'text', text: JSON.stringify({ name: file.name, documentId: args.documentId, page: args.page, area: args.area, pageCount }) }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }] }
      }
      if (/^image\/(png|jpeg|webp|gif)$/.test(file.mimeType) && file.bytes.length <= 8 * 1024 * 1024) {
        return { content: [{ type: 'text', text: JSON.stringify({ name: file.name, documentId: args.documentId }) }, { type: 'image', data: file.bytes.toString('base64'), mimeType: file.mimeType }] }
      }
      throw new ToolError(`${file.name} is ${file.mimeType}, which cannot be shown as a picture.`)
    },
  )

  tool(
    'search_documents',
    {
      title: 'Search documents',
      description: 'Find which pages of the project PDFs mention something (all words must appear), e.g. "fire rating", "door schedule", "wind load".',
      input: {
        projectId,
        query: z.string().min(2),
        documentIds: z.array(z.string()).optional().describe('Limit to these documents'),
        limit: z.number().int().min(1).max(50).default(15),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'view')
      const row = await readWorkspace(ws)
      const body = row?.body ?? null
      const sources = (await listSources(project.id, ws, body)).filter(
        (s) => (args.documentIds ? args.documentIds.includes(s.id) : true) && (s.mimeType === 'application/pdf' || s.name.toLowerCase().endsWith('.pdf')),
      )
      const hits: Array<{ documentId: string; name: string; page: number; snippet: string; score: number }> = []
      const skipped: string[] = []
      for (const source of sources.slice(0, 30)) {
        try {
          const file = await loadSource(project.id, ws, body, source.id)
          if (!file || !isPdf(file.bytes, file.mimeType)) continue
          for (const hit of searchPages(await pdfPages(file.bytes), args.query, args.limit)) hits.push({ documentId: source.id, name: source.name, ...hit })
        } catch {
          skipped.push(source.name)
        }
      }
      return { query: args.query, hits: hits.sort((a, b) => b.score - a.score).slice(0, args.limit), searched: sources.length, couldNotRead: skipped.length ? skipped : undefined }
    },
  )

  tool(
    'search_prices',
    {
      title: 'Search prices',
      description: "Rates in the project's price sheet and the company rate library. Shows whether each rate can be quoted today (verified within 90 days, 30 for steel, aluminium and copper).",
      input: {
        projectId: projectId.optional().describe('Include this project’s own price sheet'),
        query: z.string().optional().describe('Words to match in component, material, variant or notes'),
        scope: z.enum(['project', 'library', 'both']).default('both'),
        onlyProblems: z.boolean().default(false).describe('Only rates that cannot be quoted yet'),
        limit: z.number().int().min(1).max(300).default(60),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      if (!user.permissions.includes('estimate.view')) throw new ToolError('Your UniQube account does not have "View estimates" permission.')
      const words = (args.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
      const match = (row: Body) => {
        const text = `${row.componentLabel} ${row.materialLabel} ${row.variantLabel} ${row.notes} ${row.id}`.toLowerCase()
        return words.every((w) => text.includes(w))
      }
      const out: Body = {}
      if (args.scope !== 'library') {
        if (!args.projectId) throw new ToolError('Give a projectId to search a project price sheet.')
        const { ws } = await openProject(user, args.projectId, 'view')
        const row = await readWorkspace(ws)
        const rows = (Array.isArray(row?.body.priceSheet) ? row!.body.priceSheet : []).filter(match).map((r: Body) => priceView(r))
        out.project = (args.onlyProblems ? rows.filter((r: Body) => !r.quotable) : rows).slice(0, args.limit)
      }
      if (args.scope !== 'project') {
        const rows = (await readLibrary()).filter(match).map((r) => priceView(r))
        out.library = (args.onlyProblems ? rows.filter((r) => !r.quotable) : rows).slice(0, args.limit)
      }
      return out
    },
  )

  tool(
    'review_estimate',
    {
      title: 'Review estimate',
      description: 'Checks the estimate the way a senior estimator would and lists what needs attention, most serious first: offer blockers, engine flags, unpriced or unconfirmed lines, rates that cannot be quoted, missing inputs, unscaled measurements, benchmarks out of range, unanswered questions and recorded risks. Use the findings as a starting point and look for what the rules cannot see.',
      input: { projectId },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      const row = await readWorkspace(ws)
      if (!row) return { findings: [{ severity: 'critical', area: 'data', title: 'Estimate not started', detail: 'Nobody has opened the estimate for this project yet.', action: 'Open it in UniQube and upload the drawings.' }] }
      const snapshot = await readSnapshot(ws)
      const [foundation, superstructure, architecture, mep] = await Promise.all(
        (['foundation', 'superstructure', 'architecture', 'mep'] as EngineName[]).map(async (e) => (await readEngine(ws, e)).state),
      )
      const findings = reviewEstimate({
        body: row.body,
        snapshot,
        staleness: await snapshotStaleness(ws, snapshot, row.version),
        engines: { foundation, superstructure, architecture, mep },
        memory: await listMemory(ws),
      })
      return {
        summary: { critical: findings.filter((f) => f.severity === 'critical').length, warning: findings.filter((f) => f.severity === 'warning').length, info: findings.filter((f) => f.severity === 'info').length },
        findings,
      }
    },
  )

  tool(
    'get_memory',
    {
      title: 'Get project memory',
      description: 'What the team and agents recorded about this project: facts, decisions, assumptions, risks, client inputs, instructions and questions with their answers.',
      input: {
        projectId,
        kind: z.enum(MEMORY_KINDS).optional(),
        search: z.string().optional(),
        includeArchived: z.boolean().default(false),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      return { items: await listMemory(ws, { kind: args.kind, search: args.search, includeArchived: args.includeArchived }) }
    },
  )

  tool(
    'get_activity',
    {
      title: 'Get activity',
      description: 'Recent changes to the estimate by people and agents, newest first.',
      input: { projectId, limit: z.number().int().min(1).max(200).default(40) },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      return { activity: await listActivity(ws, args.limit) }
    },
  )

  tool(
    'list_offers',
    {
      title: 'List offers',
      description: 'Offer drafts and issued offers for the project, with the totals each was written against.',
      input: { projectId },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      return { offers: await listOffers(ws) }
    },
  )

  // ——— writing ———

  tool(
    'update_project_info',
    {
      title: 'Update project information',
      description: 'Set client and job information, floors and the settings the engines read (door and window heights, plinth, soil bearing, line load, cooling, offer validity). Only the fields you pass change.',
      input: {
        projectId,
        client: z.string().optional(),
        consultant: z.string().optional(),
        projectNumber: z.string().optional(),
        location: z.string().optional(),
        buildingType: z.string().optional(),
        description: z.string().optional(),
        scopeNotes: z.string().optional().describe('Replaces the scope notes. Read them first and keep what still applies.'),
        floors: z
          .array(z.object({ level: z.number().int(), name: z.string().optional(), heightMm: z.number().positive().optional(), areaM2: z.number().positive().optional() }))
          .optional()
          .describe('Floors to add or change, matched by level. Other floors are kept.'),
        settings: z
          .object({
            doorHeightMm: z.number().positive().nullable().optional(),
            windowHeightMm: z.number().positive().nullable().optional(),
            plinthAboveNglMm: z.number().min(0).nullable().optional(),
            soilBearingKpa: z.number().positive().nullable().optional(),
            lineLoadKnM: z.number().positive().nullable().optional(),
            coolingWm2: z.number().positive().nullable().optional(),
            floorToFloorMm: z.number().positive().nullable().optional(),
            quoteValidUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          })
          .optional(),
        reason: z.string().describe('Where this came from, e.g. "Client email 12 Dec" or "Drawing A-101 title block"'),
      },
      annotations: writes,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'edit')
      await ensureWorkspace(ws, project.name)
      const changed: string[] = []
      const { version } = await patchWorkspace(ws, actorOf(user), 'project.update', `Updated project information (${args.reason})`, (body) => {
        const ctx: Body = (body.projectContext ??= {})
        for (const key of ['client', 'consultant', 'projectNumber', 'location', 'buildingType', 'description', 'scopeNotes'] as const) {
          if (args[key] != null) {
            ctx[key] = args[key]
            changed.push(key)
          }
        }
        if (args.floors?.length) {
          const floors: Body[] = Array.isArray(ctx.floors) ? ctx.floors : []
          for (const f of args.floors) {
            const at = floors.findIndex((x) => x.level === f.level)
            const next = { ...(at >= 0 ? floors[at] : { level: f.level, name: `Level ${f.level}`, heightMm: 3000 }), ...Object.fromEntries(Object.entries(f).filter(([, v]) => v != null)) }
            if (at >= 0) floors[at] = next
            else floors.push(next)
          }
          ctx.floors = floors.sort((a, b) => a.level - b.level)
          changed.push('floors')
        }
        if (args.settings) {
          ctx.jobInputs = { measurementUnit: 'm2', quoteValidUntil: '', ...(ctx.jobInputs ?? {}), ...args.settings }
          changed.push(...Object.keys(args.settings).map((k) => `settings.${k}`))
        }
        return { changed, reason: args.reason }
      })
      return { ok: true, changed, version, note: 'Open estimates in UniQube reload with this change.' }
    },
  )

  tool(
    'update_commercials',
    {
      title: 'Update commercials',
      description: 'Change mark-ups, allowances or currency settings for this project only. Commercial terms are a management decision: only change them when the user tells you to.',
      input: {
        projectId,
        changes: z
          .object({
            overheadPct: z.number().min(0).max(100),
            marginPct: z.number().min(0).max(95),
            financePct: z.number().min(0).max(100),
            contingencyPct: z.number().min(0).max(100),
            designPct: z.number().min(0).max(100),
            commissionPct: z.number().min(0).max(100),
            customsPct: z.number().min(0).max(100),
            corporateTaxPct: z.number().min(0).max(100),
            importedMaterialPct: z.number().min(0).max(100),
            usdRate: z.number().positive(),
            lgsKgPerM2: z.number().min(0),
            hrsKgPerM2: z.number().min(0),
            lgsRatePerKg: z.number().min(0),
            hrsRatePerKg: z.number().min(0),
            installPerM2: z.number().min(0),
            m2PerContainer: z.number().positive(),
            trailerPerContainer: z.number().min(0),
            prelimsPct: z.number().min(0).max(100),
            prelimsLumpSum: z.number().min(0),
            includeSteelAllowance: z.boolean().describe('Price steel from a kg/m² ratio before a plan is measured. Measured steel is always in the price.'),
            includeInstallation: z.boolean(),
            includeLogistics: z.boolean(),
            includePrelims: z.boolean(),
            includeMep: z.boolean(),
          })
          .partial(),
        reason: z.string().describe('Who asked for it and why'),
      },
      annotations: writes,
    },
    async (args, user) => {
      const keys = Object.keys(args.changes)
      if (!keys.length) throw new ToolError('Pass at least one change.')
      const { project, ws } = await openProject(user, args.projectId, 'edit')
      await ensureWorkspace(ws, project.name)
      const { result, version } = await patchWorkspace(ws, actorOf(user), 'commercials.update', `Changed ${keys.join(', ')} (${args.reason})`, (body) => {
        const ctx: Body = (body.projectContext ??= {})
        const before: Body = {}
        for (const k of keys) before[k] = ctx.commercials?.[k] ?? null
        ctx.commercials = { ...(ctx.commercials ?? {}), ...args.changes }
        return { before, after: args.changes, reason: args.reason }
      })
      return { ok: true, ...result, version }
    },
  )

  tool(
    'set_price',
    {
      title: 'Set a price',
      description:
        'Record a rate from a supplier quote, invoice or price list, in this project’s price sheet, the company library, or both. Update an existing row by rowId, or add a new one. The rate is stored as "listed": a person must verify it in UniQube before it can go on an offer.',
      input: {
        scope: z.enum(['project', 'library', 'both']),
        projectId: projectId.optional().describe('Required for project or both'),
        rowId: z.string().optional().describe('Existing row id from search_prices'),
        unitPrice: z.number().min(0).describe('Direct rate per unit before mark-ups. 0 is unpriced unless zeroRated is true.'),
        zeroRated: z.boolean().optional().describe('True when 0 means free of charge, not unpriced'),
        specification: z.string().optional(),
        validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        taxBasis: z.string().optional(),
        deliveryBasis: z.string().optional(),
        scopeBasis: z.string().optional(),
        qtyMin: z.number().optional(),
        qtyMax: z.number().optional(),
        currency: z.string().default('AED'),
        unit: z.string().optional().describe('Required for a new row, e.g. m2, m, kg, nr, ls'),
        materialCost: z.number().min(0).optional(),
        fabCost: z.number().min(0).optional(),
        installCost: z.number().min(0).optional(),
        discipline: z.enum(['civil', 'arch', 'struct', 'mep']).optional().describe('Required for a new row'),
        component: z.string().optional().describe('New row: e.g. "External wall"'),
        material: z.string().optional().describe('New row: e.g. "Fibre cement board"'),
        variant: z.string().optional().describe('New row: e.g. "12 mm Cemboard"'),
        rateSource: z.string().min(3).describe('Supplier and quote number, invoice, or price list'),
        rateDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Date of the quote or invoice'),
        notes: z.string().optional(),
      },
      annotations: writes,
    },
    async (args, user) => {
      if (!user.permissions.includes('estimate.edit')) throw new ToolError('Your UniQube account does not have "Edit estimates" permission.')
      const split = [args.materialCost, args.fabCost, args.installCost]
      if (args.unitPrice === 0 && !args.zeroRated) throw new ToolError('A zero rate is unpriced unless zeroRated is true.')
      if (split.some((v) => v != null)) {
        const sum = split.reduce((s: number, v) => s + (v ?? 0), 0)
        if (args.unitPrice > 0 && Math.abs(sum - args.unitPrice) > 0.01 * args.unitPrice) throw new ToolError(`materialCost + fabCost + installCost (${sum}) must equal unitPrice (${args.unitPrice}).`)
      }
      const fields: Body = {
        unitPrice: args.unitPrice,
        currency: args.currency,
        status: 'listed',
        rateSource: `${args.rateSource} (via ${user.client}, ${user.name})`,
        rateDate: args.rateDate,
        ...(args.unit ? { unit: args.unit } : {}),
        ...(args.materialCost != null ? { materialCost: args.materialCost } : {}),
        ...(args.fabCost != null ? { fabCost: args.fabCost } : {}),
        ...(args.installCost != null ? { installCost: args.installCost } : {}),
        ...(args.notes != null ? { notes: args.notes } : {}),
        ...(args.zeroRated != null ? { zeroRated: args.zeroRated } : {}),
        ...(args.specification != null ? { specification: args.specification } : {}),
        ...(args.validUntil != null ? { validUntil: args.validUntil } : {}),
        ...(args.taxBasis != null ? { taxBasis: args.taxBasis } : {}),
        ...(args.deliveryBasis != null ? { deliveryBasis: args.deliveryBasis } : {}),
        ...(args.scopeBasis != null ? { scopeBasis: args.scopeBasis } : {}),
        ...(args.qtyMin != null ? { qtyMin: args.qtyMin } : {}),
        ...(args.qtyMax != null ? { qtyMax: args.qtyMax } : {}),
      }
      const library = await readLibrary()
      let row: Body | undefined = args.rowId ? library.find((r) => r.id === args.rowId) : undefined
      let access: Access | null = null
      let projectSheet: Body[] | null = null
      if (args.scope !== 'library') {
        if (!args.projectId) throw new ToolError('Give a projectId for scope "project" or "both".')
        access = await openProject(user, args.projectId, 'edit')
        await ensureWorkspace(access.ws, access.project.name)
        projectSheet = ((await readWorkspace(access.ws))?.body.priceSheet ?? []) as Body[]
        row = (args.rowId ? projectSheet.find((r) => r.id === args.rowId) : undefined) ?? row
      }
      if (args.rowId && !row) throw new ToolError(`No price row ${args.rowId}. Use search_prices.`)
      if (!row) {
        if (!args.discipline || !args.component || !args.material || !args.variant || !args.unit) throw new ToolError('A new row needs discipline, component, material, variant and unit.')
        row = {
          id: `ai-${slug(args.component)}-${slug(args.variant)}-${randomUUID().slice(0, 6)}`,
          discipline: args.discipline,
          componentId: slug(args.component),
          componentLabel: args.component,
          materialId: slug(args.material),
          materialLabel: args.material,
          variantId: slug(args.variant),
          variantLabel: args.variant,
          unit: args.unit,
          notes: '',
        }
      }
      const next = { ...row, ...fields, version: Number(row.version ?? 0) + 1 }
      const before = { unitPrice: row.unitPrice ?? null, status: row.status ?? null, rateDate: row.rateDate ?? null }
      const label = `${next.variantLabel || next.materialLabel}: ${args.unitPrice} ${args.currency}/${next.unit}`
      const result: Body = { rowId: next.id, status: 'listed', before }
      if (args.scope !== 'project') {
        await patchLibrary([next], [])
        result.library = 'updated'
      }
      if (access) {
        const { version } = await patchWorkspace(access.ws, actorOf(user), 'price.set', `Set rate ${label} from ${args.rateSource}`, (body) => {
          const sheet: Body[] = Array.isArray(body.priceSheet) && body.priceSheet.length ? body.priceSheet : structuredClone(library)
          const at = sheet.findIndex((r) => r.id === next.id)
          if (at >= 0) sheet[at] = { ...sheet[at], ...fields }
          else sheet.push(next)
          body.priceSheet = sheet
          return { rowId: next.id, before, after: fields }
        })
        result.project = 'updated'
        result.version = version
      }
      result.note = 'A person verifies this rate in the UniQube price sheet before it can go on an offer. Lines already using this row pick up the new rate when re-priced in the app.'
      return result
    },
  )

  tool(
    'upsert_line_item',
    {
      title: 'Add or change a bill line',
      description:
        'Add a bill line you measured or found in the drawings, or change one. Lines you touch become unconfirmed until a person confirms them in UniQube. Say where the quantity came from in notes (document and page).',
      input: {
        projectId,
        lineId: z.string().optional().describe('Existing line id to change; leave out to add a new line'),
        tag: z.string().optional(),
        system: z.string().optional().describe('e.g. Wall, Roof, Floor, Openings, Ceiling, Steel, Foundation, MEP'),
        element: z.string().optional().describe('Element id from the UniQube catalog when known, e.g. ext-wall'),
        type: z.string().optional().describe('Description, e.g. "External wall 150 LGS with cement board"'),
        floor: z.number().int().nullable().optional(),
        quantity: z.number().min(0).optional(),
        unit: z.string().optional().describe('Changing the unit clears the rate unless you give a new unitPrice'),
        unitPrice: z.number().min(0).optional(),
        rateRowId: z.string().optional().describe('Price row the rate came from'),
        widthMm: z.number().min(0).optional(),
        heightMm: z.number().min(0).optional(),
        lengthMm: z.number().min(0).optional(),
        areaM2: z.number().min(0).optional(),
        pageRef: z.number().int().positive().optional(),
        notes: z.string().describe('Source and reasoning, e.g. "A-201 p3 window schedule, 14 nr W2"'),
        allowDuplicate: z.boolean().optional().describe('Set only when a matching line exists and this really is a separate item. Say why in notes.'),
      },
      annotations: writes,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'edit')
      await ensureWorkspace(ws, project.name)
      const { lineId, projectId: _ignored, allowDuplicate, ...fields } = args
      const patch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
      const { result, version } = await patchWorkspace(ws, actorOf(user), lineId ? 'line.update' : 'line.add', `${lineId ? 'Changed' : 'Added'} bill line ${args.tag || args.type || lineId}`, (body) => {
        const lines: Body[] = Array.isArray(body.lines) ? body.lines : (body.lines = [])
        if (lineId) {
          const at = lines.findIndex((l) => l.id === lineId)
          if (at < 0) throw new ToolError(`No line ${lineId}. Use list_line_items.`)
          const before = lineView(lines[at])
          // A rate belongs to its unit: AED 720 per m² is not AED 720 per door.
          const unitChanged = patch.unit !== undefined && normalUnit(patch.unit) !== normalUnit(lines[at].unit)
          const dropRate = unitChanged && patch.unitPrice === undefined && Number(lines[at].unitPrice) > 0
          lines[at] = { ...lines[at], ...patch, ...(dropRate ? { unitPrice: 0, rateRowId: undefined } : {}), confirmed: false }
          return {
            line: lineView(lines[at]),
            before,
            ...(dropRate ? { warning: `The rate of ${before.unitPrice} was per ${before.unit}, so it was cleared when the unit changed to ${patch.unit}. This line needs a rate per ${patch.unit}.` } : {}),
          }
        }
        if (args.quantity == null || !args.unit || !(args.type || args.tag)) throw new ToolError('A new line needs quantity, unit and a type or tag.')
        const same = allowDuplicate ? null : findSameLine(lines, patch)
        if (same) {
          throw new ToolError(
            `This is already in the bill (${same.why}): line ${same.line.id}, "${same.line.tag || same.line.type}", ${same.line.quantity} ${same.line.unit}${same.line.floor != null ? `, floor ${same.line.floor}` : ''}${same.line.confirmed ? ', confirmed' : ''}. Change that line with lineId "${same.line.id}", or set allowDuplicate with the reason in notes if it is a separate item.`,
          )
        }
        const line: Body = {
          id: `ai-${randomUUID().slice(0, 8)}`,
          tag: '',
          system: '',
          widthMm: 0,
          heightMm: 0,
          type: '',
          quantity: 0,
          unit: '',
          unitPrice: 0,
          notes: '',
          ...patch,
          source: 'ai',
          confirmed: false,
        }
        lines.push(line)
        return { line: lineView(line) }
      })
      return { ok: true, ...result, version, note: 'The line is unconfirmed until a person confirms it in UniQube.' }
    },
  )

  tool(
    'remove_line_item',
    {
      title: 'Remove a bill line',
      description: 'Remove an unconfirmed bill line, for example a duplicate or one an agent added by mistake. Confirmed lines can only be removed in UniQube.',
      input: { projectId, lineId: z.string(), reason: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'edit')
      const { result, version } = await patchWorkspace(ws, actorOf(user), 'line.remove', `Removed bill line ${args.lineId} (${args.reason})`, (body) => {
        const lines: Body[] = Array.isArray(body.lines) ? body.lines : []
        const line = lines.find((l) => l.id === args.lineId)
        if (!line) throw new ToolError(`No line ${args.lineId}.`)
        if (line.confirmed) throw new ToolError('That line is confirmed. Ask the team to remove it in UniQube, or use ask_team.')
        body.lines = lines.filter((l) => l.id !== args.lineId)
        return { removed: lineView(line), reason: args.reason }
      })
      return { ok: true, ...result, version }
    },
  )

  tool(
    'find_duplicate_lines',
    {
      title: 'Find duplicate bill lines',
      description: 'Bill lines that look like the same item billed more than once: same floor and unit with the same tag or description. Check the drawings before removing one.',
      input: { projectId },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      const row = await readWorkspace(ws)
      const groups = duplicateGroups(Array.isArray(row?.body.lines) ? row!.body.lines : [])
      return { groups: groups.map((group) => ({ why: group.why, lines: group.lines.map(lineView) })) }
    },
  )

  // ——— dry cost ———

  tool(
    'get_dry_cost',
    {
      title: 'Get dry cost',
      description: 'The dry cost sheet: material and labour rows with quantity, rate and amount, before mark-ups. Filter to the rows that still need a rate. Quantities come from the bill and the engines.',
      input: {
        projectId,
        kind: z.enum(['material', 'labour', 'both']).default('both'),
        onlyMissing: z.boolean().default(false).describe('Only rows without a quantity or rate'),
        limit: z.number().int().min(1).max(500).default(200),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      const sheet = await readDryCost(ws)
      const view = (rows: Body[]) => {
        const wanted = args.onlyMissing ? rows.filter((r) => r.qty == null || r.rate == null) : rows
        return { total: wanted.length, rows: wanted.slice(0, args.limit).map((r) => ({ ...r, amount: rowAmount(r) })) }
      }
      return {
        totals: dryCostTotals(sheet),
        ...(args.kind !== 'labour' ? { material: view(sheet.material) } : {}),
        ...(args.kind !== 'material' ? { labour: view(sheet.labour) } : {}),
      }
    },
  )

  tool(
    'set_dry_cost_rows',
    {
      title: 'Fill dry cost rows',
      description: 'Set rates, crews and remarks on dry cost rows, or add missing rows, up to 40 at a time. Give rowId to change a row. Put the rate source in remarks. Rows that repeat an existing item are refused with the id of the existing row.',
      input: {
        projectId,
        rows: z
          .array(
            z.object({
              kind: z.enum(['material', 'labour']),
              rowId: z.string().optional().describe('Row id from get_dry_cost; leave out to add a row'),
              code: z.string().max(60).optional(),
              description: z.string().max(400).optional(),
              trade: z.string().max(80).optional().describe('Labour only'),
              gang: z.number().min(0).optional().describe('Labour only: crew size'),
              qty: z.number().min(0).optional(),
              unit: z.string().max(20).optional(),
              rate: z.number().min(0).optional().describe('Direct rate per unit in the project currency'),
              remarks: z.string().max(400).optional(),
              allowDuplicate: z.boolean().optional(),
            }),
          )
          .min(1)
          .max(40),
      },
      annotations: writes,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'edit')
      await ensureWorkspace(ws, project.name)
      const { result, version, totals } = await setDryCostRows(ws, actorOf(user), args.rows as DryCostInput[])
      return { ok: true, ...result, totals, version }
    },
  )

  tool(
    'remove_dry_cost_row',
    {
      title: 'Remove a dry cost row',
      description: 'Remove a row from the dry cost sheet, for example a duplicate. A row that comes from the bill or an engine stays hidden after this.',
      input: { projectId, kind: z.enum(['material', 'labour']), rowId: z.string(), reason: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'edit')
      const { result, version, totals } = await removeDryCostRow(ws, actorOf(user), args.kind, args.rowId, args.reason)
      return { ok: true, ...result, totals, version }
    },
  )

  tool(
    'remember',
    {
      title: 'Remember',
      description:
        'Save something about the project the team and future agents must know: a fact from the drawings, a decision, an assumption you made, a risk, what the client said, or a standing instruction. Keep the title short; put detail and the source in body.',
      input: {
        projectId,
        kind: z.enum(['fact', 'decision', 'assumption', 'risk', 'client_input', 'instruction']),
        title: z.string().min(3).max(200),
        body: z.string().max(8000).default(''),
        importance: z.enum(IMPORTANCE).default('normal'),
        pinned: z.boolean().default(false).describe('Pinned items are shown first in get_project'),
      },
      annotations: writes,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'edit')
      await ensureWorkspace(ws, project.name)
      return { saved: await createMemory(ws, actorOf(user), args as Parameters<typeof createMemory>[2]) }
    },
  )

  tool(
    'ask_team',
    {
      title: 'Ask the team',
      description: 'Leave a question for the UNIQUBE team when only they can decide (engineering choice, commercial call, missing client input). It appears in the project in UniQube; read the answer later with get_memory.',
      input: {
        projectId,
        question: z.string().min(5).max(300),
        context: z.string().max(8000).default('').describe('Why it matters and what you found, with document and page'),
        importance: z.enum(IMPORTANCE).default('normal'),
      },
      annotations: writes,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'edit')
      await ensureWorkspace(ws, project.name)
      return { asked: await createMemory(ws, actorOf(user), { kind: 'question', title: args.question, body: args.context, importance: args.importance }) }
    },
  )

  tool(
    'update_memory',
    {
      title: 'Update memory',
      description: 'Correct, pin, archive or answer a memory item. Pass answer to record the answer to a question (for example when the user tells you).',
      input: {
        projectId,
        memoryId: z.string(),
        title: z.string().max(200).optional(),
        body: z.string().max(8000).optional(),
        importance: z.enum(IMPORTANCE).optional(),
        pinned: z.boolean().optional(),
        archived: z.boolean().optional().describe('Archive items that no longer apply instead of leaving them wrong'),
        answer: z.string().max(8000).optional(),
        reopen: z.boolean().optional().describe('Mark an answered question open again'),
      },
      annotations: writes,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'edit')
      const { projectId: _p, memoryId, reopen, ...patch } = args
      const item = await updateMemory(ws, memoryId, actorOf(user), { ...patch, ...(reopen ? { status: 'open' as const } : {}) })
      if (!item) throw new ToolError(`No memory item ${memoryId}, or nothing to change.`)
      return { updated: item }
    },
  )

  tool(
    'upload_file',
    {
      title: 'Store a file',
      description:
        'Keep a file in the project: a supplier quote, a calculation, a comparison table, correspondence, site photos. Give the content as base64, as text, or as an https URL to fetch. Say what it is and why it matters in remarks.',
      input: {
        projectId,
        name: z.string().min(1).max(200).describe('File name with extension, e.g. "Steel quote Emirates Steel 2026-12-14.pdf"'),
        category: z.enum(ATTACHMENT_CATEGORIES),
        remarks: z.string().min(3).max(4000),
        base64: z.string().optional(),
        text: z.string().optional(),
        url: z.string().url().optional(),
        mimeType: z.string().optional(),
      },
      annotations: writes,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'edit')
      const given = [args.base64, args.text, args.url].filter((v) => v != null).length
      if (given !== 1) throw new ToolError('Pass exactly one of base64, text or url.')
      let bytes: Buffer
      let mimeType = args.mimeType || mimeFor(args.name, args.text != null ? 'text/plain' : 'application/octet-stream')
      if (args.base64 != null) bytes = Buffer.from(args.base64.replace(/^data:[^,]+,/, ''), 'base64')
      else if (args.text != null) bytes = Buffer.from(args.text, 'utf8')
      else {
        const url = new URL(args.url!)
        if (url.protocol !== 'https:' || /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[)/.test(url.hostname)) throw new ToolError('Only public https URLs can be fetched.')
        const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) })
        if (!response.ok) throw new ToolError(`Fetching the URL failed: HTTP ${response.status}.`)
        if (Number(response.headers.get('content-length') || 0) > MAX_ATTACHMENT_BYTES) throw new ToolError('That file is over 25 MB.')
        bytes = Buffer.from(await response.arrayBuffer())
        if (!args.mimeType) mimeType = response.headers.get('content-type')?.split(';')[0] || mimeType
      }
      await ensureWorkspace(ws, project.name)
      const stored = await createAttachment(ws, actorOf(user), { name: args.name, mimeType, category: args.category, remarks: args.remarks, bytes })
      return { stored: { ...stored, documentId: `att:${stored.id}` } }
    },
  )

  const offerShape = {
    subject: z.string().max(300).optional(),
    coverNote: z.string().max(6000).optional().describe('Letter text to the client above the price'),
    validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Only a date the team gave. Leave out for the standard validity'),
    paymentTerms: z.array(z.string().max(300)).max(12).optional().describe('Replaces the standard payment terms on this offer. Only terms the team gave: never make them up'),
    inclusions: z.array(z.object({ description: z.string().max(300), included: z.boolean() })).max(60).optional().describe('Scope list: included and excluded items'),
    extraTerms: z.array(z.string().max(600)).max(30).optional().describe('Clarifications, qualifications and assumptions the team gave. Never make up delivery times or exclusions'),
    notes: z.string().max(4000).optional().describe('Internal notes for the team, not printed'),
  }

  tool(
    'create_offer_draft',
    {
      title: 'Draft an offer',
      description: 'Write an offer draft for the team: cover letter, scope inclusions and exclusions, payment terms, validity and clarifications. The price comes from the current estimate. A person reviews it and issues it from the Offer page in UniQube.',
      input: { projectId, ...offerShape },
      annotations: writes,
    },
    async (args, user) => {
      const { project, ws } = await openProject(user, args.projectId, 'edit')
      await ensureWorkspace(ws, project.name)
      const { projectId: _p, ...content } = args
      const snapshot = await readSnapshot(ws)
      const offer = await createOffer(ws, actorOf(user), content as OfferContent, snapshot)
      const warnings: string[] = []
      if (!snapshot) warnings.push('The estimate has not been calculated, so this draft has no price yet.')
      else if (await snapshotStaleness(ws, snapshot, (await workspaceVersion(ws))?.version ?? 0)) warnings.push('The estimate changed after it was last calculated, so the price on this draft is behind. Open the project in UniQube, then use update_offer_draft with refreshPrice.')
      if (snapshot?.data.gate && !snapshot.data.gate.ready) warnings.push(`The offer cannot be issued yet: ${(snapshot.data.gate.blockers ?? []).join(' ')}`)
      return { offer, warnings }
    },
  )

  tool(
    'update_offer_draft',
    {
      title: 'Change an offer draft',
      description: 'Edit an offer draft, or refresh its price from the current estimate. Issued offers cannot be changed.',
      input: { projectId, offerId: z.string(), refreshPrice: z.boolean().default(false), ...offerShape },
      annotations: writes,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'edit')
      const current = await readOffer(ws, args.offerId)
      if (!current) throw new ToolError(`No offer ${args.offerId}.`)
      if (current.status !== 'draft') throw new ToolError(`Offer ${current.label} is ${current.status} and cannot be changed. Draft a new one instead.`)
      const { projectId: _p, offerId, refreshPrice, ...rest } = args
      const content = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as OfferContent
      const offer = await updateOffer(ws, offerId, actorOf(user), { content, refreshTotals: refreshPrice ? await readSnapshot(ws) : undefined })
      return { offer }
    },
  )

  // ——— revisions ———

  tool(
    'list_revisions',
    {
      title: 'List estimate revisions',
      description:
        'Saved revisions of the estimate (R0, R1 …), newest first, with why each was saved, who saved it, totals, drawings and the offers issued on it. Also says whether the working copy has changed since its revision and which drawings were added or removed.',
      input: { projectId },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      const [working, revisions] = await Promise.all([workingStatus(ws), listRevisions(ws)])
      return { working, revisions }
    },
  )

  tool(
    'get_revision',
    {
      title: 'Read a revision',
      description:
        'One saved revision: project information, totals, BOQ by system, bill lines and drawings at that time. Drawing ids (rev:…) open with read_document even if the drawing was later replaced.',
      input: {
        projectId,
        revisionId: z.string().describe('Id from list_revisions'),
        includeLines: z.boolean().default(false).describe('Include every bill line (can be long)'),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      const detail = await revisionDetail(ws, args.revisionId)
      if (!detail) throw new ToolError(`No revision ${args.revisionId}. Use list_revisions.`)
      const { lines, fileIds, ...rest } = detail
      return {
        ...rest,
        drawings: (detail.summary.documents ?? []).map((doc: Body) => ({ ...doc, documentId: fileIds.includes(doc.id) ? `rev:${doc.id}` : null })),
        lines: args.includeLines ? lines : undefined,
        lineCount: lines.length,
      }
    },
  )

  tool(
    'compare_revisions',
    {
      title: 'Compare revisions',
      description:
        'What changed between two revisions, or between a revision and the working copy: totals, BOQ by system, bill lines added, removed and changed, rates, drawings, project information and engine results.',
      input: {
        projectId,
        from: z.string().describe('Revision id, or "working"'),
        to: z.string().default('working').describe('Revision id, or "working" (default)'),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      return compareRevisions(ws, args.from, args.to)
    },
  )

  tool(
    'save_revision',
    {
      title: 'Save a revision',
      description:
        'Freeze the current estimate as the next revision, with its drawings, rates, engine results and totals. Use when a round of changes is finished, for example after new drawings were taken off. Refuses when nothing changed since the last revision.',
      input: {
        projectId,
        title: z.string().min(3).max(200).describe('Short title, e.g. "Architectural drawings rev C"'),
        reason: z.enum(REVISION_REASONS.filter((r) => r !== 'offer_issued' && r !== 'auto' && r !== 'fresh_start') as [string, ...string[]]),
        notes: z.string().max(8000).default('').describe('What changed and why, with sources'),
      },
      annotations: writes,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'edit')
      const working = await workingStatus(ws)
      if (!working) throw new ToolError('This project has no estimate yet.')
      const saved = await createRevision(ws, actorOf(user), { title: args.title, reason: args.reason as never, notes: args.notes })
      const warnings = saved.summary.calculatedForThisVersion ? [] : ['The totals in this revision are from the last calculation, which is older than the data. Open the estimate in UniQube so the figures are recalculated, then save again if they matter.']
      return { saved, warnings }
    },
  )

  tool(
    'restore_revision',
    {
      title: 'Go back to a revision',
      description:
        'Make a saved revision the working copy again (lines, rates, measurements, project information, engine results and drawings). Unsaved work is kept first as its own revision. Confirm with the user before calling.',
      input: { projectId, revisionId: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'edit')
      return restoreRevision(ws, actorOf(user), args.revisionId)
    },
  )

  tool(
    'list_estimation_systems',
    {
      title: 'List estimation systems',
      description: 'The four UniQube estimation systems, what each one prices, and the factory capacity used in the programme.',
      input: {},
      annotations: readOnly,
    },
    async () => ({ systems: SYSTEM_CATALOG }),
  )

  tool(
    'get_system_estimate',
    {
      title: 'Get a system estimate',
      description: 'Read the saved precast, hybrid, pod or LGS factory-programme estimate for a project. The LGS programme is preliminary and is edited in the LGS studio; it is not the drawing selling price. Unsaved projects return only known drawing figures and no invented quantities, rates or total. A pod estimate includes the floor schedule and the assembly-phase manpower when those were saved. The priced LGS drawing estimate is still get_estimate.',
      input: {
        projectId,
        system: z.enum(['lgs', 'precast', 'hybrid', 'pods']),
      },
      annotations: readOnly,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'view')
      if (!isEstimationSystem(args.system)) throw new ToolError('Choose lgs, precast, hybrid or pods.')
      return readSystemEstimate(ws, args.system)
    },
  )

  tool(
    'save_system_estimate',
    {
      title: 'Save a system estimate',
      description: 'Save inputs for a precast, hybrid, pod or LGS-programme estimate. UniQube recalculates quantities, factory days and the sell total. Do not send a sell price. This does not replace the LGS drawing-studio estimate.',
      input: {
        projectId,
        system: z.enum(['lgs', 'precast', 'hybrid', 'pods']),
        inputs: z.record(z.any()).describe('System inputs. Omitted fields stay empty; UniQube does not invent quantities or rates. A sell total is stored only when every required quantity and rate is present. Pod estimates send a pods array of bathroom and kitchen rows, plus crewSize, shiftHours and podsPerDay.'),
      },
      annotations: writes,
    },
    async (args, user) => {
      const { ws } = await openProject(user, args.projectId, 'edit')
      if (!isEstimationSystem(args.system)) throw new ToolError('Choose lgs, precast, hybrid or pods.')
      return saveSystemEstimate(ws, args.system, args.inputs as SystemInputs, actorOf(user))
    },
  )

  return server
}
