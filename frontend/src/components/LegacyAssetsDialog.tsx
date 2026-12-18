import { useState } from 'react';
import {
  Alert, Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  List, ListItemButton, ListItemIcon, ListItemText, Typography,
} from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';

interface Candidate {
  id: string;
  name: string;
  units: number;
  reason: 'NO_NUMBERS' | 'LOOKS_ASSET' | 'UNSURE';
}

/** Gives stock that predates asset numbering its numbers; the user picks which items. */
export default function LegacyAssetsDialog({ onClose }: { onClose: () => void }) {
  const { t: tr } = useTranslation('assets');
  const queryClient = useQueryClient();
  // Only what the user has changed; items already typed as assets start ticked.
  const [ticks, setTicks] = useState<Record<string, boolean>>({});

  const { data, isLoading, error } = useQuery({
    queryKey: ['/assets/legacy'],
    queryFn: async () => (await api.get('/assets/legacy')).data.data as Candidate[],
    staleTime: 0,
  });
  const rows = data ?? [];
  const isTicked = (c: Candidate) => ticks[c.id] ?? c.reason === 'NO_NUMBERS';
  const picked = rows.filter(isTicked);

  const number = useMutation({
    mutationFn: async (itemIds: string[]) => (await api.post('/assets/legacy/number', { itemIds })).data as { created: number },
    onSettled: () => {
      for (const key of ['/assets/legacy', '/assets', '/assets/stats', '/inventory/items']) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
      setTicks({});
    },
  });

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>{tr('legacy.title')}</DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{tr('legacy.intro')}</Typography>
        {(error || number.error) && <Alert severity="error" sx={{ mb: 1 }}>{extractErrorMessage(error ?? number.error)}</Alert>}
        {number.data && <Alert severity="success" sx={{ mb: 1 }}>{tr('legacy.done', { count: number.data.created })}</Alert>}
        {isLoading ? (
          <CircularProgress size={24} />
        ) : rows.length === 0 ? (
          <Typography variant="body2">{tr('legacy.none')}</Typography>
        ) : (
          <List dense>
            {rows.map((c) => (
              <ListItemButton key={c.id} onClick={() => setTicks({ ...ticks, [c.id]: !isTicked(c) })}>
                <ListItemIcon sx={{ minWidth: 40 }}>
                  <Checkbox edge="start" checked={isTicked(c)} tabIndex={-1} disableRipple />
                </ListItemIcon>
                <ListItemText primary={c.name} secondary={tr('legacy.pieces', { count: c.units })} />
                <Chip size="small" variant="outlined" color={c.reason === 'UNSURE' ? 'default' : 'primary'} label={tr(`legacy.${c.reason}`)} />
              </ListItemButton>
            ))}
          </List>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{tr('legacy.cancel')}</Button>
        <Button
          variant="contained"
          disabled={picked.length === 0 || number.isPending}
          onClick={() => number.mutate(picked.slice(0, 100).map((c) => c.id))}
        >
          {number.isPending ? <CircularProgress size={20} /> : tr('legacy.confirm')}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
