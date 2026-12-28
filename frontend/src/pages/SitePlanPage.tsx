import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  MenuItem,
  Paper,
  Stack,
  Tab,
  Tabs,
  ToggleButton,
  ToggleButtonGroup,
  TextField,
  Typography,
} from '@mui/material';
import { useTranslation } from 'react-i18next';
import { canAdminSitePlan, inTab, isPlanHead, plannedWindow, type PlanTab } from '@hospital-erp/shared';
import api from '../config/api';
import { useAuthStore } from '../stores/authStore';
import { useToast } from '../components/ToastProvider';
import { apiError, fmtPlanDate, STATUS_COLOR, type PlanItem } from '../utils/sitePlan';
import SitePlanWarnings from '../components/siteplan/SitePlanWarnings';
import ChecksView, { CheckCard, type PlanCheck } from '../components/siteplan/ChecksView';
import OfficeView from '../components/siteplan/OfficeView';
import ConnectionsView from '../components/siteplan/ConnectionsView';
import FloorGrid from '../components/siteplan/FloorGrid';
import { invalidatePlanQueries } from '../components/siteplan/SiteWorkEntry';

interface Overview {
  name: string;
  today: string;
  openingDate: string;
  forecastOpening: string | null;
  floatDays: number | null;
  daysLate: number;
  trackingStartDate: string | null;
  counts: { total: number; done: number; inProgress: number; critical: number };
}

const TABS: PlanTab[] = ['today', 'week', 'late', 'critical', 'all'];

export default function SitePlanPage() {
  const { t } = useTranslation('sitePlan');
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const isAdmin = !!user && canAdminSitePlan(user.role, user.extraPermissions);
  const [view, setView] = useState<'plan' | 'checks' | 'office' | 'connections' | 'floors'>('plan');
  const [tab, setTab] = useState<PlanTab>('today');
  const [floor, setFloor] = useState('');
  const [department, setDepartment] = useState('');
  const [q, setQ] = useState('');
  const [params, setParams] = useSearchParams();
  const [openKey, setOpenKey] = useState<string | null>(params.get('item'));

  const overview = useQuery({ queryKey: ['/site-plan/overview'], queryFn: async () => (await api.get('/site-plan/overview')).data.data as Overview | null });
  const items = useQuery({ queryKey: ['/site-plan/activities'], queryFn: async () => (await api.get('/site-plan/activities')).data.data as PlanItem[] });

  const today = overview.data?.today ?? '';
  const floors = useMemo(() => [...new Set((items.data ?? []).map((a) => a.floor).filter((x): x is string => !!x))], [items.data]);
  const departments = useMemo(() => [...new Set((items.data ?? []).map((a) => a.department).filter((x): x is string => !!x))].sort(), [items.data]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (items.data ?? [])
      .filter((a) => (!today ? true : inTab(a, tab, today)))
      .filter((a) => (!floor || a.floor === floor) && (!department || a.department === department))
      .filter((a) => !needle || a.name.toLowerCase().includes(needle) || (a.code ?? '').toLowerCase().includes(needle))
      .slice(0, 300);
  }, [items.data, tab, today, floor, department, q]);

  if (overview.isLoading || items.isLoading) {
    return (
      <Box sx={{ p: 4, textAlign: 'center' }}>
        <CircularProgress />
      </Box>
    );
  }
  const ov = overview.data;
  if (!ov) {
    return (
      <Box sx={{ p: 2, maxWidth: 720, mx: 'auto' }}>
        <Typography variant="h5" gutterBottom>{t('title')}</Typography>
        <Alert severity="info" action={isAdmin ? <Button color="inherit" onClick={() => navigate('/site-plan/setup')}>{t('setup')}</Button> : undefined}>
          {isAdmin ? `${t('noPlan')} ${t('noPlanAdmin')}` : t('noPlan')}
        </Alert>
      </Box>
    );
  }

  const late = ov.daysLate > 0;
  const openingNote = late
    ? t('opening.late', { days: ov.daysLate })
    : ov.floatDays && ov.floatDays > 0
      ? t('opening.early', { days: ov.floatDays })
      : t('opening.onDate');

  return (
    <Box sx={{ p: { xs: 1.5, sm: 2 }, maxWidth: 900, mx: 'auto' }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 1 }}>
        <Box>
          <Typography variant="h5">{t('title')}</Typography>
          <Typography variant="body2" color="text.secondary">{t('subtitle')}</Typography>
        </Box>
        {isAdmin && (
          <Button size="small" variant="outlined" onClick={() => navigate('/site-plan/setup')}>{t('setup')}</Button>
        )}
      </Stack>

      <Paper variant="outlined" sx={{ p: 2, mb: 1.5, borderColor: late ? 'error.main' : 'divider' }}>
        <Stack direction="row" spacing={3} flexWrap="wrap" useFlexGap>
          <Box>
            <Typography variant="caption" color="text.secondary">{t('opening.forecast')}</Typography>
            <Typography variant="h6" color={late ? 'error.main' : 'success.main'}>{fmtPlanDate(ov.forecastOpening)}</Typography>
          </Box>
          <Box>
            <Typography variant="caption" color="text.secondary">{t('opening.target')}</Typography>
            <Typography variant="h6">{fmtPlanDate(ov.openingDate)}</Typography>
          </Box>
        </Stack>
        <Typography variant="body2" sx={{ mt: 0.5 }} color={late ? 'error.main' : 'text.primary'}>{openingNote}</Typography>
        <Stack direction="row" spacing={1} sx={{ mt: 1 }} flexWrap="wrap" useFlexGap>
          <Chip size="small" color="success" label={`${t('counts.done')}: ${ov.counts.done}`} />
          <Chip size="small" color="warning" label={`${t('counts.inProgress')}: ${ov.counts.inProgress}`} />
          <Chip size="small" color="error" variant="outlined" label={`${t('counts.critical')}: ${ov.counts.critical}`} />
          <Chip size="small" variant="outlined" label={ov.trackingStartDate ? t('opening.tracking', { date: fmtPlanDate(ov.trackingStartDate) }) : t('opening.notTracking')} />
        </Stack>
      </Paper>

      <SitePlanWarnings onOpen={setOpenKey} />

      <ToggleButtonGroup exclusive size="small" value={view} onChange={(_e, v) => v && setView(v)} sx={{ mb: 1.5, display: 'flex', flexWrap: 'wrap' }}>
        {(['plan', 'checks', 'office', 'connections', 'floors'] as const).map((v) => (
          <ToggleButton key={v} value={v} sx={{ flex: '1 1 auto', textTransform: 'none' }}>{t(`views.${v}`)}</ToggleButton>
        ))}
      </ToggleButtonGroup>

      {view === 'checks' && <ChecksView canUndo={!!user && isPlanHead(user.role, user.extraPermissions)} />}
      {view === 'office' && <OfficeView canEdit={!!user && isPlanHead(user.role, user.extraPermissions)} />}
      {view === 'connections' && <ConnectionsView />}
      {view === 'floors' && <FloorGrid />}

      {view === 'plan' && (
      <>
      <Tabs value={tab} onChange={(_e, v) => setTab(v)} variant="scrollable" scrollButtons={false} sx={{ mb: 1 }}>
        {TABS.map((k) => (
          <Tab key={k} value={k} label={t(`tabs.${k}`)} />
        ))}
      </Tabs>

      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 1.5 }}>
        <TextField size="small" label={t('filters.search')} value={q} onChange={(e) => setQ(e.target.value)} fullWidth />
        <TextField size="small" select label={t('filters.floor')} value={floor} onChange={(e) => setFloor(e.target.value)} sx={{ minWidth: 140 }}>
          <MenuItem value="">{t('filters.all')}</MenuItem>
          {floors.map((f) => (
            <MenuItem key={f} value={f}>{f}</MenuItem>
          ))}
        </TextField>
        <TextField size="small" select label={t('filters.department')} value={department} onChange={(e) => setDepartment(e.target.value)} sx={{ minWidth: 160 }}>
          <MenuItem value="">{t('filters.all')}</MenuItem>
          {departments.map((d) => (
            <MenuItem key={d} value={d}>{d}</MenuItem>
          ))}
        </TextField>
      </Stack>

      {shown.length === 0 && (
        <Typography color="text.secondary" sx={{ py: 3, textAlign: 'center' }}>
          {tab === 'late' && !ov.trackingStartDate ? t('empty.lateNoBaseline') : t(`empty.${tab}`)}
        </Typography>
      )}

      <Stack spacing={1}>
        {shown.map((a) => (
          <ItemCard key={a.key} a={a} onOpen={() => setOpenKey(a.key)} />
        ))}
      </Stack>
      </>
      )}

      {openKey && (
        <ItemDialog
          itemKey={openKey}
          canEdit={!!user && isPlanHead(user.role, user.extraPermissions)}
          onClose={() => {
            setOpenKey(null);
            if (params.has('item')) setParams({}, { replace: true });
          }}
        />
      )}
    </Box>
  );
}

function ItemCard({ a, onOpen }: { a: PlanItem; onOpen: () => void }) {
  const { t } = useTranslation('sitePlan');
  const w = plannedWindow(a);
  const slipped = !!a.plannedFinish && !!a.forecastFinish && a.forecastFinish > a.plannedFinish;
  return (
    <Paper variant="outlined" sx={{ p: 1.25, cursor: 'pointer' }} onClick={onOpen}>
      <Stack direction="row" justifyContent="space-between" alignItems="flex-start" spacing={1}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="caption" color="text.secondary">{[a.code, a.floor, a.department].filter(Boolean).join(' · ')}</Typography>
          <Typography variant="body2" sx={{ fontWeight: 600, wordBreak: 'break-word' }}>{a.name}</Typography>
          <Typography variant="caption" color={slipped ? 'error.main' : 'text.secondary'}>
            {fmtPlanDate(w.start, false)} → {fmtPlanDate(w.finish, false)}
            {slipped ? ` (${t('item.forecast')} ${fmtPlanDate(a.forecastFinish, false)})` : ''}
          </Typography>
        </Box>
        <Stack spacing={0.5} alignItems="flex-end" sx={{ flexShrink: 0 }}>
          <Chip size="small" color={STATUS_COLOR[a.status]} label={t(`status.${a.status}`)} />
          {a.critical && <Chip size="small" color="error" variant="outlined" label={t('item.critical')} />}
        </Stack>
      </Stack>
    </Paper>
  );
}

interface Detail {
  activity: PlanItem & { note?: string | null };
  waitsFor: { key: string; code: string | null; name: string; status: string; isRecord: boolean; forecastFinish: string | null }[];
  unblocks: { key: string; code: string | null; name: string; status: string; isRecord: boolean }[];
  history: { id: string; action: string; createdAt: string; byName: string | null; originalText: string | null; reason: string | null; toData: Record<string, unknown> | null }[];
  checks: PlanCheck[];
  unblocksCount: number;
}

function ItemDialog({ itemKey, canEdit, onClose }: { itemKey: string; canEdit: boolean; onClose: () => void }) {
  const { t } = useTranslation('sitePlan');
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['/site-plan/activities', itemKey], queryFn: async () => (await api.get(`/site-plan/activities/${encodeURIComponent(itemKey)}`)).data.data as Detail });
  const setStatus = useMutation({
    mutationFn: async (status: string) => (await api.patch(`/site-plan/activities/${encodeURIComponent(itemKey)}`, { status })).data,
    onSuccess: () => toast.success(t('item.saved')),
    onError: (e) => toast.error(apiError(e, 'Could not save.')),
    onSettled: () => {
      void invalidatePlanQueries(qc);
    },
  });
  const d = q.data;
  const a = d?.activity;
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle sx={{ pr: 6 }}>
        {a ? (
          <>
            <Typography variant="caption" color="text.secondary" display="block">{[a.code, a.floor, a.department].filter(Boolean).join(' · ')}</Typography>
            {a.name}
          </>
        ) : null}
      </DialogTitle>
      <DialogContent dividers>
        {!d && <CircularProgress size={24} />}
        {a && d && (
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
              <Chip size="small" color={STATUS_COLOR[a.status]} label={t(`status.${a.status}`)} />
              {a.critical && <Chip size="small" color="error" variant="outlined" label={t('item.critical')} />}
              {a.confirmOnSite && <Chip size="small" color="warning" variant="outlined" label={t('item.confirmOnSite')} />}
              {a.isRecord && <Chip size="small" variant="outlined" label={t('item.record')} />}
              {a.percent != null && a.status === 'IN_PROGRESS' && <Chip size="small" label={t('item.percent', { value: a.percent })} />}
              {a.remainingDays != null && a.status === 'IN_PROGRESS' && <Chip size="small" label={t('item.daysLeft', { count: a.remainingDays })} />}
            </Stack>
            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1 }}>
              <Info label={t('item.planned')} value={`${fmtPlanDate(a.plannedStart ?? a.forecastStart, false)} → ${fmtPlanDate(a.plannedFinish ?? a.forecastFinish, false)}`} />
              <Info label={t('item.forecast')} value={`${fmtPlanDate(a.forecastStart, false)} → ${fmtPlanDate(a.forecastFinish, false)}`} />
              <Info label={t('item.latest')} value={fmtPlanDate(a.latestFinish, false)} />
              <Info label={t('item.float')} value={a.floatDays == null ? '-' : t('item.floatDays', { days: a.floatDays })} />
            </Box>
            <Divider />
            <Typography variant="subtitle2">{t('why.title')}</Typography>
            {d.waitsFor.filter((x) => !x.isRecord && x.status !== 'DONE').length === 0 && d.checks.every((c) => c.complete) && <Typography variant="body2" color="success.main">{t('why.none')}</Typography>}
            {d.waitsFor.filter((x) => !x.isRecord).map((x) => (
              <Stack key={x.key} direction="row" justifyContent="space-between" spacing={1}>
                <Typography variant="body2" sx={x.status === 'DONE' ? { textDecoration: 'line-through', opacity: 0.6 } : undefined}>{[x.code, x.name].filter(Boolean).join(' ')}</Typography>
                <Chip size="small" color={STATUS_COLOR[x.status]} label={t(`status.${x.status}`)} />
              </Stack>
            ))}
            {d.checks.filter((c) => !c.complete).map((c) => (
              <Typography key={c.id} variant="body2" color="warning.main">{t('why.checkOpen', { title: c.title })}</Typography>
            ))}
            <Typography variant="subtitle2">{t('why.unblocks')}</Typography>
            {d.unblocks.filter((x) => !x.isRecord).length === 0 && <Typography variant="body2" color="text.secondary">{t('why.nothing')}</Typography>}
            {d.unblocks.filter((x) => !x.isRecord).slice(0, 12).map((x) => (
              <Typography key={x.key} variant="body2">{[x.code, x.name].filter(Boolean).join(' ')}</Typography>
            ))}
            {d.unblocksCount > 0 && <Typography variant="caption" color="text.secondary">{t('why.unblocksCount', { count: d.unblocksCount })}</Typography>}
            {d.checks.length > 0 && (
              <>
                <Divider />
                <Typography variant="subtitle2">{t('checks.title')}</Typography>
                <Stack spacing={1}>
                  {d.checks.map((c) => (
                    <CheckCard key={c.id} c={c} canUndo={canEdit} />
                  ))}
                </Stack>
              </>
            )}
            <Divider />
            <Typography variant="subtitle2">{t('item.history')}</Typography>
            {d.history.length === 0 && <Typography variant="body2" color="text.secondary">{t('item.noHistory')}</Typography>}
            {d.history.map((h) => (
              <Box key={h.id}>
                <Typography variant="body2">
                  {t(`history.${h.action}`, h.action)}
                  {h.byName ? ` ${t('history.by', { name: h.byName })}` : ''} · {fmtPlanDate(h.createdAt.slice(0, 10))}
                </Typography>
                {h.originalText && <Typography variant="caption" color="text.secondary">{t('history.words', { text: h.originalText })}</Typography>}
                {h.reason && <Typography variant="caption" color="text.secondary" display="block">{h.reason}</Typography>}
              </Box>
            ))}
          </Stack>
        )}
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap' }}>
        {canEdit && a && !a.isRecord &&
          (['NOT_STARTED', 'IN_PROGRESS', 'DONE'] as const)
            .filter((s) => s !== a.status)
            .map((s) => (
              <Button key={s} size="small" disabled={setStatus.isPending} onClick={() => setStatus.mutate(s)}>
                {t(`status.${s}`)}
              </Button>
            ))}
        <Button onClick={onClose}>{t('item.close')}</Button>
      </DialogActions>
    </Dialog>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <Box>
      <Typography variant="caption" color="text.secondary">{label}</Typography>
      <Typography variant="body2">{value}</Typography>
    </Box>
  );
}
