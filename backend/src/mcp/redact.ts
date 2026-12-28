/** What never passes through the connector: sign-in secrets and full bank account numbers. */
import { maskAccountNumber } from '@hospital-erp/shared';

const SECRET = /^(pin|pin_?hash|document_?pin_?hash|password|password_?hash|token|refresh_?token|access_?token|secret|api_?key|fcm_?token|otp)$/i;
const ACCOUNT = /^(bank_?account_?number|account_?number|confirm_?account_?number)$/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 12) return value;
  if (typeof value === 'string') return value.replace(/(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1[hidden]@');
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (!value || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    if (SECRET.test(k) && v !== null && typeof v !== 'boolean') return [k, '[hidden]'];
    if (ACCOUNT.test(k) && typeof v === 'string') return [k, maskAccountNumber(v)];
    return [k, redact(v, depth + 1)];
  }));
}

/** The first secret or account number field found in something about to be sent, or null. */
export function refusedKey(value: unknown, depth = 0): string | null {
  if (depth > 12 || value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (!/^\s*[[{]/.test(value)) return null;
    try {
      return refusedKey(JSON.parse(value), depth + 1);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object') return null;
  for (const [k, v] of Object.entries(value as object)) {
    if ((SECRET.test(k) || ACCOUNT.test(k)) && v !== '' && v !== null && typeof v !== 'boolean') return k;
    const inner = refusedKey(v, depth + 1);
    if (inner) return inner;
  }
  return null;
}
