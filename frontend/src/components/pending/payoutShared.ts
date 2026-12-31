import { Permission, hasPermission, type UserRole } from '@hospital-erp/shared';
import { useAuthStore } from '../../stores/authStore';

export type PayoutStatus = 'APPROVED_UNPAID' | 'AWAITING_AUTHORIZATION' | 'PAYMENT_INITIATED' | 'PAID' | 'PAYMENT_RETURNED' | 'REPAYMENT_INITIATED';

/** What the signed-in user may do in the payout flow (the server checks again on every call). */
export function usePayoutCan() {
  const user = useAuthStore((s) => s.user);
  const can = (p: Permission) => !!user && hasPermission(user.role as UserRole, p, user.extraPermissions);
  return { initiate: can(Permission.INITIATE_PAYOUT), authorize: can(Permission.AUTHORIZE_PAYOUT), verify: can(Permission.VERIFY_PAYOUT), userId: user?.id ?? null };
}

/** Pending Duration: pending for at least this many whole days, counted from the original pending date. */
export const DURATIONS: { id: string; min?: number; max?: number }[] = [
  // Pending for 7 days or less: the default view of All Pending PO.
  { id: 'last1w', max: 7 },
  { id: 'd7', min: 7 },
  { id: 'd14', min: 14 },
  { id: 'd21', min: 21 },
  { id: 'd28', min: 28 },
  { id: 'm1', min: 30 },
  { id: 'm2', min: 60 },
  { id: 'm3', min: 90 },
  { id: 'm3p', min: 91 },
];
