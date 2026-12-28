import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Chip, CircularProgress, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import { useToast } from '../ToastProvider';
import { apiError, fmtPlanDate } from '../../utils/sitePlan';
import { invalidatePlanQueries } from './SiteWorkEntry';

interface OfficeItem {
  id: string;
  kind: 'APPROVAL' | 'LONG_LEAD' | 'DRAWING' | 'CONFLICT';
  code: string;
  status: string;
  statuses: string[];
  note: string | null;
  title: string;
  detail: string | null;
  authority: string | null;
  raisedWith: string | null;
  gateName: string | null;
  applyBy: string | null;
  orderBy: string | null;
  neededBy: string | null;
  forecast: string | null;
  overdue: boolean;
  tasks: { key: string; name: string }[];
}

const GROUPS: { kind: OfficeItem['kind']; label: string }[] = [
  { kind: 'APPROVAL', label: 'approvals' },
  { kind: 'LONG_LEAD', label: 'longLead' },
  { kind: 'DRAWING', label: 'drawings' },
  { kind: 'CONFLICT', label: 'conflicts' },
];

function OfficeCard({ o, canEdit }: { o: OfficeItem; canEdit: boolean }) {
  const { t } = useTranslation('sitePlan');
  const toast = useToast();
  const qc = useQueryClient();
  const [note, setNote] = useState(o.note ?? '');
  const save = useMutation({
    mutationFn: async (v: { status?: string; note?: string | null }) => (await api.patch(`/site-plan/office/${o.kind}/${encodeURIComponent(o.code)}`, v)).data,
    onSuccess: () => toast.success(t('item.saved')),
    onError: (e) => toast.error(apiError(e, 'Could not save.')),
    onSettled: () => void invalidatePlanQueries(qc),
  });
  const dateLine = o.applyBy ? t('office.applyBy', { date: fmtPlanDate(o.applyBy) }) : o.orderBy ? t('office.orderBy', { date: fmtPlanDate(o.orderBy) }) : o.neededBy ? t(o.kind === 'DRAWING' ? 'office.closeBy' : 'office.neededBy', { date: fmtPlanDate(o.neededBy) }) : '';
  return (
    <Paper variant="outlined" sx={{ p: 1.25, borderColor: o.overdue ? 'error.main' : 'divider' }}>
      <Typography variant="caption" color="text.secondary">{[o.code, o.authority && t('office.authority', { who: o.authority }), o.raisedWith && t('office.raised', { who: o.raisedWith })].filter(Boolean).join(' · ')}</Typography>
      <Typography variant="body2" sx={{ fontWeight: 600 }}>{o.title}</Typography>
      {o.detail && <Typography variant="caption" color="text.secondary" display="block">{o.detail}</Typography>}
      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mt: 0.5 }} alignItems="center">
        {dateLine && <Chip size="small" color={o.overdue ? 'error' : 'default'} label={o.overdue ? `${dateLine} · ${t('office.overdue')}` : dateLine} />}
        {o.forecast && o.neededBy && <Chip size="small" variant="outlined" label={t('office.forecast', { date: fmtPlanDate(o.forecast) })} />}
        {o.gateName && <Typography variant="caption" color="text.secondary">{t('office.gate', { name: o.gateName })}</Typography>}
      </Stack>
      {o.tasks.length > 0 && <Typography variant="caption" color="text.secondary" display="block">{o.tasks.map((x) => x.name).join('; ').slice(0, 160)}</Typography>}
      <Stack direction="row" spacing={1} sx={{ mt: 0.75 }} alignItems="center" flexWrap="wrap" useFlexGap>
        <TextField select size="small" label={t('office.status')} value={o.status} disabled={!canEdit || save.isPending} onChange={(e) => save.mutate({ status: e.target.value })} sx={{ minWidth: 170 }}>
          {o.statuses.map((s) => (
            <MenuItem key={s} value={s}>{t(`office.statusNames.${s}`, s)}</MenuItem>
          ))}
        </TextField>
        {canEdit && (
          <TextField size="small" label={t('office.note')} value={note} onChange={(e) => setNote(e.target.value.slice(0, 300))} onBlur={() => note !== (o.note ?? '') && save.mutate({ note: note.trim() || null })} sx={{ flex: 1, minWidth: 160 }} />
        )}
      </Stack>
      {!canEdit && o.note && <Typography variant="caption" display="block">{o.note}</Typography>}
    </Paper>
  );
}

export default function OfficeView({ canEdit }: { canEdit: boolean }) {
  const { t } = useTranslation('sitePlan');
  const q = useQuery({ queryKey: ['/site-plan/office'], queryFn: async () => (await api.get('/site-plan/office')).data.data as OfficeItem[] });
  if (q.isLoading) return <CircularProgress size={22} />;
  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('office.help')}{!canEdit ? ` ${t('office.headsOnly')}` : ''}</Typography>
      {GROUPS.map((g) => {
        const rows = (q.data ?? []).filter((o) => o.kind === g.kind);
        return (
          <Box key={g.kind} sx={{ mb: 2 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>{t(`office.${g.label}`)} ({rows.length})</Typography>
            {rows.length === 0 && <Typography variant="body2" color="text.secondary">{t('office.empty')}</Typography>}
            <Stack spacing={1}>
              {rows.map((o) => (
                <OfficeCard key={o.id} o={o} canEdit={canEdit} />
              ))}
            </Stack>
          </Box>
        );
      })}
    </Box>
  );
}
