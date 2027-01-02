import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  Alert,
  Autocomplete,
  Box,
  Badge,
  Card,
  CardActionArea,
  Button,
  CircularProgress,
  Collapse,
  InputAdornment,
  MenuItem,
  Paper,
  TablePagination,
  Tab,
  Tabs,
  TextField,
  Typography,
} from '@mui/material';
import { ExpandLess as ExpandLessIcon, ExpandMore as ExpandMoreIcon, Search as SearchIcon, Tune as TuneIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import api from '../config/api';
import RefreshButton from '../components/RefreshButton';
import ReminderButton from '../components/ReminderButton';
import { FLAG_OPTIONS, type PaymentFlag } from '../components/pending/PaymentFlagCell';
import PayoutsView, { SCOPE_STATUSES, usePayouts, type PayoutScope } from '../components/pending/PayoutsView';
import CompactPaymentList, { type CompactRow } from '../components/pending/CompactPaymentList';
import PaymentDetails from '../components/pending/PaymentDetails';
import { AuthorizePayoutDialog, InitiatePayoutDialog, useRefreshPayouts, type PayoutTarget } from '../components/pending/PayoutDialogs';
import { DURATIONS, usePayoutCan, type PayoutStatus } from '../components/pending/payoutShared';
import { useReminderSummary, type ReminderModule } from '../hooks/useReminders';
import { useUrlState } from '../hooks/useUrlState';
import { dateLocale } from '../i18n';
import { formatCurrency } from '../utils/enumOptions';

// â”€â”€â”€ Types (mirror backend/src/services/pending-table.service.ts) â”€â”€â”€

type Status = 'PENDING_APPROVAL' | PayoutStatus;
interface Person { id: string; name: string }
interface Row {
  key: string;
  module: ReminderModule;
  id: string;
  number: string;
  description: string | null;
  vendor: string | null;
  amount: number | null;
  requestedBy: string | null;
  requestedAt: string;
  pendingOn: Person[];
  /** Why nobody is named, when pendingOn is empty. */
  unassignedReason: string | null;
  since: string;
  pendingDays: number;
  flag: PaymentFlag | null;
  overdueDays: number | null;
  status: Status;
  pendingType: 'APPROVAL' | 'PAYMENT';
  path: string;
  combined: { type: 'mpr' | 'po'; id: string } | null;
}
interface Result {
  rows: Row[];
  total: number;
  page: number;
  pageSize: number;
  summary: { count: number; approvalCount: number; paymentCount: number; totalAmount: number; paymentAmount: number };
  options: { pendingOn: Person[]; requestedBy: string[]; module: ReminderModule[]; vendor: string[]; status: Status[] };
}

type SortField = 'number' | 'module' | 'description' | 'vendor' | 'amount' | 'requestedBy' | 'requestedAt' | 'pendingOn' | 'since' | 'pendingDays' | 'status';

interface Filters {
  q: string;
  pendingOn: string[];
  requestedBy: string[];
  module: ReminderModule[];
  vendor: string[];
  status: Status[];
  pendingType: '' | 'APPROVAL' | 'PAYMENT';
  from: string;
  to: string;
  /** Pending Duration preset (see DURATIONS), 'custom' or 'all'. Opens on Last 1 Week. */
  duration: string;
  /** Payment Flag filter; '' = all. */
  flag: '' | PaymentFlag;
  sort: SortField | '';
  dir: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

const EMPTY: Filters = {
  q: '', pendingOn: [], requestedBy: [], module: [], vendor: [], status: [], pendingType: '', from: '', to: '', duration: 'last1w', flag: '',
  sort: '', dir: 'desc', page: 1, pageSize: 25,
};
const PAGE_SIZES = [25, 50, 100];
const STORE_KEY = 'allPending.table.v2';

const readStored = (): string => {
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    if (!raw) return '';
    // The duration always starts from Last 1 Week when the page is opened again.
    const rest = JSON.parse(raw) as Record<string, unknown>;
    delete rest.duration;
    delete rest.from;
    delete rest.to;
    return Object.keys(rest).length ? JSON.stringify(rest) : '';
  } catch {
    return '';
  }
};
const writeStored = (value: string) => {
  try {
    if (value) sessionStorage.setItem(STORE_KEY, value);
    else sessionStorage.removeItem(STORE_KEY);
  } catch {
    /* storage can be blocked (iOS WebKit); the URL still holds the filters */
  }
};
const parseFilters = (raw: string): Filters => {
  if (!raw) return EMPTY;
  try {
    return { ...EMPTY, ...(JSON.parse(raw) as Partial<Filters>) };
  } catch {
    return EMPTY;
  }
};
/** Only what differs from the defaults goes into the URL. */
const serialize = (f: Filters): string => {
  const diff: Record<string, unknown> = {};
  (Object.keys(EMPTY) as (keyof Filters)[]).forEach((k) => {
    if (JSON.stringify(f[k]) !== JSON.stringify(EMPTY[k])) diff[k] = f[k];
  });
  return Object.keys(diff).length ? JSON.stringify(diff) : '';
};

/** A text box that waits for a pause in typing before it changes the filters. */
function DebouncedField({ value, onCommit, ...rest }: { value: string; onCommit: (v: string) => void } & Omit<React.ComponentProps<typeof TextField>, 'value' | 'onChange'>) {
  const [text, setText] = useState(value);
  const last = useRef(value);
  useEffect(() => {
    if (value !== last.current) {
      last.current = value;
      setText(value);
    }
  }, [value]);
  useEffect(() => {
    if (text === last.current) return undefined;
    const timer = window.setTimeout(() => {
      last.current = text;
      onCommit(text);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [text, onCommit]);
  return <TextField {...rest} value={text} onChange={(e) => setText(e.target.value)} />;
}

/**
 * All Pending: every request and PO waiting for approval and every approved payment waiting to be
 * paid, as one Excel-style table (who it is pending on, since when, for how many days). Filtering,
 * sorting and paging run on the server; the filters live in the URL, so coming back from a record
 * keeps them. A reminder opens this page on its record (?focus=<MPR|PO|PAYMENT>:<id>).
 */
export default function AllPendingPage() {
  const { t } = useTranslation('pendingPage');
  const navigate = useNavigate();
  const [urlValue, setUrlValue] = useUrlState<string>('pf', '');
  const [params, setParams] = useSearchParams();
  const restored = useRef(false);
  const [focusKey, setFocusKey] = useState<string | null>(() => params.get('focus'));
  const [flash, setFlash] = useState<string | null>(null);
  const rawView = params.get('view');
  // The old ?view=payouts link still opens Payments Initiated.
  const view: 'all' | PayoutScope = rawView === 'payouts' || rawView === 'initiated' ? 'initiated' : rawView === 'returned' || rawView === 'paid' ? rawView : 'all';
  const setView = (v: string) => {
    const next = new URLSearchParams(params);
    if (v === 'all') next.delete('view');
    else next.set('view', v);
    setParams(next, { replace: true });
  };
  const payouts = usePayouts();
  const cards = useMemo(() => {
    const rows = payouts.data?.data ?? [];
    const of = (scope: PayoutScope) => {
      const mine = rows.filter((r) => SCOPE_STATUSES[scope].includes(r.status));
      return { count: mine.length, amount: mine.reduce((sum, r) => sum + r.amount, 0) };
    };
    return { initiated: of('initiated'), returned: of('returned'), paid: of('paid') };
  }, [payouts.data]);
  const can = usePayoutCan();
  const refreshAll = useRefreshPayouts();
  const [payoutDialog, setPayoutDialog] = useState<{ kind: 'initiate' | 'repay' | 'authorize'; target: PayoutTarget } | null>(null);

  // Coming back through the menu (no filters in the URL) restores the last ones; a reminder shows everything.
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    if (focusKey) {
      writeStored('');
      setUrlValue('');
      return;
    }
    const stored = readStored();
    if (!urlValue && stored) setUrlValue(stored);
  }, [urlValue, setUrlValue, focusKey]);

  const filters = useMemo(() => (focusKey ? { ...EMPTY, duration: 'all' } : parseFilters(urlValue)), [urlValue, focusKey]);
  const update = useCallback(
    (patch: Partial<Filters>, keepPage = false) => {
      const next = { ...filters, ...patch, page: keepPage || 'page' in patch ? (patch.page ?? filters.page) : 1 };
      const s = serialize(next);
      writeStored(s);
      setUrlValue(s);
    },
    [filters, setUrlValue],
  );
  const commitSearch = useCallback((v: string) => update({ q: v }), [update]);

  const request = useMemo(() => {
    const f = filters;
    return {
      q: f.q || undefined,
      pendingOn: f.pendingOn.length ? f.pendingOn : undefined,
      requestedBy: f.requestedBy.length ? f.requestedBy : undefined,
      module: f.module.length ? f.module : undefined,
      vendor: f.vendor.length ? f.vendor : undefined,
      status: f.status.length ? f.status : undefined,
      pendingType: f.pendingType || undefined,
      from: f.from || undefined,
      to: f.to || undefined,
      minDays: DURATIONS.find((d) => d.id === f.duration)?.min,
      maxDays: DURATIONS.find((d) => d.id === f.duration)?.max,
      flag: f.flag ? [f.flag] : undefined,
      sort: f.sort || undefined,
      dir: f.sort ? f.dir : undefined,
      page: f.page,
      pageSize: f.pageSize,
      focus: focusKey ?? undefined,
    };
  }, [filters, focusKey]);

  const { data, isLoading, isError, isFetching, refetch } = useQuery<Result>({
    queryKey: ['/pending/table', request],
    queryFn: async () => (await api.get('/pending/table', { params: { query: JSON.stringify(request) } })).data,
    placeholderData: keepPreviousData,
    refetchInterval: 60000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });

  // The server answered with the page holding the reminded record: highlight it, bring it into view, then drop ?focus.
  useEffect(() => {
    if (!focusKey || !data || isFetching) return undefined;
    const hit = data.rows.some((r) => r.key === focusKey);
    const next = new URLSearchParams(params);
    next.delete('focus');
    next.delete('pf');
    if (hit) next.set('pf', serialize({ ...EMPTY, duration: 'all', page: data.page }));
    setParams(next, { replace: true });
    setFocusKey(null);
    if (!hit) return undefined;
    setFlash(focusKey);
    const scroll = window.setTimeout(() => document.getElementById(`pending-${focusKey}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 150);
    const clear = window.setTimeout(() => setFlash(null), 6000);
    return () => { window.clearTimeout(scroll); window.clearTimeout(clear); };
  }, [focusKey, data, isFetching]);

  const { data: reminders } = useReminderSummary();
  const lastReminder = useMemo(() => new Map((reminders?.items ?? []).map((i) => [`${i.module}:${i.id}`, i.lastSentAt])), [reminders]);

  const date = (iso: string) => new Date(iso).toLocaleDateString(dateLocale(), { day: '2-digit', month: 'short', year: 'numeric' });
  const when = (iso: string) => new Date(iso).toLocaleString(dateLocale(), { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const moduleName = useCallback((m: string) => t(`modules.${m}`, { defaultValue: m }), [t]);
  const dash = t('dash');

  // Longest pending first until a column is chosen.
  const sortBy: SortField = filters.sort || 'pendingDays';
  const sortDir = filters.sort ? filters.dir : 'desc';
  const onSort = (field: SortField) => {
    if (filters.sort === field) update({ sort: field, dir: sortDir === 'asc' ? 'desc' : 'asc' });
    else update({ sort: field, dir: field === 'pendingDays' || field === 'amount' ? 'desc' : 'asc' });
  };

  // Open goes to the record in Combined Records (a payment opens the PO it belongs to); a payment with no PO keeps its own page.
  const openPath = (r: Row) => (r.combined ? `/combined-records?type=${r.combined.type}&id=${r.combined.id}` : r.path);
  const target = (r: Row): PayoutTarget => ({ id: r.id, number: r.number, vendor: r.vendor, amount: r.amount });
  const listRows: CompactRow[] = (data?.rows ?? []).map((r) => {
    const isPayment = r.module === 'PAYMENT';
    const last = lastReminder.get(r.key);
    const names = r.pendingOn.map((p) => p.name).join(', ');
    const button = (label: string, onClick: () => void, variant: 'contained' | 'outlined' = 'contained') => (
      <Button size="small" variant={variant} onClick={onClick}>{label}</Button>
    );
    const verifyStep = isPayment && (r.status === 'PAYMENT_INITIATED' || r.status === 'REPAYMENT_INITIATED');
    return {
      key: r.key,
      number: r.number,
      onOpen: () => navigate(openPath(r)),
      vendor: r.vendor,
      amount: r.amount,
      pendingOn: names || t('unassigned'),
      pendingOnTitle: names || r.unassignedReason || '',
      pendingDays: r.pendingDays,
      statusLabel: t(`statusLabel.${r.status}`),
      flag: r.flag,
      overdueDays: r.overdueDays,
      highlight: flash === r.key,
      action: (
        <>
          {isPayment && r.status === 'APPROVED_UNPAID' && can.initiate ? button(t('initiateAction'), () => setPayoutDialog({ kind: 'initiate', target: target(r) }))
            : isPayment && r.status === 'PAYMENT_RETURNED' && can.initiate ? button(t('repayAction'), () => setPayoutDialog({ kind: 'repay', target: target(r) }))
            : isPayment && r.status === 'AWAITING_AUTHORIZATION' && can.authorize ? button(t('authorizeAction'), () => setPayoutDialog({ kind: 'authorize', target: target(r) }))
            : verifyStep && can.verify ? button(t('verifyAction'), () => setView('initiated'))
            : button(t('open'), () => navigate(openPath(r)), 'outlined')}
        </>
      ),
      details: (
        <PaymentDetails
          historyFor={isPayment && r.status !== 'APPROVED_UNPAID' ? r.id : undefined}
          fields={[
            { label: t('module'), value: moduleName(r.module) },
            { label: t('description'), value: r.description ?? dash },
            { label: t('requestedBy'), value: r.requestedBy ?? dash },
            { label: t('requestedDate'), value: date(r.requestedAt) },
            { label: t('pendingSince'), value: date(r.since) },
            ...(!names && r.unassignedReason ? [{ label: t('unassigned'), value: r.unassignedReason }] : []),
          ]}
          extra={(
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
              <ReminderButton module={r.module} id={r.id} />
              {last && <Typography variant="caption" color="text.secondary">{t('lastReminder', { time: when(last) })}</Typography>}
            </Box>
          )}
        />
      ),
    };
  });

  const filtered = !!serialize({ ...filters, page: 1, pageSize: 25, sort: '', dir: 'desc' });
  const options = data?.options;
  const multi = <V extends string>(label: string, list: V[] | undefined, selected: V[], onChange: (v: V[]) => void, display?: (v: V) => string) => (
    <Autocomplete
      multiple
      size="small"
      limitTags={1}
      options={list ?? []}
      value={selected}
      onChange={(_e, v) => onChange(v)}
      getOptionLabel={(v) => (display ? display(v) : v)}
      renderInput={(inputParams) => <TextField {...inputParams} label={label} />}
      sx={{ width: '100%', minWidth: 0 }}
      disableCloseOnSelect
    />
  );

  const moreActive = (filters.requestedBy.length ? 1 : 0) + (filters.module.length ? 1 : 0) + (filters.vendor.length ? 1 : 0) + (filters.pendingType ? 1 : 0);
  const [moreOpen, setMoreOpen] = useState(false);
  const showMore = moreOpen || moreActive > 0;
  const custom = filters.duration === 'custom';
  const GRID = { display: 'grid', gap: 1, gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(5, minmax(0, 1fr))' } } as const;

  const summary = data?.summary;

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1, mb: 1 }}>
        <Box>
          <Typography variant="h5" sx={{ fontWeight: 700 }}>{t('title')}</Typography>
          <Typography variant="body2" color="text.secondary">{t('subtitle')}</Typography>
        </Box>
        <RefreshButton onClick={async () => { await refetch(); }} />
      </Box>

      <Box sx={{ display: 'grid', gap: 1, mb: 1.25, gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', md: 'repeat(4, minmax(0, 1fr))' } }}>
        {([
          { id: 'all', count: summary?.count ?? 0, amount: summary?.totalAmount ?? 0, label: t('tabAll') },
          { id: 'initiated', ...cards.initiated, label: t('tabPayouts') },
          { id: 'returned', ...cards.returned, label: t('tabReturned') },
          { id: 'paid', ...cards.paid, label: t('tabPaid') },
        ] as const).map((c) => (
          <Card key={c.id} variant="outlined" sx={{ borderColor: view === c.id ? 'primary.main' : undefined, borderWidth: view === c.id ? 2 : 1 }}>
            <CardActionArea onClick={() => setView(c.id)} aria-pressed={view === c.id} sx={{ p: 1.25 }}>
              <Typography variant="caption" color="text.secondary" display="block" noWrap>{c.label}</Typography>
              <Typography variant="h6" sx={{ fontWeight: 700, lineHeight: 1.2 }}>{c.count}</Typography>
              <Typography variant="body2" color="text.secondary" noWrap>{formatCurrency(c.amount)}</Typography>
            </CardActionArea>
          </Card>
        ))}
      </Box>

      <Tabs value={view} onChange={(_e, v: string) => setView(v)} variant="scrollable" scrollButtons="auto" sx={{ mb: 1, minHeight: 40 }}>
        <Tab value="all" label={t('tabAll')} sx={{ minHeight: 40 }} />
        <Tab value="initiated" label={t('tabPayouts')} sx={{ minHeight: 40 }} />
        <Tab value="returned" label={t('tabReturned')} sx={{ minHeight: 40 }} />
        <Tab value="paid" label={t('tabPaid')} sx={{ minHeight: 40 }} />
      </Tabs>

      {view !== 'all' ? <PayoutsView scope={view} /> : (<>
      {/* Filters: the five everyday ones up front, the rest under More Filters. */}
      <Box sx={{ mb: 1 }}>
        <Box sx={GRID}>
          <DebouncedField
            size="small"
            placeholder={t('searchAll')}
            value={filters.q}
            onCommit={commitSearch}
            InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
            sx={{ width: '100%', gridColumn: { sm: '1 / -1', lg: 'auto' } }}
          />
          {multi(t('pendingOn'), options?.pendingOn.map((p) => p.id), filters.pendingOn, (v) => update({ pendingOn: v }), (id) => (id === '' ? t('unassigned') : options?.pendingOn.find((p) => p.id === id)?.name ?? id))}
          {multi(t('paymentStatus'), options?.status, filters.status, (v) => update({ status: v }), (v) => t(`statusLabel.${v}`))}
          <TextField select size="small" fullWidth label={t('pendingDuration')} value={custom ? 'custom' : DURATIONS.some((d) => d.id === filters.duration) ? filters.duration : 'all'} onChange={(e) => update(e.target.value === 'custom' ? { duration: 'custom' } : { duration: e.target.value, from: '', to: '' })}>
            <MenuItem value="all">{t('durationAll')}</MenuItem>
            {DURATIONS.map((d) => (<MenuItem key={d.id} value={d.id}>{t(`duration.${d.id}`)}</MenuItem>))}
            <MenuItem value="custom">{t('duration.custom')}</MenuItem>
          </TextField>
          <TextField select size="small" fullWidth label={t('paymentFlag')} value={filters.flag} onChange={(e) => update({ flag: e.target.value as Filters['flag'] })}>
            <MenuItem value="">{t('all')}</MenuItem>
            {FLAG_OPTIONS.map((f) => (<MenuItem key={f} value={f}>{t(`flagOption.${f}`)}</MenuItem>))}
          </TextField>
        </Box>
        {custom && (
          <Box sx={{ ...GRID, mt: 1, gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(5, minmax(0, 1fr))' } }}>
            <TextField size="small" fullWidth type="date" label={t('fromDate')} value={filters.from} onChange={(e) => update({ duration: 'custom', from: e.target.value })} InputLabelProps={{ shrink: true }} inputProps={{ max: filters.to || undefined }} />
            <TextField size="small" fullWidth type="date" label={t('toDate')} value={filters.to} onChange={(e) => update({ duration: 'custom', to: e.target.value })} InputLabelProps={{ shrink: true }} inputProps={{ min: filters.from || undefined }} />
          </Box>
        )}
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
          <Badge color="primary" badgeContent={moreActive} invisible={moreActive === 0} sx={{ '& .MuiBadge-badge': { right: 6, top: 4 } }}>
            <Button size="small" variant="outlined" startIcon={<TuneIcon fontSize="small" />} endIcon={showMore ? <ExpandLessIcon fontSize="small" /> : <ExpandMoreIcon fontSize="small" />} onClick={() => setMoreOpen(!showMore)} aria-expanded={showMore} sx={{ pr: moreActive ? 3 : undefined }}>
              {t('moreFilters')}
            </Button>
          </Badge>
          <Button size="small" variant="outlined" disabled={!filtered} onClick={() => { writeStored(''); setUrlValue(''); setMoreOpen(false); }}>
            {t('clearAll')}
          </Button>
        </Box>
        <Collapse in={showMore} unmountOnExit>
          <Box sx={{ ...GRID, mt: 1 }}>
            {multi(t('requestedBy'), options?.requestedBy, filters.requestedBy, (v) => update({ requestedBy: v }))}
            {multi(t('module'), options?.module, filters.module, (v) => update({ module: v }), moduleName)}
            {multi(t('vendor'), options?.vendor, filters.vendor, (v) => update({ vendor: v }))}
            <TextField select size="small" fullWidth label={t('pendingType')} value={filters.pendingType} onChange={(e) => update({ pendingType: e.target.value as Filters['pendingType'] })}>
              <MenuItem value="">{t('all')}</MenuItem>
              <MenuItem value="APPROVAL">{t('type.APPROVAL')}</MenuItem>
              <MenuItem value="PAYMENT">{t('type.PAYMENT')}</MenuItem>
            </TextField>
          </Box>
        </Collapse>
      </Box>

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>
      ) : isError ? (
        <Alert severity="error">{t('loadError')}</Alert>
      ) : (
        <Paper variant="outlined" sx={{ border: 0, bgcolor: 'transparent' }}>
            <CompactPaymentList
              rows={listRows}
              empty={filtered ? t('noMatchRows') : t('noRows')}
              sort={{ by: sortBy, dir: sortDir, onSort: (id) => onSort(id as SortField), ids: ['number', 'vendor', 'amount', 'pendingOn', 'pendingDays', 'status'] }}
            />
            <TablePagination
              component="div"
              count={data?.total ?? 0}
              page={(data?.page ?? 1) - 1}
              rowsPerPage={filters.pageSize}
              rowsPerPageOptions={PAGE_SIZES}
              labelRowsPerPage={t('rowsPerPage')}
              onPageChange={(_e, p) => update({ page: p + 1 }, true)}
              onRowsPerPageChange={(e) => update({ pageSize: Number(e.target.value) })}
            />
        </Paper>
      )}
      </>)}

      {payoutDialog?.kind === 'authorize' ? (
        <AuthorizePayoutDialog target={payoutDialog.target} onClose={() => setPayoutDialog(null)} onDone={() => { setPayoutDialog(null); refreshAll(); void refetch(); }} />
      ) : payoutDialog ? (
        <InitiatePayoutDialog repay={payoutDialog.kind === 'repay'} target={payoutDialog.target} onClose={() => setPayoutDialog(null)} onDone={() => { setPayoutDialog(null); refreshAll(); void refetch(); }} />
      ) : null}
    </Box>
  );
}
