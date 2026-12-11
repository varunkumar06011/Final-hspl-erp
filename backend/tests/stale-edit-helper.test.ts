import { describe, it, expect, vi } from 'vitest';
import { isStaleEdit, rejectIfStale, STALE_EDIT_HEADER } from '../src/utils/staleEdit';

const req = (value?: string) => ({ header: (n: string) => (n.toLowerCase() === STALE_EDIT_HEADER ? value : undefined) }) as any;
const res = () => {
  const r: any = { status: vi.fn(() => r), json: vi.fn(() => r) };
  return r;
};
const saved = new Date('2026-12-01T10:00:00.000Z');

describe('stale-edit helper (used by PO, invoice, voucher and generic updates)', () => {
  it('no header: never stale (old behaviour)', () => {
    expect(isStaleEdit(req(), saved)).toBe(false);
  });
  it('same time as the saved record: not stale; any other time: stale', () => {
    expect(isStaleEdit(req('2026-12-01T10:00:00.000Z'), saved)).toBe(false);
    expect(isStaleEdit(req('2026-12-01T09:59:59.000Z'), saved)).toBe(true);
  });
  it('an unreadable header is ignored rather than blocking the save', () => {
    expect(isStaleEdit(req('garbage'), saved)).toBe(false);
  });
  it('rejectIfStale answers 409 STALE_EDIT naming the record, and tells the caller to stop', () => {
    const r = res();
    expect(rejectIfStale(req('2026-11-30T00:00:00.000Z'), r, 'voucher', saved)).toBe(true);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0]).toMatchObject({ code: 'STALE_EDIT' });
    expect(r.json.mock.calls[0][0].error).toContain('voucher');
    const ok = res();
    expect(rejectIfStale(req(saved.toISOString()), ok, 'voucher', saved)).toBe(false);
    expect(ok.status).not.toHaveBeenCalled();
  });
});
