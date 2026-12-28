import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Autocomplete, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import api from '../../config/api';
import { useToast } from '../ToastProvider';
import { apiError, type PlanItem } from '../../utils/sitePlan';

export interface ReportLine {
  id: string;
  phrase: string;
  state: 'APPLIED' | 'ASKING' | 'OTHER' | 'PLAN' | 'UNDONE';
  mode: string;
  askKind: 'CHOOSE' | 'WARN' | 'FLOOR' | 'ALREADY_DONE' | null;
  action: 'STARTED' | 'PROGRESS' | 'DONE' | 'NOT_DONE' | 'BLOCKED' | 'PLAN' | null;
  percent: number | null;
  reason: string | null;
  note: string | null;
  daysLeft: number | null;
  activity: { key: string; code: string | null; name: string; status: string } | null;
  choices: { key: string; code: string | null; name: string }[];
  waiting: { key: string; code: string | null; name: string; status: string }[];
  canUndo: boolean;
  canRematch: boolean;
}
export interface Report {
  id: string;
  reportDate: string;
  rawText: string;
  source: string;
  ai: string;
  createdAt: string;
  userName: string | null;
  lines: ReportLine[];
}

/** Today's date in India as YYYY-MM-DD (the server decides what "today" is; this only fills the picker). */
function istToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}
function lastDays(n: number): string[] {
  const [y, m, d] = istToday().split('-').map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10));
}

/** Refresh every screen that shows the plan, today's entries or the Work tasks (keys start with their API path). */
export const invalidatePlanQueries = (qc: ReturnType<typeof useQueryClient>) =>
  qc.invalidateQueries({ predicate: (q) => ['/site-work', '/site-plan', '/work-tasks'].some((r) => String(q.queryKey[0]).startsWith(r)) });
const invalidate = (qc: ReturnType<typeof useQueryClient>) => {
  void invalidatePlanQueries(qc);
};

/**
 * One short line per piece of work: what was understood and what was done, with Undo, the question when asked,
 * and "How many more days?" after a part-done item. Replaces itself with the server's answer after each tap.
 */
export function ReportLines({ report, onChange }: { report: Report; onChange?: (r: Report) => void }) {
  return (
    <Stack spacing={0.75}>
      {report.lines.map((l) => (
        <LineView key={l.id} line={l} onReport={onChange} />
      ))}
    </Stack>
  );
}

function LineView({ line, onReport }: { line: ReportLine; onReport?: (r: Report) => void }) {
  const { t } = useTranslation('siteWork');
  const toast = useToast();
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const [more, setMore] = useState('');
  const [changeOpen, setChangeOpen] = useState(false);

  const done = (r: Report) => {
    onReport?.(r);
    invalidate(qc);
  };
  const post = useMutation({
    mutationFn: async (v: { path: string; body?: unknown }) => (await api.post(`/site-work/lines/${line.id}/${v.path}`, v.body ?? {})).data.data as Report,
    onSuccess: done,
    onError: (e) => toast.error(apiError(e, t('result.undoFailed'))),
  });

  const name = line.activity?.name ?? '';
  const actionText = (a: ReportLine['action'], pct: number | null) => (a === 'PROGRESS' && pct != null ? t('result.PROGRESS_PCT', { percent: pct }) : a ? t(`result.${a}`) : '');

  const head = (
    <Typography variant="body2" sx={{ fontStyle: 'italic', color: 'text.secondary' }}>
      “{line.phrase}”
    </Typography>
  );

  // ── Settled lines ──
  if (line.state === 'APPLIED') {
    return (
      <Paper variant="outlined" sx={{ p: 1 }}>
        {head}
        <Typography variant="body2">
          → <b>{name}</b>: {line.note === 'already_done' ? t('result.alreadyDone') : actionText(line.action, line.percent)}
          {line.reason && ` · ${t('result.reasonLine', { reason: line.reason })}`}
        </Typography>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mt: 0.5 }}>
          {line.canUndo && (
            <Button size="small" disabled={post.isPending} onClick={() => post.mutate({ path: 'undo' })}>{t('result.undo')}</Button>
          )}
          {line.canRematch && <Button size="small" onClick={() => setChangeOpen(true)}>{t('result.change')}</Button>}
        </Stack>
        {line.action === 'PROGRESS' && line.daysLeft == null && (
          <Box sx={{ mt: 0.5 }}>
            <Typography variant="body2">{t('result.daysQuestion')}</Typography>
            <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
              {[1, 2, 3].map((n) => (
                <Button key={n} size="small" variant="outlined" disabled={post.isPending} onClick={() => post.mutate({ path: 'days', body: { days: n } })}>{n}</Button>
              ))}
              <TextField size="small" type="number" placeholder={t('result.daysPlaceholder')} value={more} onChange={(e) => setMore(e.target.value)} sx={{ width: 90 }} inputProps={{ min: 1, max: 400 }} />
              <Button size="small" variant="outlined" disabled={post.isPending || !Number(more)} onClick={() => post.mutate({ path: 'days', body: { days: Number(more) } })}>{t('result.more')}</Button>
            </Stack>
          </Box>
        )}
        {line.action === 'PROGRESS' && line.daysLeft != null && <Typography variant="caption" color="success.main">{t('result.daysOk', { count: line.daysLeft })}</Typography>}
        {changeOpen && <RematchDialog line={line} onClose={() => setChangeOpen(false)} onDone={done} />}
      </Paper>
    );
  }
  if (line.state === 'UNDONE') {
    return <Paper variant="outlined" sx={{ p: 1, opacity: 0.7 }}>{head}<Typography variant="body2">{t('result.undone')}</Typography></Paper>;
  }
  if (line.state === 'PLAN') {
    return <Paper variant="outlined" sx={{ p: 1 }}>{head}<Typography variant="body2">{t('result.plan')}</Typography></Paper>;
  }
  if (line.state === 'OTHER') {
    return (
      <Paper variant="outlined" sx={{ p: 1 }}>
        {head}
        <Typography variant="body2">
          {line.action === 'BLOCKED' ? `${t('result.BLOCKED')}${line.reason ? ` · ${t('result.reasonLine', { reason: line.reason })}` : ''}` : t('result.other')}
        </Typography>
        {line.canRematch && <Button size="small" onClick={() => setChangeOpen(true)}>{t('result.change')}</Button>}
        {changeOpen && <RematchDialog line={line} onClose={() => setChangeOpen(false)} onDone={done} />}
      </Paper>
    );
  }

  // ── A question ──
  const needsAction = !line.action;
  const answer = (key: string | null, action?: ReportLine['action']) =>
    post.mutate({ path: 'answer', body: { key, action: action ?? line.action ?? undefined, reason: reason.trim() || undefined } });

  if (line.askKind === 'WARN' || line.askKind === 'ALREADY_DONE') {
    const key = line.activity?.key ?? line.choices[0]?.key ?? null;
    const shown = line.activity?.name ?? line.choices[0]?.name ?? '';
    return (
      <Paper variant="outlined" sx={{ p: 1, borderColor: 'warning.main' }}>
        {head}
        <Typography variant="body2" sx={{ fontWeight: 600 }}>{shown}</Typography>
        {line.askKind === 'WARN' ? (
          <>
            <Typography variant="body2" color="warning.main">{t('result.warnTitle')}</Typography>
            {line.waiting.map((w) => (
              <Typography key={w.key} variant="body2">- {[w.code, w.name].filter(Boolean).join(' ')}</Typography>
            ))}
            <TextField size="small" fullWidth sx={{ mt: 0.75 }} label={t('result.warnAsk')} value={reason} onChange={(e) => setReason(e.target.value)} />
          </>
        ) : (
          <Typography variant="body2" color="warning.main">{t('result.alreadyDoneAsk')}</Typography>
        )}
        <Stack direction="row" spacing={1} sx={{ mt: 0.75 }}>
          <Button size="small" variant="contained" color="warning" disabled={post.isPending || (line.askKind === 'WARN' && reason.trim().length < 2)} onClick={() => answer(key)}>
            {t('result.warnConfirm')}
          </Button>
          <Button size="small" disabled={post.isPending} onClick={() => answer(null)}>{t('result.noneOfThese')}</Button>
        </Stack>
      </Paper>
    );
  }

  return (
    <Paper variant="outlined" sx={{ p: 1, borderColor: 'info.main' }}>
      {head}
      <Typography variant="body2">{line.note === 'ai_off' ? t('result.askAI') : line.askKind === 'FLOOR' ? t('result.floorQuestion') : t('result.offered')}</Typography>
      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mt: 0.5 }}>
        {line.choices.slice(0, 5).map((c) => (
          <Button
            key={c.key}
            size="small"
            variant={pickedKey === c.key ? 'contained' : 'outlined'}
            disabled={post.isPending}
            sx={{ textTransform: 'none', textAlign: 'left' }}
            onClick={() => (needsAction ? setPickedKey(c.key) : answer(c.key))}
          >
            {[c.code, c.name].filter(Boolean).join(' ').slice(0, 70)}
          </Button>
        ))}
        <Button size="small" disabled={post.isPending} onClick={() => answer(null)}>{t('result.noneOfThese')}</Button>
      </Stack>
      {needsAction && pickedKey && (
        <Box sx={{ mt: 0.75 }}>
          <Typography variant="body2">{t('result.chooseWhat')}</Typography>
          <Stack direction="row" spacing={1}>
            <Button size="small" variant="contained" disabled={post.isPending} onClick={() => answer(pickedKey, 'DONE')}>{t('result.DONE')}</Button>
            <Button size="small" variant="outlined" disabled={post.isPending} onClick={() => answer(pickedKey, 'PROGRESS')}>{t('result.PROGRESS')}</Button>
            <Button size="small" variant="outlined" color="warning" disabled={post.isPending} onClick={() => answer(pickedKey, 'NOT_DONE')}>{t('result.NOT_DONE')}</Button>
          </Stack>
        </Box>
      )}
    </Paper>
  );
}

function RematchDialog({ line, onClose, onDone }: { line: ReportLine; onClose: () => void; onDone: (r: Report) => void }) {
  const { t } = useTranslation('siteWork');
  const toast = useToast();
  const [item, setItem] = useState<PlanItem | null>(null);
  const [action, setAction] = useState<string>(line.action ?? 'DONE');
  const items = useQuery({ queryKey: ['/site-plan/activities'], queryFn: async () => (await api.get('/site-plan/activities')).data.data as PlanItem[] });
  const options = useMemo(() => (items.data ?? []).filter((a) => !a.isRecord), [items.data]);
  const apply = useMutation({
    mutationFn: async () => (await api.post(`/site-work/lines/${line.id}/rematch`, { key: item!.key, action })).data.data as Report,
    onSuccess: (r) => {
      onDone(r);
      onClose();
    },
    onError: (e) => toast.error(apiError(e, 'Could not change.')),
  });
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>{t('rematch.title')}</DialogTitle>
      <DialogContent>
        <Typography variant="body2" sx={{ mb: 1 }}>{t('rematch.help')}</Typography>
        <Autocomplete
          options={options}
          loading={items.isLoading}
          value={item}
          onChange={(_e, v) => setItem(v)}
          getOptionLabel={(o) => [o.code, o.name].filter(Boolean).join(' ')}
          renderInput={(p) => <TextField {...p} label={t('rematch.item')} size="small" />}
        />
        <TextField select size="small" fullWidth sx={{ mt: 1 }} value={action} onChange={(e) => setAction(e.target.value)}>
          {(['DONE', 'STARTED', 'PROGRESS', 'NOT_DONE'] as const).map((a) => (
            <MenuItem key={a} value={a}>{t(`result.${a}`)}</MenuItem>
          ))}
        </TextField>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('rematch.cancel')}</Button>
        <Button variant="contained" disabled={!item || apply.isPending} onClick={() => apply.mutate()}>{t('rematch.apply')}</Button>
      </DialogActions>
    </Dialog>
  );
}

/** "What work was done today?": one text box. `date` fixes the day (the calendar day view); otherwise a picker for the last 8 days. */
export default function SiteWorkEntry({ date, compact }: { date?: string; compact?: boolean }) {
  const { t } = useTranslation('siteWork');
  const qc = useQueryClient();
  const toast = useToast();
  const days = useMemo(() => lastDays(8), []);
  const [picked, setPicked] = useState(days[0]);
  const reportDate = date ?? picked;
  const [text, setText] = useState('');
  const [current, setCurrent] = useState<Report | null>(null);
  const send = useMutation({
    mutationFn: async (v: { text: string; reportDate: string }) => (await api.post('/site-work/reports', v)).data.data as Report,
    onSuccess: (r) => {
      setCurrent(r);
      setText('');
      invalidate(qc);
    },
    // The words stay in the box when saving fails, so nothing typed is lost.
    onError: (e) => toast.error(apiError(e, t('entry.failed'))),
  });
  const fmt = (d: string) => (d === days[0] ? t('entry.today') : d === days[1] ? t('entry.yesterday') : d);
  const same = current && current.reportDate === reportDate ? current : null;

  return (
    <Paper variant="outlined" sx={{ p: compact ? 1.25 : 2, mb: 2 }}>
      <Typography variant={compact ? 'subtitle2' : 'subtitle1'} sx={{ fontWeight: 700 }}>
        {date && date !== days[0] ? t('entry.titleOn', { date }) : t('entry.title')}
      </Typography>
      <Typography variant="caption" color="text.secondary">{t('entry.hint')}</Typography>
      <TextField
        fullWidth
        multiline
        minRows={compact ? 2 : 3}
        size="small"
        sx={{ mt: 0.75 }}
        placeholder={t('entry.placeholder')}
        value={text}
        onChange={(e) => setText(e.target.value.slice(0, 1500))}
        disabled={send.isPending}
      />
      <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }}>
        {!date && (
          <TextField select size="small" label={t('entry.date')} value={picked} onChange={(e) => setPicked(e.target.value)} sx={{ minWidth: 140 }}>
            {days.map((d) => (
              <MenuItem key={d} value={d}>{fmt(d)}</MenuItem>
            ))}
          </TextField>
        )}
        <Button variant="contained" disabled={!text.trim() || send.isPending} onClick={() => send.mutate({ text: text.trim(), reportDate })}>
          {send.isPending ? t('entry.sending') : t('entry.send')}
        </Button>
        {send.isPending && <CircularProgress size={18} />}
      </Stack>
      {same && (
        <Box sx={{ mt: 1.5 }}>
          <Typography variant="overline" color="text.secondary">{t('result.title')}</Typography>
          <ReportLines report={same} onChange={setCurrent} />
        </Box>
      )}
    </Paper>
  );
}
