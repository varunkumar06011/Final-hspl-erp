import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Box, Button, Chip, CircularProgress, MenuItem, Paper, Stack, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import AttachmentUpload from '../AttachmentUpload';
import { useToast } from '../ToastProvider';
import { apiError, fmtPlanDate } from '../../utils/sitePlan';
import { invalidatePlanQueries } from './SiteWorkEntry';

interface Row {
  id: string; reportDate: string; floor: string; area: string | null; workType: string; photoCount: number; createdAt: string;
  status: 'CHECKING' | 'APPLIED' | 'REVIEW' | 'NO_CHANGE' | 'REJECTED' | 'FAILED'; note: string | null; by: string; reviewReason: string | null; percent: number | null; needsSignoff: boolean;
  suggestedKey: string | null; suggestedName: string | null; suggestedCurrent: number | null; candidates: { key: string; name: string }[]; reviewNote: string | null;
}

function Card({ r }: { r: Row }) {
  const { t } = useTranslation('sitePlan');
  const { t: tp } = useTranslation('sitePhotos');
  const toast = useToast();
  const qc = useQueryClient();
  const [key, setKey] = useState(r.suggestedKey ?? '');
  const [pct, setPct] = useState(r.percent ? String(r.percent) : '');
  const [note, setNote] = useState('');
  const done = () => { qc.invalidateQueries({ queryKey: ['/site-plan/photos'] }); qc.invalidateQueries({ queryKey: ['/site-plan/look-ahead'] }); invalidatePlanQueries(qc); };
  const call = (path: string, body?: unknown) => ({
    mutationFn: async () => (await api.post(`/site-plan/photos/${r.id}/${path}`, body)).data,
    onSuccess: () => { toast.success(t('photoReview.done')); done(); },
    onError: (e: unknown) => toast.error(apiError(e, t('photoReview.failed'))),
  });
  const apply = useMutation(call('review', { decision: 'APPLY', key: key || null, percent: pct ? Number(pct) : null, note: note || null }));
  const reject = useMutation(call('review', { decision: 'REJECT', note: note || null }));
  const reread = useMutation(call('reassess'));
  const undo = useMutation(call('undo'));
  const busy = apply.isPending || reject.isPending || reread.isPending || undo.isPending;
  const choices = r.candidates.some((c) => c.key === r.suggestedKey) || !r.suggestedKey ? r.candidates : [{ key: r.suggestedKey, name: r.suggestedName ?? r.suggestedKey }, ...r.candidates];

  return (
    <Paper variant="outlined" sx={{ p: 1.25 }}>
      <Stack direction="row" justifyContent="space-between" alignItems="flex-start" spacing={1}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>{tp(`workTypes.${r.workType}`)} · {tp(`floors.${r.floor}`)}{r.area ? ` · ${r.area}` : ''}</Typography>
          <Typography variant="caption" color="text.secondary">{fmtPlanDate(r.reportDate)} · {t('photoReview.by', { name: r.by })} · {r.photoCount}</Typography>
        </Box>
        {r.status === 'APPLIED' && <Chip size="small" color="success" label={t('photoReview.applied')} />}
        {r.status === 'REVIEW' && <Chip size="small" color="warning" label={r.reviewReason ? t(`photoReview.reasons.${r.reviewReason}`) : t('photoReview.waiting')} />}
        {r.status === 'NO_CHANGE' && <Chip size="small" variant="outlined" label={t('photoReview.noChange')} />}
        {r.status === 'REJECTED' && <Chip size="small" variant="outlined" color="error" label={t('photoReview.rejected')} />}
        {(r.status === 'CHECKING' || r.status === 'FAILED') && <Chip size="small" variant="outlined" label={t('photoReview.received')} />}
      </Stack>
      {r.note && <Typography variant="body2" sx={{ mt: 0.5 }}>{r.note}</Typography>}
      <Box sx={{ mt: 0.5 }}><AttachmentUpload entityType="SITE_PLAN_PHOTO" entityId={r.id} /></Box>

      {r.percent != null && <Typography variant="body2" sx={{ mt: 0.5 }}>{t('photoReview.aiPercent', { percent: r.percent })}</Typography>}
      {r.needsSignoff && <Alert severity="info" sx={{ mt: 0.5, py: 0 }}>{t('photoReview.signoff')}</Alert>}

      {r.status === 'APPLIED' && (
        <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mt: 0.5 }} spacing={1}>
          <Typography variant="body2">{t('photoReview.appliedLine', { name: r.suggestedName ?? r.suggestedKey, percent: r.percent ?? 0 })}</Typography>
          <Button size="small" color="inherit" disabled={busy} onClick={() => undo.mutate()}>{t('photoReview.undo')}</Button>
        </Stack>
      )}

      {(r.status === 'REVIEW' || r.status === 'FAILED') && (
        <Stack spacing={1} sx={{ mt: 1 }}>
          <TextField select size="small" label={t('photoReview.item')} value={key} onChange={(e) => setKey(e.target.value)} fullWidth>
            <MenuItem value="">{t('photoReview.none')}</MenuItem>
            {choices.map((c) => <MenuItem key={c.key} value={c.key}>{c.name}</MenuItem>)}
          </TextField>
          <Stack direction="row" spacing={1}>
            <TextField size="small" type="number" label={t('photoReview.percent')} value={pct} onChange={(e) => setPct(e.target.value)} inputProps={{ min: 1, max: 100 }} sx={{ width: 120 }} />
            <TextField size="small" label={t('photoReview.note')} value={note} onChange={(e) => setNote(e.target.value)} inputProps={{ maxLength: 300 }} fullWidth />
          </Stack>
          <Stack direction="row" spacing={1}>
            <Button size="small" variant="contained" disabled={busy || !key || !pct} onClick={() => apply.mutate()}>{t('photoReview.apply')}</Button>
            <Button size="small" variant="outlined" color="error" disabled={busy} onClick={() => reject.mutate()}>{t('photoReview.reject')}</Button>
            <Button size="small" color="inherit" disabled={busy} onClick={() => reread.mutate()}>{t('photoReview.reread')}</Button>
          </Stack>
        </Stack>
      )}
      {r.status === 'REJECTED' && r.reviewNote && <Typography variant="caption" color="text.secondary">{r.reviewNote}</Typography>}
    </Paper>
  );
}

/** Photos sent by supervisors: what needs a decision, and what the AI already applied (with Undo). */
export default function PhotoReviewView() {
  const { t } = useTranslation('sitePlan');
  const [tab, setTab] = useState<'waiting' | 'applied' | 'all'>('waiting');
  const q = useQuery({ queryKey: ['/site-plan/photos'], refetchInterval: 60_000, queryFn: async () => (await api.get('/site-plan/photos')).data.data as Row[] });
  if (q.isLoading) return <CircularProgress size={22} />;
  const rows = (q.data ?? []).filter((r) => (tab === 'waiting' ? r.status === 'REVIEW' || r.status === 'FAILED' || r.status === 'CHECKING' : tab === 'applied' ? r.status === 'APPLIED' : true));
  return (
    <Box>
      <ToggleButtonGroup exclusive size="small" value={tab} onChange={(_e, v) => v && setTab(v)} sx={{ mb: 1 }}>
        {(['waiting', 'applied', 'all'] as const).map((k) => <ToggleButton key={k} value={k} sx={{ textTransform: 'none' }}>{t(`photoReview.${k}`)}</ToggleButton>)}
      </ToggleButtonGroup>
      {rows.length === 0 && <Typography variant="body2" color="text.secondary">{t('photoReview.empty')}</Typography>}
      <Stack spacing={1}>{rows.map((r) => <Card key={r.id} r={r} />)}</Stack>
    </Box>
  );
}
