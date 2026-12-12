import { findLine, billableQuantity } from '@hospital-erp/shared';
import { useState, useMemo, useRef, useEffect } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { useTheme } from '@mui/material/styles';
import {
  Box,
  Typography,
  Button,
  Card,
  TablePagination,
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
  Accordion,
  AccordionSummary,
  AccordionDetails,
  Collapse,
  Checkbox,
} from '@mui/material';
import ResponsiveDialog from '../components/ResponsiveDialog';
import PurchaseTexts from '../components/PurchaseTexts';
import StalledChip from '../components/StalledChip';
import { DetailSection, DetailField } from '../components/DetailSection';
import ApprovalStepsDisplay from '../components/ApprovalStepsDisplay';
import {
  Add as AddIcon,
  Search as SearchIcon,
  Check as CheckIcon,
  Close as CloseIcon,
  Edit as EditIcon,
  ExpandMore as ExpandMoreIcon,
  Download as DownloadIcon,
  Delete as DeleteIcon,
  Timeline as TimelineIcon,
  Share as ShareIcon,
  PictureAsPdf as PdfIcon,
} from '@mui/icons-material';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import CopyText from '../components/CopyText';
import ApprovalTiming from '../components/ApprovalTiming';
import VendorAutocomplete from '../components/VendorAutocomplete';
import { QuotationStatus, GST_RATES, ApprovalStatus, isAdminRole, canFinalizeQuotation, lineKey } from '@hospital-erp/shared';
import PriceFlag, { usePriceCheck } from '../components/PriceFlag';
import CatalogLineFields from '../components/CatalogLineFields';
import { useMaterialCatalog } from '../components/MaterialAutocomplete';
import { formatCurrency, formatDate, STATUS_COLORS, QTY_UNIT_OPTIONS, enumLabel, unitLabel } from '../utils/enumOptions';
import ItemsGist from '../components/ItemsGist';
import { useTranslation, Trans } from 'react-i18next';
import { num, gstMult, toIncGst, toPreTax, round2 } from '../utils/taxCalc';
import api, { extractErrorMessage } from '../config/api';
import { patchRow, pendingProps, removeRow, useOptimistic } from '../utils/optimistic';
import { useAuthStore } from '../stores/authStore';
import { useDeepLinkRow } from '../hooks/useDeepLinkRow';
import { useActiveRecord } from '../hooks/useActiveRecord';
import AcknowledgementCheckbox from '../components/AcknowledgementCheckbox';
import ApprovalActionDialog from '../components/ApprovalActionDialog';
import OcrAutoFill, { type OcrQuotationData } from '../components/OcrAutoFill';
import RefreshButton from '../components/RefreshButton';
import QuotationTimelineDialog from '../components/QuotationTimelineDialog';
import { useApprovalDeepLink } from '../utils/useApprovalDeepLink';
import CommentsButton from '../components/CommentsButton';
import LinkedFiles from '../components/LinkedFiles';
import FilePicker from '../components/FilePicker';
import { useToast } from '../components/ToastProvider';
import { AccountTree as CombinedIcon } from '@mui/icons-material';
import { useCreateReview } from '../components/CreateReview';
import ItemNameEdit from '../components/ItemNameEdit';

interface QuotationItem {
  id?: string;
  materialName: string;
  /** Item catalog link + spec (from the request line); same item + spec = same line. */
  itemId?: string | null;
  specification?: string | null;
  quantity: number | string;
  unit?: string | null;
  unitPrice: string | number;
  amount: number | string;
  gstRate: number;
}

// MPR-requested quantity for the material this line item was raised for
// (populated only when the quotation is being created against an MPR),
// keyed by lower-cased material name — used to show the requested-vs-quoted
// variance inline on each row.
type RequestedQtyMap = Record<string, { quantity: number; unit?: string | null }>;

interface VendorMaterial {
  id: string;
  name: string;
  unit?: string | null;
}

interface Vendor {
  id: string;
  name: string;
  vendorCode: string;
  materials: VendorMaterial[];
}

interface ApprovalStep {
  id: string;
  stepNumber: number;
  approverRole: string;
  status: string;
  approverUserId?: string | null;
  approverUser?: { id: string; name: string; role: string } | null;
  comments?: string | null;
  decidedAt?: string | null;
}

interface QuotationRow {
  id: string;
  quotationNumber: string;
  vendorId: string;
  vendor: { id: string; name: string; vendorCode: string; category?: string };
  date: string;
  createdAt: string;
  status: string;
  totalAmount: number;
  gstAmount: number;
  grandTotal: number;
  fileName?: string | null;
  filePath?: string | null;
  notes?: string | null;
  createdByUser: { id: string; name: string };
  items: QuotationItem[];
  mpr?: { id: string; mprNumber: string; technicalRequirements?: string | null; items: { materialName: string; quantity: number; unit?: string | null }[] } | null;
  approvalWorkflow?: {
    id: string;
    status: string;
    approvalPolicy?: string | null;
    currentStep: number;
    steps: ApprovalStep[];
  } | null;
}

// A quotation waits until one is finalized (picked); there is no approval process.
const WAITING_STATUSES: string[] = [QuotationStatus.SUBMITTED, QuotationStatus.UNDER_REVIEW, 'PENDING'];
const isWaiting = (status: string) => WAITING_STATUSES.includes(status);

export default function QuotationsPage() {
  const theme = useTheme();
  const { t } = useTranslation('quotations');
  const statusLabel = (status: string) =>
    isWaiting(status) ? t('statusWaiting')
      : status === QuotationStatus.APPROVED ? t('statusFinalized')
        : status === QuotationStatus.REJECTED ? t('statusNotSelected')
          : enumLabel(status);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(20);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const materialCatalog = useMaterialCatalog(createOpen || editOpen);
  const [editing, setEditing] = useState<QuotationRow | null>(null);
  const [reviseMode, setReviseMode] = useState(false);
  const [error, setError] = useState('');
  const [selectedVendorId, setSelectedVendorId] = useState('');
  const [lineItems, setLineItems] = useState<QuotationItem[]>([]);
  // Price check per line: last price paid for the same item + spec, and every vendor's price.
  const priceChecks = usePriceCheck(
    lineItems.map((i) => ({ itemId: i.itemId, materialName: i.materialName, specification: i.specification, unit: i.unit })),
    { quotationId: editing?.id },
  );
  const [selectedMaterialNames, setSelectedMaterialNames] = useState<Set<string>>(new Set());
  const [acknowledged, setAcknowledged] = useState(false);
  // Finalize ('approve') or close as not selected ('reject'); quotations have no approval steps.
  const [approvalAction, setApprovalAction] = useState<{ row: QuotationRow; action: 'approve' | 'reject' } | null>(null);
  // Cancel a finalized quotation (and its unapproved PO); reuses the reason dialog.
  const [cancelRow, setCancelRow] = useState<QuotationRow | null>(null);
  const [cancelError, setCancelError] = useState('');
  const toast = useToast();
  const [timelineRow, setTimelineRow] = useState<QuotationRow | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [quotationNotes, setQuotationNotes] = useState('');
  const [notesEditRow, setNotesEditRow] = useState<QuotationRow | null>(null);
  const [notesEditValue, setNotesEditValue] = useState('');
  const [pdfLoading, setPdfLoading] = useState(false);
  const [detailRows, setDetailRows] = useState<Set<string>>(new Set());
  const toggleDetails = (id: string) => setDetailRows((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const [expandedQuotationId, setExpandedQuotationId] = useState<string | null>(null);
  const createSubmissionLocked = useRef(false);
  const workTaskIdRef = useRef<string | null>(null);
  const mprIdRef = useRef<string | null>(null);
  const [mprNumber, setMprNumber] = useState<string | null>(null);
  const [requestedQtyMap, setRequestedQtyMap] = useState<RequestedQtyMap>({});
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Status changes show on the list at once and are undone if the server refuses.
  const { apply, undo, restore } = useOptimistic();
  const { user } = useAuthStore();
  const isAdmin = user ? isAdminRole(user.role) : false;

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['/quotations', page, pageSize, search, statusFilter],
    queryFn: async () => {
      const params: Record<string, unknown> = { page: page + 1, pageSize };
      if (search) params.search = search;
      if (statusFilter) params.status = statusFilter;
      const response = await api.get('/quotations', { params });
      return response.data;
    },
    refetchOnWindowFocus: 'always',
  });

  // ── Approval aging data (additive) — fetched separately to color rows ──
  // Based on ApprovalWorkflow.createdAt (when approval was requested), not
  // Quotation.createdAt. Does not modify any existing quotation logic.
  // Note: overdue push notifications are sent by the backend scheduler
  // (scheduler.service.ts), NOT by this frontend. This query is read-only
  // and only used for display (row colors + aging labels).
  const { data: agingData } = useQuery({
    queryKey: ['/quotations/approval-aging'],
    queryFn: async () => {
      const response = await api.get('/quotations/approval-aging');
      return response.data;
    },
    refetchInterval: 60000, // refresh every 60s so aging stays current
  });

  // Build a lookup map: quotationId → aging info
  const agingMap = new Map<string, { agingStatus: string; agingLabel: string }>(
    (agingData?.data ?? []).map((a: { id: string; agingStatus: string; agingLabel: string }) => [a.id, { agingStatus: a.agingStatus, agingLabel: a.agingLabel }])
  );


  const { data: selectedVendor } = useQuery<Vendor | null>({
    queryKey: ['/vendors', selectedVendorId],
    queryFn: async () => {
      if (!selectedVendorId) return null;
      const response = await api.get(`/vendors/${selectedVendorId}`);
      return response.data;
    },
    enabled: !!selectedVendorId,
  });

  const review = useCreateReview();
  const createMutation = useMutation({
    mutationFn: async () => {
      const filteredItems = lineItems
        .filter((i) => selectedMaterialNames.has(lineKey(i)))
        .map((i) => ({ materialName: i.materialName, itemId: i.itemId || undefined, specification: i.specification || undefined, quantity: i.quantity, unit: i.unit, unitPrice: i.unitPrice, amount: round2(toPreTax(i.amount, i.gstRate)), gstRate: i.gstRate }));
      const formData = new FormData();
      formData.append('vendorId', selectedVendorId);
      formData.append('items', JSON.stringify(filteredItems));
      formData.append('acknowledged', String(acknowledged));
      if (workTaskIdRef.current) formData.append('workTaskId', workTaskIdRef.current);
      if (mprIdRef.current) formData.append('mprId', mprIdRef.current);
      if (quotationNotes.trim()) formData.append('notes', quotationNotes.trim());
      if (selectedFile) formData.append('file', selectedFile);
      const response = await api.post('/quotations', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      return response.data;
    },
    onSuccess: () => {
      createSubmissionLocked.current = false;
      queryClient.invalidateQueries({ queryKey: ['/quotations'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['/work-tasks'] });
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      setCreateOpen(false);
      resetForm();
      // If raised from the Work tab, go back there after creating.
      if (workTaskIdRef.current) {
        navigate('/work');
        workTaskIdRef.current = null;
      }
    },
    onError: (err: unknown) => {
      createSubmissionLocked.current = false;
      setError(extractErrorMessage(err));
    },
  });

  const updateMutation = useMutation({
    mutationFn: async () => {
      const formData = new FormData();
      formData.append('items', JSON.stringify(lineItems.filter((i) => selectedMaterialNames.has(lineKey(i))).map((i) => ({ materialName: i.materialName, itemId: i.itemId || undefined, specification: i.specification || undefined, quantity: i.quantity, unit: i.unit, unitPrice: i.unitPrice, amount: round2(toPreTax(i.amount, i.gstRate)), gstRate: i.gstRate }))));
      if (quotationNotes.trim()) formData.append('notes', quotationNotes.trim());
      if (selectedFile) formData.append('file', selectedFile);
      const response = await api.patch(`/quotations/${editing!.id}`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/quotations'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['/pos'] });
      queryClient.invalidateQueries({ queryKey: ['/material-purchase-requests'] });
      setEditOpen(false);
      setEditing(null);
      resetForm();
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
  });

  // Admin-only: fully re-edit a quotation and resend it for approval with the
  // same quotation number (POST /quotations/:id/revise). Resets the approval
  // workflow to VERIFICATION with fresh pending steps.
  const reviseMutation = useMutation({
    mutationFn: async () => {
      const formData = new FormData();
      formData.append('vendorId', selectedVendorId);
      formData.append('items', JSON.stringify(lineItems.filter((i) => selectedMaterialNames.has(lineKey(i))).map((i) => ({ materialName: i.materialName, itemId: i.itemId || undefined, specification: i.specification || undefined, quantity: i.quantity, unit: i.unit, unitPrice: i.unitPrice, amount: round2(toPreTax(i.amount, i.gstRate)), gstRate: i.gstRate }))));
      if (quotationNotes.trim()) formData.append('notes', quotationNotes.trim());
      if (selectedFile) formData.append('file', selectedFile);
      const response = await api.post(`/quotations/${editing!.id}/revise`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/quotations'] });
      queryClient.invalidateQueries({ queryKey: ['/quotations/approval-aging'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
      setEditOpen(false);
      setEditing(null);
      setReviseMode(false);
      resetForm();
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
  });

  const updateNotesMutation = useMutation({
    mutationFn: async ({ id, notes }: { id: string; notes: string }) => {
      const response = await api.patch(`/quotations/${id}`, { notes });
      return response.data;
    },
    onSuccess: () => {
      setError('');
    },
    onMutate: ({ id, notes }) => {
      setNotesEditRow(null);
      setNotesEditValue('');
      return apply(['/quotations'], patchRow(id, { notes }));
    },
    onError: (err: unknown, _vars, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/quotations'] });
    },
  });

  const validateQuotationForm = (): boolean => {
    const items = lineItems.filter((item) => selectedMaterialNames.has(lineKey(item)));
    if (!selectedVendorId) {
      setError(t('errVendor'));
      return false;
    }
    if (items.length === 0) {
      setError(t('errAddMaterial'));
      return false;
    }
    if (items.some((item) => !item.materialName.trim() || !Number.isFinite(Number(item.quantity)) || Number(item.quantity) <= 0)) {
      setError(t('errMaterialQty'));
      return false;
    }
    if (items.some((item) => !Number.isFinite(Number(item.unitPrice)) || Number(item.unitPrice) < 0)) {
      setError(t('errUnitPrice'));
      return false;
    }
    if (!editOpen && !acknowledged) {
      setError(t('errAcknowledge'));
      return false;
    }
    if (selectedFile && (!['application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff'].includes(selectedFile.type) || selectedFile.size > 100 * 1024 * 1024)) {
      setError(t('errFile'));
      return false;
    }
    return true;
  };

  // Finalize: the quotation is approved and its PO is raised at once (waiting for approval).
  const approveMutation = useMutation({
    mutationFn: async ({ quotationId, comments }: { quotationId: string; comments?: string; acknowledged: true }) => {
      const response = await api.post(`/quotations/${quotationId}/finalize`, { comments });
      return response.data as { purchaseOrder?: { poNumber: string } | null; notSelected?: string[] };
    },
    onSuccess: (result) => {
      toast.success(result?.purchaseOrder ? t('finalizedWithPo', { po: result.purchaseOrder.poNumber }) : t('finalized'));
    },
    onMutate: ({ quotationId }) => {
      const saved = approvalAction;
      setApprovalAction(null);
      return apply(['/quotations'], patchRow(quotationId, { status: QuotationStatus.APPROVED })).then((snapshot) => ({ snapshot, saved }));
    },
    onError: (err: unknown, _vars, context) => {
      restore(context?.snapshot);
      setError(extractErrorMessage(err));
      setApprovalAction(context?.saved ?? null);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/quotations'] });
      queryClient.invalidateQueries({ queryKey: ['/quotations/approval-aging'] });
      queryClient.invalidateQueries({ queryKey: ['/pos'] });
      queryClient.invalidateQueries({ queryKey: ['/combined-records'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: async ({ quotationId, reason }: { quotationId: string; reason: string }) => {
      const response = await api.post(`/quotations/${quotationId}/cancel`, { reason });
      return response.data;
    },
    onSuccess: () => {
      toast.success(t('cancelled'));
    },
    onMutate: ({ quotationId }) => {
      const saved = cancelRow;
      setCancelRow(null);
      return apply(['/quotations'], patchRow(quotationId, { status: QuotationStatus.CANCELLED })).then((snapshot) => ({ snapshot, saved }));
    },
    onError: (err: unknown, _vars, context) => {
      restore(context?.snapshot);
      setCancelError(extractErrorMessage(err));
      setCancelRow(context?.saved ?? null);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/quotations'] });
      queryClient.invalidateQueries({ queryKey: ['/pos'] });
      queryClient.invalidateQueries({ queryKey: ['/combined-records'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
    },
  });

  const rejectMutation = useMutation({
    mutationFn: async ({ quotationId, reason, acknowledged }: { quotationId: string; reason: string; acknowledged: true }) => {
      const response = await api.post(`/quotations/${quotationId}/reject`, { reason, acknowledged });
      return response.data;
    },
    onMutate: ({ quotationId }) => {
      const saved = approvalAction;
      setApprovalAction(null);
      return apply(['/quotations'], patchRow(quotationId, { status: QuotationStatus.REJECTED })).then((snapshot) => ({ snapshot, saved }));
    },
    onError: (err: unknown, _vars, context) => {
      restore(context?.snapshot);
      setError(extractErrorMessage(err));
      setApprovalAction(context?.saved ?? null);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/quotations'] });
      queryClient.invalidateQueries({ queryKey: ['/quotations/approval-aging'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
    },
  });

  const [deleteRow, setDeleteRow] = useState<QuotationRow | null>(null);
  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      await api.delete(`/quotations/${id}`);
    },
    onMutate: (id) => {
      setDeleteRow(null);
      return apply(['/quotations'], removeRow(id));
    },
    onError: (err: unknown, _vars, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/quotations'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
    },
  });

  const rows: QuotationRow[] = data?.data ?? [];
  const pagination = data?.pagination ?? { page: 1, pageSize: 20, total: 0, totalPages: 0 };

  // Deep-link from global search: ?id=<quotationId> — filter to that quotation and highlight it
  const { highlightId, rowRef } = useDeepLinkRow<QuotationRow>('/quotations', rows, 'quotationNumber', (v) => { setSearch(v); setPage(0); });

  useEffect(() => {
    if (highlightId) setExpandedQuotationId(highlightId);
  }, [highlightId]);
  useActiveRecord('QUOTATION', expandedQuotationId, rows.find((r) => r.id === expandedQuotationId)?.quotationNumber);

  // Auto-open approval dialog when navigated from a push notification
  useApprovalDeepLink(rows, (row) => {
    if (canFinalize(row)) setApprovalAction({ row, action: 'approve' });
  });

  // Deep-link from the Work tab: ?create=true&workTaskId=xxx&vendorId=yyy
  // auto-opens the create dialog with the vendor pre-selected.
  // Deep-link from the MPR module: ?create=true&mprId=xxx&vendorId=yyy — same,
  // but also pre-fills the line items from the MPR's requested items and
  // keeps the requested quantities around to show a variance hint.
  useEffect(() => {
    if (searchParams.get('create') !== 'true') return;
    workTaskIdRef.current = searchParams.get('workTaskId');
    const preVendorId = searchParams.get('vendorId');
    const preMprId = searchParams.get('mprId');
    createSubmissionLocked.current = false;
    resetForm();
    if (preVendorId) setSelectedVendorId(preVendorId);
    if (preMprId) {
      mprIdRef.current = preMprId;
      api.get(`/material-purchase-requests/${preMprId}`).then((res) => {
        const mpr = res.data;
        setMprNumber(mpr.mprNumber);
        const qtyMap: RequestedQtyMap = {};
        const prefillItems: QuotationItem[] = (mpr.items ?? []).map((item: any) => {
          qtyMap[item.materialName.trim().toLowerCase()] = { quantity: Number(item.quantity), unit: item.unit };
          // Price entered on the MPR (optional) is the starting point; it stays editable.
          const rate = Number(item.estimatedRate) || 0;
          const gstRate = rate > 0 ? Number(item.gstRate ?? mpr.estimatedGstRate) || 0 : 0;
          return {
            materialName: item.materialName,
            itemId: item.itemId ?? null,
            specification: item.specification ?? null,
            quantity: item.quantity,
            unit: item.unit ?? 'nos',
            unitPrice: rate > 0 ? rate : '',
            amount: rate > 0 ? round2(billableQuantity(num(item.quantity), item.unit) * rate * gstMult(gstRate)) : 0,
            gstRate,
          };
        });
        setRequestedQtyMap(qtyMap);
        setLineItems(prefillItems);
        setSelectedMaterialNames(new Set(prefillItems.map((i) => lineKey(i))));
      }).catch(() => setError(t('errLoadMpr')));
    }
    setCreateOpen(true);
    // Clean the URL so a refresh doesn't re-trigger.
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const totalAmount = useMemo(
    () => lineItems.filter((i) => selectedMaterialNames.has(lineKey(i))).reduce((sum, i) => sum + toPreTax(i.amount, i.gstRate), 0),
    [lineItems, selectedMaterialNames]
  );
  const gstAmount = useMemo(
    () => lineItems
      .filter((i) => selectedMaterialNames.has(lineKey(i)))
      .reduce((sum, i) => sum + (num(i.amount) - toPreTax(i.amount, i.gstRate)), 0),
    [lineItems, selectedMaterialNames]
  );
  const grandTotal = totalAmount + gstAmount;

  function resetForm() {
    setSelectedVendorId('');
    setLineItems([]);
    setSelectedMaterialNames(new Set());
    setAcknowledged(false);
    setSelectedFile(null);
    setQuotationNotes('');
    setReviseMode(false);
    setError('');
    mprIdRef.current = null;
    setMprNumber(null);
    setRequestedQtyMap({});
  }

  function openCreate() {
    createSubmissionLocked.current = false;
    resetForm();
    setCreateOpen(true);
  }

  function handleCreateQuotation() {
    if (createSubmissionLocked.current || createMutation.isPending) return;
    if (!validateQuotationForm()) return;
    // checked with the person first; the double-click lock only starts once they confirm
    review(() => {
      if (createSubmissionLocked.current) return;
      createSubmissionLocked.current = true;
      setError('');
      createMutation.mutate();
    });
  }

  function openEdit(row: QuotationRow, forRevise = false) {
    setEditing(row);
    setReviseMode(forRevise);
    setSelectedVendorId(row.vendorId);
    setLineItems(row.items.map((i) => ({
      id: i.id,
      materialName: i.materialName,
      itemId: i.itemId ?? null,
      specification: i.specification ?? null,
      quantity: Number(i.quantity),
      unit: i.unit ?? 'nos',
      unitPrice: Number(i.unitPrice),
      amount: round2(toIncGst(i.amount, i.gstRate)),
      gstRate: Number(i.gstRate) || 0,
    })));
    setSelectedMaterialNames(new Set(row.items.map((item) => lineKey(item))));
    setSelectedFile(null);
    setQuotationNotes(row.notes ?? '');
    setError('');
    setEditOpen(true);
  }

  // Auto-populate line items from vendor materials when vendor is selected (create mode)
  useEffect(() => {
    if (!createOpen || !selectedVendor?.materials) return;
    const items = selectedVendor.materials.map((m) => ({
      materialName: m.name,
      quantity: 1,
      unit: m.unit ?? 'nos',
      unitPrice: 0,
      amount: 0,
      gstRate: 0,
    }));
    setLineItems(items);
    // All materials ticked by default
    setSelectedMaterialNames(new Set(selectedVendor.materials.map((m) => lineKey({ materialName: m.name }))));
  }, [selectedVendor, createOpen]);

  // In edit mode, merge in any vendor materials that were added after the quotation was created
  // so they appear as unticked rows the user can opt into.
  useEffect(() => {
    if (!editOpen || !selectedVendor?.materials) return;
    setLineItems((prev) => {
      const existingNames = new Set(prev.map((i) => i.materialName));
      const newItems = selectedVendor.materials
        .filter((m) => !existingNames.has(m.name))
        .map((m) => ({
          materialName: m.name,
          quantity: 1,
          unit: m.unit ?? 'nos',
          unitPrice: 0,
          amount: 0,
          gstRate: 0,
        }));
      if (newItems.length === 0) return prev;
      return [...prev, ...newItems];
    });
  }, [selectedVendor, editOpen]);

  function updateLineItem(index: number, field: keyof QuotationItem, value: string | number) {
    const updated = [...lineItems];
    const prev = updated[index];
    updated[index] = { ...prev, [field]: value };
    // item.amount is tax-INCLUSIVE in this dialog (preTax × (1 + gst%)).
    // qty/price change → recompute inc-GST amount; gstRate change → keep the
    // pre-tax base fixed and re-derive the inc-GST amount at the new rate.
    if (field === 'quantity' || field === 'unitPrice') {
      updated[index].amount = round2(billableQuantity(num(updated[index].quantity), updated[index].unit) * num(updated[index].unitPrice) * gstMult(updated[index].gstRate));
    } else if (field === 'gstRate') {
      updated[index].amount = round2(toPreTax(prev.amount, prev.gstRate) * gstMult(value));
    }
    setLineItems(updated);
  }

  // GST rate options for the dropdown
  const gstRateOptions = GST_RATES;

  /** Project Head, Head of Construction, Admin 1, Admin 2 or a super admin may pick a waiting quotation. */
  function canFinalize(row: QuotationRow): boolean {
    if (!user || !canFinalizeQuotation(user.role, user.extraPermissions)) return false;
    const wfStatus = row.approvalWorkflow?.status;
    if (wfStatus === ApprovalStatus.APPROVED || wfStatus === ApprovalStatus.REJECTED) return false;
    return isWaiting(row.status);
  }


  function downloadQuotationPDF(quotationId: string, quotationNumber: string) {
    const token = localStorage.getItem('firebaseToken');
    const url = `${api.defaults.baseURL}/quotations/${quotationId}/pdf?_t=${Date.now()}`;
    fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => res.blob())
      .then((blob) => {
        const objUrl = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = `${quotationNumber}.pdf`;
        a.click();
        window.URL.revokeObjectURL(objUrl);
      })
      .catch(() => setError(t('errPdf')));
  }

  function previewQuotationPDF(quotationId: string) {
    if (pdfLoading) return;
    setPdfLoading(true);
    const token = localStorage.getItem('firebaseToken');
    const url = `${api.defaults.baseURL}/quotations/${quotationId}/pdf?_t=${Date.now()}`;
    const newWindow = window.open('', '_blank');
    if (newWindow) {
      newWindow.document.write(`<html><head><title>${t('pdfLoadingTitle')}</title></head><body style="display:flex;align-items:center;justify-content:center;height:100vh;margin:0;font-family:sans-serif;"><div style="text-align:center;"><div style="border:4px solid #f3f3f3;border-top:4px solid #1976d2;border-radius:50%;width:40px;height:40px;animation:spin 1s linear infinite;margin:0 auto 16px;"></div><style>@keyframes spin{0%{transform:rotate(0)}100%{transform:rotate(360deg)}}</style><p>${t('pdfLoadingText')}</p></div></body></html>`);
    }
    fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => res.blob())
      .then((blob) => {
        const objUrl = window.URL.createObjectURL(blob);
        if (newWindow && !newWindow.closed) {
          newWindow.location.href = objUrl;
        } else {
          window.open(objUrl, '_blank');
        }
      })
      .catch(() => {
        if (newWindow && !newWindow.closed) newWindow.close();
        setError(t('errPreview'));
      })
      .finally(() => setPdfLoading(false));
  }

  async function handleShareWhatsApp(row: QuotationRow) {
    // Build a text summary of the quotation
    const materials = row.items?.map((i) => `  • ${i.materialName} — ${i.quantity}${i.unit ? ` ${i.unit}` : ''} @ ${formatCurrency(Number(i.unitPrice))} + GST ${num(i.gstRate)}% (${formatCurrency(Number(i.amount) * num(i.gstRate) / 100)}) = ${formatCurrency(toIncGst(i.amount, i.gstRate))}`).join('\n') ?? '';
    const text = [
      `*Quotation ${row.quotationNumber}*`,
      `Vendor: ${row.vendor?.vendorCode} - ${row.vendor?.name ?? '—'}`,
      row.vendor?.category ? `Category: ${enumLabel(row.vendor.category)}` : '',
      `Date: ${formatDate(row.date)}`,
      materials ? `Materials:\n${materials}` : '',
      `Total: ${formatCurrency(row.totalAmount)}`,
      `GST: ${formatCurrency(row.gstAmount)}`,
      `Grand Total: ${formatCurrency(row.grandTotal)}`,
      `Status: ${row.status.replace(/_/g, ' ')}`,
    ].filter(Boolean).join('\n');

    // If there's an attached file, try to share it via Web Share API (mobile)
    if (row.filePath) {
      try {
        const res = await api.get(`/quotations/${row.id}/file`, { responseType: 'blob' });
        const file = new File([res.data], row.fileName ?? 'quotation', { type: res.data.type });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({
            text,
            files: [file],
            title: `Quotation ${row.quotationNumber}`,
          });
          return;
        }
      } catch {
        // File fetch/share failed — fall through to text-only share
      }
    }

    // No file or file share not supported → share text only
    if (navigator.share) {
      try {
        await navigator.share({ text, title: `Quotation ${row.quotationNumber}` });
      } catch {
        // User cancelled — no action needed
      }
    } else {
      // Desktop fallback: open WhatsApp Web with pre-filled text
      window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
    }
  }

  function handleOcrExtract(data: OcrQuotationData) {
    if (data.lineItems.length > 0) {
      const vendorMaterialsLower = new Set(
        (selectedVendor?.materials ?? []).map((m) => m.name.toLowerCase())
      );
      const existingNamesLower = new Set(lineItems.map((i) => i.materialName.toLowerCase()));

      // Update existing items that match OCR items
      const matched = new Set<string>();
      const updatedItems = lineItems.map((item) => {
        const ocrMatch = data.lineItems.find(
          (o) => o.materialName.toLowerCase() === item.materialName.toLowerCase()
        );
        if (ocrMatch) {
          matched.add(item.materialName.toLowerCase());
          const qty = Number(ocrMatch.quantity) || item.quantity;
          const price = Number(ocrMatch.unitPrice) || item.unitPrice;
          return { ...item, quantity: qty, unitPrice: price, amount: billableQuantity(qty, item.unit) * Number(price) };
        }
        // Also try partial match (OCR may have slightly different name)
        const partialMatch = data.lineItems.find((o) => {
          const ocrLower = o.materialName.toLowerCase();
          const itemLower = item.materialName.toLowerCase();
          return ocrLower.includes(itemLower) || itemLower.includes(ocrLower);
        });
        if (partialMatch) {
          matched.add(item.materialName.toLowerCase());
          const qty = Number(partialMatch.quantity) || item.quantity;
          const price = Number(partialMatch.unitPrice) || item.unitPrice;
          return { ...item, quantity: qty, unitPrice: price, amount: billableQuantity(qty, item.unit) * Number(price) };
        }
        return item;
      });

      // Add OCR items that don't match any existing line item as NEW items
      const newItems: QuotationItem[] = [];
      data.lineItems.forEach((o) => {
        const ocrLower = o.materialName.toLowerCase();
        const isMatched = matched.has(ocrLower) || existingNamesLower.has(ocrLower) || vendorMaterialsLower.has(ocrLower);
        if (!isMatched && o.materialName.trim()) {
          const qty = Number(o.quantity) || 1;
          const price = Number(o.unitPrice) || 0;
          newItems.push({
            materialName: o.materialName,
            quantity: qty,
            unitPrice: price,
            amount: qty * price,
            gstRate: 0,
          });
        }
      });

      const allItems = [...updatedItems, ...newItems];
      setLineItems(allItems);

      // Select all matched + new items
      const allSelected = new Set<string>();
      matched.forEach((name) => allSelected.add(name));
      newItems.forEach((item) => allSelected.add(lineKey(item)));
      updatedItems.forEach((item) => { if (matched.has(item.materialName.toLowerCase())) allSelected.add(lineKey(item)); });
      // Also keep previously selected items
      selectedMaterialNames.forEach((name) => {
        if (allItems.some((i) => lineKey(i) === name)) {
          allSelected.add(name);
        }
      });
      setSelectedMaterialNames(allSelected);

      if (newItems.length > 0) {
        setError(t('ocrExtracted', { n: newItems.length }));
      }
    }
    if (data.vendorId) {
      setSelectedVendorId(data.vendorId);
    }
  }

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, flexWrap: 'wrap' }}>
        <Typography variant="h5" fontWeight={600} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' } }}>{t('title')}</Typography>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', justifyContent: { xs: 'flex-end', md: 'flex-end' }, width: { xs: '100%', md: 'auto' } }}>
          <RefreshButton onClick={() => refetch()} />
          <Button variant="contained" startIcon={<AddIcon />} onClick={openCreate}>{t('add')}</Button>
        </Box>
      </Box>

      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}

      <Card>
        <Box sx={{ p: 2, display: 'flex', gap: 2, flexWrap: 'wrap' }}>
          <TextField
            size="small"
            placeholder={t('searchPlaceholder')}
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(0); }}
            InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
            sx={{ width: { xs: '100%', sm: 300 } }}
          />
          <TextField select size="small" label={t('status')} value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setPage(0); }} sx={{ width: { xs: '100%', sm: 180 } }}>
            <MenuItem value="">{t('all')}</MenuItem>
            {Object.values(QuotationStatus).map((s) => <MenuItem key={s} value={s}>{enumLabel(s)}</MenuItem>)}
          </TextField>
        </Box>

        {/* Quotation cards — compact label/value layout, no horizontal scroll */}
        {isLoading ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={32} /></Box>
        ) : rows.length === 0 ? (
          <Box sx={{ textAlign: 'center', py: 4 }}><Typography color="text.secondary">{t('noneFound')}</Typography></Box>
        ) : (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            {rows.map((row) => {
              const finalizable = canFinalize(row);
              const aging = agingMap.get(row.id);
              const agingStatus = aging?.agingStatus ?? 'NORMAL';
              const agingLabel = aging?.agingLabel ?? '';

              // Effective status: if the approval workflow is APPROVED/REJECTED
              // but the quotation status hasn't caught up yet (stale data),
              // use the workflow status for display so the row immediately
              // turns green (approved) or gray (rejected).
              // DELETED status is always preserved — never override it.
              const wfStatus = row.approvalWorkflow?.status;
              const effectiveStatus =
                row.status === QuotationStatus.DELETED ? QuotationStatus.DELETED :
                wfStatus === ApprovalStatus.APPROVED && row.status !== QuotationStatus.CONVERTED_TO_PO
                  ? QuotationStatus.APPROVED
                  : wfStatus === ApprovalStatus.REJECTED
                    ? QuotationStatus.REJECTED
                    : row.status;

              // If the effective status is APPROVED/REJECTED, override the
              // aging status so the chip color and row background are correct
              // even when the aging endpoint hasn't refreshed yet.
              const displayAgingStatus =
                effectiveStatus === QuotationStatus.DELETED ? 'DELETED' :
                effectiveStatus === QuotationStatus.APPROVED ? 'APPROVED' :
                effectiveStatus === QuotationStatus.REJECTED ? 'REJECTED' :
                agingStatus;

              const rowBg =
                displayAgingStatus === 'OVERDUE' ? (theme.palette.mode === 'dark' ? 'rgba(127, 29, 29, 0.45)' : '#ffebee') :
                displayAgingStatus === 'ATTENTION' ? (theme.palette.mode === 'dark' ? 'rgba(120, 53, 15, 0.4)' : '#fff3e0') :
                highlightId === row.id ? (theme.palette.mode === 'dark' ? 'rgba(255, 202, 40, 0.14)' : 'warning.light') :
                'background.paper';


              return (
                <Accordion
                  key={row.id}
                  {...pendingProps(row)}
                  ref={rowRef(row.id)}
                  expanded={expandedQuotationId === row.id}
                  onChange={(_event, expanded) => setExpandedQuotationId(expanded ? row.id : null)}
                  sx={{
                    mb: 1,
                    bgcolor: rowBg,
                    color: 'text.primary',
                    border: '1px solid',
                    borderColor: highlightId === row.id ? 'primary.main' : 'divider',
                    borderRadius: 1,
                    overflow: 'hidden',
                    '&:before': { display: 'none' },
                    '&:hover': { borderColor: 'primary.main' },
                  }}
                >
                  <AccordionSummary
                    expandIcon={<ExpandMoreIcon />}
                    sx={{ minHeight: 52, '&.Mui-expanded': { minHeight: 52 }, '& .MuiAccordionSummary-content': { my: 1, '&.Mui-expanded': { my: 1 } } }}
                  >
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, flex: 1 }}>
                      <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0, flexWrap: 'wrap' }}>
                        <CopyText text={row.quotationNumber} sx={{ fontSize: { xs: '0.9rem', sm: '0.95rem' } }} />
                        <Typography component="span" noWrap sx={{ fontSize: { xs: '0.82rem', sm: '0.9rem' }, minWidth: 0, flexShrink: 1 }}>
                          {row.vendor?.name ?? '—'}
                        </Typography>
                      </Box>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                        <Chip
                          label={statusLabel(effectiveStatus)}
                          size="small"
                          color={isWaiting(effectiveStatus) ? 'warning' : effectiveStatus === QuotationStatus.APPROVED ? 'success' : STATUS_COLORS[effectiveStatus] ?? 'default'}
                        />
                        <StalledChip type="QUOTATION" id={row.id} />
                        <Typography component="span" sx={{ fontWeight: 700, fontSize: '0.9rem' }}>{formatCurrency(row.grandTotal)}</Typography>
                        {agingLabel && displayAgingStatus !== 'APPROVED' && displayAgingStatus !== 'REJECTED' && (
                          <Typography variant="caption" sx={{ color: displayAgingStatus === 'OVERDUE' ? 'error.main' : (theme.palette.mode === 'dark' ? 'warning.main' : 'warning.dark'), fontWeight: displayAgingStatus === 'OVERDUE' ? 700 : 500 }}>
                            {agingLabel}
                          </Typography>
                        )}
                      </Box>
                      <PurchaseTexts description={row.notes} requirements={row.mpr?.technicalRequirements} />
                      {(row.items ?? []).length > 0 && (
                        <Typography variant="caption" color="text.secondary" noWrap>
                          {(row.items ?? []).slice(0, 2).map((i) => `${i.materialName} × ${i.quantity}${i.unit ? ' ' + i.unit : ''}`).join(', ')}
                          {(row.items ?? []).length > 2 ? ` +${(row.items ?? []).length - 2}` : ''}
                        </Typography>
                      )}
                    </Box>
                  </AccordionSummary>
                  <AccordionDetails sx={{ borderTop: '1px solid', borderColor: 'divider', bgcolor: 'background.paper', color: 'text.primary', p: 1.25 }}>
                    <Box sx={{ minWidth: 0 }}>
                  {/* Key facts — only what people look for first (vendor and status are in the header) */}
                  <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', sm: 'repeat(3, 1fr)' }, gap: 1, mb: 1 }}>
                    <Box>
                      <Typography variant="caption" color="text.secondary">{t('grandTotal')}</Typography>
                      <Typography sx={{ fontWeight: 700 }}>{formatCurrency(row.grandTotal)}</Typography>
                    </Box>
                    <Box>
                      <Typography variant="caption" color="text.secondary">{t('quotationDate')}</Typography>
                      <Typography sx={{ fontWeight: 600 }}>{formatDate(row.date)}</Typography>
                    </Box>
                    {row.mpr && (
                      <Box>
                        <Typography variant="caption" color="text.secondary">{t('requestNo')}</Typography>
                        <Typography sx={{ fontWeight: 600 }}><CopyText text={row.mpr.mprNumber} /></Typography>
                      </Box>
                    )}
                  </Box>

                  <Box sx={{ mb: 1 }}><ApprovalTiming startedAt={row.createdAt} workflow={row.approvalWorkflow} /></Box>

                  {/* Materials — simple list: material, qty, rate, amount */}
                  {row.items && row.items.length > 0 && <ItemsGist items={row.items} max={50} />}

                  {/* Main actions — the rest live under More details */}
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, mt: 1, pt: 1, borderTop: '1px solid', borderColor: 'divider' }}>
                    <Button size="small" variant="outlined" startIcon={pdfLoading ? <CircularProgress size={16} /> : <PdfIcon />} onClick={() => previewQuotationPDF(row.id)} disabled={pdfLoading}>{t('open')}</Button>
                    <Button size="small" variant="outlined" startIcon={<TimelineIcon />} onClick={() => setTimelineRow(row)}>{t('view')}</Button>
                    <CommentsButton entityType="QUOTATION" entityId={row.id} entityLabel={row.quotationNumber} url="/quotations" />
                    <Button size="small" variant="outlined" startIcon={<ShareIcon />} onClick={() => handleShareWhatsApp(row)}>{t('share')}</Button>
                    {effectiveStatus !== QuotationStatus.DELETED && (
                      <>
                        {row.mpr && (effectiveStatus === QuotationStatus.APPROVED || effectiveStatus === QuotationStatus.CONVERTED_TO_PO) && row.items.some((i) => Number(i.unitPrice) <= 0) && (
                          <Button size="small" variant="contained" color="warning" startIcon={<EditIcon />} onClick={() => openEdit(row)}>{t('enterPrices')}</Button>
                        )}
                        {finalizable && (
                          <>
                            <Button size="small" variant="contained" color="success" startIcon={<CheckIcon />} onClick={() => setApprovalAction({ row, action: 'approve' })}>{t('finalize')}</Button>
                            <Button size="small" color="error" startIcon={<CloseIcon />} onClick={() => setApprovalAction({ row, action: 'reject' })}>{t('notSelected')}</Button>
                          </>
                        )}
                      </>
                    )}
                  </Box>

                  <Button size="small" sx={{ mt: 1, px: 0.5 }} onClick={() => toggleDetails(row.id)} endIcon={<ExpandMoreIcon sx={{ transform: detailRows.has(row.id) ? 'rotate(180deg)' : 'none', transition: 'transform .2s' }} />}>
                    {detailRows.has(row.id) ? t('lessDetails') : t('moreDetails')}
                  </Button>
                  <Collapse in={detailRows.has(row.id)} unmountOnExit>
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 1 }}>
                      <DetailSection title={t('sectionQuotation')}>
                        <DetailField label={t('quotationNo')}>{row.quotationNumber}</DetailField>
                        <DetailField label={t('vendor')}>{row.vendor?.vendorCode} - {row.vendor?.name ?? '—'}</DetailField>
                        <DetailField label={t('category')}>{row.vendor?.category ? enumLabel(row.vendor.category) : '—'}</DetailField>
                        <DetailField label={t('quotationDate')}>{formatDate(row.date)}</DetailField>
                        <DetailField label={t('generatedOn')}>{formatDate(row.createdAt)}</DetailField>
                        <DetailField label={t('createdBy')}>{row.createdByUser?.name ?? '—'}</DetailField>
                      </DetailSection>

                      <DetailSection title={t('sectionAmounts')}>
                        <DetailField label={t('total')}>{formatCurrency(row.totalAmount)}</DetailField>
                        <DetailField label={t('gst')}>{formatCurrency(row.gstAmount)}</DetailField>
                        <DetailField label={t('grandTotal')}>{formatCurrency(row.grandTotal)}</DetailField>
                      </DetailSection>

                      {row.items && row.items.length > 0 && (
                        <DetailSection title={row.mpr ? t('materialsMpr', { n: row.mpr.mprNumber }) : t('materials')} single>
                          <Box sx={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch', mx: -0.5, px: 0.5 }}>
                          <Box component="table" sx={{ width: '100%', minWidth: 430, borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                            <Box component="thead">
                              <Box component="tr" sx={{ borderBottom: '1px solid', borderColor: 'divider' }}>
                                <Box component="th" sx={{ textAlign: 'left', py: 0.25, px: 0.5, fontWeight: 600, fontSize: '0.7rem', color: 'text.secondary', textTransform: 'uppercase' }}>{t('colMaterial')}</Box>
                                {row.mpr && (
                                  <Box component="th" sx={{ textAlign: 'right', py: 0.25, px: 0.5, fontWeight: 600, fontSize: '0.7rem', color: 'text.secondary', textTransform: 'uppercase' }}>{t('colRequested')}</Box>
                                )}
                                <Box component="th" sx={{ textAlign: 'right', py: 0.25, px: 0.5, fontWeight: 600, fontSize: '0.7rem', color: 'text.secondary', textTransform: 'uppercase' }}>{t('colQty')}</Box>
                                <Box component="th" sx={{ textAlign: 'right', py: 0.25, px: 0.5, fontWeight: 600, fontSize: '0.7rem', color: 'text.secondary', textTransform: 'uppercase' }}>{t('colUnitPrice')}</Box>
                                <Box component="th" sx={{ textAlign: 'right', py: 0.25, px: 0.5, fontWeight: 600, fontSize: '0.7rem', color: 'text.secondary', textTransform: 'uppercase' }}>{t('colGst')}</Box>
                                <Box component="th" sx={{ textAlign: 'right', py: 0.25, px: 0.5, fontWeight: 600, fontSize: '0.7rem', color: 'text.secondary', textTransform: 'uppercase' }}>{t('colAmountInc')}</Box>
                              </Box>
                            </Box>
                            <Box component="tbody">
                              {row.items.map((item, i) => {
                                const requested = findLine(row.mpr?.items ?? [], item);
                                const qtyDiff = requested ? num(item.quantity) - Number(requested.quantity) : 0;
                                return (
                                <Box key={i} component="tr" sx={{ borderBottom: '1px solid', borderColor: 'action.hover', '&:last-child': { borderBottom: 'none' } }}>
                                  <Box component="td" sx={{ py: 0.25, px: 0.5, fontWeight: 600, fontSize: '0.8rem' }}>{item.materialName}<ItemNameEdit itemId={item.itemId} specification={item.specification} /></Box>
                                  {row.mpr && (
                                    <Box component="td" sx={{ py: 0.25, px: 0.5, textAlign: 'right', fontSize: '0.8rem', whiteSpace: 'nowrap', color: !requested ? 'text.disabled' : qtyDiff !== 0 ? 'warning.main' : 'success.main' }}>
                                      {requested ? `${requested.quantity}${requested.unit ? ` ${requested.unit}` : ''}${qtyDiff !== 0 ? ` (${qtyDiff > 0 ? '+' : ''}${round2(qtyDiff)})` : ''}` : '—'}
                                    </Box>
                                  )}
                                  <Box component="td" sx={{ py: 0.25, px: 0.5, textAlign: 'right', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{item.quantity}{item.unit ? ` ${item.unit}` : ''}</Box>
                                  <Box component="td" sx={{ py: 0.25, px: 0.5, textAlign: 'right', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{formatCurrency(Number(item.unitPrice))}</Box>
                                  <Box component="td" sx={{ py: 0.25, px: 0.5, textAlign: 'right', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{num(item.gstRate)}% ({formatCurrency(Number(item.amount) * num(item.gstRate) / 100)})</Box>
                                  <Box component="td" sx={{ py: 0.25, px: 0.5, textAlign: 'right', fontWeight: 600, fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{formatCurrency(toIncGst(item.amount, item.gstRate))}</Box>
                                </Box>
                                );
                              })}
                            </Box>
                          </Box>
                          </Box>
                        </DetailSection>
                      )}

                      {row.approvalWorkflow && (
                        <DetailSection title={t('approvalStatus')} single>
                          <ApprovalStepsDisplay steps={row.approvalWorkflow.steps} />
                        </DetailSection>
                      )}

                      {expandedQuotationId === row.id && (
                        <DetailSection title={t('sectionFiles')} single>
                          <LinkedFiles recordType="QUOTATION" recordId={row.id} />
                        </DetailSection>
                      )}

                      {effectiveStatus !== QuotationStatus.DELETED && (
                        <DetailSection title={t('sectionActions')} single>
                          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
                            <Button size="small" startIcon={<DownloadIcon />} onClick={() => downloadQuotationPDF(row.id, row.quotationNumber)}>{t('downloadPdf')}</Button>
                            {!(row.mpr && (effectiveStatus === QuotationStatus.APPROVED || effectiveStatus === QuotationStatus.CONVERTED_TO_PO) && row.items.some((i) => Number(i.unitPrice) <= 0)) && (
                              isAdmin && effectiveStatus !== QuotationStatus.CONVERTED_TO_PO && effectiveStatus !== QuotationStatus.APPROVED ? (
                                <Button size="small" startIcon={<EditIcon />} onClick={() => openEdit(row, true)}>{t('reEditResend')}</Button>
                              ) : effectiveStatus === QuotationStatus.SUBMITTED || effectiveStatus === QuotationStatus.UNDER_REVIEW ? (
                                <Button size="small" startIcon={<EditIcon />} onClick={() => openEdit(row)}>{t('edit')}</Button>
                              ) : (
                                <Button size="small" startIcon={<EditIcon />} onClick={() => openEdit(row)}>{t('edit')}</Button>
                              )
                            )}
                            <Button size="small" startIcon={<CombinedIcon />} onClick={() => navigate(`/combined-records?type=quotation&id=${row.id}`)}>{t('openCombined')}</Button>
                            {(effectiveStatus === QuotationStatus.APPROVED || effectiveStatus === QuotationStatus.CONVERTED_TO_PO) && (
                              <Button size="small" color="error" startIcon={<CloseIcon />} onClick={() => { setCancelError(''); setCancelRow(row); }}>{t('cancelQuotation')}</Button>
                            )}
                            {effectiveStatus !== QuotationStatus.APPROVED && effectiveStatus !== QuotationStatus.CONVERTED_TO_PO && (
                              <Button size="small" color="error" startIcon={<DeleteIcon />} onClick={() => setDeleteRow(row)}>{t('delete')}</Button>
                            )}
                          </Box>
                        </DetailSection>
                      )}
                    </Box>
                  </Collapse>
                    </Box>
                  </AccordionDetails>
                </Accordion>
              );
            })}
          </Box>
        )}

        <TablePagination
          component="div"
          count={pagination.total}
          page={page}
          onPageChange={(_e, p) => setPage(p)}
          rowsPerPage={pageSize}
          onRowsPerPageChange={(e) => { setPageSize(parseInt(e.target.value, 10)); setPage(0); }}
          rowsPerPageOptions={[10, 20, 50]}
          sx={{ '& .MuiTablePagination-toolbar': { flexWrap: 'wrap' } }}
        />
      </Card>

      {/* Create / Edit Dialog */}
      <ResponsiveDialog open={createOpen || editOpen} onClose={() => { setCreateOpen(false); setEditOpen(false); setEditing(null); }} maxWidth="md" fullWidth sx={{ '& .MuiDialog-paper': { margin: { xs: 1 } } }}>
        <DialogTitle>{editOpen ? (reviseMode ? t('reviseTitle', { n: editing?.quotationNumber ?? '' }) : t('editTitle', { n: editing?.quotationNumber ?? '' })) : t('createTitle')}</DialogTitle>
        <DialogContent>
          {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
          {editOpen && reviseMode && (
            <Alert severity="info" sx={{ mb: 2 }}>
              {t('reviseInfo', { n: editing?.quotationNumber })}
            </Alert>
          )}
          {!editOpen && mprNumber && (
            <Alert severity="info" sx={{ mb: 2 }}>
              <Trans t={t} i18nKey="mprInfo" values={{ n: mprNumber }} components={{ b: <strong /> }} />
            </Alert>
          )}
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1, flexWrap: 'wrap' }}>
            {/* Vendor Selection */}
            <VendorAutocomplete
              label={t('vendorLabel')}
              value={selectedVendorId}
              onChange={(id) => {
                setSelectedVendorId(id);
                // A quotation for a material request keeps the requested items when another vendor is picked.
                if (!mprIdRef.current) { setLineItems([]); setSelectedMaterialNames(new Set()); }
              }}
              disabled={editOpen && !reviseMode}
              required
            />

            {/* Materials / Line Items */}
            {selectedVendorId && (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Typography variant="body2" fontWeight={600}>{t('materialsTick')}</Typography>
                  <Button size="small" startIcon={<AddIcon />} onClick={() => {
                    const newItem: QuotationItem = { materialName: '', quantity: '', unit: 'nos', unitPrice: '', amount: 0, gstRate: 0 };
                    setLineItems([...lineItems, newItem]);
                    setSelectedMaterialNames(new Set([...selectedMaterialNames, lineKey(newItem)]));
                  }}>{t('addRow')}</Button>
                </Box>
                {selectedVendor?.materials?.length === 0 && lineItems.length === 0 && (
                  <Alert severity="info">{t('noVendorMaterials')}</Alert>
                )}
                {lineItems.map((item, index) => {
                  const checked = selectedMaterialNames.has(lineKey(item));
                  const isManualRow = !selectedVendor?.materials?.some((m) => m.name === item.materialName);
                  return (
                    <Box key={index} sx={{
                      display: 'flex',
                      flexDirection: { xs: 'column', sm: 'row' },
                      gap: 1,
                      alignItems: { xs: 'stretch', sm: 'center' },
                      py: { xs: 1, sm: 0 },
                      borderBottom: { xs: '1px solid', sm: 'none' },
                      borderColor: { xs: 'divider', sm: 'transparent' },
                    }}>
                      <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', minWidth: 0 }}>
                        <Checkbox
                          checked={checked}
                          onChange={(e) => {
                            const newSet = new Set(selectedMaterialNames);
                            if (e.target.checked) {
                              newSet.add(lineKey(item));
                            } else {
                              newSet.delete(lineKey(item));
                            }
                            setSelectedMaterialNames(newSet);
                          }}
                          size="small"
                          sx={{ flexShrink: 0 }}
                        />
                        {isManualRow ? (
                          // A row typed here picks from the shared item list (material + its own specs).
                          <Box sx={{ flex: 2, minWidth: 0 }}>
                            <CatalogLineFields
                              catalog={materialCatalog}
                              line={item}
                              label={t('material')}
                              minWidth={0}
                              onChange={(patch) => {
                                const before = lineKey(item);
                                const next = { ...item, ...patch, unit: patch.unit ?? item.unit };
                                setLineItems((prev) => prev.map((it, i) => (i === index ? next : it)));
                                // The tick follows the row when its item / spec changes.
                                if (selectedMaterialNames.has(before)) {
                                  const set = new Set(selectedMaterialNames);
                                  set.delete(before);
                                  set.add(lineKey(next));
                                  setSelectedMaterialNames(set);
                                }
                              }}
                            />
                          </Box>
                        ) : (
                          <TextField
                            label={t('material')}
                            value={item.materialName}
                            size="small"
                            disabled
                            helperText={item.specification || undefined}
                            sx={{ flex: 2, minWidth: 0 }}
                          />
                        )}
                        {isManualRow && (
                          <IconButton size="small" color="error" onClick={() => {
                            const updated = lineItems.filter((_, i) => i !== index);
                            setLineItems(updated);
                            const newSet = new Set(selectedMaterialNames);
                            newSet.delete(lineKey(item));
                            setSelectedMaterialNames(newSet);
                          }} title={t('removeRow')}>
                            <DeleteIcon fontSize="small" />
                          </IconButton>
                        )}
                      </Box>
                      <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', pl: { xs: 5.5, sm: 0 }, flexWrap: { xs: 'wrap', sm: 'nowrap' } }}>
                        <TextField
                          label={t('qty')}
                          type="text"
                          value={item.quantity}
                          onChange={(e) => updateLineItem(index, 'quantity', e.target.value.replace(/,/g, ''))}
                          inputMode="decimal"
                          inputProps={{ min: 0.01, step: 0.01 }}
                          size="small"
                          sx={{ flex: 1, minWidth: 0 }}
                          helperText={(() => {
                            const requested = requestedQtyMap[item.materialName.trim().toLowerCase()];
                            if (!requested) return undefined;
                            const diff = num(item.quantity) - requested.quantity;
                            if (diff === 0) return t('requestedQty', { q: requested.quantity });
                            return t('requestedQtyDiff', { q: requested.quantity, diff: `${diff > 0 ? '+' : ''}${round2(diff)}` });
                          })()}
                          FormHelperTextProps={{
                            sx: {
                              color: (() => {
                                const requested = requestedQtyMap[item.materialName.trim().toLowerCase()];
                                if (!requested) return undefined;
                                return num(item.quantity) - requested.quantity !== 0 ? 'warning.main' : 'success.main';
                              })(),
                            },
                          }}
                        />
                        <TextField
                          select
                          label={t('unit')}
                          value={item.unit ?? 'nos'}
                          onChange={(e) => updateLineItem(index, 'unit', e.target.value)}
                          size="small"
                          sx={{ flex: { xs: '1 1 100px', sm: '0 0 120px' }, minWidth: 100 }}
                        >
                          {QTY_UNIT_OPTIONS.map((opt) => (
                            <MenuItem key={opt.value} value={opt.value}>{unitLabel(opt.value)}</MenuItem>
                          ))}
                        </TextField>
                        <TextField
                          label={t('unitPrice')}
                          type="text"
                          value={item.unitPrice}
                          onChange={(e) => updateLineItem(index, 'unitPrice', e.target.value.replace(/,/g, ''))}
                          inputMode="decimal"
                          inputProps={{ min: 0, step: 0.01 }}
                          size="small"
                          sx={{ flex: 1, minWidth: 0 }}
                          helperText={<PriceFlag result={priceChecks[index] ?? null} rate={item.unitPrice} unit={item.unit} />}
                          FormHelperTextProps={{ component: 'div', sx: { mx: 0 } } as object}
                        />
                        <TextField
                          select
                          label={t('gstPct')}
                          value={item.gstRate}
                          onChange={(e) => updateLineItem(index, 'gstRate', Number(e.target.value))}
                          size="small"
                          sx={{ flex: { xs: '1 1 80px', sm: '0 0 150px' }, minWidth: 130 }}
                        >
                          {gstRateOptions.map((rate) => (
                            <MenuItem key={rate} value={rate}>{rate}% ({formatCurrency(toPreTax(item.amount, item.gstRate) * num(rate) / 100)})</MenuItem>
                          ))}
                        </TextField>
                        <TextField
                          label={t('amountInc')}
                          type="text"
                          value={item.amount}
                          onChange={(e) => updateLineItem(index, 'amount', e.target.value.replace(/,/g, ''))}
                          inputMode="decimal"
                          inputProps={{ min: 0, step: 0.01 }}
                          size="small"
                          sx={{ flex: 1, minWidth: 0 }}
                        />
                      </Box>
                    </Box>
                  );
                })}

                {/* Totals */}
                <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: { xs: 'stretch', sm: 'flex-end' }, gap: 1, mt: 1 }}>
                  <Typography variant="body2" sx={{ textAlign: { xs: 'left', sm: 'right' } }}>{t('totalLine')} <strong>{formatCurrency(totalAmount)}</strong></Typography>
                  <Typography variant="body2" sx={{ textAlign: { xs: 'left', sm: 'right' } }}>{t('gstAuto')} <strong>{formatCurrency(gstAmount)}</strong></Typography>
                  <Typography variant="body2" sx={{ textAlign: { xs: 'left', sm: 'right' } }}>{t('grandTotalLine')} <strong>{formatCurrency(grandTotal)}</strong></Typography>
                </Box>
              </Box>
            )}

            {!editOpen && (
              <AcknowledgementCheckbox
                checked={acknowledged}
                onChange={setAcknowledged}
                entityLabel={t('entityQuotation')}
              />
            )}

            {/* File Upload */}
            <Box>
              <FilePicker
                file={selectedFile}
                onChange={setSelectedFile}
                accept="image/*,application/pdf"
                startIcon={<AddIcon />}
                label={t('uploadPhotoPdf')}
                selectedLabel={selectedFile ? `✓ ${selectedFile.name}` : undefined}
              />
              {editing?.fileName && !selectedFile && (
                <Typography variant="caption" color="text.secondary" sx={{ ml: 1 }}>{t('currentFile', { n: editing.fileName })}</Typography>
              )}
              <OcrAutoFill
                file={selectedFile}
                documentType="QUOTATION"
                onExtract={handleOcrExtract}
                disabled={!selectedVendorId}
              />
              {!selectedVendorId && selectedFile && (
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                  {t('selectVendorFirst')}
                </Typography>
              )}
            </Box>

            {/* Description / Notes */}
            <TextField
              label={t('notesLabel')}
              value={quotationNotes}
              onChange={(e) => setQuotationNotes(e.target.value)}
              fullWidth
              size="small"
              multiline
              minRows={2}
              maxRows={4}
              placeholder={t('notesPlaceholder')}
              sx={{ mt: 2 }}
            />
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { setCreateOpen(false); setEditOpen(false); setEditing(null); resetForm(); }}>{t('cancel')}</Button>
          <Button
            variant="contained"
            onClick={editOpen
              ? () => { setError(''); if (validateQuotationForm()) (reviseMode ? reviseMutation.mutate() : updateMutation.mutate()); }
              : handleCreateQuotation}
            disabled={createMutation.isPending || updateMutation.isPending || reviseMutation.isPending || (!editOpen && (!acknowledged || createSubmissionLocked.current))}
          >
            {(createMutation.isPending || updateMutation.isPending || reviseMutation.isPending) ? <CircularProgress size={20} /> : editOpen ? (reviseMode ? t('updateResend') : t('update')) : t('create')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      <ApprovalActionDialog
        open={approvalAction !== null}
        action={approvalAction?.action ?? 'approve'}
        entityLabel={t('entityQuotationCap')}
        approveLabel={t('finalize')}
        rejectLabel={t('notSelected')}
        pending={approveMutation.isPending || rejectMutation.isPending}
        error={error}
        onClearError={() => setError('')}
        onClose={() => setApprovalAction(null)}
        onConfirm={(payload) => {
          if (!approvalAction) return;
          if (approvalAction.action === 'approve') {
            approveMutation.mutate({
              quotationId: approvalAction.row.id,
              comments: payload.comments,
              acknowledged: true,
            });
          } else {
            rejectMutation.mutate({
              quotationId: approvalAction.row.id,
              reason: payload.reason!,
              acknowledged: true,
            });
          }
        }}
      />

      <ApprovalActionDialog
        open={cancelRow !== null}
        action="reject"
        entityLabel={cancelRow?.quotationNumber ?? ''}
        rejectLabel={t('cancelQuotation')}
        pending={cancelMutation.isPending}
        error={cancelError}
        onClearError={() => setCancelError('')}
        onClose={() => setCancelRow(null)}
        onConfirm={(payload) => {
          if (!cancelRow) return;
          cancelMutation.mutate({ quotationId: cancelRow.id, reason: payload.reason! });
        }}
      />

      <ResponsiveDialog open={deleteRow !== null} onClose={() => setDeleteRow(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('deleteTitle')}</DialogTitle>
        <DialogContent>
          <Typography><Trans t={t} i18nKey="deleteConfirm" values={{ n: deleteRow?.quotationNumber }} components={{ b: <strong /> }} /></Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
            {t('deleteNote')}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeleteRow(null)}>{t('cancel')}</Button>
          <Button color="error" variant="contained" disabled={deleteMutation.isPending} onClick={() => deleteRow && deleteMutation.mutate(deleteRow.id)}>
            {deleteMutation.isPending ? <CircularProgress size={20} /> : t('delete')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      <QuotationTimelineDialog
        quotationId={timelineRow?.id ?? null}
        open={timelineRow !== null}
        onClose={() => setTimelineRow(null)}
      />

      {/* Edit Description/Notes only (for approved quotations) */}
      <ResponsiveDialog open={notesEditRow !== null} onClose={() => { setNotesEditRow(null); setNotesEditValue(''); }} maxWidth="sm" fullWidth>
        <DialogTitle>{t('editDescTitle', { n: notesEditRow?.quotationNumber })}</DialogTitle>
        <DialogContent>
          {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
          <TextField
            label={t('notesLabel')}
            value={notesEditValue}
            onChange={(e) => setNotesEditValue(e.target.value)}
            fullWidth
            multiline
            minRows={3}
            maxRows={6}
            placeholder={t('notesPlaceholder2')}
            sx={{ mt: 1 }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { setNotesEditRow(null); setNotesEditValue(''); }}>{t('cancel')}</Button>
          <Button
            variant="contained"
            disabled={updateNotesMutation.isPending}
            onClick={() => notesEditRow && updateNotesMutation.mutate({ id: notesEditRow.id, notes: notesEditValue.trim() })}
          >
            {updateNotesMutation.isPending ? <CircularProgress size={20} /> : t('save')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>
    </Box>
  );
}
