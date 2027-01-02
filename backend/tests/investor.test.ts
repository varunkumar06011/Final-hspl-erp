/** Investor logins: view only, a few sign-ins a day, one short session at a time. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  APP_MODULES,
  INVESTOR_MODULES,
  INVESTOR_SESSION_MINUTES,
  Permission,
  canManageModuleAccess,
  effectiveExtraPermissions,
  enabledModuleKeys,
  investorMayRead,
  offeredModules,
} from '@hospital-erp/shared';

interface Row { id: string; userId: string; day: string; kind: string; createdAt: Date; grantedById?: string | null; expiresAt: Date | null; endedAt: Date | null }
const db = vi.hoisted(() => ({ rows: [] as Row[], user: {} as Record<string, unknown> }));

vi.mock('../src/config/firebase', () => ({ verifyFirebaseToken: vi.fn(async () => ({ uid: 'fb' })) }));
vi.mock('../src/config/prisma', () => {
  const investorSignIn = {
    count: vi.fn(async ({ where }) => db.rows.filter((r) => r.userId === where.userId && r.day === where.day && r.kind === where.kind).length),
    updateMany: vi.fn(async ({ where, data }) => {
      db.rows.filter((r) => r.userId === where.userId && r.kind === where.kind && !r.endedAt).forEach((r) => Object.assign(r, data));
    }),
    create: vi.fn(async ({ data }) => {
      const row = { id: `s${db.rows.length + 1}`, kind: 'SIGN_IN', expiresAt: null, endedAt: null, ...data } as Row;
      db.rows.push(row);
      return row;
    }),
    deleteMany: vi.fn(async ({ where }) => {
      db.rows = db.rows.filter((r) => !(r.userId === where.userId && r.kind === where.kind));
    }),
    findFirst: vi.fn(async ({ where }) =>
      db.rows.find((r) => r.userId === where.userId && r.kind === 'SIGN_IN' && !r.endedAt && (where.id ? r.id === where.id : !!r.grantedById && r.expiresAt! > new Date())) ?? null),
  };
  const prisma = {
    user: { findUnique: vi.fn(async () => db.user), update: vi.fn(async () => db.user) },
    project: { findUnique: vi.fn(async ({ where }) => ({ id: where.id, code: 'VGH', deletedAt: null })) },
    investorSignIn,
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn(async (fn) => fn(prisma)),
  };
  return { prisma };
});

import bcrypt from 'bcryptjs';
import { authMiddleware } from '../src/middleware/auth';
import { createUser, pinLogin, setPin, updateUser } from '../src/controllers/auth.controller';
import { allowExtraSignIn, offerHandover, startInvestorSession } from '../src/services/investor-session.service';
import { investorDashboard } from '../src/services/investor-dashboard.service';

const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const PIN_HASH = bcrypt.hashSync('1234', 4);

function makeRes() {
  const res = { code: 200, body: null as unknown, headers: {} as Record<string, string>, status(c: number) { res.code = c; return res; }, json(b: unknown) { res.body = b; return res; }, setHeader(k: string, v: string) { res.headers[k] = v; } };
  return res;
}
const call = async (token: string, method = 'GET', url = '/api/auth/me') => {
  const res = makeRes();
  const next = vi.fn();
  await authMiddleware({ headers: { authorization: `Bearer ${token}` }, method, originalUrl: url, url, body: {}, query: {} } as never, res as never, next);
  return { ok: next.mock.calls.length === 1, res };
};
const signIn = async (handler = pinLogin, body: Record<string, unknown> = {}) => {
  const res = makeRes();
  await handler({ headers: {}, body: { phone: '+911', pin: '1234', ...body } } as never, res as never, vi.fn());
  return { code: res.code, body: res.body as { token: string; code?: string; user: { projectId: string } } };
};

beforeEach(() => {
  vi.useRealTimers();
  db.rows = [];
  db.user = { id: 'i1', name: 'I', phone: '+911', role: 'INVESTOR', isActive: true, pinHash: PIN_HASH, termsAcceptedAt: new Date(), projectId: 'home', extraPermissions: [], moduleAccess: null };
});

describe('what an investor can open', () => {
  const investor = (moduleAccess = {}) => ({ role: 'INVESTOR', moduleAccess });

  it('starts with the dashboard only', () => {
    expect(enabledModuleKeys(investor())).toEqual(['dashboard']);
  });

  it('never opens vendors, bank, salary, chat, Miko or project modules, even when switched on', () => {
    const all = Object.fromEntries(APP_MODULES.map((m) => [m.key, true]));
    const on = enabledModuleKeys(investor(all));
    expect(on.sort()).toEqual(Object.keys(INVESTOR_MODULES).sort());
    for (const key of ['vendors', 'bankAccounts', 'payroll', 'payments', 'purchaseOrders', 'vouchers', 'chat', 'assistant', 'projects', 'users']) {
      expect(on).not.toContain(key);
    }
    for (const path of ['/vendors', '/bank-accounts', '/payroll', '/projects', '/chat/conversations', '/assistant/status', '/search', '/settings', '/auth/users', '/dashboard/outflow-by-range', '/dashboard/summary', '/budget-heads/x/breakdown', '/made-up-later']) {
      expect(investorMayRead(on, path), path).toBe(false);
    }
  });

  it('offers only its own modules on Module Access and gives view permissions only', () => {
    expect(offeredModules('INVESTOR').map((m) => m.key).sort()).toEqual(Object.keys(INVESTOR_MODULES).sort());
    const perms = effectiveExtraPermissions({ ...investor({ budgetHeads: true, photos: true }), extraPermissions: ['*'] });
    expect(perms.sort()).toEqual([Permission.VIEW_DASHBOARD, Permission.VIEW_FINANCIALS]);
    expect(canManageModuleAccess('INVESTOR', ['*'])).toBe(false);
  });
});

describe('daily sign-ins', () => {
  it('allows three, then asks to come back tomorrow without saying a number before', async () => {
    for (let n = 0; n < 3; n++) expect((await signIn()).code).toBe(200);
    const fourth = await signIn();
    expect(fourth.code).toBe(403);
    expect(fourth.body.code).toBe('INVESTOR_SIGN_INS_USED');
    expect(JSON.stringify((await signIn()).body)).not.toMatch(/\d/);
  });

  it('counts choosing a PIN as a sign-in, and keeps the old PIN once they are used up', async () => {
    const { prisma } = await import('../src/config/prisma');
    for (let n = 0; n < 3; n++) expect((await signIn(setPin)).code).toBe(200);
    vi.mocked(prisma.user.update).mockClear();
    expect((await signIn(setPin)).code).toBe(403);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('does not count a wrong PIN', async () => {
    expect((await signIn(pinLogin, { pin: '9999' })).code).toBe(401);
    expect(db.rows).toHaveLength(0);
  });

  it('starts again at midnight in India, and an extra sign-in is for that day only', async () => {
    const late = new Date('2027-01-02T18:29:00Z'); // 23:59 IST
    for (let n = 0; n < 3; n++) expect(await startInvestorSession('i1', undefined, late)).not.toBeNull();
    expect(await startInvestorSession('i1', undefined, late)).toBeNull();
    await allowExtraSignIn('i1', 'admin', late);
    expect(await startInvestorSession('i1', undefined, late)).not.toBeNull();
    expect(await startInvestorSession('i1', undefined, late)).toBeNull();
    const next = new Date('2027-01-02T18:31:00Z'); // 00:01 IST
    for (let n = 0; n < 3; n++) expect(await startInvestorSession('i1', undefined, next)).not.toBeNull();
    expect(await startInvestorSession('i1', undefined, next)).toBeNull();
  });

  it('always opens the investor’s own project', async () => {
    expect((await signIn(pinLogin, { projectId: 'other' })).body.user.projectId).toBe('home');
  });
});

describe('the session', () => {
  it('lasts 30 minutes and is never renewed', async () => {
    const { token } = (await signIn()).body;
    const { exp, iat } = jwt.decode(token) as { exp: number; iat: number };
    expect(exp - iat).toBe(INVESTOR_SESSION_MINUTES * 60);
    expect(INVESTOR_SESSION_MINUTES).toBe(30);
    const open = await call(token);
    expect(open.ok).toBe(true);
    expect(open.res.headers['x-refreshed-token']).toBeUndefined();
    db.rows[0].expiresAt = new Date(Date.now() - 1);
    expect((await call(token)).res.code).toBe(401);
  });

  it('is on one device at a time', async () => {
    const first = (await signIn()).body.token;
    const second = (await signIn()).body.token;
    const old = await call(first);
    expect(old.res.code).toBe(401);
    expect(old.res.body).toMatchObject({ code: 'INVESTOR_SESSION_ENDED' });
    expect((await call(second)).ok).toBe(true);
  });

  it('refuses a token that did not come from a counted sign-in', async () => {
    expect((await call(jwt.sign({ userId: 'i1' }, SECRET, { expiresIn: '30d' }))).res.code).toBe(401);
    expect((await call('firebase-token')).res.code).toBe(401);
  });

  it('refuses every write, and reads outside the switched-on modules', async () => {
    const { token } = (await signIn()).body;
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await call(token, method, '/api/auth/switch-project');
      expect(r.res.code).toBe(403);
      expect(r.res.body).toMatchObject({ code: 'VIEW_ONLY' });
    }
    expect((await call(token, 'GET', '/api/dashboard/admin-summary?x=1')).ok).toBe(true);
    expect((await call(token, 'GET', '/api/budget-heads')).res.code).toBe(403);
    db.user.moduleAccess = { budgetHeads: true, vendors: true };
    expect((await call(token, 'GET', '/api/budget-heads')).ok).toBe(true);
    expect((await call(token, 'GET', '/api/vendors')).res.code).toBe(403);
  });
});

describe('made an investor while signed in', () => {
  const old = () => jwt.sign({ userId: 'i1', projectId: 'other' }, SECRET, { expiresIn: '30d' });

  it('moves the open screen to one counted 30-minute session in the investor’s project', async () => {
    await offerHandover('i1', 'admin');
    const first = await call(old());
    const again = await call(old()); // another request of the same screen
    expect(first.ok && again.ok).toBe(true);
    const sids = [first, again].map((r) => jwt.verify(r.res.headers['x-refreshed-token'], SECRET) as { sid: string; exp: number; projectId: string });
    expect(sids[0].sid).toBe(sids[1].sid);
    expect(sids[0].projectId).toBe('home');
    expect(sids[0].exp - Date.now() / 1000).toBeLessThanOrEqual(30 * 60);
    expect((await call(first.res.headers['x-refreshed-token'])).ok).toBe(true);
    expect((await call(old(), 'POST')).res.code).toBe(403);
    expect(db.rows.filter((r) => r.kind === 'SIGN_IN')).toHaveLength(1);
    expect((await signIn()).code).toBe(200);
    expect((await signIn()).code).toBe(200);
    expect((await signIn()).code).toBe(403);
  });

  it('does not let the old token in again once the session is over or they signed in themselves', async () => {
    await offerHandover('i1', 'admin');
    await call(old());
    db.rows[0].expiresAt = new Date(Date.now() - 1);
    expect((await call(old())).res.code).toBe(401);
    db.rows = [];
    await offerHandover('i1', 'admin');
    await signIn();
    expect((await call(old())).res.code).toBe(401);
  });
});

describe('who manages investor logins', () => {
  const as = (directPermissions: string[]) => ({ id: 'a1', role: 'ADMIN', directPermissions });

  it('only a super admin creates, changes or removes one', async () => {
    for (const [handler, req] of [
      [createUser, { body: { phone: '+912', name: 'N', role: 'INVESTOR', projectId: 'home' } }],
      [updateUser, { params: { id: 'i1' }, body: { role: 'ADMIN_3' } }],
      [updateUser, { params: { id: 'i1' }, body: { isActive: false } }],
    ] as const) {
      const res = makeRes();
      await handler({ ...req, user: as([]) } as never, res as never, vi.fn());
      expect(res.code).toBe(403);
    }
    const res = makeRes();
    await updateUser({ params: { id: 'i1' }, body: { isActive: false }, user: as(['*']) } as never, res as never, vi.fn());
    expect(res.code).toBe(200);
  });
});

it('the dashboard carries no vendor, account name, description or document', () => {
  const out = investorDashboard({
    balance: 5,
    bankBalance: 7,
    recentPOs: [{ vendorName: 'SECRET' }],
    recentReversals: [{ vendorName: 'SECRET' }],
    todayOutflow: { transactions: [{ description: 'SECRET' }] },
    addedLater: 'SECRET',
    recentTransactions: [
      { id: 't', accountType: 'BANK', type: 'PAYMENT', isInflow: false, amount: 1, date: 'd', account: 'SECRET', description: 'SECRET salary' } as never,
      { id: 'c', accountType: 'CASH', type: 'TRANSFER_IN', isInflow: true, amount: 1, date: 'd' },
    ],
  });
  expect(JSON.stringify(out)).not.toContain('SECRET');
  expect(out).not.toHaveProperty('bankBalance');
  expect(out).toMatchObject({ balance: 5 });
  expect(out.recentTransactions.map((t) => t.id)).toEqual(['t']);
});
