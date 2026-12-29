import { query } from './db.js'
import { logActivity, readSnapshot, workspaceId, type Actor, type Body } from './workspace.js'
import {
  SYSTEM_CATALOG,
  calculateSystemEstimate,
  inputsFromDrawing,
  isEstimationSystem,
  type DrawingFacts,
  type EstimationSystem,
  type SystemEstimateResult,
  type SystemInputs,
} from './systemEstimateCalc.js'

export { SYSTEM_CATALOG, calculateSystemEstimate, isEstimationSystem }
export type { EstimationSystem, SystemEstimateResult, SystemInputs }

export type SavedSystemEstimate = {
  projectId: string
  system: EstimationSystem
  inputs: SystemInputs
  result: SystemEstimateResult | null
  updatedAt: string | null
  changedBy: string | null
  saved: boolean
  supported: boolean
  missing: string[]
}

function asInputs(value: unknown): SystemInputs {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as SystemInputs) : {}
}

async function drawingFacts(projectId: string): Promise<DrawingFacts> {
  const snapshot = await readSnapshot(projectId)
  const estimate = (snapshot?.data?.estimate ?? {}) as Body
  const gfaM2 = Number(estimate.gfaM2)
  const floors = Array.isArray(estimate.floorAreas) ? estimate.floorAreas.length : null
  return {
    gfaM2: Number.isFinite(gfaM2) && gfaM2 > 0 ? gfaM2 : null,
    floors: floors && floors > 0 ? floors : null,
  }
}

export async function readSystemEstimate(projectId: string, system: EstimationSystem): Promise<SavedSystemEstimate> {
  const id = workspaceId(projectId)
  const row = await query(
    'SELECT inputs, result, updated_at, changed_by FROM estimation.system_estimates WHERE project_id = $1 AND system = $2',
    [id, system],
  )
  const saved = row.rows[0]
  const calculated = saved
    ? calculateSystemEstimate(system, asInputs(saved.inputs))
    : calculateSystemEstimate(system, inputsFromDrawing(system, await drawingFacts(id)))
  return {
    projectId: id,
    system,
    inputs: calculated.inputs,
    result: calculated.result,
    updatedAt: saved?.updated_at ? new Date(saved.updated_at).toISOString() : null,
    changedBy: saved?.changed_by ?? null,
    saved: Boolean(saved),
    supported: calculated.supported,
    missing: calculated.missing,
  }
}

export async function listSystemEstimates(projectId: string): Promise<SavedSystemEstimate[]> {
  const id = workspaceId(projectId)
  const rows = await query(
    'SELECT system FROM estimation.system_estimates WHERE project_id = $1',
    [id],
  )
  const saved = rows.rows.map((row) => String(row.system)).filter(isEstimationSystem)
  return Promise.all(saved.map((system) => readSystemEstimate(id, system)))
}

export async function saveSystemEstimate(projectId: string, system: EstimationSystem, raw: SystemInputs, actor: Actor): Promise<SavedSystemEstimate> {
  const id = workspaceId(projectId)
  const calculated = calculateSystemEstimate(system, raw)
  const changedBy = actor.client ? `${actor.name} · ${actor.client}` : actor.name
  await query(
    `INSERT INTO estimation.system_estimates (project_id, system, inputs, result, updated_at, changed_by)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, now(), $5)
     ON CONFLICT (project_id, system) DO UPDATE SET inputs = EXCLUDED.inputs, result = EXCLUDED.result, updated_at = now(), changed_by = EXCLUDED.changed_by`,
    [id, system, JSON.stringify(calculated.inputs), JSON.stringify(calculated.result), changedBy],
  )
  const summary = calculated.result
    ? `Saved the ${system} estimate at AED ${calculated.result.sellTotal.toLocaleString('en-AE')}`
    : `Saved the ${system} draft without a supported total`
  await logActivity(id, actor, 'system-estimate.save', summary, {
    system,
    sellTotal: calculated.result?.sellTotal ?? null,
  })
  return readSystemEstimate(id, system)
}

export async function systemEstimateSummaries(projectIds: string[]): Promise<Map<string, Array<{ system: string; sellTotal: number; updatedAt: string }>>> {
  const map = new Map<string, Array<{ system: string; sellTotal: number; updatedAt: string }>>()
  if (!projectIds.length) return map
  const rows = await query(
    `SELECT project_id, system, result->>'sellTotal' AS sell, updated_at
     FROM estimation.system_estimates WHERE project_id = ANY($1::text[])`,
    [projectIds],
  )
  for (const row of rows.rows) {
    const list = map.get(String(row.project_id)) ?? []
    list.push({
      system: String(row.system),
      sellTotal: Number(row.sell) || 0,
      updatedAt: new Date(row.updated_at).toISOString(),
    })
    map.set(String(row.project_id), list)
  }
  return map
}
