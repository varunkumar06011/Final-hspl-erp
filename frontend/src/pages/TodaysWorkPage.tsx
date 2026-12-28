import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Accordion, AccordionDetails, AccordionSummary, Alert, Box, Button, Chip, CircularProgress, Paper, Stack, TextField, Typography } from '@mui/material';
import { ExpandMore as ExpandIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { isPlanHead } from '@hospital-erp/shared';
import api from '../config/api';
import { useAuthStore } from '../stores/authStore';
import { useToast } from '../components/ToastProvider';
import SitePhotoUpload from '../components/siteplan/SitePhotoUpload';
import SiteWorkEntry, { ReportLines, invalidatePlanQueries, type Report } from '../components/siteplan/SiteWorkEntry';
import { apiError, fmtPlanDate } from '../utils/sitePlan';
import { useQueryClient } from '@tanstack/react-query';

interface Planned { key: string; code: string | null; name: string; floor: string | null; status: string; percent: number | null; critical: boolean; plannedStart: string | null; plannedFinish: string | null }
interface Sheet { today: string; hasPlan: boolean; planned: Planned[] }

/** Heads and admins: the typed entry and the plan. Supervisors get the photo screen instead (they see no task). */
export default function TodaysWorkPage() {
  const user = useAuthStore((s) => s.user);
  if (user && !isPlanHead(user.role, user.extraPermissions)) return <SitePhotoUpload />;
  return <TodaysWorkHeads />;
}

function TodaysWorkHeads() {
  const { t } = useTranslation('siteWork');
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const head = !!user && isPlanHead(user.role, user.extraPermissions);
  const sheet = useQuery({ queryKey: ['/site-work/today'], queryFn: async () => (await api.get('/site-work/today')).data.data as Sheet });
  const reports = useQuery({
    queryKey: ['/site-work/reports', sheet.data?.today],
    enabled: !!sheet.data?.today,
    queryFn: async () => (await api.get('/site-work/reports', { params: { date: sheet.data!.today } })).data.data as Report[],
  });
  const other = useQuery({
    queryKey: ['/site-work/other'],
    enabled: head,
    queryFn: async () => (await api.get('/site-work/other')).data.data as { id: string; phrase: string; reportDate: string; userName: string | null; reason: string | null }[],
  });

  if (sheet.isLoading) return <Box sx={{ p: 4, textAlign: 'center' }}><CircularProgress /></Box>;
  if (!sheet.data?.hasPlan) {
    return (
      <Box sx={{ p: 2, maxWidth: 720, mx: 'auto' }}>
        <Typography variant="h5" gutterBottom>{t('title')}</Typography>
        <Alert severity="info" action={<Button color="inherit" onClick={() => navigate('/site-plan')}>{t('noPlan')}</Button>}>{t('noPlan')}</Alert>
      </Box>
    );
  }

  return (
    <Box sx={{ p: { xs: 1.5, sm: 2 }, maxWidth: 720, mx: 'auto' }}>
      <Typography variant="h5">{t('title')}</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>{t('subtitle')} · {fmtPlanDate(sheet.data.today)}</Typography>

      <Stack direction="row" spacing={1} sx={{ mb: 1.5 }}>
        <Button variant="contained" fullWidth onClick={() => navigate('/site-plan?view=lookahead')}>{t('hub.lookAhead')}</Button>
        <Button variant="outlined" fullWidth onClick={() => navigate('/site-plan?view=photos')}>{t('hub.photos')}</Button>
      </Stack>
      <Accordion variant="outlined" disableGutters sx={{ mb: 1.5 }}>
        <AccordionSummary expandIcon={<ExpandIcon />}><Typography variant="body2">{t('hub.manual')}</Typography></AccordionSummary>
        <AccordionDetails>
          <PlannedToday planned={sheet.data.planned} />
          <SiteWorkEntry />
        </AccordionDetails>
      </Accordion>

      <Typography variant="overline" color="text.secondary">{t('list.mine')}</Typography>
      {reports.isLoading && <CircularProgress size={18} sx={{ ml: 1 }} />}
      {reports.data && reports.data.length === 0 && <Typography variant="body2" color="text.secondary">{t('list.empty')}</Typography>}
      <Stack spacing={1.5} sx={{ mt: 0.5 }}>
        {(reports.data ?? []).map((r) => (
          <Box key={r.id}>
            <Typography variant="caption" color="text.secondary">{r.userName ? `${r.userName} · ` : ''}{new Date(r.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</Typography>
            <ReportLines report={r} />
          </Box>
        ))}
      </Stack>

      {head && (
        <Box sx={{ mt: 3 }}>
          <Typography variant="overline" color="text.secondary">{t('other.title')}</Typography>
          {other.data && other.data.length === 0 && <Typography variant="body2" color="text.secondary">{t('other.empty')}</Typography>}
          <Stack spacing={0.5}>
            {(other.data ?? []).map((o) => (
              <Paper key={o.id} variant="outlined" sx={{ p: 1 }}>
                <Typography variant="body2">“{o.phrase}”</Typography>
                <Typography variant="caption" color="text.secondary">{t('other.by', { name: o.userName ?? '', date: fmtPlanDate(o.reportDate, false) })}</Typography>
              </Paper>
            ))}
          </Stack>
        </Box>
      )}
    </Box>
  );
}

/** "Planned today": three taps per item. Each tap saves at once and shows what was done, with Undo. */
function PlannedToday({ planned }: { planned: Planned[] }) {
  const { t } = useTranslation('siteWork');
  const toast = useToast();
  const qc = useQueryClient();
  const [done, setDone] = useState<Record<string, Report>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [notDoneFor, setNotDoneFor] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const tap = useMutation({
    mutationFn: async (v: { key: string; result: 'DONE' | 'PART' | 'NOT_DONE'; reason?: string }) => (await api.post('/site-work/reports/taps', { taps: [v] })).data.data as Report,
    onSuccess: (r, v) => setDone((d) => ({ ...d, [v.key]: r })),
    onError: (e) => toast.error(apiError(e, 'Could not save.')),
    onSettled: () => {
      setBusy(null);
      setNotDoneFor(null);
      setReason('');
      void invalidatePlanQueries(qc);
    },
  });
  const go = (key: string, result: 'DONE' | 'PART' | 'NOT_DONE', why?: string) => {
    setBusy(key);
    tap.mutate({ key, result, reason: why });
  };
  return (
    <Paper variant="outlined" sx={{ p: 1.5, mb: 2 }}>
      <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{t('planned.title')}</Typography>
      {planned.length === 0 && <Typography variant="body2" color="text.secondary">{t('planned.empty')}</Typography>}
      <Stack spacing={1} sx={{ mt: 0.5 }}>
        {planned.map((p) => (
          <Box key={p.key} sx={{ borderTop: '1px solid', borderColor: 'divider', pt: 1 }}>
            <Typography variant="caption" color="text.secondary">{[p.code, p.floor].filter(Boolean).join(' · ')}</Typography>
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography variant="body2" sx={{ fontWeight: 600 }}>{p.name}</Typography>
              {p.critical && <Chip size="small" color="error" variant="outlined" label={t('planned.critical')} />}
            </Stack>
            {done[p.key] ? (
              <Box sx={{ mt: 0.5 }}><ReportLines report={done[p.key]} onChange={(r) => setDone((d) => ({ ...d, [p.key]: r }))} /></Box>
            ) : (
              <>
                <Stack direction="row" spacing={1} sx={{ mt: 0.5 }}>
                  <Button size="small" variant="contained" color="success" disabled={busy === p.key} onClick={() => go(p.key, 'DONE')}>{t('planned.done')}</Button>
                  <Button size="small" variant="outlined" disabled={busy === p.key} onClick={() => go(p.key, 'PART')}>{t('planned.part')}</Button>
                  <Button size="small" variant="outlined" color="warning" disabled={busy === p.key} onClick={() => setNotDoneFor(notDoneFor === p.key ? null : p.key)}>{t('planned.notDone')}</Button>
                  {busy === p.key && <CircularProgress size={18} />}
                </Stack>
                {notDoneFor === p.key && (
                  <Stack direction="row" spacing={1} sx={{ mt: 0.75 }}>
                    <TextField size="small" fullWidth label={t('planned.reasonLabel')} value={reason} onChange={(e) => setReason(e.target.value.slice(0, 80))} />
                    <Button size="small" variant="contained" color="warning" disabled={busy === p.key} onClick={() => go(p.key, 'NOT_DONE', reason.trim() || undefined)}>{t('planned.notDone')}</Button>
                  </Stack>
                )}
              </>
            )}
          </Box>
        ))}
      </Stack>
    </Paper>
  );
}
