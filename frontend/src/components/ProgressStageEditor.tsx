import { useState } from 'react';
import { Alert, Box, Button, DialogActions, DialogContent, DialogTitle, IconButton, Stack, TextField, Typography } from '@mui/material';
import { ArrowDownward as DownIcon, ArrowUpward as UpIcon, Delete as DeleteIcon } from '@mui/icons-material';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import type { Stage } from '../utils/progressStages';
import ResponsiveDialog from './ResponsiveDialog';

interface Props {
  open: boolean;
  onClose: () => void;
  stages: Stage[];
}

/** Add, rename, re-weigh, reorder and remove stages and their work items. Each change saves at once. */
export default function ProgressStageEditor({ open, onClose, stages }: Props) {
  const { t } = useTranslation('progress');
  const queryClient = useQueryClient();
  const [error, setError] = useState('');
  const [newStage, setNewStage] = useState('');
  const [newItem, setNewItem] = useState<Record<string, string>>({});

  const call = useMutation({
    mutationFn: async (req: { method: 'post' | 'patch' | 'delete'; url: string; data?: unknown }) => api.request({ method: req.method, url: req.url, data: req.data }),
    onError: (err) => setError(extractErrorMessage(err)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['/progress-stages'] }),
  });
  const run = (method: 'post' | 'patch' | 'delete', url: string, data?: unknown) => {
    setError('');
    call.mutate({ method, url, data });
  };
  const move = (ids: string[], index: number, by: number, url: string) => {
    const next = [...ids];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    run('post', url, { ids: next });
  };

  const confirmDelete = (message: string) => window.confirm(message);

  return (
    <ResponsiveDialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{t('editStages')}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
          <Alert severity="info">{t('editHint')}</Alert>
          {stages.map((stage, si) => (
            <Box key={stage.id} sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 1.5 }}>
              <Stack direction="row" spacing={1} alignItems="center">
                <TextField
                  key={`${stage.id}-${stage.name}`}
                  size="small"
                  fullWidth
                  label={t('stageName')}
                  defaultValue={stage.name}
                  inputProps={{ maxLength: 120 }}
                  onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== stage.name && run('patch', `/progress-stages/${stage.id}`, { name: e.target.value.trim() })}
                />
                <TextField
                  key={`${stage.id}-w${stage.weight}`}
                  size="small"
                  type="number"
                  label={t('weight')}
                  defaultValue={stage.weight}
                  sx={{ width: 110 }}
                  inputProps={{ min: 1, max: 1000 }}
                  onBlur={(e) => Number(e.target.value) >= 1 && Number(e.target.value) !== stage.weight && run('patch', `/progress-stages/${stage.id}`, { weight: Number(e.target.value) })}
                />
                <IconButton size="small" disabled={si === 0} onClick={() => move(stages.map((s) => s.id), si, -1, '/progress-stages/reorder')} aria-label={t('moveUp')}><UpIcon fontSize="small" /></IconButton>
                <IconButton size="small" disabled={si === stages.length - 1} onClick={() => move(stages.map((s) => s.id), si, 1, '/progress-stages/reorder')} aria-label={t('moveDown')}><DownIcon fontSize="small" /></IconButton>
                <IconButton size="small" color="error" aria-label={t('deleteStage')} onClick={() => confirmDelete(t('confirmDeleteStage', { name: stage.name })) && run('delete', `/progress-stages/${stage.id}`)}><DeleteIcon fontSize="small" /></IconButton>
              </Stack>
              <Box sx={{ pl: { xs: 1, sm: 3 }, mt: 1 }}>
                {stage.items.map((item, ii) => (
                  <Stack key={item.id} direction="row" spacing={1} alignItems="center" sx={{ mb: 0.75 }}>
                    <TextField
                      key={`${item.id}-${item.name}`}
                      size="small"
                      fullWidth
                      defaultValue={item.name}
                      inputProps={{ maxLength: 120, 'aria-label': t('itemName') }}
                      onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== item.name && run('patch', `/progress-stages/items/${item.id}`, { name: e.target.value.trim() })}
                    />
                    <TextField
                      key={`${item.id}-w${item.weight}`}
                      size="small"
                      type="number"
                      defaultValue={item.weight}
                      sx={{ width: 90 }}
                      inputProps={{ min: 1, max: 1000, 'aria-label': t('weight') }}
                      onBlur={(e) => Number(e.target.value) >= 1 && Number(e.target.value) !== item.weight && run('patch', `/progress-stages/items/${item.id}`, { weight: Number(e.target.value) })}
                    />
                    <IconButton size="small" disabled={ii === 0} onClick={() => move(stage.items.map((i) => i.id), ii, -1, '/progress-stages/items/reorder')} aria-label={t('moveUp')}><UpIcon fontSize="small" /></IconButton>
                    <IconButton size="small" disabled={ii === stage.items.length - 1} onClick={() => move(stage.items.map((i) => i.id), ii, 1, '/progress-stages/items/reorder')} aria-label={t('moveDown')}><DownIcon fontSize="small" /></IconButton>
                    <IconButton size="small" color="error" aria-label={t('deleteItem')} onClick={() => confirmDelete(t('confirmDeleteItem', { name: item.name })) && run('delete', `/progress-stages/items/${item.id}`)}><DeleteIcon fontSize="small" /></IconButton>
                  </Stack>
                ))}
                <Stack direction="row" spacing={1}>
                  <TextField
                    size="small"
                    fullWidth
                    placeholder={t('newItem')}
                    value={newItem[stage.id] ?? ''}
                    onChange={(e) => setNewItem({ ...newItem, [stage.id]: e.target.value })}
                    inputProps={{ maxLength: 120 }}
                  />
                  <Button
                    disabled={!(newItem[stage.id] ?? '').trim()}
                    onClick={() => {
                      run('post', `/progress-stages/${stage.id}/items`, { name: newItem[stage.id].trim() });
                      setNewItem({ ...newItem, [stage.id]: '' });
                    }}
                  >
                    {t('add')}
                  </Button>
                </Stack>
              </Box>
            </Box>
          ))}
          <Box>
            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>{t('addStage')}</Typography>
            <Stack direction="row" spacing={1}>
              <TextField size="small" fullWidth placeholder={t('newStage')} value={newStage} onChange={(e) => setNewStage(e.target.value)} inputProps={{ maxLength: 120 }} />
              <Button
                variant="outlined"
                disabled={!newStage.trim()}
                onClick={() => {
                  run('post', '/progress-stages', { name: newStage.trim() });
                  setNewStage('');
                }}
              >
                {t('add')}
              </Button>
            </Stack>
          </Box>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('done')}</Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
