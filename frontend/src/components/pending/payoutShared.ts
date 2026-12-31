import { Permission, hasPermission, type UserRole } from '@hospital-erp/shared';
import { useAuthStore } from '../../stores/authStore';

export type PayoutStatus = 'APPROVED_UNPAID' | 'AWAITING_AUTHORIZATION' | 'PAYMENT_INITIATED' | 'PAID' | 'PAYMENT_RETURNED' | 'REPAYMENT_INITIATED';

/** What the signed-in user may do in the payout flow (the server checks again on every call). */
export function usePayoutCan() {
  const user = useAuthStore((s) => s.user);
  const can = (p: Permission) => !!user && hasPermission(user.role as UserRole, p, user.extraPermissions);
  return { initiate: can(Permission.INITIATE_PAYOUT), authorize: can(Permission.AUTHORIZE_PAYOUT), verify: can(Permission.VERIFY_PAYOUT), userId: user?.id ?? null };
}

/** Pending Duration, counted from the original pending date, in whole days (both ends included). */
export const DURATIONS: { id: string; min?: number; max?: number }[] = [
  { id: 'w1', max: 6 },
  { id: 'w1_2', min: 7, max: 13 },
  { id: 'w2_3', min: 14, max: 20 },
  { id: 'w3_4', min: 21, max: 27 },
  { id: 'w4_m1', min: 28, max: 30 },
  { id: 'm1_2', min: 31, max: 60 },
  { id: 'm2_3', min: 61, max: 90 },
  { id: 'm3p', min: 91 },
];
