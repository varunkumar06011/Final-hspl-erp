import { Grid, MenuItem, TextField } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { VendorBankAccountType } from '@hospital-erp/shared';
import type { BankDraft, BankFieldErrors } from './bankDraft';

const TYPE_KEYS: Record<VendorBankAccountType, string> = {
  [VendorBankAccountType.SAVINGS]: 'accountTypeSavings',
  [VendorBankAccountType.CURRENT]: 'accountTypeCurrent',
  [VendorBankAccountType.OTHER]: 'accountTypeOther',
};

export function accountTypeKey(type?: string | null): string | null {
  return type ? (TYPE_KEYS[type as VendorBankAccountType] ?? null) : null;
}

/** The inputs of one bank account, shared by the vendor form and the accounts dialog. */
export default function BankAccountFields({
  value,
  onChange,
  errors,
  showErrors,
}: {
  value: BankDraft;
  onChange: (patch: Partial<BankDraft>) => void;
  errors: BankFieldErrors;
  /** Show missing values too (after a failed save). Mistakes in typed values always show. */
  showErrors?: boolean;
}) {
  const { t } = useTranslation('vendors');
  const errorOf = (field: keyof BankDraft) => (errors[field] && (showErrors || String(value[field])) ? errors[field] : undefined);
  const field = (name: keyof BankDraft) => ({
    size: 'small' as const,
    fullWidth: true,
    value: value[name] as string,
    error: !!errorOf(name),
    helperText: errorOf(name) ? t(errorOf(name)!) : undefined,
  });
  const digits = (v: string) => v.replace(/\D/g, '').slice(0, 20);

  return (
    <Grid container spacing={1.5}>
      <Grid item xs={12} sm={6}>
        <TextField {...field('accountHolderName')} required label={t('accountHolderName')} onChange={(e) => onChange({ accountHolderName: e.target.value })} />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField {...field('bankName')} required label={t('bankName')} onChange={(e) => onChange({ bankName: e.target.value })} />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          {...field('accountNumber')}
          required
          label={t('accountNumber')}
          inputProps={{ inputMode: 'numeric', autoComplete: 'off' }}
          // Changing the number of a saved account means typing it again to confirm.
          onChange={(e) => onChange({ accountNumber: digits(e.target.value), ...(value.saved && value.confirmAccountNumber === value.saved.accountNumber ? { confirmAccountNumber: '' } : {}) })}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField
          {...field('confirmAccountNumber')}
          required
          label={t('confirmAccountNumber')}
          inputProps={{ inputMode: 'numeric', autoComplete: 'off' }}
          onPaste={(e) => e.preventDefault()}
          onChange={(e) => onChange({ confirmAccountNumber: digits(e.target.value) })}
        />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField {...field('ifscCode')} required label={t('ifsc')} onChange={(e) => onChange({ ifscCode: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 11) })} />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField {...field('branchName')} label={t('branchName')} onChange={(e) => onChange({ branchName: e.target.value })} />
      </Grid>
      <Grid item xs={12} sm={6}>
        <TextField {...field('accountType')} select label={t('accountType')} onChange={(e) => onChange({ accountType: e.target.value as VendorBankAccountType })}>
          {Object.values(VendorBankAccountType).map((v) => (
            <MenuItem key={v} value={v}>{t(TYPE_KEYS[v])}</MenuItem>
          ))}
        </TextField>
      </Grid>
    </Grid>
  );
}
