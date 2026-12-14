import { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  InputAdornment,
  Link,
  MenuItem,
  TextField,
  Typography,
} from '@mui/material';
import { Search as SearchIcon } from '@mui/icons-material';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link as RouterLink } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { PaymentMode, type VoucherSettlementStatus } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../../config/api';
import { enumLabel, formatCurrency } from '../../utils/enumOptions';
import { dateLocale } from '../../i18n';
import ResponsiveDialog from '../ResponsiveDialog';
import VendorAutocomplete from '../VendorAutocomplete';
import PayeeAccountSelect, { NO_PAYEE, PayeeChoice, payeePayload } from '../bank/PayeeAccountSelect';

interface PayableVoucher {
  id: string;
  jvNumber: string;
  date: string;
  description: string | null;
  total: number;
  paid: number;
  outstanding: number;
  /** Outstanding less what unrecorded payments already claim. */
  available: number;
  status: VoucherSettlementStatus;
}

/** A payment against vouchers that is saved but not yet recorded. */
export interface VoucherPaymentDraft {
  id: string;
  paymentCode: string;
  vendorId: string | null;
  paymentMode: string | null;
  chequeNumber: string | null;
  notes: string | null;
  vendorBankAccountId?: string | null;
  allocations?: { journalVoucherId: string; amount: number; journalVoucher: { jvNumber: string } }[];
}

const cents = (v: number) => Math.round(v * 100);

/**
 * "Link Vouchers": one payment against several of a vendor's unpaid or part-paid vouchers.
 * Ticking and typing amounts is local and instant; nothing counts as saved or paid until
 * the server says so.
 */
export default function VoucherPaymentDialog({
  draft,
  onClose,
  onDone,
}: {
  draft: VoucherPaymentDraft | null;
  onClose: () => void;
  /** `paidId` is set when the payment was recorded too, not only saved. */
  onDone: (message: string, paidId?: string) => void;
}) {
  const { t } = useTranslation('payments');
  const queryClient = useQueryClient();
  // Set once the server has the payment, so a retry updates it instead of making another.
  const [saved, setSaved] = useState<{ id: string; code: string } | null>(draft ? { id: draft.id, code: draft.paymentCode } : null);
  const [vendorId, setVendorId] = useState(draft?.vendorId ?? '');
  const [selected, setSelected] = useState<Record<string, string>>(() =>
    Object.fromEntries((draft?.allocations ?? []).map((a) => [a.journalVoucherId, String(Number(a.amount))])),
  );
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [mode, setMode] = useState<string>(draft?.paymentMode ?? PaymentMode.BANK_TRANSFER);
  const [chequeNumber, setChequeNumber] = useState(draft?.chequeNumber ?? '');
  const [notes, setNotes] = useState(draft?.notes ?? '');
  const [accountId, setAccountId] = useState('');
  const [reference, setReference] = useState('');
  const [payee, setPayee] = useState<PayeeChoice>(NO_PAYEE);
  const [busy, setBusy] = useState<'save' | 'post' | null>(null);
  const [error, setError] = useState('');

  const { data, isLoading, error: loadError } = useQuery({
    queryKey: ['/payments', 'payable-vouchers', vendorId, saved?.id ?? ''],
    enabled: !!vendorId,
    refetchOnMount: 'always',
    queryFn: async () =>
      (
        await api.get<{ data: PayableVoucher[]; unlinkedPaid: number }>('/payments/payable-vouchers', {
          params: { vendorId, ...(saved ? { excludeRequestId: saved.id } : {}) },
        })
      ).data,
  });
  const vouchers = data?.data ?? [];

  const isCash = mode === PaymentMode.CASH;
  const { data: accountsData } = useQuery({
    queryKey: [isCash ? '/cash-accounts' : '/bank-accounts', 'picker'],
    queryFn: async () =>
      (await api.get(isCash ? '/cash-accounts' : '/bank-accounts', { params: { pageSize: 100 } })).data,
  });
  const accounts: { id: string; accountName?: string; name?: string; currentBalance?: number }[] = accountsData?.data ?? [];

  const query = search.trim().toLowerCase();
  const visible = vouchers.filter(
    (v) =>
      (!query || `${v.jvNumber} ${v.description ?? ''} ${v.total} ${v.outstanding}`.toLowerCase().includes(query)) &&
      (!statusFilter || v.status === statusFilter) &&
      (!from || v.date.slice(0, 10) >= from) &&
      (!to || v.date.slice(0, 10) <= to),
  );

  const chosen = vouchers.filter((v) => v.id in selected);
  // In the draft but no longer payable (cancelled, or paid some other way meanwhile).
  const gone = data ? Object.keys(selected).filter((id) => !vouchers.some((v) => v.id === id)) : [];
  const amountOf = (id: string) => Number(selected[id]) || 0;
  const amountError = (v: PayableVoucher) => {
    const value = amountOf(v.id);
    if (value <= 0) return t('vpErrZero');
    if (Math.abs(value * 100 - cents(value)) > 1e-6) return t('vpErrPaise');
    if (cents(value) > cents(v.available)) return t('vpErrOver', { v: formatCurrency(v.available) });
    return '';
  };
  const sum = (pick: (v: PayableVoucher) => number) => chosen.reduce((s, v) => s + cents(pick(v)), 0) / 100;
  const totals = {
    total: sum((v) => v.total),
    paid: sum((v) => v.paid),
    outstanding: sum((v) => v.outstanding),
    now: sum((v) => amountOf(v.id)),
  };

  const bankTransfer = mode === PaymentMode.BANK_TRANSFER;
  const valid =
    !!vendorId &&
    chosen.length > 0 &&
    gone.length === 0 &&
    chosen.every((v) => !amountError(v)) &&
    (!bankTransfer || payee.ready) &&
    (mode !== PaymentMode.CHEQUE || !!chequeNumber.trim());

  const toggle = (v: PayableVoucher, on: boolean) =>
    setSelected((s) => {
      const next = { ...s };
      if (on) next[v.id] = String(v.available);
      else delete next[v.id];
      return next;
    });
  const remove = (id: string) =>
    setSelected((s) => {
      const next = { ...s };
      delete next[id];
      return next;
    });
  const selectable = visible.filter((v) => v.available > 0);
  const allTicked = selectable.length > 0 && selectable.every((v) => v.id in selected);

  const refresh = () => {
    for (const key of ['/payments', '/vouchers', '/invoices', '/dashboard', '/bank-accounts', '/cash-accounts']) {
      queryClient.invalidateQueries({ queryKey: [key] });
    }
  };

  async function submit(post: boolean) {
    setError('');
    setBusy(post ? 'post' : 'save');
    const body = {
      allocations: chosen.map((v) => ({ voucherId: v.id, amount: amountOf(v.id) })),
      amount: totals.now,
      paymentMode: mode,
      chequeNumber: mode === PaymentMode.CHEQUE ? chequeNumber.trim() : null,
      notes: notes.trim() || null,
      ...(bankTransfer ? payeePayload(payee) : {}),
    };
    let record = saved;
    try {
      const response = record
        ? await api.put(`/payments/${record.id}/allocations`, body)
        : await api.post('/payments/voucher-payment', { ...body, vendorId });
      record = { id: response.data.id, code: response.data.paymentCode };
      setSaved(record);
      if (post) {
        await api.post(`/payments/${record.id}/pay`, {
          amount: totals.now,
          mode,
          ...(isCash ? { cashAccountId: accountId } : { bankAccountId: accountId }),
          ...(reference.trim() || chequeNumber.trim() ? { reference: reference.trim() || chequeNumber.trim() } : {}),
          ...(bankTransfer ? payeePayload(payee) : {}),
        });
      }
      onDone(t(post ? 'vpPosted' : 'vpSaved', { code: record.code }), post ? record.id : undefined);
    } catch (err) {
      const message = extractErrorMessage(err);
      setError(post && record ? t('vpPostFailed', { code: record.code, reason: message }) : message);
    } finally {
      setBusy(null);
      refresh();
    }
  }

  const summary: [string, number][] = [
    ['vpSumTotal', totals.total],
    ['vpSumPaid', totals.paid],
    ['vpSumOutstanding', totals.outstanding],
    ['vpSumNow', totals.now],
    ['vpSumRemaining', (cents(totals.outstanding) - cents(totals.now)) / 100],
  ];

  return (
    <ResponsiveDialog open onClose={busy ? undefined : onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ pr: 6 }}>{saved ? t('vpTitleEdit', { code: saved.code }) : t('vpTitle')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
          {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
          <VendorAutocomplete
            label={t('vendor')}
            required
            disabled={!!saved}
            value={vendorId}
            onChange={(id) => {
              setVendorId(id);
              setSelected({});
              setPayee(NO_PAYEE);
            }}
          />

          {vendorId && (
            <>
              <Typography variant="subtitle1" fontWeight={600}>{t('vpLinkVouchers')}</Typography>
              {loadError && <Alert severity="error">{extractErrorMessage(loadError)}</Alert>}
              {!!data && data.unlinkedPaid > 0 && (
                <Alert severity="warning">{t('vpUnlinked', { v: formatCurrency(data.unlinkedPaid) })}</Alert>
              )}
              <Box sx={{ display: 'grid', gap: 1, gridTemplateColumns: { xs: '1fr 1fr', sm: '2fr 1fr 1fr 1fr' } }}>
                <TextField
                  size="small"
                  placeholder={t('vpSearch')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
                  sx={{ gridColumn: { xs: '1 / -1', sm: 'auto' } }}
                />
                <TextField
                  select
                  size="small"
                  label={t('status')}
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  sx={{ gridColumn: { xs: '1 / -1', sm: 'auto' } }}
                >
                  <MenuItem value="">{t('all')}</MenuItem>
                  <MenuItem value="UNPAID">{enumLabel('UNPAID')}</MenuItem>
                  <MenuItem value="PARTIALLY_PAID">{enumLabel('PARTIALLY_PAID')}</MenuItem>
                </TextField>
                <TextField size="small" type="date" label={t('vpFrom')} value={from} onChange={(e) => setFrom(e.target.value)} InputLabelProps={{ shrink: true }} />
                <TextField size="small" type="date" label={t('vpTo')} value={to} onChange={(e) => setTo(e.target.value)} InputLabelProps={{ shrink: true }} />
              </Box>

              {isLoading ? (
                <Box sx={{ textAlign: 'center', py: 2 }}><CircularProgress size={28} /></Box>
              ) : vouchers.length === 0 ? (
                <Typography color="text.secondary" variant="body2">{t('vpNone')}</Typography>
              ) : (
                <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, maxHeight: { sm: 360 }, overflowY: 'auto' }}>
                  <Box sx={{ px: 1, borderBottom: '1px solid', borderColor: 'divider' }}>
                    <FormControlLabel
                      control={
                        <Checkbox
                          size="small"
                          checked={allTicked}
                          indeterminate={!allTicked && selectable.some((v) => v.id in selected)}
                          onChange={(e) => selectable.forEach((v) => (e.target.checked ? !(v.id in selected) && toggle(v, true) : remove(v.id)))}
                        />
                      }
                      label={<Typography variant="body2">{t('vpSelectAll', { n: selectable.length })}</Typography>}
                    />
                  </Box>
                  {visible.length === 0 && (
                    <Typography color="text.secondary" variant="body2" sx={{ p: 1.5 }}>{t('vpNoMatch')}</Typography>
                  )}
                  {visible.map((v) => {
                    const on = v.id in selected;
                    return (
                      <Box key={v.id} sx={{ display: 'flex', gap: 0.5, p: 1, borderBottom: '1px solid', borderColor: 'divider', bgcolor: on ? 'action.selected' : undefined }}>
                        <Checkbox
                          size="small"
                          checked={on}
                          disabled={!on && v.available <= 0}
                          onChange={(e) => toggle(v, e.target.checked)}
                          inputProps={{ 'aria-label': v.jvNumber }}
                          sx={{ alignSelf: 'flex-start' }}
                        />
                        <Box sx={{ flex: 1, minWidth: 0, display: 'grid', gap: 1, gridTemplateColumns: { xs: '1fr', sm: '1fr 170px' } }}>
                          <Box sx={{ minWidth: 0 }}>
                            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
                              <Link component={RouterLink} to={`/vouchers?id=${v.id}`} target="_blank" variant="body2" fontWeight={600}>{v.jvNumber}</Link>
                              <Typography variant="caption" color="text.secondary">{new Date(v.date).toLocaleDateString(dateLocale())}</Typography>
                              <Chip size="small" variant="outlined" color={v.status === 'PARTIALLY_PAID' ? 'warning' : 'default'} label={enumLabel(v.status)} />
                            </Box>
                            {v.description && <Typography variant="body2" color="text.secondary" sx={{ wordBreak: 'break-word' }}>{v.description}</Typography>}
                            <Box sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 2 }}>
                              <Typography variant="caption">{t('total')}: <strong>{formatCurrency(v.total)}</strong></Typography>
                              <Typography variant="caption">{t('vpPaid')}: <strong>{formatCurrency(v.paid)}</strong></Typography>
                              <Typography variant="caption">{t('outstanding')}: <strong>{formatCurrency(v.outstanding)}</strong></Typography>
                            </Box>
                            {v.available < v.outstanding && (
                              <Typography variant="caption" color="warning.main">{t('vpReserved', { v: formatCurrency(v.outstanding - v.available) })}</Typography>
                            )}
                          </Box>
                          {on && (
                            <TextField
                              size="small"
                              type="number"
                              label={t('vpAllocate')}
                              value={selected[v.id]}
                              onChange={(e) => setSelected((s) => ({ ...s, [v.id]: e.target.value }))}
                              error={!!amountError(v)}
                              helperText={amountError(v)}
                              inputProps={{ min: 0, max: v.available, step: '0.01', 'aria-label': `${t('vpAllocate')} ${v.jvNumber}` }}
                            />
                          )}
                        </Box>
                      </Box>
                    );
                  })}
                </Box>
              )}

              {gone.map((id) => (
                <Alert key={id} severity="warning" action={<Button color="inherit" size="small" onClick={() => remove(id)}>{t('vpRemove')}</Button>}>
                  {t('vpGone', { n: draft?.allocations?.find((a) => a.journalVoucherId === id)?.journalVoucher.jvNumber ?? '' })}
                </Alert>
              ))}

              {chosen.length > 0 && (
                <Box sx={{ border: '1px solid', borderColor: 'primary.main', borderRadius: 1, p: 1.5 }}>
                  <Typography variant="subtitle2" gutterBottom>{t('vpSelected', { n: chosen.length })}</Typography>
                  {chosen.map((v) => (
                    <Box key={v.id} sx={{ display: 'flex', justifyContent: 'space-between', gap: 1 }}>
                      <Typography variant="body2">{v.jvNumber}</Typography>
                      <Typography variant="body2">{formatCurrency(amountOf(v.id))}</Typography>
                    </Box>
                  ))}
                  <Divider sx={{ my: 1 }} />
                  {summary.map(([key, value]) => (
                    <Box key={key} sx={{ display: 'flex', justifyContent: 'space-between', gap: 1 }}>
                      <Typography variant="body2" fontWeight={key === 'vpSumNow' ? 700 : 400}>{t(key)}</Typography>
                      <Typography variant="body2" fontWeight={key === 'vpSumNow' ? 700 : 400}>{formatCurrency(value)}</Typography>
                    </Box>
                  ))}
                </Box>
              )}

              <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' } }}>
                <TextField select size="small" label={t('vpMode')} value={mode} onChange={(e) => { setMode(e.target.value); setAccountId(''); }}>
                  {Object.values(PaymentMode).map((m) => <MenuItem key={m} value={m}>{enumLabel(m)}</MenuItem>)}
                </TextField>
                {mode === PaymentMode.CHEQUE ? (
                  <TextField size="small" required label={t('vpChequeNo')} value={chequeNumber} onChange={(e) => setChequeNumber(e.target.value)} />
                ) : (
                  <TextField size="small" label={t('vpReference')} value={reference} onChange={(e) => setReference(e.target.value)} />
                )}
              </Box>
              {bankTransfer && (
                <PayeeAccountSelect vendorId={vendorId} value={payee} onChange={setPayee} preferredId={draft?.vendorBankAccountId} />
              )}
              <TextField
                select
                size="small"
                label={t('vpPayFrom')}
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                helperText={t('vpPayFromHint')}
              >
                {accounts.map((a) => (
                  <MenuItem key={a.id} value={a.id}>
                    {a.accountName ?? a.name} ({formatCurrency(a.currentBalance ?? 0)})
                  </MenuItem>
                ))}
              </TextField>
              <TextField size="small" label={t('vpNotes')} value={notes} onChange={(e) => setNotes(e.target.value)} multiline minRows={2} />
            </>
          )}
        </Box>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
        <Button onClick={onClose} disabled={!!busy}>{t('cancel')}</Button>
        <Button variant="outlined" disabled={!valid || !!busy} onClick={() => submit(false)}>
          {busy === 'save' ? <CircularProgress size={20} /> : t('vpSaveDraft')}
        </Button>
        <Button variant="contained" disabled={!valid || !accountId || !!busy} onClick={() => submit(true)}>
          {busy === 'post' ? <CircularProgress size={20} /> : t('vpPost', { v: formatCurrency(totals.now) })}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
