import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert, Box, Button, Checkbox, CircularProgress, InputAdornment, MenuItem, TextField, Typography } from '@mui/material';
import { Search as SearchIcon } from '@mui/icons-material';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../../config/api';
import { dateLocale } from '../../i18n';
import { FLAG_OPTIONS, type PaymentFlag } from './PaymentFlagCell';
import CompactPaymentList, { type CompactRow } from './CompactPaymentList';
import PaymentDetails from './PaymentDetails';
import { AuthorizePayoutDialog, InitiatePayoutDialog, useRefreshPayouts, type PayoutTarget } from './PayoutDialogs';
import { DURATIONS, usePayoutCan, type PayoutStatus } from './payoutShared';

export interface PayoutRow {
  id: string;
  number: string;
  vendor: string | null;
  description: string | null;
  amount: number;
  requestedBy: string | null;
  requestedAt: string;
  since: string;
  pendingDays: number;
  initiatedBy: string | null;
  initiatedAt: string;
  authorizedBy: string | null;
  verifiedBy: string | null;
  verifiedAt: string | null;
  status: Exclude<PayoutStatus, 'APPROVED_UNPAID'>;
  attempts: number;
  pendingOn: { id: string; name: string }[];
  bankReference: string | null;
  returnReason: string | null;
  flag: PaymentFlag;
  overdueDays: number;
  path: string;
  /** The PO this payment belongs to, opened in Combined Records. */
  poId: string | null;
}
export interface PayoutPayload { data: PayoutRow[] }
export type PayoutScope = 'initiated' | 'returned' | 'paid';
/** Which stages each view shows; the same records the All Pending table lists, never copies. */
const inDuration = (days: number, id: string) => {
  const d = DURATIONS.find((x) => x.id === id);
  return !d || ((d.min === undefined || days >= d.min) && (d.max === undefined || days <= d.max));
};
export const SCOPE_STATUSES: Record<PayoutScope, PayoutRow['status'][]> = {
  initiated: ['AWAITING_AUTHORIZATION', 'PAYMENT_INITIATED', 'REPAYMENT_INITIATED'],
  returned: ['PAYMENT_RETURNED'],
  paid: ['PAID'],
};
export const usePayouts = (enabled = true) =>
  useQuery<PayoutPayload>({
    queryKey: ['/payouts'],
    queryFn: async () => (await api.get('/payouts')).data,
    refetchInterval: 60000,
    refetchOnWindowFocus: 'always',
    enabled,
    retry: false,
  });

interface Decision { result: '' | 'PAID' | 'RETURNED'; bankReference: string; reason: string }
interface Outcome { id: string; ok: boolean; status?: string; error?: string }

/**
 * Payments Initiated, Returned Payments and Paid Payments: the same payment records as All Pending, one stage group each.
 * The verifier enters the bank result of several payments at once; Paid is only ever set here, after the bank is checked.
 */
export default function PayoutsView({ scope }: { scope: PayoutScope }) {
  const { t } = useTranslation('pendingPage');
  const navigate = useNavigate();
  const can = usePayoutCan();
  const refreshAll = useRefreshPayouts();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [flag, setFlag] = useState('');
  const [duration, setDuration] = useState('');
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ severity: 'success' | 'error' | 'warning'; text: string } | null>(null);
  const [dialog, setDialog] = useState<{ kind: 'repay' | 'authorize'; target: PayoutTarget } | null>(null);

  const { data, isLoading, isError, refetch } = usePayouts();
  const date = (iso: string) => new Date(iso).toLocaleString(dateLocale(), { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const dash = t('dash');
  const statuses = SCOPE_STATUSES[scope];

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.data ?? []).filter(
      (r) =>
        statuses.includes(r.status) &&
        (!status || r.status === status) &&
        (!flag || r.flag === flag) &&
        inDuration(r.pendingDays, duration) &&
        (!needle || [r.number, r.vendor, r.initiatedBy, r.requestedBy, r.bankReference, r.returnReason, String(r.amount)].join(' ').toLowerCase().includes(needle)),
    );
  }, [data, q, status, flag, duration, statuses]);
  const sorted = useMemo(
    () => [...rows].sort((a, b) => (scope === 'paid' ? (b.verifiedAt ?? '').localeCompare(a.verifiedAt ?? '') : b.pendingDays - a.pendingDays || a.number.localeCompare(b.number))),
    [rows, scope],
  );

  const verifiable = (r: PayoutRow) => can.verify && (r.status === 'PAYMENT_INITIATED' || r.status === 'REPAYMENT_INITIATED');
  const pickable = sorted.filter(verifiable);
  const byId = useMemo(() => new Map((data?.data ?? []).map((r) => [r.id, r])), [data]);
  const set = (id: string, patch: Partial<Decision>) =>
    setDecisions((d) => ({ ...d, [id]: { ...(d[id] ?? { result: '', bankReference: byId.get(id)?.bankReference ?? '', reason: '' }), ...patch } }));
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const markSelected = (result: 'PAID' | 'RETURNED') => selected.forEach((id) => set(id, { result }));

  const ready = pickable.filter((r) => decisions[r.id]?.result && (decisions[r.id].result !== 'RETURNED' || decisions[r.id].reason.trim().length >= 3));
  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const items = ready.map((r) => ({
        id: r.id,
        result: decisions[r.id].result,
        ...(decisions[r.id].bankReference.trim() ? { bankReference: decisions[r.id].bankReference.trim() } : {}),
        ...(decisions[r.id].result === 'RETURNED' ? { reason: decisions[r.id].reason.trim() } : {}),
      }));
      const { results } = (await api.post<{ results: Outcome[] }>('/payouts/verify-batch', { items })).data;
      const failed = results.filter((x) => !x.ok);
      const done = new Set(results.filter((x) => x.ok).map((x) => x.id));
      setDecisions((d) => Object.fromEntries(Object.entries(d).filter(([id]) => !done.has(id))));
      setSelected((s) => new Set([...s].filter((id) => !done.has(id))));
      const name = (id: string) => byId.get(id)?.number ?? id;
      setMessage(failed.length
        ? { severity: 'warning', text: t('verifySome', { ok: done.size, failed: failed.length }) + ' ' + failed.map((f) => `${name(f.id)}: ${f.error}`).join(' · ') }
        : { severity: 'success', text: t('verifyDone', { count: done.size }) });
      refreshAll();
      await refetch();
    } catch (err) {
      setMessage({ severity: 'error', text: extractErrorMessage(err) });
    } finally {
      setSaving(false);
    }
  };

  const openPath = (r: PayoutRow) => (r.poId ? `/combined-records?type=po&id=${r.poId}` : r.path);
  const target = (r: PayoutRow): PayoutTarget => ({ id: r.id, number: r.number, vendor: r.vendor, amount: r.amount });
  const doneDialog = () => { setDialog(null); refreshAll(); void refetch(); };

  const listRows: CompactRow[] = sorted.map((r) => {
    const d = decisions[r.id] ?? { result: '', bankReference: r.bankReference ?? '', reason: '' };
    const who = r.status === 'PAID' ? t('nobody') : r.pendingOn.length ? r.pendingOn.map((p) => p.name).join(', ') : t('unassigned');
    return {
      key: r.id,
      number: r.number,
      onOpen: () => navigate(openPath(r)),
      vendor: r.vendor,
      amount: r.amount,
      pendingOn: who,
      pendingOnTitle: r.pendingOn.map((p) => p.name).join(', '),
      pendingDays: r.pendingDays,
      statusLabel: t(`statusLabel.${r.status}`),
      flag: r.flag,
      overdueDays: r.overdueDays,
      lead: can.verify ? <Checkbox size="small" checked={selected.has(r.id)} disabled={!verifiable(r)} onChange={() => toggle(r.id)} inputProps={{ 'aria-label': r.number }} /> : undefined,
      action: (
        <>
          {verifiable(r) && (
            <>
              <TextField select size="small" value={d.result} onChange={(e) => set(r.id, { result: e.target.value as Decision['result'] })} SelectProps={{ displayEmpty: true }} sx={{ minWidth: 110, flex: '1 1 110px' }} aria-label={t('verifyChoose')}>
                <MenuItem value="">{t('verifyChoose')}</MenuItem>
                <MenuItem value="PAID">{t('statusLabel.PAID')}</MenuItem>
                <MenuItem value="RETURNED">{t('statusLabel.PAYMENT_RETURNED')}</MenuItem>
              </TextField>
              {d.result === 'RETURNED' && (
                <TextField size="small" required error={d.reason.trim().length < 3} value={d.reason} placeholder={t('returnReasonPlaceholder')} onChange={(e) => set(r.id, { reason: e.target.value })} inputProps={{ maxLength: 500 }} sx={{ minWidth: 150, flex: '1 1 100%' }} />
              )}
            </>
          )}
          {can.authorize && r.status === 'AWAITING_AUTHORIZATION' && <Button size="small" variant="contained" onClick={() => setDialog({ kind: 'authorize', target: target(r) })}>{t('authorizeAction')}</Button>}
          {can.initiate && r.status === 'PAYMENT_RETURNED' && <Button size="small" variant="contained" onClick={() => setDialog({ kind: 'repay', target: target(r) })}>{t('repayAction')}</Button>}
          {!verifiable(r) && !(can.authorize && r.status === 'AWAITING_AUTHORIZATION') && !(can.initiate && r.status === 'PAYMENT_RETURNED') && (
            <Button size="small" variant="outlined" onClick={() => navigate(openPath(r))}>{t('open')}</Button>
          )}
        </>
      ),
      details: (
        <PaymentDetails
          historyFor={r.id}
          fields={[
            { label: t('module'), value: t('modules.PAYMENT') },
            { label: t('paymentStatus'), value: `${t(`statusLabel.${r.status}`)}${r.attempts > 1 ? ` · ${t('attempt', { n: r.attempts })}` : ''}` },
            { label: t('description'), value: r.description ?? dash },
            { label: t('requestedBy'), value: r.requestedBy ?? dash },
            { label: t('requestedDate'), value: date(r.requestedAt) },
            { label: t('pendingSince'), value: date(r.since) },
            { label: t('initiatedBy'), value: r.initiatedBy ?? dash },
            { label: t('initiatedAt'), value: date(r.initiatedAt) },
            { label: t('authorisedBy'), value: r.authorizedBy ?? dash },
            { label: t('verifiedBy'), value: r.verifiedBy ? `${r.verifiedBy}${r.verifiedAt ? ` · ${date(r.verifiedAt)}` : ''}` : dash },
            { label: t('returnReason'), value: r.returnReason ?? dash },
            {
              label: t('bankReference'),
              value: verifiable(r)
                ? <TextField size="small" variant="standard" value={d.bankReference} placeholder={t('bankReference')} onChange={(e) => set(r.id, { bankReference: e.target.value })} inputProps={{ maxLength: 100 }} fullWidth />
                : r.bankReference ?? dash,
            },
          ]}
        />
      ),
    };
  });

  return (
    <Box>
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: 1 }}>
        <TextField
          size="small"
          placeholder={t('searchAll')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
          sx={{ minWidth: 200, flex: '2 1 220px' }}
        />
        {statuses.length > 1 && (
          <TextField select size="small" label={t('paymentStatus')} value={status} onChange={(e) => setStatus(e.target.value)} sx={{ minWidth: 180, flex: '1 1 180px' }}>
            <MenuItem value="">{t('all')}</MenuItem>
            {statuses.map((s) => (<MenuItem key={s} value={s}>{t(`statusLabel.${s}`)}</MenuItem>))}
          </TextField>
        )}
        <TextField select size="small" label={t('pendingDuration')} value={duration} onChange={(e) => setDuration(e.target.value)} sx={{ minWidth: 190, flex: '1 1 190px' }}>
          <MenuItem value="">{t('durationAll')}</MenuItem>
          {DURATIONS.map((d) => (<MenuItem key={d.id} value={d.id}>{t(`duration.${d.id}`)}</MenuItem>))}
        </TextField>
        <TextField select size="small" label={t('paymentFlag')} value={flag} onChange={(e) => setFlag(e.target.value)} sx={{ minWidth: 170, flex: '1 1 170px' }}>
          <MenuItem value="">{t('all')}</MenuItem>
          {FLAG_OPTIONS.map((f) => (<MenuItem key={f} value={f}>{t(`flagOption.${f}`)}</MenuItem>))}
        </TextField>
      </Box>
      {can.verify && pickable.length > 0 && (
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: 1 }}>
          <Button size="small" variant="outlined" disabled={selected.size === 0} onClick={() => markSelected('PAID')}>{t('markSelectedPaid')}</Button>
          <Button size="small" variant="outlined" color="warning" disabled={selected.size === 0} onClick={() => markSelected('RETURNED')}>{t('markSelectedReturned')}</Button>
          <Button size="small" variant="contained" disabled={saving || ready.length === 0} onClick={save}>
            {saving ? <CircularProgress size={18} color="inherit" /> : t('saveVerified', { count: ready.length })}
          </Button>
          <Typography variant="body2" color="text.secondary" sx={{ flex: '1 1 240px' }}>{t('verifyHint')}</Typography>
        </Box>
      )}
      {message && <Alert severity={message.severity} onClose={() => setMessage(null)} sx={{ mb: 1 }}>{message.text}</Alert>}

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>
      ) : isError ? (
        <Alert severity="error">{t('loadError')}</Alert>
      ) : (
        <CompactPaymentList
          rows={listRows}
          empty={t(`noPayouts.${scope}`)}
          hasLead={can.verify && scope === 'initiated'}
          leadHeader={
            <Checkbox
              size="small"
              checked={pickable.length > 0 && pickable.every((r) => selected.has(r.id))}
              indeterminate={pickable.some((r) => selected.has(r.id)) && !pickable.every((r) => selected.has(r.id))}
              disabled={pickable.length === 0}
              onChange={(e) => setSelected((s) => { const n = new Set(s); pickable.forEach((r) => (e.target.checked ? n.add(r.id) : n.delete(r.id))); return n; })}
              inputProps={{ 'aria-label': t('selectAll') }}
            />
          }
        />
      )}

      {dialog?.kind === 'repay' && <InitiatePayoutDialog repay target={dialog.target} onClose={() => setDialog(null)} onDone={doneDialog} />}
      {dialog?.kind === 'authorize' && <AuthorizePayoutDialog target={dialog.target} onClose={() => setDialog(null)} onDone={doneDialog} />}
    </Box>
  );
}
