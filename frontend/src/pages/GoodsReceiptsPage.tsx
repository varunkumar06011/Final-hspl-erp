import { useActiveRecord } from '../hooks/useActiveRecord';
import { useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  Chip,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { Add as AddIcon, FactCheck as InspectIcon, Inventory as PostIcon, Visibility as ViewIcon } from '@mui/icons-material';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import ResponsiveDialog from '../components/ResponsiveDialog';
import PurchaseTexts from '../components/PurchaseTexts';
import StalledChip from '../components/StalledChip';
import ResponsiveTable from '../components/ResponsiveTable';
import LinkedFiles from '../components/LinkedFiles';
import api, { extractErrorMessage } from '../config/api';
import { GoodsReceiptStatus, InventoryItemType, lineLabel } from '@hospital-erp/shared';
import { formatDate, STATUS_COLORS, enumLabel } from '../utils/enumOptions';
import { useTranslation } from 'react-i18next';
import CommentsButton from '../components/CommentsButton';
import ReceiptChecklist, { receiptChecklistKey, useReceiptChecklist } from '../components/ReceiptChecklist';
import { useCreateReview } from '../components/CreateReview';
import ItemNameEdit from '../components/ItemNameEdit';
import { useToast } from '../components/ToastProvider';

interface ReceiptItem {
  id: string;
  materialName: string;
  itemId?: string | null;
  specification?: string | null;
  unit: string | null;
  deliveredQty: number;
  acceptedQty: number;
  rejectedQty: number;
  itemType?: string;
}

interface GRNDetail {
  id: string;
  receiptNumber: string;
  status: string;
  createdAt: string;
  inspectedAt: string | null;
  postedAt: string | null;
  items: {
    id: string; materialName: string; itemId?: string | null; specification?: string | null; unit: string | null; deliveredQty: number; acceptedQty: number;
    rejectedQty: number; rejectionReason: string | null; itemType: string;
    poItem: { unitPrice: string; gstRate: string; quantity: string } | null;
  }[];
  inspection: { status: string; completedDate: string | null } | null;
  purchaseOrder: {
    id: string; poNumber: string; date: string; status: string; paymentType: string; grandTotal: string;
    vendor: { id: string; name: string; vendorCode: string; referenceBy: string | null; contactPersonName: string | null; phone: string | null };
    quotation: { id: string; quotationNumber: string; date: string } | null;
    budgetHead: { id: string; particulars: string } | null;
    createdByUser: { name: string } | null;
    items: { materialName: string; quantity: string; unit: string | null; unitPrice: string; gstRate: string; amount: string }[];
  };
  gatePass: {
    id: string; passNumber: string; date: string; status: string; gatePassType: string;
    vehicleNumber: string | null; driverName: string | null; driverMobile: string | null;
    items: { materialName: string; quantity: number; unit: string | null }[];
    createdByUser: { name: string } | null;
  } | null;
  assets: { id: string; assetId: string; status: string; location: string; serialNumber: string | null; totalCost: string | null; warrantyExpiry: string | null; inventoryItem: { id: string; name: string } }[];
  createdByUser: { name: string } | null;
  inspectedByUser: { name: string } | null;
  postedByUser: { name: string } | null;
}

interface Receipt {
  id: string;
  receiptNumber: string;
  status: GoodsReceiptStatus;
  purchaseOrder: { poNumber: string; notes?: string | null; paymentTerms?: string | null; mpr?: { technicalRequirements?: string | null } | null; vendor: { name: string }; budgetHead?: { id: string; particulars: string } | null };
  gatePass: { passNumber: string } | null;
  items: ReceiptItem[];
}

interface AvailablePo {
  id: string;
  poNumber: string;
  paymentType: string;
  vendor: { name: string };
  gatePasses: { id: string; passNumber: string; hasPhoto: boolean }[];
  items: {
    id: string; materialName: string; specification?: string | null; unit: string | null;
    orderedQuantity: number; receivedQuantity: number; pendingQuantity: number; remainingQuantity: number;
  }[];
}

interface Disposition {
  acceptedQty: number | '';
  rejectedQty: number | '';
  rejectionReason: string;
  itemType: InventoryItemType;
}

function money(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return '—';
  const n = Number(v);
  if (Number.isNaN(n)) return '—';
  return `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function statusLabel(s: string | null): string {
  if (!s) return '—';
  return enumLabel(s);
}

function GRNDetailDialog({ id, open, onClose }: { id: string | null; open: boolean; onClose: () => void }) {
  const { t } = useTranslation('grn');
  const navigate = useNavigate();
  const { data, isLoading } = useQuery<GRNDetail>({
    queryKey: ['/goods-receipts', id],
    queryFn: async () => {
      const res = await api.get(`/goods-receipts/${id}`);
      return res.data;
    },
    enabled: !!id,
  });

  return (
    <ResponsiveDialog open={open} onClose={onClose} maxWidth="lg" fullWidth>
      <DialogTitle>{isLoading ? t('detailsTitle') : data ? t('grnTitle', { n: data.receiptNumber }) : t('detailsTitle')}</DialogTitle>
      <DialogContent>
        {isLoading ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress /></Box>
        ) : !data ? (
          <Typography color="text.secondary">{t('notFound')}</Typography>
        ) : (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
            {/* Header */}
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr 1fr' }, gap: 1 }}>
              <Box>
                <Typography variant="caption" color="text.secondary">{t('status')}</Typography>
                <Chip size="small" label={statusLabel(data.status)} color={(STATUS_COLORS[data.status] ?? 'default') as never} />
              </Box>
              <Box>
                <Typography variant="caption" color="text.secondary">{t('created')}</Typography>
                <Typography variant="body2">{formatDate(data.createdAt)}</Typography>
              </Box>
              <Box>
                <Typography variant="caption" color="text.secondary">{t('posted')}</Typography>
                <Typography variant="body2">{data.postedAt ? formatDate(data.postedAt) : '—'}</Typography>
              </Box>
              <Box>
                <Typography variant="caption" color="text.secondary">{t('createdBy')}</Typography>
                <Typography variant="body2">{data.createdByUser?.name ?? '—'}</Typography>
              </Box>
              <Box>
                <Typography variant="caption" color="text.secondary">{t('inspectedBy')}</Typography>
                <Typography variant="body2">{data.inspectedByUser?.name ?? '—'}</Typography>
              </Box>
              <Box>
                <Typography variant="caption" color="text.secondary">{t('postedBy')}</Typography>
                <Typography variant="body2">{data.postedByUser?.name ?? '—'}</Typography>
              </Box>
            </Box>

            {/* Final checklist (until the goods are in inventory) */}
            {data.status !== GoodsReceiptStatus.POSTED && id && (
              <Card variant="outlined" sx={{ p: 2 }}>
                <ReceiptChecklist receiptId={id} />
              </Card>
            )}

            {/* Purchase Order */}
            <Card variant="outlined" sx={{ p: 2 }}>
              <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>{t('purchaseOrder')}</Typography>
              <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1 }}>
                <Box><Typography variant="caption" color="text.secondary">{t('poNumber')}</Typography><Typography variant="body2">{data.purchaseOrder.poNumber}</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">{t('date')}</Typography><Typography variant="body2">{formatDate(data.purchaseOrder.date)}</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">{t('vendor')}</Typography><Typography variant="body2">{data.purchaseOrder.vendor.name} ({data.purchaseOrder.vendor.vendorCode})</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">{t('referredBy')}</Typography><Typography variant="body2">{data.purchaseOrder.vendor.referenceBy ?? '—'}</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">{t('paymentType')}</Typography><Typography variant="body2">{statusLabel(data.purchaseOrder.paymentType)}</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">{t('grandTotal')}</Typography><Typography variant="body2">{money(data.purchaseOrder.grandTotal)}</Typography></Box>
                {data.purchaseOrder.budgetHead && <Box><Typography variant="caption" color="text.secondary">{t('budgetHead')}</Typography><Typography variant="body2">{data.purchaseOrder.budgetHead.particulars}</Typography></Box>}
              </Box>
            </Card>

            {/* Gate Pass (optional) */}
            {data.gatePass && <Card variant="outlined" sx={{ p: 2 }}>
              <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>{t('gatePass')}</Typography>
              <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1 }}>
                <Box><Typography variant="caption" color="text.secondary">{t('passNumber')}</Typography><Typography variant="body2">{data.gatePass.passNumber}</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">{t('date')}</Typography><Typography variant="body2">{formatDate(data.gatePass.date)}</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">{t('type')}</Typography><Typography variant="body2">{statusLabel(data.gatePass.gatePassType)}</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">{t('vehicle')}</Typography><Typography variant="body2">{data.gatePass.vehicleNumber ?? '—'}</Typography></Box>
                <Box><Typography variant="caption" color="text.secondary">{t('driver')}</Typography><Typography variant="body2">{data.gatePass.driverName ? `${data.gatePass.driverName} ${data.gatePass.driverMobile || ''}` : '—'}</Typography></Box>
              </Box>
            </Card>}

            {/* Items */}
            <Box>
              <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>{t('receiptItems')}</Typography>
              <ResponsiveTable>
              <TableContainer component={Card} variant="outlined" sx={{ overflowX: 'auto' }}>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell sx={{ fontWeight: 600 }}>{t('material')}</TableCell>
                      <TableCell sx={{ fontWeight: 600 }}>{t('delivered')}</TableCell>
                      <TableCell sx={{ fontWeight: 600 }}>{t('accepted')}</TableCell>
                      <TableCell sx={{ fontWeight: 600 }}>{t('rejected')}</TableCell>
                      <TableCell sx={{ fontWeight: 600 }}>{t('reason')}</TableCell>
                      <TableCell sx={{ fontWeight: 600 }}>{t('type')}</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {data.items.map((item) => (
                      <TableRow key={item.id}>
                        <TableCell data-label={t('material')}>{lineLabel(item)}<ItemNameEdit itemId={item.itemId} specification={item.specification} /></TableCell>
                        <TableCell data-label={t('delivered')}>{item.deliveredQty}</TableCell>
                        <TableCell data-label={t('accepted')} sx={{ color: 'success.main' }}>{item.acceptedQty}</TableCell>
                        <TableCell data-label={t('rejected')} sx={{ color: item.rejectedQty > 0 ? 'error.main' : 'text.secondary' }}>{item.rejectedQty}</TableCell>
                        <TableCell data-label={t('reason')}>{item.rejectionReason ?? '—'}</TableCell>
                        <TableCell data-label={t('type')}><Chip size="small" label={statusLabel(item.itemType)} /></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
              </ResponsiveTable>
            </Box>

            {/* Assets */}
            {data.assets.length > 0 && (
              <Box>
                <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>{t('assetsGenerated', { n: data.assets.length })}</Typography>
                <ResponsiveTable>
                <TableContainer component={Card} variant="outlined" sx={{ overflowX: 'auto' }}>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell sx={{ fontWeight: 600 }}>{t('assetId')}</TableCell>
                        <TableCell sx={{ fontWeight: 600 }}>{t('item')}</TableCell>
                        <TableCell sx={{ fontWeight: 600 }}>{t('serial')}</TableCell>
                        <TableCell sx={{ fontWeight: 600 }}>{t('status')}</TableCell>
                        <TableCell sx={{ fontWeight: 600 }}>{t('location')}</TableCell>
                        <TableCell sx={{ fontWeight: 600 }}>{t('cost')}</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {data.assets.map((asset) => (
                        <TableRow key={asset.id} hover sx={{ cursor: 'pointer' }} onClick={() => navigate(`/scan/${asset.assetId}`)}>
                          <TableCell data-label={t('assetId')}><strong>{asset.assetId}</strong></TableCell>
                          <TableCell data-label={t('item')}>{asset.inventoryItem.name}</TableCell>
                          <TableCell data-label={t('serial')}>{asset.serialNumber ?? '—'}</TableCell>
                          <TableCell data-label={t('status')}><Chip size="small" label={statusLabel(asset.status)} color={(STATUS_COLORS[asset.status] ?? 'default') as never} /></TableCell>
                          <TableCell data-label={t('location')}>{asset.location}</TableCell>
                          <TableCell data-label={t('cost')}>{money(asset.totalCost)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
                </ResponsiveTable>
              </Box>
            )}
            <Card variant="outlined" sx={{ p: 2 }}>
              <LinkedFiles recordType="GOODS_RECEIPT" recordId={data.id} />
            </Card>
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('close')}</Button>
      </DialogActions>
    </ResponsiveDialog>
  );
}

export default function GoodsReceiptsPage() {
  const { t } = useTranslation('grn');
  const navigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const [inspectReceipt, setInspectReceipt] = useState<Receipt | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  // Posting to inventory goes through the final checklist first.
  const [postReceipt, setPostReceipt] = useState<Receipt | null>(null);
  const postChecklist = useReceiptChecklist(postReceipt?.id);
  const [selectedPoId, setSelectedPoId] = useState('');
  const [selectedGatepassId, setSelectedGatepassId] = useState('');
  const [sitePhoto, setSitePhoto] = useState<File | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const [dispositions, setDispositions] = useState<Record<string, Disposition>>({});
  const [deliveredQty, setDeliveredQty] = useState<Record<string, number | string>>({});
  const [error, setError] = useState('');
  const queryClient = useQueryClient();
  const toast = useToast();

  const receiptsQuery = useQuery({
    queryKey: ['/goods-receipts'],
    queryFn: async () => (await api.get('/goods-receipts')).data,
  });
  const posQuery = useQuery<AvailablePo[]>({
    queryKey: ['/goods-receipts/available-pos'],
    queryFn: async () => (await api.get('/goods-receipts/available-pos')).data?.data ?? [],
  });

  // Coming from a PO's "Receive Goods" button: open the form with that PO selected.
  const poFromUrl = searchParams.get('po');
  useEffect(() => {
    if (!poFromUrl || !posQuery.data) return;
    if (posQuery.data.some((p) => p.id === poFromUrl)) {
      setSelectedPoId(poFromUrl);
      setCreateOpen(true);
    }
    setSearchParams({}, { replace: true });
  }, [poFromUrl, posQuery.data, setSearchParams]);

  // Coming from My Work ("inspect" / "post to stock"): open that receipt.
  const receiptFromUrl = searchParams.get('id');
  useEffect(() => {
    if (!receiptFromUrl) return;
    setDetailId(receiptFromUrl);
    setSearchParams({}, { replace: true });
  }, [receiptFromUrl, setSearchParams]);

  const review = useCreateReview();
  const createMutation = useMutation({
    mutationFn: async () => {
      const poItems = selectedPo?.items ?? [];
      const items = poItems
        .map((item) => ({
          // The exact PO line (two lines may share a name: Steel 8mm / Steel 12mm).
          poItemId: item.id,
          materialName: item.materialName,
          specification: item.specification ?? undefined,
          deliveredQty: Number(deliveredQty[item.id] ?? 0),
          unit: item.unit,
        }))
        .filter((item) => item.deliveredQty > 0);
      const receipt = (await api.post('/goods-receipts', { poId: selectedPoId, gatePassId: selectedGatepassId, items })).data;
      // Site photo is optional: attach it to the receipt when one was chosen.
      if (sitePhoto) {
        const form = new FormData();
        form.append('file', sitePhoto);
        form.append('entityType', 'GOODS_RECEIPT');
        form.append('entityId', receipt.id);
        await api.post('/attachments/upload', form).catch(() => setError(t('sitePhotoFailed')));
      }
      return receipt;
    },
    onSuccess: () => {
      setSitePhoto(null);
      queryClient.invalidateQueries({ queryKey: ['/goods-receipts'] });
      queryClient.invalidateQueries({ queryKey: ['/goods-receipts/available-pos'] });
      queryClient.invalidateQueries({ queryKey: ['/inventory/summary'] });
      setCreateOpen(false);
      setSelectedPoId('');
      setSelectedGatepassId('');
      setDeliveredQty({});
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
  });
  // A gate pass issued without a photo can get it here, so the receipt is not blocked.
  const gatePassPhotoMutation = useMutation({
    mutationFn: async ({ id, file }: { id: string; file: File }) => {
      const form = new FormData();
      form.append('photoProof', file);
      return (await api.post(`/gate-passes/${id}/photo`, form)).data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['/goods-receipts/available-pos'] }),
    onError: (err: unknown) => setError(extractErrorMessage(err)),
  });
  const inspectMutation = useMutation({
    // Takes what to send as a variable, so "Accept all" can submit without waiting for state.
    mutationFn: async (chosen: Record<string, Disposition>) => (await api.post(`/goods-receipts/${inspectReceipt!.id}/inspect`, {
      items: Object.entries(chosen).map(([id, disposition]) => ({
        id,
        acceptedQty: Number(disposition.acceptedQty || 0),
        rejectedQty: Number(disposition.rejectedQty || 0),
        rejectionReason: disposition.rejectionReason,
        itemType: disposition.itemType,
      })),
    })).data,
    onSuccess: (data: { autoPosted?: boolean; autoPostNote?: { error?: string } }) => {
      queryClient.invalidateQueries({ queryKey: ['/goods-receipts'] });
      if (data?.autoPosted) {
        queryClient.invalidateQueries({ queryKey: ['/inventory/items'] });
        queryClient.invalidateQueries({ queryKey: ['/inventory/transactions'] });
        toast.success(t('autoPosted'));
      } else if (data?.autoPostNote) {
        toast.warning(t('autoPostBlocked'));
      }
      setInspectReceipt(null);
      setDispositions({});
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
  });
  const postMutation = useMutation({
    mutationFn: async (id: string) => (await api.post(`/goods-receipts/${id}/post`)).data,
    onSuccess: () => {
      setPostReceipt(null);
      queryClient.invalidateQueries({ queryKey: ['/goods-receipts'] });
      queryClient.invalidateQueries({ queryKey: ['/inventory/items'] });
      queryClient.invalidateQueries({ queryKey: ['/inventory/transactions'] });
    },
    onError: (err: unknown, id) => {
      setError(extractErrorMessage(err));
      queryClient.invalidateQueries({ queryKey: receiptChecklistKey(id) });
    },
  });

  const receipts: Receipt[] = receiptsQuery.data?.data ?? [];
  useActiveRecord('GOODS_RECEIPT', detailId, receipts.find((r) => r.id === detailId)?.receiptNumber);
  const selectedPo = posQuery.data?.find((po) => po.id === selectedPoId);
  const selectedGatepass = selectedPo?.gatePasses.find((gp) => gp.id === selectedGatepassId);

  function openInspection(receipt: Receipt) {
    setError('');
    setInspectReceipt(receipt);
    setDispositions(Object.fromEntries(receipt.items.map((item) => [item.id, {
      acceptedQty: Number(item.deliveredQty),
      rejectedQty: 0,
      rejectionReason: '',
      itemType: (item.itemType as InventoryItemType) || InventoryItemType.CONSUMABLE,
    }])));
  }

  /** Every line fully accepted (the opening state), or every line fully rejected. */
  function allLines(receipt: Receipt, accept: boolean): Record<string, Disposition> {
    return Object.fromEntries(receipt.items.map((item) => [item.id, {
      acceptedQty: accept ? Number(item.deliveredQty) : 0,
      rejectedQty: accept ? 0 : Number(item.deliveredQty),
      rejectionReason: dispositions[item.id]?.rejectionReason ?? '',
      itemType: dispositions[item.id]?.itemType ?? ((item.itemType as InventoryItemType) || InventoryItemType.CONSUMABLE),
    }]));
  }

  function updateDisposition(id: string, field: keyof Disposition, value: string) {
    setDispositions((current) => {
      const existing = current[id];
      if (field === 'rejectionReason') {
        return { ...current, [id]: { ...existing, rejectionReason: value } };
      }
      if (field === 'itemType') {
        return { ...current, [id]: { ...existing, itemType: value as InventoryItemType } };
      }

      const numericValue = value === '' ? '' : Number(value);
      if (field === 'rejectedQty') {
        const delivered = inspectReceipt?.items.find((item) => item.id === id)?.deliveredQty ?? 0;
        // ── E09: Cap rejected at deliveredQty to prevent accepted+rejected > delivered ──
        const rejected = numericValue === '' ? 0 : Math.min(numericValue, Number(delivered));
        return {
          ...current,
          [id]: {
            ...existing,
            rejectedQty: rejected,
            acceptedQty: Math.max(0, Number(delivered) - rejected),
          },
        };
      }

      const delivered = inspectReceipt?.items.find((item) => item.id === id)?.deliveredQty ?? 0;
      // ── E09: Cap accepted at deliveredQty to prevent accepted+rejected > delivered ──
      const accepted = numericValue === '' ? 0 : Math.min(numericValue, Number(delivered));
      return {
        ...current,
        [id]: {
          ...existing,
          acceptedQty: numericValue,
          rejectedQty: Math.max(0, Number(delivered) - accepted),
        },
      };
    });
  }

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, flexWrap: 'wrap', gap: 1 }}>
        <Typography variant="h5" fontWeight={600} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' } }}>{t('title')}</Typography>
        <Button variant="contained" startIcon={<AddIcon />} onClick={() => { setError(''); setCreateOpen(true); }}>
          {t('newReceipt')}
        </Button>
      </Box>
      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
      <Card>
        <ResponsiveTable>
        <TableContainer sx={{ overflowX: 'auto' }}>
          <Table size="small">
            <TableHead><TableRow>
              <TableCell>{t('colReceipt')}</TableCell><TableCell>{t('colPO')}</TableCell><TableCell>{t('colGatepass')}</TableCell>
              <TableCell>{t('vendor')}</TableCell><TableCell>{t('budgetHead')}</TableCell><TableCell>{t('itemTypes')}</TableCell><TableCell>{t('status')}</TableCell><TableCell>{t('actions')}</TableCell>
            </TableRow></TableHead>
            <TableBody>
              {receiptsQuery.isLoading ? (
                <TableRow><TableCell colSpan={8} align="center"><CircularProgress size={28} /></TableCell></TableRow>
              ) : receipts.length === 0 ? (
                <TableRow><TableCell colSpan={8} align="center">{t('noReceipts')}</TableCell></TableRow>
              ) : receipts.map((receipt) => {
                const types = new Set(receipt.items.map((i) => i.itemType || 'CONSUMABLE'));
                return (
                <TableRow key={receipt.id} hover>
                  {(receipt.purchaseOrder.notes || receipt.purchaseOrder.paymentTerms || receipt.purchaseOrder.mpr?.technicalRequirements) && (
                    <TableCell className="mobile-only" data-label="">
                      <PurchaseTexts description={receipt.purchaseOrder.notes} paymentTerms={receipt.purchaseOrder.paymentTerms} requirements={receipt.purchaseOrder.mpr?.technicalRequirements} />
                    </TableCell>
                  )}
                  <TableCell data-label={t('colReceipt')}>{receipt.receiptNumber} <StalledChip type="GOODS_RECEIPT" id={receipt.id} /></TableCell>
                  <TableCell data-label={t('colPO')}>
                    {receipt.purchaseOrder.poNumber}
                    <Box sx={{ display: { xs: 'none', md: 'block' } }}>
                      <PurchaseTexts description={receipt.purchaseOrder.notes} paymentTerms={receipt.purchaseOrder.paymentTerms} requirements={receipt.purchaseOrder.mpr?.technicalRequirements} variant="caption" color="text.secondary" />
                    </Box>
                  </TableCell>
                  <TableCell data-label={t('colGatepass')}>{receipt.gatePass?.passNumber ?? '—'}</TableCell>
                  <TableCell data-label={t('vendor')}>{receipt.purchaseOrder.vendor.name}</TableCell>
                  <TableCell data-label={t('budgetHead')}>
                    {receipt.purchaseOrder.budgetHead
                      ? <Chip size="small" variant="outlined" color="primary" label={receipt.purchaseOrder.budgetHead.particulars} />
                      : <Typography variant="caption" color="text.secondary">—</Typography>}
                  </TableCell>
                  <TableCell data-label={t('itemTypes')}>
                    <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
                      {types.has('ASSET') && <Chip size="small" label={t('asset')} color="secondary" variant="outlined" />}
                      {types.has('CONSUMABLE') && <Chip size="small" label={t('consumable')} color="primary" variant="outlined" />}
                    </Box>
                  </TableCell>
                  <TableCell data-label={t('status')}><Chip size="small" label={enumLabel(receipt.status)} /></TableCell>
                  <TableCell data-label={t('actions')}>
                    <Button size="small" startIcon={<ViewIcon />} onClick={() => setDetailId(receipt.id)}>{t('details')}</Button>
                    <CommentsButton entityType="GOODS_RECEIPT" entityId={receipt.id} entityLabel={receipt.receiptNumber} url="/goods-receipts" />
                    {receipt.status === GoodsReceiptStatus.PENDING_INSPECTION && (
                      <Button size="small" startIcon={<InspectIcon />} onClick={() => openInspection(receipt)}>{t('inspect')}</Button>
                    )}
                    {receipt.status === GoodsReceiptStatus.READY_TO_POST && (
                      <>
                        <Button size="small" startIcon={<InspectIcon />} onClick={() => openInspection(receipt)}>{t('editInspection')}</Button>
                        <Button size="small" color="success" startIcon={<PostIcon />} onClick={() => { setError(''); setPostReceipt(receipt); }} disabled={postMutation.isPending}>
                          {t('postToInventory')}
                        </Button>
                      </>
                    )}
                  </TableCell>
                </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
        </ResponsiveTable>
      </Card>

      <ResponsiveDialog open={createOpen} onClose={() => setCreateOpen(false)} maxWidth="md" fullWidth>
        <DialogTitle>{t('createTitle')}</DialogTitle>
        <DialogContent>
          <TextField select fullWidth size="small" label={t('approvedPo')} value={selectedPoId} onChange={(event) => { setSelectedPoId(event.target.value); setSelectedGatepassId(''); setDeliveredQty({}); }} sx={{ mt: 1 }} helperText={posQuery.data && posQuery.data.length === 0 ? t('noOpenPos') : undefined}>
            {posQuery.data?.map((po) => (
              <MenuItem key={po.id} value={po.id}>
                {po.poNumber} — {po.vendor.name} ({enumLabel(po.paymentType)})
              </MenuItem>
            ))}
          </TextField>
          {selectedPo && selectedPo.gatePasses.length === 0 && (
            <Alert severity="warning" sx={{ mt: 2 }} action={<Button color="inherit" size="small" onClick={() => navigate('/gate-passes')}>{t('openGatePasses')}</Button>}>
              {t('gatepassRequired')}
            </Alert>
          )}
          {selectedPo && selectedPo.gatePasses.length > 0 && (
            <TextField select required fullWidth size="small" label={t('gatepass')} value={selectedGatepassId} onChange={(event) => setSelectedGatepassId(event.target.value)} sx={{ mt: 2 }} helperText={t('gatepassRequiredHelp')}>
              {selectedPo.gatePasses.map((gp) => <MenuItem key={gp.id} value={gp.id}>{gp.passNumber}{gp.hasPhoto ? '' : ` — ${t('noPhoto')}`}</MenuItem>)}
            </TextField>
          )}
          {selectedGatepass && !selectedGatepass.hasPhoto && (
            <Alert severity="warning" sx={{ mt: 2 }}>
              {t('gatepassPhotoRequired')}
              <Button component="label" size="small" sx={{ ml: 1 }} disabled={gatePassPhotoMutation.isPending}>
                {gatePassPhotoMutation.isPending ? <CircularProgress size={16} /> : t('addGatepassPhoto')}
                <input hidden type="file" accept="image/*" capture="environment" onChange={(e) => { const f = e.target.files?.[0]; if (f) gatePassPhotoMutation.mutate({ id: selectedGatepass.id, file: f }); e.target.value = ''; }} />
              </Button>
            </Alert>
          )}
          {selectedPo && (
            <Box sx={{ mt: 2 }}>
              <Button component="label" size="small" variant="outlined">
                {sitePhoto ? t('sitePhotoName', { name: sitePhoto.name }) : t('addSitePhoto')}
                <input hidden type="file" accept="image/*" capture="environment" onChange={(e) => { setSitePhoto(e.target.files?.[0] ?? null); e.target.value = ''; }} />
              </Button>
              <Typography variant="caption" color="text.secondary" sx={{ ml: 1 }}>{t('sitePhotoOptional')}</Typography>
            </Box>
          )}
          {selectedPo && <Box sx={{ mt: 2 }}>
            <Typography variant="body2" fontWeight={600} sx={{ mb: 1 }}>
              {t('enterDelivered')}
            </Typography>
            <ResponsiveTable>
            <TableContainer component={Card} variant="outlined" sx={{ overflowX: 'auto' }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell sx={{ fontWeight: 600 }}>{t('material')}</TableCell>
                    <TableCell sx={{ fontWeight: 600 }}>{t('ordered')}</TableCell>
                    <TableCell sx={{ fontWeight: 600 }}>{t('expected')}</TableCell>
                    <TableCell sx={{ fontWeight: 600 }}>{t('delivered')}</TableCell>
                    <TableCell sx={{ fontWeight: 600 }}>{t('unit')}</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {selectedPo.items.map((item) => (
                    <TableRow key={item.id}>
                      <TableCell data-label={t('material')}>{lineLabel(item)}</TableCell>
                      <TableCell data-label={t('ordered')}>{item.orderedQuantity}</TableCell>
                      <TableCell data-label={t('expected')}>{item.remainingQuantity}</TableCell>
                      <TableCell data-label={t('delivered')}>
                        <TextField
                          type="number"
                          size="small"
                          value={deliveredQty[item.id] ?? ''}
                          onChange={(e) => setDeliveredQty((current) => ({ ...current, [item.id]: e.target.value }))}
                          inputProps={{ min: 0, max: item.remainingQuantity, step: 0.01 }}
                          sx={{ width: 100 }}
                          placeholder="0"
                          disabled={item.remainingQuantity <= 0}
                        />
                      </TableCell>
                      <TableCell data-label={t('unit')}>{item.unit ?? '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
            </ResponsiveTable>
            <Typography variant="caption" color="text.secondary" sx={{ mt: 1, display: 'block' }}>
              {t('expectedHelp')}
            </Typography>
          </Box>}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setCreateOpen(false)}>{t('cancel')}</Button>
          <Button variant="contained" onClick={() => review(() => createMutation.mutate())} disabled={!selectedPoId || !selectedGatepass?.hasPhoto || createMutation.isPending}>
            {createMutation.isPending ? <CircularProgress size={20} /> : t('createReceipt')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      <GRNDetailDialog
        id={detailId}
        open={!!detailId}
        onClose={() => setDetailId(null)}
      />

      <ResponsiveDialog open={!!postReceipt} onClose={() => setPostReceipt(null)} maxWidth="sm" fullWidth>
        <DialogTitle>{t('postTitle', { n: postReceipt?.receiptNumber })}</DialogTitle>
        <DialogContent>
          {error && <Alert severity="error" sx={{ mb: 1 }}>{error}</Alert>}
          {postReceipt && <ReceiptChecklist receiptId={postReceipt.id} data={postChecklist.data} />}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPostReceipt(null)}>{t('cancel')}</Button>
          <Button
            variant="contained"
            color="success"
            startIcon={<PostIcon />}
            onClick={() => postReceipt && postMutation.mutate(postReceipt.id)}
            disabled={!postChecklist.data?.complete || postMutation.isPending}
          >
            {postMutation.isPending ? <CircularProgress size={20} /> : t('postToInventory')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      <ResponsiveDialog open={!!inspectReceipt} onClose={() => setInspectReceipt(null)} maxWidth="md" fullWidth>
        <DialogTitle>{t('inspectTitle', { n: inspectReceipt?.receiptNumber })}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            {t('inspectHelp')}
          </Typography>
          <Typography variant="body2" sx={{ mb: 2 }}>{t('inspectAutoHelp')}</Typography>
          {inspectReceipt && <LinkedFiles recordType="GOODS_RECEIPT" recordId={inspectReceipt.id} />}
          {inspectReceipt?.items.map((item) => {
            const disposition = dispositions[item.id] ?? { acceptedQty: 0, rejectedQty: 0, rejectionReason: '', itemType: InventoryItemType.CONSUMABLE };
            return <Box key={item.id} sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1.5fr 1fr 1fr 1.5fr 1.5fr' }, gap: 1, mb: 1, alignItems: 'center' }}>
              <Typography variant="body2">{lineLabel(item)} ({item.deliveredQty})</Typography>
              <TextField size="small" label={t('accepted')} type="number" value={disposition.acceptedQty} onChange={(event) => updateDisposition(item.id, 'acceptedQty', event.target.value)} inputProps={{ min: 0, max: item.deliveredQty }} />
              <TextField size="small" label={t('rejected')} type="number" value={disposition.rejectedQty} onChange={(event) => updateDisposition(item.id, 'rejectedQty', event.target.value)} inputProps={{ min: 0, max: item.deliveredQty }} />
              <TextField size="small" label={t('rejectionReason')} value={disposition.rejectionReason} onChange={(event) => updateDisposition(item.id, 'rejectionReason', event.target.value)} />
              <TextField select size="small" label={t('itemType')} value={disposition.itemType} onChange={(event) => updateDisposition(item.id, 'itemType', event.target.value)}>
                <MenuItem value={InventoryItemType.CONSUMABLE}>{t('consumable')}</MenuItem>
                <MenuItem value={InventoryItemType.ASSET}>{t('asset')}</MenuItem>
              </TextField>
            </Box>;
          })}
        </DialogContent>
        <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
          <Button onClick={() => setInspectReceipt(null)}>{t('cancel')}</Button>
          <Box sx={{ flex: 1 }} />
          <Button color="error" disabled={inspectMutation.isPending} onClick={() => inspectReceipt && setDispositions(allLines(inspectReceipt, false))}>
            {t('rejectAll')}
          </Button>
          <Button variant="outlined" onClick={() => inspectMutation.mutate(dispositions)} disabled={inspectMutation.isPending}>
            {t('completeInspection')}
          </Button>
          <Button
            variant="contained"
            color="success"
            disabled={inspectMutation.isPending}
            onClick={() => {
              if (!inspectReceipt) return;
              const all = allLines(inspectReceipt, true);
              setDispositions(all);
              inspectMutation.mutate(all);
            }}
          >
            {inspectMutation.isPending ? <CircularProgress size={20} /> : t('acceptAll')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>
    </Box>
  );
}
