/**
 * Connector for Claude and ChatGPT: the MCP endpoint at /mcp and its sign-in. See docs/MCP.md.
 */
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { logger } from '../utils/logger';
import { mcpEnabled, mcpReadOnly, publicUrl } from './config';
import { alive, oauthRouter, type Grant } from './oauth';
import { serverFor } from './server';
import { verify } from './tokens';

const router = Router();

// Switched off: every address here behaves as if it did not exist.
router.use((_req, _res, next) => next(mcpEnabled() ? undefined : 'router'));
router.use(oauthRouter);

const mcpLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 1500, standardHeaders: true, legacyHeaders: false, message: { error: 'slow_down' } });

router.post('/mcp', mcpLimit, async (req, res, next) => {
  try {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const grant = bearer ? verify<Grant>('access', bearer) : null;
    if (!grant || !(await alive(grant))) {
      res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${publicUrl(req)}/.well-known/oauth-protected-resource/mcp"`);
      res.status(401).json({ error: 'invalid_token' });
      return;
    }
    const server = serverFor({ userId: grant.u, projectId: grant.p, grantId: grant.g, canWrite: grant.s === 'write' && !mcpReadOnly() });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    logger.error({ event: 'mcp_request_failed', error: String(error).slice(0, 300) });
    next(error);
  }
});
router.all('/mcp', (_req, res) => void res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed' }));

export default router;
