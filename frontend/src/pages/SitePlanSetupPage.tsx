import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  MenuItem,
  Paper,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { useTranslation } from 'react-i18next';
import { canAdminSitePlan } from '@hospital-erp/shared';
import api from '../config/api';
import { useAuthStore } from '../stores/authStore';
import { useToast } from '../components/ToastProvider';
import { apiError, fmtPlanDate, STATUS_COLOR } from '../utils/sitePlan';
import { invalidatePlanQueries } from '../components/siteplan/SiteWorkEntry';

interface Preview {
  validation: { ok: boolean; errors: string[]; counts: { activities: number; links: number; checks: number; blocks: number; critical?: number } };
  diff: { created: string[]; updated: string[]; unchanged: string[]; notInFile: string[]; linksAdded: number; linksRemoved: number; linksChanged: number } | null;
  firstImport: boolean;
}
interface Row {
  key: string; code: string | null; name: string; floor: string | null; status: 'NOT_STARTED' | 'IN_PROGRESS' | 'DONE'; confirmOnSite: boolean;
  actualStart: string | null; actualFinish: string | null; remainingDays: number | null; forecastStart: string | null;
}
interface GoLive { today: string; tracking: boolean; trackingStartDate: string | null; marked: Row[]; next7: Row[] }

export default function SitePlanSetupPage() {
  const { t } = useTranslation('sitePlan');
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const toast = useToast();
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [planJson, setPlanJson] = useState<unknown>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const [confirmStart, setConfirmStart] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [reason, setReason] = useState('');
  const isAdmin = !!user && canAdminSitePlan(user.role, user.extraPermissions);

  const refresh = () => void invalidatePlanQueries(qc);
  const goLive = useQuery({ queryKey: ['/site-plan/go-live'], enabled: isAdmin, retry: false, queryFn: async () => (await api.get('/site-plan/go-live')).data.data as GoLive });

  const previewM = useMutation({
    mutationFn: async (plan: unknown) => (await api.post('/site-plan/import/preview', { plan })).data.data as Preview,
    onSuccess: setPreview,
    onError: (e) => setError(apiError(e, t('setupPage.readError'))),
  });
  const importM = useMutation({
    mutationFn: async () => (await api.post('/site-plan/import', { plan: planJson })).data,
    onSuccess: () => {
      toast.success(t('setupPage.imported'));
      setPreview(null);
      setPlanJson(null);
    },
    onError: (e) => setError(apiError(e, t('setupPage.readError'))),
    onSettled: refresh,
  });
  const startM = useMutation({
    mutationFn: async () => (await api.post('/site-plan/tracking/start')).data,
    onSuccess: () => toast.success(t('setupPage.started')),
    onError: (e) => toast.error(apiError(e, 'Could not start.')),
    onSettled: () => {
      setConfirmStart(false);
      refresh();
    },
  });
  const resetM = useMutation({
    mutationFn: async (why: string) => (await api.post('/site-plan/tracking/reset', { reason: why })).data,
    onSuccess: () => {
      toast.success(t('setupPage.resetDone'));
      setResetOpen(false);
      setReason('');
    },
    onError: (e) => toast.error(apiError(e, 'Could not reset.')),
    onSettled: refresh,
  });

  if (!isAdmin) return <Alert severity="warning" sx={{ m: 2 }}>{t('setupPage.adminOnly')}</Alert>;

  const onFile = async (file: File | undefined) => {
    setError('');
    setPreview(null);
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      setPlanJson(parsed);
      previewM.mutate(parsed);
    } catch {
      setError(t('setupPage.readError'));
    }
  };

  const c = preview?.validation.counts;
  return (
    <Box sx={{ p: { xs: 1.5, sm: 2 }, maxWidth: 900, mx: 'auto' }}>
      <Button size="small" onClick={() => navigate('/site-plan')}>{t('setupPage.back')}</Button>
      <Typography variant="h5" sx={{ mb: 1.5 }}>{t('setup')}</Typography>

      <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{t('setupPage.importTitle')}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('setupPage.importHelp')}</Typography>
        <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
        <Button variant="outlined" onClick={() => fileRef.current?.click()} disabled={previewM.isPending || importM.isPending}>{t('setupPage.chooseFile')}</Button>
        {previewM.isPending && <CircularProgress size={20} sx={{ ml: 2 }} />}
        {error && <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert>}
        {preview && !preview.validation.ok && (
          <Alert severity="error" sx={{ mt: 1 }}>
            <Typography variant="body2">{t('setupPage.errors')}</Typography>
            {preview.validation.errors.map((m) => <Typography key={m} variant="body2">- {m}</Typography>)}
          </Alert>
        )}
        {preview?.validation.ok && c && (
          <Alert severity="success" sx={{ mt: 1 }}>
            <Typography variant="body2">{t('setupPage.counts', { activities: c.activities, links: c.links, checks: c.checks, critical: c.critical ?? 0 })}</Typography>
            {preview.diff && (
              <>
                <Typography variant="body2">{t('setupPage.diff', { created: preview.diff.created.length, updated: preview.diff.updated.length, unchanged: preview.diff.unchanged.length })}</Typography>
                <Typography variant="body2">{t('setupPage.diffLinks', { added: preview.diff.linksAdded, removed: preview.diff.linksRemoved })}</Typography>
                {preview.diff.notInFile.length > 0 && <Typography variant="body2">{t('setupPage.notInFile', { count: preview.diff.notInFile.length })}</Typography>}
              </>
            )}
            <Typography variant="body2">{t('setupPage.keepsProgress')}</Typography>
            <Button sx={{ mt: 1 }} variant="contained" disabled={importM.isPending} onClick={() => importM.mutate()}>
              {importM.isPending ? t('setupPage.importing') : t('setupPage.confirmImport')}
            </Button>
          </Alert>
        )}
      </Paper>

      {goLive.data && (
        <>
          <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{t('setupPage.goLiveTitle')}</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('setupPage.goLiveHelp')}</Typography>
            <Typography variant="subtitle2">{t('setupPage.marked')} ({goLive.data.marked.length})</Typography>
            {goLive.data.marked.length === 0 && <Typography variant="body2" color="text.secondary">{t('setupPage.none')}</Typography>}
            <Stack spacing={1} sx={{ mb: 2, mt: 0.5 }}>
              {goLive.data.marked.map((r) => <CorrectRow key={r.key} row={r} today={goLive.data.today} onSaved={refresh} />)}
            </Stack>
            <Typography variant="subtitle2">{t('setupPage.next7')} ({goLive.data.next7.length})</Typography>
            {goLive.data.next7.length === 0 && <Typography variant="body2" color="text.secondary">{t('setupPage.none')}</Typography>}
            <Stack spacing={1} sx={{ mt: 0.5 }}>
              {goLive.data.next7.map((r) => <CorrectRow key={r.key} row={r} today={goLive.data.today} onSaved={refresh} />)}
            </Stack>
          </Paper>

          <Paper variant="outlined" sx={{ p: 2 }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{t('setupPage.trackingTitle')}</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('setupPage.trackingHelp')}</Typography>
            {goLive.data.tracking ? (
              <>
                <Alert severity="success">{t('setupPage.trackingSince', { date: fmtPlanDate(goLive.data.trackingStartDate) })}</Alert>
                <Button sx={{ mt: 1 }} color="warning" variant="outlined" onClick={() => setResetOpen(true)}>{t('setupPage.reset')}</Button>
              </>
            ) : (
              <Button variant="contained" onClick={() => setConfirmStart(true)}>{t('setupPage.startTracking')}</Button>
            )}
          </Paper>
        </>
      )}

      <Dialog open={confirmStart} onClose={() => setConfirmStart(false)}>
        <DialogContent><DialogContentText>{t('setupPage.startConfirm')}</DialogContentText></DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmStart(false)}>{t('setupPage.cancel')}</Button>
          <Button variant="contained" disabled={startM.isPending} onClick={() => startM.mutate()}>{startM.isPending ? t('setupPage.starting') : t('setupPage.yes')}</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={resetOpen} onClose={() => setResetOpen(false)} fullWidth maxWidth="xs">
        <DialogTitle>{t('setupPage.resetTitle')}</DialogTitle>
        <DialogContent>
          <DialogContentText sx={{ mb: 1 }}>{t('setupPage.resetHelp')}</DialogContentText>
          <TextField autoFocus fullWidth label={t('setupPage.reason')} value={reason} onChange={(e) => setReason(e.target.value)} error={reason.length > 0 && reason.trim().length < 5} helperText={reason.length > 0 && reason.trim().length < 5 ? t('setupPage.reasonShort') : ' '} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setResetOpen(false)}>{t('setupPage.cancel')}</Button>
          <Button variant="contained" color="warning" disabled={reason.trim().length < 5 || resetM.isPending} onClick={() => resetM.mutate(reason.trim())}>{t('setupPage.reset')}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

function CorrectRow({ row, today, onSaved }: { row: Row; today: string; onSaved: () => void }) {
  const { t } = useTranslation('sitePlan');
  const toast = useToast();
  const [status, setStatus] = useState(row.status);
  const [start, setStart] = useState(row.actualStart ?? '');
  const [finish, setFinish] = useState(row.actualFinish ?? '');
  const [left, setLeft] = useState(row.remainingDays == null ? '' : String(row.remainingDays));
  const save = useMutation({
    mutationFn: async () =>
      (
        await api.patch(`/site-plan/activities/${encodeURIComponent(row.key)}`, {
          status,
          actualStart: status === 'NOT_STARTED' ? null : start || null,
          actualFinish: status === 'DONE' ? finish || null : null,
          remainingDays: status === 'IN_PROGRESS' && left !== '' ? Number(left) : null,
        })
      ).data,
    onSuccess: () => toast.success(t('item.saved')),
    onError: (e) => toast.error(apiError(e, 'Could not save.')),
    onSettled: onSaved,
  });
  return (
    <Paper variant="outlined" sx={{ p: 1, bgcolor: row.confirmOnSite ? 'warning.light' : undefined }}>
      <Typography variant="caption" color="text.secondary">{[row.code, row.floor].filter(Boolean).join(' · ')}</Typography>
      <Typography variant="body2" sx={{ fontWeight: 600 }}>{row.name}</Typography>
      {row.confirmOnSite && <Chip size="small" color="warning" label={t('setupPage.confirmedFlag')} sx={{ mb: 0.5 }} />}
      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mt: 0.5 }}>
        <TextField size="small" select value={status} onChange={(e) => setStatus(e.target.value as Row['status'])} sx={{ minWidth: 150 }}>
          {(['NOT_STARTED', 'IN_PROGRESS', 'DONE'] as const).map((s) => <MenuItem key={s} value={s}>{t(`status.${s}`)}</MenuItem>)}
        </TextField>
        {status !== 'NOT_STARTED' && <TextField size="small" type="date" label={t('setupPage.startDate')} value={start} onChange={(e) => setStart(e.target.value)} InputLabelProps={{ shrink: true }} inputProps={{ max: today }} />}
        {status === 'DONE' && <TextField size="small" type="date" label={t('setupPage.finishDate')} value={finish} onChange={(e) => setFinish(e.target.value)} InputLabelProps={{ shrink: true }} inputProps={{ max: today }} />}
        {status === 'IN_PROGRESS' && <TextField size="small" type="number" label={t('setupPage.daysLeft')} value={left} onChange={(e) => setLeft(e.target.value)} sx={{ width: 110 }} inputProps={{ min: 0 }} />}
        <Button size="small" variant={row.confirmOnSite ? 'contained' : 'outlined'} disabled={save.isPending} onClick={() => save.mutate()}>
          {status === row.status && row.confirmOnSite ? t('setupPage.confirmRow') : t('setupPage.saveRow')}
        </Button>
        <Chip size="small" color={STATUS_COLOR[row.status]} label={t(`status.${row.status}`)} />
      </Stack>
    </Paper>
  );
}
