import { billableQuantity } from '@hospital-erp/shared';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Card,
  Checkbox,
  Chip,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  MenuItem,
  Paper,
  Tab,
  Tabs,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import {
  Add as AddIcon,
  Delete as DeleteIcon,
  Edit as EditIcon,
  Search as SearchIcon,
  ReceiptLong as BillIcon,
  Visibility as ViewIcon,
  AccountTree as CombinedIcon,
  PlaylistAddCheck as SelectTodayIcon,
  Close as CloseIcon,
  Image as ImageFileIcon,
  PictureAsPdf as PdfFileIcon,
} from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { POPaymentType, SITE_BILL_LIMIT, isAdminRole, canOverrideApprovals, SiteBillPaymentMode, CatalogItemKind } from '@hospital-erp/shared';
import { DuplicateBillAlert, useDuplicateCheck } from '../components/DuplicateBill';
import api, { extractErrorMessage } from '../config/api';
import { useUrlFilters } from '../hooks/useUrlFilters';
import ResponsiveDialog from '../components/ResponsiveDialog';
import ExpandableText from '../components/ExpandableText';
import CameraCapture from '../components/CameraCapture';
import UploadSourceButton from '../components/UploadSourceButton';
import { ProofNumberField, proofHeaders } from '../components/ProofNumber';
import ItemsGist from '../components/ItemsGist';
import RefreshButton from '../components/RefreshButton';
import MaterialAutocomplete, { findCatalogMaterial, useMaterialCatalog } from '../components/MaterialAutocomplete';
import SpecAutocomplete from '../components/SpecAutocomplete';
import PriceFlag, { usePriceCheck } from '../components/PriceFlag';
import { useFileViewer } from '../components/FileViewerDialog';
import { useToast } from '../components/ToastProvider';
import { useAuthStore } from '../stores/authStore';
import { useEditLock } from '../hooks/useEditLock';
import { QTY_UNIT_OPTIONS, enumLabel, formatCurrency, formatDate, unitLabel } from '../utils/enumOptions';
import { useCreateReview } from '../components/CreateReview';

interface SiteBillRow {
  id: string;
  mprNumber: string;
  status?: string;
  billDate: string;
  shopName: string | null;
  paymentMode: string | null;
  description: string | null;
  total: number;
  items: { materialName: string; itemId?: string | null; specification?: string | null; quantity: number; unit: string | null; rate: number; amount: number }[];
  paidBy: { id: string; name: string } | null;
  voucherNumber: string | null;
  fileName: string | null;
  hasFile: boolean;
  /** Bill files after the first one. */
  extraFiles: { id: string; fileName: string }[];
  budgetHead: { id: string; particulars: string } | null;
  po: { id: string; poNumber: string; status: string } | null;
  previousPo: { id: string; poNumber: string; status: string } | null;
}

interface ListResponse {
  data: SiteBillRow[];
  summary: { count: number; openCount: number; openTotal: number; limit: number };
}

type Filter = 'open' | 'in_po' | 'all';

interface BudgetHeadOption {
  id: string;
  particulars: string;
}

/** Budget heads for the pickers (empty when the user cannot view finance). */
function useBudgetHeads(enabled: boolean): BudgetHeadOption[] {
  const { data } = useQuery({
    queryKey: ['/budget-heads', 'all'],
    queryFn: async () => (await api.get('/budget-heads', { params: { page: 1, pageSize: 100 } })).data,
    enabled,
    retry: false,
  });
  return data?.data ?? [];
}

/** Most files that can be attached to one bill (the server enforces the same). */
const MAX_BILL_FILES = 10;

const todayIso = () => new Date().toISOString().slice(0, 10);
const sameDay = (a: string, b: string) => a.slice(0, 10) === b.slice(0, 10);

/**
 * Site bills: small purchases (up to ₹5,000) paid at site with a proper bill.
 * No approval per bill — add the bills, tick several (e.g. today's) and raise one
 * PO for all of them; that PO goes for approval like any other.
 */
export default function SiteBillsPage() {
  const { t } = useTranslation('sitebills');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { openGallery, viewer } = useFileViewer();
  const budgetHeads = useBudgetHeads(true);
  const editLocked = useEditLock();
  const [filter, setFilter] = useState<Filter>('open');
  const [search, setSearch] = useState('');
  useUrlFilters({ search: setSearch });
  const [paymentMode, setPaymentMode] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [addOpen, setAddOpen] = useState(false);
  const [poOpen, setPoOpen] = useState(false);
  const [deleteRow, setDeleteRow] = useState<SiteBillRow | null>(null);
  const [editRow, setEditRow] = useState<SiteBillRow | null>(null);

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['/site-bills', filter, search, paymentMode],
    queryFn: async () =>
      (await api.get('/site-bills', { params: { filter, search: search || undefined, paymentMode: paymentMode || undefined } })).data as ListResponse,
  });
  const rows = useMemo(() => data?.data ?? [], [data]);
  /** Every file of one bill, to walk through in the viewer. */
  const billFiles = (row: (typeof rows)[number]) => [
    ...(row.hasFile ? [{ path: `/material-purchase-requests/${row.id}/receipt`, fileName: row.fileName ?? 'bill' }] : []),
    ...row.extraFiles.map((f) => ({ path: `/attachments/${f.id}/file`, fileName: f.fileName })),
  ];
  const openRows = rows.filter((r) => !r.po);
  const selectedRows = rows.filter((r) => selected.has(r.id));
  const selectedTotal = selectedRows.reduce((s, r) => s + r.total, 0);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const selectToday = () => setSelected(new Set(openRows.filter((r) => sameDay(r.billDate, todayIso())).map((r) => r.id)));

  const setHead = useMutation({
    mutationFn: async ({ id, budgetHeadId }: { id: string; budgetHeadId: string | null }) => api.post(`/site-bills/${id}/budget-head`, { budgetHeadId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['/site-bills'] }),
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => api.delete(`/site-bills/${id}`),
    onSuccess: () => {
      setDeleteRow(null);
      queryClient.invalidateQueries({ queryKey: ['/site-bills'] });
      toast.success(t('deleted'));
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  return (
    <Box sx={{ pb: selected.size > 0 ? 10 : 2 }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 2, flexWrap: 'wrap', mb: 2 }}>
        <Box>
          <Typography variant="h5" fontWeight={700}>{t('title')}</Typography>
          <Typography variant="body2" color="text.secondary">{t('subtitle', { limit: formatCurrency(SITE_BILL_LIMIT) })}</Typography>
        </Box>
        <Box sx={{ display: 'flex', gap: 1 }}>
          <RefreshButton onClick={() => refetch()} />
          <Button variant="contained" startIcon={<AddIcon />} onClick={() => setAddOpen(true)}>{t('addBill')}</Button>
        </Box>
      </Box>

      {data && (
        <Alert severity="info" icon={<BillIcon />} sx={{ mb: 2 }}>
          {t('openSummary', { count: data.summary.openCount, total: formatCurrency(data.summary.openTotal) })}
        </Alert>
      )}

      <Card sx={{ p: 1.5, mb: 2 }}>
        <Tabs value={filter} onChange={(_e, v) => { setFilter(v); setSelected(new Set()); }} variant="scrollable" sx={{ mb: 1 }}>
          <Tab value="open" label={t('tabOpen')} />
          <Tab value="in_po" label={t('tabInPo')} />
          <Tab value="all" label={t('tabAll')} />
        </Tabs>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          <TextField
            size="small"
            placeholder={t('searchPlaceholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            sx={{ flex: 1, minWidth: 200 }}
            InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
          />
          <TextField select size="small" label={t('paymentMode')} value={paymentMode} onChange={(e) => setPaymentMode(e.target.value)} sx={{ minWidth: 160 }}>
            <MenuItem value="">{t('allModes')}</MenuItem>
            {Object.values(SiteBillPaymentMode).map((m) => <MenuItem key={m} value={m}>{enumLabel(m)}</MenuItem>)}
          </TextField>
          {filter !== 'in_po' && openRows.length > 0 && (
            <Button size="small" startIcon={<SelectTodayIcon />} onClick={selectToday}>{t('selectToday')}</Button>
          )}
        </Box>
      </Card>

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress /></Box>
      ) : rows.length === 0 ? (
        <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
          <BillIcon color="disabled" sx={{ fontSize: 48 }} />
          <Typography color="text.secondary" sx={{ mt: 1 }}>{filter === 'open' ? t('noneOpen') : t('none')}</Typography>
        </Paper>
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {rows.map((row) => {
            const awaitingApproval = row.status === 'SUBMITTED' || row.status === 'REJECTED';
            const selectable = !row.po && !awaitingApproval;
            return (
              <Card
                key={row.id}
                variant="outlined"
                sx={{ p: 1.25, borderColor: selected.has(row.id) ? 'primary.main' : 'divider', bgcolor: selected.has(row.id) ? 'action.selected' : 'background.paper' }}
              >
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
                  {selectable && <Checkbox checked={selected.has(row.id)} onChange={() => toggle(row.id)} sx={{ p: 0.5 }} inputProps={{ 'aria-label': t('select') }} />}
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
                      <Typography fontWeight={700}>{row.shopName || '—'}</Typography>
                      <Typography variant="body2" color="text.secondary">{row.mprNumber} · {formatDate(row.billDate)}</Typography>
                      {awaitingApproval && <Chip size="small" color={row.status === 'REJECTED' ? 'error' : 'warning'} label={row.status === 'REJECTED' ? t('rejectedBill') : t('waitingApproval')} />}
                      {row.paymentMode && <Chip size="small" label={enumLabel(row.paymentMode)} variant="outlined" />}
                      {row.voucherNumber && <Chip size="small" label={t('voucherChip', { n: row.voucherNumber })} variant="outlined" sx={{ maxWidth: 220 }} />}
                      {row.po ? (
                        <Chip size="small" color="success" icon={<CombinedIcon />} label={t('inPo', { po: row.po.poNumber, status: enumLabel(row.po.status) })} onClick={() => navigate(`/combined-records?type=po&id=${row.po!.id}`)} />
                      ) : (
                        <Chip size="small" color="warning" label={t('notInPo')} />
                      )}
                      {!row.hasFile && <Chip size="small" variant="outlined" color="warning" label={t('noBill')} />}
                      {row.previousPo && <Chip size="small" variant="outlined" label={t('previousPo', { po: row.previousPo.poNumber, status: enumLabel(row.previousPo.status) })} />}
                      <Box sx={{ flex: 1 }} />
                      <Typography fontWeight={700}>{formatCurrency(row.total)}</Typography>
                    </Box>
                    <ExpandableText text={row.description} />
                    <ItemsGist items={row.items.map((i) => ({ ...i, unitPrice: i.rate }))} max={6} />
                    <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap', mt: 0.5 }}>
                      {row.paidBy && <Typography variant="caption" color="text.secondary">{t('paidBy', { name: row.paidBy.name })}</Typography>}
                      <Box sx={{ flex: 1 }} />
                      {!row.po && !editLocked && budgetHeads.length > 0 ? (
                        <TextField
                          select
                          size="small"
                          variant="standard"
                          value={row.budgetHead?.id ?? ''}
                          onChange={(e) => setHead.mutate({ id: row.id, budgetHeadId: e.target.value || null })}
                          SelectProps={{ displayEmpty: true, renderValue: (v) => (v ? budgetHeads.find((h) => h.id === v)?.particulars ?? '' : t('budgetHeadNotAssigned')) }}
                          sx={{ minWidth: 150, maxWidth: 240 }}
                        >
                          <MenuItem value="">{t('noBudgetHead')}</MenuItem>
                          {budgetHeads.map((h) => <MenuItem key={h.id} value={h.id}>{h.particulars}</MenuItem>)}
                        </TextField>
                      ) : (
                        <Typography variant="caption" color={row.budgetHead ? 'text.secondary' : 'warning.main'}>{row.budgetHead?.particulars ?? t('budgetHeadNotAssigned')}</Typography>
                      )}
                      {row.hasFile && (
                        <Button size="small" startIcon={<ViewIcon />} onClick={() => openGallery(billFiles(row), `/material-purchase-requests/${row.id}/receipt`)}>
                          {row.extraFiles.length ? t('billFileN', { n: 1 }) : t('viewBill')}
                        </Button>
                      )}
                      {row.extraFiles.map((f, i) => (
                        <Button key={f.id} size="small" startIcon={<ViewIcon />} onClick={() => openGallery(billFiles(row), `/attachments/${f.id}/file`)}>{t('billFileN', { n: i + 2 })}</Button>
                      ))}
                      {!row.po && (
                        <span data-edit-keep="" style={{ display: 'contents' }}>
                          <IconButton size="small" onClick={() => setEditRow(row)} aria-label={t('edit')}><EditIcon fontSize="small" /></IconButton>
                        </span>
                      )}
                      {!row.po && (
                        <IconButton size="small" color="error" onClick={() => setDeleteRow(row)} aria-label={t('delete')}><DeleteIcon fontSize="small" /></IconButton>
                      )}
                    </Box>
                  </Box>
                </Box>
              </Card>
            );
          })}
        </Box>
      )}

      {selected.size > 0 && (
        <Paper
          elevation={8}
          sx={{
            position: 'fixed', left: { xs: 8, md: 'auto' }, right: { xs: 8, md: 24 }, bottom: 'calc(12px + env(safe-area-inset-bottom))',
            p: 1.5, display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap', zIndex: 10, borderRadius: 2,
          }}
        >
          <Typography fontWeight={700}>{t('selectedSummary', { count: selected.size, total: formatCurrency(selectedTotal) })}</Typography>
          <Button size="small" onClick={() => setSelected(new Set())}>{t('clear')}</Button>
          <Button variant="contained" onClick={() => setPoOpen(true)}>{t('generatePo')}</Button>
        </Paper>
      )}

      <AddBillDialog open={addOpen || !!editRow} key={editRow?.id ?? 'new'} bill={editRow} onClose={() => { setAddOpen(false); setEditRow(null); }} />
      <GeneratePoDialog
        open={poOpen}
        bills={selectedRows}
        onClose={() => setPoOpen(false)}
        onDone={(po) => {
          setPoOpen(false);
          setSelected(new Set());
          toast.success(t('poCreated', { po: po.poNumber }));
          navigate(`/combined-records?type=po&id=${po.id}`);
        }}
      />

      <ResponsiveDialog open={!!deleteRow} onClose={() => setDeleteRow(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('deleteTitle')}</DialogTitle>
        <DialogContent>
          <Typography>{t('deleteConfirm', { n: deleteRow?.mprNumber, shop: deleteRow?.shopName ?? '' })}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeleteRow(null)}>{t('cancel')}</Button>
          <Button color="error" variant="contained" disabled={deleteMutation.isPending} onClick={() => deleteRow && deleteMutation.mutate(deleteRow.id)}>{t('delete')}</Button>
        </DialogActions>
      </ResponsiveDialog>
      {viewer}
    </Box>
  );
}

interface ItemDraft {
  materialName: string;
  itemId?: string | null;
  specification?: string;
  quantity: string;
  unit: string;
  rate: string;
}
const emptyItem = (): ItemDraft => ({ materialName: '', quantity: '1', unit: 'nos', rate: '' });

function AddBillDialog({ open, onClose, bill }: { open: boolean; onClose: () => void; bill?: SiteBillRow | null }) {
  const { t } = useTranslation('sitebills');
  const queryClient = useQueryClient();
  const toast = useToast();
  const { user } = useAuthStore();
  const adminEdit = !!user && (isAdminRole(user.role) || canOverrideApprovals(user.role, user.extraPermissions));
  const catalog = useMaterialCatalog(open, CatalogItemKind.MATERIAL);
  const catalogItemOf = (it: ItemDraft) => (it.itemId ? catalog.find((m) => m.itemId === it.itemId) ?? null : findCatalogMaterial(catalog, it.materialName));
  const [billDate, setBillDate] = useState(bill ? bill.billDate.slice(0, 10) : todayIso());
  const [shopName, setShopName] = useState(bill?.shopName ?? '');
  const [mode, setMode] = useState<string>(bill?.paymentMode ?? SiteBillPaymentMode.CASH);
  const [description, setDescription] = useState(bill?.description ?? '');
  const [items, setItems] = useState<ItemDraft[]>(
    bill
      ? bill.items.map((i) => ({ materialName: i.materialName, itemId: i.itemId ?? null, specification: i.specification ?? '', quantity: String(i.quantity), unit: i.unit ?? 'nos', rate: String(i.rate) }))
      : [emptyItem()],
  );
  const [files, setFiles] = useState<File[]>([]);
  const [voucherNumber, setVoucherNumber] = useState(bill?.voucherNumber ?? '');
  const [billNumber, setBillNumber] = useState('');
  // Number written on the bill before it is photographed (mandatory for a new bill).
  const [proofNumber, setProofNumber] = useState('');
  const [budgetHeadId, setBudgetHeadId] = useState(bill?.budgetHead?.id ?? '');
  const budgetHeads = useBudgetHeads(open);
  const [error, setError] = useState('');

  const total = items.reduce((s, i) => s + billableQuantity(i.quantity, i.unit) * (Number(i.rate) || 0), 0);
  const overLimit = total > SITE_BILL_LIMIT;
  const validItems = items.filter((i) => i.materialName.trim() && Number(i.quantity) > 0);
  const priceChecks = usePriceCheck(items.map((it) => ({ itemId: catalogItemOf(it)?.itemId, materialName: it.materialName, specification: it.specification, unit: it.unit })), {}, open);
  const canSave = !!shopName.trim() && validItems.length > 0 && total > 0 && !overLimit && (!!bill || !!proofNumber.trim());

  const reset = () => {
    setBillDate(todayIso());
    setShopName('');
    setMode(SiteBillPaymentMode.CASH);
    setDescription('');
    setItems([emptyItem()]);
    setFiles([]);
    setVoucherNumber('');
    setProofNumber('');
    setBudgetHeadId('');
    setError('');
  };
  const close = () => { reset(); onClose(); };
  const addFile = (f: File) =>
    setFiles((prev) => {
      if (prev.length >= MAX_BILL_FILES) {
        setError(t('tooManyFiles', { max: MAX_BILL_FILES }));
        return prev;
      }
      return [...prev, f];
    });

  const { t: td } = useTranslation('dupbills');
  const duplicate = useDuplicateCheck(
    { sourceType: 'SITE_BILL', sourceId: bill?.id, shopName, billNumber, billDate, amount: total, files },
    true,
  );
  const duplicateLevel = duplicate.result?.level ?? 'NONE';
  const reviewHeader = duplicateLevel === 'SUSPECTED' ? { 'x-duplicate-review': 'request' } : {};

  const review = useCreateReview();
  const save = useMutation({
    mutationFn: async (addAnother: boolean) => {
      const form = new FormData();
      form.append('billDate', billDate);
      form.append('shopName', shopName.trim());
      form.append('paymentMode', mode);
      if (description.trim()) form.append('description', description.trim());
      form.append('items', JSON.stringify(validItems.map((i) => ({
        materialName: i.materialName.trim(),
        itemId: i.itemId || undefined,
        specification: i.specification?.trim() || undefined,
        quantity: Number(i.quantity),
        unit: i.unit || undefined,
        rate: Number(i.rate) || 0,
      }))));
      if (budgetHeadId) form.append('budgetHeadId', budgetHeadId);
      files.forEach((f) => form.append('files', f));
      if (voucherNumber.trim()) form.append('voucherNumber', voucherNumber.trim());
      if (billNumber.trim()) form.append('billNumber', billNumber.trim());
      if (bill) await api.put(`/site-bills/${bill.id}`, form, { headers: { 'Content-Type': 'multipart/form-data', ...reviewHeader } });
      else await api.post('/site-bills', form, { headers: { 'Content-Type': 'multipart/form-data', ...reviewHeader, ...proofHeaders(proofNumber) } });
      return addAnother;
    },
    onSuccess: (addAnother) => {
      queryClient.invalidateQueries({ queryKey: ['/site-bills'] });
      toast.success(bill ? t(adminEdit ? 'billUpdatedAdmin' : 'billUpdated') : t('billSaved'));
      if (addAnother) {
        // Same day and shop are common for the next bill: keep the date, clear the rest.
        setShopName('');
        setDescription('');
        setItems([emptyItem()]);
        setFiles([]);
        setVoucherNumber('');
    setProofNumber('');
        setBudgetHeadId('');
        setError('');
      } else close();
    },
    onError: (err) => setError(extractErrorMessage(err)),
  });

  const setItem = (idx: number, patch: Partial<ItemDraft>) => setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));

  return (
    <ResponsiveDialog open={open} onClose={close} maxWidth="md" fullWidth>
      <DialogTitle>{bill ? t('editBill', { number: bill.mprNumber }) : t('addBill')}</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '12px !important' }}>
        {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
        {!bill && <ProofNumberField value={proofNumber} onChange={setProofNumber} required />}
        {bill && !adminEdit && <Alert severity="warning">{t('editReapproval')}</Alert>}
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '180px 1fr' }, gap: 2 }}>
          <TextField type="date" size="small" label={t('billDate')} value={billDate} onChange={(e) => setBillDate(e.target.value)} InputLabelProps={{ shrink: true }} required />
          <TextField size="small" label={t('shopName')} value={shopName} onChange={(e) => setShopName(e.target.value)} required />
          <TextField size="small" label={td('billNumber')} value={billNumber} onChange={(e) => setBillNumber(e.target.value)} />
        </Box>
        <Box>
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>{t('howPaid')}</Typography>
          <ToggleButtonGroup exclusive size="small" value={mode} onChange={(_e, v) => v && setMode(v)} sx={{ flexWrap: 'wrap' }}>
            {Object.values(SiteBillPaymentMode).map((m) => <ToggleButton key={m} value={m}>{enumLabel(m)}</ToggleButton>)}
          </ToggleButtonGroup>
        </Box>

        <Box>
          <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>{t('items')}</Typography>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            {items.map((item, idx) => (
              <Box key={idx} sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', sm: '2fr 1.4fr 70px 100px 110px 100px 40px' }, gap: 1, alignItems: 'center' }}>
                <Box sx={{ gridColumn: { xs: '1 / -1', sm: 'auto' } }}>
                  <MaterialAutocomplete
                    value={item.materialName}
                    label={t('item')}
                    catalog={catalog}
                    onTyped={(name, exact) => setItem(idx, { materialName: name, itemId: exact?.itemId ?? null })}
                    onPicked={(m) => setItem(idx, { materialName: m.materialName, itemId: m.itemId, unit: m.unit ?? item.unit })}
                    sx={{ minWidth: 0 }}
                  />
                </Box>
                <Box sx={{ gridColumn: { xs: '1 / -1', sm: 'auto' } }}>
                  <SpecAutocomplete item={catalogItemOf(item)} value={item.specification ?? ''} label={t('specification')} onChange={(spec) => setItem(idx, { specification: spec })} sx={{ minWidth: 0 }} />
                </Box>
                <TextField size="small" type="number" label={t('qty')} value={item.quantity} onChange={(e) => setItem(idx, { quantity: e.target.value })} inputProps={{ min: 0, step: 'any' }} />
                <TextField select size="small" label={t('unit')} value={item.unit} onChange={(e) => setItem(idx, { unit: e.target.value })}>
                  {QTY_UNIT_OPTIONS.map((o) => <MenuItem key={o.value} value={o.value}>{unitLabel(o.value)}</MenuItem>)}
                </TextField>
                <Box>
                  <TextField size="small" type="number" label={t('rate')} value={item.rate} onChange={(e) => setItem(idx, { rate: e.target.value })} inputProps={{ min: 0, step: 'any' }} fullWidth />
                  <PriceFlag result={priceChecks[idx] ?? null} rate={item.rate} unit={item.unit} />
                </Box>
                <Typography variant="body2" fontWeight={600} sx={{ textAlign: 'right' }}>{formatCurrency(billableQuantity(item.quantity, item.unit) * (Number(item.rate) || 0))}</Typography>
                <IconButton size="small" disabled={items.length === 1} onClick={() => setItems((prev) => prev.filter((_x, i) => i !== idx))} aria-label={t('removeItem')}><DeleteIcon fontSize="small" /></IconButton>
              </Box>
            ))}
          </Box>
          <Button size="small" startIcon={<AddIcon />} onClick={() => setItems((prev) => [...prev, emptyItem()])} sx={{ mt: 1 }}>{t('addItem')}</Button>
        </Box>

        <Alert severity={overLimit ? 'error' : 'success'} icon={false} data-review-label="" data-review-value={t('billTotal', { total: formatCurrency(total) })}>
          <Typography fontWeight={700}>{t('billTotal', { total: formatCurrency(total) })}</Typography>
          <Typography variant="caption">{overLimit ? t('overLimit', { limit: formatCurrency(SITE_BILL_LIMIT) }) : t('withinLimit', { limit: formatCurrency(SITE_BILL_LIMIT) })}</Typography>
        </Alert>

        {budgetHeads.length > 0 && (
          <TextField select size="small" label={t('budgetHeadOptional')} value={budgetHeadId} onChange={(e) => setBudgetHeadId(e.target.value)}>
            <MenuItem value="">{t('noBudgetHead')}</MenuItem>
            {budgetHeads.map((h) => <MenuItem key={h.id} value={h.id}>{h.particulars}</MenuItem>)}
          </TextField>
        )}
        <TextField size="small" label={t('descriptionOptional')} value={description} onChange={(e) => setDescription(e.target.value)} multiline minRows={2} />
        <TextField size="small" label={t('voucherNumber')} value={voucherNumber} onChange={(e) => setVoucherNumber(e.target.value)} inputProps={{ maxLength: 100 }} />
        <Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <UploadSourceButton multiple onFile={addFile} accept="image/*,application/pdf" size="small" disabled={files.length >= MAX_BILL_FILES}>
              {files.length ? t('addMoreFiles') : t('attachBill')}
            </UploadSourceButton>
            <CameraCapture size="small" onCapture={addFile} disabled={files.length >= MAX_BILL_FILES} />
          </Box>
          {files.length > 0 && (
            <Box data-review-label={t('attachBill')} data-review-value={files.map((f) => f.name).join(', ')} sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', mt: 1 }}>
              {files.map((f, idx) => (
                <Chip
                  key={`${f.name}-${f.size}-${idx}`}
                  size="small"
                  variant="outlined"
                  icon={f.type.startsWith('image/') ? <ImageFileIcon /> : <PdfFileIcon />}
                  label={f.name}
                  onDelete={() => setFiles((prev) => prev.filter((_x, i) => i !== idx))}
                  deleteIcon={<CloseIcon aria-label={t('removeFile')} />}
                  sx={{ maxWidth: 240 }}
                />
              ))}
            </Box>
          )}
        </Box>
        <DuplicateBillAlert result={duplicate.result} />
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
        <Button onClick={close}>{t('cancel')}</Button>
        {!bill && <Button disabled={!canSave || save.isPending || duplicateLevel === 'CONFIRMED'} onClick={() => review(() => save.mutate(true))}>{t('saveAddAnother')}</Button>}
        <Button variant="contained" disabled={!canSave || save.isPending || duplicateLevel === 'CONFIRMED'} color={duplicateLevel === 'SUSPECTED' ? 'warning' : 'primary'} onClick={() => review(() => save.mutate(false))}>
          {save.isPending ? <CircularProgress size={20} /> : duplicateLevel === 'SUSPECTED' ? td('saveForReview') : bill ? t('saveChanges') : t('saveBill')}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}

function GeneratePoDialog({
  open,
  bills,
  onClose,
  onDone,
}: {
  open: boolean;
  bills: SiteBillRow[];
  onClose: () => void;
  onDone: (po: { id: string; poNumber: string }) => void;
}) {
  const { t } = useTranslation('sitebills');
  const [paymentType, setPaymentType] = useState<string>(POPaymentType.FULL_PAYMENT);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const total = bills.reduce((s, b) => s + b.total, 0);
  const headIds = new Set(bills.map((b) => b.budgetHead?.id ?? null));
  const sharedHead = headIds.size === 1 ? bills[0]?.budgetHead ?? null : null;
  const modes = Array.from(new Set(bills.map((b) => b.paymentMode).filter(Boolean))) as string[];

  const generate = useMutation({
    mutationFn: async () =>
      (await api.post('/site-bills/generate-po', {
        billIds: bills.map((b) => b.id),
        paymentType,
        notes: notes.trim() || undefined,
      })).data as { id: string; poNumber: string },
    onSuccess: (po) => {
      setNotes('');
      setError('');
      onDone(po);
    },
    onError: (err) => setError(extractErrorMessage(err)),
  });

  return (
    <ResponsiveDialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t('generatePoTitle', { count: bills.length })}</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '12px !important' }}>
        {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
        <Alert severity="info">{t('generatePoInfo', { total: formatCurrency(total) })}</Alert>
        {modes.length > 1 && <Alert severity="warning">{t('mixedModes', { modes: modes.map(enumLabel).join(', ') })}</Alert>}
        <Box sx={{ maxHeight: 180, overflow: 'auto', border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 1 }}>
          {bills.map((b) => (
            <Box key={b.id} sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, py: 0.25 }}>
              <Typography variant="body2" noWrap>{b.mprNumber} · {b.shopName} · {formatDate(b.billDate)} · {b.paymentMode ? enumLabel(b.paymentMode) : ''}</Typography>
              <Typography variant="body2" fontWeight={600}>{formatCurrency(b.total)}</Typography>
            </Box>
          ))}
        </Box>
        <TextField select size="small" label={t('poPaymentType')} value={paymentType} onChange={(e) => setPaymentType(e.target.value)}>
          {Object.values(POPaymentType).map((p) => <MenuItem key={p} value={p}>{enumLabel(p)}</MenuItem>)}
        </TextField>
        <Alert severity={sharedHead ? 'success' : 'warning'} icon={false}>{sharedHead ? t('poHeadShared', { name: sharedHead.particulars }) : t('poHeadMixed')}</Alert>
        <TextField size="small" label={t('descriptionOptional')} value={notes} onChange={(e) => setNotes(e.target.value)} multiline minRows={2} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="contained" disabled={generate.isPending || bills.length === 0} onClick={() => generate.mutate()}>
          {generate.isPending ? <CircularProgress size={20} /> : t('generatePoConfirm', { total: formatCurrency(total) })}
        </Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}
