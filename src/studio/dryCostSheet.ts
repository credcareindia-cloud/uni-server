/**
 * Server access to the dry cost sheet (estimation.dry_cost). The app merges engine quantities into
 * the sheet when it opens; agents fill the rates, crews and any missing rows through here.
 */
import { randomUUID } from 'node:crypto'
import { transaction } from './db.js'
import { findSameRow } from './lineMatch.js'
import { actorLabel, readEngine, readWorkspace, type Actor, type Body } from './workspace.js'

export type DryCostKind = 'material' | 'labour'

export interface DryCostSheet {
  material: Body[]
  labour: Body[]
  dismissedMaterial: string[]
  dismissedLabour: string[]
}

export class DryCostError extends Error {}

function list(value: unknown): Body[] {
  return Array.isArray(value) ? value.filter((row): row is Body => Boolean(row) && typeof row === 'object') : []
}

function asSheet(state: Body | null): DryCostSheet {
  return {
    material: list(state?.material),
    labour: list(state?.labour),
    dismissedMaterial: Array.isArray(state?.dismissedMaterial) ? state!.dismissedMaterial : [],
    dismissedLabour: Array.isArray(state?.dismissedLabour) ? state!.dismissedLabour : [],
  }
}

/** Bill lines reach the sheet as material rows. The app does the same on open, with the same ids. */
function withBillLines(sheet: DryCostSheet, body: Body | null): DryCostSheet {
  const have = new Set(sheet.material.map((row) => row.sourceKey).filter(Boolean))
  const skip = new Set(sheet.dismissedMaterial)
  const live = new Map<string, Body>(list(body?.lines).filter((line) => Number(line.quantity) > 0).map((line) => [`takeoff:${line.id}`, line]))
  const material = sheet.material.map((row) => {
    const line = row.sourceKey ? live.get(row.sourceKey) : undefined
    if (!line) return row
    // The rate follows the bill until somebody types another one here.
    return { ...row, qty: line.quantity, ...(row.rateTyped ? {} : { rate: Number(line.unitPrice) > 0 ? line.unitPrice : null }) }
  })
  for (const [key, line] of live) {
    if (have.has(key) || skip.has(key)) continue
    material.push({
      id: key,
      sourceKey: key,
      source: 'Takeoff',
      code: line.tag || line.element || '',
      description: [line.system, line.type, line.notes].filter(Boolean).join(' · '),
      qty: line.quantity,
      unit: line.unit === 'm2' ? 'm²' : line.unit === 'm3' ? 'm³' : line.unit,
      rate: Number(line.unitPrice) > 0 ? line.unitPrice : null,
      rateTyped: false,
      remarks: '',
    })
  }
  return { ...sheet, material }
}

export async function readDryCost(ws: string): Promise<DryCostSheet> {
  const [{ state }, row] = await Promise.all([readEngine(ws, 'dry_cost'), readWorkspace(ws)])
  return withBillLines(asSheet(state), row?.body ?? null)
}

export function rowAmount(row: Body): number | null {
  if (row.qty == null || row.rate == null) return null
  return Math.round(Number(row.qty) * Number(row.rate) * 100) / 100
}

export function dryCostTotals(sheet: DryCostSheet) {
  const sum = (rows: Body[]) => Math.round(rows.reduce((total, row) => total + (rowAmount(row) ?? 0), 0) * 100) / 100
  const material = sum(sheet.material)
  const labour = sum(sheet.labour)
  return { material, labour, total: Math.round((material + labour) * 100) / 100 }
}

/** Changes the sheet under the project's row lock, bumps the version so open tabs reload, and logs it. */
async function patchDryCost<T>(ws: string, actor: Actor, action: string, summary: string, mutate: (sheet: DryCostSheet) => T): Promise<{ version: number; result: T; totals: ReturnType<typeof dryCostTotals> }> {
  return transaction(async (tx) => {
    const locked = await tx.query('SELECT body FROM estimation.projects WHERE id = $1 FOR UPDATE', [ws])
    if (!locked.rows[0]) throw new DryCostError('This project has no estimate workspace yet.')
    const saved = await tx.query('SELECT state FROM estimation.dry_cost WHERE project_id = $1', [ws])
    const sheet = withBillLines(asSheet((saved.rows[0]?.state as Body) ?? null), locked.rows[0].body as Body)
    const result = mutate(sheet)
    await tx.query(
      `INSERT INTO estimation.dry_cost (project_id, state, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (project_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
      [ws, JSON.stringify(sheet)],
    )
    const updated = await tx.query('UPDATE estimation.projects SET updated_at = now(), version = version + 1, changed_by = $2 WHERE id = $1 RETURNING version', [ws, actorLabel(actor)])
    await tx.query(
      'INSERT INTO estimation.project_activity (project_id, actor, via, action, summary, detail) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
      [ws, actorLabel(actor), actor.via, action, summary, JSON.stringify(result ?? null)],
    )
    return { version: Number(updated.rows[0].version), result, totals: dryCostTotals(sheet) }
  })
}

export interface DryCostInput {
  kind: DryCostKind
  rowId?: string
  code?: string
  description?: string
  trade?: string
  gang?: number
  qty?: number
  unit?: string
  rate?: number
  remarks?: string
  allowDuplicate?: boolean
}

export async function setDryCostRows(ws: string, actor: Actor, rows: DryCostInput[]) {
  return patchDryCost(ws, actor, 'dry_cost.set', `Filled ${rows.length} dry cost row${rows.length === 1 ? '' : 's'}`, (sheet) => {
    const saved: Body[] = []
    const refused: Body[] = []
    for (const input of rows) {
      const target = sheet[input.kind]
      const { kind, rowId, allowDuplicate, ...rest } = input
      const fields: Body = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined))
      if (kind === 'material') {
        delete fields.trade
        delete fields.gang
      }
      const existing = rowId ? target.find((row) => row.id === rowId) : undefined
      if (rowId && !existing) {
        refused.push({ rowId, reason: `No ${kind} row ${rowId}. Read the sheet with get_dry_cost.` })
        continue
      }
      if (existing) {
        if (kind === 'material' && existing.sourceKey && fields.qty != null && Number(fields.qty) !== Number(existing.qty)) {
          refused.push({ rowId, reason: `The quantity of "${existing.description}" comes from ${existing.source}. Change it there; here you can set the rate and remarks.` })
          continue
        }
        const before = { qty: existing.qty ?? null, rate: existing.rate ?? null }
        Object.assign(existing, fields)
        if (fields.rate != null) existing.rateTyped = true
        if (kind === 'labour' && fields.qty != null) existing.qtyTyped = true
        saved.push({ ...existing, kind, action: 'updated', before, amount: rowAmount(existing) })
        continue
      }
      if (!fields.description || !fields.unit) {
        refused.push({ description: fields.description ?? null, reason: 'A new row needs a description and a unit.' })
        continue
      }
      const twin = allowDuplicate ? null : findSameRow(target, fields)
      if (twin) {
        refused.push({ description: fields.description, existingRowId: twin.id, reason: `"${twin.description}" is already on the sheet. Update row ${twin.id}, or set allowDuplicate if this is a separate item.` })
        continue
      }
      const row: Body = {
        id: `ai-${randomUUID().slice(0, 8)}`,
        sourceKey: null,
        source: 'Manual',
        code: '',
        description: '',
        qty: null,
        unit: '',
        rate: null,
        remarks: '',
        rateTyped: true,
        ...(kind === 'labour' ? { trade: '', gang: null, qtyTyped: true } : {}),
        ...fields,
      }
      target.push(row)
      saved.push({ ...row, kind, action: 'added', amount: rowAmount(row) })
    }
    if (!saved.length) throw new DryCostError(refused.map((item) => item.reason).join(' ') || 'Nothing to save.')
    return { saved, refused }
  })
}

export async function removeDryCostRow(ws: string, actor: Actor, kind: DryCostKind, rowId: string, reason: string) {
  return patchDryCost(ws, actor, 'dry_cost.remove', `Removed a dry cost row (${reason})`, (sheet) => {
    const row = sheet[kind].find((item) => item.id === rowId)
    if (!row) throw new DryCostError(`No ${kind} row ${rowId}.`)
    sheet[kind] = sheet[kind].filter((item) => item.id !== rowId)
    if (row.sourceKey) sheet[kind === 'material' ? 'dismissedMaterial' : 'dismissedLabour'].push(row.sourceKey)
    return { removed: { ...row, kind }, reason }
  })
}
