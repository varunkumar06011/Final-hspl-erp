/**
 * Settings of the connector for Claude and ChatGPT (MCP). Off unless MCP_ENABLED is exactly "true".
 */
import type { Request } from 'express';
import { isAdminRole, UserRole } from '@hospital-erp/shared';

const WEAK_SECRET = 'dev-secret-change-me';

export function jwtSecret(): string {
  return process.env.JWT_SECRET || WEAK_SECRET;
}

/** A connector signed with the public fallback secret could be forged, so it stays off without a real one. */
export function mcpEnabled(): boolean {
  return process.env.MCP_ENABLED === 'true' && jwtSecret() !== WEAK_SECRET;
}

export function mcpReadOnly(): boolean {
  return process.env.MCP_READ_ONLY === 'true';
}

export function publicUrl(req: Request): string {
  const set = process.env.MCP_PUBLIC_URL
    || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
  return (set || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}

const lastTen = (phone: string) => phone.replace(/\D/g, '').slice(-10);

/** Who may connect: the numbers in MCP_ALLOWED_PHONES, or admins and the Project Head when none are listed. */
export function mayConnect(user: { phone: string; role: string }): boolean {
  const listed = (process.env.MCP_ALLOWED_PHONES || '').split(',').map((p) => lastTen(p)).filter((p) => p.length === 10);
  if (listed.length) return listed.includes(lastTen(user.phone));
  return isAdminRole(user.role) || user.role === UserRole.PROJECT_HEAD;
}

/** Where a sign-in may be sent back to: Claude, ChatGPT and apps on this computer. */
const REDIRECT_HOSTS = ['claude.ai', 'claude.com', 'chatgpt.com', 'chat.openai.com'];
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

export function validRedirect(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 600) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'http:') return LOOPBACK.includes(url.hostname);
  if (url.protocol !== 'https:') return false;
  const extra = (process.env.MCP_EXTRA_REDIRECT_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean);
  return [...REDIRECT_HOSTS, ...extra].includes(url.hostname);
}
