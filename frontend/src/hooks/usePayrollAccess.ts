import { useQuery } from '@tanstack/react-query';
import { PAYROLL_PROJECT_CODE, canViewPayroll } from '@hospital-erp/shared';
import api from '../config/api';
import { useAuthStore } from '../stores/authStore';

/** Payroll: Admins and the Accountant, while in the hospital project. */
export function usePayrollAccess(): { allowed: boolean; loading: boolean } {
  const user = useAuthStore((s) => s.user);
  const role = !!user && canViewPayroll(user.role, user.extraPermissions);
  const { data, isLoading } = useQuery({
    queryKey: ['/projects'],
    queryFn: async () => (await api.get('/projects')).data,
    staleTime: 5 * 60_000,
    enabled: role,
  });
  const projects: { id: string; code: string }[] = data?.data ?? [];
  const inProject = projects.some((p) => p.id === user?.projectId && p.code === PAYROLL_PROJECT_CODE);
  return { allowed: role && inProject, loading: role && isLoading };
}
