import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Alert, alpha, Box, Button, Chip, CircularProgress, InputAdornment, Paper, TextField, Typography } from '@mui/material';
import { Search as SearchIcon } from '@mui/icons-material';
import api from '../config/api';
import RefreshButton from '../components/RefreshButton';
import ReminderButton from '../components/ReminderButton';
import type { ReminderModule } from '../hooks/useReminders';
import { formatCurrency, formatDate, roleLabel } from '../utils/enumOptions';

const STAGES = ['REQUEST_APPROVAL', 'PO_APPROVAL', 'PAYMENT'] as const;
type Stage = (typeof STAGES)[number];

interface Item {
  stage: Stage;
  id: string;
  number: string;
  party: string | null;
  summary: string | null;
  amount: number | null;
  waitingOn: string[];
  since: string;
  path: string;
}

/** The reminder module of each All Pending stage. */
const REMINDER_MODULE: Record<Stage, ReminderModule> = { REQUEST_APPROVAL: 'MPR', PO_APPROVAL: 'PO', PAYMENT: 'PAYMENT' };

const LONG_DAYS = 3;
const days = (since: string) => Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 86_400_000));

export default function AllPendingPage() {
  const { t } = useTranslation('pendingPage');
  const navigate = useNavigate();
  const [stage, setStage] = useState<Stage | ''>('');
  const [longOnly, setLongOnly] = useState(false);
  const [q, setQ] = useState('');
  // A reminder opens All Pending on its record: ?focus=<MPR|PO|PAYMENT>:<id>.
  const [params, setParams] = useSearchParams();
  const focus = params.get('focus');
  const [flash, setFlash] = useState<string | null>(null);

  const { data, isLoading, isError, refetch, isFetching } = useQuery<Item[]>({
    queryKey: ['/pending'],
    queryFn: async () => (await api.get('/pending')).data.data,
    refetchInterval: 60000,
    refetchOnWindowFocus: 'always',
  });
  const all = useMemo(() => data ?? [], [data]);

  useEffect(() => {
    if (!focus || !data) return;
    const hit = data.find((i) => `${REMINDER_MODULE[i.stage]}:${i.id}` === focus);
    // Show the whole list so the row is there, then bring it into view.
    setStage('');
    setLongOnly(false);
    setQ('');
    setFlash(hit ? focus : null);
    const next = new URLSearchParams(params);
    next.delete('focus');
    setParams(next, { replace: true });
    if (!hit) return;
    const timer = window.setTimeout(() => document.getElementById(`pending-${focus}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 150);
    const clear = window.setTimeout(() => setFlash(null), 6000);
    return () => { window.clearTimeout(timer); window.clearTimeout(clear); };
  }, [focus, data]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return all.filter((i) => {
      if (stage && i.stage !== stage) return false;
      if (longOnly && days(i.since) < LONG_DAYS) return false;
      if (!needle) return true;
      return [i.number, i.party, i.summary, ...i.waitingOn.map((r) => roleLabel(r))]
        .some((v) => (v ?? '').toLowerCase().includes(needle));
    });
  }, [all, stage, longOnly, q]);

  return (
    <Box sx={{ maxWidth: 900, mx: 'auto' }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1, mb: 1 }}>
        <Box>
          <Typography variant="h5" sx={{ fontWeight: 700 }}>{t('title')}</Typography>
          <Typography variant="body2" color="text.secondary">{t('subtitle')}</Typography>
        </Box>
        <RefreshButton onClick={async () => { await refetch(); }} />
      </Box>

      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: 1.5 }}>
        <TextField
          size="small"
          placeholder={t('search')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
          sx={{ minWidth: 200, flex: 1 }}
        />
        <Chip label={`${t('all')} (${all.length})`} color={stage === '' ? 'primary' : 'default'} onClick={() => setStage('')} />
        {STAGES.map((s) => {
          const count = all.filter((i) => i.stage === s).length;
          return count > 0 && (
            <Chip key={s} label={`${t(`stage.${s}`)} (${count})`} color={stage === s ? 'primary' : 'default'} onClick={() => setStage(stage === s ? '' : s)} />
          );
        })}
        <Chip label={t('longOnly')} color={longOnly ? 'warning' : 'default'} variant={longOnly ? 'filled' : 'outlined'} onClick={() => setLongOnly(!longOnly)} />
      </Box>

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>
      ) : isError ? (
        <Alert severity="error">{t('loadError')}</Alert>
      ) : shown.length === 0 ? (
        <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
          <Typography color="text.secondary">{t(all.length === 0 ? 'empty' : 'noMatch')}</Typography>
        </Paper>
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, opacity: isFetching ? 0.8 : 1 }}>
          {shown.map((i) => (
            <Paper
              key={`${i.stage}-${i.id}`}
              id={`pending-${REMINDER_MODULE[i.stage]}:${i.id}`}
              variant="outlined"
              sx={{ p: 1.5, ...(flash === `${REMINDER_MODULE[i.stage]}:${i.id}` && { borderColor: 'warning.main', borderWidth: 2, bgcolor: (th) => alpha(th.palette.warning.main, 0.12) }) }}
            >
              <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Typography sx={{ fontWeight: 700 }}>{i.number}</Typography>
                  <Chip size="small" label={t(`stage.${i.stage}`)} />
                  <Chip size="small" color={days(i.since) >= LONG_DAYS ? 'warning' : 'default'} variant="outlined" label={t('days', { count: days(i.since) })} />
                </Box>
                {i.amount !== null && <Typography sx={{ fontWeight: 700 }}>{formatCurrency(i.amount)}</Typography>}
              </Box>
              <Typography variant="body2">{[i.party, i.summary].filter(Boolean).join(' · ')}</Typography>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1, mt: 0.5 }}>
                <Typography variant="body2" color="text.secondary">
                  {t('with', { who: i.waitingOn.map((r) => roleLabel(r)).join(', ') || '—' })} · {formatDate(i.since)}
                </Typography>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                  <ReminderButton module={REMINDER_MODULE[i.stage]} id={i.id} />
                  <Button size="small" variant="outlined" onClick={() => navigate(i.path)}>{t('open')}</Button>
                </Box>
              </Box>
            </Paper>
          ))}
        </Box>
      )}
    </Box>
  );
}
