import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  Paper,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import {
  CheckCircle as DoneIcon,
  RadioButtonChecked as CurrentIcon,
  RadioButtonUnchecked as TodoIcon,
  Refresh as RefreshIcon,
  Schedule as WaitingIcon,
  Search as SearchIcon,
} from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import ResponsiveDialog from '../components/ResponsiveDialog';
import { useToast } from '../components/ToastProvider';
import PurchaseTexts from '../components/PurchaseTexts';
import { MyWorkSiteWarnings } from '../components/siteplan/SitePlanWarnings';
import UniversalPending from '../components/UniversalPending';
import { useUrlState } from '../hooks/useUrlState';
import { formatCurrency, roleLabel } from '../utils/enumOptions';

type Kind = 'MPR' | 'QUOTATION' | 'PO' | 'INVOICE' | 'GRN' | 'PAYMENT' | 'BILL_REVIEW' | 'EDIT_ACCESS';
type Action =
  | 'APPROVE' | 'FINALIZE' | 'REVIEW' | 'SUBMIT' | 'FIX'
  | 'RECEIVE' | 'INSPECT' | 'POST_STOCK'
  | 'ADD_BILL' | 'REQUEST_PAYMENT' | 'PAY' | 'REVIEW_BILL' | 'WAIT';
type TabKey = 'needsAction' | 'waiting' | 'sentBack' | 'drafts';

interface WorkFlag {
  code: string;
  level: 'warn' | 'info';
  value?: number;
}

interface WorkStep {
  key: 'ADD_BILL' | 'REQUEST_PAYMENT' | 'PAY';
  state: 'done' | 'current' | 'todo' | 'waiting';
  wait?: string;
}

interface WorkItem {
  kind: Kind;
  id: string;
  number: string;
  party: string | null;
  amount: number | null;
  summary: string | null;
  why: string | null;
  paymentTerms: string | null;
  requirements: string | null;
  status: string;
  action: Action;
  requestedBy: string | null;
  waitingOn: string[];
  waitingSince: string;
  path: string;
  flags: WorkFlag[];
  steps?: WorkStep[];
}

interface MyWork {
  needsAction: WorkItem[];
  inProgress?: WorkItem[];
  waiting: WorkItem[];
  sentBack: WorkItem[];
  drafts: WorkItem[];
}

const TABS: TabKey[] = ['needsAction', 'waiting', 'sentBack', 'drafts'];
const KINDS: Kind[] = ['MPR', 'QUOTATION', 'PO', 'GRN', 'INVOICE'];
const DAY_MS = 86_400_000;
/** Kinds only some roles ever get: their filter chip shows when the list has one. */
const ROLE_KINDS: Kind[] = ['PAYMENT', 'BILL_REVIEW', 'EDIT_ACCESS'];
/** What the Supervisor's "Pending" page lists, out of their My Work. */
const PENDING_ACTIONS: Action[] = ['RECEIVE', 'INSPECT', 'POST_STOCK'];

const STEP_ICONS = {
  done: <DoneIcon fontSize="small" color="success" />,
  current: <CurrentIcon fontSize="small" color="primary" />,
  todo: <TodoIcon fontSize="small" color="disabled" />,
  waiting: <WaitingIcon fontSize="small" color="warning" />,
};

function StepList({ steps }: { steps: WorkStep[] }) {
  const { t } = useTranslation('mywork');
  return (
    <Box component="ul" sx={{ listStyle: 'none', p: 0, m: 0, mt: 1, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
      {steps.map((s) => (
        <Box component="li" key={s.key} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          {STEP_ICONS[s.state]}
          <Typography variant="body2" sx={{ fontWeight: s.state === 'current' ? 600 : 400, color: s.state === 'todo' ? 'text.secondary' : 'text.primary' }}>
            {t(s.state === 'waiting' && s.wait ? `wait.${s.wait}` : `act.${s.key}`)}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}

const daysSince = (iso: string) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / DAY_MS));

function WorkCard({ item, tab }: { item: WorkItem; tab: TabKey }) {
  const { t } = useTranslation('mywork');
  const navigate = useNavigate();
  const days = daysSince(item.waitingSince);
  const primary = tab === 'needsAction' && item.action !== 'WAIT';

  return (
    <Paper variant="outlined" sx={{ p: 1.5, borderColor: primary && item.flags.some((f) => f.level === 'warn') ? 'warning.main' : 'divider' }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, alignItems: 'flex-start' }}>
        <Box sx={{ minWidth: 0 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
            <Chip size="small" label={t(`kind.${item.kind}`)} />
            <Typography sx={{ fontWeight: 700 }}>{item.number}</Typography>
          </Box>
          {item.party && (
            <Typography variant="body2" color="text.secondary" noWrap>
              {item.party}
            </Typography>
          )}
        </Box>
        {item.amount != null && (
          <Typography sx={{ fontWeight: 700, whiteSpace: 'nowrap' }}>{formatCurrency(item.amount)}</Typography>
        )}
      </Box>

      <Box sx={{ mt: 1 }}>
        {item.why ? (
          <>
            <Typography variant="caption" sx={{ fontWeight: 600 }} color="text.secondary">{t('why')}</Typography>
            <PurchaseTexts description={item.why} paymentTerms={item.paymentTerms} requirements={item.requirements} />
          </>
        ) : (
          <Typography variant="body2" color="text.secondary" sx={{ fontStyle: 'italic' }}>
            {t('noWhy')}
          </Typography>
        )}
        {item.summary && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>
            {item.summary}
          </Typography>
        )}
      </Box>

      {item.steps && <StepList steps={item.steps} />}

      {item.flags.length > 0 && (
        <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', mt: 1 }}>
          {item.flags.map((f) => (
            <Chip
              key={f.code}
              size="small"
              variant="outlined"
              color={f.level === 'warn' ? 'warning' : 'info'}
              label={t(`flag.${f.code}`, { value: f.value ?? 0 })}
            />
          ))}
        </Box>
      )}

      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1, flexWrap: 'wrap', mt: 1.25 }}>
        <Typography variant="caption" color="text.secondary">
          {[
            item.requestedBy ? t('raisedBy', { name: item.requestedBy }) : null,
            item.waitingOn.length > 0 && tab !== 'drafts' && tab !== 'sentBack'
              ? t('waitingOn', { who: item.waitingOn.map(roleLabel).join(' / ') })
              : null,
            tab !== 'drafts' ? (days > 0 ? t('daysShort', { n: days }) : t('today')) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </Typography>
        {item.kind === 'EDIT_ACCESS' && primary ? (
          <EditAccessDecision item={item} />
        ) : (
          <Button size="small" variant={primary ? 'contained' : 'outlined'} onClick={() => navigate(item.path)}>
            {t(`act.${item.action}`)}
          </Button>
        )}
      </Box>
    </Paper>
  );
}

/** An admin's Approve / Reject on a Supervisor's edit-access request (the reason is the card's text above). */
function EditAccessDecision({ item }: { item: WorkItem }) {
  const { t } = useTranslation('editAccess');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');

  const decide = useMutation({
    mutationFn: async (v: { action: 'approve' | 'reject'; note?: string }) => (await api.post(`/edit-access/${item.id}/${v.action}`, { note: v.note || undefined })).data,
    onSuccess: (_d, v) => {
      setRejecting(false);
      toast.success(t(v.action === 'approve' ? 'approved' : 'rejectedToast'));
    },
    onError: (err: unknown) => toast.error(extractErrorMessage(err)),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['/my-work'] }),
  });

  return (
    <>
      <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>
        <Button size="small" onClick={() => navigate(item.path)}>{t('openRecord', { what: item.summary ?? '' })}</Button>
        <Button size="small" color="error" disabled={decide.isPending} onClick={() => setRejecting(true)}>{t('reject')}</Button>
        <Button size="small" variant="contained" color="success" disabled={decide.isPending} onClick={() => decide.mutate({ action: 'approve' })}>{t('approve')}</Button>
      </Box>
      <ResponsiveDialog open={rejecting} onClose={() => setRejecting(false)} maxWidth="sm" fullWidth>
        <DialogTitle>{t('rejectTitle', { number: item.number })}</DialogTitle>
        <DialogContent>
          <TextField autoFocus fullWidth multiline minRows={2} label={t('rejectNote')} value={note} onChange={(e) => setNote(e.target.value)} inputProps={{ maxLength: 500 }} sx={{ mt: 1 }} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRejecting(false)}>{t('cancel')}</Button>
          <Button color="error" variant="contained" disabled={decide.isPending} onClick={() => decide.mutate({ action: 'reject', note: note.trim() })}>{t('rejectConfirm')}</Button>
        </DialogActions>
      </ResponsiveDialog>
    </>
  );
}

/** My Work. With `pendingOnly` it is the Supervisor's Pending page: the goods still to receive, inspect or post. */
export function WorkList({ pendingOnly = false }: { pendingOnly?: boolean }) {
  const { t } = useTranslation('mywork');
  const [tab, setTab] = useUrlState<string>('tab', 'needsAction');
  const [kind, setKind] = useUrlState<string>('kind', '');
  const [q, setQ] = useUrlState<string>('q', '');
  const [longOnly, setLongOnly] = useUrlState<number>('long', 0, Number);

  const { data, isLoading, isError, refetch, isFetching } = useQuery<MyWork>({
    queryKey: ['/my-work'],
    queryFn: async () => (await api.get('/my-work')).data,
    refetchInterval: 60000,
    refetchOnWindowFocus: 'always',
  });

  const active: TabKey = !pendingOnly && (TABS as string[]).includes(tab) ? (tab as TabKey) : 'needsAction';
  const source = useMemo(() => {
    // Cards waiting on someone else stay in view, under the ones that can be done now.
    const items = [...(data?.[active] ?? []), ...(active === 'needsAction' ? data?.inProgress ?? [] : [])];
    return pendingOnly ? items.filter((i) => PENDING_ACTIONS.includes(i.action)) : items;
  }, [data, active, pendingOnly]);
  const kinds: Kind[] = pendingOnly
    ? ['PO', 'GRN']
    : [...KINDS, ...ROLE_KINDS.filter((k) => source.some((i) => i.kind === k))];
  const universal = !pendingOnly && tab === 'universalPending';

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return source.filter((i) => {
      if (kind && i.kind !== kind) return false;
      if (longOnly && daysSince(i.waitingSince) < 3) return false;
      if (!needle) return true;
      return [i.number, i.party, i.why, i.summary, i.requestedBy].some((v) => (v ?? '').toLowerCase().includes(needle));
    });
  }, [source, kind, q, longOnly]);

  return (
    <Box sx={{ maxWidth: 900, mx: 'auto' }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1, mb: 1 }}>
        <Box>
          <Typography variant="h5" sx={{ fontWeight: 700 }}>{t(pendingOnly ? 'pending.title' : 'title')}</Typography>
          <Typography variant="body2" color="text.secondary">{t(pendingOnly ? 'pending.subtitle' : 'subtitle')}</Typography>
        </Box>
        <Tooltip title={t('refresh')}>
          <span>
            <IconButton onClick={() => refetch()} disabled={isFetching} aria-label={t('refresh')}>
              {isFetching ? <CircularProgress size={20} /> : <RefreshIcon />}
            </IconButton>
          </span>
        </Tooltip>
      </Box>

      {!pendingOnly && <MyWorkSiteWarnings />}

      {!pendingOnly && <Tabs value={universal ? 'universalPending' : active} onChange={(_e, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ mb: 1 }}>
        {TABS.flatMap((k) => [
          <Tab key={k} value={k} label={`${t(`tab.${k}`)}${data ? ` (${data[k].length})` : ''}`} />,
          // Universal Pending sits second, so it is in view without scrolling the tabs.
          ...(k === 'needsAction' ? [<Tab key="universalPending" value="universalPending" label={t('universal.tab')} />] : []),
        ])}
      </Tabs>}

      {universal ? <UniversalPending /> : (<>
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: 1.5 }}>
        <TextField
          size="small"
          placeholder={t('search')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
          sx={{ minWidth: 200, flex: 1 }}
        />
        <Chip label={t('all')} color={kind === '' ? 'primary' : 'default'} onClick={() => setKind('')} />
        {kinds.map((k) => (
          <Chip key={k} label={t(`kind.${k}`)} color={kind === k ? 'primary' : 'default'} onClick={() => setKind(kind === k ? '' : k)} />
        ))}
        {(active === 'needsAction' || active === 'waiting') && (
          <Chip
            label={t('longOnly')}
            color={longOnly ? 'warning' : 'default'}
            variant={longOnly ? 'filled' : 'outlined'}
            onClick={() => setLongOnly(longOnly ? 0 : 1)}
          />
        )}
      </Box>

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>
      ) : isError ? (
        <Alert severity="error">{t('loadError')}</Alert>
      ) : filtered.length === 0 ? (
        <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
          <Typography color="text.secondary">
            {source.length === 0 ? t(pendingOnly ? 'pending.empty' : `empty.${active}`) : t('noMatch')}
          </Typography>
        </Paper>
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {filtered.map((item) => (
            <WorkCard key={`${item.kind}-${item.id}`} item={item} tab={active} />
          ))}
        </Box>
      )}
      </>)}
    </Box>
  );
}

export default function MyWorkPage() {
  return <WorkList />;
}
