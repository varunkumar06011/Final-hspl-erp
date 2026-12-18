import { useEffect } from 'react';
import { Alert, Box, CircularProgress, MenuItem, TextField, Typography } from '@mui/material';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../../config/api';
import type { SavedBankAccount } from '../PaymentMethodFields';
import { accountTypeKey } from './BankAccountFields';

export interface PayeeChoice {
  accountId: string;
  confirmed: boolean;
  /** Always true now: a payment is never held back for the account choice. */
  ready: boolean;
}

export const NO_PAYEE: PayeeChoice = { accountId: '', confirmed: true, ready: true };

/** Body fields for the payment APIs. */
export function payeePayload(choice: PayeeChoice) {
  return choice.accountId ? { vendorBankAccountId: choice.accountId, payeeConfirmed: true } : {};
}

/**
 * The vendor account a bank payment goes to: every account of the vendor, the primary one
 * preselected. Nothing has to be confirmed or approved.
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
  const eligible = accounts;
  const selected = eligible.find((a) => a.id === value.accountId);

  useEffect(() => {
    if (!vendorId || !data) return;
    if (selected) return;
    const first = eligible.find((a) => a.id === preferredId) ?? eligible.find((a) => a.isPrimary) ?? eligible[0];
    const next = { accountId: first?.id ?? '', confirmed: true, ready: true };
    if (next.accountId !== value.accountId || next.ready !== value.ready) onChange(next);
  });

  if (!vendorId) return null;
  if (isLoading) return <CircularProgress size={20} />;
  if (error) return <Alert severity="error">{extractErrorMessage(error)}</Alert>;
  // No saved account is fine: the payment is recorded without a payee, nothing to warn about.
  if (accounts.length === 0) return null;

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
        onChange={(e) => onChange({ accountId: e.target.value, confirmed: true, ready: true })}
      >
        {eligible.map((a) => (
          <MenuItem key={a.id} value={a.id} sx={{ whiteSpace: 'normal' }}>{label(a)}</MenuItem>
        ))}
      </TextField>
      {selected && (
        <Box sx={{ mt: 1, p: 1.5, border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
          <Typography variant="body2">{selected.accountHolderName || '—'}</Typography>
          <Typography variant="body2" sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>
            {selected.accountNumber} · {selected.ifscCode}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {[selected.bankName, selected.branchName, accountTypeKey(selected.accountType) && t(accountTypeKey(selected.accountType)!)].filter(Boolean).join(' · ')}
          </Typography>
        </Box>
      )}
    </Box>
  );
}
