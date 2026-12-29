/** Keep in step with uniqube/src/studio/lib/geometrySelection.ts. The studio applies; this only checks. */

export interface GeometrySelection {
  projectId: string
  projectNumber: number
  stage: 'sub_structure' | 'super_structure'
  revision: { ranAt: string; drawingNo: string | null; sourcePage: number | null; fileId: string | null; scale: string | null }
  region: {
    kind: 'zone' | 'wall' | 'run' | 'line'
    id: string
    label: string
    bbox: { x0: number; y0: number; x1: number; y1: number } | null
    relatedIds: string[]
  }
}

type Body = Record<string, any>

export function readAttachedSelection(raw: unknown): GeometrySelection | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as GeometrySelection
  if (!row.projectId || !row.stage || !row.revision?.ranAt || !row.region?.id || !row.region?.kind) return null
  return row
}

export function describeSelection(selection: GeometrySelection): string {
  const stage = selection.stage === 'sub_structure' ? 'Sub structure' : 'Super structure'
  const sheet = [selection.revision.drawingNo, selection.revision.sourcePage != null ? `page ${selection.revision.sourcePage}` : null].filter(Boolean).join(', ')
  return [
    `Project ${selection.projectNumber} (${selection.projectId}).`,
    `Stage: ${stage}.`,
    `Geometry revision: ${selection.revision.ranAt}${sheet ? `, ${sheet}` : ''}${selection.revision.scale ? `, scale ${selection.revision.scale}` : ''}.`,
    `Selected region: ${selection.region.label} [${selection.region.kind} ${selection.region.id}].`,
    selection.region.bbox
      ? `Bounds mm: x ${Math.round(selection.region.bbox.x0)}–${Math.round(selection.region.bbox.x1)}, y ${Math.round(selection.region.bbox.y0)}–${Math.round(selection.region.bbox.y1)}.`
      : '',
    selection.region.relatedIds.length ? `Related ids: ${selection.region.relatedIds.join(', ')}.` : '',
    'Change only this selected region. Do not change other zones, walls, beams or levels. Propose the change; do not claim it is applied until the person presses Apply.',
  ]
    .filter(Boolean)
    .join(' ')
}

function overlaps(a: { x0: number; y0: number; x1: number; y1: number }, b: { x0: number; y0: number; x1: number; y1: number }): boolean {
  return a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0
}

function currentRevision(selection: GeometrySelection, foundation: Body | null, superstructure: Body | null): string | null {
  if (selection.stage === 'sub_structure') return foundation?.result?.ranAt ?? foundation?.ranAt ?? null
  return superstructure?.result?.ranAt ?? superstructure?.ranAt ?? null
}

function selectionStillPresent(selection: GeometrySelection, foundation: Body | null, superstructure: Body | null): boolean {
  const found = foundation?.result ?? foundation
  const sup = superstructure?.result ?? superstructure
  if (selection.region.kind === 'zone') return Boolean(found?.zones?.some((zone: Body) => zone.id === selection.region.id))
  if (selection.region.kind === 'wall') return Boolean(found?.walls?.some((wall: Body) => wall.id === selection.region.id))
  if (selection.region.kind === 'run') return Boolean(sup?.levels?.some((level: Body) => level.wallRuns?.some((run: Body) => run.id === selection.region.id)))
  const floors = [...(sup?.levels ?? []).map((level: Body) => level.floor), sup?.suspendedFloor]
  return floors.some((floor: Body) => floor?.trussLines?.some((line: Body) => line.id === selection.region.id))
}

export function validateProposal(
  selection: GeometrySelection | null,
  foundation: Body | null,
  superstructure: Body | null,
  raw: unknown,
): { status: 'proposed'; summary: string; selectionKey: string; revisionRanAt: string; change: Body; selection: GeometrySelection } | { error: string } {
  if (!selection) return { error: 'No area is attached to this chat. Select an area and press Add to chat.' }
  if (!raw || typeof raw !== 'object') return { error: 'The proposed change was empty.' }
  const row = raw as Body
  const summary = typeof row.summary === 'string' ? row.summary.trim() : ''
  if (!summary) return { error: 'The proposed change needs a one-line summary.' }
  const current = currentRevision(selection, foundation, superstructure)
  if (!current) return { error: 'The drawing for this stage has not been worked out yet.' }
  if (selection.revision.ranAt !== current) return { error: 'This selection is from an earlier drawing. Select the area again and add it to the chat.' }
  if (!selectionStillPresent(selection, foundation, superstructure)) return { error: 'The selected area is no longer on this drawing. Select it again.' }
  const change = row.change && typeof row.change === 'object' ? row.change : row
  const type = String(change.type ?? '')
  const ids = new Set([selection.region.id, ...(selection.region.relatedIds ?? [])])
  const found = foundation?.result ?? foundation
  const sup = superstructure?.result ?? superstructure

  if (type === 'zone_direction') {
    const zoneId = String(change.zoneId ?? '')
    if (selection.region.kind !== 'zone' || zoneId !== selection.region.id) return { error: 'A span change must stay on the selected floor area.' }
    const direction = change.direction === 'x' || change.direction === 'y' ? change.direction : change.direction == null ? null : undefined
    if (direction === undefined) return { error: 'Span direction must be left to right, top to bottom, or automatic.' }
    return proposed(selection, current, summary, { type, zoneId, direction })
  }
  if (type === 'wall_class') {
    const wallId = String(change.wallId ?? '')
    const wallOk = selection.region.kind === 'wall' ? wallId === selection.region.id : selection.region.kind === 'run' && ids.has(wallId)
    if (!wallOk) return { error: 'A wall-class change must stay on the selected wall.' }
    const cls = change.class === 'LB' || change.class === 'NLB' ? change.class : change.class == null ? null : undefined
    if (cls === undefined) return { error: 'Wall class must be carries load, light partition, or automatic.' }
    return proposed(selection, current, summary, { type, wallId, class: cls })
  }
  if (type === 'wall_support') {
    const wallId = String(change.wallId ?? '')
    const wallOk = selection.region.kind === 'wall' ? wallId === selection.region.id : selection.region.kind === 'run' && ids.has(wallId)
    if (!wallOk) return { error: 'A support change must stay on the selected wall.' }
    if (typeof change.promote !== 'boolean') return { error: 'Say whether the floor rests on this wall.' }
    return proposed(selection, current, summary, { type, wallId, promote: change.promote })
  }
  if (type === 'add_beam') {
    if (selection.region.kind !== 'zone' || !selection.region.bbox) return { error: 'A beam can be proposed only for a selected floor area.' }
    const axis = change.axis === 'h' || change.axis === 'v' ? change.axis : null
    const pos = Number(change.pos)
    const a = Number(change.a)
    const b = Number(change.b)
    if (!axis || ![pos, a, b].every(Number.isFinite) || a === b) return { error: 'A beam needs an axis, a position, and two different ends, in millimetres.' }
    const beam = axis === 'h' ? { x0: Math.min(a, b), y0: pos, x1: Math.max(a, b), y1: pos } : { x0: pos, y0: Math.min(a, b), x1: pos, y1: Math.max(a, b) }
    if (!overlaps(selection.region.bbox, beam)) return { error: 'The beam must sit inside the selected floor area.' }
    return proposed(selection, current, summary, { type, axis, pos, a, b })
  }
  if (type === 'hrs_decision') {
    if (selection.stage !== 'super_structure') return { error: 'Steel-beam decisions belong to Super structure.' }
    const markupId = String(change.markupId ?? '')
    const markup = (sup?.hrsMarkups ?? []).find((item: Body) => item.id === markupId)
    if (!markup) return { error: `No steel beam ${markupId} on this drawing.` }
    if (!(markup.entityIds ?? []).some((id: string) => ids.has(id))) return { error: 'That steel beam is outside the selected area.' }
    const status = change.status === 'accepted' || change.status === 'deleted' || change.status === 'suggested' ? change.status : null
    if (!status) return { error: 'A steel beam can be accepted, removed, or left as suggested.' }
    const section = change.section == null || change.section === '' ? null : String(change.section)
    return proposed(selection, current, summary, { type, markupId, status, section })
  }
  void found
  return { error: 'That change is not one the engine can make on a selected area.' }
}

function proposed(selection: GeometrySelection, current: string, summary: string, change: Body) {
  return {
    status: 'proposed' as const,
    summary: summary.slice(0, 240),
    selectionKey: [selection.projectId, selection.stage, selection.revision.ranAt, selection.region.kind, selection.region.id].join('|'),
    revisionRanAt: current,
    change,
    selection,
  }
}
