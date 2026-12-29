/**
 * Who is calling the MCP server. Two kinds of credential map to the same thing, a UniQube user:
 * a personal access token made in Settings (Claude Code, Claude Desktop, Cursor), or an OAuth
 * access token issued after the user approves a connector (ChatGPT, Claude on the web).
 * Tokens are stored as SHA-256 hashes; the plain value is shown once.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Response } from 'express'
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js'
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js'
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { prisma } from '../config/database.js'
import { resolvePermissions, type PermissionKey } from '../auth/permissions.js'
import { query } from '../studio/db.js'
import { appUrl } from './config.js'

export const ACCESS_TTL_SECONDS = 8 * 60 * 60
const REFRESH_TTL_SECONDS = 60 * 24 * 60 * 60
const CODE_TTL_SECONDS = 10 * 60

export interface McpUser {
  userId: string
  name: string
  email: string
  organizationId: string
  role: string
  permissions: PermissionKey[]
  /** Label of the token or connector, shown in the activity trail. */
  client: string
  tokenId: string
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function newToken(prefix: 'uqp' | 'uqa' | 'uqr'): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`
}

export async function loadUser(userId: string, client: string, tokenId: string): Promise<McpUser | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true, role: true, permissions: true, organizationId: true },
  })
  if (!user) return null
  return {
    userId: user.id,
    name: user.name || user.email,
    email: user.email,
    organizationId: user.organizationId,
    role: String(user.role),
    permissions: resolvePermissions(user.role, user.permissions),
    client,
    tokenId,
  }
}

export function mcpUserFrom(auth: AuthInfo | undefined): McpUser {
  const user = auth?.extra?.user as McpUser | undefined
  if (!user) throw new Error('Not signed in.')
  return user
}

// ——— personal access tokens ———

export interface TokenSummary {
  id: string
  kind: 'personal' | 'oauth'
  label: string
  prefix: string
  clientId: string | null
  createdAt: string
  lastUsedAt: string | null
  expiresAt: string | null
}

export async function createPersonalToken(userId: string, label: string): Promise<{ token: string; summary: TokenSummary }> {
  const token = newToken('uqp')
  const id = `tok_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const prefix = token.slice(0, 12)
  const result = await query(
    `INSERT INTO estimation.access_tokens (id, user_id, kind, label, token_hash, prefix, scopes)
     VALUES ($1, $2, 'personal', $3, $4, $5, $6) RETURNING created_at`,
    [id, userId, label.trim().slice(0, 80) || 'AI tool', hashToken(token), prefix, ['estimates']],
  )
  return {
    token,
    summary: {
      id,
      kind: 'personal',
      label: label.trim() || 'AI tool',
      prefix,
      clientId: null,
      createdAt: new Date(result.rows[0].created_at).toISOString(),
      lastUsedAt: null,
      expiresAt: null,
    },
  }
}

/** Personal tokens, and one row per approved connector (its newest refresh token). */
export async function listTokens(userId: string): Promise<TokenSummary[]> {
  const result = await query(
    `SELECT id, kind, label, prefix, client_id, created_at, last_used_at, expires_at FROM estimation.access_tokens
     WHERE user_id = $1 AND revoked_at IS NULL AND kind IN ('personal', 'oauth_refresh') AND (expires_at IS NULL OR expires_at > now())
     ORDER BY created_at DESC`,
    [userId],
  )
  const seen = new Set<string>()
  const out: TokenSummary[] = []
  for (const row of result.rows) {
    if (row.kind === 'oauth_refresh') {
      if (seen.has(row.client_id)) continue
      seen.add(row.client_id)
    }
    out.push({
      id: row.id,
      kind: row.kind === 'personal' ? 'personal' : 'oauth',
      label: row.label,
      prefix: row.kind === 'personal' ? row.prefix : '',
      clientId: row.client_id ?? null,
      createdAt: new Date(row.created_at).toISOString(),
      lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    })
  }
  return out
}

/** Revokes a personal token, or every token of a connector when the id belongs to one. */
export async function revokeTokenById(userId: string, tokenId: string): Promise<boolean> {
  const found = await query('SELECT kind, client_id FROM estimation.access_tokens WHERE id = $1 AND user_id = $2', [tokenId, userId])
  const row = found.rows[0]
  if (!row) return false
  if (row.kind === 'personal') {
    await query('UPDATE estimation.access_tokens SET revoked_at = now() WHERE id = $1', [tokenId])
  } else {
    await query('UPDATE estimation.access_tokens SET revoked_at = now() WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL', [userId, row.client_id])
  }
  return true
}

// ——— verification (both kinds) ———

export async function verifyAccessToken(token: string): Promise<AuthInfo> {
  const result = await query(
    `SELECT id, user_id, kind, label, client_id, scopes, expires_at, last_used_at FROM estimation.access_tokens
     WHERE token_hash = $1 AND revoked_at IS NULL AND kind IN ('personal', 'oauth_access')`,
    [hashToken(token)],
  )
  const row = result.rows[0]
  if (!row) throw new InvalidTokenError('Unknown or revoked token')
  const expiresAt = row.expires_at ? Math.floor(new Date(row.expires_at).getTime() / 1000) : undefined
  if (expiresAt && expiresAt * 1000 < Date.now()) throw new InvalidTokenError('Token expired')
  const user = await loadUser(row.user_id, row.label, row.id)
  if (!user) throw new InvalidTokenError('User no longer exists')
  if (!user.permissions.includes('estimate.view')) throw new InvalidTokenError('This user cannot view estimates')
  const lastUsed = row.last_used_at ? new Date(row.last_used_at).getTime() : 0
  if (Date.now() - lastUsed > 5 * 60 * 1000) {
    void query('UPDATE estimation.access_tokens SET last_used_at = now() WHERE id = $1', [row.id]).catch(() => undefined)
  }
  return {
    token,
    clientId: row.client_id ?? 'personal',
    scopes: row.scopes ?? [],
    // Personal tokens last until revoked; the SDK still wants an expiry, so report a rolling hour.
    expiresAt: expiresAt ?? Math.floor(Date.now() / 1000) + 3600,
    extra: { user },
  }
}

// ——— OAuth 2.1 (authorization code + PKCE, dynamic client registration) ———

const clientsStore: OAuthRegisteredClientsStore = {
  async getClient(clientId) {
    const result = await query('SELECT info FROM estimation.oauth_clients WHERE client_id = $1', [clientId])
    return (result.rows[0]?.info as OAuthClientInformationFull | undefined) ?? undefined
  },
  async registerClient(client) {
    const full = client as OAuthClientInformationFull
    await query('INSERT INTO estimation.oauth_clients (client_id, info) VALUES ($1, $2::jsonb)', [full.client_id, JSON.stringify(full)])
    return full
  },
}

interface PendingParams {
  redirectUri: string
  codeChallenge: string
  state?: string
  scopes: string[]
  resource?: string
}

async function issueTokens(userId: string, client: OAuthClientInformationFull, scopes: string[]): Promise<OAuthTokens> {
  const access = newToken('uqa')
  const refresh = newToken('uqr')
  const label = client.client_name?.trim() || 'AI connector'
  const accessId = `tok_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const refreshId = `tok_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  await query(
    `INSERT INTO estimation.access_tokens (id, user_id, kind, label, token_hash, prefix, client_id, scopes, expires_at)
     VALUES ($1, $2, 'oauth_access', $3, $4, $5, $6, $7, now() + make_interval(secs => $8)),
            ($9, $2, 'oauth_refresh', $3, $10, $11, $6, $7, now() + make_interval(secs => $12))`,
    [accessId, userId, label, hashToken(access), access.slice(0, 12), client.client_id, scopes, ACCESS_TTL_SECONDS, refreshId, hashToken(refresh), refresh.slice(0, 12), REFRESH_TTL_SECONDS],
  )
  return {
    access_token: access,
    token_type: 'bearer',
    expires_in: ACCESS_TTL_SECONDS,
    refresh_token: refresh,
    scope: scopes.join(' '),
  }
}

async function pendingByCode(client: OAuthClientInformationFull, code: string) {
  const result = await query(
    `SELECT id, params, user_id FROM estimation.oauth_requests
     WHERE code_hash = $1 AND client_id = $2 AND used = false AND expires_at > now()`,
    [hashToken(code), client.client_id],
  )
  const row = result.rows[0]
  if (!row || !row.user_id) throw new InvalidGrantError('Authorization code is invalid or expired')
  return { id: String(row.id), params: row.params as PendingParams, userId: String(row.user_id) }
}

export const oauthProvider: OAuthServerProvider = {
  get clientsStore() {
    return clientsStore
  },

  /** Park the request and send the person to UniQube to approve it while signed in. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response) {
    const id = `req_${randomBytes(18).toString('base64url')}`
    const pending: PendingParams = {
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: params.scopes?.length ? params.scopes : ['estimates'],
      resource: params.resource?.href,
    }
    await query(
      `INSERT INTO estimation.oauth_requests (id, client_id, params, expires_at) VALUES ($1, $2, $3::jsonb, now() + make_interval(secs => $4))`,
      [id, client.client_id, JSON.stringify(pending), CODE_TTL_SECONDS],
    )
    res.redirect(`${appUrl()}/connect/authorize?request=${encodeURIComponent(id)}`)
  },

  async challengeForAuthorizationCode(client, authorizationCode) {
    return (await pendingByCode(client, authorizationCode)).params.codeChallenge
  },

  async exchangeAuthorizationCode(client, authorizationCode, _codeVerifier, redirectUri) {
    const pending = await pendingByCode(client, authorizationCode)
    if (redirectUri && redirectUri !== pending.params.redirectUri) throw new InvalidGrantError('redirect_uri does not match the authorization request')
    const claimed = await query('UPDATE estimation.oauth_requests SET used = true WHERE id = $1 AND used = false RETURNING id', [pending.id])
    if (!claimed.rows[0]) throw new InvalidGrantError('Authorization code was already used')
    return issueTokens(pending.userId, client, pending.params.scopes)
  },

  async exchangeRefreshToken(client, refreshToken, scopes) {
    const result = await query(
      `UPDATE estimation.access_tokens SET revoked_at = now()
       WHERE token_hash = $1 AND kind = 'oauth_refresh' AND client_id = $2 AND revoked_at IS NULL AND expires_at > now()
       RETURNING user_id, scopes`,
      [hashToken(refreshToken), client.client_id],
    )
    const row = result.rows[0]
    if (!row) throw new InvalidGrantError('Refresh token is invalid or expired')
    return issueTokens(String(row.user_id), client, scopes?.length ? scopes : (row.scopes as string[]))
  },

  verifyAccessToken,

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest) {
    await query('UPDATE estimation.access_tokens SET revoked_at = now() WHERE token_hash = $1 AND client_id = $2 AND revoked_at IS NULL', [
      hashToken(request.token),
      client.client_id,
    ])
  },
}

// ——— consent (called by the signed-in UniQube app) ———

export async function describeRequest(requestId: string) {
  const result = await query(
    `SELECT r.params, r.expires_at, r.used, r.user_id, c.info FROM estimation.oauth_requests r
     JOIN estimation.oauth_clients c ON c.client_id = r.client_id WHERE r.id = $1`,
    [requestId],
  )
  const row = result.rows[0]
  if (!row) return null
  const params = row.params as PendingParams
  const info = row.info as OAuthClientInformationFull
  let redirectHost = ''
  try {
    redirectHost = new URL(params.redirectUri).host
  } catch {
    /* keep empty */
  }
  return {
    clientName: info.client_name?.trim() || 'An AI tool',
    clientUri: info.client_uri ?? null,
    redirectHost,
    scopes: params.scopes,
    expired: new Date(row.expires_at).getTime() < Date.now() || Boolean(row.used) || Boolean(row.user_id),
  }
}

/** Approve or deny. Returns the URL the browser goes to next (back to the AI client). */
export async function decideRequest(requestId: string, userId: string, approve: boolean): Promise<string | null> {
  const result = await query(
    `SELECT params FROM estimation.oauth_requests WHERE id = $1 AND used = false AND user_id IS NULL AND expires_at > now()`,
    [requestId],
  )
  const row = result.rows[0]
  if (!row) return null
  const params = row.params as PendingParams
  const target = new URL(params.redirectUri)
  if (params.state) target.searchParams.set('state', params.state)
  if (!approve) {
    await query('UPDATE estimation.oauth_requests SET used = true WHERE id = $1', [requestId])
    target.searchParams.set('error', 'access_denied')
    target.searchParams.set('error_description', 'The UniQube user declined the connection.')
    return target.href
  }
  const code = randomBytes(32).toString('base64url')
  const claimed = await query(
    'UPDATE estimation.oauth_requests SET user_id = $2, code_hash = $3 WHERE id = $1 AND user_id IS NULL RETURNING id',
    [requestId, userId, hashToken(code)],
  )
  if (!claimed.rows[0]) return null
  target.searchParams.set('code', code)
  return target.href
}
