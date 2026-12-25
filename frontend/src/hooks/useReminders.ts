import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../config/api';

/** What All Pending lists: requests (MPR) and POs to approve, approved payments to pay. */
export type ReminderModule = 'MPR' | 'PO' | 'PAYMENT';

export interface ReminderSummary {
  module: string;
  id: string;
  count: number;
  lastSentAt: string;
  lastSentBy: string;
  recipients: string[];
  status: 'ACKNOWLEDGED' | 'DISMISSED' | 'DELIVERED' | 'SENT' | 'QUEUED';
  nextAllowedAt: string;
}

export const REMINDER_SUMMARY_KEY = ['/reminders/summary'];

/** Last-reminder facts for every reminded record, shared by all buttons on screen (one request). */
export function useReminderSummary(enabled = true) {
  return useQuery<{ cooldownMinutes: number; items: ReminderSummary[] }>({
    queryKey: REMINDER_SUMMARY_KEY,
    queryFn: async () => (await api.get('/reminders/summary')).data,
    enabled,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export interface SendReminderResult {
  sent: { recipientId: string; recipientName: string; reminderId: string }[];
  nextAllowedAt: string;
  delivered: { live: number; push: boolean };
}

export function useSendReminder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { module: ReminderModule; id: string }) =>
      (await api.post<SendReminderResult>('/reminders', v)).data,
    onSettled: () => qc.invalidateQueries({ queryKey: REMINDER_SUMMARY_KEY }),
  });
}
