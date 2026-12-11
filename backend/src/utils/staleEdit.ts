import type { Request, Response } from 'express';

/**
 * Stale-edit guard (opt-in, backward compatible).
 *
 * A screen that opened a record remembers its `updatedAt` and sends it back as the
 * `x-expected-updated-at` header when saving. If the record was saved by anyone since
 * (an edit, an approval, a payment), the save is refused with 409 `STALE_EDIT` instead of
 * silently overwriting their work. Requests without the header behave exactly as before.
 */
export const STALE_EDIT_HEADER = 'x-expected-updated-at';

export function isStaleEdit(req: Pick<Request, 'header'>, savedAt: Date | string | null | undefined): boolean {
  const expected = req.header(STALE_EDIT_HEADER);
  if (!expected || !savedAt) return false;
  const expectedMs = new Date(expected).getTime();
  if (Number.isNaN(expectedMs)) return false;
  return expectedMs !== new Date(savedAt).getTime();
}

/** Sends the 409 and returns true when the save must stop. `label` reads naturally in "This <label> was changed...". */
export function rejectIfStale(
  req: Pick<Request, 'header'>,
  res: Response,
  label: string,
  savedAt: Date | string | null | undefined,
): boolean {
  if (!isStaleEdit(req, savedAt)) return false;
  res.status(409).json({
    error: `This ${label} was changed by someone else since you opened it. Reload to see the latest, then edit again.`,
    code: 'STALE_EDIT',
  });
  return true;
}
