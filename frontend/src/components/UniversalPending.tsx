import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  Box,
  Chip,
  CircularProgress,
  InputAdornment,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { Search as SearchIcon } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import api from '../config/api';
import ResponsiveTable from './ResponsiveTable';
import ReminderButton from './ReminderButton';
import { useUrlState } from '../hooks/useUrlState';
import { enumLabel, formatCurrency } from '../utils/enumOptions';

interface PendingEntry {
  module: string;
  id: string;
  number: string;
  description: string | null;
  vendor: string | null;
  amount: number | null;
  status: string;
  action: string;
  path: string;
}

interface Data {
  approvals: PendingEntry[];
  payments: PendingEntry[];
}

type View = 'approvals' | 'payments';
const VIEWS: View[] = ['approvals', 'payments'];
const COLUMNS = ['reference', 'module', 'description', 'vendor', 'amount', 'status', 'action'] as const;

/** The "Universal Pending" tab of My Work: a row opens the record where the action is done. */
export default function UniversalPending() {
  const { t } = useTranslation('mywork');
  const navigate = useNavigate();
  const [view, setView] = useUrlState<string>('view', 'approvals');
  const [q, setQ] = useUrlState<string>('uq', '');
  const active: View = view === 'payments' ? 'payments' : 'approvals';

  const { data, isLoading, isError } = useQuery<Data>({
    queryKey: ['/my-work/universal-pending'],
    queryFn: async () => (await api.get('/my-work/universal-pending')).data,
    refetchInterval: 60000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const all = data?.[active] ?? [];
    if (!needle) return all;
    return all.filter((r) => [r.number, r.vendor, r.description].some((v) => (v ?? '').toLowerCase().includes(needle)));
  }, [data, active, q]);

  const status = (value: string) => (value === 'UNPAID' ? t('universal.unpaid') : enumLabel(value));

  return (
    <Box>
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: 1.5 }}>
        {VIEWS.map((v) => (
          <Chip
            key={v}
            label={`${t(`universal.${v}`)}${data ? ` (${data[v].length})` : ''}`}
            color={active === v ? 'primary' : 'default'}
            onClick={() => setView(v)}
          />
        ))}
        <TextField
          size="small"
          placeholder={t('universal.search')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
          sx={{ minWidth: 200, flex: 1 }}
        />
      </Box>

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>
      ) : isError ? (
        <Alert severity="error">{t('loadError')}</Alert>
      ) : rows.length === 0 ? (
        <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
          <Typography color="text.secondary">
            {(data?.[active] ?? []).length > 0
              ? t('noMatch')
              : t(active === 'approvals' ? 'universal.emptyApprovals' : 'universal.emptyPayments')}
          </Typography>
        </Paper>
      ) : (
        <ResponsiveTable>
          <TableContainer component={Paper} variant="outlined">
            <Table size="small">
              <TableHead>
                <TableRow>
                  {COLUMNS.map((c) => (
                    <TableCell key={c} align={c === 'amount' ? 'right' : 'left'}>{t(`universal.${c}`)}</TableCell>
                  ))}
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map((r) => (
                  <TableRow
                    key={`${r.module}-${r.id}`}
                    hover
                    tabIndex={0}
                    sx={{ cursor: 'pointer' }}
                    onClick={() => navigate(r.path)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') navigate(r.path);
                    }}
                  >
                    <TableCell data-label={t('universal.reference')} sx={{ fontWeight: 700 }}>{r.number}</TableCell>
                    <TableCell data-label={t('universal.module')}>{t(`universal.modules.${r.module}`)}</TableCell>
                    <TableCell data-label={t('universal.description')} sx={{ maxWidth: 220 }}>{r.description ?? '—'}</TableCell>
                    <TableCell data-label={t('universal.vendor')}>{r.vendor ?? '—'}</TableCell>
                    <TableCell data-label={t('universal.amount')} align="right" sx={{ whiteSpace: 'nowrap' }}>
                      {r.amount == null ? '—' : formatCurrency(r.amount)}
                    </TableCell>
                    <TableCell data-label={t('universal.status')}>{status(r.status)}</TableCell>
                    <TableCell data-label={t('universal.action')} sx={{ whiteSpace: 'nowrap' }}>
                      {t(`universal.actions.${r.action}`)}
                      <ReminderButton module={r.module} id={r.id} kind={active === 'payments' ? 'PAYMENT' : 'APPROVAL'} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </ResponsiveTable>
      )}
    </Box>
  );
}
