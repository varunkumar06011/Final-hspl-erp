import { Box, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { assetTimeline, type AssetLifeInput } from '@hospital-erp/shared';
import { dateLocale } from '../i18n';

/** One unit's life in one line, oldest first: bought, issued, moved, repaired, warranty. */
export default function AssetTimeline({ asset }: { asset: AssetLifeInput }) {
  const { t } = useTranslation('assetdetail');
  const events = assetTimeline(asset);

  if (!events.length) return <Typography variant="body2" color="text.secondary">—</Typography>;

  return (
    <Box>
      {events.map((e, i) => (
        <Box
          key={`${e.kind}-${e.date.getTime()}-${i}`}
          sx={{ display: 'flex', gap: 1.5, borderLeft: 2, borderColor: e.upcoming ? 'warning.main' : 'primary.main', pl: 1.5, pb: 1 }}
        >
          <Typography variant="body2" color="text.secondary" sx={{ width: 92, flexShrink: 0 }}>
            {e.date.toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short', year: 'numeric' })}
          </Typography>
          <Typography variant="body2" sx={{ minWidth: 0 }}>
            <strong>{t(`event.${e.kind}${e.upcoming ? '_upcoming' : ''}`, { defaultValue: t(`event.${e.kind}`) })}</strong>
            {e.detail ? `: ${e.detail}` : ''}
            {e.amount ? ` (₹${e.amount.toLocaleString('en-IN')})` : ''}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}
