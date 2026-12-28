import { useQuery } from '@tanstack/react-query';
import { Box, Chip, CircularProgress, LinearProgress, Paper, Stack, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';

interface Block {
  id: string;
  department: string;
  name: string;
  total: number;
  done: number;
  late: number;
  waitsFor: { id: string; name: string; links: number; done: number; total: number }[];
  unblocks: { id: string; name: string; links: number }[];
}

/** The work blocks and what each waits for and unblocks (from the plan's block links). */
export default function ConnectionsView() {
  const { t } = useTranslation('sitePlan');
  const q = useQuery({ queryKey: ['/site-plan/connections'], queryFn: async () => (await api.get('/site-plan/connections')).data.data as Block[] });
  if (q.isLoading) return <CircularProgress size={22} />;
  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('connections.help')}</Typography>
      <Stack spacing={1}>
        {(q.data ?? []).map((b) => (
          <Paper key={b.id} variant="outlined" sx={{ p: 1.25 }}>
            <Typography variant="caption" color="text.secondary">{b.id} · {b.department}</Typography>
            <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>{b.name}</Typography>
              <Stack direction="row" spacing={0.5}>
                {b.late > 0 && <Chip size="small" color="error" label={t('connections.late', { count: b.late })} />}
                <Chip size="small" variant="outlined" label={t('connections.progress', { done: b.done, total: b.total })} />
              </Stack>
            </Stack>
            <LinearProgress variant="determinate" value={b.total ? (100 * b.done) / b.total : 0} sx={{ my: 0.75, height: 6, borderRadius: 3 }} />
            <Typography variant="caption" sx={{ fontWeight: 700 }}>{t('connections.waitsFor')}</Typography>
            {b.waitsFor.length === 0 && <Typography variant="body2" color="text.secondary">{t('connections.none')}</Typography>}
            {b.waitsFor.slice(0, 6).map((w) => (
              <Typography key={w.id} variant="body2">
                {w.name} <Typography component="span" variant="caption" color="text.secondary">({t('connections.links', { count: w.links })}, {t('connections.progress', { done: w.done, total: w.total })})</Typography>
              </Typography>
            ))}
            <Typography variant="caption" sx={{ fontWeight: 700 }}>{t('connections.unblocks')}</Typography>
            {b.unblocks.length === 0 && <Typography variant="body2" color="text.secondary">{t('connections.none')}</Typography>}
            {b.unblocks.slice(0, 6).map((u) => (
              <Typography key={u.id} variant="body2">{u.name} <Typography component="span" variant="caption" color="text.secondary">({t('connections.links', { count: u.links })})</Typography></Typography>
            ))}
          </Paper>
        ))}
      </Stack>
    </Box>
  );
}
