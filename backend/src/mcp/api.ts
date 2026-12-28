/**
 * Calls this server's own /api, so that permissions, project scoping, validation, approval rules, module
 * switches and audit apply exactly as in the app. Same idea as the assistant's internalApi.
 */
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { INTERNAL_HEADER, INTERNAL_SECRET } from '../services/assistant/internalApi';
import { jwtSecret } from './config';

export interface Loopback {
  ok: boolean;
  status: number;
  type: string;
  /** Parsed JSON, or text. */
  body: unknown;
  /** Set for anything that is neither JSON nor text. */
  bytes?: Buffer;
  filename?: string;
}

export interface CallOptions {
  /** Who is calling; left out for the sign-in itself. */
  as?: { userId: string; projectId: string };
  query?: Record<string, unknown>;
  body?: unknown;
  form?: FormData;
  requestKey?: string;
}

const MAX_BYTES = 12 * 1024 * 1024;

export async function loopback(method: string, path: string, opts: CallOptions = {}): Promise<Loopback> {
  const base = (env.ASSISTANT_INTERNAL_URL || `http://127.0.0.1:${env.PORT}`).replace(/\/+$/, '');
  const url = new URL(`${base}/api${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    for (const one of Array.isArray(v) ? v : [v]) {
      if (one !== undefined && one !== null && one !== '') url.searchParams.append(k, String(one));
    }
  }

  const headers: Record<string, string> = { [INTERNAL_HEADER]: INTERNAL_SECRET };
  if (opts.as) headers.Authorization = `Bearer ${jwt.sign(opts.as, jwtSecret(), { expiresIn: 120 })}`;
  if (opts.requestKey) headers['Idempotency-Key'] = opts.requestKey;
  let body: string | FormData | undefined = opts.form;
  if (!body && opts.body !== undefined && method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }

  const res = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(60_000) });
  const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
  const filename = /filename="?([^";]+)"?/.exec(res.headers.get('content-disposition') ?? '')?.[1];
  const out: Loopback = { ok: res.ok, status: res.status, type, body: null, filename };
  if (res.status >= 300 && res.status < 400) {
    out.ok = true;
    out.body = { file_is_at: res.headers.get('location') };
    return out;
  }
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) {
    await res.body?.cancel();
    return { ...out, body: { note: 'The file is too large to pass through the connector. Open it in the app.' } };
  }
  const data = Buffer.from(await res.arrayBuffer());
  if (type === 'application/json') {
    try {
      out.body = JSON.parse(data.toString('utf8'));
    } catch {
      out.body = data.toString('utf8').slice(0, 2000);
    }
  } else if (type.startsWith('text/') || !type) {
    out.body = data.toString('utf8');
  } else {
    out.bytes = data.subarray(0, MAX_BYTES);
  }
  return out;
}
