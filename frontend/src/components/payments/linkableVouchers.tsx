import { ToggleButton, ToggleButtonGroup } from '@mui/material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import { enumLabel } from '../../utils/enumOptions';

export interface LinkableVoucher {
  id: string;
  jvNumber: string;
  voucherType: string;
  date: string;
  description: string | null;
  totalDebit: number;
  payments: { id: string }[];
}

const LINKABLE_TYPES = ['PAYMENT', 'JOURNAL', 'CONTRA'];
/** '' = every linkable type. */
export type VoucherTypeChoice = string;

/**
 * Every posted, not-yet-linked voucher. All pages are read: the list is ordered by number and
 * PAY sorts above JV and CONTRA, so one page alone would leave journal and contra vouchers out.
 */
export async function fetchLinkableVouchers(): Promise<LinkableVoucher[]> {
  const all: LinkableVoucher[] = [];
  for (let page = 1, totalPages = 1; page <= totalPages; page++) {
    const { data } = await api.get('/vouchers', {
      params: { voucherTypes: LINKABLE_TYPES.join(','), status: 'POSTED', unlinked: 'true', pageSize: 500, page },
    });
    all.push(...data.data);
    totalPages = data.pagination.totalPages;
  }
  return all
    .filter((v) => (v.payments?.length ?? 0) === 0)
    .sort((a, b) => b.date.localeCompare(a.date));
}

export function VoucherTypeFilter({ value, onChange }: { value: VoucherTypeChoice; onChange: (v: VoucherTypeChoice) => void }) {
  const { t } = useTranslation('payments');
  return (
    <ToggleButtonGroup size="small" exclusive value={value} onChange={(_, v) => v !== null && onChange(v)} sx={{ flexWrap: 'wrap' }}>
      <ToggleButton value="">{t('allVoucherTypes')}</ToggleButton>
      {LINKABLE_TYPES.map((type) => (
        <ToggleButton key={type} value={type}>{enumLabel(type)}</ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}
