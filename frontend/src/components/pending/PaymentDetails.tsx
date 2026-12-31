import type { ReactNode } from 'react';
import { Box, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { PaymentHistoryList } from './PayoutDialogs';

export interface DetailField { label: string; value: ReactNode }

/** What the compact row leaves out: who asked, why, when, the bank reference, and every payment attempt. */
export default function PaymentDetails({ fields, historyFor, extra }: { fields: DetailField[]; historyFor?: string; extra?: ReactNode }) {
  const { t } = useTranslation('pendingPage');
  return (
    <Box sx={{ display: 'grid', gap: 1.25 }}>
      <Box sx={{ display: 'grid', gap: 1, gridTemplateColumns: { xs: '1fr 1fr', md: 'repeat(4, minmax(0, 1fr))' } }}>
        {fields.map((f) => (
          <Box key={f.label} sx={{ minWidth: 0 }}>
            <Typography variant="caption" color="text.secondary" display="block">{f.label}</Typography>
            <Typography variant="body2" component="div" sx={{ wordBreak: 'break-word' }}>{f.value}</Typography>
          </Box>
        ))}
      </Box>
      {extra}
      {historyFor && (
        <Box>
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>{t('paymentHistory')}</Typography>
          <PaymentHistoryList id={historyFor} />
        </Box>
      )}
    </Box>
  );
}
