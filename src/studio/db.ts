import pg from 'pg'

const { Pool } = pg

let pool: pg.Pool | null = null
let ready: Promise<void> | null = null

const TABLES = /(?<!estimation\.)\b(project_files|foundation_engine|foundation_chat|superstructure_engine|architecture_engine|mep_engine|plan_chat|price_sheet|dry_cost|package_register|sourced_rates|sourced_rules|projects)\b/g

function qualify(text: string) {
  return text.replace(TABLES, 'estimation.$1')
}

/** RDS rejects cleartext (`no encryption` in pg_hba). Local Docker Postgres does not need SSL. */
function poolSsl(connectionString: string): boolean | pg.ConnectionOptions {
  const mode = (process.env.DATABASE_SSL || '').toLowerCase()
  if (mode === '0' || mode === 'false' || mode === 'disable') return false
  if (/sslmode=disable/i.test(connectionString)) return false

  const remote = !/(localhost|127\.0\.0\.1)/i.test(connectionString)
  const required =
    mode === '1' ||
    mode === 'true' ||
    mode === 'require' ||
    /sslmode=(require|verify-ca|verify-full)/i.test(connectionString) ||
    remote

  if (!required) return false

  // Amazon RDS presents a CA most Node installs do not trust by default.
  const rejectUnauthorized = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true'
  return { rejectUnauthorized }
}

export function getPool() {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set')
  if (!pool) {
    pool = new Pool({
      connectionString: url,
      max: 6,
      ssl: poolSsl(url),
    })
  }
  return pool
}

const SCHEMA = `
CREATE SCHEMA IF NOT EXISTS estimation;
CREATE TABLE IF NOT EXISTS estimation.projects (
  id text PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  body jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS estimation.project_files (
  project_id text NOT NULL REFERENCES estimation.projects(id) ON DELETE CASCADE,
  doc_id text NOT NULL,
  bytes bytea NOT NULL,
  size integer NOT NULL,
  PRIMARY KEY (project_id, doc_id)
);
CREATE TABLE IF NOT EXISTS estimation.foundation_engine (
  project_id text PRIMARY KEY,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.foundation_chat (
  project_id text PRIMARY KEY,
  messages jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.superstructure_engine (
  project_id text PRIMARY KEY,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.architecture_engine (
  project_id text PRIMARY KEY,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.mep_engine (
  project_id text PRIMARY KEY,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.plan_chat (
  project_id text PRIMARY KEY,
  messages jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.dry_cost (
  project_id text PRIMARY KEY,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.package_register (
  id text PRIMARY KEY,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.price_sheet (
  id text PRIMARY KEY,
  rows jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.sourced_rates (
  id text PRIMARY KEY,
  body jsonb NOT NULL,
  status text NOT NULL DEFAULT 'unreviewed',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.sourced_rules (
  id text PRIMARY KEY,
  body jsonb NOT NULL,
  status text NOT NULL DEFAULT 'unreviewed',
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE estimation.projects ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 0;
ALTER TABLE estimation.projects ADD COLUMN IF NOT EXISTS changed_by text;
CREATE TABLE IF NOT EXISTS estimation.estimate_snapshot (
  project_id text PRIMARY KEY,
  version bigint NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS estimation.project_memory (
  id text PRIMARY KEY,
  project_id text NOT NULL,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  importance text NOT NULL DEFAULT 'normal',
  pinned boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'open',
  answer text,
  answered_by text,
  answered_at timestamptz,
  author text NOT NULL,
  via text NOT NULL,
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_memory_project ON estimation.project_memory (project_id, archived);
CREATE TABLE IF NOT EXISTS estimation.project_attachments (
  id text PRIMARY KEY,
  project_id text NOT NULL,
  name text NOT NULL,
  mime_type text NOT NULL,
  size integer NOT NULL,
  category text NOT NULL,
  remarks text NOT NULL DEFAULT '',
  bytes bytea NOT NULL,
  author text NOT NULL,
  via text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_attachments_project ON estimation.project_attachments (project_id);
CREATE TABLE IF NOT EXISTS estimation.offers (
  id text PRIMARY KEY,
  project_id text NOT NULL,
  label text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  content jsonb NOT NULL,
  totals jsonb,
  snapshot_version bigint,
  author text NOT NULL,
  via text NOT NULL,
  issued_by text,
  issued_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS offers_project ON estimation.offers (project_id);
CREATE TABLE IF NOT EXISTS estimation.project_activity (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  actor text NOT NULL,
  via text NOT NULL,
  action text NOT NULL,
  summary text NOT NULL,
  detail jsonb,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_activity_project ON estimation.project_activity (project_id, at DESC);
CREATE TABLE IF NOT EXISTS estimation.access_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  kind text NOT NULL,
  label text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  client_id text,
  scopes text[] NOT NULL DEFAULT '{}',
  parent_id text,
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS access_tokens_user ON estimation.access_tokens (user_id);
CREATE TABLE IF NOT EXISTS estimation.oauth_clients (
  client_id text PRIMARY KEY,
  info jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.oauth_requests (
  id text PRIMARY KEY,
  client_id text NOT NULL,
  params jsonb NOT NULL,
  user_id text,
  code_hash text UNIQUE,
  used boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS estimation.revisions (
  id text PRIMARY KEY,
  project_id text NOT NULL,
  number integer NOT NULL,
  title text NOT NULL,
  reason text NOT NULL,
  notes text NOT NULL DEFAULT '',
  parent_id text,
  source_version bigint NOT NULL,
  fingerprint text NOT NULL,
  body jsonb NOT NULL,
  engines jsonb NOT NULL,
  estimate jsonb,
  summary jsonb NOT NULL,
  file_ids text[] NOT NULL DEFAULT '{}',
  author text NOT NULL,
  via text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, number)
);
CREATE TABLE IF NOT EXISTS estimation.revision_files (
  project_id text NOT NULL,
  doc_id text NOT NULL,
  bytes bytea NOT NULL,
  size integer NOT NULL,
  PRIMARY KEY (project_id, doc_id)
);
ALTER TABLE estimation.projects ADD COLUMN IF NOT EXISTS base_revision_id text;
ALTER TABLE estimation.offers ADD COLUMN IF NOT EXISTS revision_id text;
CREATE TABLE IF NOT EXISTS estimation.system_estimates (
  project_id text NOT NULL,
  system text NOT NULL,
  inputs jsonb NOT NULL,
  result jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  changed_by text,
  PRIMARY KEY (project_id, system)
);
CREATE TABLE IF NOT EXISTS estimation.ai_chats (
  id text PRIMARY KEY,
  project_id text NOT NULL,
  user_id text NOT NULL,
  title text NOT NULL,
  engine text NOT NULL,
  model text NOT NULL,
  messages jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_chats_owner ON estimation.ai_chats (project_id, user_id, updated_at DESC);
`

export function ensureSchema() {
  if (!ready) {
    ready = (async () => {
      const client = await getPool().connect()
      try {
        for (const statement of SCHEMA.split(';').map((part) => part.trim()).filter(Boolean)) {
          await client.query(statement)
        }
      } finally {
        client.release()
      }
    })().catch((error) => {
      ready = null
      throw error
    })
  }
  return ready
}

export async function query(text: string, params?: unknown[]) {
  await ensureSchema()
  return getPool().query(qualify(text), params)
}

export type Tx = { query: (text: string, params?: unknown[]) => Promise<pg.QueryResult> }

/** Runs `fn` in one transaction; table names are qualified the same way as `query`. */
export async function transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  await ensureSchema()
  const client = await getPool().connect()
  const tx: Tx = { query: (text, params) => client.query(qualify(text), params) }
  try {
    await client.query('BEGIN')
    const result = await fn(tx)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}
