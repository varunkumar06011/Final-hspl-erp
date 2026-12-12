import { useState } from 'react';
import { Alert, Box, Button, CircularProgress, DialogActions, DialogContent, DialogTitle, TextField, Typography } from '@mui/material';
import { PhotoLibrary as PhotosIcon } from '@mui/icons-material';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import { indiaDay } from '../utils/constructionProgress';
import CameraCapture from './CameraCapture';
import PhotoThumbs from './PhotoThumbs';
import ResponsiveDialog from './ResponsiveDialog';
import UploadSourceButton from './UploadSourceButton';

const MAX_PHOTOS = 20;

/** Photos for the Construction Progress AI: pictures, the day they were taken and optional words. */
export default function AiPhotoUpload({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation('progress');
  const { t: tPhotos } = useTranslation('photos');
  const queryClient = useQueryClient();
  const [files, setFiles] = useState<File[]>([]);
  const [day, setDay] = useState(() => indiaDay(new Date()));
  const [error, setError] = useState('');
  const [description, setDescription] = useState('');

  const close = () => {
    setError('');
    onClose();
  };

  const save = useMutation({
    mutationFn: async ({ photos, workDate, words }: { photos: File[]; workDate: string; words: string }) => {
      // One request per photo, so a failure keeps the ones already saved.
      for (const photo of photos) {
        const formData = new FormData();
        formData.append('file', photo);
        if (words) formData.append('caption', words);
        // Today is left to the server, which also keeps the time.
        if (workDate !== indiaDay(new Date())) formData.append('takenAt', workDate);
        await api.post('/progress-ai/photos/upload', formData, { headers: { 'Content-Type': 'multipart/form-data' } });
        setFiles((left) => left.filter((f) => f !== photo));
      }
    },
    onSuccess: () => {
      setDay(indiaDay(new Date()));
      setDescription('');
      close();
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/progress-ai'] });
      queryClient.invalidateQueries({ queryKey: ['/progress-ai-photos'] });
    },
  });

  const addFile = (file: File) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 50 * 1024 * 1024) {
      setError(tPhotos('errType'));
      return;
    }
    setError('');
    setFiles((list) => (list.length < MAX_PHOTOS ? [...list, file] : list));
  };
  const full = save.isPending || files.length >= MAX_PHOTOS;

  return (
    <ResponsiveDialog open={open} onClose={close} maxWidth="sm" fullWidth>
      <DialogTitle>{t('aiUploadTitle')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
          {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
          <Alert severity="info">{t('aiUploadHint')}</Alert>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <UploadSourceButton multiple onFile={addFile} accept="image/*" startIcon={<PhotosIcon />} disabled={full}>
              {tPhotos('choosePhotos')}
            </UploadSourceButton>
            <CameraCapture onCapture={addFile} disabled={full} />
            <Typography variant="body2" color="text.secondary">
              {tPhotos('photoCount', { count: files.length, max: MAX_PHOTOS })}
            </Typography>
          </Box>
          <PhotoThumbs
            files={files}
            removeLabel={tPhotos('removePhoto')}
            disabled={save.isPending}
            onRemove={(file) => setFiles((list) => list.filter((f) => f !== file))}
          />
          <TextField
            label={t('aiDescription')}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            inputProps={{ maxLength: 500 }}
            multiline
            minRows={2}
            fullWidth
            size="small"
          />
          <TextField
            required
            type="date"
            label={tPhotos('workDate')}
            value={day}
            onChange={(e) => setDay(e.target.value)}
            InputLabelProps={{ shrink: true }}
            inputProps={{ max: indiaDay(new Date()) }}
            fullWidth
            size="small"
          />
        </Box>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
        <Button onClick={close}>{tPhotos('cancel')}</Button>
        <Button
          variant="contained"
          disabled={!files.length || !day || day > indiaDay(new Date()) || save.isPending}
          onClick={() => save.mutate({ photos: files, workDate: day, words: description.trim() })}
        >
          {save.isPending ? <CircularProgress size={20} /> : tPhotos('upload')}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
