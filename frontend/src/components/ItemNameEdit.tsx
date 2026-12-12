import { useState } from 'react';
import { Alert, Box, Button, CircularProgress, DialogActions, DialogContent, DialogTitle, IconButton, Stack, TextField, Tooltip } from '@mui/material';
import { EditOutlined } from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { canManageCatalog, catalogSpecKey } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../config/api';
import { useAuthStore } from '../stores/authStore';
import ResponsiveDialog from './ResponsiveDialog';
import { CATALOG_QUERY_KEY } from './MaterialAutocomplete';

interface Item {
  name: string;
  specs: { id: string; value: string }[];
}

/**
 * Pencil beside a material line: edits the item's shared description (name, specification) from
 * whichever module shows it. Saves to the item catalog, the one source every module reads.
 */
export default function ItemNameEdit({ itemId, specification }: { itemId?: string | null; specification?: string | null }) {
  const { t } = useTranslation('catalog');
  const user = useAuthStore((s) => s.user);
  const [open, setOpen] = useState(false);

  if (!itemId || !user || !canManageCatalog(user.role, user.extraPermissions)) return null;
  return (
    // Clicks (also inside the dialog) must not reach the row the pencil sits in.
    <Box component="span" onClick={(e) => e.stopPropagation()}>
      <Tooltip title={t('editName')}>
        <IconButton size="small" aria-label={t('editName')} onClick={() => setOpen(true)} sx={{ ml: 0.5, p: 0.25 }}>
          <EditOutlined sx={{ fontSize: '0.95rem' }} />
        </IconButton>
      </Tooltip>
      {open && <EditDialog itemId={itemId} specification={specification} onClose={() => setOpen(false)} />}
    </Box>
  );
}

function EditDialog({ itemId, specification, onClose }: { itemId: string; specification?: string | null; onClose: () => void }) {
  const { t } = useTranslation('catalog');
  const { t: tc } = useTranslation();
  const queryClient = useQueryClient();
  const [name, setName] = useState<string | null>(null);
  const [spec, setSpec] = useState<string | null>(null);

  const item = useQuery<Item>({
    queryKey: ['/catalog/item', itemId],
    queryFn: async () => (await api.get(`/catalog/items/${itemId}`)).data,
  });
  // A finalized document may show a specification that has been renamed since: nothing to edit then.
  const specRow = item.data?.specs.find((s) => catalogSpecKey(s.value) === catalogSpecKey(specification));
  const nameValue = name ?? item.data?.name ?? '';
  const specValue = spec ?? specRow?.value ?? '';
  const nameChanged = !!item.data && nameValue.trim() !== item.data.name;
  const specChanged = !!specRow && specValue.trim() !== specRow.value;

  const save = useMutation({
    mutationFn: async (v: { name?: string; spec?: { id: string; value: string } }) => {
      if (v.name) await api.patch(`/catalog/items/${itemId}`, { name: v.name });
      if (v.spec) await api.patch(`/catalog/specs/${v.spec.id}`, { value: v.spec.value });
    },
    onSuccess: onClose,
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: CATALOG_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ['/catalog/item'] });
    },
  });

  return (
    <ResponsiveDialog open onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle>{t('editName')}</DialogTitle>
      <DialogContent>
        {item.isLoading ? (
          <CircularProgress size={24} />
        ) : (
          <Stack spacing={2} sx={{ pt: 1 }}>
            <Alert severity="info">{t('editNameNote')}</Alert>
            {(item.isError || save.isError) && <Alert severity="error">{extractErrorMessage(item.error ?? save.error)}</Alert>}
            <TextField label={t('editNameField')} value={nameValue} onChange={(e) => setName(e.target.value)} inputProps={{ maxLength: 200 }} fullWidth autoFocus />
            {specRow && (
              <TextField label={t('editSpecField')} value={specValue} onChange={(e) => setSpec(e.target.value)} inputProps={{ maxLength: 500 }} fullWidth />
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{tc('shared.cancel')}</Button>
        <Button
          variant="contained"
          disabled={save.isPending || !nameValue.trim() || (!!specRow && !specValue.trim()) || (!nameChanged && !specChanged)}
          onClick={() =>
            save.mutate({
              name: nameChanged ? nameValue.trim() : undefined,
              spec: specChanged && specRow ? { id: specRow.id, value: specValue.trim() } : undefined,
            })
          }
        >
          {save.isPending ? <CircularProgress size={18} /> : t('editSave')}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
