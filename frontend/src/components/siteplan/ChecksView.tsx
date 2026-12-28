import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Button, Chip, CircularProgress, FormControlLabel, Paper, Stack, Switch, TextField, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import { useToast } from '../ToastProvider';
import { apiError, fmtPlanDate } from '../../utils/sitePlan';
import { invalidatePlanQueries } from './SiteWorkEntry';

export interface PlanCheck {
  id: string;
  key: string;
  kind: string;
  title: string;
  floor: string | null;
  gateKey: string | null;
  gateName: string | null;
  owner: string | null;
  authority: string | null;
  beforeText: string | null;
  ifMissed: string | null;
  pour: boolean;
  signOffs: { SITE: { at: string; by: string | null } | null; MEP: { at: string; by: string | null } | null; VENDOR: { at: string; by: string | null } | null };
  doneAt: string | null;
  complete: boolean;
  missing: string[];
}

/** One check: its words, what happens if it is missed, and the sign-offs (three for a pour checklist). */
export function CheckCard({ c, canUndo }: { c: PlanCheck; canUndo: boolean }) {
  const { t } = useTranslation('sitePlan');
  const toast = useToast();
  const qc = useQueryClient();
  const [vendor, setVendor] = useState('');
  const sign = useMutation({
    mutationFn: async (v: { who: 'SITE' | 'MEP' | 'VENDOR' | 'DONE'; name?: string; undo?: boolean }) => (await api.post(`/site-plan/checks/${c.id}/sign`, v)).data,
    onSuccess: () => toast.success(t('checks.saved')),
    onError: (e) => toast.error(apiError(e, 'Could not save.')),
    onSettled: () => void invalidatePlanQueries(qc),
  });
  const slots: { who: 'SITE' | 'MEP' | 'VENDOR'; label: string }[] = [
    { who: 'SITE', label: t('checks.pourSite') },
    { who: 'MEP', label: t('checks.pourMep') },
    { who: 'VENDOR', label: t('checks.pourVendor') },
  ];
  return (
    <Paper variant="outlined" sx={{ p: 1.25, borderColor: c.complete ? 'success.main' : 'divider' }}>
      <Stack direction="row" justifyContent="space-between" spacing={1}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="caption" color="text.secondary">{[c.key, c.floor, c.authority].filter(Boolean).join(' · ')}</Typography>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>{c.title}</Typography>
          {c.gateName && <Typography variant="caption" color="text.secondary" display="block">{t('checks.gates', { name: c.gateName })}</Typography>}
        </Box>
        <Chip size="small" color={c.complete ? 'success' : 'warning'} label={c.complete ? t('checks.complete') : t('checks.missing', { who: c.pour ? c.missing.map((m) => slots.find((s) => s.who === m)?.label ?? m).join(', ') : t('checks.done') })} sx={{ flexShrink: 0, maxWidth: 160 }} />
      </Stack>
      {c.ifMissed && <Typography variant="body2" color="error.main" sx={{ mt: 0.5 }}>{t('checks.ifMissed', { text: c.ifMissed })}</Typography>}
      {c.beforeText && <Typography variant="caption" color="text.secondary" display="block">{t('checks.before', { text: c.beforeText })}</Typography>}
      {c.pour ? (
        <Stack spacing={0.75} sx={{ mt: 0.75 }}>
          {slots.map((s) => {
            const so = c.signOffs[s.who];
            return (
              <Stack key={s.who} direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                <Typography variant="body2" sx={{ minWidth: 120 }}>{s.label}</Typography>
                {so ? (
                  <>
                    <Chip size="small" color="success" label={`${t('checks.signed')}${so.by ? ` · ${so.by}` : ''} · ${fmtPlanDate(so.at.slice(0, 10), false)}`} />
                    {canUndo && <Button size="small" disabled={sign.isPending} onClick={() => sign.mutate({ who: s.who, undo: true })}>{t('checks.undo')}</Button>}
                  </>
                ) : (
                  <>
                    {s.who === 'VENDOR' && <TextField size="small" placeholder={t('checks.vendorName')} value={vendor} onChange={(e) => setVendor(e.target.value.slice(0, 80))} sx={{ width: 190 }} />}
                    <Button size="small" variant="outlined" disabled={sign.isPending || (s.who === 'VENDOR' && vendor.trim().length < 2)} onClick={() => sign.mutate({ who: s.who, name: s.who === 'VENDOR' ? vendor.trim() : undefined })}>{t('checks.sign')}</Button>
                  </>
                )}
              </Stack>
            );
          })}
        </Stack>
      ) : (
        <Stack direction="row" spacing={1} sx={{ mt: 0.75 }} alignItems="center">
          {c.complete ? (
            <>
              <Chip size="small" color="success" label={`${t('checks.done')} · ${c.doneAt ? fmtPlanDate(c.doneAt.slice(0, 10), false) : ''}`} />
              {canUndo && <Button size="small" disabled={sign.isPending} onClick={() => sign.mutate({ who: 'DONE', undo: true })}>{t('checks.undo')}</Button>}
            </>
          ) : (
            <Button size="small" variant="outlined" disabled={sign.isPending} onClick={() => sign.mutate({ who: 'DONE' })}>{t('checks.markDone')}</Button>
          )}
        </Stack>
      )}
    </Paper>
  );
}

export default function ChecksView({ canUndo }: { canUndo: boolean }) {
  const { t } = useTranslation('sitePlan');
  const [openOnly, setOpenOnly] = useState(true);
  const q = useQuery({ queryKey: ['/site-plan/checks', openOnly], queryFn: async () => (await api.get('/site-plan/checks', { params: { open: openOnly } })).data.data as PlanCheck[] });
  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('checks.help')}</Typography>
      <FormControlLabel control={<Switch checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} />} label={t('checks.openOnly')} />
      {q.isLoading && <CircularProgress size={22} />}
      {q.data && q.data.length === 0 && <Typography color="text.secondary" sx={{ py: 2 }}>{t('checks.empty')}</Typography>}
      <Stack spacing={1}>
        {(q.data ?? []).slice(0, 150).map((c) => (
          <CheckCard key={c.id} c={c} canUndo={canUndo} />
        ))}
      </Stack>
    </Box>
  );
}
