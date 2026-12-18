import { useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Chip, DialogActions, DialogContent, DialogTitle, IconButton, TextField, Tooltip, Typography } from '@mui/material';
import { LockOutlined as LockIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import type { EditAccessEntityType } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../config/api';
import { useEditAccess } from '../hooks/useEditAccess';
import { useToast } from './ToastProvider';
import ResponsiveDialog from './ResponsiveDialog';
import { dateLocale } from '../i18n';

interface Props {
  entityType: EditAccessEntityType;
  entityId: string;
  entityNumber: string;
  /** The record is already head-approved: a Supervisor has to ask before editing. */
  locked: boolean;
  /** The normal edit control; shown as it is when the person may edit now. */
  children: ReactNode;
  /** `icon` for table rows, `button` for detail panels. */
  variant?: 'icon' | 'button';
}

/**
 * Wraps an "Edit" control of a material request / PO.
 *  - not a Supervisor, or the record is not approved yet: the control, unchanged;
 *  - approved and no access: "Request edit access" (asks for a reason, goes to the admins' My Work);
 *  - waiting: a disabled "Edit access requested" chip;
 *  - approved by an admin: the control again (their edit stands, no re-approval);
 *  - rejected: the admin's note and "Ask again".
 * `data-edit-keep` keeps these controls visible for Supervisors (the global edit lock hides Edit icons).
 */
export default function EditAccessGate({ entityType, entityId, entityNumber, locked, children, variant = 'button' }: Props) {
  const { t } = useTranslation('editAccess');
  const { stateFor } = useEditAccess();
  const state = stateFor(entityType, entityId, locked);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const queryClient = useQueryClient();
  const toast = useToast();

  const ask = useMutation({
    mutationFn: async (v: { reason: string }) => (await api.post('/edit-access', { entityType, entityId, reason: v.reason })).data,
    onSuccess: () => {
      setOpen(false);
      setReason('');
      toast.success(t('sent'));
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['/edit-access/mine'] }),
  });

  if (state.kind === 'FREE') return <span data-edit-keep="" style={{ display: 'contents' }}>{children}</span>;

  if (state.kind === 'GRANTED') {
    const until = state.row.expiresAt ? new Date(state.row.expiresAt).toLocaleString(dateLocale(), { dateStyle: 'medium', timeStyle: 'short' }) : '';
    return (
      <span data-edit-keep="" style={{ display: 'contents' }}>
        {children}
        {variant === 'button' && until && (
          <Typography component="span" variant="caption" color="success.main" sx={{ alignSelf: 'center' }}>
            {t('until', { when: until })}
          </Typography>
        )}
      </span>
    );
  }

  if (state.kind === 'PENDING') {
    return (
      <span data-edit-keep="" style={{ display: 'contents' }}>
        <Tooltip title={state.row.reason}>
          <Chip size="small" color="warning" variant="outlined" icon={<LockIcon />} label={t('waiting')} />
        </Tooltip>
      </span>
    );
  }

  const openDialog = () => {
    setError('');
    setOpen(true);
  };
  return (
    <span data-edit-keep="" style={{ display: 'contents' }}>
      {state.kind === 'REJECTED' && variant === 'button' && (
        <Typography component="span" variant="caption" color="error" sx={{ alignSelf: 'center' }}>
          {state.row.decisionNote ? t('rejectedWithNote', { note: state.row.decisionNote }) : t('rejected')}
        </Typography>
      )}
      {variant === 'icon' ? (
        <Tooltip title={t('request')}>
          <IconButton size="small" color="warning" onClick={openDialog} aria-label={t('request')}>
            <LockIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      ) : (
        <Button size="small" color="warning" startIcon={<LockIcon />} onClick={openDialog}>
          {state.kind === 'REJECTED' ? t('askAgain') : t('request')}
        </Button>
      )}
      <ResponsiveDialog open={open} onClose={() => setOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>{t('title', { number: entityNumber })}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ mb: 1.5 }}>{t('body')}</Typography>
          <TextField
            autoFocus
            fullWidth
            multiline
            minRows={3}
            label={t('reason')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            inputProps={{ maxLength: 500 }}
            helperText={t('reasonHelp')}
          />
          {error && <Alert severity="error" sx={{ mt: 1.5 }}>{error}</Alert>}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)}>{t('cancel')}</Button>
          <Button variant="contained" disabled={reason.trim().length < 5 || ask.isPending} onClick={() => ask.mutate({ reason: reason.trim() })}>
            {t('send')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>
    </span>
  );
}

