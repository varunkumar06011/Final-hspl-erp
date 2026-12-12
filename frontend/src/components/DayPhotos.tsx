import { useState } from 'react';
import { Box, ButtonBase, DialogActions, DialogContent, DialogTitle, IconButton, Typography } from '@mui/material';
import {
  ChevronLeft as PrevIcon,
  ChevronRight as NextIcon,
  Close as CloseIcon,
} from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { RemoteMediaViewer } from './MediaViewer';
import ResponsiveDialog from './ResponsiveDialog';
import { SecureImage } from './SecureImage';

/** Thumbnails loaded per day; the rest are reached from the viewer. */
const SHOWN = 4;

export interface DayPhoto {
  id: string;
  caption: string;
}

/** One day's photos, like a WhatsApp update: a few thumbnails, tap to see them all. */
export default function DayPhotos({ photos, route = 'progress-photos' }: { photos: DayPhoto[]; route?: string }) {
  const { t } = useTranslation('progress');
  const [open, setOpen] = useState<number | null>(null);
  const current = open === null ? null : photos[open];
  const more = photos.length - SHOWN;
  if (!photos.length) return null;

  return (
    <>
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mt: 1 }}>
        {photos.slice(0, SHOWN).map((photo, i) => (
          <ButtonBase
            key={photo.id}
            onClick={() => setOpen(i)}
            aria-label={t('openPhoto', { caption: photo.caption })}
            sx={{ position: 'relative', borderRadius: 1, overflow: 'hidden' }}
          >
            <SecureImage route={route} id={photo.id} alt={photo.caption} sx={{ width: 84, height: 84 }} />
            {i === SHOWN - 1 && more > 0 && (
              <Box
                sx={{
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  bgcolor: 'rgba(0,0,0,0.55)',
                  color: 'common.white',
                }}
              >
                <Typography variant="h6" component="span">+{more}</Typography>
              </Box>
            )}
          </ButtonBase>
        ))}
      </Box>

      <ResponsiveDialog hideCloseButton open={!!current} onClose={() => setOpen(null)} maxWidth="lg" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, pr: 1 }}>
          <Typography variant="h6" component="span" fontWeight={600}>{current?.caption}</Typography>
          <IconButton onClick={() => setOpen(null)} size="small" aria-label={t('closePhoto')}>
            <CloseIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent dividers>
          {current && (
            <RemoteMediaViewer key={current.id} route={route} id={current.id} fileName={`${current.caption}.jpg`} maxHeight="65vh" />
          )}
        </DialogContent>
        {open !== null && photos.length > 1 && (
          <DialogActions sx={{ justifyContent: 'center', gap: 2 }}>
            <IconButton onClick={() => setOpen(open - 1)} disabled={open === 0} aria-label={t('prevPhoto')}>
              <PrevIcon />
            </IconButton>
            <Typography variant="body2">{open + 1} / {photos.length}</Typography>
            <IconButton onClick={() => setOpen(open + 1)} disabled={open === photos.length - 1} aria-label={t('nextPhoto')}>
              <NextIcon />
            </IconButton>
          </DialogActions>
        )}
      </ResponsiveDialog>
    </>
  );
}
