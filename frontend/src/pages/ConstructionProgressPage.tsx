import { Alert, Box, Card, CardContent, CircularProgress, Stack, Typography } from '@mui/material';
import {
  CheckCircle as DoneIcon,
  Construction as NowIcon,
  History as YesterdayIcon,
} from '@mui/icons-material';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import ProgressAiCard from '../components/ProgressAiCard';
import RefreshButton from '../components/RefreshButton';
import api, { extractErrorMessage } from '../config/api';
import { dateLocale } from '../i18n';
import { buildProgress, daysBetween, indiaDay, type ProgressPhoto } from '../utils/constructionProgress';

/** Every page of the photo list, so the story starts from the first day. */
async function fetchAllPhotos(): Promise<ProgressPhoto[]> {
  const out: ProgressPhoto[] = [];
  for (let page = 1; ; page++) {
    const res = (await api.get('/photos', { params: { page, pageSize: 500 } })).data as {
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
 * "Construction Progress": words only, no photos, so someone who is not at the
 * site can read what is going on. It is built from what is typed on Site Photos.
 */
export default function ConstructionProgressPage() {
  const { t } = useTranslation('progress');
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['/photos', 'progress'],
    queryFn: fetchAllPhotos,
  });

  const today = indiaDay(new Date());
  const { summary, days, latest, todayWork, yesterday, yesterdayWork, withoutText } = buildProgress(data ?? [], today);
  const age = latest ? daysBetween(latest.day, today) : 0;
  const when = age === 1 ? t('yesterdayWord') : t('daysAgo', { count: age });

  return (
    <Box sx={{ maxWidth: 1400 }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, gap: 1 }}>
        <Typography variant="h5" fontWeight={600} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' } }}>
          {t('title')}
        </Typography>
        <RefreshButton onClick={() => refetch()} />
      </Box>

      {error ? (
        <Alert severity="error">{extractErrorMessage(error)}</Alert>
      ) : isLoading ? (
        <Box sx={{ py: 6, textAlign: 'center' }}><CircularProgress size={32} /></Box>
      ) : (
        // Left half: the written progress. Right half: the AI's reading of it (stacked on a phone).
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' }, gap: 2, alignItems: 'start' }}>
          <Stack spacing={2}>
            <Card sx={{ border: 2, borderColor: todayWork ? 'primary.main' : 'warning.main' }}>
              <CardContent>
                <Heading
                  icon={<NowIcon color={todayWork ? 'primary' : 'warning'} />}
                  text={t('todayTitle', { date: showDate(today) })}
                />
                {todayWork ? (
                  todayWork.works.map((work) => (
                    <Typography key={work} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' }, fontWeight: 600 }}>
                      {work}
                    </Typography>
                  ))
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
                  yesterdayWork.works.map((work) => (
                    <Typography key={work} sx={{ fontSize: '1.1rem' }}>{work}</Typography>
                  ))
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
                    <Box sx={{ bgcolor: 'action.hover', borderRadius: 1, p: 1.5, mb: 2 }}>
                      <Typography variant="body2" color="text.secondary">{t('inShort')}</Typography>
                      <Typography sx={{ fontSize: '1.1rem' }}>{summary}</Typography>
                    </Box>
                    <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                      {t('startedOn', { date: showDate(days[0].day), count: days.length })}
                    </Typography>
                    {days.map((d) => (
                      <Box
                        key={d.day}
                        sx={{
                          display: 'flex',
                          flexDirection: { xs: 'column', sm: 'row' },
                          gap: { xs: 0.25, sm: 2 },
                          py: 1.25,
                          borderTop: 1,
                          borderColor: 'divider',
                        }}
                      >
                        <Typography fontWeight={600} sx={{ width: { sm: 130 }, flexShrink: 0 }}>
                          {showDate(d.day)}
                        </Typography>
                        <Box sx={{ minWidth: 0 }}>
                          {d.works.map((work) => (
                            <Typography key={work}>{work}</Typography>
                          ))}
                        </Box>
                      </Box>
                    ))}
                  </>
                )}
              </CardContent>
            </Card>

            {withoutText > 0 && <Alert severity="info">{t('withoutText', { count: withoutText })}</Alert>}
          </Stack>
          <ProgressAiCard />
        </Box>
      )}
    </Box>
  );
}
