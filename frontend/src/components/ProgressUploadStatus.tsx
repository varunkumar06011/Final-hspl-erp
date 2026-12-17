import { Alert, Box, Button, Card, CardContent, LinearProgress, Stack, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { useProgressUploads } from '../utils/progressUploads';

/** Progress of the photos going up in the background; failed ones can be retried. */
export default function ProgressUploadStatus() {
  const { t } = useTranslation('progress');
  const jobs = useProgressUploads((s) => s.jobs);
  const retryFailed = useProgressUploads((s) => s.retryFailed);
  const clearFinished = useProgressUploads((s) => s.clearFinished);
  if (!jobs.length) return null;

  const done = jobs.filter((j) => j.state === 'done').length;
  const failed = jobs.filter((j) => j.state === 'failed');
  const busy = jobs.length - done - failed.length;

  return (
    <Card sx={{ mb: 2 }}>
      <CardContent>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} flexWrap="wrap">
          <Typography fontWeight={600}>
            {busy > 0 ? t('uploadingProgress', { done, total: jobs.length }) : t('uploadFinished', { done, total: jobs.length })}
          </Typography>
          {busy === 0 && <Button size="small" onClick={clearFinished}>{t('dismiss')}</Button>}
        </Stack>
        <LinearProgress variant="determinate" value={(done / jobs.length) * 100} sx={{ my: 1, height: 8, borderRadius: 4 }} />
        {busy > 0 && <Typography variant="caption" color="text.secondary">{t('keepOpenHint')}</Typography>}
        {failed.length > 0 && (
          <Alert
            severity="error"
            sx={{ mt: 1 }}
            action={<Button color="inherit" size="small" onClick={retryFailed}>{t('retry')}</Button>}
          >
            <Box>{t('failedCount', { count: failed.length })}</Box>
            <Typography variant="caption">{failed[0].error}</Typography>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}
