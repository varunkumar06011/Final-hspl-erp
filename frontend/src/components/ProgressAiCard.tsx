import { useState } from 'react';
import { Alert, Box, Button, Card, CardContent, Chip, CircularProgress, Stack, Typography } from '@mui/material';
import {
  AutoAwesome as AiIcon,
  CheckCircle as DoneIcon,
  Construction as NowIcon,
  Lightbulb as NextIcon,
  Upload as UploadIcon,
} from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import { dateLocale } from '../i18n';
import AiPhotoUpload from './AiPhotoUpload';
import DayPhotos from './DayPhotos';

interface ProgressAi {
  configured: boolean;
  photos: number;
  unread: number;
  result: {
    summary: string;
    stage: string;
    areas: { name: string; status: 'DONE' | 'IN_PROGRESS'; note: string }[];
    next: { step: string; why: string }[];
    watch: string[];
  } | null;
  generatedAt: string | null;
  stale: boolean;
}

function Column({
  icon,
  title,
  color,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  color: string;
  children: React.ReactNode;
}) {
  return (
    <Box sx={{ flex: 1, minWidth: 0, border: 1, borderColor: color, borderRadius: 1, p: 1.5 }}>
      <Stack direction="row" spacing={0.75} alignItems="center" sx={{ mb: 1, color }}>
        {icon}
        <Typography variant="subtitle2" fontWeight={700}>{title}</Typography>
      </Stack>
      {children}
    </Box>
  );
}

/**
 * Construction Progress, AI part: it has its own photo upload, and the server's AI looks
 * at those photos (not at Daily Progress) to say where the work is and what usually comes
 * next. Pressing Update asks again; the answer is reused when no photo is new.
 */
export default function ProgressAiCard() {
  const { t, i18n } = useTranslation('progress');
  const queryClient = useQueryClient();
  const lang = i18n.language?.startsWith('te') ? 'te' : 'en';
  const key = ['/progress-ai', lang];

  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: async () => (await api.get('/progress-ai', { params: { lang } })).data as ProgressAi,
  });
  const update = useMutation({
    mutationFn: async () => (await api.post('/progress-ai', { lang })).data as ProgressAi,
    onSuccess: (fresh) => queryClient.setQueryData(key, fresh),
    // What the AI saw in each photo may be new, even if the answer then failed.
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['/progress-ai-photos'] }),
  });
  const [uploadOpen, setUploadOpen] = useState(false);
  const { data: aiPhotos } = useQuery({
    queryKey: ['/progress-ai-photos'],
    queryFn: async () => (await api.get('/progress-ai/photos')).data.data as { id: string; takenAt: string; caption: string | null; aiNote: string | null }[],
  });
  const thumbs = (aiPhotos ?? []).map((p) => ({
    id: p.id,
    caption: p.caption || p.aiNote || new Date(p.takenAt).toLocaleDateString(dateLocale()),
  }));

  const result = data?.result ?? null;
  const done = result?.areas.filter((a) => a.status === 'DONE') ?? [];
  const going = result?.areas.filter((a) => a.status === 'IN_PROGRESS') ?? [];

  return (
    <Card>
      <CardContent>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ mb: 1 }}>
          <Stack direction="row" spacing={1} alignItems="center" sx={{ color: 'text.secondary', minWidth: 0 }}>
            <AiIcon color="secondary" />
            <Typography variant="subtitle1" fontWeight={600}>{t('aiTitle')}</Typography>
          </Stack>
          <Button
            size="small"
            variant="contained"
            onClick={() => update.mutate()}
            disabled={update.isPending || isLoading || data?.configured === false || data?.photos === 0}
            startIcon={update.isPending ? <CircularProgress size={16} color="inherit" /> : <AiIcon />}
          >
            {update.isPending ? t('aiUpdating') : result ? t('aiUpdate') : t('aiAsk')}
          </Button>
        </Stack>

        <Box sx={{ mb: 1.5 }}>
          <Button fullWidth variant="outlined" startIcon={<UploadIcon />} onClick={() => setUploadOpen(true)}>
            {t('aiUpload')}
          </Button>
          <DayPhotos photos={thumbs} route="progress-ai/photos" />
        </Box>
        <AiPhotoUpload open={uploadOpen} onClose={() => setUploadOpen(false)} />

        {update.isError && <Alert severity="error" sx={{ mb: 1 }}>{extractErrorMessage(update.error)}</Alert>}

        {isLoading ? (
          <Box sx={{ py: 3, textAlign: 'center' }}><CircularProgress size={24} /></Box>
        ) : data?.configured === false && !result ? (
          <Typography color="text.secondary">{t('aiNotConfigured')}</Typography>
        ) : data?.photos === 0 ? (
          <Typography color="text.secondary">{t('aiNoNotes')}</Typography>
        ) : !result ? (
          <Typography color="text.secondary">{t('aiHint')}</Typography>
        ) : (
          <Stack spacing={1.5}>
            {data?.stale && <Alert severity="info">{t('aiStale')}</Alert>}

            <Typography sx={{ fontSize: '1.1rem' }}>{result.summary}</Typography>
            {result.stage && <Chip color="primary" icon={<NowIcon />} label={t('aiStage', { stage: result.stage })} sx={{ alignSelf: 'flex-start', height: 'auto', py: 0.5, '& .MuiChip-label': { whiteSpace: 'normal' } }} />}

            <Stack spacing={1.5}>
              <Column icon={<DoneIcon fontSize="small" />} title={t('aiDone')} color="#2e7d32">
                {done.length ? done.map((a) => (
                  <Box key={a.name} sx={{ mb: 1 }}>
                    <Typography fontWeight={600}>{a.name}</Typography>
                    {a.note && <Typography variant="body2" color="text.secondary">{a.note}</Typography>}
                  </Box>
                )) : <Typography variant="body2" color="text.secondary">—</Typography>}
              </Column>
              <Column icon={<NowIcon fontSize="small" />} title={t('aiNow')} color="#1565c0">
                {going.length ? going.map((a) => (
                  <Box key={a.name} sx={{ mb: 1 }}>
                    <Typography fontWeight={600}>{a.name}</Typography>
                    {a.note && <Typography variant="body2" color="text.secondary">{a.note}</Typography>}
                  </Box>
                )) : <Typography variant="body2" color="text.secondary">—</Typography>}
              </Column>
              <Column icon={<NextIcon fontSize="small" />} title={t('aiNext')} color="#ed6c02">
                {result.next.length ? result.next.map((n, i) => (
                  <Box key={n.step} sx={{ mb: 1 }}>
                    <Typography fontWeight={600}>{i + 1}. {n.step}</Typography>
                    {n.why && <Typography variant="body2" color="text.secondary">{n.why}</Typography>}
                  </Box>
                )) : <Typography variant="body2" color="text.secondary">—</Typography>}
              </Column>
            </Stack>

            {result.watch.length > 0 && (
              <Alert severity="warning">
                <Typography variant="subtitle2" fontWeight={700}>{t('aiWatch')}</Typography>
                {result.watch.map((w) => <Typography key={w} variant="body2">{w}</Typography>)}
              </Alert>
            )}

            <Typography variant="caption" color="text.secondary">
              {t('aiFooter', {
                when: data?.generatedAt ? new Date(data.generatedAt).toLocaleString(dateLocale()) : '',
                count: (data?.photos ?? 0) - (data?.unread ?? 0),
              })}
            </Typography>
          </Stack>
        )}
      </CardContent>
    </Card>
  );
}
