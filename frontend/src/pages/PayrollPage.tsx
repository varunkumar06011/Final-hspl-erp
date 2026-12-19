import { Fragment, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import {
  Alert, Box, Button, Card, Chip, CircularProgress, DialogActions, DialogContent, DialogTitle,
  IconButton, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { Add as AddIcon, Delete as DeleteIcon, Edit as EditIcon, ExpandLess, ExpandMore } from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { PayrollKind, PayrollStatus } from '@hospital-erp/shared';
import api, { extractErrorMessage } from '../config/api';
import ResponsiveDialog from '../components/ResponsiveDialog';
import RefreshButton from '../components/RefreshButton';
import { formatCurrency, formatDate, todayLocalDate } from '../utils/enumOptions';
import { usePayrollAccess } from '../hooks/usePayrollAccess';

/** Payroll starts from December 2026. */
const FIRST_MONTH = '2026-12';

interface Entry {
  requestId: string;
  number: string;
  date: string;
  kind: PayrollKind;
  amount: number;
  paid: number;
  manual: boolean;
  skipped: boolean;
}

interface Row {
  id: string;
  name: string;
  role: string | null;
  salary: number;
  hasPayee: boolean;
  payeeId: string | null;
  advancePaid: number;
  salaryPaid: number;
  inProcess: number;
  balance: number;
  over: number;
  status: PayrollStatus;
  entries: Entry[];
}

const currentMonth = () => {
  const month = todayLocalDate().slice(0, 7);
  return month < FIRST_MONTH ? FIRST_MONTH : month;
};

export default function PayrollPage() {
  const { t } = useTranslation('payroll');
  const qc = useQueryClient();
  const { allowed, loading } = usePayrollAccess();
  const [month, setMonth] = useState(currentMonth);
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState<{ id: string | null; name: string; role: string; salary: string } | null>(null);
  const [error, setError] = useState('');
  const navigate = useNavigate();
  const [advance, setAdvance] = useState<{ row: Row; amount: string; note: string } | null>(null);

  const { data, isLoading, isError, error: loadError } = useQuery({
    queryKey: ['/payroll', month],
    queryFn: async () => (await api.get('/payroll', { params: { month } })).data as { data: Row[] },
    enabled: allowed,
  });
  const rows = data?.data ?? [];

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['/payroll'] });
    void qc.invalidateQueries({ queryKey: ['/labour/staff'] });
    void qc.invalidateQueries({ queryKey: ['/vendors'] });
  };

  // Money is raised against the Non-vendor with the person's name.
  const addPayee = useMutation({
    mutationFn: async (name: string) => api.post('/vendors', { name, vendorType: 'NON_VENDOR' }),
    onSuccess: () => setError(''),
    onError: (e) => setError(extractErrorMessage(e)),
    onSettled: refresh,
  });

  const save = useMutation({
    mutationFn: async (f: { id: string | null; name: string; role: string; salary: number }) => {
      if (f.id) {
        await api.patch(`/labour/staff/${f.id}`, { role: f.role, baseSalary: f.salary });
        return;
      }
      const created = (await api.post('/labour/staff', { name: f.name, type: 'COMPANY', role: f.role || undefined, baseSalary: f.salary })).data as { id: string };
      const fresh = (await api.get('/payroll', { params: { month } })).data as { data: Row[] };
      if (!fresh.data.find((r) => r.id === created.id)?.hasPayee) await addPayee.mutateAsync(f.name);
    },
    onSuccess: () => setForm(null),
    onError: (e) => setError(extractErrorMessage(e)),
    onSettled: refresh,
  });

  const addAdvance = useMutation({
    mutationFn: async (v: { staffId: string; month: string; amount: number; note: string }) => api.post('/payroll/advances', v),
    onSuccess: () => setAdvance(null),
    onError: (e) => setError(extractErrorMessage(e)),
    onSettled: refresh,
  });
  const removeAdvance = useMutation({
    mutationFn: async (id: string) => api.delete(`/payroll/advances/${id}`),
    onError: (e) => setError(extractErrorMessage(e)),
    onSettled: refresh,
  });

  const setCounted = useMutation({
    mutationFn: async (v: { id: string; counted: boolean }) => api.put(`/payroll/requests/${v.id}/counted`, { counted: v.counted }),
    onError: (e) => setError(extractErrorMessage(e)),
    onSettled: refresh,
  });

  if (loading) return <CircularProgress />;
  if (!allowed) return <Navigate to="/" replace />;

  const submit = () => {
    if (!form) return;
    const salary = Number(form.salary);
    if (!form.name.trim()) return setError(t('errName'));
    if (!(salary > 0)) return setError(t('errSalary'));
    setError('');
    save.mutate({ id: form.id, name: form.name.trim(), role: form.role.trim(), salary });
  };
  const startForm = (row?: Row) => {
    setError('');
    setForm(row ? { id: row.id, name: row.name, role: row.role ?? '', salary: String(row.salary) } : { id: null, name: '', role: '', salary: '' });
  };

  /** What can still be advanced or raised: the balance less what is already on the way. */
  const left = (r: Row) => Math.max(0, r.balance - r.inProcess);
  const submitAdvance = () => {
    if (!advance) return;
    const amount = Number(advance.amount);
    if (!(amount > 0)) return setError(t('errAmount'));
    if (amount > left(advance.row)) return setError(t('errTooMuch', { amount: formatCurrency(left(advance.row)) }));
    setError('');
    addAdvance.mutate({ staffId: advance.row.id, month, amount, note: advance.note });
  };
  // The usual Create PO form with this person picked; the normal PO steps follow.
  const raisePo = (r: Row) => navigate(`/pos?payrollPayee=${r.payeeId}`);

  return (
    <Box>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', mb: 2 }}>
        <Typography variant="h5" sx={{ fontWeight: 700, flexGrow: 1 }}>{t('title')}</Typography>
        <TextField type="month" size="small" label={t('month')} value={month} InputLabelProps={{ shrink: true }}
          inputProps={{ min: FIRST_MONTH }} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        <RefreshButton onClick={refresh} />
        <Button variant="contained" startIcon={<AddIcon />} onClick={() => startForm()}>{t('addPerson')}</Button>
      </Box>
      <Alert severity="info" sx={{ mb: 2 }}>{t('howTo')}</Alert>
      {isError && <Alert severity="error" sx={{ mb: 2 }}>{extractErrorMessage(loadError)}</Alert>}
      {error && !form && !advance && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}

      <Card>
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>{t('person')}</TableCell>
                <TableCell align="right">{t('salary')}</TableCell>
                <TableCell align="right">{t('advanceTaken')}</TableCell>
                <TableCell align="right">{t('balance')}</TableCell>
                <TableCell>{t('status')}</TableCell>
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {isLoading && (
                <TableRow><TableCell colSpan={6} align="center"><CircularProgress size={24} /></TableCell></TableRow>
              )}
              {!isLoading && rows.length === 0 && (
                <TableRow><TableCell colSpan={6} align="center">{t('empty')}</TableCell></TableRow>
              )}
              {rows.map((r) => (
                <Fragment key={r.id}>
                  <TableRow hover>
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                        <IconButton size="small" aria-label={t('details')} onClick={() => setOpen(open === r.id ? null : r.id)}>
                          {open === r.id ? <ExpandLess fontSize="small" /> : <ExpandMore fontSize="small" />}
                        </IconButton>
                        <Box>
                          <Typography variant="body2" fontWeight={600}>{r.name}</Typography>
                          {r.role && <Typography variant="caption" color="text.secondary">{r.role}</Typography>}
                        </Box>
                      </Box>
                    </TableCell>
                    <TableCell align="right">{formatCurrency(r.salary)}</TableCell>
                    <TableCell align="right">{formatCurrency(r.advancePaid)}</TableCell>
                    <TableCell align="right" sx={{ fontWeight: 700 }}>{formatCurrency(r.balance)}</TableCell>
                    <TableCell>
                      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                        {r.status === 'IN_PROCESS' && <Chip size="small" color="info" label={t('inProcess')} />}
                        {r.status === 'PAID' && <Chip size="small" color="success" label={t('paid')} />}
                        {r.over > 0 && <Chip size="small" color="warning" label={t('over', { amount: formatCurrency(r.over) })} />}
                        {!r.hasPayee && (
                          <Button size="small" disabled={addPayee.isPending} onClick={() => addPayee.mutate(r.name)}>{t('addPayee')}</Button>
                        )}
                      </Box>
                    </TableCell>
                    <TableCell align="right">
                      <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', gap: 0.5 }}>
                      <Button size="small" disabled={left(r) <= 0} onClick={() => { setError(''); setAdvance({ row: r, amount: '', note: '' }); }}>{t('addAdvance')}</Button>
                      <Button size="small" variant="outlined" disabled={left(r) <= 0 || !r.payeeId} onClick={() => raisePo(r)}>{t('raisePo')}</Button>
                      <IconButton size="small" aria-label={t('edit')} onClick={() => startForm(r)}><EditIcon fontSize="small" /></IconButton>
                      </Box>
                    </TableCell>
                  </TableRow>
                  {open === r.id && (
                    <TableRow>
                      <TableCell colSpan={6} sx={{ bgcolor: 'action.hover' }}>
                        {r.entries.length === 0 && <Typography variant="body2" color="text.secondary">{t('noEntries')}</Typography>}
                        {r.entries.map((e) => (
                          <Typography key={e.requestId} variant="body2" sx={{ py: 0.25 }}>
                            {t(e.kind === 'SALARY' ? 'kindSalary' : 'kindAdvance')} · {formatDate(e.date)}{e.number ? ` · ${e.number}` : ''} · {formatCurrency(e.amount)} · {e.manual ? t('byHand') : t('paidAmount', { amount: formatCurrency(e.paid) })}
                            {e.skipped && ` · ${t('notCounted')}`}
                            {!e.manual && (
                              <Button size="small" disabled={setCounted.isPending}
                                onClick={() => (e.skipped || window.confirm(t('confirmSkip', { number: e.number }))) && setCounted.mutate({ id: e.requestId, counted: e.skipped })}>
                                {t(e.skipped ? 'countAgain' : 'dontCount')}
                              </Button>
                            )}
                            {e.manual && (
                              <IconButton size="small" aria-label={t('removeAdvance')} disabled={removeAdvance.isPending}
                                onClick={() => window.confirm(t('confirmRemove', { amount: formatCurrency(e.amount) })) && removeAdvance.mutate(e.requestId)}>
                                <DeleteIcon fontSize="inherit" />
                              </IconButton>
                            )}
                          </Typography>
                        ))}
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Card>

      <ResponsiveDialog open={!!advance} onClose={() => setAdvance(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('addAdvance')} · {advance?.row.name}</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '8px !important' }}>
          {error && <Alert severity="error">{error}</Alert>}
          <Typography variant="body2">{t('leftAmount', { amount: formatCurrency(advance ? left(advance.row) : 0) })}</Typography>
          <TextField label={t('amount')} type="number" autoFocus value={advance?.amount ?? ''} onChange={(e) => setAdvance((a) => a && { ...a, amount: e.target.value })} />
          <TextField label={t('note')} value={advance?.note ?? ''} onChange={(e) => setAdvance((a) => a && { ...a, note: e.target.value })} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAdvance(null)}>{t('cancel')}</Button>
          <Button variant="contained" onClick={submitAdvance} disabled={addAdvance.isPending}>
            {addAdvance.isPending ? <CircularProgress size={20} /> : t('save')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      <ResponsiveDialog open={!!form} onClose={() => setForm(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{form?.id ? t('editPerson') : t('addPerson')}</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '8px !important' }}>
          {error && <Alert severity="error">{error}</Alert>}
          <TextField label={t('name')} value={form?.name ?? ''} disabled={!!form?.id} autoFocus
            onChange={(e) => setForm((f) => f && { ...f, name: e.target.value })} />
          <TextField label={t('role')} value={form?.role ?? ''} onChange={(e) => setForm((f) => f && { ...f, role: e.target.value })} />
          <TextField label={t('salary')} type="number" value={form?.salary ?? ''} onChange={(e) => setForm((f) => f && { ...f, salary: e.target.value })} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setForm(null)}>{t('cancel')}</Button>
          <Button variant="contained" onClick={submit} disabled={save.isPending}>
            {save.isPending ? <CircularProgress size={20} /> : t('save')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>
    </Box>
  );
}
