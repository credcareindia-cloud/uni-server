/**
 * Sourced estimator records. Seeded figures stay unreviewed.
 * Existing live rate-card and package-register rows are not changed here.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { query } from './db.js'

type SeedRate = {
  id: string
  status?: string
  [key: string]: unknown
}

type SeedRule = {
  id: string
  status?: string
  [key: string]: unknown
}

const SEED = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'sourcedUnreviewed.json'), 'utf8'),
) as { rates: SeedRate[]; rules: SeedRule[] }

function asUnreviewed<T extends { status?: string }>(row: T): T & { status: 'unreviewed' } {
  return { ...row, status: 'unreviewed' }
}

async function seedIfEmpty(table: 'sourced_rates' | 'sourced_rules', rows: Array<{ id: string }>) {
  const existing = await query(`SELECT id FROM ${table} LIMIT 1`)
  if (existing.rows.length) return
  for (const row of rows) {
    const body = asUnreviewed(row)
    await query(
      `INSERT INTO ${table} (id, body, status, updated_at) VALUES ($1, $2::jsonb, 'unreviewed', now())
       ON CONFLICT (id) DO NOTHING`,
      [row.id, JSON.stringify(body)],
    )
  }
}

export async function loadSourcedRates() {
  await seedIfEmpty('sourced_rates', SEED.rates)
  const result = await query('SELECT body, status FROM sourced_rates ORDER BY id')
  return result.rows.map((row) => asUnreviewed(row.body as SeedRate))
}

export async function loadSourcedRules() {
  await seedIfEmpty('sourced_rules', SEED.rules)
  const result = await query('SELECT body, status FROM sourced_rules ORDER BY id')
  return result.rows.map((row) => asUnreviewed(row.body as SeedRule))
}
