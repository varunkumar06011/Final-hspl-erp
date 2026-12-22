import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Box, Typography } from '@mui/material';
import RefreshButton from '../components/RefreshButton';
import UniversalPending from '../components/UniversalPending';

/**
 * All Pending: every approval and payment still waiting, as one Excel-style table (who it is
 * pending on, since when, for how many days). The table, its server-side filters and the
 * reminder bell are the same ones the My Work "Universal Pending" tab uses.
 */
export default function AllPendingPage() {
  const { t } = useTranslation('pendingPage');
  const qc = useQueryClient();

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1, mb: 1 }}>
        <Box>
          <Typography variant="h5" sx={{ fontWeight: 700 }}>{t('title')}</Typography>
          <Typography variant="body2" color="text.secondary">{t('subtitle')}</Typography>
        </Box>
        <RefreshButton onClick={async () => { await qc.invalidateQueries({ queryKey: ['/my-work/all-pending'] }); }} />
      </Box>
      <UniversalPending />
    </Box>
  );
}
