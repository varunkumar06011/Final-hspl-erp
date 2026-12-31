import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import PaymentFlagCell, { FLAG_OPTIONS, type PaymentFlag } from './PaymentFlagCell';
import {
  Alert, Box, Button, Checkbox, CircularProgress, InputAdornment, Link, MenuItem, Paper, Table, TableBody, TableCell, TableContainer,
  TableHead, TablePagination, TableRow, TextField, Typography,
} from '@mui/material';
import { Search as SearchIcon } from '@mui/icons-material';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../../config/api';
import { dateLocale } from '../../i18n';
import { formatCurrency } from '../../utils/enumOptions';
import { AuthorizePayoutDialog, InitiatePayoutDialog, PayoutHistoryDialog, useRefreshPayouts, type PayoutTarget } from './PayoutDialogs';
import { usePayoutCan, type PayoutStatus } from './payoutShared';

interface PayoutRow {
  id: string;
  number: string;
  vendor: string | null;
  amount: number;
  initiatedBy: string | null;
  initiatedAt: string;
  status: Exclude<PayoutStatus, 'APPROVED_UNPAID'>;
  attempts: number;
  pendingOn: { id: string; name: string }[];
  bankReference: string | null;
  returnReason: string | null;
  flag: PaymentFlag;
  overdueDays: number;
  path: string;
}
interface Payload { data: PayoutRow[] }
interface Decision { result: '' | 'PAID' | 'RETURNED'; bankReference: string; reason: string }
interface Outcome { id: string; ok: boolean; status?: string; error?: string }

const STATUSES: PayoutRow['status'][] = ['AWAITING_AUTHORIZATION', 'PAYMENT_INITIATED', 'PAID', 'PAYMENT_RETURNED', 'REPAYMENT_INITIATED'];
const COLS: { id: string; w: number; right?: boolean }[] = [
  { id: 'sno', w: 56 }, { id: 'reference', w: 150 }, { id: 'vendor', w: 170 }, { id: 'paymentAmount', w: 120, right: true }, { id: 'initiatedBy', w: 140 },
  { id: 'initiatedAt', w: 150 }, { id: 'paymentStatus', w: 170 }, { id: 'paymentFlag', w: 125 }, { id: 'pendingOn', w: 150 }, { id: 'bankReference', w: 190 }, { id: 'returnReason', w: 230 }, { id: 'action', w: 330 },
];
const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;

/**
 * Payments Initiated: every payment handed to the bank, who has to act next, and (for the verifier) the
 * bank result of several payments entered at once. Paid is only ever set here, after the bank is checked.
 */
export default function PayoutsView() {
  const { t } = useTranslation('pendingPage');
  const navigate = useNavigate();
  const can = usePayoutCan();
  const refreshAll = useRefreshPayouts();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [flag, setFlag] = useState('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ severity: 'success' | 'error' | 'warning'; text: string } | null>(null);
  const [dialog, setDialog] = useState<{ kind: 'repay' | 'authorize' | 'history'; target: PayoutTarget } | null>(null);

  const { data, isLoading, isError, refetch } = useQuery<Payload>({
    queryKey: ['/payouts'],
    queryFn: async () => (await api.get('/payouts')).data,
    refetchInterval: 60000,
    refetchOnWindowFocus: 'always',
  });

  const date = (iso: string) => new Date(iso).toLocaleString(dateLocale(), { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const dash = t('dash');
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.data ?? []).filter(
      (r) => (!status || r.status === status) && (!flag || r.flag === flag) && (!needle || [r.number, r.vendor, r.initiatedBy, r.bankReference, r.returnReason, String(r.amount)].join(' ').toLowerCase().includes(needle)),
    );
  }, [data, q, status, flag]);
  const pageRows = rows.slice(page * pageSize, page * pageSize + pageSize);
  const verifiable = (r: PayoutRow) => can.verify && r.status === 'PAYMENT_INITIATED';
  const pickable = rows.filter(verifiable);

  const byId = useMemo(() => new Map((data?.data ?? []).map((r) => [r.id, r])), [data]);
  const set = (id: string, patch: Partial<Decision>) =>
    setDecisions((d) => ({ ...d, [id]: { ...(d[id] ?? { result: '', bankReference: byId.get(id)?.bankReference ?? '', reason: '' }), ...patch } }));
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allOnPage = pageRows.filter(verifiable);
  const markSelected = (result: 'PAID' | 'RETURNED') => selected.forEach((id) => set(id, { result }));

  const ready = rows.filter((r) => verifiable(r) && decisions[r.id]?.result && (decisions[r.id].result !== 'RETURNED' || decisions[r.id].reason.trim().length >= 3));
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
      const name = (id: string) => rows.find((r) => r.id === id)?.number ?? id;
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

  const target = (r: PayoutRow): PayoutTarget => ({ id: r.id, number: r.number, vendor: r.vendor, amount: r.amount });
  const closeDialog = () => setDialog(null);
  const doneDialog = () => { setDialog(null); refreshAll(); void refetch(); };

  return (
    <Box>
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: 1 }}>
        <TextField
          size="small"
          placeholder={t('searchAll')}
          value={q}
          onChange={(e) => { setQ(e.target.value); setPage(0); }}
          InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
          sx={{ minWidth: 200, flex: '2 1 220px' }}
        />
        <TextField select size="small" label={t('paymentStatus')} value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }} sx={{ minWidth: 200 }}>
          <MenuItem value="">{t('all')}</MenuItem>
          {STATUSES.map((s) => (<MenuItem key={s} value={s}>{t(`statusLabel.${s}`)}</MenuItem>))}
        </TextField>
        <TextField select size="small" label={t('paymentFlag')} value={flag} onChange={(e) => { setFlag(e.target.value); setPage(0); }} sx={{ minWidth: 170 }}>
          <MenuItem value="">{t('all')}</MenuItem>
          {FLAG_OPTIONS.map((f) => (<MenuItem key={f} value={f}>{t(`flagOption.${f}`)}</MenuItem>))}
        </TextField>
        {can.verify && (
          <>
            <Button size="small" variant="outlined" disabled={selected.size === 0} onClick={() => markSelected('PAID')}>{t('markSelectedPaid')}</Button>
            <Button size="small" variant="outlined" color="warning" disabled={selected.size === 0} onClick={() => markSelected('RETURNED')}>{t('markSelectedReturned')}</Button>
            <Button size="small" variant="contained" disabled={ready.length === 0 || saving} onClick={save}>
              {saving ? <CircularProgress size={18} /> : t('saveVerified', { count: ready.length })}
            </Button>
          </>
        )}
      </Box>
      {can.verify && pickable.length > 0 && <Typography variant="body2" color="text.secondary" sx={{ mb: 0.75 }}>{t('verifyHint')}</Typography>}
      {message && <Alert severity={message.severity} onClose={() => setMessage(null)} sx={{ mb: 1 }}>{message.text}</Alert>}

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>
      ) : isError ? (
        <Alert severity="error">{t('loadError')}</Alert>
      ) : (
        <Paper variant="outlined">
          <TableContainer sx={{ maxHeight: 'calc(100vh - 360px)', minHeight: 160, overflow: 'auto', WebkitOverflowScrolling: 'touch' }}>
            <Table size="small" stickyHeader sx={{ tableLayout: 'fixed', width: COLS.reduce((s, c) => s + c.w, 0) + (can.verify ? 44 : 0) }}>
              <colgroup>
                {can.verify && <col style={{ width: 44 }} />}
                {COLS.map((c) => (<col key={c.id} style={{ width: c.w }} />))}
              </colgroup>
              <TableHead>
                <TableRow>
                  {can.verify && (
                    <TableCell padding="checkbox" sx={{ position: 'sticky', top: 0, textOverflow: 'clip' }}>
                      <Checkbox
                        size="small"
                        checked={allOnPage.length > 0 && allOnPage.every((r) => selected.has(r.id))}
                        indeterminate={allOnPage.some((r) => selected.has(r.id)) && !allOnPage.every((r) => selected.has(r.id))}
                        disabled={allOnPage.length === 0}
                        onChange={(e) => setSelected((s) => { const n = new Set(s); allOnPage.forEach((r) => (e.target.checked ? n.add(r.id) : n.delete(r.id))); return n; })}
                        inputProps={{ 'aria-label': t('selectAll') }}
                      />
                    </TableCell>
                  )}
                  {COLS.map((c) => (
                    <TableCell key={c.id} align={c.right ? 'right' : 'left'} sx={{ position: 'sticky', top: 0, whiteSpace: 'nowrap', fontWeight: 700, py: 0.75, pr: 2 }}>{t(c.id)}</TableCell>
                  ))}
                </TableRow>
              </TableHead>
              <TableBody sx={{ '& td': { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }}>
                {rows.length === 0 ? (
                  <TableRow><TableCell colSpan={COLS.length + 1} align="center" sx={{ py: 5 }}><Typography color="text.secondary">{t('noPayouts')}</Typography></TableCell></TableRow>
                ) : pageRows.map((r, i) => {
                  const d = decisions[r.id] ?? { result: '', bankReference: r.bankReference ?? '', reason: '' };
                  return (
                    <TableRow key={r.id} hover>
                      {can.verify && (
                        <TableCell padding="checkbox" sx={{ textOverflow: 'clip' }}>
                          <Checkbox size="small" checked={selected.has(r.id)} disabled={!verifiable(r)} onChange={() => toggle(r.id)} inputProps={{ 'aria-label': r.number }} />
                        </TableCell>
                      )}
                      <TableCell>{page * pageSize + i + 1}</TableCell>
                      <TableCell sx={ellipsis}><Link component="button" type="button" underline="hover" onClick={() => navigate(r.path)} sx={{ fontWeight: 700 }}>{r.number}</Link></TableCell>
                      <TableCell title={r.vendor ?? ''} sx={ellipsis}>{r.vendor ?? dash}</TableCell>
                      <TableCell align="right">{formatCurrency(r.amount)}</TableCell>
                      <TableCell sx={ellipsis}>{r.initiatedBy ?? dash}</TableCell>
                      <TableCell>{date(r.initiatedAt)}</TableCell>
                      <TableCell>{t(`statusLabel.${r.status}`)}{r.attempts > 1 ? ` · ${t('attempt', { n: r.attempts })}` : ''}</TableCell>
                      <TableCell><PaymentFlagCell flag={r.flag} overdueDays={r.overdueDays} /></TableCell>
                      <TableCell sx={{ ...ellipsis, fontWeight: 600 }} title={r.pendingOn.map((p) => p.name).join(', ')}>
                        {r.status === 'PAID' ? t('nobody') : r.pendingOn.length ? r.pendingOn.map((p) => p.name).join(', ') : t('unassigned')}
                      </TableCell>
                      <TableCell>
                        {verifiable(r)
                          ? <TextField size="small" variant="standard" value={d.bankReference} placeholder={t('bankReference')} onChange={(e) => set(r.id, { bankReference: e.target.value })} inputProps={{ maxLength: 100 }} fullWidth />
                          : r.bankReference ?? dash}
                      </TableCell>
                      <TableCell title={r.returnReason ?? ''} sx={ellipsis}>
                        {verifiable(r) && d.result === 'RETURNED'
                          ? <TextField size="small" variant="standard" required error={d.reason.trim().length < 3} value={d.reason} placeholder={t('returnReasonPlaceholder')} onChange={(e) => set(r.id, { reason: e.target.value })} inputProps={{ maxLength: 500 }} fullWidth />
                          : r.returnReason ?? dash}
                      </TableCell>
                      <TableCell>
                        <Box sx={{ display: 'flex', gap: 0.75, alignItems: 'center' }}>
                          {verifiable(r) && (
                            <TextField select size="small" value={d.result} onChange={(e) => set(r.id, { result: e.target.value as Decision['result'] })} SelectProps={{ displayEmpty: true }} sx={{ minWidth: 140 }}>
                              <MenuItem value="">{t('verifyChoose')}</MenuItem>
                              <MenuItem value="PAID">{t('statusLabel.PAID')}</MenuItem>
                              <MenuItem value="RETURNED">{t('statusLabel.PAYMENT_RETURNED')}</MenuItem>
                            </TextField>
                          )}
                          {can.authorize && (r.status === 'AWAITING_AUTHORIZATION' || r.status === 'REPAYMENT_INITIATED') && (
                            <Button size="small" variant="contained" onClick={() => setDialog({ kind: 'authorize', target: target(r) })}>{t('authorizeAction')}</Button>
                          )}
                          {can.initiate && r.status === 'PAYMENT_RETURNED' && (
                            <Button size="small" variant="contained" onClick={() => setDialog({ kind: 'repay', target: target(r) })}>{t('repayAction')}</Button>
                          )}
                          <Button size="small" variant="outlined" onClick={() => setDialog({ kind: 'history', target: target(r) })}>{t('history')}</Button>
                        </Box>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>
          <TablePagination
            component="div"
            count={rows.length}
            page={page}
            rowsPerPage={pageSize}
            rowsPerPageOptions={[25, 50, 100]}
            labelRowsPerPage={t('rowsPerPage')}
            onPageChange={(_e, p) => setPage(p)}
            onRowsPerPageChange={(e) => { setPageSize(Number(e.target.value)); setPage(0); }}
          />
        </Paper>
      )}

      {dialog?.kind === 'repay' && <InitiatePayoutDialog repay target={dialog.target} onClose={closeDialog} onDone={doneDialog} />}
      {dialog?.kind === 'authorize' && <AuthorizePayoutDialog target={dialog.target} onClose={closeDialog} onDone={doneDialog} />}
      {dialog?.kind === 'history' && <PayoutHistoryDialog target={dialog.target} onClose={closeDialog} />}
    </Box>
  );
}
