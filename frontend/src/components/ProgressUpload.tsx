import { useState } from 'react';
import { Alert, Box, Button, CircularProgress, DialogActions, DialogContent, DialogTitle, TextField, Typography } from '@mui/material';
import { PhotoLibrary as PhotosIcon } from '@mui/icons-material';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PhotoTag } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../config/api';
import { indiaDay } from '../utils/constructionProgress';
import { enumToOptions } from '../utils/enumOptions';
import CameraCapture from './CameraCapture';
import CreatableSelect from './CreatableSelect';
import { useCreateReview } from './CreateReview';
import PhotoThumbs from './PhotoThumbs';
import ResponsiveDialog from './ResponsiveDialog';
import UploadSourceButton from './UploadSourceButton';

/** One batch shares a description and a date; more than this is better split by day. */
const MAX_PHOTOS = 20;

interface Props {
  open: boolean;
  onClose: () => void;
  /** Called after a batch is saved, with the number of photos. */
  onUploaded?: (count: number) => void;
}

/** The Daily Progress upload form. Its photos are Construction Progress's own, not Site Photos. */
export default function ProgressUpload({ open, onClose, onUploaded }: Props) {
  const { t } = useTranslation('photos');
  const [form, setForm] = useState<Record<string, unknown>>({ tag: PhotoTag.DURING });
  const [error, setError] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [sent, setSent] = useState(0);
  const queryClient = useQueryClient();

  const close = () => {
    setError('');
    onClose();
  };

  const review = useCreateReview();
  const createMutation = useMutation({
    mutationFn: async ({ photos, fields }: { photos: File[]; fields: Record<string, string> }) => {
      setSent(0);
      // One request per photo, so a failure keeps the ones already saved.
      for (let i = 0; i < photos.length; i++) {
        const formData = new FormData();
        formData.append('file', photos[i]);
        Object.entries(fields).forEach(([key, value]) => formData.append(key, value));
        if (i > 0) formData.append('quiet', 'true');
        await api.post('/progress-photos/upload', formData, { headers: { 'Content-Type': 'multipart/form-data' } });
        setSent(i + 1);
        setFiles((left) => left.filter((f) => f !== photos[i]));
      }
    },
    onSuccess: (_data, { photos }) => {
      onUploaded?.(photos.length);
      setForm({ tag: PhotoTag.DURING });
      setFiles([]);
      close();
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['/progress-photos'] }),
  });

  const addFile = (file: File) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 50 * 1024 * 1024) {
      setError(t('errType'));
      return;
    }
    setError('');
    setFiles((list) => (list.length < MAX_PHOTOS ? [...list, file] : list));
  };

  return (
    <ResponsiveDialog open={open} onClose={close} maxWidth="sm" fullWidth>
      <DialogTitle>{t('uploadPhoto')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
          {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <UploadSourceButton
              multiple
              onFile={addFile}
              accept="image/*"
              startIcon={<PhotosIcon />}
              disabled={createMutation.isPending || files.length >= MAX_PHOTOS}
            >
              {t('choosePhotos')}
            </UploadSourceButton>
            <CameraCapture onCapture={addFile} disabled={createMutation.isPending || files.length >= MAX_PHOTOS} />
            <Typography variant="body2" color="text.secondary">
              {createMutation.isPending
                ? t('uploading', { done: sent, total: sent + files.length })
                : t('photoCount', { count: files.length, max: MAX_PHOTOS })}
            </Typography>
          </Box>
          <PhotoThumbs
            files={files}
            removeLabel={t('removePhoto')}
            disabled={createMutation.isPending}
            onRemove={(file) => setFiles((list) => list.filter((f) => f !== file))}
          />
          {files.length > 1 && <Alert severity="info">{t('sameForAll')}</Alert>}
          <TextField required label={t('caption')} value={form.caption ?? ''} onChange={(e) => setForm({ ...form, caption: e.target.value })} fullWidth size="small" />
          {/* Photos of work finished earlier get the day it was done, not the upload day. */}
          <TextField
            required
            type="date"
            label={t('workDate')}
            value={form.workDate ?? ''}
            onChange={(e) => setForm({ ...form, workDate: e.target.value })}
            InputLabelProps={{ shrink: true }}
            inputProps={{ max: indiaDay(new Date()) }}
            fullWidth
            size="small"
          />
          <CreatableSelect label={t('tag')} value={String(form.tag ?? PhotoTag.DURING)} onChange={(v) => setForm({ ...form, tag: v })} staticOptions={enumToOptions(PhotoTag)} dropdownType="PHOTO_TAG" />
          <TextField label={t('zone')} value={form.zone ?? ''} onChange={(e) => setForm({ ...form, zone: e.target.value })} fullWidth size="small" />
        </Box>
      </DialogContent>
      <DialogActions sx={{ flexWrap: "wrap", gap: 1 }}>
        <Button onClick={close}>{t('cancel')}</Button>
        <Button
          variant="contained"
          onClick={() =>
            review(() => {
              const fields: Record<string, string> = {
                caption: String(form.caption ?? '').trim(),
                tag: String(form.tag ?? PhotoTag.DURING),
              };
              if (form.zone) fields.zone = String(form.zone);
              // Today is left to the server, which also keeps the time.
              if (form.workDate !== indiaDay(new Date())) fields.takenAt = String(form.workDate);
              setError('');
              createMutation.mutate({ photos: files, fields });
            })
          }
          disabled={
            files.length === 0 ||
            !String(form.caption ?? '').trim() ||
            !form.workDate ||
            String(form.workDate) > indiaDay(new Date()) ||
            createMutation.isPending
          }
        >
          {createMutation.isPending ? <CircularProgress size={20} /> : t('upload')}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
