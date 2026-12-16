/**
 * Settings → AI connections: personal access tokens for Claude Code, Claude Desktop and Cursor,
 * connected OAuth apps (ChatGPT, Claude on the web), and the consent step of the OAuth flow.
 */
import { Router, type Response } from 'express'
import { prisma } from '../config/database.js'
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth.js'
import { asyncHandler, createApiError } from '../middleware/errorHandler.js'
import { resolvePermissions } from '../auth/permissions.js'
import { createPersonalToken, decideRequest, describeRequest, listTokens, revokeTokenById } from '../mcp/auth.js'
import { mcpUrl } from '../mcp/config.js'

const router = Router()
router.use(authenticateToken)

async function requireEstimateAccess(req: AuthenticatedRequest) {
  const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { role: true, permissions: true } })
  if (!user || !resolvePermissions(user.role, user.permissions).includes('estimate.view')) {
    throw createApiError('Your account cannot view estimates, so it cannot connect AI tools.', 403)
  }
}

router.get(
  '/info',
  asyncHandler(async (_req: AuthenticatedRequest, res: Response) => {
    res.json({ mcpUrl: mcpUrl() })
  }),
)

router.get(
  '/tokens',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    res.json({ tokens: await listTokens(req.user!.id) })
  }),
)

router.post(
  '/tokens',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    await requireEstimateAccess(req)
    const label = String(req.body?.label ?? '').trim().slice(0, 80)
    if (!label) throw createApiError('Name the token after the tool that will use it, for example "Claude Code".', 400)
    res.status(201).json(await createPersonalToken(req.user!.id, label))
  }),
)

router.delete(
  '/tokens/:id',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!(await revokeTokenById(req.user!.id, req.params.id))) throw createApiError('Token not found', 404)
    res.json({ ok: true })
  }),
)

router.get(
  '/oauth/requests/:id',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const request = await describeRequest(req.params.id)
    if (!request) throw createApiError('This connection request was not found.', 404)
    res.json(request)
  }),
)

router.post(
  '/oauth/requests/:id/:decision(approve|deny)',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const approve = req.params.decision === 'approve'
    if (approve) await requireEstimateAccess(req)
    const redirectTo = await decideRequest(req.params.id, req.user!.id, approve)
    if (!redirectTo) throw createApiError('This connection request has expired. Start the connection again from your AI tool.', 410)
    res.json({ redirectTo })
  }),
)

export default router
