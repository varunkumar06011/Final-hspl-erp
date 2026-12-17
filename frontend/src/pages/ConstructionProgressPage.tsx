import { useState } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Badge,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  LinearProgress,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { AddAPhoto as AddPhotoIcon, MarkChatUnread as IntakeIcon, ExpandMore as ExpandIcon, Photo as PhotoIcon, Tune as EditIcon } from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Permission, canManageProgress, hasPermission, overallPercent, stagePercent } from '@hospital-erp/shared';
import { useTranslation } from 'react-i18next';
import ProgressPhotoGrid from '../components/ProgressPhotoGrid';
import ProgressIntakeDialog from '../components/ProgressIntakeDialog';
import ProgressStageEditor from '../components/ProgressStageEditor';
import ProgressUploadDialog from '../components/ProgressUploadDialog';
import ProgressUploadStatus from '../components/ProgressUploadStatus';
import RefreshButton from '../components/RefreshButton';
import { useToast } from '../components/ToastProvider';
import api, { extractErrorMessage } from '../config/api';
import { useAuthStore } from '../stores/authStore';
import { moduleSwitchedOff } from '../utils/moduleAccess';
import type { Stage, StageItem, StagesData } from '../utils/progressStages';

type Status = StageItem['status'];
const STATUSES: Status[] = ['NOT_STARTED', 'IN_PROGRESS', 'DONE'];
const COLOR: Record<Status, 'default' | 'warning' | 'success'> = { NOT_STARTED: 'default', IN_PROGRESS: 'warning', DONE: 'success' };

/**
 * "Construction Progress": the hospital divided into stages (Cellar, Ground floor, 1st floor...),
 * each with its work items, the photos filed under them and a completed percentage.
 * Photos are uploaded any time, in any number, from one button, and filed by hand.
 */
export default function ConstructionProgressPage() {
  const { t } = useTranslation('progress');
  const user = useAuthStore((s) => s.user);
  const toast = useToast();
  const queryClient = useQueryClient();
  const canUpload =
    !!user && hasPermission(user.role, Permission.UPLOAD_PHOTOS, user.extraPermissions) && !moduleSwitchedOff(user, 'constructionProgress');
  const canManage = !!user && canManageProgress(user.role, user.extraPermissions) && !moduleSwitchedOff(user, 'constructionProgress');
  const [uploadFor, setUploadFor] = useState<{ stageId: string; itemId: string } | 'any' | null>(null);
  const [editing, setEditing] = useState(false);
  const [intakeOpen, setIntakeOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | false>(false);
  const [openItem, setOpenItem] = useState<string | null>(null);

  const { data: intake } = useQuery({
    queryKey: ['/progress-intake/summary'],
    queryFn: async () => (await api.get('/progress-intake/summary')).data as { review: number },
    enabled: canManage,
    refetchInterval: 60_000,
  });

  const { data, isLoading, error } = useQuery({
    queryKey: ['/progress-stages'],
    queryFn: async () => (await api.get('/progress-stages')).data as StagesData,
  });

  const loadTemplate = useMutation({
    mutationFn: async () => api.post('/progress-stages/template'),
    onError: (err) => toast.error(extractErrorMessage(err)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['/progress-stages'] }),
  });

  const refile = useMutation({
    mutationFn: async () => (await api.post('/progress-photos/file-by-description')).data as { filed: number },
    onSuccess: (res) => toast.success(t('filedByDescription', { count: res.filed })),
    onError: (err) => toast.error(extractErrorMessage(err)),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['/progress-stages'] });
      void queryClient.invalidateQueries({ queryKey: ['/progress-photos'] });
    },
  });

  const setStatus = useMutation({
    mutationFn: async (vars: { itemId: string; status: Status }) => api.patch(`/progress-stages/items/${vars.itemId}`, { status: vars.status }),
    onMutate: async (vars) => {
      await queryClient.cancelQueries({ queryKey: ['/progress-stages'] });
      const before = queryClient.getQueryData<StagesData>(['/progress-stages']);
      if (before) {
        const stages = before.stages.map((s) => {
          const items = s.items.map((i) => (i.id === vars.itemId ? { ...i, status: vars.status } : i));
          return { ...s, items, percent: stagePercent(items) };
        });
        queryClient.setQueryData<StagesData>(['/progress-stages'], { ...before, stages, overall: overallPercent(stages) });
      }
      return { before };
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.before) queryClient.setQueryData(['/progress-stages'], ctx.before);
      toast.error(extractErrorMessage(err));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['/progress-stages'] }),
  });

  const stages = data?.stages ?? [];

  const renderItem = (stage: Stage, item: StageItem) => (
    <Box key={item.id} sx={{ py: 0.75, borderBottom: 1, borderColor: 'divider' }}>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'center' }} justifyContent="space-between">
        <Typography sx={{ flex: 1 }}>{item.name}</Typography>
        <Stack direction="row" spacing={1} alignItems="center">
          {canManage ? (
            <ToggleButtonGroup
              exclusive
              size="small"
              value={item.status}
              onChange={(_e, value: Status | null) => value && value !== item.status && setStatus.mutate({ itemId: item.id, status: value })}
              aria-label={t('statusOf', { name: item.name })}
            >
              {STATUSES.map((s) => (
                <ToggleButton key={s} value={s} color={COLOR[s] === 'default' ? 'standard' : COLOR[s]} sx={{ px: 1, textTransform: 'none' }}>
                  {t(`status.${s}`)}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          ) : (
            <Chip size="small" color={COLOR[item.status]} label={t(`status.${item.status}`)} />
          )}
          <Button
            size="small"
            startIcon={<PhotoIcon />}
            onClick={() => setOpenItem(openItem === item.id ? null : item.id)}
            aria-expanded={openItem === item.id}
          >
            {item.photoCount}
          </Button>
          {canUpload && (
            <Button size="small" onClick={() => setUploadFor({ stageId: stage.id, itemId: item.id })} aria-label={t('addPhotosTo', { name: item.name })}>
              <AddPhotoIcon fontSize="small" />
            </Button>
          )}
        </Stack>
      </Stack>
      {openItem === item.id && (
        <Box sx={{ mt: 1 }}>
          <ProgressPhotoGrid filter={{ itemId: item.id }} stages={stages} canFile={canUpload} />
        </Box>
      )}
    </Box>
  );

  return (
    <Box sx={{ maxWidth: 1100 }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, gap: 1, flexWrap: 'wrap' }}>
        <Typography variant="h5" fontWeight={600} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' } }}>{t('title')}</Typography>
        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
          {canManage && (
            <Badge color="warning" badgeContent={intake?.review ?? 0}>
              <Button startIcon={<IntakeIcon />} onClick={() => setIntakeOpen(true)}>{t('intake.button')}</Button>
            </Badge>
          )}
          {canManage && <Button startIcon={<EditIcon />} onClick={() => setEditing(true)}>{t('editStages')}</Button>}
          {canUpload && data && <Button variant="contained" startIcon={<AddPhotoIcon />} onClick={() => setUploadFor('any')}>{t('addPhotos')}</Button>}
          <RefreshButton
            onClick={() => {
              void queryClient.invalidateQueries({ queryKey: ['/progress-stages'] });
              void queryClient.invalidateQueries({ queryKey: ['/progress-photos'] });
            }}
          />
        </Box>
      </Box>

      <ProgressUploadStatus />

      {error ? (
        <Alert severity="error">{extractErrorMessage(error)}</Alert>
      ) : isLoading || !data ? (
        <Box sx={{ py: 6, textAlign: 'center' }}><CircularProgress size={32} /></Box>
      ) : (
        <>
          <Card sx={{ mb: 2 }}>
            <CardContent>
              <Stack direction="row" spacing={2} alignItems="center">
                <Typography sx={{ fontSize: { xs: '2rem', sm: '2.5rem' }, fontWeight: 700, minWidth: 90 }}>{data.overall}%</Typography>
                <Box sx={{ flex: 1 }}>
                  <Typography variant="subtitle1" fontWeight={600}>{t('overall')}</Typography>
                  <LinearProgress variant="determinate" value={data.overall} sx={{ height: 10, borderRadius: 5, mt: 0.5 }} />
                </Box>
              </Stack>
              <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 1 }}>{t('ruleHint')}</Typography>
            </CardContent>
          </Card>

          {stages.length === 0 && (
            <Alert
              severity="info"
              sx={{ mb: 2 }}
              action={
                canManage ? (
                  <Stack direction="row" spacing={1}>
                    <Button color="inherit" size="small" disabled={loadTemplate.isPending} onClick={() => loadTemplate.mutate()}>{t('useTemplate')}</Button>
                    <Button color="inherit" size="small" onClick={() => setEditing(true)}>{t('addStages')}</Button>
                  </Stack>
                ) : undefined
              }
            >
              {t('noStages')}
            </Alert>
          )}

          {canUpload && data.unsorted > 0 && (
            <Accordion expanded={expanded === 'unsorted'} onChange={(_e, open) => setExpanded(open ? 'unsorted' : false)} sx={{ mb: 1, border: 1, borderColor: 'warning.main' }}>
              <AccordionSummary expandIcon={<ExpandIcon />}>
                <Typography fontWeight={600}>{t('notSortedTitle', { count: data.unsorted })}</Typography>
              </AccordionSummary>
              <AccordionDetails>
                <Alert
                  severity="info"
                  sx={{ mb: 1 }}
                  action={<Button color="inherit" size="small" disabled={refile.isPending} onClick={() => refile.mutate()}>{t('fileByDescription')}</Button>}
                >
                  {t('notSortedHint')}
                </Alert>
                {expanded === 'unsorted' && <ProgressPhotoGrid filter={{ unsorted: true }} stages={stages} canFile />}
              </AccordionDetails>
            </Accordion>
          )}

          {stages.map((stage) => (
            <Accordion key={stage.id} expanded={expanded === stage.id} onChange={(_e, open) => setExpanded(open ? stage.id : false)} disableGutters sx={{ mb: 1 }}>
              <AccordionSummary expandIcon={<ExpandIcon />}>
                <Box sx={{ flex: 1, pr: 1 }}>
                  <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between">
                    <Typography fontWeight={600}>{stage.name}</Typography>
                    <Stack direction="row" spacing={1} alignItems="center">
                      <Typography variant="caption" color="text.secondary">{t('photosCount', { count: stage.photoCount })}</Typography>
                      <Chip size="small" color={stage.percent >= 100 ? 'success' : stage.percent > 0 ? 'warning' : 'default'} label={`${stage.percent}%`} />
                    </Stack>
                  </Stack>
                  <LinearProgress variant="determinate" value={stage.percent} color={stage.percent >= 100 ? 'success' : 'primary'} sx={{ mt: 0.75, height: 6, borderRadius: 3 }} />
                </Box>
              </AccordionSummary>
              <AccordionDetails>
                {stage.items.length ? stage.items.map((item) => renderItem(stage, item)) : <Typography color="text.secondary">{t('noItems')}</Typography>}
                <Stack direction="row" spacing={1} sx={{ mt: 1.5 }} flexWrap="wrap">
                  <Button size="small" variant={openItem === `stage:${stage.id}` ? 'contained' : 'outlined'} onClick={() => setOpenItem(openItem === `stage:${stage.id}` ? null : `stage:${stage.id}`)}>
                    {t('allStagePhotos', { count: stage.photoCount })}
                  </Button>
                  {canUpload && <Button size="small" startIcon={<AddPhotoIcon />} onClick={() => setUploadFor({ stageId: stage.id, itemId: '' })}>{t('addPhotosHere')}</Button>}
                </Stack>
                {openItem === `stage:${stage.id}` && (
                  <Box sx={{ mt: 1 }}><ProgressPhotoGrid filter={{ stageId: stage.id }} stages={stages} canFile={canUpload} /></Box>
                )}
              </AccordionDetails>
            </Accordion>
          ))}
        </>
      )}

      {canUpload && (
        <ProgressUploadDialog
          open={uploadFor !== null}
          onClose={() => setUploadFor(null)}
          stages={stages}
          initial={uploadFor && uploadFor !== 'any' ? uploadFor : undefined}
        />
      )}
      {canManage && <ProgressIntakeDialog open={intakeOpen} onClose={() => setIntakeOpen(false)} />}
      {canManage && <ProgressStageEditor open={editing} onClose={() => setEditing(false)} stages={stages} />}
    </Box>
  );
}
