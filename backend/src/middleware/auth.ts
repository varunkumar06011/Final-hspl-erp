import { startUploadContext } from '../services/duplicate.service';
import { Request, Response, NextFunction } from 'express';
import { verifyFirebaseToken } from '../config/firebase';
import { prisma } from '../config/prisma';
import {
  UserRole,
  ModuleAccessMap,
  blockingModuleForApiPath,
  effectiveExtraPermissions,
  enabledModuleKeys,
  investorMayRead,
  isInvestorRole,
  normalizeModuleAccess,
} from '@hospital-erp/shared';
import type { User } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { isProjectUsable } from '../services/project.service';
import { enterSyncContext } from '../services/data-sync/context';
import { INVESTOR_SESSION_ENDED, isInvestorSessionLive, takeHandover } from '../services/investor-session.service';
import { recordCache } from '../services/perf/perfMonitor';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const SESSION_DAYS = 30;
const SESSION_RENEW_BELOW_SECONDS = (SESSION_DAYS / 2) * 86400;

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    firebaseUid: string;
    phone: string;
    name: string;
    role: UserRole;
    projectId: string | null;
    isActive: boolean;
    termsAcceptedAt: Date | null;
    /** Effective: the user's own grants plus those of modules switched on for them. */
    extraPermissions?: string[];
    /** The user's own grants only (User.extraPermissions). */
    directPermissions?: string[];
    /** Module overrides set by Admin 1 / Admin 2 (module key → on/off). */
    moduleAccess?: ModuleAccessMap;
  };
}

type RequestUser = NonNullable<AuthenticatedRequest['user']>;

/** Maps a user row to `req.user`, folding module access into the permissions. */
export function toRequestUser(user: User, projectId: string | null): RequestUser {
  const moduleAccess = normalizeModuleAccess(user.moduleAccess);
  return {
    id: user.id,
    firebaseUid: user.firebaseUid,
    phone: user.phone,
    name: user.name,
    role: user.role as UserRole,
    projectId,
    isActive: user.isActive,
    termsAcceptedAt: user.termsAcceptedAt,
    extraPermissions: effectiveExtraPermissions({
      role: user.role,
      extraPermissions: user.extraPermissions,
      moduleAccess,
    }),
    // An investor has no personal grants, whatever an earlier role left behind.
    directPermissions: isInvestorRole(user.role) ? [] : user.extraPermissions,
    moduleAccess,
  };
}

// Every authenticated path must populate req.user from a Prisma user row;
// this helper centralises the mapping + the legal-consent gate.
const TERMS_REQUIRED = {
  error: 'Please accept the Terms & Conditions and Privacy Policy to continue.',
  code: 'TERMS_NOT_ACCEPTED',
} as const;

function hasAcceptedTerms(user: { termsAcceptedAt: Date | null }): boolean {
  return !!user.termsAcceptedAt;
}

/**
 * The project a session works in. Tokens issued at login/switch carry a signed
 * `projectId` claim; it wins when that project still exists and isn't archived.
 * Older tokens (no claim) and archived projects fall back to the user's default.
 */
export async function activeProjectId(
  claimedProjectId: unknown,
  userProjectId: string | null
): Promise<string | null> {
  if (typeof claimedProjectId === 'string' && claimedProjectId) {
    if (await isProjectUsable(claimedProjectId)) return claimedProjectId;
  }
  return userProjectId;
}

// Every API call passes through here, so the user row is kept for a few seconds
// instead of costing a database round trip per click. Any write to a user made
// through this server (role, deactivation, terms, module access…) clears it at
// once; the TTL bounds staleness from other writers. Off under vitest, whose
// mocked users change between tests.
const USER_CACHE_MS = process.env.VITEST ? 0 : 10_000;
const userCache = new Map<string, { user: User | null; expiresAt: number }>();

async function cachedUser(key: string, load: () => Promise<User | null>): Promise<User | null> {
  if (USER_CACHE_MS === 0) return load();
  const hit = userCache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    recordCache('authUser', true);
    return hit.user;
  }
  recordCache('authUser', false);
  const user = await load();
  if (userCache.size > 5_000) userCache.clear();
  userCache.set(key, { user, expiresAt: Date.now() + USER_CACHE_MS });
  return user;
}

type UserWriteMiddleware = (
  params: { model?: string; action: string },
  next: (params: { model?: string; action: string }) => Promise<unknown>,
) => Promise<unknown>;
const USER_WRITE_ACTIONS = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
const prismaWithMiddleware = prisma as unknown as { $use?: (fn: UserWriteMiddleware) => void };
if (USER_CACHE_MS > 0 && typeof prismaWithMiddleware.$use === 'function') {
  prismaWithMiddleware.$use(async (params, next) => {
    const result = await next(params);
    if (params.model === 'User' && USER_WRITE_ACTIONS.has(params.action)) userCache.clear();
    return result;
  });
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Refuses writes into a module an admin switched off for this user (reads stay
 * open: other screens and dashboards still show that module's records).
 */
function passModuleGuard(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const user = req.user;
  // Attribute every database write of this request to its project and user (data sync).
  if (user) enterSyncContext({ projectId: user.projectId, userId: user.id });
  const url = req.originalUrl || req.url;
  // Investors look, nothing else: no writes, and only the reads of the modules switched on for them.
  if (user && isInvestorRole(user.role)) {
    const apiPath = (url ?? '').split('?')[0].replace(/^\/api(?=\/)/, '');
    if (!READ_METHODS.has(req.method)) {
      res.status(403).json({ error: 'Your login is view only.', code: 'VIEW_ONLY' });
      return;
    }
    const modules = enabledModuleKeys({ role: user.role, moduleAccess: user.moduleAccess });
    if (!investorMayRead(modules, apiPath)) {
      res.status(403).json({ error: 'This is not available for your login.', code: 'VIEW_ONLY' });
      return;
    }
  }
  if (user && url && req.method && !READ_METHODS.has(req.method)) {
    const apiPath = url.split('?')[0].replace(/^\/api(?=\/)/, '');
    const blocked = blockingModuleForApiPath(
      { role: user.role, extraPermissions: user.directPermissions, moduleAccess: user.moduleAccess },
      apiPath,
    );
    if (blocked) {
      res.status(403).json({
        error: `The ${blocked.label} module is switched off for your account. Contact an administrator.`,
        code: 'MODULE_DISABLED',
        module: blocked.key,
      });
      return;
    }
  }
  startUploadContext(req, res, next);
}

export function requireProjectId(req: AuthenticatedRequest): string {
  const projectId = req.user?.projectId;
  if (!projectId) {
    throw new Error('User is not assigned to a project');
  }
  return projectId;
}

export async function authMiddleware(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'No authorization token provided' });
      return;
    }

    const idToken = authHeader.split('Bearer ')[1];

    // Dev token (local development only)
    if (idToken.startsWith('dev-token') && process.env.NODE_ENV !== 'production') {
      const devUserId = idToken.split(':')[1];
      const user = devUserId
        ? await prisma.user.findUnique({ where: { id: devUserId } })
        : await prisma.user.findFirst({ where: { isActive: true } });
      if (!user) {
        res.status(403).json({ error: 'No active users in system. Run seed first.' });
        return;
      }
      // Dev tokens bypass the terms gate — they never reach production.
      // `X-Project-Id` lets local tests act inside a specific project.
      req.user = toRequestUser(user, await activeProjectId(req.headers['x-project-id'], user.projectId));
      passModuleGuard(req, res, next);
      return;
    }

    // JWT token (from PIN-based login) — 3-part dot-separated token
    if (idToken.split('.').length === 3) {
      try {
        const decoded = jwt.verify(idToken, JWT_SECRET) as { userId: string; projectId?: string; sid?: string; exp?: number };
        const user = await cachedUser(`id:${decoded.userId}`, () =>
          prisma.user.findUnique({ where: { id: decoded.userId } }),
        );
        if (!user) {
          res.status(403).json({ error: 'User not found' });
          return;
        }
        if (!user.isActive) {
          res.status(403).json({ error: 'Account is inactive. Contact administrator.' });
          return;
        }
        if (!hasAcceptedTerms(user)) {
          res.status(403).json(TERMS_REQUIRED);
          return;
        }
        const investor = isInvestorRole(user.role);
        if (investor && !decoded.sid) {
          // Signed in before they were made an investor: their screen moves over once.
          const session = await takeHandover(user.id, req.headers['user-agent']);
          if (!session) {
            res.status(401).json(INVESTOR_SESSION_ENDED);
            return;
          }
          const exp = Math.floor(session.expiresAt.getTime() / 1000);
          res.setHeader('x-refreshed-token', jwt.sign({ userId: user.id, projectId: user.projectId, sid: session.id, exp }, JWT_SECRET));
        } else if (investor && !(await isInvestorSessionLive(user.id, decoded.sid))) {
          res.status(401).json(INVESTOR_SESSION_ENDED);
          return;
        }
        // Investors stay in the project they were given, whatever an older token says.
        req.user = toRequestUser(user, await activeProjectId(investor ? user.projectId : decoded.projectId, user.projectId));
        // Sliding session: a token in its last half of life is swapped for a fresh one, so people
        // who use the app are never logged out; only someone away for the full period is.
        // (Never an investor's: their session ends on time.)
        if (!investor && decoded.exp && decoded.exp - Date.now() / 1000 < SESSION_RENEW_BELOW_SECONDS) {
          res.setHeader('x-refreshed-token', jwt.sign({ userId: decoded.userId, projectId: decoded.projectId }, JWT_SECRET, { expiresIn: SESSION_DAYS * 86400 }));
        }
        passModuleGuard(req, res, next);
        return;
      } catch {
        res.status(401).json({ error: 'Invalid or expired token' });
        return;
      }
    }

    // Firebase ID token (from OTP-based login)
    const decodedToken = await verifyFirebaseToken(idToken);

    const user = await cachedUser(`uid:${decodedToken.uid}`, () =>
      prisma.user.findUnique({ where: { firebaseUid: decodedToken.uid } }),
    );

    if (!user) {
      res.status(403).json({ error: 'Not authorized. User not found in system.' });
      return;
    }

    if (!user.isActive) {
      res.status(403).json({ error: 'Account is inactive. Contact administrator.' });
      return;
    }

    if (!hasAcceptedTerms(user)) {
      res.status(403).json(TERMS_REQUIRED);
      return;
    }

    // Investors sign in with their PIN, where the daily limit is counted.
    if (isInvestorRole(user.role)) {
      res.status(401).json(INVESTOR_SESSION_ENDED);
      return;
    }

    req.user = toRequestUser(user, user.projectId);

    passModuleGuard(req, res, next);
  } catch (error) {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}
