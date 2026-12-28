import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Box, Button, Chip, Paper, Stack, Typography } from '@mui/material';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Permission, UserRole, hasPermission } from '@hospital-erp/shared';
import api from '../../config/api';
import { useAuthStore } from '../../stores/authStore';

interface Warning {
  id: string;
  type: string;
  level: 'RED' | 'AMBER';
  message: string;
  reason: string | null;
  activityKey: string | null;
}

/**
 * Open plan warnings for the signed-in person, red first (the server picks what each role may see).
 * Shown on the plan screen and in My Work. The sentences are written by the server, in plain English.
 */
export default function SitePlanWarnings({ onOpen, compact }: { onOpen: (key: string) => void; compact?: boolean }) {
  const { t } = useTranslation('sitePlan');
  const [all, setAll] = useState(false);
  const q = useQuery({
    queryKey: ['/site-plan/warnings'],
    refetchInterval: 5 * 60 * 1000,
    retry: false,
    queryFn: async () => (await api.get('/site-plan/warnings')).data.data as Warning[],
  });
  const rows = q.data ?? [];
  if (q.isLoading || (compact && rows.length === 0)) return null;
  const red = rows.filter((w) => w.level === 'RED').length;
  const shown = all ? rows : rows.slice(0, 5);
  return (
    <Paper variant="outlined" sx={{ p: 1.25, mb: 1.5, borderColor: red ? 'error.main' : 'divider' }}>
      <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: rows.length ? 0.5 : 0 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{t('warnings.title')}</Typography>
        {red > 0 && <Chip size="small" color="error" label={t('warnings.red', { count: red })} />}
        {rows.length - red > 0 && <Chip size="small" color="warning" label={t('warnings.amber', { count: rows.length - red })} />}
      </Stack>
      {rows.length === 0 && <Typography variant="body2" color="text.secondary">{t('warnings.none')}</Typography>}
      <Stack spacing={0.5}>
        {shown.map((w) => (
          <Box
            key={w.id}
            onClick={() => w.activityKey && onOpen(w.activityKey)}
            sx={{ cursor: w.activityKey ? 'pointer' : 'default', borderLeft: '4px solid', borderColor: w.level === 'RED' ? 'error.main' : 'warning.main', pl: 1, py: 0.25 }}
          >
            <Typography variant="body2">{w.message}</Typography>
            {w.reason && !w.message.includes(w.reason) && <Typography variant="caption" color="text.secondary">{t('warnings.reason', { reason: w.reason })}</Typography>}
          </Box>
        ))}
      </Stack>
      {rows.length > 5 && (
        <Button size="small" sx={{ mt: 0.5 }} onClick={() => setAll((v) => !v)}>
          {all ? t('warnings.showLess') : t('warnings.showAll', { count: rows.length })}
        </Button>
      )}
    </Paper>
  );
}

/** The same warnings inside My Work: only for people who may see the plan, and only when there is something to show. */
export function MyWorkSiteWarnings() {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  if (!user || !hasPermission(user.role as UserRole, Permission.LOG_SITE_WORK, user.extraPermissions)) return null;
  return <SitePlanWarnings compact onOpen={(key) => navigate(`/site-plan?item=${encodeURIComponent(key)}`)} />;
}
