import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Box, Button, Chip, CircularProgress, LinearProgress, Paper, Stack, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import { fmtPlanDate } from '../../utils/sitePlan';

interface Monitor {
  today: string;
  lateCount: number;
  warnings: { total: number; red: number; top: { id: string; level: string; message: string; activityKey: string | null }[] };
  people: { userId: string; name: string; reports: number; lines: number; applied: number; asking: number; other: number; lastAt: string | null }[];
  notReported: { userId: string; name: string }[];
  waiting: { asking: number; other: number };
  openChecks: { total: number; pour: number };
  equipment: { total: number; finalized: number };
  office: { needAction: number; overdue: number };
  byDepartment: { department: string; total: number; done: number; inProgress: number; late: number }[];
  recent: { id: string; action: string; createdAt: string; by: string | null; item: string | null; text: string | null; reason: string | null }[];
}

function Stat({ label, value, color }: { label: string; value: string | number; color?: string }) {
  return (
    <Paper variant="outlined" sx={{ p: 1, flex: '1 1 140px', minWidth: 130 }}>
      <Typography variant="caption" color="text.secondary">{label}</Typography>
      <Typography variant="h6" sx={{ color }}>{value}</Typography>
    </Paper>
  );
}

/** Everything about the plan in one screen, for admins and heads: who reported, what waits, what is wrong, who changed what. */
export default function MonitorView({ onOpen }: { onOpen: (key: string) => void }) {
  const { t } = useTranslation('sitePlan');
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ['/site-plan/monitor'], refetchInterval: 120_000, queryFn: async () => (await api.get('/site-plan/monitor')).data.data as Monitor });
  if (q.isLoading) return <CircularProgress size={22} />;
  const m = q.data;
  if (!m) return null;
  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('monitor.help')}</Typography>
      <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1} sx={{ mb: 1.5 }}>
        <Stat label={t('monitor.warnings')} value={t('monitor.redOf', { red: m.warnings.red, total: m.warnings.total })} color={m.warnings.red ? 'error.main' : undefined} />
        <Stat label={t('monitor.late')} value={m.lateCount} color={m.lateCount ? 'error.main' : undefined} />
        <Stat label={t('monitor.openChecks')} value={m.openChecks.total} />
        <Stat label={t('monitor.equipment')} value={`${m.equipment.finalized}/${m.equipment.total}`} />
        <Stat label={t('monitor.officeAction')} value={m.office.needAction} />
        <Stat label={t('monitor.officeOverdue')} value={m.office.overdue} color={m.office.overdue ? 'error.main' : undefined} />
      </Stack>

      <Paper variant="outlined" sx={{ p: 1.25, mb: 1.5 }}>
        <Stack direction="row" justifyContent="space-between" alignItems="center">
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{t('monitor.reportedToday')}</Typography>
          <Button size="small" onClick={() => navigate('/todays-work')}>{t('monitor.openToday')}</Button>
        </Stack>
        {m.people.length === 0 && <Typography variant="body2" color="text.secondary">{t('monitor.noReports')}</Typography>}
        {m.people.map((p) => (
          <Stack key={p.userId} direction="row" justifyContent="space-between" spacing={1} sx={{ py: 0.25 }}>
            <Typography variant="body2">{p.name}</Typography>
            <Typography variant="caption" color="text.secondary">{t('monitor.lines', { count: p.lines })}{p.asking ? ` · ${t('monitor.waiting', { count: p.asking })}` : ''}</Typography>
          </Stack>
        ))}
        {m.notReported.length > 0 && (
          <Box sx={{ mt: 0.75 }}>
            <Typography variant="caption" color="text.secondary">{t('monitor.notReported')}</Typography>
            <Stack direction="row" flexWrap="wrap" useFlexGap spacing={0.5} sx={{ mt: 0.25 }}>
              {m.notReported.map((p) => <Chip key={p.userId} size="small" color="warning" variant="outlined" label={p.name} />)}
            </Stack>
          </Box>
        )}
        {(m.waiting.asking > 0 || m.waiting.other > 0) && (
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
            {[m.waiting.asking ? t('monitor.waiting', { count: m.waiting.asking }) : '', m.waiting.other ? t('monitor.otherWork', { count: m.waiting.other }) : ''].filter(Boolean).join(' · ')}
          </Typography>
        )}
      </Paper>

      {m.warnings.top.length > 0 && (
        <Paper variant="outlined" sx={{ p: 1.25, mb: 1.5 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{t('monitor.warnings')}</Typography>
          {m.warnings.top.map((w) => (
            <Box key={w.id} onClick={() => w.activityKey && onOpen(w.activityKey)} sx={{ cursor: w.activityKey ? 'pointer' : 'default', borderLeft: '4px solid', borderColor: w.level === 'RED' ? 'error.main' : 'warning.main', pl: 1, my: 0.5 }}>
              <Typography variant="body2">{w.message}</Typography>
            </Box>
          ))}
        </Paper>
      )}

      <Paper variant="outlined" sx={{ p: 1.25, mb: 1.5 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>{t('monitor.byDepartment')}</Typography>
        {m.byDepartment.map((d) => (
          <Box key={d.department} sx={{ mb: 0.75 }}>
            <Stack direction="row" justifyContent="space-between">
              <Typography variant="body2">{d.department}</Typography>
              <Typography variant="caption" color={d.late ? 'error.main' : 'text.secondary'}>
                {d.done}/{d.total} {t('monitor.done')} · {d.inProgress} {t('monitor.inProgress')}{d.late ? ` · ${d.late} ${t('monitor.lateShort')}` : ''}
              </Typography>
            </Stack>
            <LinearProgress variant="determinate" value={d.total ? (100 * d.done) / d.total : 0} sx={{ height: 5, borderRadius: 3 }} />
          </Box>
        ))}
      </Paper>

      <Paper variant="outlined" sx={{ p: 1.25 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{t('monitor.recent')}</Typography>
        {m.recent.map((e) => (
          <Box key={e.id} sx={{ py: 0.4, borderTop: '1px solid', borderColor: 'divider' }}>
            <Typography variant="body2">
              {t(`history.${e.action}`, e.action)}{e.item ? `: ${e.item.slice(0, 70)}` : ''}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {[e.by && t('monitor.by', { name: e.by }), fmtPlanDate(e.createdAt.slice(0, 10), false), e.text && `“${e.text.slice(0, 60)}”`, e.reason].filter(Boolean).join(' · ')}
            </Typography>
          </Box>
        ))}
      </Paper>
    </Box>
  );
}
