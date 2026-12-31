import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  Alert,
  alpha,
  Autocomplete,
  Box,
  Badge,
  Button,
  CircularProgress,
  Collapse,
  InputAdornment,
  Link,
  MenuItem,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  Tab,
  TableSortLabel,
  Tabs,
  TextField,
  Typography,
} from '@mui/material';
import { ExpandLess as ExpandLessIcon, ExpandMore as ExpandMoreIcon, Search as SearchIcon, Tune as TuneIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import api from '../config/api';
import RefreshButton from '../components/RefreshButton';
import ReminderButton from '../components/ReminderButton';
import PaymentFlagCell, { FLAG_OPTIONS, type PaymentFlag } from '../components/pending/PaymentFlagCell';
import PayoutsView from '../components/pending/PayoutsView';
import { AuthorizePayoutDialog, InitiatePayoutDialog, useRefreshPayouts, type PayoutTarget } from '../components/pending/PayoutDialogs';
import { usePayoutCan, type PayoutStatus } from '../components/pending/payoutShared';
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
  /** Pending Duration preset (see DURATIONS); '' = all. */
  duration: string;
  /** Payment Flag filter; '' = all. */
  flag: '' | PaymentFlag;
  sort: SortField | '';
  dir: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

const EMPTY: Filters = {
  q: '', pendingOn: [], requestedBy: [], module: [], vendor: [], status: [], pendingType: '', from: '', to: '', duration: '', flag: '',
  sort: '', dir: 'desc', page: 1, pageSize: 25,
};
/** Pending Duration, counted from the original pending date, in whole days (both ends included). */
const DURATIONS: { id: string; min?: number; max?: number }[] = [
  { id: 'w1', max: 6 },
  { id: 'w1_2', min: 7, max: 13 },
  { id: 'w2_3', min: 14, max: 20 },
  { id: 'w3_4', min: 21, max: 27 },
  { id: 'w4_m1', min: 28, max: 30 },
  { id: 'm1_2', min: 31, max: 60 },
  { id: 'm2_3', min: 61, max: 90 },
  { id: 'm3p', min: 91 },
];
const PAGE_SIZES = [25, 50, 100];
const STORE_KEY = 'allPending.table.v2';

interface Column {
  id: string;
  label: string;
  width: number;
  sort?: SortField;
  align?: 'right';
}

const readStored = (): string => {
  try {
    return sessionStorage.getItem(STORE_KEY) ?? '';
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

const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;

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
  const view = params.get('view') === 'payouts' ? 'payouts' : 'all';
  const setView = (v: string) => {
    const next = new URLSearchParams(params);
    if (v === 'payouts') next.set('view', 'payouts');
    else next.delete('view');
    setParams(next, { replace: true });
  };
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

  const filters = useMemo(() => (focusKey ? EMPTY : parseFilters(urlValue)), [urlValue, focusKey]);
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
    if (hit && data.page > 1) next.set('pf', serialize({ ...EMPTY, page: data.page }));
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

  const columns: Column[] = useMemo(
    () => [
      { id: 'sno', label: t('sno'), width: 56 },
      { id: 'number', label: t('reference'), width: 160, sort: 'number' },
      { id: 'module', label: t('module'), width: 150, sort: 'module' },
      { id: 'description', label: t('description'), width: 240, sort: 'description' },
      { id: 'vendor', label: t('vendor'), width: 160, sort: 'vendor' },
      { id: 'amount', label: t('amount'), width: 120, sort: 'amount', align: 'right' },
      { id: 'requestedBy', label: t('requestedBy'), width: 140, sort: 'requestedBy' },
      { id: 'requestedAt', label: t('requestedDate'), width: 115, sort: 'requestedAt' },
      { id: 'pendingOn', label: t('pendingOn'), width: 160, sort: 'pendingOn' },
      { id: 'since', label: t('pendingSince'), width: 115, sort: 'since' },
      { id: 'pendingDays', label: t('pendingDays'), width: 90, sort: 'pendingDays', align: 'right' },
      { id: 'status', label: t('status'), width: 175, sort: 'status' },
      { id: 'flag', label: t('paymentFlag'), width: 125 },
      { id: 'action', label: t('action'), width: 110 },
      { id: 'reminder', label: t('reminder'), width: 170 },
    ],
    [t],
  );

  // Column widths the user dragged; kept for the session of this screen.
  const [widths, setWidths] = useState<Record<string, number>>({});
  const widthOf = (c: Column) => widths[c.id] ?? c.width;
  const startResize = (c: Column) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = widthOf(c);
    const move = (ev: PointerEvent) => setWidths((w) => ({ ...w, [c.id]: Math.max(48, startW + ev.clientX - startX) }));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // Longest pending first until a column is chosen.
  const sortBy: SortField = filters.sort || 'pendingDays';
  const sortDir = filters.sort ? filters.dir : 'desc';
  const onSort = (field: SortField) => {
    if (filters.sort === field) update({ sort: field, dir: sortDir === 'asc' ? 'desc' : 'asc' });
    else update({ sort: field, dir: field === 'pendingDays' || field === 'amount' ? 'desc' : 'asc' });
  };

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
  const custom = filters.duration === 'custom' || (!filters.duration && !!(filters.from || filters.to));
  const GRID = { display: 'grid', gap: 1, gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(5, minmax(0, 1fr))' } } as const;

  const summary = data?.summary;
  const rowNo = data ? (data.page - 1) * data.pageSize : 0;

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1, mb: 1 }}>
        <Box>
          <Typography variant="h5" sx={{ fontWeight: 700 }}>{t('title')}</Typography>
          <Typography variant="body2" color="text.secondary">{t('subtitle')}</Typography>
        </Box>
        <RefreshButton onClick={async () => { await refetch(); }} />
      </Box>

      <Tabs value={view} onChange={(_e, v: string) => setView(v)} variant="scrollable" scrollButtons="auto" sx={{ mb: 1, minHeight: 40 }}>
        <Tab value="all" label={t('tabAll')} sx={{ minHeight: 40 }} />
        <Tab value="payouts" label={t('tabPayouts')} sx={{ minHeight: 40 }} />
      </Tabs>

      {view === 'payouts' ? <PayoutsView /> : (<>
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
          <TextField select size="small" fullWidth label={t('pendingDuration')} value={custom ? 'custom' : filters.duration} onChange={(e) => update(e.target.value === 'custom' ? { duration: 'custom' } : { duration: e.target.value, from: '', to: '' })}>
            <MenuItem value="">{t('all')}</MenuItem>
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

      {summary && (
        <Typography variant="body2" color="text.secondary" sx={{ mb: 0.75 }}>
          {t('summary', { count: summary.count, approvals: summary.approvalCount, payments: summary.paymentCount })}
          {' · '}{t('totalAmount')}: <b>{formatCurrency(summary.totalAmount)}</b>
          {summary.paymentCount > 0 && <>{' · '}{t('toBePaid')}: <b>{formatCurrency(summary.paymentAmount)}</b></>}
          {isFetching && !isLoading && <CircularProgress size={12} sx={{ ml: 1 }} />}
        </Typography>
      )}

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>
      ) : isError ? (
        <Alert severity="error">{t('loadError')}</Alert>
      ) : (
        <Paper variant="outlined">
            <TableContainer sx={{ maxHeight: 'calc(100vh - 330px)', minHeight: 160, overflow: 'auto', WebkitOverflowScrolling: 'touch' }}>
              <Table size="small" stickyHeader sx={{ tableLayout: 'fixed', width: columns.reduce((s, c) => s + widthOf(c), 0) }}>
                <colgroup>{columns.map((c) => (<col key={c.id} style={{ width: widthOf(c) }} />))}</colgroup>
                <TableHead>
                  <TableRow>
                    {columns.map((c) => (
                      <TableCell key={c.id} align={c.align ?? 'left'} sx={{ position: 'sticky', top: 0, whiteSpace: 'nowrap', fontWeight: 700, py: 0.75, pr: 2 }}>
                        {c.sort ? (
                          <TableSortLabel active={sortBy === c.sort} direction={sortBy === c.sort ? sortDir : 'asc'} onClick={() => onSort(c.sort!)}>
                            {c.label}
                          </TableSortLabel>
                        ) : c.label}
                        <Box
                          role="separator"
                          aria-orientation="vertical"
                          onPointerDown={startResize(c)}
                          sx={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: 8, cursor: 'col-resize', touchAction: 'none', '&:hover': { bgcolor: 'action.hover' } }}
                        />
                      </TableCell>
                    ))}
                  </TableRow>
                </TableHead>
                <TableBody sx={{ '& td': { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }}>
                  {data && data.rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={columns.length} align="center" sx={{ py: 5 }}>
                        <Typography color="text.secondary">{filtered ? t('noMatchRows') : t('noRows')}</Typography>
                      </TableCell>
                    </TableRow>
                  ) : (
                    data?.rows.map((r, i) => {
                      const last = lastReminder.get(r.key);
                      return (
                        <TableRow
                          key={r.key}
                          id={`pending-${r.key}`}
                          hover
                          sx={flash === r.key ? { bgcolor: (th) => alpha(th.palette.warning.main, 0.14), outline: '2px solid', outlineColor: 'warning.main', outlineOffset: -2 } : undefined}
                        >
                          <TableCell data-label={t('sno')}>{rowNo + i + 1}</TableCell>
                          <TableCell data-label={t('reference')} sx={ellipsis}>
                            <Link component="button" type="button" underline="hover" onClick={() => navigate(r.path)} sx={{ fontWeight: 700, textAlign: 'left' }}>{r.number}</Link>
                          </TableCell>
                          <TableCell data-label={t('module')}>{moduleName(r.module)}</TableCell>
                          <TableCell data-label={t('description')} title={r.description ?? ''} sx={ellipsis}>{r.description ?? dash}</TableCell>
                          <TableCell data-label={t('vendor')} title={r.vendor ?? ''} sx={ellipsis}>{r.vendor ?? dash}</TableCell>
                          <TableCell data-label={t('amount')} align="right" sx={{ whiteSpace: 'nowrap' }}>{r.amount == null ? dash : formatCurrency(r.amount)}</TableCell>
                          <TableCell data-label={t('requestedBy')} sx={ellipsis}>{r.requestedBy ?? dash}</TableCell>
                          <TableCell data-label={t('requestedDate')} sx={{ whiteSpace: 'nowrap' }}>{date(r.requestedAt)}</TableCell>
                          <TableCell data-label={t('pendingOn')} title={r.pendingOn.length ? r.pendingOn.map((p) => p.name).join(', ') : r.unassignedReason ?? ''} sx={{ ...ellipsis, fontWeight: 600 }}>
                            {r.pendingOn.length ? r.pendingOn.map((p) => p.name).join(', ') : t('unassigned')}
                          </TableCell>
                          <TableCell data-label={t('pendingSince')} sx={{ whiteSpace: 'nowrap' }}>{date(r.since)}</TableCell>
                          <TableCell data-label={t('pendingDays')} align="right">{r.pendingDays}</TableCell>
                          <TableCell data-label={t('status')} sx={{ whiteSpace: 'nowrap' }}>{t(`statusLabel.${r.status}`)}</TableCell>
                          <TableCell data-label={t('paymentFlag')}><PaymentFlagCell flag={r.flag} overdueDays={r.overdueDays} /></TableCell>
                          <TableCell data-label={t('action')} sx={{ whiteSpace: 'nowrap' }}>
                            {r.module === 'PAYMENT' && r.status === 'APPROVED_UNPAID' && can.initiate ? (
                              <Button size="small" variant="contained" onClick={() => setPayoutDialog({ kind: 'initiate', target: { id: r.id, number: r.number, vendor: r.vendor, amount: r.amount } })}>{t('initiateAction')}</Button>
                            ) : r.module === 'PAYMENT' && r.status === 'PAYMENT_RETURNED' && can.initiate ? (
                              <Button size="small" variant="contained" onClick={() => setPayoutDialog({ kind: 'repay', target: { id: r.id, number: r.number, vendor: r.vendor, amount: r.amount } })}>{t('repayAction')}</Button>
                            ) : r.module === 'PAYMENT' && (r.status === 'AWAITING_AUTHORIZATION' || r.status === 'REPAYMENT_INITIATED') && can.authorize ? (
                              <Button size="small" variant="contained" onClick={() => setPayoutDialog({ kind: 'authorize', target: { id: r.id, number: r.number, vendor: r.vendor, amount: r.amount } })}>{t('authorizeAction')}</Button>
                            ) : r.module === 'PAYMENT' && r.status === 'PAYMENT_INITIATED' && can.verify ? (
                              <Button size="small" variant="contained" onClick={() => setView('payouts')}>{t('verifyAction')}</Button>
                            ) : (
                              <Button size="small" variant="outlined" onClick={() => navigate(r.path)}>{t('open')}</Button>
                            )}
                          </TableCell>
                          <TableCell data-label={t('reminder')} sx={{ whiteSpace: 'nowrap' }}>
                            <ReminderButton module={r.module} id={r.id} />
                            {last && <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 0.5 }}>{t('lastReminder', { time: when(last) })}</Typography>}
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </TableContainer>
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
