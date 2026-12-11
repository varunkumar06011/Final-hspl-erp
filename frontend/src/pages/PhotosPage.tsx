import { useState } from 'react';
import CommentsButton from '../components/CommentsButton';
import {
  Box,
  Typography,
  Button,
  Card,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TablePagination,
  TextField,
  DialogTitle,
  DialogContent,
  DialogActions,
  Chip,
  Alert,
  CircularProgress,
  InputAdornment,
  IconButton,
} from '@mui/material';
import ResponsiveDialog from '../components/ResponsiveDialog';
import { RemoteMediaViewer } from '../components/MediaViewer';
import {
  Add as AddIcon,
  Search as SearchIcon,
  Close as CloseIcon,
  Edit as EditIcon,
  PhotoLibrary as PhotosIcon,
} from '@mui/icons-material';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { PhotoTag } from '@hospital-erp/shared';
import { enumLabel } from '../utils/enumOptions';
import { enumToOptions, formatDate, STATUS_COLORS } from '../utils/enumOptions';
import api, { extractErrorMessage } from '../config/api';
import { indiaDay } from '../utils/constructionProgress';

/** One batch shares a description and a date; more than this is better split by day. */
const MAX_PHOTOS = 20;
import { SecureImage } from '../components/SecureImage';
import CreatableSelect from '../components/CreatableSelect';
import ResponsiveTable from '../components/ResponsiveTable';
import RefreshButton from '../components/RefreshButton';

import { useTranslation } from 'react-i18next';
import UploadSourceButton from '../components/UploadSourceButton';
import CameraCapture from '../components/CameraCapture';
import PhotoThumbs from '../components/PhotoThumbs';
import { patchRow, pendingProps, useOptimistic } from '../utils/optimistic';
import { useCreateReview } from '../components/CreateReview';
export default function PhotosPage() {
  const { t } = useTranslation('photos');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(20);
  const [search, setSearch] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<Record<string, unknown>>({});
  const [error, setError] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [sent, setSent] = useState(0);
  const [editing, setEditing] = useState<{ id: string; caption: string; workDate: string; was: string } | null>(null);
  const [editError, setEditError] = useState('');
  const [previewPhoto, setPreviewPhoto] = useState<Record<string, unknown> | null>(null);
  const queryClient = useQueryClient();

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['/photos', page, pageSize, search],
    queryFn: async () => {
      const params: Record<string, unknown> = { page: page + 1, pageSize };
      if (search) params.search = search;
      const response = await api.get('/photos', { params });
      return response.data;
    },
  });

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
        await api.post('/photos/upload', formData, { headers: { 'Content-Type': 'multipart/form-data' } });
        setSent(i + 1);
        setFiles((left) => left.filter((f) => f !== photos[i]));
      }
    },
    onSuccess: () => {
      setDialogOpen(false);
      setForm({});
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['/photos'] }),
  });

  const { apply, restore } = useOptimistic();
  const editMutation = useMutation({
    mutationFn: async (edit: NonNullable<typeof editing>) => {
      await api.patch(`/photos/${edit.id}`, {
        caption: edit.caption.trim(),
        // An unchanged date keeps the time it was taken.
        takenAt: edit.workDate !== edit.was ? edit.workDate : undefined,
      });
    },
    onMutate: (edit) => {
      setEditing(null);
      setEditError('');
      return apply(['/photos'], patchRow(edit.id, { caption: edit.caption.trim() }));
    },
    onError: (err: unknown, edit, snapshot) => {
      restore(snapshot);
      setEditError(extractErrorMessage(err));
      setEditing(edit);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['/photos'] }),
  });

  const addFile = (file: File) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 50 * 1024 * 1024) {
      setError(t('errType'));
      return;
    }
    setError('');
    setFiles((list) => (list.length < MAX_PHOTOS ? [...list, file] : list));
  };

  const rows = data?.data ?? [];
  const pagination = data?.pagination ?? { page: 1, pageSize: 20, total: 0, totalPages: 0 };

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, flexWrap: 'wrap' }}>
        <Typography variant="h5" fontWeight={600} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' } }}>{t('title')}</Typography>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', justifyContent: { xs: 'flex-end', md: 'flex-end' }, width: { xs: '100%', md: 'auto' } }}>
          <RefreshButton onClick={() => refetch()} />
          <Button variant="contained" startIcon={<AddIcon />} onClick={() => { setForm({ tag: PhotoTag.DURING }); setFiles([]); setError(''); setDialogOpen(true); }}>
            {t('uploadPhoto')}
          </Button>
        </Box>
      </Box>

      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}

      <Card>
        <Box sx={{ p: 2 }}>
          <TextField
            size="small"
            placeholder={t('search')}
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(0); }}
            InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
            sx={{ width: { xs: '100%', sm: 300 } }}
          />
        </Box>

        <ResponsiveTable>
        <TableContainer sx={{ overflowX: 'auto' }}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={{ fontWeight: 600 }}>{t('image')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('caption')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('tag')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('zone')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('date')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }} align="right">{t('actions')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {isLoading ? (
                <TableRow><TableCell colSpan={5} align="center" sx={{ py: 4 }}><CircularProgress size={32} /></TableCell></TableRow>
              ) : rows.length === 0 ? (
                <TableRow><TableCell colSpan={5} align="center" sx={{ py: 4 }}><Typography color="text.secondary">{t('none')}</Typography></TableCell></TableRow>
              ) : (
                rows.map((row: Record<string, unknown>) => (
                  <TableRow key={row.id as string} hover {...pendingProps(row)}>
                    <TableCell data-label={t('image')}>
                      <Box
                        onClick={() => setPreviewPhoto(row)}
                        sx={{ cursor: 'pointer', '&:hover': { opacity: 0.8 }, borderRadius: 1, overflow: 'hidden', display: 'inline-block' }}
                      >
                        <SecureImage route="photos" id={row.id as string} alt={String(row.caption ?? '')} sx={{ width: 60, height: 60 }} />
                      </Box>
                    </TableCell>
                    <TableCell data-label={t('caption')}>{String(row.caption ?? '—')}</TableCell>
                    <TableCell data-label={t('tag')}><Chip label={enumLabel(row.tag)} size="small" color={STATUS_COLORS[String(row.tag)] ?? 'default'} /></TableCell>
                    <TableCell data-label={t('zone')}>{String(row.zone ?? '—')}</TableCell>
                    <TableCell data-label={t('date')}>{formatDate(row.takenAt)}</TableCell>
                    <TableCell data-label={t('actions')} align="right">
                      <IconButton
                        size="small"
                        aria-label={t('edit')}
                        title={t('edit')}
                        onClick={() => {
                          const day = indiaDay(String(row.takenAt));
                          setEditError('');
                          setEditing({ id: String(row.id), caption: String(row.caption ?? ''), workDate: day, was: day });
                        }}
                      >
                        <EditIcon fontSize="small" />
                      </IconButton>
                      <CommentsButton entityType="PHOTO" entityId={row.id as string} entityLabel={String(row.caption ?? '')} url="/photos" />
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </TableContainer>
        </ResponsiveTable>

        <TablePagination
          component="div"
          count={pagination.total}
          page={page}
          onPageChange={(_e, p) => setPage(p)}
          rowsPerPage={pageSize}
          onRowsPerPageChange={(e) => { setPageSize(parseInt(e.target.value, 10)); setPage(0); }}
          rowsPerPageOptions={[10, 20, 50]}
          sx={{ '& .MuiTablePagination-toolbar': { flexWrap: 'wrap' } }}
        />
      </Card>

      <ResponsiveDialog open={dialogOpen} onClose={() => setDialogOpen(false)} maxWidth="sm" fullWidth>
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
          <Button onClick={() => setDialogOpen(false)}>{t('cancel')}</Button>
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

      <ResponsiveDialog open={!!editing} onClose={() => setEditing(null)} maxWidth="sm" fullWidth>
        <DialogTitle>{t('editPhoto')}</DialogTitle>
        <DialogContent>
          {editing && (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
              {editError && <Alert severity="error">{editError}</Alert>}
              <TextField
                required
                label={t('caption')}
                value={editing.caption}
                onChange={(e) => setEditing({ ...editing, caption: e.target.value })}
                inputProps={{ maxLength: 500 }}
                fullWidth
                size="small"
              />
              <TextField
                required
                type="date"
                label={t('workDate')}
                value={editing.workDate}
                onChange={(e) => setEditing({ ...editing, workDate: e.target.value })}
                InputLabelProps={{ shrink: true }}
                inputProps={{ max: indiaDay(new Date()) }}
                fullWidth
                size="small"
              />
            </Box>
          )}
        </DialogContent>
        <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
          <Button onClick={() => setEditing(null)}>{t('cancel')}</Button>
          <Button
            variant="contained"
            disabled={!editing?.caption.trim() || !editing?.workDate || editing.workDate > indiaDay(new Date())}
            onClick={() => editing && editMutation.mutate(editing)}
          >
            {t('save')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* Image preview dialog — click thumbnail to view full image */}
      <ResponsiveDialog hideCloseButton
        open={!!previewPhoto}
        onClose={() => setPreviewPhoto(null)}
        maxWidth="lg"
        fullWidth
        PaperProps={{ sx: { bgcolor: 'background.paper' } }}
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', pr: 1 }}>
          <Typography variant="h6" component="span" fontWeight={600}>
            {previewPhoto ? String(previewPhoto.caption ?? t('sitePhoto')) : ''}
          </Typography>
          <IconButton onClick={() => setPreviewPhoto(null)} size="small">
            <CloseIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent dividers sx={{ p: 0, textAlign: 'center', bgcolor: 'common.black' }}>
          {previewPhoto && (
            <Box sx={{ p: 1, bgcolor: 'background.paper', textAlign: 'left' }}>
              <RemoteMediaViewer route="photos" id={previewPhoto.id as string} fileName={`${String(previewPhoto.caption ?? 'photo')}.jpg`} maxHeight="65vh" />
            </Box>
          )}
        </DialogContent>
        {previewPhoto && (
          <DialogActions sx={{ flexWrap: 'wrap', gap: 1, p: 2, justifyContent: 'flex-start' }}>
            <Chip label={String(previewPhoto.tag ?? '')} size="small" color={STATUS_COLORS[String(previewPhoto.tag)] ?? 'default'} />
            {previewPhoto.zone ? <Chip label={String(previewPhoto.zone)} size="small" variant="outlined" /> : null}
            <Typography variant="body2" color="text.secondary" sx={{ ml: 'auto' }}>
              {formatDate(previewPhoto.takenAt)}
            </Typography>
          </DialogActions>
        )}
      </ResponsiveDialog>
    </Box>
  );
}
