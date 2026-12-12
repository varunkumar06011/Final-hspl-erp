import { useEffect, useState } from 'react';
import { Alert, Box, Button, Checkbox, CircularProgress, DialogActions, DialogContent, DialogTitle, FormControlLabel, FormGroup, MenuItem, TextField, Typography } from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { UserRole } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../config/api';
import ResponsiveDialog from './ResponsiveDialog';

interface ProjectRow { id: string; name: string; code: string }

export interface PhotoUploaderEdit {
  id: string;
  name: string;
  projectId: string | null;
  photoProjectIds?: string[];
}

/**
 * Create a Photo Uploader account, or edit the projects an existing one may upload into.
 * Uses the normal user endpoints (POST /auth/users, PATCH /auth/users/:id); activating,
 * deactivating and role changes stay in the Users table.
 */
export default function PhotoUploaderDialog({ open, onClose, editing }: { open: boolean; onClose: () => void; editing?: PhotoUploaderEdit | null }) {
  const { t } = useTranslation('users');
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [homeId, setHomeId] = useState('');
  const [extra, setExtra] = useState<string[]>([]);
  const [error, setError] = useState('');

  const { data } = useQuery({
    queryKey: ['/projects'],
    queryFn: async () => (await api.get('/projects')).data,
    staleTime: 5 * 60_000,
    enabled: open,
  });
  const projects: ProjectRow[] = data?.data ?? [];

  useEffect(() => {
    if (!open) return;
    setError('');
    setName(editing?.name ?? '');
    setPhone('');
    setHomeId(editing?.projectId ?? '');
    setExtra(editing?.photoProjectIds ?? []);
  }, [open, editing]);
  useEffect(() => {
    if (open && !homeId && projects.length > 0) setHomeId(data?.activeProjectId ?? projects[0].id);
  }, [open, homeId, projects, data]);

  const save = useMutation({
    mutationFn: async () => {
      const photoProjectIds = extra.filter((id) => id !== homeId);
      if (editing) {
        return (await api.patch(`/auth/users/${editing.id}`, { photoProjectIds, ...(homeId ? { projectId: homeId } : {}) })).data;
      }
      const normalised = phone.trim().replace(/[\s-]/g, '');
      return (await api.post('/auth/users', { name: name.trim(), phone: normalised.startsWith('+') ? normalised : `+91${normalised}`, role: UserRole.PHOTO_UPLOADER, projectId: homeId, photoProjectIds })).data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['/auth/users'] });
      onClose();
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
  });

  const valid = !!homeId && (editing ? true : name.trim().length > 0 && /^\+?[0-9]{10,}$/.test(phone.trim().replace(/[\s-]/g, '')) );

  return (
    <ResponsiveDialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>{editing ? t('uploaderEditTitle', { name: editing.name }) : t('uploaderCreateTitle')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, mt: 1 }}>
          {!editing && (
            <>
              <Typography variant="body2" color="text.secondary">{t('uploaderHelp')}</Typography>
              <TextField label={t('name')} value={name} onChange={(e) => setName(e.target.value)} autoFocus inputProps={{ maxLength: 100 }} />
              <TextField label={t('phone')} value={phone} onChange={(e) => setPhone(e.target.value)} helperText={t('uploaderPhoneHelp')} inputProps={{ inputMode: 'tel' }} />
            </>
          )}
          <TextField select label={t('uploaderHomeProject')} value={homeId} onChange={(e) => setHomeId(e.target.value)}>
            {projects.map((p) => <MenuItem key={p.id} value={p.id}>{p.name}</MenuItem>)}
          </TextField>
          {projects.length > 1 && (
            <Box>
              <Typography variant="subtitle2">{t('uploaderMoreProjects')}</Typography>
              <FormGroup>
                {projects.filter((p) => p.id !== homeId).map((p) => (
                  <FormControlLabel
                    key={p.id}
                    control={<Checkbox checked={extra.includes(p.id)} onChange={(e) => setExtra((cur) => (e.target.checked ? [...cur, p.id] : cur.filter((x) => x !== p.id)))} />}
                    label={p.name}
                  />
                ))}
              </FormGroup>
            </Box>
          )}
          {error && <Alert severity="error">{error}</Alert>}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="contained" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? <CircularProgress size={18} /> : editing ? t('uploaderSave') : t('uploaderCreate')}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
