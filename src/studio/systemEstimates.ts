import { query } from './db.js'
import { logActivity, workspaceId, type Actor } from './workspace.js'
import {
  SYSTEM_CATALOG,
  calculateSystemEstimate,
  isEstimationSystem,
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
  result: SystemEstimateResult
  updatedAt: string | null
  changedBy: string | null
  saved: boolean
}

function asInputs(value: unknown): SystemInputs {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as SystemInputs) : {}
}

export async function readSystemEstimate(projectId: string, system: EstimationSystem): Promise<SavedSystemEstimate> {
  const id = workspaceId(projectId)
  const row = await query(
    'SELECT inputs, result, updated_at, changed_by FROM estimation.system_estimates WHERE project_id = $1 AND system = $2',
    [id, system],
  )
  const saved = row.rows[0]
  const calculated = calculateSystemEstimate(system, saved ? asInputs(saved.inputs) : null)
  return {
    projectId: id,
    system,
    inputs: calculated.inputs,
    result: calculated.result,
    updatedAt: saved?.updated_at ? new Date(saved.updated_at).toISOString() : null,
    changedBy: saved?.changed_by ?? null,
    saved: Boolean(saved),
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
  await logActivity(id, actor, 'system-estimate.save', `Saved the ${system} estimate at AED ${calculated.result.sellTotal.toLocaleString('en-AE')}`, {
    system,
    sellTotal: calculated.result.sellTotal,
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
