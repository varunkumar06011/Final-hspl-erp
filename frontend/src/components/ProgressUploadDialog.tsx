import { useEffect, useRef, useState } from 'react';
import { Alert, Box, Button, DialogActions, DialogContent, DialogTitle, TextField, Typography } from '@mui/material';
import { PhotoLibrary as PhotosIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { useToast } from './ToastProvider';
import { MAX_PER_BATCH, useProgressUploads } from '../utils/progressUploads';
import type { Stage } from '../utils/progressStages';
import CameraCapture from './CameraCapture';
import ResponsiveDialog from './ResponsiveDialog';
import StageItemPicker from './StageItemPicker';

interface Props {
  open: boolean;
  onClose: () => void;
  stages: Stage[];
  /** Pre-selected place (when opened from a stage / item). */
  initial?: { stageId: string; itemId: string };
  /** Called with the number of photos put in the queue. */
  onQueued?: (count: number) => void;
}

/**
 * The one place to add Construction Progress photos: pick any number of photos (or take
 * one), optionally say where they belong, and they go up in the background.
 */
export default function ProgressUploadDialog({ open, onClose, stages, initial, onQueued }: Props) {
  const { t } = useTranslation('progress');
  const add = useProgressUploads((s) => s.add);
  const input = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [place, setPlace] = useState({ stageId: '', itemId: '' });
  const toast = useToast();
  const [description, setDescription] = useState('');

  useEffect(() => {
    if (open) {
      setPlace(initial ?? { stageId: '', itemId: '' });
      setFiles([]);
      setDescription('');
    }
  }, [open, initial]);

  const pick = (list: FileList | null) => list && setFiles((cur) => [...cur, ...Array.from(list)].slice(0, MAX_PER_BATCH));

  const start = () => {
    const { added, refused } = add(files, { stageId: place.stageId || null, itemId: place.itemId || null, caption: description });
    onClose();
    onQueued?.(added);
    if (refused) toast.error(t('refusedPhotos', { count: refused }));
  };

  return (
    <ResponsiveDialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t('addPhotos')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
          <Alert severity="info">{t('uploadHint', { max: MAX_PER_BATCH })}</Alert>
          <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" multiple hidden onChange={(e) => { pick(e.target.files); e.target.value = ''; }} />
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Button variant="outlined" startIcon={<PhotosIcon />} onClick={() => input.current?.click()}>{t('choosePhotos')}</Button>
            <CameraCapture onCapture={(f) => setFiles((cur) => [...cur, f].slice(0, MAX_PER_BATCH))} />
            <Typography variant="body2" color="text.secondary">{t('selectedCount', { count: files.length })}</Typography>
            {files.length > 0 && <Button size="small" onClick={() => setFiles([])}>{t('clearSelection')}</Button>}
          </Box>
          <TextField
            label={t('description')}
            placeholder={t('descriptionPlaceholder')}
            helperText={t('descriptionHint')}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            inputProps={{ maxLength: 500 }}
            multiline
            minRows={2}
            fullWidth
            size="small"
          />
          <Typography variant="subtitle2">{t('whereTheyBelong')}</Typography>
          <StageItemPicker stages={stages} stageId={place.stageId} itemId={place.itemId} onChange={setPlace} emptyLabel={t('byDescription')} />
          <Typography variant="caption" color="text.secondary">{t('byDescriptionHint')}</Typography>
        </Box>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="contained" disabled={!files.length} onClick={start}>
          {t('uploadN', { count: files.length })}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
