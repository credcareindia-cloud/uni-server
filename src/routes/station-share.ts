import { randomBytes } from 'crypto';
import { readFile } from 'fs/promises';
import express, { NextFunction, Request, Response, Router } from 'express';

import { authenticateToken, AuthenticatedRequest } from '../middleware/auth.js';
import { publicApiUrl } from '../mcp/config.js';
import { getPool } from '../studio/db.js';
import { logger } from '../utils/logger.js';

/**
 * Temporary public links for the shop floor.
 *
 * The Revit plugin uploads the assembly-station display (one self-contained
 * HTML page) and gets back `/s/<id>`, a link any device with internet can open
 * without signing in, until it expires. Links are unguessable and short-lived.
 */

export const MAX_PAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_HOURS = 24;
export const MAX_HOURS = 24 * 7;

/** The page is uploaded HTML on the API's origin: run it in an opaque sandbox with no network. */
export const SHARED_PAGE_CSP = [
  'sandbox allow-scripts allow-downloads allow-popups',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export interface StationShare {
  id: string;
  title: string;
  html: Buffer;
  userId: string;
  organizationId: string | null;
  createdAt: Date;
  expiresAt: Date;
}

export interface ShareStore {
  create(share: StationShare): Promise<void>;
  find(id: string): Promise<StationShare | null>;
  remove(id: string, userId: string): Promise<boolean>;
  purgeExpired(now: Date): Promise<void>;
}

const SCHEMA = `
CREATE SCHEMA IF NOT EXISTS station;
CREATE TABLE IF NOT EXISTS station.shares (
  id text PRIMARY KEY,
  title text NOT NULL DEFAULT '',
  html bytea NOT NULL,
  user_id text NOT NULL,
  organization_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS shares_expires_at ON station.shares (expires_at);
`;

export function postgresShareStore(): ShareStore {
  let ready: Promise<unknown> | null = null;
  const db = async () => {
    const pool = getPool();
    if (!ready) {
      ready = pool.query(SCHEMA).catch((error) => {
        ready = null;
        throw error;
      });
    }
    await ready;
    return pool;
  };
  return {
    async create(share) {
      await (await db()).query(
        `INSERT INTO station.shares (id, title, html, user_id, organization_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [share.id, share.title, share.html, share.userId, share.organizationId, share.createdAt, share.expiresAt],
      );
    },
    async find(id) {
      const { rows } = await (await db()).query(
        `SELECT id, title, html, user_id, organization_id, created_at, expires_at
           FROM station.shares WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        id: row.id,
        title: row.title,
        html: row.html,
        userId: row.user_id,
        organizationId: row.organization_id,
        createdAt: new Date(row.created_at),
        expiresAt: new Date(row.expires_at),
      };
    },
    async remove(id, userId) {
      const result = await (await db()).query(
        'DELETE FROM station.shares WHERE id = $1 AND user_id = $2',
        [id, userId],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async purgeExpired(now) {
      await (await db()).query('DELETE FROM station.shares WHERE expires_at < $1', [now]);
    },
  };
}

export function memoryShareStore(): ShareStore {
  const shares = new Map<string, StationShare>();
  return {
    async create(share) {
      shares.set(share.id, share);
    },
    async find(id) {
      return shares.get(id) ?? null;
    },
    async remove(id, userId) {
      const share = shares.get(id);
      if (!share || share.userId !== userId) return false;
      shares.delete(id);
      return true;
    },
    async purgeExpired(now) {
      for (const [id, share] of shares) if (share.expiresAt < now) shares.delete(id);
    },
  };
}

function shareUrl(id: string) {
  return `${publicApiUrl()}/s/${id}`;
}

function hoursFrom(value: unknown) {
  const hours = Number(value ?? DEFAULT_HOURS);
  if (!Number.isFinite(hours) || hours <= 0) return DEFAULT_HOURS;
  return Math.min(MAX_HOURS, hours);
}

/** The part of an express-fileupload file this route reads. */
interface UploadedPage {
  data?: Buffer;
  tempFilePath?: string;
}

async function pageBytes(file: UploadedPage) {
  if (file.data && file.data.length) return file.data;
  if (file.tempFilePath) return readFile(file.tempFilePath);
  return Buffer.alloc(0);
}

function looksLikeHtml(bytes: Buffer) {
  const head = bytes.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

function notice(res: Response, status: number, title: string, text: string) {
  res
    .status(status)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    })
    .send(
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>${title}</title></head><body style="font-family:Segoe UI,Arial,sans-serif;background:#f3f4f6;` +
        `display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#111827">` +
        `<div style="background:#fff;border:1px solid #e2e5ea;border-radius:8px;padding:28px 34px;max-width:460px">` +
        `<div style="font-size:11px;font-weight:600;color:#9a4d00;letter-spacing:.04em">UNIQUBE ASSEMBLY STATION</div>` +
        `<h1 style="font-size:20px;margin:8px 0">${title}</h1><p style="color:#6b7280;line-height:1.5;margin:0">${text}</p>` +
        `</div></body></html>`,
    );
}

/**
 * `POST /api/station-share` (signed in): multipart `file` = the HTML page, optional `title` and `hours`.
 * `DELETE /api/station-share/:id` (signed in, owner): end a link early.
 */
export function createStationShareApi(
  store: ShareStore,
  auth: (req: AuthenticatedRequest, res: Response, next: NextFunction) => unknown = authenticateToken,
): Router {
  const router = express.Router();
  router.use(auth as express.RequestHandler);

  router.post('/', async (req: AuthenticatedRequest, res, next) => {
    try {
      const files = req.files as Record<string, UploadedPage | UploadedPage[]> | undefined;
      const upload = files?.file;
      const file = Array.isArray(upload) ? upload[0] : upload;
      if (!file) {
        res.status(400).json({ error: 'Send the page as the multipart field "file".' });
        return;
      }
      const html = await pageBytes(file);
      if (!html.length || html.length > MAX_PAGE_BYTES) {
        res.status(413).json({ error: `The page must be between 1 byte and ${MAX_PAGE_BYTES / 1048576} MB.` });
        return;
      }
      if (!looksLikeHtml(html)) {
        res.status(415).json({ error: 'Only an HTML page can be shared.' });
        return;
      }
      const now = new Date();
      const hours = hoursFrom(req.body?.hours);
      const share: StationShare = {
        id: randomBytes(12).toString('base64url'),
        title: String(req.body?.title ?? '').slice(0, 200),
        html,
        userId: req.user!.id,
        organizationId: req.user!.organizationId ?? null,
        createdAt: now,
        expiresAt: new Date(now.getTime() + hours * 3600 * 1000),
      };
      await store.purgeExpired(now);
      await store.create(share);
      logger.info(`Station share ${share.id} created by ${share.userId} for ${hours} h`);
      res.status(201).json({ id: share.id, url: shareUrl(share.id), expiresAt: share.expiresAt.toISOString() });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/:id', async (req: AuthenticatedRequest, res, next) => {
    try {
      const removed = await store.remove(req.params.id, req.user!.id);
      res.status(removed ? 204 : 404).end();
    } catch (error) {
      next(error);
    }
  });

  return router;
}

/** `GET /s/:id` (public): the shared page, until it expires. */
export function createStationSharePage(store: ShareStore): Router {
  const router = express.Router();
  router.get('/:id', async (req: Request, res, next) => {
    try {
      const id = req.params.id;
      const share = /^[A-Za-z0-9_-]{8,64}$/.test(id) ? await store.find(id) : null;
      if (!share) {
        notice(res, 404, 'Link not found', 'This assembly link does not exist. Ask the office for a new link.');
        return;
      }
      if (share.expiresAt.getTime() <= Date.now()) {
        notice(res, 410, 'Link expired', 'This assembly link has expired. Share the panels again from Revit to get a new link.');
        return;
      }
      res
        .status(200)
        .set({
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'X-Robots-Tag': 'noindex, nofollow',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': SHARED_PAGE_CSP,
        })
        .send(share.html);
    } catch (error) {
      next(error);
    }
  });
  return router;
}
