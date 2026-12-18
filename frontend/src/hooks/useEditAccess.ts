import { useQuery } from '@tanstack/react-query';
import { needsEditAccess, type EditAccessEntityType } from '@hospital-erp/shared';
import api from '../config/api';
import { useAuthStore } from '../stores/authStore';

export interface EditAccessRow {
  id: string;
  entityType: EditAccessEntityType;
  entityId: string;
  entityNumber: string;
  reason: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  decisionNote: string | null;
  expiresAt: string | null;
  decidedAt: string | null;
}

export type EditAccessState =
  | { kind: 'FREE' } // not a Supervisor, or nothing to ask for
  | { kind: 'NONE' } // must ask
  | { kind: 'PENDING'; row: EditAccessRow }
  | { kind: 'GRANTED'; row: EditAccessRow }
  | { kind: 'REJECTED'; row: EditAccessRow };

/**
 * Edit access of the signed-in Supervisor / Site Supervisor: their waiting requests, live grants and
 * recent refusals, one row per record. Everyone else never loads it (`must` is false).
 */
export function useEditAccess() {
  const user = useAuthStore((s) => s.user);
  const must = !!user && needsEditAccess(user.role, user.extraPermissions);
  const { data } = useQuery({
    queryKey: ['/edit-access/mine'],
    queryFn: async () => (await api.get('/edit-access/mine')).data as { data: EditAccessRow[] },
    enabled: must,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });

  /** `locked`: the record is already head-approved, so a Supervisor has to ask. */
  function stateFor(type: EditAccessEntityType, id: string, locked: boolean): EditAccessState {
    if (!must || !locked) return { kind: 'FREE' };
    const row = data?.data.find((r) => r.entityType === type && r.entityId === id);
    if (!row) return { kind: 'NONE' };
    if (row.status === 'PENDING') return { kind: 'PENDING', row };
    if (row.status === 'APPROVED') return { kind: 'GRANTED', row };
    if (row.status === 'REJECTED') return { kind: 'REJECTED', row };
    return { kind: 'NONE' };
  }
  return { must, stateFor };
}

/** Same rule as the server (`isPoLocked`): a PO is locked once approved, or once its first (head) step is. */
export function isPoLockedForEdit(row: { status: string; approvalWorkflow?: { steps: { status: string }[] } | null }): boolean {
  if (['APPROVED', 'PARTIALLY_DELIVERED', 'DELIVERED'].includes(row.status)) return true;
  return row.status === 'PENDING_APPROVAL' && !!row.approvalWorkflow?.steps.some((s) => s.status === 'APPROVED');
}
