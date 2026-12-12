import { useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  IconButton,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import { Delete as DeleteIcon, Edit as EditIcon, Star as PrimaryIcon, StarBorder as MakePrimaryIcon } from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BankVerificationStatus, canVerifyBankAccount, UserRole } from '@hospital-erp/shared';
import ResponsiveDialog from './ResponsiveDialog';
import api, { extractErrorMessage } from '../config/api';
import { useAuthStore } from '../stores/authStore';
import type { SavedBankAccount } from './PaymentMethodFields';
import BankAccountFields, { accountTypeKey } from './bank/BankAccountFields';
import BankStatusChip from './bank/BankStatusChip';
import { BankDraft, draftBody, draftErrors, draftOf, newDraft } from './bank/bankDraft';

/**
 * A vendor's bank accounts: list, add, edit, make primary, remove, and approve new or changed
 * ones. Every action here is saved at once and shows only after the server confirms it.
 */
export default function VendorBankAccountsDialog({
  vendorId,
  vendorName,
  open,
  onClose,
  canEdit,
}: {
  vendorId: string | null;
  vendorName?: string;
  open: boolean;
  onClose: () => void;
  canEdit: boolean;
}) {
  const { t } = useTranslation('vendors');
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const canVerify = !!user && canVerifyBankAccount(user.role as UserRole, user.extraPermissions);
  const [draft, setDraft] = useState<BankDraft | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [error, setError] = useState('');

  const reset = () => { setDraft(null); setShowErrors(false); setError(''); };
  useEffect(reset, [open, vendorId]);

  const listKey = ['/vendors', vendorId, 'bank-accounts'];
  const { data, isLoading, error: loadError } = useQuery({
    queryKey: listKey,
    enabled: open && !!vendorId,
    queryFn: async () => (await api.get<SavedBankAccount[]>(`/vendors/${vendorId}/bank-accounts`)).data,
  });
  const accounts = data ?? [];

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['/vendors'] });
    queryClient.invalidateQueries({ queryKey: ['/material-purchase-requests'] });
  };
  const done = () => { reset(); refresh(); };
  const fail = (err: unknown) => { setError(extractErrorMessage(err)); refresh(); };
  const base = `/vendors/${vendorId}/bank-accounts`;

  const saveMutation = useMutation({
    mutationFn: async (d: BankDraft) => {
      const body = { ...draftBody(d), makePrimary: d.isPrimary && !d.saved?.isPrimary ? true : undefined };
      if (d.id) return (await api.patch(`${base}/${d.id}`, body)).data;
      return (await api.post(base, body)).data;
    },
    onSuccess: done,
    onError: fail,
  });
  const primaryMutation = useMutation({
    mutationFn: async (id: string) => (await api.patch(`${base}/${id}`, { makePrimary: true })).data,
    onSuccess: done,
    onError: fail,
  });
  const deleteMutation = useMutation({
    mutationFn: async (id: string) => (await api.delete(`${base}/${id}`)).data,
    onSuccess: done,
    onError: fail,
  });
  const verifyMutation = useMutation({
    mutationFn: async ({ account, approve }: { account: SavedBankAccount; approve: boolean }) =>
      (await api.post(`${base}/${account.id}/verify`, { approve, updatedAt: account.updatedAt })).data,
    onSuccess: done,
    onError: fail,
  });

  const errors = draft ? draftErrors(draft, [...accounts.filter((a) => a.id !== draft.id).map(draftOf), draft]) : {};
  const busy = saveMutation.isPending || primaryMutation.isPending || deleteMutation.isPending || verifyMutation.isPending;
  const save = () => {
    if (!draft) return;
    if (Object.keys(errors).length) { setShowErrors(true); return; }
    saveMutation.mutate(draft);
  };

  return (
    <ResponsiveDialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{t('bankAccountsTitle', { name: vendorName ?? '' })}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Typography variant="body2" color="text.secondary">{t('bankAccountsHelp')}</Typography>
          {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
          {loadError && <Alert severity="error">{extractErrorMessage(loadError)}</Alert>}

          {isLoading && <CircularProgress size={22} />}
          {!isLoading && !loadError && accounts.length === 0 && <Alert severity="info">{t('noBankAccounts')}</Alert>}

          {accounts.map((a) => (
            <Box
              key={a.id}
              sx={{ border: '1px solid', borderColor: a.isPrimary ? 'primary.main' : 'divider', borderRadius: 1, p: 1.5 }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <Box sx={{ minWidth: 0 }}>
                  <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                    <Typography variant="subtitle2">{a.bankName || '—'}</Typography>
                    {a.isPrimary && <Chip size="small" color="primary" label={t('primaryTag')} />}
                    <BankStatusChip status={a.verificationStatus} />
                  </Stack>
                  <Typography variant="body2">{a.accountHolderName || '—'}</Typography>
                  <Typography variant="body2" sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>
                    {a.accountNumber} · {a.ifscCode}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {[a.branchName, accountTypeKey(a.accountType) && t(accountTypeKey(a.accountType)!)].filter(Boolean).join(' · ')}
                  </Typography>
                </Box>
                {canEdit && (
                  <Stack direction="row" spacing={0.5}>
                    {a.isPrimary ? (
                      <PrimaryIcon fontSize="small" color="primary" sx={{ alignSelf: 'center', mx: 0.5 }} />
                    ) : (
                      <Tooltip title={t('makePrimary')}>
                        <span>
                          <IconButton size="small" disabled={busy} onClick={() => primaryMutation.mutate(a.id)} aria-label={t('makePrimary')}>
                            <MakePrimaryIcon fontSize="small" />
                          </IconButton>
                        </span>
                      </Tooltip>
                    )}
                    <Tooltip title={t('editBankAccount')}>
                      <span>
                        <IconButton size="small" disabled={busy} onClick={() => { setShowErrors(false); setDraft(draftOf(a)); }} aria-label={t('editBankAccount')}>
                          <EditIcon fontSize="small" />
                        </IconButton>
                      </span>
                    </Tooltip>
                    <Tooltip title={t('removeBankAccount')}>
                      <span>
                        <IconButton size="small" color="error" disabled={busy} onClick={() => { if (window.confirm(t('confirmRemoveBank'))) deleteMutation.mutate(a.id); }} aria-label={t('removeBankAccount')}>
                          <DeleteIcon fontSize="small" />
                        </IconButton>
                      </span>
                    </Tooltip>
                  </Stack>
                )}
              </Stack>
              {canVerify && a.verificationStatus === BankVerificationStatus.PENDING && (
                <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
                  <Button size="small" variant="contained" color="success" disabled={busy} onClick={() => verifyMutation.mutate({ account: a, approve: true })}>
                    {t('bankApprove')}
                  </Button>
                  <Button size="small" variant="outlined" color="error" disabled={busy} onClick={() => verifyMutation.mutate({ account: a, approve: false })}>
                    {t('bankReject')}
                  </Button>
                </Stack>
              )}
            </Box>
          ))}

          {canEdit && draft && (
            <Box sx={{ borderTop: '1px solid', borderColor: 'divider', pt: 2 }}>
              <Typography variant="subtitle2" sx={{ mb: 1 }}>
                {draft.id ? t('editBankAccount') : t('addBankAccount')}
              </Typography>
              <BankAccountFields value={draft} onChange={(c) => setDraft((d) => (d ? { ...d, ...c } : d))} errors={errors} showErrors={showErrors} />
              <FormControlLabel
                sx={{ mt: 0.5 }}
                control={<Checkbox size="small" checked={draft.isPrimary} disabled={!!draft.saved?.isPrimary} onChange={(e) => setDraft({ ...draft, isPrimary: e.target.checked })} />}
                label={t('primaryAccountField')}
              />
            </Box>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        {draft && <Button onClick={reset}>{t('cancel')}</Button>}
        <Button onClick={onClose}>{t('close')}</Button>
        {canEdit && (
          <Button
            variant="contained"
            disabled={busy || isLoading || !!loadError}
            onClick={() => (draft ? save() : setDraft(newDraft(accounts.length === 0)))}
          >
            {saveMutation.isPending ? <CircularProgress size={20} /> : draft?.id ? t('saveBankAccount') : draft ? t('saveNewBankAccount') : t('addBankAccountButton')}
          </Button>
        )}
      </DialogActions>
    </ResponsiveDialog>
  );
}
