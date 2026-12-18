import { Chip } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { BankVerificationStatus } from '@hospital-erp/shared';

/** Shown only for accounts that cannot be paid to yet. */
export default function BankStatusChip({ status }: { status?: string }) {
  const { t } = useTranslation('vendors');
  if (!status || status === BankVerificationStatus.VERIFIED) return null;
  const rejected = status === BankVerificationStatus.REJECTED;
  return <Chip size="small" color={rejected ? 'error' : 'warning'} label={t(rejected ? 'bankRejected' : 'bankPending')} />;
}
