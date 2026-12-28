import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Box, Button, Chip, CircularProgress, IconButton, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material';
import { AddAPhoto as CameraIcon, Collections as GalleryIcon, Close as CloseIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { FLOOR_CODES, MAX_PHOTOS, PHOTO_WORK_KEYS } from '@hospital-erp/shared';
import api from '../../config/api';
import { useToast } from '../ToastProvider';
import { shrinkPhoto } from '../../utils/progressUploads';
import { apiError, fmtPlanDate } from '../../utils/sitePlan';

interface Mine { id: string; reportDate: string; floor: string; area: string | null; workType: string; photoCount: number; createdAt: string }

/**
 * The supervisor's whole screen: pick the floor and the kind of work, add photos, send. No plan, no status, no verdict:
 * the office (and the AI) decide what the photos mean.
 */
export default function SitePhotoUpload() {
  const { t } = useTranslation('sitePhotos');
  const toast = useToast();
  const qc = useQueryClient();
  const [floor, setFloor] = useState('');
  const [workType, setWorkType] = useState('');
  const [area, setArea] = useState('');
  const [note, setNote] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState('');
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const previews = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);

  const mine = useQuery({ queryKey: ['/site-work/photos'], queryFn: async () => (await api.get('/site-work/photos')).data.data as Mine[] });

  const add = (list: FileList | null) => {
    if (!list) return;
    const next = [...files, ...Array.from(list).filter((f) => f.type.startsWith('image/'))];
    if (next.length > MAX_PHOTOS) setError(t('tooMany', { max: MAX_PHOTOS }));
    else setError('');
    setFiles(next.slice(0, MAX_PHOTOS));
  };

  const send = useMutation({
    mutationFn: async (v: { floor: string; workType: string; area: string; note: string; files: File[] }) => {
      const form = new FormData();
      form.append('floor', v.floor);
      form.append('workType', v.workType);
      if (v.area.trim()) form.append('area', v.area.trim());
      if (v.note.trim()) form.append('note', v.note.trim());
      for (const f of v.files) form.append('photos', await shrinkPhoto(f), f.name.replace(/\.[^.]+$/, '') + '.jpg');
      return (await api.post('/site-work/photos', form, { headers: { 'Content-Type': 'multipart/form-data' } })).data.data;
    },
    onSuccess: () => {
      toast.success(t('sent'));
      setFiles([]);
      setNote('');
      qc.invalidateQueries({ queryKey: ['/site-work/photos'] });
    },
    onError: (e) => setError(apiError(e, t('failed'))),
  });

  const ready = !!floor && !!workType && files.length > 0;
  return (
    <Box sx={{ p: { xs: 1.5, sm: 2 }, maxWidth: 560, mx: 'auto' }}>
      <Typography variant="h5">{t('title')}</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>{t('subtitle')}</Typography>

      <Paper variant="outlined" sx={{ p: 1.5 }}>
        <Stack spacing={1.5}>
          <TextField select size="small" label={t('floor')} value={floor} onChange={(e) => setFloor(e.target.value)} fullWidth>
            {FLOOR_CODES.map((f) => <MenuItem key={f} value={f}>{t(`floors.${f}`)}</MenuItem>)}
          </TextField>
          <TextField select size="small" label={t('workType')} value={workType} onChange={(e) => setWorkType(e.target.value)} fullWidth>
            {PHOTO_WORK_KEYS.map((k) => <MenuItem key={k} value={k}>{t(`workTypes.${k}`)}</MenuItem>)}
          </TextField>
          <TextField size="small" label={t('area')} placeholder={t('areaHint')} value={area} onChange={(e) => setArea(e.target.value)} inputProps={{ maxLength: 120 }} fullWidth />
          <TextField size="small" label={t('note')} value={note} onChange={(e) => setNote(e.target.value)} inputProps={{ maxLength: 300 }} fullWidth />

          <Box>
            <Typography variant="caption" color="text.secondary">{t('tipsTitle')}</Typography>
            <Typography variant="body2" component="ul" sx={{ m: 0, pl: 2.5 }}>
              <li>{t('tip1')}</li>
              <li>{t('tip2')}</li>
              <li>{t('tip3')}</li>
            </Typography>
          </Box>

          <Stack direction="row" spacing={1}>
            <Button variant="outlined" startIcon={<CameraIcon />} onClick={() => cameraRef.current?.click()} disabled={files.length >= MAX_PHOTOS} fullWidth>{t('take')}</Button>
            <Button variant="outlined" startIcon={<GalleryIcon />} onClick={() => galleryRef.current?.click()} disabled={files.length >= MAX_PHOTOS} fullWidth>{t('choose')}</Button>
          </Stack>
          <input ref={cameraRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
          <input ref={galleryRef} type="file" accept="image/*" multiple hidden onChange={(e) => { add(e.target.files); e.target.value = ''; }} />

          {files.length > 0 && (
            <>
              <Typography variant="caption" color="text.secondary">{t('count', { count: files.length, max: MAX_PHOTOS })}</Typography>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                {previews.map((src, i) => (
                  <Box key={src} sx={{ position: 'relative', width: 84, height: 84 }}>
                    <Box component="img" src={src} alt="" sx={{ width: 84, height: 84, objectFit: 'cover', borderRadius: 1, border: 1, borderColor: 'divider' }} />
                    <IconButton size="small" aria-label={t('remove')} onClick={() => setFiles(files.filter((_f, j) => j !== i))} sx={{ position: 'absolute', top: -8, right: -8, bgcolor: 'background.paper', border: 1, borderColor: 'divider', p: 0.25 }}>
                      <CloseIcon fontSize="small" />
                    </IconButton>
                  </Box>
                ))}
              </Stack>
            </>
          )}

          {error && <Alert severity="error">{error}</Alert>}
          {!ready && files.length > 0 && <Typography variant="caption" color="text.secondary">{t('need')}</Typography>}
          <Button variant="contained" size="large" disabled={!ready || send.isPending} onClick={() => { setError(''); send.mutate({ floor, workType, area, note, files }); }}>
            {send.isPending ? t('sending') : t('send')}
          </Button>
        </Stack>
      </Paper>

      <Typography variant="overline" color="text.secondary" sx={{ display: 'block', mt: 2 }}>{t('mine')}</Typography>
      {mine.isLoading && <CircularProgress size={18} />}
      {mine.data && mine.data.length === 0 && <Typography variant="body2" color="text.secondary">{t('empty')}</Typography>}
      <Stack spacing={0.75}>
        {(mine.data ?? []).map((m) => (
          <Paper key={m.id} variant="outlined" sx={{ p: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography variant="body2" noWrap>{t(`workTypes.${m.workType}`)} · {t(`floors.${m.floor}`)}{m.area ? ` · ${m.area}` : ''}</Typography>
              <Typography variant="caption" color="text.secondary">{fmtPlanDate(m.reportDate)} · {m.photoCount}</Typography>
            </Box>
            <Chip size="small" color="success" variant="outlined" label={t('received')} />
          </Paper>
        ))}
      </Stack>
    </Box>
  );
}
