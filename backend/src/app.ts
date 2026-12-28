import path from 'path';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { rateLimitIdentity, type RateIdentity } from './middleware/rateLimitKey';
import { noteRequest, noteBlocked, topPaths, normalizePath } from './services/rate-limit-stats';
import routes from './routes';
import { errorMiddleware } from './middleware/error';
import { requestLogger } from './middleware/requestLogger';
import { perfMiddleware } from './services/perf/perfMonitor';
import { prisma } from './config/prisma';
import { logger } from './utils/logger';
import { INTERNAL_HEADER, INTERNAL_SECRET } from './services/assistant/internalApi';
import { SECRET_HEADER as TASKHUB_HEADER, isValidTaskHubSecret } from './services/taskhub.service';
import { storageModuleContext } from './services/storage/drive-context';
import { recordedLine } from './utils/recordedWording';
import { maskBankNumbers } from './utils/maskBankNumbers';
import mcpRouter from './mcp';

const app = express();
app.set('json replacer', maskBankNumbers);

// Finalized document lines go out with the wording they were approved with.
app.set('json replacer', (_key: string, value: unknown) => recordedLine(value));

app.use(helmet());
// Behind Railway's proxy every request arrives from the proxy's address unless this is set, so the
// rate limiter below counted the whole company as ONE client (500 requests per 15 min in total).
app.set('trust proxy', 1);
app.use(cors({ origin: '*', exposedHeaders: ['x-refreshed-token'] }));
// gzip the JSON replies (lists, search results): several times smaller on mobile data.
app.use(compression());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Per-request query count / db time (Server-Timing header, /api/perf).
app.use(perfMiddleware);

// Structured request logging — one JSON line per request.
app.use(requestLogger);

// Who each request counts against is worked out once (signature check, no database) and kept on res.locals.
app.use('/api', (req, res, next) => {
  const id = rateLimitIdentity(req);
  res.locals.rl = id;
  noteRequest(id.who, req.method, req.path);
  next();
});

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // Signed-in people count on their own (generous), anonymous traffic by address (strict): see rateLimitKey.ts.
  limit: (_req, res) => (res.locals.rl as RateIdentity).limit,
  keyGenerator: (_req, res) => (res.locals.rl as RateIdentity).key,
  standardHeaders: true,
  legacyHeaders: false,
  // Say who was refused and what they had been hitting, so the cause is in the log next time.
  handler: (req, res) => {
    const id = res.locals.rl as RateIdentity;
    const resetAt = (req as unknown as { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
    const resetMs = resetAt ? resetAt.getTime() - Date.now() : 60_000;
    const retryAfter = Math.max(1, Math.ceil(resetMs / 1000));
    noteBlocked(id.who, req.method, req.path, id.limit);
    logger.warn({ event: 'rate_limited', who: id.who, method: req.method, path: normalizePath(req.path), limit: id.limit, retryAfterSec: retryAfter, top: topPaths(id.who) });
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.', code: 'RATE_LIMITED', retryAfter });
  },
  // The AI assistant calls this server's own API on the user's behalf; those
  // loopback calls carry a per-process secret and must not eat the user's quota.
  // Voice transcription sends live previews while the user speaks; it has its own per-user budget.
  // Task Hub's server reads approvals for several people from one address.
  skip: (req) =>
    req.headers[INTERNAL_HEADER] === INTERNAL_SECRET ||
    req.path === '/assistant/transcribe' ||
    // Photo batches (up to 500 files) are many requests by design; they are still authenticated.
    (req.method === 'POST' && /^\/(progress-photos|photos)\/upload\/?$/.test(req.path)) ||
    isValidTaskHubSecret(req.headers[TASKHUB_HEADER]),
});
app.use('/api', apiLimiter);

// Deep health check — verifies DB connectivity so uptime monitors catch
// both app and database outages.
app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', timestamp: new Date().toISOString(), db: 'up' });
  } catch (err) {
    logger.error({ event: 'health_check_db_down', err: (err as Error).message });
    res.status(503).json({ status: 'degraded', timestamp: new Date().toISOString(), db: 'down' });
  }
});

// Business flow chart of the app (docs/app-map.html), a plain page outside the app itself.
// It draws its charts with Mermaid from jsDelivr, so its CSP allows that script and inline code.
const APP_MAP_FILE = path.resolve(__dirname, '../../docs/app-map.html');
app.get('/app-map', (_req, res) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:",
  );
  res.sendFile(APP_MAP_FILE);
});

// Which ERP module each request belongs to (Google Drive sub-folder for its uploads).
// Connector for Claude and ChatGPT (/mcp). Does nothing unless MCP_ENABLED=true.
app.use(mcpRouter);

app.use('/api', storageModuleContext);
app.use('/api', routes);

// 404 handler for unknown API routes
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

app.use(errorMiddleware);

export default app;
