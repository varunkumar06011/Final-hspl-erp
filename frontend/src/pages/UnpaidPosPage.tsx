import { useMemo } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  Chip,
  CircularProgress,
  FormControlLabel,
  InputAdornment,
  MenuItem,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { Download as DownloadIcon, Refresh as RefreshIcon, Search as SearchIcon } from '@mui/icons-material';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import api from '../config/api';
import { useUrlState } from '../hooks/useUrlState';
import { buildCsv, downloadCsv } from '../utils/csvExport';
import { enumLabel, formatCurrency, formatDate, roleLabel } from '../utils/enumOptions';

type Stage = 'PO_APPROVAL' | 'NOT_REQUESTED' | 'INVOICE_NO_REQUEST' | 'PAYMENT_APPROVAL' | 'AWAITING_PAYMENT' | 'PARTIALLY_PAID';
const STAGES: Stage[] = ['PO_APPROVAL', 'NOT_REQUESTED', 'INVOICE_NO_REQUEST', 'PAYMENT_APPROVAL', 'AWAITING_PAYMENT', 'PARTIALLY_PAID'];

interface Row {
  id: string;
  poNumber: string;
  vendor: string;
  poDate: string;
  poStatus: string;
  paymentType: string;
  amount: number;
  paid: number;
  balance: number;
  parts: { poNumber: string; status: string; amount: number }[];
  stage: Stage;
  stageSince: string;
  daysInStage: number;
  ageDays: number;
  overdue: boolean;
  waitingOnRoles: string[];
  openPaymentRequest: string | null;
  invoice: string | null;
  raisedBy: string;
}

interface Result {
  slaDays: number;
  total: number;
  overdue: number;
  totalBalance: number;
  byStage: Record<string, { count: number; balance: number }>;
  items: Row[];
}

export default function UnpaidPosPage() {
  const { t } = useTranslation('unpaid');
  const navigate = useNavigate();
  const [search, setSearch] = useUrlState<string>('search', '');
  const [stage, setStage] = useUrlState<string>('stage', '');
  const [overdueOnly, setOverdueOnly] = useUrlState<string>('overdue', '');

  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['/unpaid-pos', search, stage, overdueOnly],
    queryFn: async () => {
      const params: Record<string, string> = {};
      if (search) params.search = search;
      if (stage) params.stage = stage;
      if (overdueOnly) params.overdueOnly = 'true';
      return (await api.get('/unpaid-pos', { params })).data as Result;
    },
  });
  const rows = useMemo(() => data?.items ?? [], [data]);

  const exportCsv = () => {
    const csv = buildCsv(rows as unknown as Record<string, unknown>[], [
      { key: 'poNumber', label: t('col.po') },
      { key: 'vendor', label: t('col.vendor') },
      { key: 'poDate', label: t('col.poDate'), format: (r) => formatDate(r.poDate) },
      { key: 'ageDays', label: t('col.age') },
      { key: 'poStatus', label: t('col.poStatus'), format: (r) => enumLabel(r.poStatus) },
      { key: 'paymentType', label: t('col.paymentType'), format: (r) => enumLabel(r.paymentType) },
      { key: 'amount', label: t('col.amount') },
      { key: 'paid', label: t('col.paid') },
      { key: 'balance', label: t('col.balance') },
      { key: 'stage', label: t('col.stage'), format: (r) => t(`stage.${r.stage as string}`) },
      { key: 'stageSince', label: t('col.stageSince'), format: (r) => formatDate(r.stageSince) },
      { key: 'daysInStage', label: t('col.daysInStage') },
      { key: 'overdue', label: t('col.overdue'), format: (r) => (r.overdue ? t('yes') : t('no')) },
      { key: 'waitingOnRoles', label: t('col.waitingOn'), format: (r) => (r.waitingOnRoles as string[]).map(roleLabel).join(', ') },
      { key: 'openPaymentRequest', label: t('col.paymentRequest') },
      { key: 'invoice', label: t('col.invoice') },
      { key: 'parts', label: t('col.parts'), format: (r) => (r.parts as Row['parts']).map((p) => `${p.poNumber} (${enumLabel(p.status)})`).join('; ') },
      { key: 'raisedBy', label: t('col.raisedBy') },
    ]);
    downloadCsv(`unpaid-pos-${new Date().toISOString().slice(0, 10)}.csv`, csv);
  };

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, flexWrap: 'wrap', gap: 1 }}>
        <Typography variant="h5" fontWeight={600}>{t('title')}</Typography>
        <Box sx={{ display: 'flex', gap: 1 }}>
          <Button size="small" startIcon={<RefreshIcon />} onClick={() => refetch()} disabled={isFetching}>{t('refresh')}</Button>
          <Button size="small" variant="contained" startIcon={<DownloadIcon />} onClick={exportCsv} disabled={!rows.length}>{t('export')}</Button>
        </Box>
      </Box>

      {data && (
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', sm: 'repeat(3, 1fr)' }, gap: 1, mb: 2 }}>
          <Card sx={{ p: 1.5 }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600, textTransform: 'uppercase' }}>{t('unpaidCount')}</Typography>
            <Typography variant="h6" fontWeight={700}>{data.total}</Typography>
          </Card>
          <Card sx={{ p: 1.5 }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600, textTransform: 'uppercase' }}>{t('totalBalance')}</Typography>
            <Typography variant="h6" fontWeight={700}>{formatCurrency(data.totalBalance)}</Typography>
          </Card>
          <Card sx={{ p: 1.5 }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600, textTransform: 'uppercase' }}>{t('overdueCount', { days: data.slaDays })}</Typography>
            <Typography variant="h6" fontWeight={700} color={data.overdue ? 'error.main' : 'text.primary'}>{data.overdue}</Typography>
          </Card>
        </Box>
      )}

      <Card sx={{ p: 2, mb: 2 }}>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
          <TextField
            size="small"
            placeholder={t('search')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
            sx={{ width: { xs: '100%', sm: 260 } }}
          />
          <TextField select size="small" label={t('col.stage')} value={stage} onChange={(e) => setStage(e.target.value)} sx={{ width: 260 }}>
            <MenuItem value="">{t('allStages')}</MenuItem>
            {STAGES.map((s) => (
              <MenuItem key={s} value={s}>
                {t(`stage.${s}`)}{data?.byStage[s] ? ` (${data.byStage[s].count})` : ''}
              </MenuItem>
            ))}
          </TextField>
          <FormControlLabel
            control={<Switch checked={!!overdueOnly} onChange={(e) => setOverdueOnly(e.target.checked ? '1' : '')} />}
            label={t('overdueOnly', { days: data?.slaDays ?? 2 })}
          />
        </Box>
      </Card>

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={32} /></Box>
      ) : isError ? (
        <Alert severity="error">{t('errLoad')}</Alert>
      ) : rows.length === 0 ? (
        <Alert severity="success">{t('none')}</Alert>
      ) : (
        <TableContainer component={Card}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>{t('col.po')}</TableCell>
                <TableCell>{t('col.vendor')}</TableCell>
                <TableCell>{t('col.poDate')}</TableCell>
                <TableCell align="right">{t('col.age')}</TableCell>
                <TableCell align="right">{t('col.amount')}</TableCell>
                <TableCell align="right">{t('col.paid')}</TableCell>
                <TableCell align="right">{t('col.balance')}</TableCell>
                <TableCell>{t('col.stage')}</TableCell>
                <TableCell align="right">{t('col.daysInStage')}</TableCell>
                <TableCell>{t('col.waitingOn')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id} hover sx={{ cursor: 'pointer' }} onClick={() => navigate(`/combined-records?type=po&id=${r.id}`)}>
                  <TableCell sx={{ fontWeight: 600 }}>
                    {r.poNumber}
                    {r.parts.length > 0 && <Typography variant="caption" color="text.secondary" display="block">{r.parts.map((p) => p.poNumber).join(', ')}</Typography>}
                  </TableCell>
                  <TableCell>{r.vendor}</TableCell>
                  <TableCell>{formatDate(r.poDate)}</TableCell>
                  <TableCell align="right">{r.ageDays}</TableCell>
                  <TableCell align="right">{formatCurrency(r.amount)}</TableCell>
                  <TableCell align="right">{formatCurrency(r.paid)}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 600 }}>{formatCurrency(r.balance)}</TableCell>
                  <TableCell><Chip size="small" label={t(`stage.${r.stage}`)} color={r.overdue ? 'error' : 'default'} variant={r.overdue ? 'filled' : 'outlined'} /></TableCell>
                  <TableCell align="right" sx={{ color: r.overdue ? 'error.main' : undefined, fontWeight: r.overdue ? 700 : undefined }}>{r.daysInStage}</TableCell>
                  <TableCell>{r.waitingOnRoles.map(roleLabel).join(', ')}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </Box>
  );
}
