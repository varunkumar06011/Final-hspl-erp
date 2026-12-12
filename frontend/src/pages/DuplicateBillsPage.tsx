import { useState } from 'react';
import { Alert, Box, Button, Card, Chip, CircularProgress, DialogActions, DialogContent, DialogTitle, Link, Tab, Tabs, TextField, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import type { ExistingBill } from '../config/duplicates';
import ResponsiveDialog from '../components/ResponsiveDialog';
import RefreshButton from '../components/RefreshButton';
import { enumLabel, formatCurrency, formatDate } from '../utils/enumOptions';

type Status = 'REVIEW' | 'CONFIRMED' | 'RELEASED';
interface Row {
  id: string;
  status: Status;
  reason: string | null;
  bill: ExistingBill & { sourceType: string };
  match: (ExistingBill & { sourceType: string }) | null;
  createdBy: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  justification: string | null;
}
interface List { data: Row[]; summary: Partial<Record<Status, { count: number; amount: number }>>; paidExposure?: number }
interface Attempt {
  id: string; createdAt: string; userName?: string; module: string; action: string; vendorName: string | null;
  billReference: string | null; amount: number | null; matchReference: string | null; reason: string; repeated: boolean;
}
type Decision = { row: Row; action: 'release' | 'confirm' | 'correct' };

function Side({ title, bill }: { title: string; bill: Row['bill'] | null }) {
  const { t } = useTranslation('dupbills');
  return (
    <Box sx={{ flex: 1, minWidth: 220 }}>
      <Typography variant="caption" color="text.secondary">{title}</Typography>
      {!bill ? (
        <Typography variant="body2">—</Typography>
      ) : (
        <>
          <Typography variant="body2" sx={{ fontWeight: 700 }}>
            {bill.url ? <Link component={RouterLink} to={bill.url} underline="hover">{bill.reference}</Link> : bill.reference}
            {' · '}{t(`source.${bill.sourceType}`)}
          </Typography>
          <Typography variant="body2">{bill.vendorName || '—'} · {bill.billNumber || t('noNumber')}</Typography>
          <Typography variant="body2">{formatDate(bill.billDate)} · {formatCurrency(bill.amount)}</Typography>
          <Typography variant="caption" color="text.secondary" display="block">
            {t('paymentStatus')}: {bill.paymentStatus ? enumLabel(bill.paymentStatus) : '—'}
            {bill.paidAmount > 0 ? ` (${formatCurrency(bill.paidAmount)})` : ''}
            {bill.vouchers.length ? ` · ${bill.vouchers.join(', ')}` : ''}
          </Typography>
        </>
      )}
    </Box>
  );
}

/** Finance review of duplicate bills: release a real bill, confirm a copy, or correct a typo. */
export default function DuplicateBillsPage() {
  const { t } = useTranslation('dupbills');
  const qc = useQueryClient();
  const [tab, setTab] = useState<Status | 'ATTEMPTS'>('REVIEW');
  const [decision, setDecision] = useState<Decision | null>(null);
  const [justification, setJustification] = useState('');
  const [billNumber, setBillNumber] = useState('');
  const [billDate, setBillDate] = useState('');
  const [error, setError] = useState('');
  const [scanned, setScanned] = useState('');

  const list = useQuery({
    queryKey: ['/duplicate-bills', tab],
    enabled: tab !== 'ATTEMPTS',
    queryFn: async (): Promise<List> => (await api.get('/duplicate-bills', { params: { status: tab } })).data,
  });
  const attempts = useQuery({
    queryKey: ['/duplicate-bills/attempts'],
    enabled: tab === 'ATTEMPTS',
    queryFn: async (): Promise<Attempt[]> => (await api.get('/duplicate-bills/attempts')).data.data,
  });
  const refresh = () => qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('/duplicate-bills') });

  const decide = useMutation({
    mutationFn: async ({ row, action }: Decision) =>
      api.post(`/duplicate-bills/${row.id}/${action}`, action === 'correct' ? { billNumber, billDate: billDate || undefined, justification } : { justification }),
    onSuccess: () => { setDecision(null); refresh(); },
    onError: (e: unknown) => setError(extractErrorMessage(e)),
  });
  const scan = useMutation({
    mutationFn: async () => (await api.post('/duplicate-bills/scan', {}, { timeout: 300_000 })).data as { added: number; found: Record<string, number> },
    onSuccess: (r) => {
      setScanned(t('scanResult', { added: r.added, review: r.found.REVIEW ?? 0, confirmed: r.found.CONFIRMED ?? 0 }));
      refresh();
    },
    onError: (e: unknown) => setScanned(extractErrorMessage(e)),
  });

  const open = (row: Row, action: Decision['action']) => {
    setDecision({ row, action });
    setJustification('');
    setBillNumber(row.bill.billNumber ?? '');
    setBillDate('');
    setError('');
  };
  const summary = list.data?.summary ?? {};
  const loading = tab === 'ATTEMPTS' ? attempts.isLoading : list.isLoading;
  const failed = tab === 'ATTEMPTS' ? attempts.error : list.error;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
        <Typography variant="h5" sx={{ fontWeight: 700, flex: 1 }}>{t('title')}</Typography>
        <Button variant="outlined" size="small" onClick={() => scan.mutate()} disabled={scan.isPending}>
          {scan.isPending ? <CircularProgress size={18} /> : t('scan')}
        </Button>
        <RefreshButton onClick={refresh} />
      </Box>
      <Typography variant="body2" color="text.secondary">{t('intro')}</Typography>
      {scanned && <Alert severity="info" onClose={() => setScanned('')}>{scanned}</Alert>}

      <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, 1fr)' } }}>
        {(['CONFIRMED', 'REVIEW', 'RELEASED'] as const).map((s) => (
          <Card key={s} sx={{ p: 1.5 }}>
            <Typography variant="caption" color="text.secondary">{t(`tab.${s}`)}</Typography>
            <Typography variant="h6">{summary[s]?.count ?? 0}</Typography>
            <Typography variant="caption">{t('exposure')}: {formatCurrency(summary[s]?.amount ?? 0)}</Typography>
          </Card>
        ))}
      </Box>

      <Tabs value={tab} onChange={(_e, v) => setTab(v)} variant="scrollable" allowScrollButtonsMobile>
        {(['REVIEW', 'CONFIRMED', 'RELEASED', 'ATTEMPTS'] as const).map((s) => <Tab key={s} value={s} label={t(`tab.${s}`)} />)}
      </Tabs>

      {failed ? <Alert severity="error">{extractErrorMessage(failed)}</Alert> : loading ? <CircularProgress /> : null}
      {tab === 'CONFIRMED' && !!list.data?.paidExposure && (
        <Alert severity="error">{t('paidExposure', { amount: formatCurrency(list.data.paidExposure) })}</Alert>
      )}

      {tab !== 'ATTEMPTS' && !loading && !failed && (list.data?.data.length ? list.data.data.map((row) => (
        <Card key={row.id} sx={{ p: 2, display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
            <Chip size="small" color={row.status === 'CONFIRMED' ? 'error' : row.status === 'REVIEW' ? 'warning' : 'success'} label={t(`tab.${row.status}`)} />
            <Typography variant="body2" sx={{ fontWeight: 600 }}>{row.reason}</Typography>
          </Box>
          <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
            <Side title={t('thisBill')} bill={row.bill} />
            <Side title={t('matches')} bill={row.match} />
          </Box>
          {row.createdBy && <Typography variant="caption" color="text.secondary">{t('enteredBy', { name: row.createdBy })}</Typography>}
          {row.reviewedBy && (
            <Typography variant="caption">
              {t('reviewedBy', { name: row.reviewedBy, date: row.reviewedAt ? formatDate(row.reviewedAt) : '' })}: {row.justification}
            </Typography>
          )}
          {row.status === 'CONFIRMED' && <Typography variant="caption" color="error">{t('resolveHint')}</Typography>}
          {row.status !== 'RELEASED' && (
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
              {row.status === 'REVIEW' && <Button size="small" variant="contained" onClick={() => open(row, 'release')}>{t('release')}</Button>}
              {row.status === 'REVIEW' && <Button size="small" color="error" variant="outlined" onClick={() => open(row, 'confirm')}>{t('confirmDuplicate')}</Button>}
              <Button size="small" onClick={() => open(row, 'correct')}>{t('correct')}</Button>
            </Box>
          )}
        </Card>
      )) : <Alert severity="success">{t('empty')}</Alert>)}

      {tab === 'ATTEMPTS' && !loading && !failed && (attempts.data?.length ? attempts.data.map((a) => (
        <Card key={a.id} sx={{ p: 1.5 }}>
          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
            <Chip size="small" label={t(`action.${a.action}`)} color={a.action === 'HELD_FOR_REVIEW' ? 'warning' : 'error'} variant="outlined" />
            <Typography variant="body2" sx={{ fontWeight: 600 }}>{a.userName ?? '—'} · {a.module}</Typography>
            <Typography variant="caption" color="text.secondary">{formatDate(a.createdAt)} {new Date(a.createdAt).toLocaleTimeString()}</Typography>
            {a.repeated && <Chip size="small" color="warning" label={t('repeated')} />}
          </Box>
          <Typography variant="body2">
            {a.vendorName || '—'} · {a.billReference || '—'}{a.amount != null ? ` · ${formatCurrency(a.amount)}` : ''}
            {a.matchReference ? ` → ${a.matchReference}` : ''}
          </Typography>
          <Typography variant="caption" color="text.secondary">{a.reason}</Typography>
        </Card>
      )) : <Alert severity="success">{t('noAttempts')}</Alert>)}

      <ResponsiveDialog open={!!decision} onClose={() => setDecision(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{decision ? t(`dialog.${decision.action}`, { ref: decision.row.bill.reference }) : ''}</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '12px !important' }}>
          {error && <Alert severity="error">{error}</Alert>}
          {decision?.action === 'correct' && (
            <>
              <TextField size="small" label={t('billNumber')} value={billNumber} onChange={(e) => setBillNumber(e.target.value)} required />
              <TextField size="small" type="date" label={t('billDate')} value={billDate} onChange={(e) => setBillDate(e.target.value)} InputLabelProps={{ shrink: true }} />
            </>
          )}
          <TextField
            label={t('justification')} value={justification} onChange={(e) => setJustification(e.target.value)}
            multiline minRows={3} required helperText={t('justificationHelp')}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDecision(null)}>{t('close')}</Button>
          <Button
            variant="contained"
            disabled={decide.isPending || justification.trim().length < 10 || (decision?.action === 'correct' && !billNumber.trim())}
            onClick={() => decision && decide.mutate(decision)}
          >
            {decide.isPending ? <CircularProgress size={20} /> : t('save')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>
    </Box>
  );
}
