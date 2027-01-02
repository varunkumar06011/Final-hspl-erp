const DAY_MS = 86_400_000;

export type PaymentFlag = 'GREEN' | 'YELLOW' | 'ORANGE' | 'RED' | 'NONE';
export const PAYMENT_FLAGS: readonly PaymentFlag[] = ['GREEN', 'YELLOW', 'ORANGE', 'RED', 'NONE'];

/**
 * A payment is due one day after it became payable (its last approval). Overdue days count from that due date, so a returned
 * payment keeps ageing until it is verified Paid. Only a verified Paid payment is green; Payment Initiated is still unpaid.
 */
export function paymentFlag(since: string, paid: boolean, now = Date.now()): { flag: PaymentFlag; overdueDays: number } {
  if (paid) return { flag: 'GREEN', overdueDays: 0 };
  const overdueDays = Math.max(0, Math.floor((now - new Date(since).getTime()) / DAY_MS) - 1);
  return { flag: overdueDays >= 3 ? 'RED' : overdueDays === 2 ? 'ORANGE' : overdueDays === 1 ? 'YELLOW' : 'NONE', overdueDays };
}
