import { useEffect } from 'react';
import { Alert, Box, Checkbox, CircularProgress, FormControlLabel, MenuItem, TextField, Typography } from '@mui/material';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BankVerificationStatus } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../../config/api';
import type { SavedBankAccount } from '../PaymentMethodFields';
import { accountTypeKey } from './BankAccountFields';

export interface PayeeChoice {
  accountId: string;
  confirmed: boolean;
  /** False while the vendor has accounts and none is confirmed yet: the payment cannot go on. */
  ready: boolean;
}

export const NO_PAYEE: PayeeChoice = { accountId: '', confirmed: false, ready: false };

/** Body fields for the payment APIs. */
export function payeePayload(choice: PayeeChoice) {
  return choice.accountId && choice.confirmed ? { vendorBankAccountId: choice.accountId, payeeConfirmed: true } : {};
}

/**
 * The vendor account a bank payment goes to: every verified account of the vendor, the primary
 * one preselected, and a confirmation the payer has to tick.
 */
export default function PayeeAccountSelect({
  vendorId,
  value,
  onChange,
  preferredId,
}: {
  vendorId: string | null | undefined;
  value: PayeeChoice;
  onChange: (v: PayeeChoice) => void;
  /** An account already confirmed for this payment (preselected instead of the primary). */
  preferredId?: string | null;
}) {
  const { t } = useTranslation('vendors');
  const { t: tm } = useTranslation('mpr');
  const { data, isLoading, error } = useQuery({
    queryKey: ['/vendors', vendorId, 'bank-accounts'],
    enabled: !!vendorId,
    refetchOnMount: 'always',
    queryFn: async () => (await api.get<SavedBankAccount[]>(`/vendors/${vendorId}/bank-accounts`)).data,
  });
  const accounts = data ?? [];
  const eligible = accounts.filter((a) => (a.verificationStatus ?? BankVerificationStatus.VERIFIED) === BankVerificationStatus.VERIFIED);
  const selected = eligible.find((a) => a.id === value.accountId);

  useEffect(() => {
    if (!vendorId || !data) return;
    if (selected) return;
    const first = eligible.find((a) => a.id === preferredId) ?? eligible.find((a) => a.isPrimary) ?? eligible[0];
    // A vendor with no saved account at all is paid as before; one with only unverified accounts is not.
    const next = { accountId: first?.id ?? '', confirmed: false, ready: data.length === 0 };
    if (next.accountId !== value.accountId || next.ready !== value.ready) onChange(next);
  });

  if (!vendorId) return null;
  if (isLoading) return <CircularProgress size={20} />;
  if (error) return <Alert severity="error">{extractErrorMessage(error)}</Alert>;
  if (accounts.length === 0) return <Alert severity="warning">{t('payeeNone')}</Alert>;
  if (eligible.length === 0) return <Alert severity="warning">{t('payeeAllPending')}</Alert>;

  const label = (a: SavedBankAccount) =>
    `${a.bankName || '—'} · ${a.accountNumber.slice(-4).padStart(8, '•')} · ${a.ifscCode}${a.isPrimary ? ` (${tm('primaryAccountTag')})` : ''}`;

  return (
    <Box>
      <TextField
        select
        fullWidth
        size="small"
        label={t('payeeField')}
        value={selected?.id ?? ''}
        onChange={(e) => onChange({ accountId: e.target.value, confirmed: false, ready: false })}
        helperText={accounts.length > eligible.length ? t('payeeSomePending', { n: accounts.length - eligible.length }) : undefined}
      >
        {eligible.map((a) => (
          <MenuItem key={a.id} value={a.id} sx={{ whiteSpace: 'normal' }}>{label(a)}</MenuItem>
        ))}
      </TextField>
      {selected && (
        <Box sx={{ mt: 1, p: 1.5, border: '1px solid', borderColor: value.confirmed ? 'success.main' : 'warning.main', borderRadius: 1 }}>
          <Typography variant="body2">{selected.accountHolderName || '—'}</Typography>
          <Typography variant="body2" sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>
            {selected.accountNumber} · {selected.ifscCode}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {[selected.bankName, selected.branchName, accountTypeKey(selected.accountType) && t(accountTypeKey(selected.accountType)!)].filter(Boolean).join(' · ')}
          </Typography>
          <FormControlLabel
            sx={{ display: 'flex', mt: 0.5 }}
            control={<Checkbox size="small" checked={value.confirmed} onChange={(e) => onChange({ accountId: selected.id, confirmed: e.target.checked, ready: e.target.checked })} />}
            label={<Typography variant="body2">{t('payeeConfirm')}</Typography>}
          />
        </Box>
      )}
    </Box>
  );
}
