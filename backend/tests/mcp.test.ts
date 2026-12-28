import { beforeAll, describe, expect, it } from 'vitest';
import { accessFor, catalog, cleanPath, resolve } from '../src/mcp/catalog';
import { mayConnect, mcpEnabled, validRedirect } from '../src/mcp/config';
import { describeSchema } from '../src/mcp/describe';
import { redact, refusedKey } from '../src/mcp/redact';
import { isPublic } from '../src/mcp/safeFetch';
import { pinStamp, sign, verifierMatches, verify } from '../src/mcp/tokens';

describe('connector for Claude and ChatGPT', () => {
  beforeAll(() => {
    process.env.JWT_SECRET = 'test-secret-of-good-length';
  });

  it('stays off without the switch or a real secret', () => {
    delete process.env.MCP_ENABLED;
    expect(mcpEnabled()).toBe(false);
    process.env.MCP_ENABLED = 'true';
    expect(mcpEnabled()).toBe(true);
    const secret = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    expect(mcpEnabled()).toBe(false);
    process.env.JWT_SECRET = secret;
  });

  it('lets in admins and the Project Head, or only the listed numbers', () => {
    delete process.env.MCP_ALLOWED_PHONES;
    expect(mayConnect({ phone: '+919000000001', role: 'PROJECT_HEAD' })).toBe(true);
    expect(mayConnect({ phone: '+919000000001', role: 'ADMIN_3' })).toBe(true);
    expect(mayConnect({ phone: '+919000000001', role: 'SUPERVISOR' })).toBe(false);
    process.env.MCP_ALLOWED_PHONES = '9000000002';
    expect(mayConnect({ phone: '+919000000002', role: 'SUPERVISOR' })).toBe(true);
    expect(mayConnect({ phone: '+919000000001', role: 'ADMIN' })).toBe(false);
    delete process.env.MCP_ALLOWED_PHONES;
  });

  it('sends sign-ins back only to Claude, ChatGPT and this computer', () => {
    expect(validRedirect('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(validRedirect('https://chatgpt.com/connector_platform_oauth_redirect')).toBe(true);
    expect(validRedirect('http://localhost:5555/callback')).toBe(true);
    expect(validRedirect('https://claude.ai.evil.example/cb')).toBe(false);
    expect(validRedirect('http://claude.ai/cb')).toBe(false);
  });

  it('accepts only its own unexpired tickets of the right kind', () => {
    const access = sign('access', { u: '1' }, 60);
    expect(verify<{ u: string }>('access', access)?.u).toBe('1');
    expect(verify('refresh', access)).toBeNull();
    expect(verify('access', `${access}x`)).toBeNull();
    expect(verify('access', sign('access', { u: '1' }, -5))).toBeNull();
    expect(pinStamp('a')).not.toBe(pinStamp('b'));
    expect(verifierMatches('short', 'x')).toBe(false);
  });

  it('keeps sign-in, PINs, permissions and payee accounts for the app', () => {
    for (const [method, path] of [
      ['POST', '/auth/set-pin'], ['POST', '/auth/pin-login'], ['POST', '/auth/users'], ['PATCH', '/auth/users/:id'],
      ['PATCH', '/module-access/users'], ['PATCH', '/settings/profile'], ['POST', '/settings/signature'],
      ['POST', '/documents/pin'], ['POST', '/documents/:id/unlock'], ['POST', '/vendors/:id/bank-accounts'], ['POST', '/assistant/chat'],
    ] as const) {
      expect(accessFor(method, path), `${method} ${path}`).toBe('hidden');
    }
    expect(accessFor('GET', '/auth/users')).toBe('read');
    expect(accessFor('POST', '/vendors')).toBe('full');
  });

  it('reads the app routes, including the generated ones', () => {
    const all = catalog().map((r) => `${r.method} ${r.path}`);
    for (const known of ['GET /vendors', 'POST /vendors', 'DELETE /vendors/:id', 'POST /auth/set-pin', 'POST /documents/pin', 'POST /documents/:id/unlock']) {
      expect(all).toContain(known);
    }
    expect(resolve('GET', '/api/vendors/').route.path).toBe('/vendors');
    expect(() => resolve('POST', '/auth/set-pin')).toThrow(/not offered/);
    expect(() => resolve('GET', '/auth/Users')).toThrow(/There is no/);
  });

  it('refuses paths that try to reach somewhere else', () => {
    for (const bad of ['/vendors/../auth/set-pin', '/vendors/%2e%2e', '/vendors?x=1', '//evil.example', 'https://evil.example', '/a\\b']) {
      expect(() => cleanPath(bad), bad).toThrow();
    }
  });

  it('hides secrets and account numbers both ways', () => {
    expect(redact({ pinHash: 'abc', bankAccountNumber: '123456789012', at: 'rtsp://u:p@cam/1' }))
      .toEqual({ pinHash: '[hidden]', bankAccountNumber: '••••9012', at: 'rtsp://[hidden]@cam/1' });
    expect(refusedKey({ bankAccounts: [{ accountNumber: '1' }] })).toBe('accountNumber');
    expect(refusedKey({ items: '[{"pin":"1234"}]' })).toBe('pin');
    expect(refusedKey({ name: 'x', pinCode: '500001' })).toBeNull();
  });

  it('describes route fields', () => {
    const schema = catalog().find((r) => r.method === 'POST' && r.path === '/vendors')?.schema;
    expect(JSON.stringify(describeSchema(schema))).toContain('"name":"string"');
  });

  it('never downloads from private addresses', () => {
    expect(isPublic('127.0.0.1', 4)).toBe(false);
    expect(isPublic('10.1.2.3', 4)).toBe(false);
    expect(isPublic('8.8.8.8', 4)).toBe(true);
  });
});
