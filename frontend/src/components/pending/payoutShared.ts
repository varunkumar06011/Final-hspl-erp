import { Permission, hasPermission, type UserRole } from '@hospital-erp/shared';
import { useAuthStore } from '../../stores/authStore';

export type PayoutStatus = 'APPROVED_UNPAID' | 'AWAITING_AUTHORIZATION' | 'PAYMENT_INITIATED' | 'PAID' | 'PAYMENT_RETURNED' | 'REPAYMENT_INITIATED';

/** What the signed-in user may do in the payout flow (the server checks again on every call). */
export function usePayoutCan() {
  const user = useAuthStore((s) => s.user);
  const can = (p: Permission) => !!user && hasPermission(user.role as UserRole, p, user.extraPermissions);
  return { initiate: can(Permission.INITIATE_PAYOUT), authorize: can(Permission.AUTHORIZE_PAYOUT), verify: can(Permission.VERIFY_PAYOUT), userId: user?.id ?? null };
}
