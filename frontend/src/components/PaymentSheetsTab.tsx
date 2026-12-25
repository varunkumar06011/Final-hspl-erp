import { useEffect, useState } from 'react';
import {
  Box,
  Typography,
  Stack,
  Button,
  Card,
  CardContent,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  DialogTitle,
  DialogContent,
  DialogActions,
  IconButton,
  Chip,
  Alert,
  CircularProgress,
  InputAdornment,
  MenuItem,
  Autocomplete,
  Divider,
  ToggleButton,
  ToggleButtonGroup,
} from '@mui/material';
import ResponsiveDialog from './ResponsiveDialog';
import RefreshButton from './RefreshButton';
import {
  Add as AddIcon,
  Search as SearchIcon,
  Check as CheckIcon,
  Delete as DeleteIcon,
  Edit as EditIcon,
  Print as PrintIcon,
  Download as DownloadIcon,
  AttachFile as AttachFileIcon,
  Receipt as ReceiptIcon,
} from '@mui/icons-material';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import MoneySummaryPanel from './MoneySummaryPanel';
import { PaymentMode, PaymentStatus, isAdminRole } from '@hospital-erp/shared';
import { formatCurrency, formatDate, STATUS_COLORS, enumLabel } from '../utils/enumOptions';
import api, { extractErrorMessage } from '../config/api';
import { patchRow, pendingProps, removeRow, useOptimistic } from '../utils/optimistic';
import { useAuthStore } from '../stores/authStore';
import { useFileViewer } from './FileViewerDialog';

import { useTranslation } from 'react-i18next';
import FilePicker from './FilePicker';
import { useCreateReview } from './CreateReview';
const PAYMENT_MODES = Object.values(PaymentMode);

interface POOption {
  id: string;
  poNumber: string;
  date: string;
  grandTotal: number;
  netPayable: number;
  advanceAmount: number | null;
  paymentType: string;
  paymentTerms: string | null;
  notes: string | null;
  status: string;
  vendor: { id: string; name: string; vendorCode: string };
}

interface POItem {
  id: string;
  materialName: string;
  quantity: string;
  unit: string | null;
  unitPrice: string;
  amount: string;
  gstRate: string;
}

interface VoucherLedgerLine {
  debit: number;
  credit: number;
  ledger: { id: string; name: string; group: string } | null;
}

interface VoucherOption {
  id: string;
  jvNumber: string;
  voucherType: string;
  date: string;
  description: string | null;
  totalDebit: number;
  totalCredit: number;
  status: string;
  chequeNumber: string | null;
  ledgerEntries: VoucherLedgerLine[];
}

interface SheetVoucher extends VoucherOption {
  chequeDate: string | null;
  ledgerEntries: (VoucherLedgerLine & { budgetHead: { id: string; particulars: string } | null })[];
  createdByUser: { id: string; name: string } | null;
}

interface PaymentSheetRow {
  id: string;
  poId: string | null;
  voucherId: string | null;
  date: string;
  amount: number;
  paymentMode: string;
  reference: string | null;
  notes: string | null;
  filePath: string | null;
  fileName: string | null;
  status: string;
  createdBy: string;
  createdAt: string;
  purchaseOrder: {
    id: string;
    poNumber: string;
    date: string;
    grandTotal: number;
    netPayable: number;
    totalAmount: number;
    gstAmount: number;
    totalDeductions: number;
    paymentType: string;
    paymentTerms: string | null;
    deliveryDate: string | null;
    notes: string | null;
    vendor: { id: string; name: string; vendorCode: string; phone: string | null; address: string | null; contactPersonName: string | null; contactPersonPhone: string | null };
    items: POItem[];
    budgetHead: { id: string; particulars: string } | null;
    createdByUser: { id: string; name: string };
  } | null;
  voucher: SheetVoucher | null;
  createdByUser: { id: string; name: string };
}

// Ledger groups that represent money accounts — not the "party" side of a voucher.
const ACCOUNT_GROUPS = new Set(['BANK', 'CASH']);

/** Display name for a voucher's party side — non-bank/cash ledger names, else the description. */
const voucherParty = (v: VoucherOption | null | undefined): string => {
  const les = v?.ledgerEntries ?? [];
  const party = les.filter((l) => !ACCOUNT_GROUPS.has(l.ledger?.group ?? '')).map((l) => l.ledger?.name).filter((n): n is string => Boolean(n));
  const names = party.length ? party : les.map((l) => l.ledger?.name).filter((n): n is string => Boolean(n));
  return names.length ? [...new Set(names)].join(', ') : (v?.description ?? '—');
};

export default function PaymentSheetsTab() {
  const { openGallery, viewer } = useFileViewer();
  const { t } = useTranslation('psheets');
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const [date, setDate] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  });
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [view, setView] = useState<'sheet' | 'money'>('sheet');

  // Add-entry dialog state
  const [addOpen, setAddOpen] = useState(false);
  const [sourceType, setSourceType] = useState<'PO' | 'VOUCHER'>('PO');
  const [poSearch, setPoSearch] = useState('');
  const [selectedPO, setSelectedPO] = useState<POOption | null>(null);
  const [voucherSearch, setVoucherSearch] = useState('');
  const [selectedVoucher, setSelectedVoucher] = useState<VoucherOption | null>(null);
  const [form, setForm] = useState({ amount: '', paymentMode: PaymentMode.BANK_TRANSFER, reference: '', notes: '', status: PaymentStatus.PENDING });
  const [file, setFile] = useState<File | null>(null);

  // Edit-entry dialog state
  const [editRow, setEditRow] = useState<PaymentSheetRow | null>(null);
  const [editForm, setEditForm] = useState({ amount: '', paymentMode: '', reference: '', notes: '', status: '', date: '' });

  // Confirm-dialog state
  const [confirmApproveId, setConfirmApproveId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const queryKey = ['/payment-sheets', date];

  const { data, isLoading } = useQuery({
    queryKey,
    queryFn: async () => {
      const res = await api.get('/payment-sheets', { params: { date } });
      return res.data as { data: PaymentSheetRow[]; totalAmount: number; payableAmount: number; grandTotal: number; narration: string };
    },
  });

  const { data: poOptions } = useQuery({
    queryKey: ['/payment-sheets/pos', poSearch],
    queryFn: async () => {
      const res = await api.get('/payment-sheets/pos', { params: { search: poSearch || undefined } });
      return res.data as { data: POOption[] };
    },
  });

  // Voucher picker — defaults to vouchers dated on the sheet's day; typing a
  // search term widens the search across all dates.
  const { data: voucherOptions } = useQuery({
    queryKey: ['/payment-sheets/vouchers', date, voucherSearch],
    queryFn: async () => {
      const res = await api.get('/payment-sheets/vouchers', {
        params: { date: voucherSearch ? undefined : date, search: voucherSearch || undefined },
      });
      return res.data as { data: VoucherOption[] };
    },
  });

  const review = useCreateReview();
  const createMutation = useMutation({
    mutationFn: async () => {
      const fd = new FormData();
      if (sourceType === 'PO') {
        if (!selectedPO) throw new Error(t('errSelectPo'));
        fd.append('poId', selectedPO.id);
      } else {
        if (!selectedVoucher) throw new Error(t('errSelectVoucher'));
        fd.append('voucherId', selectedVoucher.id);
      }
      fd.append('date', date); // land the entry on the sheet's viewed day
      fd.append('amount', form.amount);
      fd.append('paymentMode', form.paymentMode);
      if (form.reference) fd.append('reference', form.reference);
      if (form.notes) fd.append('notes', form.notes);
      fd.append('status', form.status);
      if (file) fd.append('file', file);
      const res = await api.post('/payment-sheets', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
      queryClient.invalidateQueries({ queryKey: ['/transaction-register'] });
      setAddOpen(false);
      setSelectedPO(null);
      setPoSearch('');
      setSelectedVoucher(null);
      setVoucherSearch('');
      setSourceType('PO');
      setForm({ amount: '', paymentMode: PaymentMode.BANK_TRANSFER, reference: '', notes: '', status: PaymentStatus.PENDING });
      setFile(null);
      setSuccessMsg(t('okAdded'));
    },
    onError: (err) => setError(extractErrorMessage(err)),
  });

  // Approvals and deletes show at once and are undone if the server refuses.
  const { apply, undo } = useOptimistic();
  const approveMutation = useMutation({
    mutationFn: async (id: string) => api.patch(`/payment-sheets/${id}/approve`),
    onMutate: (id) => {
      setConfirmApproveId(null);
      return apply(queryKey, patchRow(id, {}));
    },
    onSuccess: () => {
      setSuccessMsg(t('okDone'));
    },
    onError: (err, _id, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey });
      // A paid entry must leave the register's payable totals immediately
      queryClient.invalidateQueries({ queryKey: ['/transaction-register'] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => api.delete(`/payment-sheets/${id}`),
    onMutate: (id) => {
      setConfirmDeleteId(null);
      return apply(queryKey, removeRow(id));
    },
    onSuccess: () => {
      setSuccessMsg(t('okDeleted'));
    },
    onError: (err, _id, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey });
      queryClient.invalidateQueries({ queryKey: ['/transaction-register'] });
    },
  });

  const updateMutation = useMutation({
    mutationFn: async (id: string) =>
      api.patch(`/payment-sheets/${id}`, {
        amount: Number(editForm.amount),
        paymentMode: editForm.paymentMode,
        date: editForm.date || undefined,
        reference: editForm.reference || undefined,
        notes: editForm.notes || undefined,
        status: editForm.status || undefined,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
      queryClient.invalidateQueries({ queryKey: ['/transaction-register'] });
      setEditRow(null);
      setSuccessMsg(t('okUpdated'));
    },
    onError: (err) => setError(extractErrorMessage(err)),
  });

  const narrationMutation = useMutation({
    mutationFn: async (narration: string) =>
      api.put('/payment-sheets/narration', { date, narration }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
      setSuccessMsg(t('okNarration'));
    },
    onError: (err) => setError(extractErrorMessage(err)),
  });

  const openEdit = (r: PaymentSheetRow) => {
    setEditRow(r);
    setEditForm({
      amount: String(r.amount),
      paymentMode: r.paymentMode,
      reference: r.reference ?? '',
      notes: r.notes ?? '',
      status: r.status,
      date: r.date ? r.date.slice(0, 10) : '',
    });
  };

  const rows = data?.data ?? [];
  const totalAmount = data?.totalAmount ?? 0;
  const payableAmount = data?.payableAmount ?? 0;
  const grandTotal = data?.grandTotal ?? 0;

  // Day-level narration — synced from the server, edited locally, saved via PUT.
  const [narrationText, setNarrationText] = useState('');
  useEffect(() => {
    setNarrationText(data?.narration ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.narration, date]);
  const narrationDirty = narrationText !== (data?.narration ?? '');

  const handleSelectPO = (po: POOption | null) => {
    setSelectedPO(po);
    if (!po) return;
    // Auto-fill amount from PO type — advance POs default to the advance amount,
    // others to the net payable. Still editable.
    const suggested = po.paymentType === 'ADVANCE' && Number(po.advanceAmount) > 0
      ? Number(po.advanceAmount)
      : Number(po.netPayable ?? po.grandTotal);
    // Auto-fill description from the PO's payment terms / notes.
    const desc = po.paymentTerms || po.notes || '';
    setForm((f) => ({ ...f, amount: String(suggested), notes: desc }));
  };

  const handleSelectVoucher = (v: VoucherOption | null) => {
    setSelectedVoucher(v);
    if (!v) return;
    // Auto-fill amount from the voucher total; mode from the money-account
    // ledger line (CASH → cash, BANK → bank transfer); reference from cheque no.
    const accountLine = v.ledgerEntries.find((l) => ACCOUNT_GROUPS.has(l.ledger?.group ?? ''));
    const mode = accountLine?.ledger?.group === 'CASH' ? PaymentMode.CASH : PaymentMode.BANK_TRANSFER;
    setForm((f) => ({
      ...f,
      amount: String(Number(v.totalDebit) || Number(v.totalCredit)),
      paymentMode: mode,
      reference: v.chequeNumber ?? f.reference,
      notes: v.description ?? '',
    }));
  };

  const fetchPdfBlob = async (path: string): Promise<Blob> => {
    const token = localStorage.getItem('firebaseToken');
    const r = await fetch(`${api.defaults.baseURL}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return r.blob();
  };

  const openPdf = async (path: string) => {
    const blob = await fetchPdfBlob(path);
    window.open(URL.createObjectURL(blob), '_blank');
  };

  const downloadPdf = async (path: string, filename: string) => {
    const blob = await fetchPdfBlob(path);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const dayPdfPath = `/payment-sheets/pdf?date=${date}`;
  const entryPdfPath = (id: string) => `/payment-sheets/${id}/pdf`;

  const handlePrint = () => openPdf(dayPdfPath);
  const handleExportPDF = () => downloadPdf(dayPdfPath, `payment-sheet-${date}.pdf`);

  return (
    <Box>
      {viewer}
      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
      {successMsg && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setSuccessMsg('')}>{successMsg}</Alert>}
      <ToggleButtonGroup size="small" exclusive value={view} onChange={(_e, v) => v && setView(v)} sx={{ mb: 2 }} className="no-print">
        <ToggleButton value="sheet">{t('viewSheet')}</ToggleButton>
        <ToggleButton value="money">{t('viewMoney')}</ToggleButton>
      </ToggleButtonGroup>
      {view === 'money' && <MoneySummaryPanel />}
      {view === 'sheet' && (<>

      {/* Toolbar */}
      <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', alignItems: 'center', mb: 2 }} className="no-print">
        <TextField
          type="date"
          label={t('date')}
          size="small"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          InputLabelProps={{ shrink: true }}
        />
        <Box sx={{ flex: 1 }} />
        <RefreshButton onClick={() => queryClient.invalidateQueries({ queryKey })} />
        <Button variant="outlined" startIcon={<DownloadIcon />} onClick={handleExportPDF}>{t('exportPdf')}</Button>
        <Button variant="outlined" startIcon={<PrintIcon />} onClick={handlePrint}>{t('print')}</Button>
        <Button variant="contained" startIcon={<AddIcon />} onClick={() => { setAddOpen(true); setSourceType('PO'); setSelectedPO(null); setPoSearch(''); setSelectedVoucher(null); setVoucherSearch(''); }}>{t('addEntry')}</Button>
      </Box>

      {/* Day summary — visible on print */}
      <Card sx={{ mb: 2 }}>
        <CardContent>
          <Typography variant="h6">Payment Sheet — {formatDate(date)}</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            {t('intro')}
          </Typography>
          <Divider sx={{ my: 1 }} />
          <Stack direction="row" spacing={4} flexWrap="wrap">
            <Box>
              <Typography variant="caption" color="text.secondary">{t('entries')}</Typography>
              <Typography variant="h6">{rows.length}</Typography>
            </Box>
            <Box>
              <Typography variant="caption" color="text.secondary">{t('totalAmount')}</Typography>
              <Typography variant="h6">{formatCurrency(grandTotal)}</Typography>
            </Box>
            <Box>
              <Typography variant="caption" color="text.secondary">{t('totalPaidToday')}</Typography>
              <Typography variant="h6">{formatCurrency(totalAmount)}</Typography>
            </Box>
            <Box>
              <Typography variant="caption" color="text.secondary">{t('totalPayable')}</Typography>
              <Typography variant="h6">{formatCurrency(payableAmount)}</Typography>
            </Box>
          </Stack>
          <Divider sx={{ my: 1.5 }} />
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} alignItems="flex-start" className="no-print">
            <TextField
              label={t('narration')}
              placeholder={t('narrationPh')}
              size="small"
              multiline
              minRows={1}
              maxRows={4}
              fullWidth
              value={narrationText}
              onChange={(e) => setNarrationText(e.target.value)}
              inputProps={{ maxLength: 2000 }}
            />
            <Button
              variant="contained"
              size="small"
              sx={{ whiteSpace: 'nowrap', mt: { xs: 0, sm: 0.5 } }}
              disabled={!narrationDirty || narrationMutation.isPending}
              onClick={() => narrationMutation.mutate(narrationText.trim())}
            >
              {narrationMutation.isPending ? t('saving') : t('saveNarration')}
            </Button>
          </Stack>
        </CardContent>
      </Card>

      {/* Entries table */}
      <Card>
        <TableContainer sx={{ overflowX: 'auto' }}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={{ fontWeight: 600 }}>{t('poVoucher')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('vendorParticulars')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('amount')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('mode')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('reference')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('status')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{t('createdBy')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }} className="no-print">{t('actions')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {isLoading ? (
                <TableRow><TableCell colSpan={8} align="center" sx={{ py: 3 }}><CircularProgress size={24} /></TableCell></TableRow>
              ) : rows.length === 0 ? (
                <TableRow><TableCell colSpan={8} align="center" sx={{ py: 3, color: 'text.secondary' }}>No payment sheet entries for this date. Click "Add Entry" to record a payment against a purchase order or voucher.</TableCell></TableRow>
              ) : rows.map((r) => (
                <TableRow key={r.id} {...pendingProps(r)}>
                  <TableCell>
                    {r.purchaseOrder ? r.purchaseOrder.poNumber : (
                      <Stack direction="row" spacing={0.5} alignItems="center">
                        <span>{r.voucher?.jvNumber ?? '—'}</span>
                        {r.voucher && <Chip size="small" variant="outlined" label={r.voucher.voucherType} />}
                      </Stack>
                    )}
                  </TableCell>
                  <TableCell>{r.purchaseOrder ? r.purchaseOrder.vendor.name : voucherParty(r.voucher)}</TableCell>
                  <TableCell>{formatCurrency(r.amount)}</TableCell>
                  <TableCell>{enumLabel(r.paymentMode)}</TableCell>
                  <TableCell>{r.reference ?? '—'}</TableCell>
                  <TableCell><Chip size="small" color={STATUS_COLORS[r.status] ?? 'default'} label={enumLabel(r.status)} /></TableCell>
                  <TableCell>{r.createdByUser.name}</TableCell>
                  <TableCell className="no-print">
                    <Stack direction="row" spacing={0.5}>
                      {(r.createdBy === user?.id || isAdminRole(user?.role ?? '')) && (
                        <IconButton size="small" color="primary" title={t('edit')} onClick={() => openEdit(r)}>
                          <EditIcon fontSize="small" />
                        </IconButton>
                      )}
                      {r.fileName && (
                        <IconButton size="small" title={r.fileName} onClick={() => openGallery(rows.filter((x) => x.fileName).map((x) => ({ path: `/payment-sheets/${x.id}/file`, fileName: x.fileName as string })), `/payment-sheets/${r.id}/file`)}>
                          <AttachFileIcon fontSize="small" />
                        </IconButton>
                      )}
                      <IconButton size="small" title={t('downloadPdf')} onClick={() => downloadPdf(entryPdfPath(r.id), `payment-sheet-${r.purchaseOrder?.poNumber ?? r.voucher?.jvNumber ?? r.id}.pdf`)}>
                        <DownloadIcon fontSize="small" />
                      </IconButton>
                      <IconButton size="small" title={t('print')} onClick={() => openPdf(entryPdfPath(r.id))}>
                        <PrintIcon fontSize="small" />
                      </IconButton>
                      {r.status !== PaymentStatus.PAID && r.status !== 'APPROVED' && r.createdBy === user?.id && (
                        <IconButton size="small" color="success" title={t('markPaid')} onClick={() => setConfirmApproveId(r.id)}>
                          <CheckIcon fontSize="small" />
                        </IconButton>
                      )}
                      {r.status !== PaymentStatus.PAID && r.status !== 'APPROVED' && r.createdBy === user?.id && (
                        <IconButton size="small" color="error" title={t('delete')} onClick={() => setConfirmDeleteId(r.id)}>
                          <DeleteIcon fontSize="small" />
                        </IconButton>
                      )}
                    </Stack>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Card>

      {/* Add Entry dialog — pick a purchase order or a voucher as the source */}
      <ResponsiveDialog open={addOpen} onClose={() => setAddOpen(false)} maxWidth="md" fullWidth>
        <DialogTitle>{t('addTitle')}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField
              select
              label={t('entryFor')}
              size="small"
              value={sourceType}
              onChange={(e) => setSourceType(e.target.value as 'PO' | 'VOUCHER')}
              sx={{ maxWidth: 280 }}
            >
              <MenuItem value="PO">{t('purchaseOrder')}</MenuItem>
              <MenuItem value="VOUCHER">{t('voucher')}</MenuItem>
            </TextField>

            {sourceType === 'PO' ? (
            <>
            <Autocomplete
              options={poOptions?.data ?? []}
              getOptionLabel={(po) => `${po.poNumber} — ${po.vendor.name}`}
              value={selectedPO}
              onChange={(_, v) => handleSelectPO(v)}
              inputValue={poSearch}
              onInputChange={(_, v) => setPoSearch(v)}
              renderOption={(props, po) => (
                <li {...props} key={po.id}>
                  <Box sx={{ display: 'flex', justifyContent: 'space-between', width: '100%', gap: 1 }}>
                    <Typography variant="body2">{po.poNumber} — {po.vendor.name}</Typography>
                    <Chip size="small" variant="outlined" label={po.status.replace(/_/g, ' ')} />
                  </Box>
                </li>
              )}
              renderInput={(params) => (
                <TextField {...params} label={t('searchPurchaseOrder')} placeholder={t('poOrVendor')} required
                  InputProps={{ ...params.InputProps, startAdornment: (<><InputAdornment position="start"><SearchIcon /></InputAdornment>{params.InputProps.startAdornment}</>) }}
                />
              )}
              noOptionsText="No payable POs found"
            />

            {selectedPO && (
              <Card variant="outlined" sx={{ p: 2 }}>
                <Typography variant="subtitle2" gutterBottom>{t('poDetails')}</Typography>
                <Stack direction="row" spacing={3} flexWrap="wrap">
                  <Box><Typography variant="caption" color="text.secondary">{t('poNumber')}</Typography><Typography>{selectedPO.poNumber}</Typography></Box>
                  <Box><Typography variant="caption" color="text.secondary">{t('vendor')}</Typography><Typography>{selectedPO.vendor.name}</Typography></Box>
                  <Box><Typography variant="caption" color="text.secondary">{t('grandTotal')}</Typography><Typography>{formatCurrency(selectedPO.grandTotal)}</Typography></Box>
                  <Box><Typography variant="caption" color="text.secondary">{t('netPayable')}</Typography><Typography>{formatCurrency(selectedPO.netPayable)}</Typography></Box>
                  {selectedPO.paymentType === 'ADVANCE' && Number(selectedPO.advanceAmount) > 0 && (
                    <Box><Typography variant="caption" color="text.secondary">{t('advanceAmount')}</Typography><Typography>{formatCurrency(Number(selectedPO.advanceAmount))}</Typography></Box>
                  )}
                  <Box><Typography variant="caption" color="text.secondary">{t('paymentType')}</Typography><Typography>{selectedPO.paymentType}</Typography></Box>
                  <Box><Typography variant="caption" color="text.secondary">{t('poStatus')}</Typography><Typography>{selectedPO.status.replace(/_/g, ' ')}</Typography></Box>
                </Stack>
              </Card>
            )}
            </>
            ) : (
            <>
            <Autocomplete
              options={voucherOptions?.data ?? []}
              getOptionLabel={(v) => `${v.jvNumber} — ${voucherParty(v)}`}
              value={selectedVoucher}
              onChange={(_, v) => handleSelectVoucher(v)}
              inputValue={voucherSearch}
              onInputChange={(_, v) => setVoucherSearch(v)}
              renderOption={(props, v) => (
                <li {...props} key={v.id}>
                  <Box sx={{ display: 'flex', justifyContent: 'space-between', width: '100%', gap: 1 }}>
                    <Typography variant="body2">{v.jvNumber} — {voucherParty(v)}</Typography>
                    <Chip size="small" variant="outlined" label={v.voucherType.replace(/_/g, ' ')} />
                  </Box>
                </li>
              )}
              renderInput={(params) => (
                <TextField {...params} label={t('searchVoucher')} placeholder={t('voucherPh', { d: formatDate(date) })} required
                  InputProps={{ ...params.InputProps, startAdornment: (<><InputAdornment position="start"><SearchIcon /></InputAdornment>{params.InputProps.startAdornment}</>) }}
                />
              )}
              noOptionsText="No vouchers found for this date — type to search all dates"
            />

            {selectedVoucher && (
              <Card variant="outlined" sx={{ p: 2 }}>
                <Typography variant="subtitle2" gutterBottom>{t('voucherDetails')}</Typography>
                <Stack direction="row" spacing={3} flexWrap="wrap">
                  <Box><Typography variant="caption" color="text.secondary">{t('voucherNo')}</Typography><Typography>{selectedVoucher.jvNumber}</Typography></Box>
                  <Box><Typography variant="caption" color="text.secondary">{t('type')}</Typography><Typography>{selectedVoucher.voucherType.replace(/_/g, ' ')}</Typography></Box>
                  <Box><Typography variant="caption" color="text.secondary">{t('date')}</Typography><Typography>{formatDate(selectedVoucher.date)}</Typography></Box>
                  <Box><Typography variant="caption" color="text.secondary">{t('particulars')}</Typography><Typography>{voucherParty(selectedVoucher)}</Typography></Box>
                  <Box><Typography variant="caption" color="text.secondary">{t('amount')}</Typography><Typography>{formatCurrency(Number(selectedVoucher.totalDebit) || Number(selectedVoucher.totalCredit))}</Typography></Box>
                  <Box><Typography variant="caption" color="text.secondary">{t('status')}</Typography><Typography>{selectedVoucher.status.replace(/_/g, ' ')}</Typography></Box>
                </Stack>
              </Card>
            )}
            </>
            )}

            <TextField label={t('amount')} type="number" size="small" required value={form.amount}
              onChange={(e) => setForm({ ...form, amount: e.target.value })} />

            <TextField select label={t('paymentMode')} size="small" value={form.paymentMode}
              onChange={(e) => setForm({ ...form, paymentMode: e.target.value as PaymentMode })}>
              {PAYMENT_MODES.map((m) => <MenuItem key={m} value={m}>{enumLabel(m)}</MenuItem>)}
            </TextField>

            <TextField select label={t('status')} size="small" value={form.status}
              onChange={(e) => setForm({ ...form, status: e.target.value as PaymentStatus })}>
              <MenuItem value={PaymentStatus.PENDING}>{t('pending')}</MenuItem>
              <MenuItem value={PaymentStatus.PAID}>{t('paid')}</MenuItem>
              <MenuItem value={PaymentStatus.ADVANCE_PAID}>{t('advancePaid')}</MenuItem>
            </TextField>

            <TextField label={t('refPh')} size="small" value={form.reference}
              onChange={(e) => setForm({ ...form, reference: e.target.value })} />

            <TextField label={t('notes')} size="small" multiline rows={2} value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })} />

            <FilePicker file={file} onChange={setFile} label={t('attach')} startIcon={<AttachFileIcon />} />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAddOpen(false)}>{t('cancel')}</Button>
          <Button variant="contained" startIcon={<ReceiptIcon />} disabled={!(sourceType === 'PO' ? selectedPO : selectedVoucher) || !form.amount || createMutation.isPending}
            onClick={() => review(() => createMutation.mutate())}>
            {createMutation.isPending ? <CircularProgress size={20} /> : t('saveEntry')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* Edit Entry dialog */}
      <ResponsiveDialog open={!!editRow} onClose={() => setEditRow(null)} maxWidth="sm" fullWidth>
        <DialogTitle>{t('editTitle')}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {editRow && (
              <Card variant="outlined" sx={{ p: 2 }}>
                <Typography variant="subtitle2" gutterBottom>
                  {editRow.purchaseOrder
                    ? t('poLine', { n: editRow.purchaseOrder.poNumber, v: editRow.purchaseOrder.vendor.name })
                    : t('voucherLine', { n: editRow.voucher?.jvNumber ?? '—', p: voucherParty(editRow.voucher) })}
                </Typography>
              </Card>
            )}
            <TextField label={t('date')} type="date" size="small" value={editForm.date}
              onChange={(e) => setEditForm({ ...editForm, date: e.target.value })}
              InputLabelProps={{ shrink: true }} />
            <TextField label={t('amount')} type="number" size="small" required value={editForm.amount}
              onChange={(e) => setEditForm({ ...editForm, amount: e.target.value })} />
            <TextField select label={t('paymentMode')} size="small" value={editForm.paymentMode}
              onChange={(e) => setEditForm({ ...editForm, paymentMode: e.target.value })}>
              {PAYMENT_MODES.map((m) => <MenuItem key={m} value={m}>{enumLabel(m)}</MenuItem>)}
            </TextField>
            <TextField select label={t('status')} size="small" value={editForm.status}
              onChange={(e) => setEditForm({ ...editForm, status: e.target.value })}>
              <MenuItem value={PaymentStatus.PENDING}>{t('pending')}</MenuItem>
              <MenuItem value={PaymentStatus.PAID}>{t('paid')}</MenuItem>
              <MenuItem value={PaymentStatus.ADVANCE_PAID}>{t('advancePaid')}</MenuItem>
            </TextField>
            <TextField label={t('refPh')} size="small" value={editForm.reference}
              onChange={(e) => setEditForm({ ...editForm, reference: e.target.value })} />
            <TextField label={t('notes')} size="small" multiline rows={2} value={editForm.notes}
              onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })} />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEditRow(null)}>{t('cancel')}</Button>
          <Button variant="contained" disabled={!editForm.amount || updateMutation.isPending}
            onClick={() => editRow && updateMutation.mutate(editRow.id)}>
            {updateMutation.isPending ? <CircularProgress size={20} /> : t('saveChanges')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* Confirm: mark paid */}
      <ResponsiveDialog open={!!confirmApproveId} onClose={() => setConfirmApproveId(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('markPaidQ')}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary">
            {t('markPaidNote')}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmApproveId(null)}>{t('cancel')}</Button>
          <Button variant="contained" color="success" disabled={approveMutation.isPending}
            onClick={() => confirmApproveId && approveMutation.mutate(confirmApproveId)}>
            {approveMutation.isPending ? <CircularProgress size={20} /> : t('markPaidBtn')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* Confirm: delete */}
      <ResponsiveDialog open={!!confirmDeleteId} onClose={() => setConfirmDeleteId(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('deleteQ')}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary">
            {t('deleteNote')}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmDeleteId(null)}>{t('cancel')}</Button>
          <Button variant="contained" color="error" disabled={deleteMutation.isPending}
            onClick={() => confirmDeleteId && deleteMutation.mutate(confirmDeleteId)}>
            {deleteMutation.isPending ? <CircularProgress size={20} /> : 'Delete'}
          </Button>
        </DialogActions>
      </ResponsiveDialog>
      </>)}
    </Box>
  );
}
