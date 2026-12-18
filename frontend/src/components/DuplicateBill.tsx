/**
 * Duplicate bill warnings.
 *  - DuplicateBillCard: the details of the matching bill.
 *  - useDuplicateCheck + DuplicateBillAlert: the live warning inside a bill form.
 *  - DuplicateBillGuard (mounted once): shows any refusal from the server, from every module.
 *    A suspected duplicate can be sent for review, which repeats the request.
 */
import { useEffect, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { Alert, AlertTitle, Box, Button, CircularProgress, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '../config/api';
import { setDuplicateHandler, type DuplicateRefusal, type ExistingBill } from '../config/duplicates';
import ResponsiveDialog from './ResponsiveDialog';
import { enumLabel, formatCurrency, formatDate } from '../utils/enumOptions';

export function DuplicateBillCard({ existing, reason, onOpen }: { existing: ExistingBill | null; reason: string; onOpen?: () => void }) {
  const { t } = useTranslation('dupbills');
  const rows: Array<[string, string]> = existing
    ? [
        [t('reference'), existing.reference],
        [t('billNumber'), existing.billNumber || '—'],
        [t('vendor'), existing.vendorName || '—'],
        [t('billDate'), formatDate(existing.billDate)],
        [t('amount'), formatCurrency(existing.amount)],
        [t('billStatus'), existing.status ? enumLabel(existing.status) : '—'],
        [t('voucher'), existing.vouchers.join(', ') || '—'],
        [t('paymentStatus'), existing.paymentStatus ? enumLabel(existing.paymentStatus) : '—'],
      ]
    : [];
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>{t('whyLabel')}: {reason}</Typography>
      {rows.length > 0 && (
        <Box sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: 1.5, rowGap: 0.25 }}>
          {rows.map(([label, value]) => (
            <Box key={label} sx={{ display: 'contents' }}>
              <Typography variant="caption" color="text.secondary">{label}</Typography>
              <Typography variant="caption" sx={{ wordBreak: 'break-word' }}>{value}</Typography>
            </Box>
          ))}
        </Box>
      )}
      {existing?.url && (
        <Button component={RouterLink} to={existing.url} size="small" variant="outlined" color="inherit" sx={{ mt: 1 }} onClick={onOpen}>
          {t('viewExisting')}
        </Button>
      )}
    </Box>
  );
}

export interface BillCheckInput {
  sourceType: 'VENDOR_INVOICE' | 'SITE_BILL';
  sourceId?: string;
  vendorId?: string;
  shopName?: string;
  billNumber?: string;
  billDate?: string;
  amount?: string | number;
  poId?: string;
  files?: File[];
}

export interface BillCheck {
  level: 'NONE' | 'SUSPECTED' | 'CONFIRMED';
  matches: Array<{ level: 'SUSPECTED' | 'CONFIRMED'; reason: string; existing: ExistingBill }>;
}

/** Checks as the form is filled in, half a second after typing stops. The server checks again on save. */
export function useDuplicateCheck(input: BillCheckInput, enabled: boolean) {
  const fields = {
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    vendorId: input.vendorId,
    shopName: input.shopName?.trim(),
    billNumber: input.billNumber?.trim(),
    billDate: input.billDate,
    amount: Number(input.amount) > 0 ? String(input.amount) : '',
    poId: input.poId,
  };
  const files = input.files ?? [];
  const key = JSON.stringify([fields, files.map((f) => [f.name, f.size, f.lastModified])]);
  const [settled, setSettled] = useState(key);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(key), 500);
    return () => clearTimeout(timer);
  }, [key]);

  const worthChecking = files.length > 0 || (!!(fields.vendorId || fields.shopName) && !!(fields.billNumber || fields.amount));
  const query = useQuery({
    queryKey: ['/duplicate-bills/check', settled],
    enabled: enabled && worthChecking && settled === key,
    staleTime: 15_000,
    queryFn: async (): Promise<BillCheck> => {
      const form = new FormData();
      Object.entries(fields).forEach(([k, v]) => v && form.append(k, v));
      files.forEach((f) => form.append('files', f));
      return (await api.post('/duplicate-bills/check', form, { headers: { 'Content-Type': 'multipart/form-data' } })).data;
    },
  });
  return { result: enabled && worthChecking ? query.data : undefined, checking: query.isFetching };
}

export function DuplicateBillAlert({ result }: { result?: BillCheck }) {
  const { t } = useTranslation('dupbills');
  if (!result || result.level === 'NONE') return null;
  const confirmed = result.level === 'CONFIRMED';
  const first = result.matches[0];
  return (
    <Alert severity={confirmed ? 'error' : 'warning'} variant="outlined">
      <AlertTitle>{confirmed ? t('confirmedTitle') : t('suspectedTitle')}</AlertTitle>
      <Typography variant="body2" sx={{ mb: 1 }}>{confirmed ? t('confirmedHelp') : t('suspectedHelp')}</Typography>
      <DuplicateBillCard existing={first.existing} reason={first.reason} />
    </Alert>
  );
}

export function DuplicateBillGuard() {
  const { t } = useTranslation('dupbills');
  const [open, setOpen] = useState<{ refusal: DuplicateRefusal; answer: (review: boolean) => void } | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    setDuplicateHandler((refusal) => new Promise<boolean>((answer) => {
      setSending(false);
      setOpen({ refusal, answer });
    }));
    return () => setDuplicateHandler(null);
  }, []);

  const close = (review: boolean) => {
    open?.answer(review);
    if (review) setSending(true);
    setOpen(null);
  };
  const code = open?.refusal.code;
  return (
    <ResponsiveDialog open={!!open} onClose={() => close(false)} maxWidth="xs" fullWidth sx={{ zIndex: (theme) => theme.zIndex.modal + 5 }}>
      <DialogTitle>
        {code === 'SUSPECTED_DUPLICATE_BILL' ? t('suspectedTitle') : code === 'DUPLICATE_BILL_HELD' ? t('heldTitle') : t('confirmedTitle')}
      </DialogTitle>
      <DialogContent>
        {open && (
          <>
            <Alert severity={code === 'SUSPECTED_DUPLICATE_BILL' ? 'warning' : 'error'} sx={{ mb: 2 }}>{open.refusal.error}</Alert>
            <DuplicateBillCard existing={open.refusal.duplicate?.existing ?? null} reason={open.refusal.duplicate?.reason ?? ''} onOpen={() => close(false)} />
            {code === 'DUPLICATE_BILL_HELD' && open.refusal.duplicate?.canReview && (
              <Button component={RouterLink} to="/duplicate-bills" size="small" sx={{ mt: 1 }} onClick={() => close(false)}>{t('openReview')}</Button>
            )}
          </>
        )}
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
        <Button onClick={() => close(false)}>{t('close')}</Button>
        {code === 'SUSPECTED_DUPLICATE_BILL' && (
          <Button variant="contained" color="warning" disabled={sending} onClick={() => close(true)}>
            {sending ? <CircularProgress size={20} /> : t('requestReview')}
          </Button>
        )}
      </DialogActions>
    </ResponsiveDialog>
  );
}
