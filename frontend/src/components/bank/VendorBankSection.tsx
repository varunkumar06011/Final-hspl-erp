import { useEffect, useState } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  FormControlLabel,
  Stack,
  Typography,
} from '@mui/material';
import { Delete as DeleteIcon, ExpandMore as ExpandIcon } from '@mui/icons-material';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { maskAccountNumber } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../../config/api';
import type { SavedBankAccount } from '../PaymentMethodFields';
import BankAccountFields, { accountTypeKey } from './BankAccountFields';
import BankStatusChip from './BankStatusChip';
import { BankDraft, BankSectionValue, draftErrors, draftOf, newDraft } from './bankDraft';

/**
 * "Bank Account Details" inside the vendor form: every account of the vendor as an expandable
 * card. Adding and removing only changes the form; nothing is saved until the vendor is saved.
 */
export default function VendorBankSection({
  vendorId,
  value,
  onChange,
  showErrors,
}: {
  vendorId: string | null;
  value: BankSectionValue | undefined;
  onChange: (v: BankSectionValue) => void;
  showErrors: boolean;
}) {
  const { t } = useTranslation('vendors');
  const [open, setOpen] = useState<string | null>(null);

  const { data, isFetching, error } = useQuery({
    queryKey: ['/vendors', vendorId, 'bank-accounts'],
    enabled: !!vendorId && !value,
    refetchOnMount: 'always',
    queryFn: async () => (await api.get<SavedBankAccount[]>(`/vendors/${vendorId}/bank-accounts`)).data,
  });

  // The saved accounts enter the form once, fresh from the server.
  useEffect(() => {
    if (vendorId && !value && data && !isFetching) onChange({ entries: data.map(draftOf), removedIds: [] });
  }, [vendorId, value, data, isFetching, onChange]);

  const current: BankSectionValue = value ?? { entries: [], removedIds: [] };
  const loading = !!vendorId && !value && !error;
  const { entries } = current;

  const patch = (key: string, change: Partial<BankDraft>) =>
    onChange({ ...current, entries: entries.map((e) => (e.key === key ? { ...e, ...change } : e)) });
  const setPrimary = (key: string) =>
    onChange({ ...current, entries: entries.map((e) => ({ ...e, isPrimary: e.key === key })) });
  const add = () => {
    const draft = newDraft(entries.length === 0);
    setOpen(draft.key);
    onChange({ ...current, entries: [...entries, draft] });
  };
  const remove = (entry: BankDraft) => {
    const rest = entries.filter((e) => e.key !== entry.key);
    // The primary left: the first remaining account takes its place.
    if (entry.isPrimary && rest.length) rest[0] = { ...rest[0], isPrimary: true };
    onChange({ entries: rest, removedIds: entry.id ? [...current.removedIds, entry.id] : current.removedIds });
  };

  return (
    <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, p: { xs: 1, sm: 1.5 } }}>
      <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, mb: 1 }}>
        <Typography variant="body2" fontWeight={600}>{t('bankDetailsTitle')}</Typography>
        <Button size="small" onClick={add} disabled={loading || !!error || entries.length >= 20}>
          {t('addBankAccountButton')}
        </Button>
      </Stack>

      {error && <Alert severity="error">{extractErrorMessage(error)}</Alert>}
      {loading && <CircularProgress size={20} />}
      {!loading && !error && entries.length === 0 && (
        <Typography variant="caption" color="text.secondary">{t('noBankAccountsInForm')}</Typography>
      )}

      {/* "Check before you create" shows one line per account instead of every input. */}
      {entries.map((entry, i) => (
        <span
          key={entry.key}
          data-review-label={t('bankReviewLabel', { n: i + 1 })}
          data-review-value={[
            entry.accountHolderName,
            entry.bankName,
            entry.accountNumber,
            entry.ifscCode,
            entry.branchName,
            accountTypeKey(entry.accountType) && t(accountTypeKey(entry.accountType)!),
            entry.isPrimary && t('primaryTag'),
          ].filter(Boolean).join(' · ')}
        />
      ))}

      <Box data-review-skip>
      {entries.map((entry) => {
        const errors = draftErrors(entry, entries);
        const invalid = showErrors && Object.keys(errors).length > 0;
        const expanded = open === entry.key || invalid;
        return (
          <Accordion
            key={entry.key}
            expanded={expanded}
            onChange={(_e, isOpen) => setOpen(isOpen ? entry.key : null)}
            variant="outlined"
            disableGutters
            sx={{ mb: 1, borderColor: invalid ? 'error.main' : entry.isPrimary ? 'primary.main' : 'divider' }}
          >
            <AccordionSummary expandIcon={<ExpandIcon />}>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}>
                <Typography variant="body2" sx={{ wordBreak: 'break-word' }}>
                  {entry.bankName || t('newBankAccountCard')}
                  {entry.accountNumber ? ` · ${maskAccountNumber(entry.accountNumber)}` : ''}
                </Typography>
                {entry.isPrimary && <Chip size="small" color="primary" label={t('primaryTag')} />}
                {entry.saved && <BankStatusChip status={entry.saved.verificationStatus} />}
                {!entry.saved && <Chip size="small" variant="outlined" label={t('unsavedTag')} />}
              </Stack>
            </AccordionSummary>
            <AccordionDetails>
              <BankAccountFields value={entry} onChange={(c) => patch(entry.key, c)} errors={errors} showErrors={showErrors} />
              <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', mt: 1 }}>
                <FormControlLabel
                  control={<Checkbox size="small" checked={entry.isPrimary} onChange={() => setPrimary(entry.key)} />}
                  label={t('primaryAccountField')}
                />
                <Button size="small" color="error" startIcon={<DeleteIcon />} onClick={() => remove(entry)}>
                  {t('removeBankAccount')}
                </Button>
              </Stack>
            </AccordionDetails>
          </Accordion>
        );
      })}
      </Box>

      {current.removedIds.length > 0 && (
        <Typography variant="caption" color="warning.main" sx={{ display: 'block' }}>
          {t('bankRemovedOnSave', { n: current.removedIds.length })}
        </Typography>
      )}
      {entries.length > 0 && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{t('bankApprovalNote')}</Typography>
      )}
    </Box>
  );
}
