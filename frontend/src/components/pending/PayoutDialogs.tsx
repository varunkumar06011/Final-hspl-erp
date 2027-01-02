import { useState } from 'react';
import { Alert, Box, Button, Checkbox, CircularProgress, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem, TextField, Typography } from '@mui/material';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PaymentMode } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../../config/api';
import { enumLabel, formatCurrency } from '../../utils/enumOptions';
import ResponsiveDialog from '../ResponsiveDialog';

export interface PayoutTarget {
  id: string;
  number: string;
  vendor: string | null;
  amount: number | null;
}

/** Everything that shows payments is refreshed after a payout step. */
export function useRefreshPayouts() {
  const qc = useQueryClient();
  return () => {
    for (const key of ['/pending', '/payouts', '/payments', '/dashboard', '/bank-accounts', '/cash-accounts', '/vouchers', '/my-work']) {
      void qc.invalidateQueries({ queryKey: [key], exact: false });
    }
    void qc.invalidateQueries({ queryKey: ['/pending/table'], exact: false });
  };
}

/** Start the bank payout (Initiate), or start it again after the bank returned it (Repay). */
export function InitiatePayoutDialog({ target, repay, onClose, onDone }: { target: PayoutTarget; repay?: boolean; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation('pendingPage');
  const [mode, setMode] = useState<string>(PaymentMode.BANK_TRANSFER);
  const [accountId, setAccountId] = useState('');
  const [reference, setReference] = useState('');
  const [notDebited, setNotDebited] = useState(false);
  const [changeDetails, setChangeDetails] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isCash = mode === PaymentMode.CASH;
  const needsAccount = !repay || changeDetails;
  const { data } = useQuery({
    queryKey: [isCash ? '/cash-accounts' : '/bank-accounts', 'picker'],
    enabled: needsAccount,
    queryFn: async () => (await api.get(isCash ? '/cash-accounts' : '/bank-accounts', { params: { pageSize: 100 } })).data,
  });
  const accounts: { id: string; accountName?: string; name?: string; currentBalance?: number }[] = data?.data ?? [];
  const valid = repay ? notDebited && (!changeDetails || !!accountId) : !!accountId;

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const account = isCash ? { cashAccountId: accountId } : { bankAccountId: accountId };
      if (repay) {
        await api.post(`/payouts/${target.id}/repay`, {
          originalNotDebited: true,
          ...(changeDetails ? { mode, ...account, ...(reference.trim() ? { reference: reference.trim() } : {}) } : {}),
        });
      } else {
        await api.post(`/payouts/${target.id}/initiate`, { amount: target.amount, mode, ...account, ...(reference.trim() ? { reference: reference.trim() } : {}) });
      }
      onDone();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ResponsiveDialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t(repay ? 'repayTitle' : 'initiateTitle', { number: target.number })}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'grid', gap: 2, pt: 1 }}>
          <Typography variant="body2" color="text.secondary">
            {target.vendor ?? ''} · <b>{target.amount == null ? '' : formatCurrency(target.amount)}</b>
          </Typography>
          <Alert severity="info">{t(repay ? 'repayHint' : 'initiateHint')}</Alert>
          {repay && (
            <>
              <FormControlLabel
                control={<Checkbox checked={notDebited} onChange={(e) => setNotDebited(e.target.checked)} />}
                label={t('originalNotDebited')}
              />
              <FormControlLabel control={<Checkbox checked={changeDetails} onChange={(e) => setChangeDetails(e.target.checked)} />} label={t('changeDetails')} />
            </>
          )}
          {needsAccount && (
            <>
              <TextField select size="small" label={t('payMode')} value={mode} onChange={(e) => { setMode(e.target.value); setAccountId(''); }}>
                {Object.values(PaymentMode).map((m) => <MenuItem key={m} value={m}>{enumLabel(m)}</MenuItem>)}
              </TextField>
              <TextField select size="small" label={t('payFrom')} value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.map((a) => (
                  <MenuItem key={a.id} value={a.id}>{a.accountName ?? a.name} ({formatCurrency(a.currentBalance ?? 0)})</MenuItem>
                ))}
              </TextField>
              <TextField size="small" label={t('payReference')} value={reference} onChange={(e) => setReference(e.target.value)} />
            </>
          )}
          {error && <Alert severity="error">{error}</Alert>}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant="contained" disabled={!valid || busy} onClick={submit}>
          {busy ? <CircularProgress size={20} /> : t(repay ? 'repayAction' : 'initiateAction')}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}

/** The OTP is completed at the bank; here the authoriser only confirms that the payment was submitted. */
export function AuthorizePayoutDialog({ target, onClose, onDone }: { target: PayoutTarget; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation('pendingPage');
  const [bankReference, setBankReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      await api.post(`/payouts/${target.id}/authorize`, bankReference.trim() ? { bankReference: bankReference.trim() } : {});
      onDone();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ResponsiveDialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t('authorizeTitle', { number: target.number })}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'grid', gap: 2, pt: 1 }}>
          <Typography variant="body2" color="text.secondary">
            {target.vendor ?? ''} · <b>{target.amount == null ? '' : formatCurrency(target.amount)}</b>
          </Typography>
          <Alert severity="warning">{t('authorizeHint')}</Alert>
          <TextField size="small" label={t('bankReference')} value={bankReference} onChange={(e) => setBankReference(e.target.value)} helperText={t('bankReferenceHint')} />
          {error && <Alert severity="error">{error}</Alert>}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant="contained" disabled={busy} onClick={submit}>{busy ? <CircularProgress size={20} /> : t('authorizeAction')}</Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}

interface HistoryEvent { id: string; type: string; attempt: number; by: string | null; at: string; bankReference: string | null; reason: string | null }

/** Every step of every attempt, oldest first. */
export function PaymentHistoryList({ id }: { id: string }) {
  const { t } = useTranslation('pendingPage');
  const { data, isLoading, isError } = useQuery<{ data: HistoryEvent[] }>({
    queryKey: ['/payouts', id, 'history'],
    queryFn: async () => (await api.get(`/payouts/${id}/history`)).data,
  });
  if (isLoading) return <CircularProgress size={20} />;
  if (isError) return <Alert severity="error">{t('loadError')}</Alert>;
  if ((data?.data.length ?? 0) === 0) return <Typography variant="body2" color="text.secondary">{t('historyEmpty')}</Typography>;
  return (
    <Box component="ol" sx={{ m: 0, pl: 2.5, display: 'grid', gap: 0.75 }}>
      {data!.data.map((e) => (
        <li key={e.id}>
          <Typography variant="body2">
            <b>{t(`event.${e.type}`)}</b> · {t('attempt', { n: e.attempt })} · {e.by ?? '—'} · {new Date(e.at).toLocaleString()}
          </Typography>
          {e.bankReference && <Typography variant="caption" color="text.secondary" display="block">{t('bankReference')}: {e.bankReference}</Typography>}
          {e.reason && <Typography variant="caption" color="error" display="block">{t('returnReason')}: {e.reason}</Typography>}
        </li>
      ))}
    </Box>
  );
}

export function PayoutHistoryDialog({ target, onClose }: { target: PayoutTarget; onClose: () => void }) {
  const { t } = useTranslation('pendingPage');
  return (
    <ResponsiveDialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t('historyTitle', { number: target.number })}</DialogTitle>
      <DialogContent><PaymentHistoryList id={target.id} /></DialogContent>
      <DialogActions><Button onClick={onClose}>{t('close')}</Button></DialogActions>
    </ResponsiveDialog>
  );
}
