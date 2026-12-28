/**
 * OAuth 2.1 with PKCE for Claude and ChatGPT. The person signs in on a page served here with the same phone and
 * PIN as the app; the check itself is the app's own /api/auth/pin-login, so its lockout and account rules apply.
 */
import { createHash, randomUUID } from 'crypto';
import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from '../config/prisma';
import { isProjectUsable } from '../services/project.service';
import { logger } from '../utils/logger';
import { loopback } from './api';
import { mayConnect, mcpReadOnly, publicUrl, validRedirect } from './config';
import { ACCESS_SECONDS, OnceStore, REFRESH_SECONDS, pinStamp, sign, verifierMatches, verify } from './tokens';

export interface Grant {
  /** Connection id. */
  g: string;
  /** User id. */
  u: string;
  /** Project the person picked at sign-in. */
  p: string;
  /** Client key. */
  c: string;
  s: 'read' | 'write';
  /** PIN stamp. */
  v: string;
}
interface Client { n: string; r: string[] }
interface Code extends Grant { r: string; cc: string }

const used = new OnceStore();
const ended = new OnceStore();

const clientKey = (clientId: string) => createHash('sha256').update(clientId).digest('base64url').slice(0, 24);
const text = (v: unknown) => (typeof v === 'string' ? v : '');

/** The person behind a grant as they are now, or null when the connection may not go on. */
export async function alive(grant: Grant | null) {
  if (!grant || ended.has(grant.g)) return null;
  const user = await prisma.user.findUnique({ where: { id: grant.u } });
  if (!user || !user.isActive || !user.termsAcceptedAt || !mayConnect(user)) return null;
  if (pinStamp(user.pinHash) !== grant.v || !(await isProjectUsable(grant.p))) return null;
  return user;
}

function tokens(grant: Grant) {
  const { g, u, p, c, s, v } = grant;
  return {
    access_token: sign('access', { g, u, p, c, s, v }, ACCESS_SECONDS),
    token_type: 'Bearer',
    expires_in: ACCESS_SECONDS,
    refresh_token: sign('refresh', { g, u, p, c, s, v }, REFRESH_SECONDS),
    scope: s === 'write' ? 'read write' : 'read',
  };
}

const escape = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function page(res: Response, status: number, body: string, redirectUri?: string) {
  const target = redirectUri ? ` ${new URL(redirectUri).origin}` : '';
  res.status(status);
  // form-action also governs where the form's answer may redirect, so the client's address is listed.
  res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${target}; base-uri 'none'; frame-ancestors 'none'`);
  res.setHeader('Cache-Control', 'no-store');
  res.removeHeader('Cross-Origin-Opener-Policy');
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to HSPL ERP</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:2rem auto;padding:0 1rem}
label{display:block;margin:.8rem 0 .2rem}input[type=text],input[type=tel],input[type=password],select{width:100%;box-sizing:border-box;padding:.6rem;font:inherit}
.row{display:flex;gap:.5rem;align-items:flex-start;margin:.8rem 0}button{margin-top:1rem;padding:.7rem 1.2rem;font:inherit}
.error{color:#b00020}small{color:#555}</style></head><body>${body}</body></html>`);
}

interface Ask { clientId: string; redirectUri: string; state: string; challenge: string; client: Client }

/** The request from the app that wants to connect, or a reason to refuse it. */
function readAsk(source: Record<string, unknown>): Ask | string {
  const clientId = text(source.client_id);
  const client = verify<Client>('client', clientId);
  if (!client) return 'This app is not registered. Remove the connector and add it again.';
  const redirectUri = text(source.redirect_uri);
  if (!client.r.includes(redirectUri) || !validRedirect(redirectUri)) return 'The return address does not match this app.';
  const challenge = text(source.code_challenge);
  if (source.response_type !== 'code' || source.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return 'This app did not ask in the expected way (PKCE S256 is required).';
  }
  return { clientId, redirectUri, state: text(source.state).slice(0, 500), challenge, client };
}

async function signInPage(res: Response, ask: Ask, status = 200, error = '') {
  const projects = await prisma.project.findMany({ where: { deletedAt: null }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true } });
  const hidden = Object.entries({
    client_id: ask.clientId, redirect_uri: ask.redirectUri, state: ask.state,
    code_challenge: ask.challenge, code_challenge_method: 'S256', response_type: 'code',
  }).map(([k, v]) => `<input type="hidden" name="${k}" value="${escape(v)}">`).join('');
  const app = process.env.FRONTEND_URL?.replace(/\/+$/, '');
  const terms = app
    ? `<a href="${escape(app)}/terms" target="_blank">Terms</a> and <a href="${escape(app)}/privacy" target="_blank">Privacy Policy</a>`
    : 'Terms and Privacy Policy';
  page(res, status, `<h1>Connect to HSPL ERP</h1>
<p><strong>${escape(ask.client.n)}</strong> wants to use the ERP as you. It returns to <strong>${escape(new URL(ask.redirectUri).host)}</strong>. Stop here if you did not start this.</p>
${error ? `<p class="error">${escape(error)}</p>` : ''}
<form method="post" action="/mcp/oauth/authorize">${hidden}
<label for="project">Project</label><select id="project" name="project_id">${projects.map((p) => `<option value="${p.id}">${escape(p.name)}</option>`).join('')}</select>
<label for="phone">Mobile number</label><input id="phone" name="phone" type="tel" autocomplete="username" required>
<label for="pin">Login PIN</label><input id="pin" name="pin" type="password" inputmode="numeric" maxlength="4" autocomplete="current-password" required>
${mcpReadOnly() ? '' : '<div class="row"><input id="write" name="write" type="checkbox" value="1"><label for="write" style="margin:0">Let it make changes too, not only read</label></div>'}
<div class="row"><input id="terms" name="terms" type="checkbox" value="1" required><label for="terms" style="margin:0">I agree to the ${terms}</label></div>
<button type="submit">Connect</button></form>
<p><small>To disconnect every app later, change your PIN in the ERP.</small></p>`, ask.redirectUri);
}

/** Same shape as the login page uses: ten digits become +91. */
export function formatPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if ((digits.length === 11 || digits.length === 12) && digits.startsWith('91')) return `+${digits}`;
  if (raw.trim().startsWith('+')) return raw.replace(/\s/g, '');
  return `+91${digits}`;
}

export const oauthRouter = Router();

const quietLimit = (max: number) => rateLimit({ windowMs: 15 * 60 * 1000, max, standardHeaders: true, legacyHeaders: false, message: { error: 'slow_down' } });
const signInLimit = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
  message: 'Too many sign-in attempts. Please try again later.',
});

const resourceMetadata = (req: Request, res: Response) => {
  const base = publicUrl(req);
  res.json({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: ['read', 'write'] });
};
const serverMetadata = (req: Request, res: Response) => {
  const base = publicUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/mcp/oauth/authorize`,
    token_endpoint: `${base}/mcp/oauth/token`,
    registration_endpoint: `${base}/mcp/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['read', 'write'],
  });
};
oauthRouter.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], resourceMetadata);
oauthRouter.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp'], serverMetadata);

oauthRouter.post('/mcp/oauth/register', quietLimit(60), (req, res) => {
  const uris: unknown = req.body?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(validRedirect)) {
    res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'Only Claude, ChatGPT and apps on this computer can connect.' });
    return;
  }
  const name = text(req.body?.client_name).slice(0, 80) || 'An app';
  const clientId = sign('client', { n: name, r: uris });
  res.status(201).json({
    client_id: clientId, client_name: name, redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  });
});

oauthRouter.get('/mcp/oauth/authorize', quietLimit(120), async (req, res, next) => {
  try {
    const ask = readAsk(req.query as Record<string, unknown>);
    if (typeof ask === 'string') return void page(res, 400, `<p class="error">${escape(ask)}</p>`);
    await signInPage(res, ask);
  } catch (error) {
    next(error);
  }
});

oauthRouter.post('/mcp/oauth/authorize', signInLimit, async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ask = readAsk(body);
    if (typeof ask === 'string') return void page(res, 400, `<p class="error">${escape(ask)}</p>`);
    if (body.terms !== '1') return await signInPage(res, ask, 400, 'Please agree to the Terms and Privacy Policy.');

    const login = await loopback('POST', '/auth/pin-login', {
      body: { phone: formatPhone(text(body.phone)), pin: text(body.pin), agreedToTerms: true, projectId: text(body.project_id) || undefined },
    });
    const signedIn = login.body as { token?: string; user?: { id: string; projectId: string }; error?: string; details?: { message: string }[] } | null;
    if (!login.ok || !signedIn?.user) {
      const message = signedIn?.details?.[0]?.message || signedIn?.error || 'Could not sign in.';
      return await signInPage(res, ask, 401, message);
    }
    const user = await prisma.user.findUnique({ where: { id: signedIn.user.id } });
    if (!user || !mayConnect(user)) return await signInPage(res, ask, 403, 'This account is not allowed to connect apps.');

    const grant: Grant = {
      g: randomUUID(), u: user.id, p: signedIn.user.projectId, c: clientKey(ask.clientId),
      s: body.write === '1' && !mcpReadOnly() ? 'write' : 'read', v: pinStamp(user.pinHash),
    };
    logger.info({ event: 'mcp_connected', userId: user.id, app: ask.client.n, scope: grant.s });
    const back = new URL(ask.redirectUri);
    back.searchParams.set('code', sign('code', { ...grant, r: ask.redirectUri, cc: ask.challenge }, 120));
    if (ask.state) back.searchParams.set('state', ask.state);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, back.href);
  } catch (error) {
    next(error);
  }
});

oauthRouter.post('/mcp/oauth/token', quietLimit(300), async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const refuse = (error = 'invalid_grant') => void res.status(400).json({ error });
    const c = clientKey(text(body.client_id));

    if (body.grant_type === 'authorization_code') {
      const code = verify<Code>('code', body.code);
      if (!code || code.c !== c || code.r !== body.redirect_uri || !verifierMatches(body.code_verifier, code.cc)) return refuse();
      if (used.has(code.j)) {
        ended.add(code.g, REFRESH_SECONDS);
        return refuse();
      }
      used.add(code.j, 120);
      if (!(await alive(code))) return refuse();
      return void res.json(tokens(code));
    }
    if (body.grant_type === 'refresh_token') {
      const old = verify<Grant>('refresh', body.refresh_token);
      if (!old || old.c !== c || !(await alive(old))) return refuse();
      // A used refresh token coming back means it leaked: end the whole connection.
      if (used.has(old.j)) {
        ended.add(old.g, REFRESH_SECONDS);
        return refuse();
      }
      used.add(old.j, REFRESH_SECONDS);
      return void res.json(tokens(old));
    }
    return refuse('unsupported_grant_type');
  } catch (error) {
    next(error);
  }
});
