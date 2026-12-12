import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert, Autocomplete, Box, Button, Card, Chip, CircularProgress, Container, FormControl, IconButton,
  InputLabel, LinearProgress, MenuItem, Select, Stack, TextField, Typography,
} from '@mui/material';
import {
  AddPhotoAlternate as GalleryIcon, CameraAlt as CameraIcon, CheckCircle as DoneIcon, Close as CloseIcon,
  CloudUpload as UploadIcon, Logout as LogoutIcon, Refresh as RetryIcon, ReplayCircleFilled as RetakeIcon,
  ErrorOutline as ErrorIcon,
} from '@mui/icons-material';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getPhotoTarget, PHOTO_UPLOAD_LIMITS, type PhotoCategory, type PhotoTargetDef, type PhotoTargetKey, type PhotoUploadItem } from '@hospital-erp/shared';
import api from '../config/api';
import { useAuthStore } from '../stores/authStore';
import { usePhotoUploadStore, type QueueItem } from '../stores/photoUploadStore';
import { useSwitchProject } from '../hooks/useSwitchProject';
import LanguageToggle from '../components/LanguageToggle';
import AuthThumb from '../components/AuthThumb';
import { dateLocale } from '../i18n';

interface Config {
  activeProjectId: string;
  projects: { id: string; name: string; code: string }[];
  targets: PhotoTargetDef[];
}
interface RecordOption { id: string; label: string }
interface Phase { id: string; name: string; activities: { id: string; name: string }[] }

const BIG = { minHeight: 56, fontSize: '1.05rem', fontWeight: 600 } as const;

function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const h = setTimeout(() => setV(value), ms);
    return () => clearTimeout(h);
  }, [value, ms]);
  return v;
}

function PhotoTile({ item }: { item: QueueItem }) {
  const { t } = useTranslation('photoUpload');
  const { remove, retry, replaceFile } = usePhotoUploadStore();
  const retakeRef = useRef<HTMLInputElement>(null);
  const busy = item.status === 'uploading';
  const label =
    item.status === 'uploading' ? t('status.uploading', { pct: item.progress }) : t(`status.${item.status}`);
  const color =
    item.status === 'uploaded' ? 'success' : item.status === 'failed' ? 'error' : item.status === 'uploading' ? 'primary' : 'default';
  return (
    <Card variant="outlined" sx={{ position: 'relative', overflow: 'hidden' }} data-status={item.status}>
      <Box sx={{ position: 'relative', pt: '75%', bgcolor: 'action.hover' }}>
        <Box
          component="img"
          src={item.previewUrl}
          alt={item.name}
          sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', opacity: item.status === 'uploaded' ? 0.85 : 1 }}
        />
        {item.status === 'uploaded' && <DoneIcon color="success" sx={{ position: 'absolute', right: 6, bottom: 6, bgcolor: 'background.paper', borderRadius: '50%' }} />}
        {item.status !== 'uploaded' && !busy && (
          <IconButton
            size="small"
            aria-label={t('remove')}
            onClick={() => remove(item.id)}
            sx={{ position: 'absolute', top: 4, right: 4, bgcolor: 'rgba(0,0,0,.6)', color: '#fff', width: 36, height: 36, '&:hover': { bgcolor: 'rgba(0,0,0,.8)' } }}
          >
            <CloseIcon fontSize="small" />
          </IconButton>
        )}
        {item.status === 'preparing' && <CircularProgress size={28} sx={{ position: 'absolute', top: 'calc(50% - 14px)', left: 'calc(50% - 14px)' }} />}
      </Box>
      {busy && <LinearProgress variant="determinate" value={item.progress} />}
      <Box sx={{ p: 1 }}>
        <Chip size="small" color={color} label={label} icon={item.status === 'failed' ? <ErrorIcon /> : undefined} />
        {item.status === 'uploaded' && item.result?.duplicate && (
          <Typography variant="caption" display="block" color="text.secondary" sx={{ mt: 0.5 }}>{t('duplicate')}</Typography>
        )}
        {item.status === 'failed' && (
          <Typography variant="caption" color="error" display="block" sx={{ mt: 0.5, wordBreak: 'break-word' }}>{item.error}</Typography>
        )}
        <Stack direction="row" spacing={0.5} sx={{ mt: 0.5 }}>
          {item.status === 'failed' && (
            <Button size="small" startIcon={<RetryIcon />} onClick={() => retry(item.id)} sx={{ minHeight: 40 }}>{t('retry')}</Button>
          )}
          {(item.status === 'pending' || item.status === 'failed') && (
            <>
              <Button size="small" startIcon={<RetakeIcon />} onClick={() => retakeRef.current?.click()} sx={{ minHeight: 40 }}>{t('replace')}</Button>
              <input
                ref={retakeRef}
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) replaceFile(item.id, f);
                  e.target.value = '';
                }}
              />
            </>
          )}
        </Stack>
      </Box>
    </Card>
  );
}

function RecentUploads({ projectName }: { projectName?: string }) {
  const { t } = useTranslation('photoUpload');
  const q = useInfiniteQuery({
    queryKey: ['/photo-uploader/uploads'],
    initialPageParam: 1,
    queryFn: async ({ pageParam }) =>
      (await api.get('/photo-uploader/uploads', { params: { page: pageParam, pageSize: 10 } })).data as {
        data: PhotoUploadItem[];
        pagination: { page: number; totalPages: number };
      },
    getNextPageParam: (last) => (last.pagination.page < last.pagination.totalPages ? last.pagination.page + 1 : undefined),
  });
  const rows = q.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <Box component="section" aria-labelledby="recent-h">
      <Typography id="recent-h" variant="h6" sx={{ mb: 1 }}>{t('recent')}</Typography>
      {q.isLoading && <CircularProgress size={24} />}
      {!q.isLoading && rows.length === 0 && <Typography color="text.secondary">{t('noRecent')}</Typography>}
      <Stack spacing={1}>
        {rows.map((r) => (
          <Card key={r.id} variant="outlined" sx={{ p: 1, display: 'flex', gap: 1.5 }}>
            <AuthThumb path={`/photo-uploader/uploads/${r.id}/thumb`} alt={r.title ?? r.targetLabel} sx={{ width: 72, height: 72 }} />
            <Box sx={{ minWidth: 0, flex: 1 }}>
              <Typography variant="subtitle2" noWrap>{t(`targets.${r.target}`)} · {r.targetLabel}</Typography>
              {(r.title || r.description) && (
                <Typography variant="body2" sx={{ overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
                  {[r.title, r.description].filter(Boolean).join(' — ')}
                </Typography>
              )}
              <Typography variant="caption" color="text.secondary" display="block">
                {r.projectName ?? projectName} · {new Date(r.createdAt).toLocaleString(dateLocale())}
              </Typography>
              <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 0.25 }}>
                <Chip size="small" color="success" label={t('status.uploaded')} />
                <Typography variant="caption" color="text.secondary" noWrap>{t('by', { name: r.uploadedBy.name })}</Typography>
              </Stack>
            </Box>
          </Card>
        ))}
      </Stack>
      {q.hasNextPage && (
        <Button fullWidth onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage} sx={{ mt: 1, minHeight: 48 }}>
          {t('loadMore')}
        </Button>
      )}
    </Box>
  );
}

export default function PhotoUploadPage() {
  const { t } = useTranslation('photoUpload');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user, logout } = useAuthStore();
  const { items, addFiles, submit, retryFailed, clearUploaded, uploadedTick } = usePhotoUploadStore();
  const { switchTo, switching, error: switchError } = useSwitchProject();

  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);

  const [target, setTarget] = useState<PhotoTargetKey>('SITE');
  const [record, setRecord] = useState<RecordOption | null>(null);
  const [search, setSearch] = useState('');
  const [phaseId, setPhaseId] = useState('');
  const [activityId, setActivityId] = useState('');
  const [zone, setZone] = useState('');
  const [category, setCategory] = useState<PhotoCategory>('PROGRESS');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [notice, setNotice] = useState('');

  const config = useQuery({ queryKey: ['/photo-uploader/config'], queryFn: async () => (await api.get('/photo-uploader/config')).data as Config, staleTime: 5 * 60_000 });
  const def = useMemo(() => getPhotoTarget(target), [target]);
  const needsRecord = !!def?.fields.includes('record');
  const debouncedSearch = useDebounced(search);

  const records = useQuery({
    queryKey: ['/photo-uploader/records', target, debouncedSearch],
    queryFn: async () => (await api.get('/photo-uploader/records', { params: { target, q: debouncedSearch || undefined } })).data.data as RecordOption[],
    enabled: needsRecord,
    staleTime: 30_000,
  });
  const site = useQuery({
    queryKey: ['/photo-uploader/site-options'],
    queryFn: async () => (await api.get('/photo-uploader/site-options')).data.data as Phase[],
    enabled: !!def?.fields.includes('phase'),
    staleTime: 60_000,
  });

  // A new target resets what only made sense for the old one.
  useEffect(() => {
    const d = getPhotoTarget(target);
    if (d) setCategory((c) => (d.categories.includes(c) ? c : d.defaultCategory));
    setRecord(null);
    setSearch('');
    setPhaseId('');
    setActivityId('');
    setZone('');
  }, [target]);

  // Lists refresh as soon as the server confirms a photo (the ERP modules refresh through data sync).
  useEffect(() => {
    if (uploadedTick > 0) void queryClient.invalidateQueries({ queryKey: ['/photo-uploader/uploads'] });
  }, [uploadedTick, queryClient]);

  const counts = useMemo(() => {
    const c = { pending: 0, active: 0, failed: 0, uploaded: 0, preparing: 0, total: items.length };
    for (const i of items) {
      if (i.status === 'pending') c.pending++;
      else if (i.status === 'queued' || i.status === 'uploading') c.active++;
      else if (i.status === 'failed') c.failed++;
      else if (i.status === 'uploaded') c.uploaded++;
      else c.preparing++;
    }
    return c;
  }, [items]);

  // Closing the tab mid-upload would lose photos that are not stored yet.
  useEffect(() => {
    if (counts.active + counts.pending + counts.failed === 0) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [counts.active, counts.pending, counts.failed]);

  const onFiles = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const { skipped } = addFiles([...list]);
    setNotice(skipped > 0 ? t('skipped', { count: skipped, max: PHOTO_UPLOAD_LIMITS.maxBatch }) : '');
  };

  const ready = counts.pending > 0 && (!needsRecord || !!record);
  const doUpload = () => {
    if (!ready) return;
    setNotice('');
    submit({
      target,
      targetId: record?.id,
      phaseId: phaseId || undefined,
      activityId: activityId || undefined,
      zone: zone.trim() || undefined,
      title: title.trim() || undefined,
      description: description.trim() || undefined,
      category,
    });
    setTitle('');
    setDescription('');
  };

  const projects = config.data?.projects ?? [];
  const current = projects.find((p) => p.id === (user?.projectId ?? config.data?.activeProjectId));
  const unfinished = counts.active + counts.pending + counts.failed + counts.preparing > 0;
  const activities = site.data?.find((p) => p.id === phaseId)?.activities ?? [];
  const justFinished = counts.uploaded > 0 && counts.active === 0 && counts.failed === 0 && counts.pending === 0;

  return (
    <Box sx={{ minHeight: '100dvh', bgcolor: 'background.default', pb: 14 }}>
      <Box component="header" sx={{ position: 'sticky', top: 0, zIndex: 10, bgcolor: 'background.paper', borderBottom: 1, borderColor: 'divider' }}>
        <Container maxWidth="sm" sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 1 }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="h6" noWrap>{t('title')}</Typography>
            <Typography variant="caption" color="text.secondary" noWrap display="block">{user?.name}{current ? ` · ${current.name}` : ''}</Typography>
          </Box>
          <LanguageToggle />
          <IconButton aria-label={t('signOut')} onClick={() => { logout(); navigate('/login'); }} sx={{ width: 44, height: 44 }}>
            <LogoutIcon />
          </IconButton>
        </Container>
      </Box>

      <Container maxWidth="sm" sx={{ pt: 2 }}>
        <Stack spacing={2.5}>
          {projects.length > 1 && (
            <FormControl fullWidth>
              <InputLabel id="proj">{t('project')}</InputLabel>
              <Select
                labelId="proj"
                label={t('project')}
                value={current?.id ?? ''}
                disabled={switching || unfinished}
                onChange={(e) => void switchTo(String(e.target.value), '/photo-upload')}
              >
                {projects.map((p) => <MenuItem key={p.id} value={p.id}>{p.name}</MenuItem>)}
              </Select>
              {unfinished && <Typography variant="caption" color="text.secondary" sx={{ mt: 0.5 }}>{t('finishFirst')}</Typography>}
            </FormControl>
          )}
          {switchError && <Alert severity="error">{switchError}</Alert>}

          <Stack spacing={2} component="section" aria-labelledby="where-h">
            <Typography id="where-h" variant="h6">{t('where')}</Typography>
            <FormControl fullWidth>
              <InputLabel id="target">{t('target')}</InputLabel>
              <Select labelId="target" label={t('target')} value={target} onChange={(e) => setTarget(e.target.value as PhotoTargetKey)} sx={{ minHeight: 56 }}>
                {(config.data?.targets ?? []).map((d) => <MenuItem key={d.key} value={d.key} sx={{ minHeight: 48 }}>{t(`targets.${d.key}`)}</MenuItem>)}
              </Select>
            </FormControl>

            {needsRecord && (
              <Autocomplete
                value={record}
                onChange={(_, v) => setRecord(v)}
                options={records.data ?? []}
                loading={records.isFetching}
                getOptionLabel={(o) => o.label}
                isOptionEqualToValue={(a, b) => a.id === b.id}
                filterOptions={(x) => x}
                inputValue={search}
                onInputChange={(_, v, reason) => { if (reason !== 'reset') setSearch(v); }}
                noOptionsText={t('noRecords')}
                renderInput={(p) => <TextField {...p} label={t('record')} placeholder={t('recordSearch')} required />}
              />
            )}

            {def?.fields.includes('phase') && (
              <>
                <FormControl fullWidth>
                  <InputLabel id="phase">{t('phase')}</InputLabel>
                  <Select labelId="phase" label={t('phase')} value={phaseId} onChange={(e) => { setPhaseId(String(e.target.value)); setActivityId(''); }} sx={{ minHeight: 56 }}>
                    <MenuItem value="">{t('wholeSite')}</MenuItem>
                    {(site.data ?? []).map((p) => <MenuItem key={p.id} value={p.id}>{p.name}</MenuItem>)}
                  </Select>
                </FormControl>
                {phaseId && activities.length > 0 && (
                  <FormControl fullWidth>
                    <InputLabel id="act">{t('activity')}</InputLabel>
                    <Select labelId="act" label={t('activity')} value={activityId} onChange={(e) => setActivityId(String(e.target.value))} sx={{ minHeight: 56 }}>
                      <MenuItem value="">{t('wholePhase')}</MenuItem>
                      {activities.map((a) => <MenuItem key={a.id} value={a.id}>{a.name}</MenuItem>)}
                    </Select>
                  </FormControl>
                )}
              </>
            )}
            {def?.fields.includes('zone') && (
              <TextField label={t('zone')} value={zone} onChange={(e) => setZone(e.target.value)} inputProps={{ maxLength: PHOTO_UPLOAD_LIMITS.zoneMax }} />
            )}

            <Box>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>{t('category')}</Typography>
              <Stack direction="row" flexWrap="wrap" gap={1}>
                {(def?.categories ?? []).map((c) => (
                  <Chip key={c} label={t(`categories.${c}`)} color={category === c ? 'primary' : 'default'} variant={category === c ? 'filled' : 'outlined'} onClick={() => setCategory(c)} sx={{ height: 40, fontSize: '0.95rem' }} />
                ))}
              </Stack>
            </Box>
          </Stack>

          <Stack spacing={2} component="section" aria-labelledby="det-h">
            <Typography id="det-h" variant="h6">{t('details')}</Typography>
            <TextField label={t('photoTitle')} value={title} onChange={(e) => setTitle(e.target.value)} inputProps={{ maxLength: PHOTO_UPLOAD_LIMITS.titleMax }} />
            <TextField label={t('description')} value={description} onChange={(e) => setDescription(e.target.value)} multiline minRows={2} inputProps={{ maxLength: PHOTO_UPLOAD_LIMITS.descriptionMax }} />
          </Stack>

          <Box component="section" aria-labelledby="ph-h">
            <Typography id="ph-h" variant="h6" sx={{ mb: 1 }}>{t('photos')}</Typography>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
              <Button fullWidth variant="contained" startIcon={<CameraIcon />} onClick={() => cameraRef.current?.click()} sx={BIG}>{t('takePhoto')}</Button>
              <Button fullWidth variant="outlined" startIcon={<GalleryIcon />} onClick={() => galleryRef.current?.click()} sx={BIG}>{t('fromGallery')}</Button>
            </Stack>
            {/* capture opens the rear camera on phones/tablets; desktop browsers show a file dialog. */}
            <input ref={cameraRef} data-testid="camera-input" type="file" accept="image/*" capture="environment" hidden onChange={(e) => { onFiles(e.target.files); e.target.value = ''; }} />
            <input ref={galleryRef} data-testid="gallery-input" type="file" accept="image/*" multiple hidden onChange={(e) => { onFiles(e.target.files); e.target.value = ''; }} />

            {notice && <Alert severity="warning" sx={{ mt: 1.5 }} onClose={() => setNotice('')}>{notice}</Alert>}

            {items.length === 0 ? (
              <Typography color="text.secondary" sx={{ mt: 2 }}>{t('noPhotos')}</Typography>
            ) : (
              <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'repeat(2, 1fr)', sm: 'repeat(3, 1fr)' }, gap: 1.5, mt: 2 }}>
                {items.map((i) => <PhotoTile key={i.id} item={i} />)}
              </Box>
            )}

            {justFinished && (
              <Alert severity="success" sx={{ mt: 2 }} action={<Button color="inherit" size="small" onClick={clearUploaded}>{t('clearDone')}</Button>}>
                {t('allDone', { count: counts.uploaded })}
              </Alert>
            )}
            {counts.failed > 0 && (
              <Alert severity="error" sx={{ mt: 2 }} action={<Button color="inherit" size="small" onClick={retryFailed}>{t('retryFailed', { count: counts.failed })}</Button>}>
                {t('someFailed', { count: counts.failed })}
              </Alert>
            )}
            {needsRecord && !record && counts.pending > 0 && <Typography variant="body2" color="warning.main" sx={{ mt: 1 }}>{t('chooseRecord')}</Typography>}
          </Box>

          <RecentUploads projectName={current?.name} />
        </Stack>
      </Container>

      <Box sx={{ position: 'fixed', left: 0, right: 0, bottom: 0, bgcolor: 'background.paper', borderTop: 1, borderColor: 'divider', pb: 'env(safe-area-inset-bottom)', zIndex: 10 }}>
        <Container maxWidth="sm" sx={{ py: 1.25 }}>
          {counts.active > 0 && (
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>
              {t('uploadingOf', { done: counts.uploaded, total: counts.uploaded + counts.active + counts.failed })}
            </Typography>
          )}
          <Button fullWidth variant="contained" size="large" startIcon={counts.active > 0 ? <CircularProgress size={20} color="inherit" /> : <UploadIcon />} disabled={!ready} onClick={doUpload} sx={BIG}>
            {counts.pending > 0 ? t('upload', { count: counts.pending }) : t('uploadIdle')}
          </Button>
        </Container>
      </Box>
    </Box>
  );
}
