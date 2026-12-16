/**
 * HTTP side of the MCP server: the OAuth endpoints and metadata AI clients discover, the
 * Streamable HTTP endpoint at /mcp, and signed file links. Mounted before the app's CORS policy
 * because AI clients call from their own origins.
 */
import express, { type Request, type Response } from 'express'
import cors from 'cors'
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { logger } from '../utils/logger.js'
import { readWorkspace, workspaceId } from '../studio/workspace.js'
import { oauthProvider, verifyAccessToken } from './auth.js'
import { mcpUrl, publicApiUrl } from './config.js'
import { createMcpServer } from './server.js'
import { loadSource, readFileLink } from './sources.js'

export function createMcpRouter(): express.Router {
  const router = express.Router()
  const open = cors({ origin: true, credentials: false, exposedHeaders: ['Mcp-Session-Id', 'WWW-Authenticate', 'Mcp-Protocol-Version'] })
  router.use(['/mcp', '/.well-known', '/authorize', '/token', '/register', '/revoke'], open)

  router.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl: new URL(publicApiUrl()),
      resourceServerUrl: new URL(mcpUrl()),
      scopesSupported: ['estimates'],
      resourceName: 'UniQube Estimation',
    }),
  )

  router.get('/mcp/files/:token', async (req: Request, res: Response) => {
    const link = readFileLink(req.params.token)
    if (!link) return res.status(410).send('This link has expired. Ask the agent for a new one.')
    try {
      const ws = workspaceId(link.projectId)
      const row = await readWorkspace(ws)
      const file = await loadSource(link.projectId, ws, row?.body ?? null, link.ref)
      if (!file) return res.status(404).send('File not found')
      res.setHeader('Content-Type', file.mimeType)
      res.setHeader('Content-Disposition', `inline; filename="${file.name.replace(/["\\\r\n]/g, '_')}"`)
      res.setHeader('Cache-Control', 'private, max-age=600')
      return res.send(file.bytes)
    } catch (error) {
      logger.error('MCP file link failed', error)
      return res.status(500).send('Could not load the file')
    }
  })

  const bearer = requireBearerAuth({
    verifier: { verifyAccessToken },
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(mcpUrl())),
  })

  router.post('/mcp', bearer, express.json({ limit: '40mb' }), async (req: Request, res: Response) => {
    const server = createMcpServer()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    } catch (error) {
      logger.error('MCP request failed', error)
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null })
    }
  })

  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. This server is stateless: use POST.' }, id: null })
  }
  router.get('/mcp', notAllowed)
  router.delete('/mcp', notAllowed)

  return router
}
