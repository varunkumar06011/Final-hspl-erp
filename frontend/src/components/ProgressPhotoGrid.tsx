import { useState } from 'react';
import { Alert, Box, Button, ButtonBase, Checkbox, Chip, CircularProgress, DialogActions, DialogContent, DialogTitle, IconButton, Stack, Typography } from '@mui/material';
import { ChevronLeft as PrevIcon, ChevronRight as NextIcon, Close as CloseIcon } from '@mui/icons-material';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import { dateLocale } from '../i18n';
import type { ProgressPhotoRow, Stage } from '../utils/progressStages';
import { RemoteMediaViewer } from './MediaViewer';
import ResponsiveDialog from './ResponsiveDialog';
import { SecureImage } from './SecureImage';
import StageItemPicker from './StageItemPicker';

const PAGE = 48;

interface Props {
  /** Which photos: of an item, of a stage, or the ones not filed yet. */
  filter: { itemId?: string; stageId?: string; unsorted?: boolean };
  stages: Stage[];
  canFile: boolean;
}

/** Thumbnails (newest first, loaded page by page). Select several to file them under a stage / item. */
export default function ProgressPhotoGrid({ filter, stages, canFile }: Props) {
  const { t } = useTranslation('progress');
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [viewing, setViewing] = useState<number | null>(null);
  const [fileOpen, setFileOpen] = useState(false);
  const [place, setPlace] = useState({ stageId: '', itemId: '' });
  const [error, setError] = useState('');

  const params = { ...(filter.itemId ? { itemId: filter.itemId } : filter.stageId ? { stageId: filter.stageId } : {}), ...(filter.unsorted ? { unsorted: 'true' } : {}) };
  const query = useInfiniteQuery({
    queryKey: ['/progress-photos', 'grid', params],
    initialPageParam: 1,
    queryFn: async ({ pageParam }) =>
      (await api.get('/progress-photos', { params: { ...params, page: pageParam, pageSize: PAGE } })).data as {
        data: ProgressPhotoRow[];
        pagination: { page: number; totalPages: number; total: number };
      },
    getNextPageParam: (last) => (last.pagination.page < last.pagination.totalPages ? last.pagination.page + 1 : undefined),
  });
  const photos = query.data?.pages.flatMap((p) => p.data) ?? [];
  const total = query.data?.pages[0]?.pagination.total ?? 0;

  const fileMutation = useMutation({
    mutationFn: async (vars: { ids: string[]; stageId: string; itemId: string }) =>
      api.post('/progress-photos/file', { ids: vars.ids, stageId: vars.stageId || null, itemId: vars.itemId || null }),
    onSuccess: () => {
      setSelected(new Set());
      setFileOpen(false);
    },
    onError: (err) => setError(extractErrorMessage(err)),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['/progress-photos'] });
      void queryClient.invalidateQueries({ queryKey: ['/progress-stages'] });
    },
  });

  const toggle = (id: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const current = viewing === null ? null : photos[viewing];
  const day = (p: ProgressPhotoRow) => new Date(p.takenAt).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short', year: 'numeric' });

  if (query.isLoading) return <Box sx={{ py: 2, textAlign: 'center' }}><CircularProgress size={22} /></Box>;
  if (query.error) return <Alert severity="error">{extractErrorMessage(query.error)}</Alert>;
  if (!photos.length) return <Typography variant="body2" color="text.secondary">{t('noPhotos')}</Typography>;

  return (
    <Box>
      {canFile && (
        <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }} flexWrap="wrap">
          <Button size="small" onClick={() => setSelected(selected.size === photos.length ? new Set() : new Set(photos.map((p) => p.id)))}>
            {selected.size === photos.length ? t('selectNone') : t('selectAll')}
          </Button>
          {selected.size > 0 && (
            <>
              <Typography variant="body2">{t('selectedCount', { count: selected.size })}</Typography>
              <Button size="small" variant="contained" onClick={() => { setPlace({ stageId: filter.stageId ?? '', itemId: '' }); setError(''); setFileOpen(true); }}>
                {t('fileUnder')}
              </Button>
            </>
          )}
        </Stack>
      )}
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: 0.75 }}>
        {photos.map((p, i) => (
          <Box key={p.id} sx={{ position: 'relative' }}>
            <ButtonBase onClick={() => setViewing(i)} aria-label={t('openPhoto', { caption: p.caption ?? day(p) })} sx={{ display: 'block', width: '100%', borderRadius: 1, overflow: 'hidden' }}>
              <SecureImage route="progress-photos" variant="thumb" id={p.id} alt={p.caption ?? ''} sx={{ width: '100%', aspectRatio: '1', height: 'auto' }} />
            </ButtonBase>
            {p.fileSource === 'DESCRIPTION' && (
              <Chip size="small" label={t('autoBadge')} color="secondary" sx={{ position: 'absolute', bottom: 3, left: 3, height: 18, fontSize: 11, pointerEvents: 'none' }} />
            )}
            {canFile && (
              <Checkbox
                size="small"
                checked={selected.has(p.id)}
                onChange={() => toggle(p.id)}
                sx={{ position: 'absolute', top: 0, left: 0, p: 0.25, color: 'common.white', bgcolor: 'rgba(0,0,0,0.25)', borderRadius: 0.5, '&.Mui-checked': { color: 'primary.light' } }}
                inputProps={{ 'aria-label': t('selectPhoto') }}
              />
            )}
          </Box>
        ))}
      </Box>
      {query.hasNextPage && (
        <Box sx={{ textAlign: 'center', mt: 1 }}>
          <Button onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}>
            {query.isFetchingNextPage ? <CircularProgress size={18} /> : t('loadMore', { shown: photos.length, total })}
          </Button>
        </Box>
      )}

      <ResponsiveDialog hideCloseButton open={!!current} onClose={() => setViewing(null)} maxWidth="lg" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, pr: 1 }}>
          <Typography variant="h6" component="span" fontWeight={600}>{current ? current.caption || day(current) : ''}</Typography>
          <IconButton onClick={() => setViewing(null)} size="small" aria-label={t('closePhoto')}><CloseIcon /></IconButton>
        </DialogTitle>
        <DialogContent dividers>
          {current?.fileSource === 'DESCRIPTION' && <Alert severity="info" sx={{ mb: 1 }}>{t('autoFiledHint')}</Alert>}
          {current && <RemoteMediaViewer key={current.id} route="progress-photos" id={current.id} fileName={`${current.caption || 'photo'}.jpg`} maxHeight="65vh" />}
        </DialogContent>
        {viewing !== null && (
          <DialogActions sx={{ justifyContent: 'center', gap: 2 }}>
            <IconButton onClick={() => setViewing(viewing - 1)} disabled={viewing === 0} aria-label={t('prevPhoto')}><PrevIcon /></IconButton>
            <Typography variant="body2">{viewing + 1} / {photos.length}</Typography>
            <IconButton onClick={() => setViewing(viewing + 1)} disabled={viewing >= photos.length - 1} aria-label={t('nextPhoto')}><NextIcon /></IconButton>
          </DialogActions>
        )}
      </ResponsiveDialog>

      <ResponsiveDialog open={fileOpen} onClose={() => setFileOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('fileUnderTitle', { count: selected.size })}</DialogTitle>
        <DialogContent>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
            {error && <Alert severity="error">{error}</Alert>}
            <StageItemPicker stages={stages} stageId={place.stageId} itemId={place.itemId} onChange={setPlace} emptyLabel={t('notSorted')} />
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setFileOpen(false)}>{t('cancel')}</Button>
          <Button variant="contained" disabled={fileMutation.isPending} onClick={() => fileMutation.mutate({ ids: [...selected], ...place })}>
            {fileMutation.isPending ? <CircularProgress size={20} /> : t('save')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>
    </Box>
  );
}
