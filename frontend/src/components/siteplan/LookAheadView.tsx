import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Accordion, AccordionDetails, AccordionSummary, Box, Button, Chip, CircularProgress, Paper, Stack, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { ExpandMore as ExpandIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import { useToast } from '../ToastProvider';
import { apiError, fmtPlanDate } from '../../utils/sitePlan';

interface Need { resource: string; activityKey: string; activityName: string; floor: string | null; needFrom: string; bookBy: string; leadDays: number; state: 'IN_USE' | 'OVERDUE' | 'BOOK_NOW' | 'UPCOMING'; daysToBook: number }
interface Order { kind: 'LONG_LEAD' | 'APPROVAL'; code: string; title: string; category: string | null; leadWeeks: number | null; leadDays: number | null; neededBy: string | null; actBy: string | null; overdue: boolean; gateName: string | null }
interface Starting { key: string; name: string; floor: string | null; department: string | null; start: string; critical: boolean }
interface Lead { resource: string; defaultDays: number; days: number; changed: boolean }
interface LookAhead {
  today: string;
  windowDays: number;
  opening: { openingDate: string; forecastOpening: string | null; floatDays: number | null; daysLate: number; counts: { total: number; done: number; inProgress: number; critical: number } } | null;
  machines: Need[];
  starting: Starting[];
  orders: Order[];
  photosWaiting: number;
  leads: Lead[];
}

const STATE_COLOR = { IN_USE: 'default', OVERDUE: 'error', BOOK_NOW: 'warning', UPCOMING: 'info' } as const;

function Stat({ label, value, color, onClick }: { label: string; value: string | number; color?: string; onClick?: () => void }) {
  return (
    <Paper variant="outlined" onClick={onClick} sx={{ p: 1, flex: '1 1 120px', minWidth: 110, cursor: onClick ? 'pointer' : 'default' }}>
      <Typography variant="caption" color="text.secondary">{label}</Typography>
      <Typography variant="h6" sx={{ color }}>{value}</Typography>
    </Paper>
  );
}

/** The owner's look-ahead: what to book, order and prepare before work starts, all worked out from the plan. */
export default function LookAheadView({ isAdmin, onOpen, onPhotos }: { isAdmin: boolean; onOpen: (key: string) => void; onPhotos: () => void }) {
  const { t } = useTranslation('sitePlan');
  const toast = useToast();
  const qc = useQueryClient();
  const [days, setDays] = useState(42);
  const q = useQuery({ queryKey: ['/site-plan/look-ahead', days], refetchInterval: 300_000, queryFn: async () => (await api.get('/site-plan/look-ahead', { params: { days } })).data.data as LookAhead | null });
  const [edits, setEdits] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: async (v: { resource: string; days: number | null }) => (await api.put('/site-plan/look-ahead/leads', v)).data,
    onSuccess: () => { toast.success(t('lookAhead.leads.saved')); setEdits({}); qc.invalidateQueries({ queryKey: ['/site-plan/look-ahead'] }); },
    onError: (e) => toast.error(apiError(e, t('photoReview.failed'))),
  });

  if (q.isLoading) return <CircularProgress size={22} />;
  const d = q.data;
  if (!d) return <Typography variant="body2" color="text.secondary">{t('lookAhead.noPlan')}</Typography>;
  const o = d.opening;
  const book = d.machines.filter((m) => m.state === 'BOOK_NOW' || m.state === 'OVERDUE').length;
  const overdueOrders = d.orders.filter((x) => x.overdue).length;
  const late = !!o && o.daysLate > 0;

  return (
    <Box>
      <ToggleButtonGroup exclusive size="small" value={days} onChange={(_e, v) => v && setDays(v)} sx={{ mb: 1 }}>
        {[14, 42, 84].map((n) => <ToggleButton key={n} value={n} sx={{ textTransform: 'none' }}>{t(`lookAhead.window.${n}`)}</ToggleButton>)}
      </ToggleButtonGroup>

      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mb: 1.5 }}>
        {o && <Stat label={late ? t('lookAhead.kpi.late') : t('lookAhead.kpi.float')} value={t('lookAhead.kpi.days', { days: late ? o.daysLate : o.floatDays ?? 0 })} color={late ? 'error.main' : 'success.main'} />}
        {o && <Stat label={t('lookAhead.kpi.done')} value={`${o.counts.done} / ${o.counts.total}`} />}
        <Stat label={t('lookAhead.kpi.photos')} value={d.photosWaiting} color={d.photosWaiting ? 'warning.main' : undefined} onClick={onPhotos} />
        <Stat label={t('lookAhead.kpi.book')} value={book} color={book ? 'warning.main' : undefined} />
        <Stat label={t('lookAhead.kpi.orders')} value={overdueOrders} color={overdueOrders ? 'error.main' : undefined} />
      </Stack>

      <Typography variant="overline" color="text.secondary">{t('lookAhead.machines.title')}</Typography>
      {d.machines.length === 0 && <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('lookAhead.machines.empty')}</Typography>}
      <Stack spacing={0.75} sx={{ mb: 1.5 }}>
        {d.machines.map((m) => (
          <Paper key={`${m.resource}:${m.activityKey}`} variant="outlined" onClick={() => onOpen(m.activityKey)} sx={{ p: 1, cursor: 'pointer' }}>
            <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>{t(`lookAhead.machines.resources.${m.resource}`)}</Typography>
              <Chip size="small" color={STATE_COLOR[m.state]} variant={m.state === 'IN_USE' ? 'outlined' : 'filled'} label={t(`lookAhead.machines.state.${m.state}`, { count: Math.abs(m.daysToBook) })} />
            </Stack>
            <Typography variant="body2" noWrap>{m.activityName}</Typography>
            <Typography variant="caption" color="text.secondary">
              {t('lookAhead.machines.needFrom', { date: fmtPlanDate(m.needFrom) })} · {t('lookAhead.machines.bookBy', { date: fmtPlanDate(m.bookBy) })} ({t('lookAhead.machines.lead', { count: m.leadDays })})
            </Typography>
          </Paper>
        ))}
      </Stack>

      <Typography variant="overline" color="text.secondary">{t('lookAhead.orders.title')}</Typography>
      {d.orders.length === 0 && <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('lookAhead.orders.empty')}</Typography>}
      <Stack spacing={0.75} sx={{ mb: 1.5 }}>
        {d.orders.map((x) => (
          <Paper key={`${x.kind}:${x.code}`} variant="outlined" sx={{ p: 1, borderColor: x.overdue ? 'error.main' : 'divider' }}>
            <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>{t(`lookAhead.orders.${x.kind}`)}: {x.title}</Typography>
              {x.overdue && <Chip size="small" color="error" label={t('lookAhead.orders.overdue')} />}
            </Stack>
            <Typography variant="caption" color="text.secondary">
              {x.actBy ? t('lookAhead.orders.actBy', { date: fmtPlanDate(x.actBy) }) : ''}
              {x.leadWeeks ? ` · ${t('lookAhead.orders.leadWeeks', { count: x.leadWeeks })}` : x.leadDays ? ` · ${t('lookAhead.orders.leadDays', { count: x.leadDays })}` : ''}
              {x.gateName ? ` · ${t('lookAhead.orders.for', { name: x.gateName })}` : ''}
            </Typography>
          </Paper>
        ))}
      </Stack>

      <Typography variant="overline" color="text.secondary">{t('lookAhead.starting.title')}</Typography>
      {d.starting.length === 0 && <Typography variant="body2" color="text.secondary">{t('lookAhead.starting.empty')}</Typography>}
      <Stack spacing={0.5} sx={{ mb: 1.5 }}>
        {d.starting.slice(0, 30).map((s) => (
          <Paper key={s.key} variant="outlined" onClick={() => onOpen(s.key)} sx={{ p: 0.75, px: 1, display: 'flex', alignItems: 'center', gap: 1, cursor: 'pointer' }}>
            <Typography variant="caption" sx={{ minWidth: 64 }}>{fmtPlanDate(s.start)}</Typography>
            <Typography variant="body2" noWrap sx={{ flex: 1 }}>{s.name}</Typography>
            {s.critical && <Chip size="small" color="error" variant="outlined" label={t('lookAhead.starting.critical')} />}
          </Paper>
        ))}
        {d.starting.length > 30 && <Typography variant="caption" color="text.secondary">{t('lookAhead.starting.more', { count: d.starting.length - 30 })}</Typography>}
      </Stack>

      {isAdmin && (
        <Accordion variant="outlined" disableGutters>
          <AccordionSummary expandIcon={<ExpandIcon />}><Typography variant="body2">{t('lookAhead.leads.title')}</Typography></AccordionSummary>
          <AccordionDetails>
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>{t('lookAhead.leads.note')}</Typography>
            <Stack spacing={1}>
              {d.leads.map((l) => {
                const val = edits[l.resource] ?? String(l.days);
                return (
                  <Stack key={l.resource} direction="row" spacing={1} alignItems="center">
                    <Typography variant="body2" sx={{ flex: 1 }}>{t(`lookAhead.machines.resources.${l.resource}`)}{l.changed ? ` (${t('lookAhead.leads.changed')})` : ''}</Typography>
                    <TextField size="small" type="number" label={t('lookAhead.leads.days')} value={val} onChange={(e) => setEdits({ ...edits, [l.resource]: e.target.value })} sx={{ width: 92 }} inputProps={{ min: 0, max: 365 }} />
                    <Button size="small" disabled={save.isPending || val === String(l.days) || val === ''} onClick={() => save.mutate({ resource: l.resource, days: Number(val) })}>{t('lookAhead.leads.save')}</Button>
                    {l.changed && <Button size="small" color="inherit" disabled={save.isPending} onClick={() => save.mutate({ resource: l.resource, days: null })}>{t('lookAhead.leads.reset')}</Button>}
                  </Stack>
                );
              })}
            </Stack>
          </AccordionDetails>
        </Accordion>
      )}
    </Box>
  );
}
