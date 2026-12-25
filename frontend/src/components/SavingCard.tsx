import { Box, Card, Chip, CircularProgress, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import type { SavingCardData } from '../utils/savingCards';

/** A record that has been sent and is waiting for the server: dashed, dimmed, not clickable (see `[data-pending]`). */
export function SavingCard({ card }: { card: SavingCardData }) {
  const { t } = useTranslation();
  return (
    <Card
      data-pending="true"
      aria-busy
      sx={{ mb: 1, p: 1.5, border: '1px dashed', borderColor: 'primary.main', display: 'flex', flexDirection: 'column', gap: 0.5 }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <CircularProgress size={14} />
        <Typography component="span" sx={{ fontWeight: 600 }}>{t('optimistic.saving')}</Typography>
        {card.heading && <Typography component="span" sx={{ fontSize: '0.9rem' }}>{card.heading}</Typography>}
      </Box>
      {!!card.chips?.length && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
          {card.chips.map((c) => <Chip key={c} size="small" variant="outlined" label={c} />)}
        </Box>
      )}
      {card.lines?.filter(Boolean).map((line) => (
        <Typography key={line} variant="caption" color="text.secondary">{line}</Typography>
      ))}
    </Card>
  );
}
