import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  CircularProgress,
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
  TableSortLabel,
  TextField,
  Typography,
} from '@mui/material';
import { Search as SearchIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import api from '../config/api';
import ResponsiveTable from './ResponsiveTable';
import ReminderButton from './ReminderButton';
import { useReminderSummary } from '../hooks/useReminders';
import { useUrlState } from '../hooks/useUrlState';
import { dateLocale } from '../i18n';
import { formatCurrency } from '../utils/enumOptions';

// ─── Types (mirror backend/src/services/all-pending.service.ts) ───

interface Person { id: string; name: string }
interface Row {
  key: string;
  module: string;
  id: string;
  number: string;
  description: string | null;
  vendor: string | null;
  amount: number | null;
  requestedBy: Person | null;
  requestedAt: string;
  pendingOn: Person[];
  pendingSince: string;
  pendingDays: number;
  pendingType: 'APPROVAL' | 'PAYMENT';
  status: 'PENDING_APPROVAL' | 'APPROVED_UNPAID' | 'PARTIALLY_PAID';
  action: string;
  path: string;
}
interface Option { value: string; label: string; count: number }
interface Result {
  rows: Row[];
  total: number;
  page: number;
  pageSize: number;
  summary: { count: number; approvalCount: number; paymentCount: number; totalAmount: number; paymentAmount: number };
  options: { pendingOn: Option[]; requestedBy: Option[]; module: Option[]; vendor: Option[] };
}

type SortField = 'number' | 'module' | 'description' | 'vendor' | 'amount' | 'requestedBy' | 'requestedAt' | 'pendingOn' | 'pendingSince' | 'pendingDays' | 'status';
type TextColumn = 'number' | 'module' | 'description' | 'vendor' | 'requestedBy' | 'pendingOn';

interface Filters {
  q: string;
  pendingOn: string[];
  requestedBy: string[];
  module: string[];
  vendor: string[];
  status: string[];
  pendingType: '' | 'APPROVAL' | 'PAYMENT';
  from: string;
  to: string;
  minDays: number | null;
  columns: Partial<Record<TextColumn, string>>;
  sortBy: SortField | '';
  sortDir: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

const EMPTY: Filters = {
  q: '', pendingOn: [], requestedBy: [], module: [], vendor: [], status: [], pendingType: '', from: '', to: '', minDays: null,
  columns: {}, sortBy: '', sortDir: 'desc', page: 1, pageSize: 25,
};
const STATUSES = ['PENDING_APPROVAL', 'APPROVED_UNPAID', 'PARTIALLY_PAID'] as const;
const DAY_PRESETS = [1, 3, 7, 15, 30];
const PAGE_SIZES = [25, 50, 100];
const STORE_KEY = 'allPending.filters';

interface Column {
  id: string;
  label: string;
  width: number;
  sort?: SortField;
  filter?: TextColumn;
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

/**
 * The "Universal Pending" tab of My Work: every pending approval and payment as one Excel-style
 * table (who it is pending on, since when, for how many days). Filtering, sorting and paging run on
 * the server; the filters live in the URL, so coming back from a record keeps them.
 */
export default function UniversalPending() {
  const { t } = useTranslation('mywork');
  const navigate = useNavigate();
  const [urlValue, setUrlValue] = useUrlState<string>('pf', '');
  const restored = useRef(false);

  // Coming back to the tab through the menu (no filters in the URL) restores the last ones.
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    const stored = readStored();
    if (!urlValue && stored) setUrlValue(stored);
  }, [urlValue, setUrlValue]);

  const filters = useMemo(() => parseFilters(urlValue), [urlValue]);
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
    const columns = Object.fromEntries(Object.entries(f.columns).filter(([, v]) => v && v.trim()));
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
      minDays: f.minDays ?? undefined,
      columns: Object.keys(columns).length ? columns : undefined,
      sortBy: f.sortBy || undefined,
      sortDir: f.sortBy ? f.sortDir : undefined,
      page: f.page,
      pageSize: f.pageSize,
    };
  }, [filters]);

  const { data, isLoading, isError, isFetching } = useQuery<Result>({
    queryKey: ['/my-work/all-pending', request],
    queryFn: async () => (await api.get('/my-work/all-pending', { params: { query: JSON.stringify(request) } })).data,
    placeholderData: keepPreviousData,
    refetchInterval: 60000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
  const { data: reminders } = useReminderSummary();
  const lastReminder = useMemo(() => new Map((reminders?.items ?? []).map((i) => [`${i.module}:${i.id}`, i.lastSentAt])), [reminders]);

  const when = (iso: string) => new Date(iso).toLocaleString(dateLocale(), { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const date = (iso: string) => new Date(iso).toLocaleDateString(dateLocale(), { day: '2-digit', month: 'short', year: 'numeric' });
  const moduleName = useCallback((m: string) => t(`universal.modules.${m}`, { defaultValue: m }), [t]);
  const dash = t('universal.dash');

  const columns: Column[] = useMemo(
    () => [
      { id: 'sno', label: t('universal.sno'), width: 56 },
      { id: 'number', label: t('universal.reference'), width: 170, sort: 'number', filter: 'number' },
      { id: 'module', label: t('universal.module'), width: 150, sort: 'module', filter: 'module' },
      { id: 'description', label: t('universal.description'), width: 240, sort: 'description', filter: 'description' },
      { id: 'vendor', label: t('universal.vendor'), width: 160, sort: 'vendor', filter: 'vendor' },
      { id: 'amount', label: t('universal.amount'), width: 120, sort: 'amount', align: 'right' },
      { id: 'requestedBy', label: t('universal.requestedBy'), width: 140, sort: 'requestedBy', filter: 'requestedBy' },
      { id: 'requestedAt', label: t('universal.requestedDate'), width: 110, sort: 'requestedAt' },
      { id: 'pendingOn', label: t('universal.pendingOn'), width: 160, sort: 'pendingOn', filter: 'pendingOn' },
      { id: 'pendingSince', label: t('universal.pendingSince'), width: 110, sort: 'pendingSince' },
      { id: 'pendingDays', label: t('universal.pendingDays'), width: 90, sort: 'pendingDays', align: 'right' },
      { id: 'status', label: t('universal.status'), width: 170, sort: 'status' },
      { id: 'action', label: t('universal.action'), width: 150 },
      { id: 'reminder', label: t('universal.reminder'), width: 150 },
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

  const sortBy = filters.sortBy || 'pendingDays';
  const sortDir = filters.sortBy ? filters.sortDir : 'desc';
  const onSort = (field: SortField) => {
    if (sortBy === field && filters.sortBy) update({ sortBy: field, sortDir: sortDir === 'asc' ? 'desc' : 'asc' });
    else update({ sortBy: field, sortDir: field === 'pendingDays' || field === 'amount' || field === 'pendingSince' ? 'desc' : 'asc' });
  };
  // Pending Since runs opposite to Pending Days: the oldest date is the longest pending.
  const sortFor = (c: Column) => c.sort;

  const filtered = !!serialize({ ...filters, page: 1, pageSize: 25, sortBy: '', sortDir: 'desc' });
  const options = data?.options;
  const personOptions = (list: Option[] | undefined) => list ?? [];
  const multi = (label: string, list: Option[] | undefined, selected: string[], onChange: (v: string[]) => void, display?: (o: Option) => string) => {
    const opts = personOptions(list);
    const text = display ?? ((o: Option) => o.label);
    return (
      <Autocomplete
        multiple
        size="small"
        limitTags={1}
        options={opts.map((o) => o.value)}
        value={selected}
        onChange={(_e, v) => onChange(v)}
        getOptionLabel={(v) => { const o = opts.find((x) => x.value === v); return o ? text(o) : v; }}
        renderOption={(props, v) => { const o = opts.find((x) => x.value === v); return <li {...props} key={v}>{o ? `${text(o)} (${o.count})` : v}</li>; }}
        renderInput={(params) => <TextField {...params} label={label} />}
        sx={{ minWidth: 170, flex: '1 1 170px', maxWidth: 260 }}
        disableCloseOnSelect
      />
    );
  };

  const summary = data?.summary;
  const rowNo = (data ? (data.page - 1) * data.pageSize : 0);

  return (
    <Box>
      {/* Filters: one compact band, no cards. */}
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: 1 }}>
        <DebouncedField
          size="small"
          placeholder={t('universal.searchAll')}
          value={filters.q}
          onCommit={commitSearch}
          InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
          sx={{ minWidth: 200, flex: '2 1 220px' }}
        />
        {multi(t('universal.pendingOn'), options?.pendingOn, filters.pendingOn, (v) => update({ pendingOn: v }))}
        {multi(t('universal.requestedBy'), options?.requestedBy, filters.requestedBy, (v) => update({ requestedBy: v }))}
        {multi(t('universal.module'), options?.module, filters.module, (v) => update({ module: v }), (o) => moduleName(o.value))}
        {multi(t('universal.vendor'), options?.vendor, filters.vendor, (v) => update({ vendor: v }))}
        <TextField select size="small" label={t('universal.pendingType')} value={filters.pendingType} onChange={(e) => update({ pendingType: e.target.value as Filters['pendingType'] })} sx={{ minWidth: 130 }}>
          <MenuItem value="">{t('universal.all')}</MenuItem>
          <MenuItem value="APPROVAL">{t('universal.type.APPROVAL')}</MenuItem>
          <MenuItem value="PAYMENT">{t('universal.type.PAYMENT')}</MenuItem>
        </TextField>
        <Autocomplete
          multiple
          size="small"
          limitTags={1}
          options={[...STATUSES]}
          value={filters.status}
          onChange={(_e, v) => update({ status: v })}
          getOptionLabel={(v) => t(`universal.statusLabel.${v}`)}
          renderInput={(params) => <TextField {...params} label={t('universal.status')} />}
          sx={{ minWidth: 190, flex: '1 1 190px', maxWidth: 280 }}
          disableCloseOnSelect
        />
        <TextField size="small" type="date" label={t('universal.dateFrom')} value={filters.from} onChange={(e) => update({ from: e.target.value })} InputLabelProps={{ shrink: true }} sx={{ width: 150 }} />
        <TextField size="small" type="date" label={t('universal.dateTo')} value={filters.to} onChange={(e) => update({ to: e.target.value })} InputLabelProps={{ shrink: true }} sx={{ width: 150 }} />
        <TextField select size="small" label={t('universal.pendingDays')} value={filters.minDays ?? ''} onChange={(e) => update({ minDays: e.target.value === '' ? null : Number(e.target.value) })} sx={{ minWidth: 140 }}>
          <MenuItem value="">{t('universal.daysAny')}</MenuItem>
          {DAY_PRESETS.map((n) => (<MenuItem key={n} value={n}>{t('universal.daysMin', { n })}</MenuItem>))}
        </TextField>
        <Button size="small" variant="outlined" disabled={!filtered} onClick={() => { writeStored(''); setUrlValue(''); }}>
          {t('universal.clearAll')}
        </Button>
      </Box>

      {summary && (
        <Typography variant="body2" color="text.secondary" sx={{ mb: 0.75 }}>
          {t('universal.summary', { count: summary.count, approvals: summary.approvalCount, payments: summary.paymentCount })}
          {' · '}{t('universal.totalAmount')}: <b>{formatCurrency(summary.totalAmount)}</b>
          {summary.paymentCount > 0 && <>{' · '}{t('universal.toBePaid')}: <b>{formatCurrency(summary.paymentAmount)}</b></>}
          {isFetching && !isLoading && <CircularProgress size={12} sx={{ ml: 1 }} />}
        </Typography>
      )}

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>
      ) : isError ? (
        <Alert severity="error">{t('loadError')}</Alert>
      ) : (
        <ResponsiveTable>
          <Paper variant="outlined">
            <TableContainer sx={{ maxHeight: 'calc(100vh - 330px)', minHeight: 160, overflow: 'auto' }}>
              <Table size="small" stickyHeader sx={{ '@media (min-width: 900px)': { tableLayout: 'fixed', width: columns.reduce((s, c) => s + widthOf(c), 0) } }}>
                <colgroup>{columns.map((c) => (<col key={c.id} style={{ width: widthOf(c) }} />))}</colgroup>
                <TableHead>
                  <TableRow>
                    {columns.map((c) => (
                      <TableCell key={c.id} align={c.align ?? 'left'} sx={{ position: 'sticky', top: 0, whiteSpace: 'nowrap', fontWeight: 700, py: 0.75, pr: 2 }}>
                        {sortFor(c) ? (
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
                  <TableRow>
                    {columns.map((c) => (
                      <TableCell key={c.id} sx={{ position: 'sticky', top: 37, bgcolor: 'background.paper', py: 0.25, px: 0.5, zIndex: 2 }}>
                        {c.filter && (
                          <DebouncedField
                            size="small"
                            variant="standard"
                            placeholder={t('universal.filter')}
                            value={filters.columns[c.filter] ?? ''}
                            onCommit={(v) => update({ columns: { ...filters.columns, [c.filter!]: v } })}
                            inputProps={{ 'aria-label': `${t('universal.filter')} ${c.label}`, style: { fontSize: 12 } }}
                            fullWidth
                          />
                        )}
                      </TableCell>
                    ))}
                  </TableRow>
                </TableHead>
                <TableBody sx={{ '@media (min-width: 900px)': { '& td': { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } } }}>
                  {data && data.rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={columns.length} align="center" sx={{ py: 5 }}>
                        <Typography color="text.secondary">{filtered ? t('universal.noMatchRows') : t('universal.noRows')}</Typography>
                      </TableCell>
                    </TableRow>
                  ) : (
                    data?.rows.map((r, i) => {
                      const last = lastReminder.get(`${r.module}:${r.id}`);
                      return (
                        <TableRow key={r.key} hover>
                          <TableCell data-label={t('universal.sno')}>{rowNo + i + 1}</TableCell>
                          <TableCell data-label={t('universal.reference')} sx={{ fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            <Link component="button" type="button" underline="hover" onClick={() => navigate(r.path)} sx={{ fontWeight: 700, textAlign: 'left' }}>{r.number}</Link>
                          </TableCell>
                          <TableCell data-label={t('universal.module')}>{moduleName(r.module)}</TableCell>
                          <TableCell data-label={t('universal.description')} title={r.description ?? ''} sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.description ?? dash}</TableCell>
                          <TableCell data-label={t('universal.vendor')} title={r.vendor ?? ''} sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.vendor ?? dash}</TableCell>
                          <TableCell data-label={t('universal.amount')} align="right" sx={{ whiteSpace: 'nowrap' }}>{r.amount == null ? dash : formatCurrency(r.amount)}</TableCell>
                          <TableCell data-label={t('universal.requestedBy')} sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.requestedBy?.name ?? dash}</TableCell>
                          <TableCell data-label={t('universal.requestedDate')} sx={{ whiteSpace: 'nowrap' }}>{date(r.requestedAt)}</TableCell>
                          <TableCell data-label={t('universal.pendingOn')} title={r.pendingOn.map((p) => p.name).join(', ')} sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>
                            {r.pendingOn.length ? r.pendingOn.map((p) => p.name).join(', ') : t('universal.unassigned')}
                          </TableCell>
                          <TableCell data-label={t('universal.pendingSince')} sx={{ whiteSpace: 'nowrap' }}>{date(r.pendingSince)}</TableCell>
                          <TableCell data-label={t('universal.pendingDays')} align="right">{r.pendingDays}</TableCell>
                          <TableCell data-label={t('universal.status')} sx={{ whiteSpace: 'nowrap' }}>{t(`universal.statusLabel.${r.status}`)}</TableCell>
                          <TableCell data-label={t('universal.action')} sx={{ whiteSpace: 'nowrap' }}>{t(`universal.actions.${r.action}`)}</TableCell>
                          <TableCell data-label={t('universal.reminder')} sx={{ whiteSpace: 'nowrap' }}>
                            <ReminderButton module={r.module} id={r.id} kind={r.pendingType === 'PAYMENT' ? 'PAYMENT' : 'APPROVAL'} />
                            {last && <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 0.5 }}>{t('universal.lastReminder', { time: when(last) })}</Typography>}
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
              labelRowsPerPage={t('universal.rowsPerPage')}
              onPageChange={(_e, p) => update({ page: p + 1 }, true)}
              onRowsPerPageChange={(e) => update({ pageSize: Number(e.target.value) })}
            />
          </Paper>
        </ResponsiveTable>
      )}
    </Box>
  );
}
