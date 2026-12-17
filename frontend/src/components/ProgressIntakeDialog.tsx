import { useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  Chip,
  CircularProgress,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Stack,
  Switch,
  FormControlLabel,
  Tab,
  Tabs,
  TextField,
  Typography,
} from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import { dateLocale } from '../i18n';
import ResponsiveDialog from './ResponsiveDialog';
import { SecureImage } from './SecureImage';

interface Props {
  open: boolean;
  onClose: () => void;
}

interface IntakeRow {
  id: string;
  source: string;
  sender: string | null;
  caption: string | null;
  takenAt: string;
  reason: string;
  detail: string | null;
  hasImage: boolean;
}
interface ExportJob {
  total: number;
  done: number;
  kept: number;
  review: number;
  ignored: number;
  duplicate: number;
  failed: number;
  finished: boolean;
}
interface IntakeSettings {
  configured: boolean;
  enabled: boolean;
  uploaderName: string | null;
  hasBridgeToken: boolean;
  cloudPhoneNumberId: string;
  cloudGroupId: string;
  cloudConfigured: boolean;
  aiConfigured: boolean;
  bridgeUrl: string;
}

const KEY = { summary: ['/progress-intake/summary'], review: ['/progress-intake', 'REVIEW'], settings: ['/progress-intake/settings'], job: ['/progress-intake/export/status'] };

/** Photos that arrive on their own (WhatsApp): the review list, the chat-export upload and the settings. */
export default function ProgressIntakeDialog({ open, onClose }: Props) {
  const { t } = useTranslation('progress');
  const [tab, setTab] = useState(0);
  return (
    <ResponsiveDialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{t('intake.title')}</DialogTitle>
      <DialogContent>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" sx={{ mb: 2 }}>
          <Tab label={t('intake.tabReview')} />
          <Tab label={t('intake.tabExport')} />
          <Tab label={t('intake.tabSettings')} />
        </Tabs>
        {tab === 0 && <ReviewTab />}
        {tab === 1 && <ExportTab />}
        {tab === 2 && <SettingsTab />}
        <Box sx={{ textAlign: 'right', mt: 2 }}>
          <Button onClick={onClose}>{t('close')}</Button>
        </Box>
      </DialogContent>
    </ResponsiveDialog>
  );
}

function ReviewTab() {
  const { t } = useTranslation('progress');
  const queryClient = useQueryClient();
  const [error, setError] = useState('');
  const { data: summary } = useQuery({ queryKey: KEY.summary, queryFn: async () => (await api.get('/progress-intake/summary')).data as { review: number; kept: number; ignored: number } });
  const { data, isLoading } = useQuery({ queryKey: KEY.review, queryFn: async () => (await api.get('/progress-intake', { params: { verdict: 'REVIEW' } })).data.data as IntakeRow[] });
  const decide = useMutation({
    mutationFn: async (v: { id: string; action: 'keep' | 'ignore' }) => api.post(`/progress-intake/${v.id}/${v.action}`),
    onMutate: () => setError(''),
    onError: (err) => setError(extractErrorMessage(err)),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/progress-intake'] });
      queryClient.invalidateQueries({ queryKey: ['/progress-stages'] });
      queryClient.invalidateQueries({ queryKey: ['/progress-photos'] });
    },
  });
  return (
    <Stack spacing={1.5}>
      {summary && (
        <Typography variant="body2" color="text.secondary">
          {t('intake.summary', { kept: summary.kept, ignored: summary.ignored })}
        </Typography>
      )}
      {error && <Alert severity="error">{error}</Alert>}
      {isLoading && <CircularProgress size={24} />}
      {data && data.length === 0 && <Alert severity="success">{t('intake.reviewEmpty')}</Alert>}
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1.5 }}>
        {data?.map((row) => (
          <Card key={row.id} variant="outlined" sx={{ p: 1.5 }}>
            <Stack direction="row" spacing={1.5}>
              {row.hasImage && <SecureImage route="progress-intake" id={row.id} alt="" sx={{ width: 110, height: 110, flexShrink: 0 }} />}
              <Stack spacing={0.5} sx={{ minWidth: 0 }}>
                <Chip size="small" color="warning" label={t(`intake.reason.${row.reason}`, { defaultValue: row.reason })} sx={{ alignSelf: 'flex-start' }} />
                {row.detail && <Typography variant="caption" color="text.secondary">{row.detail}</Typography>}
                {row.caption && <Typography variant="body2" sx={{ wordBreak: 'break-word' }}>{row.caption}</Typography>}
                <Typography variant="caption" color="text.secondary">
                  {[row.sender, new Date(row.takenAt).toLocaleString(dateLocale())].filter(Boolean).join(' · ')}
                </Typography>
              </Stack>
            </Stack>
            <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
              <Button size="small" variant="contained" disabled={decide.isPending} onClick={() => decide.mutate({ id: row.id, action: 'keep' })}>{t('intake.keep')}</Button>
              <Button size="small" color="inherit" disabled={decide.isPending} onClick={() => decide.mutate({ id: row.id, action: 'ignore' })}>{t('intake.ignore')}</Button>
            </Stack>
          </Card>
        ))}
      </Box>
    </Stack>
  );
}

function ExportTab() {
  const { t } = useTranslation('progress');
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const { data: job } = useQuery({
    queryKey: KEY.job,
    queryFn: async () => (await api.get('/progress-intake/export/status')).data as ExportJob | null,
    refetchInterval: (q) => (q.state.data && !q.state.data.finished ? 2000 : false),
  });
  const send = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append('file', file);
      return api.post('/progress-intake/export', form, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 0 });
    },
    onMutate: () => setError(''),
    onError: (err) => setError(extractErrorMessage(err)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: KEY.job }),
  });
  const running = !!job && !job.finished;
  return (
    <Stack spacing={1.5}>
      <Typography variant="body2">{t('intake.exportHelp')}</Typography>
      {error && <Alert severity="error">{error}</Alert>}
      <input ref={input} type="file" accept=".zip,application/zip" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) send.mutate(f); e.target.value = ''; }} />
      <Box>
        <Button variant="contained" disabled={send.isPending || running} onClick={() => input.current?.click()}>
          {send.isPending ? t('intake.exportSending') : t('intake.exportChoose')}
        </Button>
      </Box>
      {job && (
        <Box>
          <LinearProgress variant="determinate" value={job.total ? (job.done / job.total) * 100 : 100} sx={{ mb: 1 }} />
          <Typography variant="body2">
            {t(job.finished ? 'intake.exportDone' : 'intake.exportRunning', { done: job.done, total: job.total })}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {t('intake.exportCounts', { kept: job.kept, review: job.review, ignored: job.ignored, duplicate: job.duplicate, failed: job.failed })}
          </Typography>
        </Box>
      )}
    </Stack>
  );
}

function SettingsTab() {
  const { t } = useTranslation('progress');
  const queryClient = useQueryClient();
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const [form, setForm] = useState<{ cloudPhoneNumberId: string; cloudGroupId: string } | null>(null);
  const { data } = useQuery({ queryKey: KEY.settings, queryFn: async () => (await api.get('/progress-intake/settings')).data as IntakeSettings });
  const save = useMutation({
    mutationFn: async (body: Record<string, unknown>) => api.put('/progress-intake/settings', body),
    onMutate: () => setError(''),
    onError: (err) => setError(extractErrorMessage(err)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: KEY.settings }),
  });
  const makeToken = useMutation({
    mutationFn: async () => (await api.post('/progress-intake/settings/bridge-token')).data.token as string,
    onMutate: () => setError(''),
    onSuccess: setToken,
    onError: (err) => setError(extractErrorMessage(err)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: KEY.settings }),
  });
  if (!data) return <CircularProgress size={24} />;
  const values = form ?? { cloudPhoneNumberId: data.cloudPhoneNumberId, cloudGroupId: data.cloudGroupId };
  return (
    <Stack spacing={2}>
      {error && <Alert severity="error">{error}</Alert>}
      {!data.aiConfigured && <Alert severity="warning">{t('intake.noAi')}</Alert>}
      <FormControlLabel
        control={<Switch checked={data.enabled} onChange={(_, v) => save.mutate({ enabled: v })} />}
        label={t('intake.enabled')}
      />
      <Typography variant="caption" color="text.secondary">
        {data.uploaderName ? t('intake.uploader', { name: data.uploaderName }) : t('intake.uploaderFirst')}
      </Typography>

      <Box>
        <Typography variant="subtitle2">{t('intake.optionA')}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('intake.optionAHelp')}</Typography>
        {!data.cloudConfigured && <Alert severity="info" sx={{ mb: 1 }}>{t('intake.cloudNotConfigured')}</Alert>}
        <Stack spacing={1}>
          <TextField size="small" label={t('intake.phoneNumberId')} value={values.cloudPhoneNumberId} onChange={(e) => setForm({ ...values, cloudPhoneNumberId: e.target.value })} />
          <TextField size="small" label={t('intake.groupId')} value={values.cloudGroupId} onChange={(e) => setForm({ ...values, cloudGroupId: e.target.value })} />
          <Box>
            <Button size="small" variant="outlined" disabled={!form || save.isPending} onClick={() => save.mutate(form!, { onSuccess: () => setForm(null) })}>{t('save')}</Button>
          </Box>
        </Stack>
      </Box>

      <Box>
        <Typography variant="subtitle2">{t('intake.optionB')}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('intake.optionBHelp')}</Typography>
        <Stack spacing={1}>
          <TextField size="small" label={t('intake.bridgeUrl')} value={data.bridgeUrl} InputProps={{ readOnly: true }} />
          {token && (
            <Alert severity="success">
              {t('intake.tokenOnce')}
              <Box component="code" sx={{ display: 'block', wordBreak: 'break-all', mt: 0.5 }}>{token}</Box>
            </Alert>
          )}
          <Box>
            <Button size="small" variant="outlined" disabled={makeToken.isPending} onClick={() => { if (!data.hasBridgeToken || window.confirm(t('intake.tokenReplace'))) makeToken.mutate(); }}>
              {data.hasBridgeToken ? t('intake.tokenNew') : t('intake.tokenMake')}
            </Button>
          </Box>
        </Stack>
      </Box>
    </Stack>
  );
}
