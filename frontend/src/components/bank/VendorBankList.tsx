import { ReactNode } from 'react';
import { Box, Chip, Stack, Typography } from '@mui/material';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import type { SavedBankAccount } from '../PaymentMethodFields';
import { accountTypeKey } from './BankAccountFields';
import BankStatusChip from './BankStatusChip';

/** Read-only list of a vendor's bank accounts with masked numbers. */
export default function VendorBankList({ vendorId, fallback }: { vendorId: string; fallback?: ReactNode }) {
  const { t } = useTranslation('vendors');
  const { data } = useQuery({
    queryKey: ['/vendors', vendorId, 'bank-accounts', 'masked'],
    queryFn: async () =>
      (await api.get<SavedBankAccount[]>(`/vendors/${vendorId}/bank-accounts`, { params: { masked: true } })).data,
  });
  if (!data) return null;
  if (data.length === 0) return <>{fallback}</>;

  return (
    <Box sx={{ mt: 1 }}>
      <Typography variant="subtitle2">{t('bankDetailsTitle')}</Typography>
      {data.map((a) => (
        <Stack key={a.id} direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', py: 0.25 }}>
          <Typography variant="body2" color="text.secondary" sx={{ wordBreak: 'break-word' }}>
            {[
              a.bankName,
              a.accountNumber,
              a.ifscCode,
              a.branchName,
              a.accountHolderName,
              accountTypeKey(a.accountType) && t(accountTypeKey(a.accountType)!),
            ].filter(Boolean).join(' · ')}
          </Typography>
          {a.isPrimary && <Chip size="small" color="primary" label={t('primaryTag')} />}
          <BankStatusChip status={a.verificationStatus} />
        </Stack>
      ))}
    </Box>
  );
}
