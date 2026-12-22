import { useMemo, useState } from 'react';
import axios from 'axios';
import {
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from '@mui/material';
import { NotificationsActive as BellIcon, History as HistoryIcon } from '@mui/icons-material';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import { useToast } from './ToastProvider';
import { useReminderSummary, useSendReminder, type ReminderKind, type ReminderSummary } from '../hooks/useReminders';

interface Props {
  /** Module of the pending record: MPR, SITE_BILL, QUOTATION, PO, INVOICE, PAYMENT, VOUCHER, BUDGET_REVISION, VENDOR_BANK. */
  module: string;
  id: string;
  /** APPROVAL for something waiting for approval, PAYMENT for an approved amount waiting to be paid. */
  kind: ReminderKind;
  /** Show the label next to the bell (used where there is room). */
  label?: boolean;
}

const time = (iso: string) => new Date(iso).toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * "Send reminder" bell for a record that is waiting for someone. The server finds the person
 * responsible and refuses once nothing is pending; the button only has to be placed where the
 * record is listed as pending. A reminder never changes the record.
 */
export default function ReminderButton({ module, id, kind, label }: Props) {
  const { t } = useTranslation('reminders');
  const toast = useToast();
  const send = useSendReminder();
  const { data } = useReminderSummary();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [busyUntil, setBusyUntil] = useState(0);

  const info: ReminderSummary | undefined = useMemo(
    () => data?.items.find((i) => i.module === module && i.id === id),
    [data, module, id],
  );
  const cooling = !!info && Date.parse(info.nextAllowedAt) > Date.now();

  const click = (e: React.MouseEvent) => {
    // The bell sits inside clickable rows: it must not open the record.
    e.stopPropagation();
    // Repeated clicks while a request runs (or just ran) do nothing.
    if (send.isPending || Date.now() < busyUntil) return;
    setBusyUntil(Date.now() + 2000);
    send.mutate(
      { module, id, kind },
      {
        onSuccess: (r) => {
          const names = r.sent.map((s) => s.recipientName).join(', ');
          toast.success(t('sent', { names }));
        },
        onError: (err) => {
          if (axios.isAxiosError(err) && err.response?.data?.code === 'COOLDOWN' && err.response.data.nextAllowedAt) {
            toast.warning(t('cooldown', { time: time(err.response.data.nextAllowedAt) }));
          } else {
            toast.error(extractErrorMessage(err));
          }
        },
      },
    );
  };

  const tip = (
    <Box sx={{ fontSize: 12 }}>
      <div>{t('send')}</div>
      {info && (
        <>
          <div>{t('lastBy', { name: info.lastSentBy, time: time(info.lastSentAt) })}</div>
          <div>{t('to', { names: info.recipients.join(', ') || '—' })}</div>
          <div>{t('count', { n: info.count })} · {t(`status.${info.status}`)}</div>
          {cooling && <div>{t('nextAt', { time: time(info.nextAllowedAt) })}</div>}
        </>
      )}
    </Box>
  );

  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25 }} onClick={(e) => e.stopPropagation()}>
      <Tooltip title={tip} arrow>
        <span>
          {label ? (
            <Button size="small" variant="outlined" color={cooling ? 'inherit' : 'warning'} onClick={click} startIcon={send.isPending ? <CircularProgress size={14} /> : <BellIcon fontSize="small" />} aria-label={t('send')}>
              {t('sendShort')}{info ? ` (${info.count})` : ''}
            </Button>
          ) : (
            <IconButton size="small" color={cooling ? 'default' : 'warning'} onClick={click} aria-label={t('send')} data-testid="send-reminder">
              {send.isPending ? <CircularProgress size={18} /> : <BellIcon fontSize="small" />}
            </IconButton>
          )}
        </span>
      </Tooltip>
      {info && (
        <Tooltip title={t('history')}>
          <IconButton size="small" onClick={(e) => { e.stopPropagation(); setHistoryOpen(true); }} aria-label={t('history')}>
            <HistoryIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      )}
      {historyOpen && <ReminderHistoryDialog module={module} id={id} onClose={() => setHistoryOpen(false)} />}
    </Box>
  );
}

interface HistoryRow {
  id: string;
  sentAt: string;
  sender: string;
  recipient: string;
  status: ReminderSummary['status'];
  acknowledgedAt: string | null;
}

function ReminderHistoryDialog({ module, id, onClose }: { module: string; id: string; onClose: () => void }) {
  const { t } = useTranslation('reminders');
  const { data, isLoading } = useQuery<{ data: HistoryRow[] }>({
    queryKey: ['/reminders/history', module, id],
    queryFn: async () => (await api.get('/reminders/history', { params: { module, id } })).data,
  });
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth onClick={(e) => e.stopPropagation()}>
      <DialogTitle>{t('history')}</DialogTitle>
      <DialogContent>
        {isLoading ? (
          <Box sx={{ textAlign: 'center', py: 3 }}><CircularProgress size={24} /></Box>
        ) : (data?.data ?? []).length === 0 ? (
          <Typography color="text.secondary">{t('noHistory')}</Typography>
        ) : (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>{t('when')}</TableCell>
                <TableCell>{t('from')}</TableCell>
                <TableCell>{t('toCol')}</TableCell>
                <TableCell>{t('statusCol')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {data!.data.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>{time(r.sentAt)}</TableCell>
                  <TableCell>{r.sender}</TableCell>
                  <TableCell>{r.recipient}</TableCell>
                  <TableCell>{t(`status.${r.status}`)}{r.acknowledgedAt ? ` · ${time(r.acknowledgedAt)}` : ''}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>{t('close')}</Button></DialogActions>
    </Dialog>
  );
}
