/**
 * Priced estimates for precast, selective hybrid and factory-built pods, plus the LGS factory programme.
 * The LGS drawing studio remains the priced LGS estimate. Saved totals always come from these functions.
 */

export const ESTIMATION_SYSTEMS = ['lgs', 'precast', 'hybrid', 'pods'] as const
export type EstimationSystem = (typeof ESTIMATION_SYSTEMS)[number]

export type EstimateLine = {
  id: string
  group: string
  description: string
  quantity: number
  unit: string
  rate: number
  amount: number
}

export type PodPhase = {
  phase: string
  activity: string
  rate: string
  manpower: number
}

export type PodScheduleRow = {
  floor: string
  repeat: number
  rooms: string
}

export type SystemEstimateResult = {
  system: EstimationSystem
  currency: 'AED'
  lines: EstimateLine[]
  directCost: number
  marginPct: number
  margin: number
  sellTotal: number
  metrics: Record<string, number | string>
  notes: string[]
  phases?: PodPhase[]
  schedule?: PodScheduleRow[]
}

export type PodKind = 'bathroom' | 'kitchen'

export type PodRow = {
  id: string
  name: string
  kind: PodKind
  qty: number
  lengthM: number
  widthM: number
}

export type SystemInputs = Record<string, unknown>

export const SYSTEM_CATALOG: Array<{
  id: EstimationSystem
  title: string
  summary: string
  pricedIn: 'studio' | 'system'
  factory: string
  differs: string
}> = [
  {
    id: 'lgs',
    title: 'LGS buildings',
    summary: 'Fast, lightweight and factory-precise.',
    pricedIn: 'studio',
    factory: 'Robotic LGS line, 30,000 sq ft per day and about 150 walls per shift.',
    differs: 'The priced estimate is the drawing studio: take-off, engines, rates and commercials.',
  },
  {
    id: 'precast',
    title: 'Precast buildings',
    summary: 'Robust, repeatable and high-capacity.',
    pricedIn: 'system',
    factory: 'Automated precast, about one villa per day (450 m² of gross floor).',
    differs: 'Quantities are walls, slabs, stairs and cores, with concrete, rebar, crane, transport and factory days.',
  },
  {
    id: 'hybrid',
    title: 'Selective hybrids',
    summary: 'The right system, exactly where it performs best.',
    pricedIn: 'system',
    factory: 'Precast shell, LGS infill and pods share one plant programme.',
    differs: 'The floor area is split across precast, LGS and site-built work, then pods and interface connections are added.',
  },
  {
    id: 'pods',
    title: 'Factory-built pods',
    summary: 'Fully serviced, finished and ready to install.',
    pricedIn: 'system',
    factory: 'Pod assembly line, 30 finished pods per day with a 106-person crew.',
    differs: 'Each bathroom and kitchen pod is priced from the floor schedule, then factory labour follows the five assembly phases.',
  },
]

const SQFT_PER_M2 = 10.7639

function n(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function money(value: number): number {
  return Math.round(value * 100) / 100
}

function qty(value: number, digits = 2): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function line(id: string, group: string, description: string, quantity: number, unit: string, rate: number): EstimateLine {
  const q = qty(quantity, 3)
  const r = money(rate)
  return { id, group, description, quantity: q, unit, rate: r, amount: money(q * r) }
}

function finish(system: EstimationSystem, lines: EstimateLine[], marginPct: number, metrics: Record<string, number | string>, notes: string[]): SystemEstimateResult {
  const directCost = money(lines.reduce((sum, item) => sum + item.amount, 0))
  const margin = money(directCost * (marginPct / 100))
  return {
    system,
    currency: 'AED',
    lines,
    directCost,
    marginPct: money(marginPct),
    margin,
    sellTotal: money(directCost + margin),
    metrics,
    notes,
  }
}

export type DrawingFacts = {
  gfaM2: number | null
  floors: number | null
}

const REQUIRED_FIELDS: Record<EstimationSystem, string[]> = {
  lgs: ['gfaM2', 'wallCount', 'levels', 'sqftPerDay', 'wallsPerShift', 'steelKgPerM2', 'supplyAedKg', 'installAedM2', 'boardAedM2', 'marginPct'],
  precast: [
    'floors', 'gfaM2', 'wallAreaM2', 'slabAreaM2', 'stairFlights', 'coreCount', 'wallThicknessMm', 'slabThicknessMm',
    'rebarKgPerM3', 'wallSupplyAedM2', 'slabSupplyAedM2', 'stairAedEach', 'coreAedEach', 'connectionAedEach',
    'craneAedDay', 'transportAedLoad', 'installAedM2', 'villaM2PerDay', 'marginPct',
  ],
  hybrid: [
    'floors', 'gfaM2', 'precastSharePct', 'lgsSharePct', 'podCount', 'connectionCount', 'wallSupplyAedM2', 'slabSupplyAedM2',
    'lgsAedM2', 'siteBuiltAedM2', 'podAedEach', 'connectionAedEach', 'villaM2PerDay', 'sqftPerDay', 'podsPerDay', 'marginPct',
  ],
  pods: [
    'bathroomFrameAed', 'bathroomMepAed', 'bathroomWaterproofAed', 'bathroomFinishAedM2', 'bathroomFixtureAed',
    'kitchenFrameAed', 'kitchenMepAed', 'kitchenFinishAedM2', 'kitchenFixtureAed', 'labourAedHour', 'crewSize',
    'shiftHours', 'transportAedEach', 'installAedEach', 'podsPerDay', 'marginPct',
  ],
}

function enteredNumber(value: unknown): number | null {
  if (value == null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function hasEnteredNumber(inputs: SystemInputs, key: string): boolean {
  return enteredNumber(inputs[key]) != null
}

/** Known drawing figures only. Missing quantities and rates stay empty. */
export function inputsFromDrawing(system: EstimationSystem, facts: DrawingFacts | null | undefined): SystemInputs {
  const next: SystemInputs = {}
  const gfaM2 = facts?.gfaM2 != null && facts.gfaM2 > 0 ? facts.gfaM2 : null
  const floors = facts?.floors != null && facts.floors > 0 ? Math.round(facts.floors) : null
  if (gfaM2 != null) next.gfaM2 = gfaM2
  if (floors != null) {
    if (system === 'lgs') next.levels = floors
    if (system === 'precast' || system === 'hybrid') next.floors = floors
  }
  return next
}

export function missingEstimateInputs(system: EstimationSystem, inputs: SystemInputs): string[] {
  const missing = REQUIRED_FIELDS[system].filter((key) => !hasEnteredNumber(inputs, key))
  if (system === 'pods') {
    const rows = Array.isArray(inputs.pods) ? (inputs.pods as PodRow[]) : []
    if (!rows.length) missing.push('pods')
    rows.forEach((row, index) => {
      if (!(row.qty > 0) || !(row.lengthM > 0) || !(row.widthM > 0)) missing.push(`pods[${index}]`)
    })
  }
  return missing
}

export function isEstimateSupported(system: EstimationSystem, inputs: SystemInputs): boolean {
  return missingEstimateInputs(system, inputs).length === 0
}

/** Company catalogue figures, kept for reference. Unsaved estimates do not apply these automatically. */
export function defaultInputs(system: EstimationSystem): SystemInputs {
  if (system === 'lgs') {
    return {
      gfaM2: 800,
      wallCount: 140,
      levels: 3,
      sqftPerDay: 30000,
      wallsPerShift: 150,
      steelKgPerM2: 42,
      supplyAedKg: 9.4,
      installAedM2: 95,
      boardAedM2: 78,
      marginPct: 12,
    }
  }
  if (system === 'precast') {
    return {
      floors: 2,
      gfaM2: 500,
      wallAreaM2: 420,
      slabAreaM2: 500,
      stairFlights: 2,
      coreCount: 1,
      wallThicknessMm: 200,
      slabThicknessMm: 220,
      rebarKgPerM3: 110,
      wallSupplyAedM2: 310,
      slabSupplyAedM2: 245,
      stairAedEach: 4800,
      coreAedEach: 18500,
      connectionAedEach: 220,
      craneAedDay: 4200,
      transportAedLoad: 1650,
      installAedM2: 55,
      villaM2PerDay: 450,
      marginPct: 12,
    }
  }
  if (system === 'hybrid') {
    return {
      floors: 4,
      gfaM2: 2400,
      precastSharePct: 55,
      lgsSharePct: 35,
      podCount: 16,
      connectionCount: 48,
      wallSupplyAedM2: 310,
      slabSupplyAedM2: 245,
      lgsAedM2: 420,
      siteBuiltAedM2: 180,
      podAedEach: 28600,
      connectionAedEach: 250,
      villaM2PerDay: 450,
      sqftPerDay: 30000,
      podsPerDay: 30,
      marginPct: 12,
    }
  }
  return {
    pods: PALM_GROVE_PODS,
    schedule: PALM_GROVE_SCHEDULE,
    bathroomFrameAed: 9200,
    bathroomMepAed: 6800,
    bathroomWaterproofAed: 1950,
    bathroomFinishAedM2: 320,
    bathroomFixtureAed: 5400,
    kitchenFrameAed: 10400,
    kitchenMepAed: 7600,
    kitchenFinishAedM2: 290,
    kitchenFixtureAed: 8200,
    labourAedHour: 165,
    crewSize: 106,
    shiftHours: 10,
    transportAedEach: 1100,
    installAedEach: 1450,
    podsPerDay: 30,
    marginPct: 12,
  }
}

/** Palm Grove pod test set: ground, levels 1 to 8, and the penthouse counted once. */
export const PALM_GROVE_SCHEDULE: PodScheduleRow[] = [
  { floor: 'Ground floor', repeat: 1, rooms: 'Guest bathroom 2.1 × 1.6, WC 2.2 × 1.8' },
  { floor: 'Levels 1 to 8', repeat: 8, rooms: 'Ensuite 2.4 × 1.8 × 2, guest bathroom 2.1 × 1.6, kitchen 3.0 × 2.4' },
  { floor: 'Penthouse', repeat: 1, rooms: 'Master bathroom 3.2 × 2.4, powder room 1.8 × 1.2, kitchen 3.6 × 2.8' },
]

export const PALM_GROVE_PODS: PodRow[] = [
  { id: 'ensuite', name: 'Ensuite', kind: 'bathroom', qty: 16, lengthM: 2.4, widthM: 1.8 },
  { id: 'guest', name: 'Guest bathroom', kind: 'bathroom', qty: 9, lengthM: 2.1, widthM: 1.6 },
  { id: 'wc', name: 'Ground floor WC', kind: 'bathroom', qty: 1, lengthM: 2.2, widthM: 1.8 },
  { id: 'master', name: 'Master bathroom', kind: 'bathroom', qty: 1, lengthM: 3.2, widthM: 2.4 },
  { id: 'powder', name: 'Powder room', kind: 'bathroom', qty: 1, lengthM: 1.8, widthM: 1.2 },
  { id: 'kitchen', name: 'Typical kitchen', kind: 'kitchen', qty: 8, lengthM: 3.0, widthM: 2.4 },
  { id: 'ph-kitchen', name: 'Penthouse kitchen', kind: 'kitchen', qty: 1, lengthM: 3.6, widthM: 2.8 },
]

/** Pod assembly team plan. Target output 30 pods per day, 106 people. */
export const POD_PHASES: PodPhase[] = [
  { phase: 'Phase 1 · Floor works', activity: 'Waterproofing', rate: '3-layer coat, 20 min per pod', manpower: 4 },
  { phase: 'Phase 1 · Floor works', activity: 'Floor tiling', rate: 'Cutter, glue and fixer, 1 hr per pod', manpower: 6 },
  { phase: 'Phase 2 · Assembly and testing', activity: 'Wall and ceiling assembly', rate: 'Team of 6, 1 to 1.5 hr per pod', manpower: 18 },
  { phase: 'Phase 2 · Assembly and testing', activity: 'Waterproofing and flood testing', rate: 'Wet-area test', manpower: 2 },
  { phase: 'Phase 2 · Assembly and testing', activity: 'Pressure test and pipe connection', rate: 'MEP test', manpower: 2 },
  { phase: 'Phase 3 · Tiling and finishing', activity: 'Wall tiling and painting', rate: '1 fixer and 1 cutter, 3.5 hr per pod, 4 pods per day', manpower: 16 },
  { phase: 'Phase 3 · Tiling and finishing', activity: 'Wash basin frames and slab fixing', rate: 'Fit-out', manpower: 2 },
  { phase: 'Phase 3 · Tiling and finishing', activity: 'Grouting', rate: '2 persons per pod, 3.5 hr per pod, 4 pods per day', manpower: 16 },
  { phase: 'Phase 4 · Sanitary and electrical', activity: 'Pre-assembly MEP', rate: 'Factory MEP', manpower: 4 },
  { phase: 'Phase 4 · Sanitary and electrical', activity: 'Plumbing', rate: 'Factory plumbing', manpower: 8 },
  { phase: 'Phase 4 · Sanitary and electrical', activity: 'Electrical', rate: 'Factory electrical', manpower: 8 },
  { phase: 'Phase 4 · Sanitary and electrical', activity: 'Trim, glass and furniture', rate: '5 persons per team', manpower: 15 },
  { phase: 'Phase 5 · Inspection and dispatch', activity: 'Final QC check', rate: 'Release', manpower: 1 },
  { phase: 'Phase 5 · Inspection and dispatch', activity: 'Silicon and testing', rate: 'Electrical and plumbing', manpower: 2 },
  { phase: 'Phase 5 · Inspection and dispatch', activity: 'Pod wrapping', rate: 'Dispatch', manpower: 2 },
]

function mergeInputs(system: EstimationSystem, raw: SystemInputs | null | undefined): SystemInputs {
  const next: SystemInputs = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
  if (system === 'pods') {
    const rows = Array.isArray(next.pods) ? next.pods : []
    next.pods = (rows as unknown[]).slice(0, 40).map((row, index) => {
      const item = row && typeof row === 'object' ? (row as Record<string, unknown>) : {}
      const kind: PodKind = item.kind === 'kitchen' ? 'kitchen' : 'bathroom'
      const qty = enteredNumber(item.qty)
      const lengthM = enteredNumber(item.lengthM)
      const widthM = enteredNumber(item.widthM)
      return {
        id: typeof item.id === 'string' && item.id ? item.id.slice(0, 40) : `pod-${index + 1}`,
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 80) : kind === 'kitchen' ? 'Kitchen pod' : 'Bathroom pod',
        kind,
        qty: qty == null ? 0 : clamp(Math.round(qty), 0, 5000),
        lengthM: lengthM == null ? 0 : clamp(lengthM, 0.8, 12),
        widthM: widthM == null ? 0 : clamp(widthM, 0.8, 8),
      } satisfies PodRow
    })
  }
  return next
}

function calculateLgs(inputs: SystemInputs): SystemEstimateResult {
  const gfaM2 = clamp(n(inputs.gfaM2, 800), 20, 200000)
  const wallCount = clamp(Math.round(n(inputs.wallCount, 140)), 1, 20000)
  const levels = clamp(Math.round(n(inputs.levels, 3)), 1, 80)
  const sqftPerDay = clamp(n(inputs.sqftPerDay, 30000), 1000, 200000)
  const wallsPerShift = clamp(n(inputs.wallsPerShift, 150), 10, 1000)
  const steelKgPerM2 = clamp(n(inputs.steelKgPerM2, 42), 10, 120)
  const supplyAedKg = clamp(n(inputs.supplyAedKg, 9.4), 0, 100)
  const installAedM2 = clamp(n(inputs.installAedM2, 95), 0, 2000)
  const boardAedM2 = clamp(n(inputs.boardAedM2, 78), 0, 2000)
  const marginPct = clamp(n(inputs.marginPct, 12), 0, 40)
  const gfaSqft = gfaM2 * SQFT_PER_M2
  const steelKg = gfaM2 * steelKgPerM2
  const daysByArea = Math.max(1, Math.ceil(gfaSqft / sqftPerDay))
  const daysByWalls = Math.max(1, Math.ceil(wallCount / wallsPerShift))
  const factoryDays = Math.max(daysByArea, daysByWalls)
  const lines = [
    line('lgs-steel', 'Framing', 'LGS framing supply', steelKg, 'kg', supplyAedKg),
    line('lgs-install', 'Framing', 'Frame erection', gfaM2, 'm²', installAedM2),
    line('lgs-board', 'Envelope', 'Boards and lining', gfaM2 * 2.1, 'm²', boardAedM2),
  ]
  return finish('lgs', lines, marginPct, {
    gfaM2: qty(gfaM2),
    gfaSqft: qty(gfaSqft, 0),
    wallCount,
    levels,
    steelKg: qty(steelKg, 0),
    factoryDays,
    daysByArea,
    daysByWalls,
    sqftPerDay,
    wallsPerShift,
  }, [
    'This is the LGS factory programme and a preliminary framing allowance.',
    'The priced LGS estimate stays in the drawing studio, from measured quantities and the rate library.',
  ])
}

function precastQuantities(inputs: SystemInputs) {
  const floors = clamp(Math.round(n(inputs.floors, 2)), 1, 40)
  const gfaM2 = clamp(n(inputs.gfaM2, 500), 20, 200000)
  const wallAreaM2 = clamp(n(inputs.wallAreaM2, 420), 0, 400000)
  const slabAreaM2 = clamp(n(inputs.slabAreaM2, gfaM2), 0, 400000)
  const stairFlights = clamp(Math.round(n(inputs.stairFlights, Math.max(0, floors - 1))), 0, 200)
  const coreCount = clamp(Math.round(n(inputs.coreCount, 1)), 0, 40)
  const wallThicknessMm = clamp(n(inputs.wallThicknessMm, 200), 80, 500)
  const slabThicknessMm = clamp(n(inputs.slabThicknessMm, 220), 100, 600)
  const rebarKgPerM3 = clamp(n(inputs.rebarKgPerM3, 110), 40, 250)
  const villaM2PerDay = clamp(n(inputs.villaM2PerDay, 450), 50, 5000)
  const wallConcrete = wallAreaM2 * (wallThicknessMm / 1000)
  const slabConcrete = slabAreaM2 * (slabThicknessMm / 1000)
  const concreteM3 = wallConcrete + slabConcrete
  const rebarKg = concreteM3 * rebarKgPerM3
  const wallPanels = wallAreaM2 > 0 ? Math.ceil(wallAreaM2 / 8) : 0
  const slabPanels = slabAreaM2 > 0 ? Math.ceil(slabAreaM2 / 12) : 0
  const craneDays = wallPanels + slabPanels > 0 ? Math.max(1, Math.ceil((wallPanels + slabPanels) / 16)) : 0
  const loads = concreteM3 > 0 ? Math.max(1, Math.ceil(concreteM3 / 14)) : 0
  const connections = stairFlights * 4 + floors * 8 + coreCount * 6
  const factoryDays = Math.max(1, Math.ceil(gfaM2 / villaM2PerDay))
  return {
    floors, gfaM2, wallAreaM2, slabAreaM2, stairFlights, coreCount, wallThicknessMm, slabThicknessMm,
    rebarKgPerM3, villaM2PerDay, concreteM3, rebarKg, wallPanels, slabPanels, craneDays, loads, connections, factoryDays,
  }
}

function calculatePrecast(inputs: SystemInputs): SystemEstimateResult {
  const q = precastQuantities(inputs)
  const marginPct = clamp(n(inputs.marginPct, 12), 0, 40)
  const lines = [
    line('pc-wall', 'Precast', 'Precast walls, supplied', q.wallAreaM2, 'm²', n(inputs.wallSupplyAedM2, 310)),
    line('pc-slab', 'Precast', 'Precast slabs, supplied', q.slabAreaM2, 'm²', n(inputs.slabSupplyAedM2, 245)),
    line('pc-stair', 'Precast', 'Precast stair flights', q.stairFlights, 'no', n(inputs.stairAedEach, 4800)),
    line('pc-core', 'Precast', 'Precast cores', q.coreCount, 'no', n(inputs.coreAedEach, 18500)),
    line('pc-conn', 'Connections', 'Bearings, grout and connections', q.connections, 'no', n(inputs.connectionAedEach, 220)),
    line('pc-install', 'Site', 'Install walls and slabs', q.wallAreaM2 + q.slabAreaM2, 'm²', n(inputs.installAedM2, 55)),
    line('pc-crane', 'Site', 'Mobile crane', q.craneDays, 'day', n(inputs.craneAedDay, 4200)),
    line('pc-haul', 'Logistics', 'Transport loads', q.loads, 'load', n(inputs.transportAedLoad, 1650)),
  ].filter((item) => item.quantity > 0)
  return finish('precast', lines, marginPct, {
    floors: q.floors,
    gfaM2: qty(q.gfaM2),
    concreteM3: qty(q.concreteM3),
    rebarKg: qty(q.rebarKg, 0),
    wallPanels: q.wallPanels,
    slabPanels: q.slabPanels,
    craneDays: q.craneDays,
    transportLoads: q.loads,
    factoryDays: q.factoryDays,
    villaM2PerDay: q.villaM2PerDay,
  }, [
    'Wall and slab rates include concrete and the rebar quantity shown. Rebar is measured, not priced twice.',
    `Factory programme uses ${q.villaM2PerDay} m² of gross floor per day, about one villa.`,
  ])
}

function calculateHybrid(inputs: SystemInputs): SystemEstimateResult {
  const floors = clamp(Math.round(n(inputs.floors, 4)), 1, 80)
  const gfaM2 = clamp(n(inputs.gfaM2, 2400), 20, 400000)
  let precastShare = clamp(n(inputs.precastSharePct, 55), 0, 100)
  let lgsShare = clamp(n(inputs.lgsSharePct, 35), 0, 100)
  const notes: string[] = []
  if (precastShare + lgsShare > 100) {
    const scale = 100 / (precastShare + lgsShare)
    precastShare = qty(precastShare * scale, 1)
    lgsShare = qty(lgsShare * scale, 1)
    notes.push('Precast and LGS shares were above 100%, so they were scaled back to fit the floor area.')
  }
  const siteShare = qty(Math.max(0, 100 - precastShare - lgsShare), 1)
  const precastGfa = gfaM2 * (precastShare / 100)
  const lgsGfa = gfaM2 * (lgsShare / 100)
  const siteGfa = gfaM2 * (siteShare / 100)
  const podCount = clamp(Math.round(n(inputs.podCount, 16)), 0, 5000)
  const connectionCount = clamp(Math.round(n(inputs.connectionCount, 48)), 0, 20000)
  const villaM2PerDay = clamp(n(inputs.villaM2PerDay, 450), 50, 5000)
  const sqftPerDay = clamp(n(inputs.sqftPerDay, 30000), 1000, 200000)
  const podsPerDay = clamp(n(inputs.podsPerDay, 30), 1, 500)
  const marginPct = clamp(n(inputs.marginPct, 12), 0, 40)
  const wallArea = precastGfa * 0.82
  const slabArea = precastGfa
  const precastDays = precastGfa > 0 ? Math.max(1, Math.ceil(precastGfa / villaM2PerDay)) : 0
  const lgsDays = lgsGfa > 0 ? Math.max(1, Math.ceil((lgsGfa * SQFT_PER_M2) / sqftPerDay)) : 0
  const podDays = podCount > 0 ? Math.max(1, Math.ceil(podCount / podsPerDay)) : 0
  const factoryDays = Math.max(precastDays, lgsDays, podDays, 1) + (connectionCount > 0 ? 1 : 0)
  const lines = [
    line('hy-wall', 'Precast shell', 'Precast walls for the shell', wallArea, 'm²', n(inputs.wallSupplyAedM2, 310)),
    line('hy-slab', 'Precast shell', 'Precast slabs', slabArea, 'm²', n(inputs.slabSupplyAedM2, 245)),
    line('hy-lgs', 'LGS infill', 'LGS infill walls and framing', lgsGfa, 'm²', n(inputs.lgsAedM2, 420)),
    line('hy-site', 'Site-built', 'Site-built remainder', siteGfa, 'm²', n(inputs.siteBuiltAedM2, 180)),
    line('hy-pod', 'Pods', 'Factory-built pods, typical fitted', podCount, 'no', n(inputs.podAedEach, 28600)),
    line('hy-conn', 'Interfaces', 'Shell, infill and pod connections', connectionCount, 'no', n(inputs.connectionAedEach, 250)),
  ].filter((item) => item.quantity > 0)
  notes.push('Production engines run together, so factory days follow the slowest engine, plus one day for interfaces.')
  notes.push('Open the pod estimate when bathroom and kitchen pods need their own finishes and MEP build-up.')
  return finish('hybrid', lines, marginPct, {
    floors,
    gfaM2: qty(gfaM2),
    precastSharePct: precastShare,
    lgsSharePct: lgsShare,
    siteSharePct: siteShare,
    precastGfaM2: qty(precastGfa),
    lgsGfaM2: qty(lgsGfa),
    siteGfaM2: qty(siteGfa),
    podCount,
    connectionCount,
    precastDays,
    lgsDays,
    podDays,
    factoryDays,
  }, notes)
}

function linedArea(lengthM: number, widthM: number): number {
  const height = 2.7
  return lengthM * widthM * 2 + 2 * (lengthM + widthM) * height
}

function calculatePods(inputs: SystemInputs): SystemEstimateResult {
  const rows = (Array.isArray(inputs.pods) ? inputs.pods : []) as PodRow[]
  const labour = clamp(n(inputs.labourAedHour, 165), 0, 2000)
  const podsPerDay = clamp(n(inputs.podsPerDay, 30), 1, 500)
  const crewSize = clamp(Math.round(n(inputs.crewSize, 106)), 1, 500)
  const shiftHours = clamp(n(inputs.shiftHours, 10), 1, 24)
  const labourHoursPerPod = qty((crewSize * shiftHours) / podsPerDay, 2)
  const marginPct = clamp(n(inputs.marginPct, 12), 0, 40)
  const lines: EstimateLine[] = []
  let podCount = 0
  let bathroomCount = 0
  let kitchenCount = 0
  let finishM2 = 0
  for (const row of rows) {
    if (!row || row.qty <= 0) continue
    const area = linedArea(row.lengthM, row.widthM)
    const kitchen = row.kind === 'kitchen'
    podCount += row.qty
    finishM2 += area * row.qty
    if (kitchen) kitchenCount += row.qty
    else bathroomCount += row.qty
    const prefix = row.id
    lines.push(
      line(`${prefix}-frame`, row.name, `${row.name}: steel frame`, row.qty, 'no', kitchen ? n(inputs.kitchenFrameAed, 10400) : n(inputs.bathroomFrameAed, 9200)),
      line(`${prefix}-mep`, row.name, `${row.name}: MEP`, row.qty, 'no', kitchen ? n(inputs.kitchenMepAed, 7600) : n(inputs.bathroomMepAed, 6800)),
    )
    if (!kitchen) {
      lines.push(line(`${prefix}-wet`, row.name, `${row.name}: waterproofing`, row.qty, 'no', n(inputs.bathroomWaterproofAed, 1950)))
    }
    lines.push(
      line(`${prefix}-finish`, row.name, `${row.name}: finishes`, area * row.qty, 'm²', kitchen ? n(inputs.kitchenFinishAedM2, 290) : n(inputs.bathroomFinishAedM2, 320)),
      line(`${prefix}-fit`, row.name, `${row.name}: fixtures and joinery`, row.qty, 'no', kitchen ? n(inputs.kitchenFixtureAed, 8200) : n(inputs.bathroomFixtureAed, 5400)),
      line(`${prefix}-labour`, row.name, `${row.name}: assembly crew`, row.qty * labourHoursPerPod, 'h', labour),
      line(`${prefix}-haul`, row.name, `${row.name}: transport`, row.qty, 'no', n(inputs.transportAedEach, 1100)),
      line(`${prefix}-install`, row.name, `${row.name}: crane and install`, row.qty, 'no', n(inputs.installAedEach, 1450)),
    )
  }
  const factoryDays = podCount > 0 ? Math.max(1, Math.ceil(podCount / podsPerDay)) : 0
  const schedule = Array.isArray(inputs.schedule) ? (inputs.schedule as PodScheduleRow[]) : []
  const result = finish('pods', lines.filter((item) => item.quantity > 0), marginPct, {
    podCount,
    bathroomCount,
    kitchenCount,
    finishM2: qty(finishM2),
    factoryDays,
    podsPerDay,
    crewSize,
    shiftHours,
    labourHoursPerPod,
  }, [
    'Finish area covers floor, ceiling and the four walls at 2.7 m high.',
    `Assembly crew is ${crewSize} people for ${podsPerDay} pods per day. Labour hours per pod are crew × shift ÷ daily output.`,
    'Shift length is an estimating assumption. The assembly plan gives the crew and the daily output, not the shift hours.',
    'QC, testing and wrapping sit inside the assembly crew, so they are not priced again as a separate factory allowance.',
  ])
  result.phases = POD_PHASES
  result.schedule = schedule
  return result
}

export function isEstimationSystem(value: string): value is EstimationSystem {
  return (ESTIMATION_SYSTEMS as readonly string[]).includes(value)
}

export function normalizeInputs(system: EstimationSystem, raw: SystemInputs | null | undefined): SystemInputs {
  return mergeInputs(system, raw)
}

export function calculateSystemEstimate(system: EstimationSystem, raw: SystemInputs | null | undefined): {
  inputs: SystemInputs
  result: SystemEstimateResult | null
  supported: boolean
  missing: string[]
} {
  const inputs = mergeInputs(system, raw)
  const missing = missingEstimateInputs(system, inputs)
  if (missing.length) return { inputs, result: null, supported: false, missing }
  const result = system === 'lgs'
    ? calculateLgs(inputs)
    : system === 'precast'
      ? calculatePrecast(inputs)
      : system === 'hybrid'
        ? calculateHybrid(inputs)
        : calculatePods(inputs)
  return { inputs, result, supported: true, missing: [] }
}
