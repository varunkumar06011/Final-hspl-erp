import { useState } from 'react';
import { Alert, Box, Button, Card, CardContent, CircularProgress, Stack, Typography } from '@mui/material';
import {
  CheckCircle as DoneIcon,
  Construction as NowIcon,
  History as YesterdayIcon,
  Upload as UploadIcon,
} from '@mui/icons-material';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Permission, canSeeProgressAi, hasPermission } from '@hospital-erp/shared';
import { useTranslation } from 'react-i18next';
import DayPhotos from '../components/DayPhotos';
import ProgressAiCard from '../components/ProgressAiCard';
import ProgressMonths from '../components/ProgressMonths';
import ProgressUpload from '../components/ProgressUpload';
import RefreshButton from '../components/RefreshButton';
import api, { extractErrorMessage } from '../config/api';
import { dateLocale } from '../i18n';
import { useAuthStore } from '../stores/authStore';
import { buildMonths, buildProgress, daysBetween, indiaDay, type ProgressPhoto } from '../utils/constructionProgress';
import { moduleSwitchedOff } from '../utils/moduleAccess';

/** Every page of the photo list, so the story starts from the first day. */
async function fetchAllPhotos(): Promise<ProgressPhoto[]> {
  const out: ProgressPhoto[] = [];
  for (let page = 1; ; page++) {
    const res = (await api.get('/progress-photos', { params: { page, pageSize: 500 } })).data as {
      data: ProgressPhoto[];
      pagination?: { totalPages: number };
    };
    out.push(...res.data);
    if (page >= (res.pagination?.totalPages ?? 1)) return out;
  }
}

const showDate = (day: string) =>
  new Date(`${day}T00:00:00`).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short', year: 'numeric' });

function Heading({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1, color: 'text.secondary' }}>
      {icon}
      <Typography variant="subtitle1" fontWeight={600}>{text}</Typography>
    </Stack>
  );
}

/**
 * "Construction Progress": the site's daily update, as the supervisor used to post it
 * in the WhatsApp group: each day's words and photos, newest first. It has its own
 * photos, never mixed with Site Photos. The AI card (supervisors and admins) has a
 * separate upload and reads only the photos given to it.
 */
export default function ConstructionProgressPage() {
  const { t } = useTranslation('progress');
  const user = useAuthStore((s) => s.user);
  const canUpload =
    !!user && hasPermission(user.role, Permission.UPLOAD_PHOTOS, user.extraPermissions) && !moduleSwitchedOff(user, 'constructionProgress');
  const showAi = !!user && canSeeProgressAi(user.role, user.directPermissions ?? user.extraPermissions);
  const [uploadOpen, setUploadOpen] = useState(false);
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ['/progress-photos', 'all'],
    queryFn: fetchAllPhotos,
  });

  const today = indiaDay(new Date());
  const { days, latest, todayWork, yesterday, yesterdayWork, withoutText } = buildProgress(data ?? [], today);
  const age = latest ? daysBetween(latest.day, today) : 0;
  const when = age === 1 ? t('yesterdayWord') : t('daysAgo', { count: age });

  return (
    <Box sx={{ maxWidth: 1400 }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, gap: 1 }}>
        <Typography variant="h5" fontWeight={600} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' } }}>
          {t('title')}
        </Typography>
        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
          <RefreshButton
            onClick={() => {
              queryClient.invalidateQueries({ queryKey: ['/progress-photos'] });
              queryClient.invalidateQueries({ queryKey: ['/progress-ai-photos'] });
              queryClient.invalidateQueries({ queryKey: ['/progress-ai'] });
            }}
          />
        </Box>
      </Box>

      {canUpload && (
        <ProgressUpload open={uploadOpen} onClose={() => setUploadOpen(false)} />
      )}

      {error ? (
        <Alert severity="error">{extractErrorMessage(error)}</Alert>
      ) : isLoading ? (
        <Box sx={{ py: 6, textAlign: 'center' }}><CircularProgress size={32} /></Box>
      ) : (
        // Left half: the written progress. Right half: the AI's reading of it (stacked on a phone).
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', md: showAi ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 900px)' },
            gap: 2,
            alignItems: 'start',
          }}
        >
          <Stack spacing={2}>
            <Card sx={{ border: 2, borderColor: todayWork ? 'primary.main' : 'warning.main' }}>
              <CardContent>
                <Heading
                  icon={<NowIcon color={todayWork ? 'primary' : 'warning'} />}
                  text={t('todayTitle', { date: showDate(today) })}
                />
                {canUpload && (
                  <Button fullWidth variant="outlined" startIcon={<UploadIcon />} onClick={() => setUploadOpen(true)} sx={{ mb: 1.5 }}>
                    {t('uploadPhoto')}
                  </Button>
                )}
                {todayWork ? (
                  <>
                    {todayWork.works.map((work) => (
                      <Typography key={work} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' }, fontWeight: 600 }}>
                        {work}
                      </Typography>
                    ))}
                    <DayPhotos photos={todayWork.photos} />
                  </>
                ) : latest ? (
                  // Nothing yet today: say so, and show the last thing heard from site.
                  <>
                    <Typography sx={{ fontSize: '1.1rem', color: 'warning.main' }}>{t('noToday')}</Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                      {t('lastReported', { date: showDate(latest.day), when })}
                    </Typography>
                    {latest.works.map((work) => (
                      <Typography key={work} sx={{ fontSize: '1.1rem' }}>{work}</Typography>
                    ))}
                    <DayPhotos photos={latest.photos} />
                  </>
                ) : (
                  <Typography color="text.secondary">{t('nothing')}</Typography>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent>
                <Heading icon={<YesterdayIcon />} text={t('yesterdayTitle', { date: showDate(yesterday) })} />
                {yesterdayWork ? (
                  <>
                    {yesterdayWork.works.map((work) => (
                      <Typography key={work} sx={{ fontSize: '1.1rem' }}>{work}</Typography>
                    ))}
                    <DayPhotos photos={yesterdayWork.photos} />
                  </>
                ) : (
                  <Typography color="text.secondary">{t('noYesterday')}</Typography>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent>
                <Heading icon={<DoneIcon color="success" />} text={t('soFar')} />
                {days.length === 0 ? (
                  <Typography color="text.secondary">{t('nothing')}</Typography>
                ) : (
                  <>
                    <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                      {t('startedOn', { date: showDate(days[0].day), count: days.length })}
                    </Typography>
                    <ProgressMonths months={buildMonths(days, today)} />
                  </>
                )}
              </CardContent>
            </Card>

            {withoutText > 0 && <Alert severity="info">{t('withoutText', { count: withoutText })}</Alert>}
          </Stack>
          {showAi && <ProgressAiCard />}
        </Box>
      )}
    </Box>
  );
}
