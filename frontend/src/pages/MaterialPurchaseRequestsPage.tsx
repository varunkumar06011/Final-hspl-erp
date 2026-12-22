import { billableQuantity } from '@hospital-erp/shared';
import { useState, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Box, Typography, Button, Chip, IconButton, DialogTitle, DialogContent, DialogActions,
  TextField, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Paper, CircularProgress,
  MenuItem, InputAdornment, Grid, Alert, ToggleButtonGroup, ToggleButton, Divider, Autocomplete, Tabs, Tab,
  Accordion, AccordionSummary, AccordionDetails, Pagination, Collapse,
} from '@mui/material';
import {
  ExpandMore as ExpandMoreIcon,
  Add as AddIcon,
  SwapHoriz as SwitchIcon,
  Delete as DeleteIcon,
  Edit as EditIcon,
  Download as DownloadIcon,
  PictureAsPdf as PdfIcon,
  Send as SendIcon,
  Close as CloseIcon,
  Search as SearchIcon,
  Check as CheckIcon,
  RequestQuote as QuotationIcon,
  ReceiptLong as ReceiptIcon,
  Balance as VarianceIcon,
  AccountTree as CombinedIcon,
} from '@mui/icons-material';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import VendorAutocomplete from '../components/VendorAutocomplete';
import PurchaseTexts from '../components/PurchaseTexts';
import StalledChip from '../components/StalledChip';
import { DetailSection, DetailField } from '../components/DetailSection';
import WaitingOn from '../components/WaitingOn';
import CopyText from '../components/CopyText';
import ApprovalTiming from '../components/ApprovalTiming';
import { MPRStatus, MPRRequestType, MPRPaymentMethod, UserRole, isAdminRole, isFirstLevelApproverRole, isWorkflowOpenToRole, canOverrideApprovals, findApprovableStep, isSuperAdmin, CatalogItemKind, GST_RATES } from '@hospital-erp/shared';
import { formatDate, STATUS_COLORS, QTY_UNIT_OPTIONS, SERVICE_UNIT_OPTIONS, SERVICE_CATEGORY_OPTIONS, enumLabel, unitLabel, serviceCategoryLabel } from '../utils/enumOptions';
import { useTranslation } from 'react-i18next';
import api, { extractErrorMessage } from '../config/api';
import EditAccessGate from '../components/EditAccessGate';
import { useEditAccess } from '../hooks/useEditAccess';
import { MprDuplicateAlert, SavedMprDuplicate, useFormMprDuplicates, type MprDuplicateResult } from '../components/MprDuplicateAlert';
import { PENDING, patchRow, pendingProps, removeRow, useOptimistic } from '../utils/optimistic';
import { useToast } from '../components/ToastProvider';
import { useAuthStore } from '../stores/authStore';
import ApprovalStepsDisplay from '../components/ApprovalStepsDisplay';
import ApprovalActionDialog from '../components/ApprovalActionDialog';
import ResponsiveDialog from '../components/ResponsiveDialog';
import ResponsiveTable from '../components/ResponsiveTable';
import { useDeepLinkRow } from '../hooks/useDeepLinkRow';
import { useActiveRecord } from '../hooks/useActiveRecord';
import CommentsButton from '../components/CommentsButton';
import LinkedFiles from '../components/LinkedFiles';
import FilePicker from '../components/FilePicker';
import MaterialAutocomplete, { findCatalogMaterial, useMaterialCatalog, type CatalogMaterial } from '../components/MaterialAutocomplete';
import SpecAutocomplete from '../components/SpecAutocomplete';
import PriceFlag, { LinePriceFlag, usePriceCheck } from '../components/PriceFlag';
import { useCreateReview } from '../components/CreateReview';
import { ProofNumberButton } from '../components/ProofNumber';
import PaymentMethodFields, { EMPTY_PAYMENT, paymentErrorKey, paymentFromSaved, paymentMethodLabel, paymentPayload, type PaymentFieldsValue } from '../components/PaymentMethodFields';
import ItemNameEdit from '../components/ItemNameEdit';

interface MPRItem {
  materialName: string;
  materialCode?: string;
  /** Item catalog link (set when an existing material is picked; the server links new ones). */
  itemId?: string | null;
  specification?: string;
  quantity: string | number;
  unit?: string;
  requiredDate?: string;
  estimatedRate?: string | number;
  /** GST % of this line (older requests: null = the request's own %). */
  gstRate?: string | number | null;
  remarks?: string;
}

interface ApprovalStep {
  id: string;
  stepNumber: number;
  approverRole: string;
  status: string;
  approverUserId?: string | null;
  approverUser?: { id: string; name: string; role: string } | null;
  comments?: string | null;
}

interface MPRRow {
  id: string;
  mprNumber: string;
  /** The number before service requests got their own SR series (kept for old references). */
  legacyNumber?: string | null;
  date: string;
  createdAt?: string;
  /** Repeat-request flags from the server: highest shipment number and which materials repeat. */
  shipmentNo?: number;
  shipmentFlags?: { materialName: string; shipmentNo: number }[];
  requestType?: string;
  serviceCategory?: string | null;
  servicePeriodStart?: string | null;
  servicePeriodEnd?: string | null;
  requiredBy?: string | null;
  department?: string | null;
  priority?: string | null;
  status: string;
  description?: string | null;
  deliveryAddress?: string | null;
  contactPerson?: string | null;
  contactNumber?: string | null;
  /** Free-text voucher number (letters and digits). */
  voucherNumber?: string | null;
  billingAddress?: string | null;
  stateCode?: string | null;
  requestRaisedById?: string | null;
  requestRaisedBy?: { id: string; name: string } | null;
  technicalRequirements?: string | null;
  estimatedGstRate?: string | number | null;
  createdByUser: { id: string; name: string };
  items: MPRItem[];
  vendorId?: string | null;
  vendor?: { id: string; name: string; vendorCode: string; vendorType: string; phone?: string | null; contactPersonPhone?: string | null; bankName?: string | null; bankAccountNumber?: string | null; ifscCode?: string | null } | null;
  /** BANK_TRANSFER | CASH | CHEQUE (null on requests raised before this field existed). */
  paymentMethod?: string | null;
  quotations?: { id: string; quotationNumber: string; status: string; grandTotal: number }[];
  approvalWorkflowId?: string | null;
  approvalWorkflow?: { id: string; status: string; approvalPolicy?: string | null; currentStep: number; steps: ApprovalStep[] } | null;
  purchaseOrders?: { id: string; poNumber: string; status: string }[];
  receiptFilePath?: string | null;
  receiptFileName?: string | null;
}

interface VarianceRow {
  materialName: string;
  unit: string | null;
  requestedQty: number;
  quotedQty: number;
  quotedRate: number;
  orderedQty: number;
  orderedRate: number;
  qtyVarianceVsRequested: number;
  qtyVarianceVsQuoted: number;
  rateVarianceVsQuoted: number;
}

/** The card shown for a new request from the moment it is sent until the server confirms it. */
function SavingMprCard({ row, savingLabel, statusLabel }: { row: MPRRow; savingLabel: string; statusLabel: string }) {
  const items = Array.isArray(row.items) ? row.items : [];
  return (
    <Paper
      {...pendingProps(row)}
      variant="outlined"
      sx={{ mb: 1, p: 1.5, display: 'flex', flexDirection: 'column', gap: 0.5, borderColor: 'primary.main', borderStyle: 'dashed' }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <CircularProgress size={14} />
        <Typography component="span" sx={{ fontWeight: 600 }}>{savingLabel}</Typography>
        {row.vendor?.name && <Typography component="span" noWrap sx={{ fontSize: '0.9rem' }}>{row.vendor.name}</Typography>}
        <Typography component="span" variant="caption" color="text.secondary">{formatDate(row.date)}</Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
        <Chip label={statusLabel} size="small" />
      </Box>
      {row.description && <Typography variant="body2">{row.description}</Typography>}
      {items.length > 0 && (
        <Typography variant="caption" color="text.secondary" noWrap>
          {items.slice(0, 2).map((i) => `${i.materialName} × ${i.quantity}${i.unit ? ' ' + i.unit : ''}`).join(', ')}
          {items.length > 2 ? ` +${items.length - 2}` : ''}
        </Typography>
      )}
    </Paper>
  );
}

export default function MaterialPurchaseRequestsPage() {
  const { t } = useTranslation('mpr');
  const { t: tc } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  // Status changes show on the list at once and are undone if the server refuses.
  const { apply, undo, restore } = useOptimistic();
  const navigate = useNavigate();
  const { user } = useAuthStore();
  const [requestTypeTab, setRequestTypeTab] = useState<MPRRequestType>(MPRRequestType.MATERIAL);
  const isServiceTab = requestTypeTab === MPRRequestType.SERVICE;
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailRows, setDetailRows] = useState<Set<string>>(new Set());
  const toggleDetails = (id: string) => setDetailRows((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  // New requests sent and not yet confirmed. Kept here, not in the query cache, because any refetch
  // (another save, a sync event) would replace the cache and make the request vanish from the screen.
  const [savingRows, setSavingRows] = useState<MPRRow[]>([]);
  const [editRow, setEditRow] = useState<MPRRow | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pdfLoading, setPdfLoading] = useState(false);
  const [approvalAction, setApprovalAction] = useState<{ row: MPRRow; step: ApprovalStep; action: 'approve' | 'reject' } | null>(null);
  const [receiptRow, setReceiptRow] = useState<MPRRow | null>(null);
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [receiptNotes, setReceiptNotes] = useState('');
  const [varianceRow, setVarianceRow] = useState<MPRRow | null>(null);

  const MPR_DRAFT_KEY = 'mpr_form_draft';
  const MPR_DEPARTMENTS_KEY = 'mpr_department_history';

  // Remembered department names, so previously typed values can be picked again instead of retyped.
  const [departmentOptions, setDepartmentOptions] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DEPARTMENTS_KEY) || '[]'); } catch { return []; }
  });

  function rememberDepartment(value: string) {
    const trimmed = value.trim();
    if (!trimmed) return;
    setDepartmentOptions((prev) => {
      const next = [trimmed, ...prev.filter((d) => d.toLowerCase() !== trimmed.toLowerCase())].slice(0, 20);
      try { localStorage.setItem(MPR_DEPARTMENTS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }

  // Form state — initialized from localStorage if available
  const [requiredBy, setRequiredBy] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').requiredBy ?? ''; } catch { return ''; }
  });
  const [department, setDepartment] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').department ?? ''; } catch { return ''; }
  });
  const [priority, setPriority] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').priority ?? 'Normal'; } catch { return 'Normal'; }
  });
  const [description, setDescription] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').description ?? ''; } catch { return ''; }
  });
  const [deliveryAddress, setDeliveryAddress] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').deliveryAddress ?? ''; } catch { return ''; }
  });
  const [contactPerson, setContactPerson] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').contactPerson ?? ''; } catch { return ''; }
  });
  const [contactNumber, setContactNumber] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').contactNumber ?? ''; } catch { return ''; }
  });
  const [voucherNumber, setVoucherNumber] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').voucherNumber ?? ''; } catch { return ''; }
  });
  const [billingAddress, setBillingAddress] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').billingAddress ?? ''; } catch { return ''; }
  });
  const [stateCode, setStateCode] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').stateCode ?? ''; } catch { return ''; }
  });
  const [requestRaisedById, setRequestRaisedById] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').requestRaisedById ?? ''; } catch { return ''; }
  });
  const [technicalRequirements, setTechnicalRequirements] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').technicalRequirements ?? ''; } catch { return ''; }
  });
  const [serviceCategory, setServiceCategory] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').serviceCategory ?? ''; } catch { return ''; }
  });
  const [servicePeriodStart, setServicePeriodStart] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').servicePeriodStart ?? ''; } catch { return ''; }
  });
  const [servicePeriodEnd, setServicePeriodEnd] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').servicePeriodEnd ?? ''; } catch { return ''; }
  });
  const [items, setItems] = useState<MPRItem[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').items;
      if (Array.isArray(saved) && saved.length > 0) return saved;
    } catch { /* ignore */ }
    return [{ materialName: '', materialCode: '', quantity: '', unit: 'nos', requiredDate: '', remarks: '' }];
  });
  // Optional prices: sum quantity x rate over the items that have a rate.
  // Every item has its own GST %; the amount shown per item and the totals follow it.
  const lineBase = (i: MPRItem) => billableQuantity(i.quantity, i.unit) * (Number(i.estimatedRate) || 0);
  const lineGst = (i: MPRItem) => (lineBase(i) * (Number(i.gstRate) || 0)) / 100;
  const estimatedSubtotal = items.reduce((sum, i) => sum + lineBase(i), 0);
  const estimatedGstAmount = items.reduce((sum, i) => sum + lineGst(i), 0);
  const estimatedTotal = estimatedSubtotal + estimatedGstAmount;

  // Vendor selection — an existing vendor, or a brand-new one created inline
  // (name + phone + type only). Non-vendor requests skip the Quotation step.
  const [vendorMode, setVendorMode] = useState<'existing' | 'new'>('existing');
  const [selectedVendorId, setSelectedVendorId] = useState(() => {
    try { return JSON.parse(localStorage.getItem(MPR_DRAFT_KEY) || '{}').selectedVendorId ?? ''; } catch { return ''; }
  });
  const [newVendorName, setNewVendorName] = useState('');
  const [newVendorPhone, setNewVendorPhone] = useState('');
  const [newVendorType, setNewVendorType] = useState<'VENDOR' | 'NON_VENDOR'>('VENDOR');

  // Payment type (mandatory) + bank details for a bank transfer. The bank details belong to
  // the vendor: picking a vendor loads what is on file, and saving writes edits back to it.
  const [payment, setPayment] = useState<PaymentFieldsValue>(EMPTY_PAYMENT);
  const [showPayErrors, setShowPayErrors] = useState(false);
  // "Change payment type" on an existing request (no re-approval).
  const [payRow, setPayRow] = useState<MPRRow | null>(null);
  const [payEdit, setPayEdit] = useState<PaymentFieldsValue>(EMPTY_PAYMENT);
  const [payEditError, setPayEditError] = useState('');
  const [payEditShowErrors, setPayEditShowErrors] = useState(false);

  // Persist form state to localStorage whenever it changes (only for new MPR, not editing)
  useEffect(() => {
    if (editRow) return; // Don't save when editing an existing MPR
    const draft = {
      requestType: requestTypeTab, serviceCategory, servicePeriodStart, servicePeriodEnd,
      requiredBy, department, priority, description, deliveryAddress,
      contactPerson, contactNumber, voucherNumber, billingAddress, stateCode,
      requestRaisedById, technicalRequirements, items, selectedVendorId,
    };
    try { localStorage.setItem(MPR_DRAFT_KEY, JSON.stringify(draft)); } catch { /* ignore quota errors */ }
  }, [requestTypeTab, serviceCategory, servicePeriodStart, servicePeriodEnd, requiredBy, department, priority, description, deliveryAddress, contactPerson, contactNumber, voucherNumber, billingAddress, stateCode, requestRaisedById, technicalRequirements, items, selectedVendorId, editRow]);

  const [page, setPage] = useState(1);
  const PAGE_SIZE = 20;
  useEffect(() => { setPage(1); }, [requestTypeTab, search, statusFilter]);

  const { data, isLoading } = useQuery({
    queryKey: ['mprs', requestTypeTab, search, statusFilter, page],
    queryFn: async () => {
      const params: Record<string, string> = { requestType: requestTypeTab, page: String(page), limit: String(PAGE_SIZE) };
      if (search) params.search = search;
      if (statusFilter) params.status = statusFilter;
      const res = await api.get('/material-purchase-requests', { params });
      return res.data;
    },
  });
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE));

  const { data: usersData } = useQuery({
    queryKey: ['/work-tasks/assignable-users'],
    queryFn: async () => (await api.get('/work-tasks/assignable-users')).data?.data ?? [],
  });
  const users: { id: string; name: string; role: string }[] = usersData ?? [];


  // Project settings — Delivery Address defaults to the hospital site address,
  // Billing Address to the office ("Bill To") address, both configured once
  // in Settings instead of retyped on every MPR.
  const { data: projectSettings } = useQuery({
    queryKey: ['/settings'],
    queryFn: async () => (await api.get('/settings')).data,
  });

  const { data: varianceData, isLoading: varianceLoading } = useQuery({
    queryKey: ['/material-purchase-requests', varianceRow?.id, 'variance'],
    queryFn: async () => (await api.get(`/material-purchase-requests/${varianceRow!.id}/variance`)).data,
    enabled: !!varianceRow,
  });
  const varianceItems: VarianceRow[] = varianceData?.items ?? [];

  const mprs: MPRRow[] = data?.data ?? [];
  // Saving cards sit on top of the first page of the list they belong to (no search / status filter in the way).
  const savingHere = page === 1 && !search && (!statusFilter || statusFilter === MPRStatus.DRAFT)
    ? savingRows.filter((r) => r.requestType === requestTypeTab)
    : [];
  const shownMprs: MPRRow[] = [...savingHere, ...mprs];

  // Deep-link from a push notification or global search: ?id=<mprId> scrolls
  // to and briefly highlights the matching card.
  const { highlightId, rowRef } = useDeepLinkRow<MPRRow>('/material-purchase-requests', mprs, 'mprNumber', setSearch);
  // Open the card a deep link points at (same as the PO and quotation pages)
  useEffect(() => {
    if (highlightId) setExpandedId(highlightId);
  }, [highlightId]);
  useActiveRecord('MPR', expandedId, mprs.find((r) => r.id === expandedId)?.mprNumber);

  // A deep-linked row (from a notification / global search) may live on the
  // other tab — switch to its tab first so useDeepLinkRow above can find it.
  const [searchParams] = useSearchParams();
  useEffect(() => {
    const targetId = searchParams.get('id');
    if (!targetId) return;
    if (mprs.some((m) => m.id === targetId)) return; // already visible on this tab
    api.get(`/material-purchase-requests/${targetId}`)
      .then((res) => {
        const rt = res.data?.requestType;
        if (rt === MPRRequestType.SERVICE || rt === MPRRequestType.MATERIAL) {
          setRequestTypeTab(rt);
        }
      })
      .catch(() => { /* ignore — useDeepLinkRow will clear the param */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams.get('id')]);

  function resetForm() {
    setRequiredBy('');
    setDepartment('');
    setPriority('Normal');
    setDescription('');
    setDeliveryAddress('');
    setContactPerson('');
    setContactNumber('');
    setVoucherNumber('');
    setBillingAddress('');
    setStateCode('');
    setRequestRaisedById('');
    setTechnicalRequirements('');
    setServiceCategory('');
    setServicePeriodStart('');
    setServicePeriodEnd('');
    setItems([{ materialName: '', materialCode: '', quantity: '', unit: isServiceTab ? 'hrs' : 'nos', requiredDate: '', remarks: '' }]);
    setVendorMode('existing');
    setSelectedVendorId('');
    setNewVendorName('');
    setNewVendorPhone('');
    setNewVendorType('VENDOR');
    setPayment(EMPTY_PAYMENT);
    setShowPayErrors(false);
    try { localStorage.removeItem(MPR_DRAFT_KEY); } catch { /* ignore */ }
  }

  function openCreate() {
    // The form still holds a request that is being saved; wait until the server has answered
    // (a refused save reopens it with everything typed).
    if (createMutation.isPending) { toast.info(tc('optimistic.saving')); return; }
    resetForm();
    setEditRow(null);
    // Default Delivery/Billing address from Settings (Hospital Address →
    // Delivery, Office Address → Bill To) instead of retyping every time.
    // Still editable per-request — this only sets the starting value.
    if (projectSettings?.hospitalAddress) setDeliveryAddress(projectSettings.hospitalAddress);
    if (projectSettings?.officeAddress) setBillingAddress(projectSettings.officeAddress);
    setCreateOpen(true);
  }

  function openEdit(row: MPRRow) {
    if (createMutation.isPending) { toast.info(tc('optimistic.saving')); return; }
    setEditRow(row);
    setRequiredBy(row.requiredBy ? new Date(row.requiredBy).toISOString().slice(0, 10) : '');
    setDepartment(row.department ?? '');
    setPriority(row.priority ?? 'Normal');
    setDescription(row.description ?? '');
    setDeliveryAddress(row.deliveryAddress ?? '');
    setContactPerson(row.contactPerson ?? '');
    setContactNumber(row.contactNumber ?? '');
    setVoucherNumber(row.voucherNumber ?? '');
    setBillingAddress(row.billingAddress ?? '');
    setStateCode(row.stateCode ?? '');
    setRequestRaisedById(row.requestRaisedById ?? '');
    setTechnicalRequirements(row.technicalRequirements ?? '');
    setServiceCategory(row.serviceCategory ?? '');
    setServicePeriodStart(row.servicePeriodStart ? new Date(row.servicePeriodStart).toISOString().slice(0, 10) : '');
    setServicePeriodEnd(row.servicePeriodEnd ? new Date(row.servicePeriodEnd).toISOString().slice(0, 10) : '');
    const rowItems: MPRItem[] = row.items.map((i) => ({
      materialName: i.materialName,
      materialCode: i.materialCode ?? '',
      itemId: i.itemId ?? null,
      specification: i.specification ?? '',
      quantity: Number(i.quantity) > 0 ? String(i.quantity) : '',
      unit: i.unit ?? 'nos',
      requiredDate: i.requiredDate ? new Date(i.requiredDate).toISOString().slice(0, 10) : '',
      estimatedRate: Number(i.estimatedRate) > 0 ? String(i.estimatedRate) : '',
      gstRate: String(Number(i.gstRate ?? row.estimatedGstRate) || 0),
      remarks: i.remarks ?? '',
    }));
    // A draft saved without lines opens with one empty line to fill.
    setItems(rowItems.length ? rowItems : [{ materialName: '', materialCode: '', quantity: '', unit: row.requestType === 'SERVICE' ? 'hrs' : 'nos', requiredDate: '', remarks: '' }]);
    setVendorMode('existing');
    setSelectedVendorId(row.vendorId ?? '');
    setNewVendorName('');
    setNewVendorPhone('');
    setNewVendorType('VENDOR');
    setPayment(paymentFromSaved(row.paymentMethod, row));
    setShowPayErrors(false);
    setCreateOpen(true);
  }

  function updateItem(index: number, field: keyof MPRItem, value: string | number) {
    const updated = [...items];
    updated[index] = { ...updated[index], [field]: value };
    setItems(updated);
  }

  // Existing materials (or services) are suggested as the name is typed; choosing (or fully
  // typing) one reuses its code, unit and spec list so the same item is never created twice.
  // A new name gets its code from the item catalog when the request is saved.
  const materialCatalog = useMaterialCatalog(createOpen, isServiceTab ? CatalogItemKind.SERVICE : CatalogItemKind.MATERIAL);
  const catalogItemOf = (it: MPRItem) => (it.itemId ? materialCatalog.find((m) => m.itemId === it.itemId) ?? null : findCatalogMaterial(materialCatalog, it.materialName));
  const priceChecks = usePriceCheck(
    items.map((it) => ({ itemId: catalogItemOf(it)?.itemId, materialName: it.materialName, specification: it.specification, unit: it.unit })),
    { mprId: editRow?.id },
    createOpen,
  );
  const unitValues: string[] = (isServiceTab ? SERVICE_UNIT_OPTIONS : QTY_UNIT_OPTIONS).map((o) => (typeof o === 'string' ? o : o.value));

  function applyMaterial(index: number, m: CatalogMaterial) {
    setItems((prev) =>
      prev.map((it, i) =>
        i === index
          ? {
              ...it,
              materialName: m.materialName,
              materialCode: m.materialCode ?? '',
              itemId: m.itemId,
              unit: m.unit && unitValues.includes(m.unit) ? m.unit : it.unit,
            }
          : it,
      ),
    );
  }

  function pickMaterial(index: number, m: CatalogMaterial) {
    applyMaterial(index, m);
  }

  function typeMaterial(index: number, name: string, exact: CatalogMaterial | null) {
    if (exact) {
      applyMaterial(index, exact);
      return;
    }
    // Not an existing item (yet): it becomes a new catalog item, with a new code, when saved.
    setItems((prev) => prev.map((it, i) => (i === index ? { ...it, materialName: name, materialCode: '', itemId: null } : it)));
  }

  function addItem() {
    setItems([...items, { materialName: '', materialCode: '', quantity: '', unit: isServiceTab ? 'hrs' : 'nos', requiredDate: '', remarks: '' }]);
  }

  function removeItem(index: number) {
    setItems(items.filter((_, i) => i !== index));
  }

  // "Entered twice" verdict: live while typing, and once more from the server right after saving.
  const [savedDup, setSavedDup] = useState<MprDuplicateResult | null>(null);
  const { must: mustAskToEdit } = useEditAccess();
  const { data: formDup } = useFormMprDuplicates({
    enabled: createOpen,
    vendorId: vendorMode === 'existing' ? selectedVendorId || null : null,
    requestType: requestTypeTab,
    excludeId: editRow?.id ?? null,
    items,
  });
  const review = useCreateReview();
  // The error sits at the top of the long form: bring it into view, or a refused save looks like a dead button.
  const formRef = useRef<HTMLDivElement>(null);
  function showFormError(message: string) {
    setError(message);
    formRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }
  // Everything the request sends is worked out here, when the button is pressed, so the request never reads
  // the form later (the dialog closes at once and the form may be reset by the next "New MPR").
  function buildPayload(asDraft?: boolean): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      requestType: requestTypeTab,
      serviceCategory: isServiceTab ? (serviceCategory || undefined) : undefined,
      servicePeriodStart: isServiceTab ? (servicePeriodStart || undefined) : undefined,
      servicePeriodEnd: isServiceTab ? (servicePeriodEnd || undefined) : undefined,
      requiredBy: requiredBy || undefined,
      department: department || undefined,
      priority: priority || undefined,
      description: description || undefined,
      deliveryAddress: deliveryAddress || undefined,
      contactPerson: contactPerson || undefined,
      contactNumber: contactNumber || undefined,
      // sent as '' when editing so an emptied voucher number is cleared on the server
      voucherNumber: editRow ? voucherNumber.trim() : voucherNumber.trim() || undefined,
      billingAddress: billingAddress || undefined,
      stateCode: stateCode || undefined,
      requestRaisedById: requestRaisedById || undefined,
      technicalRequirements: technicalRequirements || undefined,
      items: (asDraft ? items.filter((i) => i.materialName.trim()) : items).map((i) => ({
        materialName: i.materialName,
        materialCode: i.materialCode || undefined,
        itemId: i.itemId || undefined,
        specification: i.specification || undefined,
        quantity: asDraft ? Math.max(Number(i.quantity) || 0, 0) : Number(i.quantity),
        unit: i.unit || undefined,
        requiredDate: i.requiredDate || undefined,
        estimatedRate: Number(i.estimatedRate) > 0 ? Number(i.estimatedRate) : 0,
        gstRate: Number(i.gstRate) || 0,
        remarks: i.remarks || undefined,
      })),
    };
    if (vendorMode === 'existing' && selectedVendorId) {
      payload.vendorId = selectedVendorId;
    } else if (vendorMode === 'new' && newVendorName.trim()) {
      payload.newVendor = { name: newVendorName.trim(), phone: newVendorPhone.trim() || undefined, vendorType: newVendorType };
    }
    Object.assign(payload, paymentPayload(payment));
    if (asDraft) {
      payload.saveAsDraft = true;
      // Half-typed bank details are left out; the payment type itself is kept.
      if (paymentErrorKey(payment, true)) {
        delete payload.accountDetails;
        delete payload.vendorBankAccountId;
      }
    }
    return payload;
  }

  /** The name of a vendor already loaded somewhere on screen (best effort, for the "Saving…" row only). */
  function cachedVendorName(vendorId: string): string | null {
    for (const [, cached] of queryClient.getQueriesData<unknown>({ queryKey: ['/vendors'] })) {
      const list = Array.isArray(cached) ? cached : (cached as { data?: unknown } | undefined)?.data;
      if (!Array.isArray(list)) continue;
      const hit = (list as { id?: string; name?: string }[]).find((v) => v?.id === vendorId);
      if (hit?.name) return hit.name;
    }
    return null;
  }

  type CreateVars = { asDraft?: boolean; payload: Record<string, unknown>; editId?: string; pendingRow: Record<string, unknown> | null };
  function createVars(asDraft?: boolean): CreateVars {
    const payload = buildPayload(asDraft);
    const vendorName = vendorMode === 'new' ? newVendorName.trim() || null : selectedVendorId ? cachedVendorName(selectedVendorId) : null;
    // Only a NEW request gets a "Saving…" card (an edit just dims its own row).
    const belongsHere = !editRow;
    const lines = (payload.items as { materialName: string; quantity: number; unit?: string }[]).map((i) => ({ materialName: i.materialName, quantity: i.quantity, unit: i.unit ?? null }));
    return {
      asDraft,
      payload,
      editId: editRow?.id,
      pendingRow: belongsHere
        ? {
            status: MPRStatus.DRAFT,
            requestType: requestTypeTab,
            date: new Date().toISOString(),
            paymentMethod: (payload.paymentMethod as string | undefined) ?? null,
            description: (payload.description as string | undefined) ?? null,
            vendor: vendorName ? { name: vendorName } : null,
            items: lines,
          }
        : null,
    };
  }

  const createMutation = useMutation({
    // asDraft saves what is there so far: nothing has to be complete until it is submitted.
    mutationFn: async ({ payload, editId }: CreateVars) => {
      if (editId) {
        const res = await api.put(`/material-purchase-requests/${editId}`, payload);
        return res.data;
      }
      const res = await api.post('/material-purchase-requests', payload);
      return res.data;
    },
    // The dialog closes and the request shows on screen the moment the button is pressed; the save runs behind it.
    onMutate: async (vars) => {
      setCreateOpen(false);
      setError('');
      let pendingId: string | null = null;
      if (!vars.editId && vars.pendingRow) {
        pendingId = `pending-${Date.now()}`;
        const card = { ...vars.pendingRow, id: pendingId, createdAt: new Date().toISOString(), [PENDING]: true } as unknown as MPRRow;
        setSavingRows((rows) => [card, ...rows]);
      }
      const snapshot = vars.editId ? await apply(['mprs'], patchRow(vars.editId, {})) : undefined;
      return { snapshot, pendingId };
    },
    onSuccess: (data: { revision?: { quotationsUpdated: number; pricingPending: boolean; poResubmitted: string[] }; duplicateWarning?: MprDuplicateResult | null } | undefined, options) => {
      if (options.asDraft) setNotice(t('draftSaved'));
      queryClient.invalidateQueries({ queryKey: ['mpr-duplicates'] });
      setSavedDup(data?.duplicateWarning ?? null);
      queryClient.invalidateQueries({ queryKey: ['/vendors'] });
      const rev = data?.revision;
      if (rev) {
        queryClient.invalidateQueries({ queryKey: ['/quotations'] });
        queryClient.invalidateQueries({ queryKey: ['/pos'] });
        setNotice(rev.poResubmitted.length > 0
          ? t('revisionPoResubmitted', { pos: rev.poResubmitted.join(', ') })
          : rev.pricingPending ? t('revisionPricingPending') : t('revisionQuotationsUpdated'));
      }
      setError('');
      rememberDepartment(department);
      try { localStorage.removeItem(MPR_DRAFT_KEY); } catch { /* ignore */ }
    },
    // Refused: the screen goes back, and the form comes back with everything typed and the reason on top.
    onError: (err: unknown, _vars, context) => {
      restore(context?.snapshot);
      if (context?.pendingId) setSavingRows((rows) => rows.filter((r) => r.id !== context.pendingId));
      setCreateOpen(true);
      showFormError(extractErrorMessage(err));
    },
    // Either way the server's copy replaces the guess. A "Saving…" card leaves only once the refreshed
    // list is in, so the request never disappears and then reappears.
    onSettled: (_data, _err, _vars, context) => {
      const pendingId = context?.pendingId;
      void queryClient.invalidateQueries({ queryKey: ['mprs'] }).then(() => {
        if (pendingId) setSavingRows((rows) => rows.filter((r) => r.id !== pendingId));
      });
    },
  });

  const submitMutation = useMutation({
    mutationFn: async (id: string) => {
      await api.post(`/material-purchase-requests/${id}/submit`);
    },
    onMutate: (id) => {
      return apply(['mprs'], patchRow(id, { status: MPRStatus.SUBMITTED }));
    },
    onError: (err: unknown, _vars, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['pending-items', 'mprs'] });
    },
  });

  const switchTypeMutation = useMutation({
    mutationFn: async (id: string) => (await api.post(`/material-purchase-requests/${id}/switch-type`)).data,
    onSuccess: (updated: { requestType?: string }) => {
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      // follow the record to the tab it now belongs to
      if (updated?.requestType === 'SERVICE') setRequestTypeTab(MPRRequestType.SERVICE);
      else if (updated?.requestType === 'MATERIAL') setRequestTypeTab(MPRRequestType.MATERIAL);
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
  });

  const cancelMutation = useMutation({
    mutationFn: async (id: string) => {
      await api.post(`/material-purchase-requests/${id}/cancel`);
    },
    onMutate: (id) => {
      return apply(['mprs'], patchRow(id, { status: MPRStatus.CANCELLED }));
    },
    onError: (err: unknown, _vars, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['pending-items', 'mprs'] });
    },
  });

  const closeMutation = useMutation({
    mutationFn: async (id: string) => {
      await api.post(`/material-purchase-requests/${id}/close`);
    },
    onMutate: (id) => {
      return apply(['mprs'], patchRow(id, { status: MPRStatus.CLOSED }));
    },
    onError: (err: unknown, _vars, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['pending-items', 'mprs'] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      await api.delete(`/material-purchase-requests/${id}`);
    },
    onMutate: (id) => {
      return apply(['mprs'], removeRow(id));
    },
    onError: (err: unknown, _vars, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['pending-items', 'mprs'] });
    },
  });

  const approveMutation = useMutation({
    mutationFn: async ({ mprId, comments }: { mprId: string; comments?: string }) => {
      await api.post(`/material-purchase-requests/${mprId}/approve`, { comments, acknowledged: true });
    },
    onMutate: ({ mprId }) => {
      const saved = approvalAction;
      setApprovalAction(null);
      return apply(['mprs'], patchRow(mprId, {})).then((snapshot) => ({ snapshot, saved }));
    },
    onError: (err: unknown, _vars, context) => {
      restore(context?.snapshot);
      setError(extractErrorMessage(err));
      setApprovalAction(context?.saved ?? null);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['pending-items', 'mprs'] });
    },
  });

  const rejectMutation = useMutation({
    mutationFn: async ({ mprId, reason }: { mprId: string; reason: string }) => {
      await api.post(`/material-purchase-requests/${mprId}/reject`, { reason, acknowledged: true });
    },
    onMutate: ({ mprId }) => {
      const saved = approvalAction;
      setApprovalAction(null);
      return apply(['mprs'], patchRow(mprId, { status: MPRStatus.REJECTED })).then((snapshot) => ({ snapshot, saved }));
    },
    onError: (err: unknown, _vars, context) => {
      restore(context?.snapshot);
      setError(extractErrorMessage(err));
      setApprovalAction(context?.saved ?? null);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      queryClient.invalidateQueries({ queryKey: ['/dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['pending-items', 'mprs'] });
    },
  });

  const receiptMutation = useMutation({
    mutationFn: async () => {
      if (!receiptRow || !receiptFile) return;
      const formData = new FormData();
      formData.append('file', receiptFile);
      if (receiptNotes.trim()) formData.append('notes', receiptNotes.trim());
      await api.post(`/material-purchase-requests/${receiptRow.id}/receipt`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      setReceiptRow(null);
      setReceiptFile(null);
      setReceiptNotes('');
      setError('');
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
  });

  function canApprove(row: MPRRow): ApprovalStep | null {
    // Only the Project Head / Head of Construction approve MPRs (super admin can override).
    if (!row.approvalWorkflow || !user || !(isFirstLevelApproverRole(user.role) || canOverrideApprovals(user.role, user.extraPermissions))) return null;
    if (!isWorkflowOpenToRole(row.approvalWorkflow, user.role, user.extraPermissions)) return null;
    if (row.status !== MPRStatus.SUBMITTED && row.status !== MPRStatus.APPROVED) return null;
    const alreadyDecided = row.approvalWorkflow.steps.some(
      (step) => step.approverUserId === user.id && step.status !== 'PENDING'
    );
    if (alreadyDecided) return null;
    return findApprovableStep(row.approvalWorkflow.steps, user) ?? null;
  }

  // The request's own vendor gets its quotation automatically on approval; this adds
  // one more (usually from another vendor) to compare and finalize.
  function raiseQuotation(row: MPRRow, sameVendor = true) {
    navigate(`/quotations?create=true${sameVendor && row.vendorId ? `&vendorId=${row.vendorId}` : ''}&mprId=${row.id}`);
  }

  function downloadReceipt(mprId: string, fileName: string) {
    const token = localStorage.getItem('firebaseToken');
    const url = `${api.defaults.baseURL}/material-purchase-requests/${mprId}/receipt?_t=${Date.now()}`;
    fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => res.blob())
      .then((blob) => {
        const objUrl = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = fileName;
        a.click();
        window.URL.revokeObjectURL(objUrl);
      })
      .catch(() => setError(t('errFailedReceipt')));
  }

  function downloadPDF(mprId: string, mprNumber: string) {
    const token = localStorage.getItem('firebaseToken');
    const url = `${api.defaults.baseURL}/material-purchase-requests/${mprId}/pdf?_t=${Date.now()}`;
    fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => res.blob())
      .then((blob) => {
        const objUrl = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = `${mprNumber}.pdf`;
        a.click();
        window.URL.revokeObjectURL(objUrl);
      })
      .catch(() => setError(t('errFailedPdf')));
  }

  function previewPDF(mprId: string) {
    if (pdfLoading) return;
    setPdfLoading(true);
    const token = localStorage.getItem('firebaseToken');
    const url = `${api.defaults.baseURL}/material-purchase-requests/${mprId}/pdf?_t=${Date.now()}`;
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
        setError(t('errFailedPreview'));
      })
      .finally(() => setPdfLoading(false));
  }

  // "Save as draft" saves at once; "Create MPR" shows the check-before-create summary first.
  function handleSave(asDraft = false) {
    if (asDraft) {
      // Anything may be left empty, but what was typed on a line cannot be kept without its name.
      if (items.some((i) => !i.materialName.trim() && (i.quantity || i.estimatedRate || i.specification || i.remarks || i.requiredDate))) {
        showFormError(t('errDraftName'));
        return;
      }
      setError('');
      createMutation.mutate(createVars(true));
      return;
    }
    if (items.some((i) => !i.materialName.trim() || !Number.isFinite(Number(i.quantity)) || Number(i.quantity) <= 0)) {
      showFormError(t('errItems'));
      return;
    }
    if (vendorMode === 'new' && !newVendorName.trim()) {
      showFormError(t('errNewVendor'));
      return;
    }
    const hasVendor = (vendorMode === 'existing' && !!selectedVendorId) || (vendorMode === 'new' && !!newVendorName.trim());
    const payKey = paymentErrorKey(payment, hasVendor);
    if (payKey) {
      setShowPayErrors(true);
      showFormError(t(payKey));
      return;
    }
    setError('');
    if (editRow) createMutation.mutate(createVars(false));
    else review(() => createMutation.mutate(createVars(false)));
  }

  // Payment type of an existing request: anyone until a PO is approved, admins after.
  const isAdminUser = !!user && (isAdminRole(user.role) || isSuperAdmin(user.extraPermissions));
  function paymentLocked(row: MPRRow) {
    return !isAdminUser && !!row.purchaseOrders?.some((po) => ['APPROVED', 'PARTIALLY_DELIVERED', 'DELIVERED'].includes(po.status));
  }
  function openPaymentEdit(row: MPRRow) {
    setPayRow(row);
    setPayEdit(paymentFromSaved(row.paymentMethod, row));
    setPayEditError('');
    setPayEditShowErrors(false);
  }
  const paymentMutation = useMutation({
    mutationFn: async () => {
      if (!payRow) return;
      await api.post(`/material-purchase-requests/${payRow.id}/payment-method`, paymentPayload(payEdit));
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['mprs'] });
      queryClient.invalidateQueries({ queryKey: ['/vendors'] });
      setPayRow(null);
    },
    onError: (err: unknown) => setPayEditError(extractErrorMessage(err)),
  });
  function savePaymentEdit() {
    const key = paymentErrorKey(payEdit, !!payRow?.vendorId);
    if (key) {
      setPayEditShowErrors(true);
      setPayEditError(t(key));
      return;
    }
    setPayEditError('');
    paymentMutation.mutate();
  }

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, flexWrap: 'wrap', gap: 1 }}>
        <Typography variant="h5" fontWeight={700}>{isServiceTab ? t('titleService') : t('titleMaterial')}</Typography>
        <Button
          variant="contained"
          startIcon={createMutation.isPending ? <CircularProgress size={16} color="inherit" /> : <AddIcon />}
          onClick={openCreate}
          disabled={createMutation.isPending}
        >
          {createMutation.isPending ? tc('optimistic.saving') : isServiceTab ? t('newService') : t('newMpr')}
        </Button>
      </Box>

      <Tabs
        value={requestTypeTab}
        onChange={(_e, v) => setRequestTypeTab(v)}
        sx={{ mb: 2, borderBottom: 1, borderColor: 'divider' }}
      >
        <Tab label={t('tabMaterial')} value="MATERIAL" />
        <Tab label={t('tabService')} value="SERVICE" />
      </Tabs>

      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
      {notice && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setNotice('')}>{notice}</Alert>}
      {savedDup && <Box onClick={() => setSavedDup(null)} sx={{ cursor: 'pointer' }}><MprDuplicateAlert result={savedDup} /></Box>}

      {/* Filters */}
      <Box sx={{ display: 'flex', gap: 1, mb: 2, flexWrap: 'wrap' }}>
        <TextField
          size="small"
          placeholder={t('searchPlaceholder')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
          sx={{ minWidth: 200 }}
        />
        <TextField
          size="small"
          select
          label={t('statusLabel')}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          sx={{ minWidth: 150 }}
        >
          <MenuItem value="">{t('all')}</MenuItem>
          {Object.values(MPRStatus).map((s) => (
            <MenuItem key={s} value={s}>{t(`status.${s}`, enumLabel(s))}</MenuItem>
          ))}
        </TextField>
      </Box>

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={32} /></Box>
      ) : shownMprs.length === 0 ? (
        <Paper sx={{ p: 4, textAlign: 'center' }}>
          <Typography variant="body2" color="text.secondary">
            {isServiceTab ? t('emptyService') : t('emptyMaterial')}
          </Typography>
        </Paper>
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {shownMprs.map((row) => {
            // A request just sent and not yet confirmed: a small card, never the full row (it has no server data yet).
            if ((row as unknown as Record<string, unknown>)[PENDING] && String(row.id).startsWith('pending-')) {
              return <SavingMprCard key={row.id} row={row} savingLabel={tc('optimistic.saving')} statusLabel={t(`status.${row.status}`, enumLabel(row.status))} />;
            }
            const pendingStep = canApprove(row);
            const isNonVendor = row.vendor?.vendorType === 'NON_VENDOR';
            return (
              <Accordion
                key={row.id}
                {...pendingProps(row)}
                ref={rowRef(row.id)}
                expanded={expandedId === row.id}
                onChange={(_event, expanded) => setExpandedId(expanded ? row.id : null)}
                sx={{
                  mb: 1,
                  bgcolor: 'background.paper',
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
                      <CopyText text={row.mprNumber} sx={{ fontSize: { xs: '0.9rem', sm: '0.95rem' } }} />
                      {row.legacyNumber && (
                        <Typography component="span" variant="caption" color="text.secondary">{t('formerNumber', { n: row.legacyNumber })}</Typography>
                      )}
                      <Typography component="span" noWrap sx={{ fontSize: { xs: '0.82rem', sm: '0.9rem' }, minWidth: 0, flexShrink: 1 }}>
                        {row.vendor?.name ?? row.createdByUser?.name ?? '—'}
                      </Typography>
                      <Typography component="span" variant="caption" color="text.secondary">{formatDate(row.date)}</Typography>
                      {row.voucherNumber && (
                        <Chip size="small" variant="outlined" label={t('voucherChip', { n: row.voucherNumber })} sx={{ maxWidth: 220 }} />
                      )}
                    </Box>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                      <Chip
                        label={t(`status.${row.status}`, enumLabel(row.status))}
                        size="small"
                        color={(STATUS_COLORS[row.status] as any) ?? 'default'}
                      />
                      <StalledChip type="MPR" id={row.id} />
                      {row.paymentMethod && (
                        <Chip
                          size="small"
                          variant="outlined"
                          color={row.paymentMethod === MPRPaymentMethod.BANK_TRANSFER ? 'info' : row.paymentMethod === MPRPaymentMethod.CHEQUE ? 'secondary' : 'success'}
                          label={t('paymentChip', { m: paymentMethodLabel(t, row.paymentMethod) })}
                        />
                      )}
                      {(row.status === MPRStatus.SUBMITTED || row.status === MPRStatus.APPROVED) && <WaitingOn workflow={row.approvalWorkflow} since={row.createdAt} reminder={{ module: 'MPR', id: row.id }} />}
                      {(row.shipmentNo ?? 1) >= 2 && (
                        <Chip
                          label={row.shipmentNo === 2 ? t('shipment2') : row.shipmentNo === 3 ? t('shipment3') : t('shipmentN', { n: row.shipmentNo })}
                          size="small"
                          color="warning"
                          title={(row.shipmentFlags ?? []).map((f) => t('shipmentOf', { name: f.materialName, n: f.shipmentNo })).join(', ')}
                        />
                      )}
                    </Box>
                    <ApprovalTiming startedAt={row.createdAt} workflow={row.approvalWorkflow} compact />
                    <PurchaseTexts description={row.description} requirements={row.technicalRequirements} />
                    {row.items.length > 0 && (
                      <Typography variant="caption" color="text.secondary" noWrap>
                        {row.items.slice(0, 2).map((i) => `${i.materialName} × ${i.quantity}${i.unit ? ' ' + i.unit : ''}`).join(', ')}
                        {row.items.length > 2 ? ` +${row.items.length - 2}` : ''}
                      </Typography>
                    )}
                  </Box>
                </AccordionSummary>
                <AccordionDetails sx={{ borderTop: '1px solid', borderColor: 'divider', p: 1.25 }}>
                  <Box sx={{ minWidth: 0 }}>
                  {expandedId === row.id && <SavedMprDuplicate id={row.id} />}
                  {/* Key facts — only what people look for first (vendor, status and items are in the header) */}
                  {(() => {
                    const estTotal = row.items.reduce((s, i) => {
                      const base = (Number(i.estimatedRate) || 0) * billableQuantity(i.quantity, i.unit);
                      return s + base + (base * (Number(i.gstRate ?? row.estimatedGstRate) || 0)) / 100;
                    }, 0);
                    return (
                      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', sm: 'repeat(4, 1fr)' }, gap: 1, mb: 1 }}>
                        {estTotal > 0 && (
                          <Box>
                            <Typography variant="caption" color="text.secondary">{t('estimatedTotal')}</Typography>
                            <Typography sx={{ fontWeight: 700 }}>{`₹${estTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}</Typography>
                          </Box>
                        )}
                        <Box>
                          <Typography variant="caption" color="text.secondary">{t('requiredBy')}</Typography>
                          <Typography sx={{ fontWeight: 600 }}>{row.requiredBy ? formatDate(row.requiredBy) : '—'}</Typography>
                        </Box>
                        <Box>
                          <Typography variant="caption" color="text.secondary">{t('fRequestedBy')}</Typography>
                          <Typography sx={{ fontWeight: 600 }} noWrap>{row.createdByUser?.name ?? '—'}</Typography>
                        </Box>
                        <Box>
                          <Typography variant="caption" color="text.secondary">{t('priorityLabel')}</Typography>
                          <Typography sx={{ fontWeight: 600 }}>{t(`priority.${row.priority ?? 'Normal'}`, row.priority ?? 'Normal')}</Typography>
                        </Box>
                      </Box>
                    );
                  })()}

                  <Box sx={{ mb: 0.5 }}><ApprovalTiming startedAt={row.createdAt} workflow={row.approvalWorkflow} /></Box>

                  {/* Main actions — the rest live under More details */}
                  <Box sx={{ display: 'flex', gap: 0.5, mt: 1, pt: 1, borderTop: '1px solid', borderColor: 'divider', flexWrap: 'wrap', alignItems: 'center' }}>
                    <IconButton size="small" onClick={() => previewPDF(row.id)} title={t('previewPdf')} disabled={pdfLoading}>
                      {pdfLoading ? <CircularProgress size={16} /> : <PdfIcon fontSize="small" />}
                    </IconButton>
                    <CommentsButton entityType="MATERIAL_PURCHASE_REQUEST" entityId={row.id} entityLabel={row.mprNumber} url="/material-purchase-requests" />
                    {row.status !== MPRStatus.CANCELLED && <ProofNumberButton entity={{ entityType: 'MATERIAL_PURCHASE_REQUEST', entityId: row.id }} />}
                    {row.status !== MPRStatus.CANCELLED && (
                      <Button
                        size="small"
                        startIcon={<EditIcon />}
                        onClick={() => openPaymentEdit(row)}
                        disabled={paymentLocked(row)}
                        title={paymentLocked(row) ? t('changePaymentLocked') : t('changePayment')}
                      >
                        {t('changePayment')}
                      </Button>
                    )}
                    {row.status === MPRStatus.DRAFT && (
                      <Button size="small" startIcon={<SendIcon />} onClick={() => submitMutation.mutate(row.id)} disabled={submitMutation.isPending}>{t('submitForApproval')}</Button>
                    )}
                    {pendingStep && (row.status === MPRStatus.SUBMITTED || row.status === MPRStatus.APPROVED) && (
                      <>
                        <Button size="small" color="success" startIcon={<CheckIcon />} onClick={() => setApprovalAction({ row, step: pendingStep, action: 'approve' })}>{t('approve')}</Button>
                        {row.status === MPRStatus.SUBMITTED && (
                          <Button size="small" color="error" startIcon={<CloseIcon />} onClick={() => setApprovalAction({ row, step: pendingStep, action: 'reject' })}>{t('reject')}</Button>
                        )}
                      </>
                    )}
                    {row.status === MPRStatus.APPROVED && !isNonVendor && row.vendorId && (
                      <Button size="small" variant="contained" startIcon={<QuotationIcon />} onClick={() => raiseQuotation(row)}>{t('raiseQuotation')}</Button>
                    )}
                    {isNonVendor && row.purchaseOrders?.map((po) => (
                      <Chip key={po.id} label={t('poRaised', { n: po.poNumber })} size="small" color="success" variant="outlined" sx={{ alignSelf: 'center' }} />
                    ))}
                    {row.status === MPRStatus.APPROVED && isNonVendor && !row.purchaseOrders?.length && (
                      <Button size="small" variant="contained" startIcon={<ReceiptIcon />} onClick={() => setReceiptRow(row)}>{t('uploadReceiptClose')}</Button>
                    )}
                  </Box>

                  <Button size="small" sx={{ mt: 1, px: 0.5 }} onClick={() => toggleDetails(row.id)} endIcon={<ExpandMoreIcon sx={{ transform: detailRows.has(row.id) ? 'rotate(180deg)' : 'none', transition: 'transform .2s' }} />}>
                    {detailRows.has(row.id) ? t('lessDetails') : t('moreDetails')}
                  </Button>
                  <Collapse in={detailRows.has(row.id)} unmountOnExit>
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 1 }}>
                      <DetailSection title={t('sectionRequest')}>
                        <DetailField label={t('fDate')}>{formatDate(row.date)}</DetailField>
                        <DetailField label={t('voucherNumber')}>{row.voucherNumber || '—'}</DetailField>
                        <DetailField label={t('requiredBy')}>{row.requiredBy ? formatDate(row.requiredBy) : '—'}</DetailField>
                        <DetailField label={t('department')}>{row.department ?? '—'}</DetailField>
                        <DetailField label={t('fRequestedBy')}>{row.createdByUser?.name ?? '—'}</DetailField>
                        <DetailField label={t('priorityLabel')}>{t(`priority.${row.priority ?? 'Normal'}`, row.priority ?? 'Normal')}</DetailField>
                        <DetailField label={t('fItems')}>{row.items.length}</DetailField>
                        <DetailField label={t('vendor')}>
                          {row.vendor ? `${row.vendor.name} (${row.vendor.vendorCode})` : '—'}
                          {row.vendor && (
                            <Chip
                              label={isNonVendor ? t('nonVendor') : t('vendor')}
                              size="small"
                              sx={{ ml: 0.75, height: 18, fontSize: '0.65rem' }}
                              color={isNonVendor ? 'default' : 'primary'}
                              variant="outlined"
                            />
                          )}
                        </DetailField>
                        {row.requestType === 'SERVICE' && (row.serviceCategory || row.servicePeriodStart || row.servicePeriodEnd) && (
                          <>
                            <DetailField label={t('serviceCategory')}>{row.serviceCategory ?? '—'}</DetailField>
                            <DetailField label={t('fPeriod')}>
                              {row.servicePeriodStart ? formatDate(row.servicePeriodStart) : '—'} – {row.servicePeriodEnd ? formatDate(row.servicePeriodEnd) : '—'}
                            </DetailField>
                          </>
                        )}
                      </DetailSection>

                      <DetailSection title={t('sectionItems')} single>
                  {(() => {
                    const rateOf = (i: MPRItem) => Number(i.estimatedRate) || 0;
                    const hasPrice = row.items.some((i) => rateOf(i) > 0);
                    const subtotal = row.items.reduce((s, i) => s + rateOf(i) * billableQuantity(i.quantity, i.unit), 0);
                    const itemGstRate = (i: MPRItem) => Number(i.gstRate ?? row.estimatedGstRate) || 0;
                    const gst = row.items.reduce((s, i) => s + (rateOf(i) * billableQuantity(i.quantity, i.unit) * itemGstRate(i)) / 100, 0);
                    const money = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
                    return (
                      <TableContainer component={Paper} variant="outlined" sx={{ mt: 1.5, overflowX: 'auto' }}>
                        <Table size="small">
                          <TableHead>
                            <TableRow sx={{ '& th': { fontWeight: 700, whiteSpace: 'nowrap' } }}>
                              <TableCell>#</TableCell>
                              <TableCell>{t('colItem')}</TableCell>
                              <TableCell align="right">{t('colQty')}</TableCell>
                              {hasPrice && <TableCell align="right">{t('colRate')}</TableCell>}
                              {hasPrice && <TableCell align="right">{t('colAmount')}</TableCell>}
                              {hasPrice && <TableCell align="right">{t('gstRateLabel')}</TableCell>}
                            </TableRow>
                          </TableHead>
                          <TableBody>
                            {row.items.map((item, idx) => {
                              const rate = rateOf(item);
                              return (
                                <TableRow key={idx}>
                                  <TableCell>{idx + 1}</TableCell>
                                  <TableCell>
                                    <Typography variant="body2">{item.materialName}<ItemNameEdit itemId={item.itemId} specification={item.specification} /></Typography>
                                    {item.specification && <Typography variant="caption" sx={{ display: 'block' }}>{item.specification}</Typography>}
                                    {(item.materialCode || item.requiredDate) && (
                                      <Typography variant="caption" color="text.secondary">
                                        {item.materialCode ?? ''}{item.requiredDate ? t('requiredByShort', { d: formatDate(item.requiredDate) }) : ''}
                                      </Typography>
                                    )}
                                  </TableCell>
                                  <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>{item.quantity}{item.unit ? ` ${item.unit}` : ''}</TableCell>
                                  {hasPrice && (
                                    <TableCell align="right">
                                      {rate > 0 ? money(rate) : '—'}
                                      {rate > 0 && (
                                        <LinePriceFlag line={{ itemId: item.itemId, materialName: item.materialName, specification: item.specification, unit: item.unit }} rate={rate} exclude={{ mprId: row.id }} />
                                      )}
                                    </TableCell>
                                  )}
                                  {hasPrice && (
                                    <TableCell align="right" sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                                      {rate > 0 ? money(rate * billableQuantity(item.quantity, item.unit)) : '—'}
                                    </TableCell>
                                  )}
                                  {hasPrice && (
                                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                                      {rate > 0 ? `${itemGstRate(item)}%` : '—'}
                                    </TableCell>
                                  )}
                                </TableRow>
                              );
                            })}
                            {hasPrice && (
                              <>
                                {gst > 0 && (
                                  <>
                                    <TableRow>
                                      <TableCell colSpan={4} align="right">{t('subTotal')}</TableCell>
                                      <TableCell align="right">{money(subtotal)}</TableCell>
                                      <TableCell />
                                    </TableRow>
                                    <TableRow>
                                      <TableCell colSpan={4} align="right">{t('gstTotalLabel')}</TableCell>
                                      <TableCell align="right">{money(gst)}</TableCell>
                                      <TableCell />
                                    </TableRow>
                                  </>
                                )}
                                <TableRow sx={{ '& td': { fontWeight: 700, fontSize: '0.95rem', bgcolor: 'action.hover' } }}>
                                  <TableCell colSpan={4} align="right">{t('estimatedTotal')}</TableCell>
                                  <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>{money(subtotal + gst)}</TableCell>
                                  <TableCell />
                                </TableRow>
                              </>
                            )}
                          </TableBody>
                        </Table>
                      </TableContainer>
                    );
                  })()}
                      </DetailSection>

                      {row.quotations && row.quotations.length > 0 && (
                        <DetailSection title={t('sectionQuotations')} single>
                          {row.quotations.map((q) => (
                            <Chip key={q.id} label={`${q.quotationNumber} · ${enumLabel(q.status)} · ₹${Number(q.grandTotal).toLocaleString('en-IN')}`} size="small" sx={{ mr: 0.5, mb: 0.5 }} />
                          ))}
                        </DetailSection>
                      )}

                      {row.approvalWorkflow && (
                        <DetailSection title={t('approvalStatus')} single>
                          <ApprovalStepsDisplay steps={row.approvalWorkflow.steps} />
                        </DetailSection>
                      )}

                      {(row.receiptFilePath || expandedId === row.id) && (
                        <DetailSection title={t('sectionFiles')} single>
                          {row.receiptFilePath && (
                            <Box sx={{ mb: 1 }}>
                              <Button size="small" startIcon={<ReceiptIcon />} onClick={() => downloadReceipt(row.id, row.receiptFileName ?? 'receipt')}>
                                {row.receiptFileName ?? t('receiptAttached')}
                              </Button>
                            </Box>
                          )}
                          {expandedId === row.id && <LinkedFiles recordType="MPR" recordId={row.id} />}
                        </DetailSection>
                      )}

                      <DetailSection title={t('sectionActions')} single>
                        <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', alignItems: 'center' }}>
                          <Button size="small" startIcon={<DownloadIcon />} onClick={() => downloadPDF(row.id, row.mprNumber)}>{t('downloadPdf')}</Button>
                          {row.status !== MPRStatus.CLOSED && row.status !== MPRStatus.CANCELLED && (
                            <Button size="small" startIcon={<SwitchIcon />} onClick={() => switchTypeMutation.mutate(row.id)} disabled={switchTypeMutation.isPending}>
                              {row.requestType === 'SERVICE' ? t('switchToMaterial') : t('switchToService')}
                            </Button>
                          )}
                          {(row.status !== MPRStatus.DRAFT) && (
                            <Button size="small" startIcon={<VarianceIcon />} onClick={() => setVarianceRow(row)}>{t('variance')}</Button>
                          )}
                          {row.status !== MPRStatus.DRAFT && (
                            <Button size="small" startIcon={<CombinedIcon />} onClick={() => navigate(`/combined-records?type=mpr&id=${row.id}`)}>{t('openCombined')}</Button>
                          )}
                          {(row.status === MPRStatus.DRAFT || row.status === MPRStatus.SUBMITTED || row.status === MPRStatus.APPROVED || row.status === MPRStatus.QUOTATIONS_RECEIVED) && (
                            // A Supervisor edits freely until a head approves; after that they request edit access
                            // (EditAccessGate) and an approved edit stands without a new approval round.
                            <EditAccessGate
                              entityType="MATERIAL_PURCHASE_REQUEST"
                              entityId={row.id}
                              entityNumber={row.mprNumber}
                              locked={row.status === MPRStatus.APPROVED || row.status === MPRStatus.QUOTATIONS_RECEIVED}
                            >
                              <Button size="small" startIcon={<EditIcon />} onClick={() => openEdit(row)}>
                                {row.status === MPRStatus.DRAFT || (mustAskToEdit && row.status === MPRStatus.APPROVED) ? t('edit') : row.status === MPRStatus.QUOTATIONS_RECEIVED ? t('editReviseQuotation') : t('editReRaise')}
                              </Button>
                            </EditAccessGate>
                          )}
                          {row.status === MPRStatus.QUOTATIONS_RECEIVED && !isNonVendor && (
                            <Button size="small" startIcon={<QuotationIcon />} onClick={() => raiseQuotation(row, false)}>{t('raiseAnother')}</Button>
                          )}
                          {(row.status === MPRStatus.APPROVED || row.status === MPRStatus.QUOTATIONS_RECEIVED) && (
                            <Button size="small" color="success" onClick={() => closeMutation.mutate(row.id)} disabled={closeMutation.isPending}>{t('markClosed')}</Button>
                          )}
                          {row.status === MPRStatus.SUBMITTED && (
                            <Button size="small" color="error" startIcon={<CloseIcon />} onClick={() => cancelMutation.mutate(row.id)} disabled={cancelMutation.isPending}>{t('cancel')}</Button>
                          )}
                          {row.status === MPRStatus.DRAFT && (
                            <Button size="small" color="error" startIcon={<DeleteIcon />} onClick={() => deleteMutation.mutate(row.id)}>{t('delete')}</Button>
                          )}
                          {row.status === MPRStatus.APPROVED && (user?.role === UserRole.ADMIN_2 || isSuperAdmin(user?.extraPermissions)) && (
                            <Button
                              size="small"
                              color="error"
                              startIcon={<DeleteIcon />}
                              onClick={() => { if (window.confirm(t('confirmDeleteApproved', { n: row.mprNumber }))) deleteMutation.mutate(row.id); }}
                            >{t('delete')}</Button>
                          )}
                        </Box>
                      </DetailSection>
                    </Box>
                  </Collapse>
                  </Box>
                </AccordionDetails>
              </Accordion>
            );
          })}
        </Box>
      )}
      {totalPages > 1 && (
        <Box sx={{ display: 'flex', justifyContent: 'center', mt: 2 }}>
          <Pagination count={totalPages} page={page} onChange={(_e, p) => setPage(p)} color="primary" />
        </Box>
      )}

      {/* Change payment type (no re-approval) */}
      <ResponsiveDialog open={payRow !== null} onClose={() => setPayRow(null)} maxWidth="sm" fullWidth>
        <DialogTitle>{t('changePaymentTitle', { n: payRow?.mprNumber })}</DialogTitle>
        <DialogContent dividers>
          {payEditError && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setPayEditError('')}>{payEditError}</Alert>}
          {payRow && !payRow.vendorId && <Alert severity="warning" sx={{ mb: 2 }}>{t('errBankVendor')}</Alert>}
          <PaymentMethodFields value={payEdit} onChange={setPayEdit} showError={payEditShowErrors} hasVendor={!!payRow?.vendorId} vendorId={payRow?.vendorId} />
          <Typography variant="caption" color="text.secondary">{t('changePaymentNote')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPayRow(null)}>{t('cancel')}</Button>
          <Button variant="contained" onClick={savePaymentEdit} disabled={paymentMutation.isPending}>
            {paymentMutation.isPending ? <CircularProgress size={18} /> : t('savePayment')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* Create / Edit Dialog */}
      <ResponsiveDialog open={createOpen} onClose={() => setCreateOpen(false)} maxWidth="lg" fullWidth>
        <DialogTitle>{editRow ? t('editTitle', { n: editRow.mprNumber }) : (isServiceTab ? t('newService') : t('newMaterialFull'))}</DialogTitle>
        <DialogContent dividers ref={formRef}>
          {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
          <MprDuplicateAlert result={formDup} />

          {/* Vendor Selection */}
          <Typography variant="subtitle2" sx={{ mb: 1 }}>{t('vendorSection')}</Typography>
          <ToggleButtonGroup
            value={vendorMode}
            exclusive
            size="small"
            onChange={(_e, v) => {
              if (!v) return;
              setVendorMode(v);
              // A brand-new vendor has no bank details yet; going back to an existing one reloads its own.
              if (v === 'new') setPayment((p) => ({ ...p, bankAccountId: undefined, accountNumber: '', ifscCode: '', bankName: '' }));
            }}
            sx={{ mb: 1 }}
          >
            <ToggleButton value="existing">{t('existingVendor')}</ToggleButton>
            <ToggleButton value="new">{t('newVendor')}</ToggleButton>
          </ToggleButtonGroup>
          {vendorMode === 'existing' ? (
            <VendorAutocomplete
              label={t('vendorSection')}
              value={selectedVendorId}
              onChange={(id) => {
                setSelectedVendorId(id);
                // The vendor's primary account is then preselected from its saved accounts.
                setPayment((p) => ({ ...p, bankAccountId: undefined, accountHolderName: '', accountNumber: '', ifscCode: '', bankName: '' }));
              }}
              sx={{ mb: 2 }}
            />
          ) : (
            <Grid container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} sm={5}>
                <TextField fullWidth size="small" label={t('vendorName')} value={newVendorName} onChange={(e) => setNewVendorName(e.target.value)} required />
              </Grid>
              <Grid item xs={12} sm={4}>
                <TextField fullWidth size="small" label={t('phone')} value={newVendorPhone} onChange={(e) => setNewVendorPhone(e.target.value)} />
              </Grid>
              <Grid item xs={12} sm={3}>
                <TextField fullWidth size="small" select label={t('type')} value={newVendorType} onChange={(e) => setNewVendorType(e.target.value as 'VENDOR' | 'NON_VENDOR')}>
                  <MenuItem value="VENDOR">{t('vendorRecurring')}</MenuItem>
                  <MenuItem value="NON_VENDOR">{t('nonVendorOneTime')}</MenuItem>
                </TextField>
              </Grid>
              <Grid item xs={12}>
                <Alert severity="info" sx={{ mt: 0 }}>
                  {newVendorType === 'NON_VENDOR' ? t('nonVendorInfo') : t('vendorInfo')}
                </Alert>
              </Grid>
            </Grid>
          )}

          <PaymentMethodFields
            value={payment}
            onChange={setPayment}
            showError={showPayErrors}
            hasVendor={(vendorMode === 'existing' && !!selectedVendorId) || (vendorMode === 'new' && !!newVendorName.trim())}
            vendorId={vendorMode === 'existing' ? selectedVendorId : null}
          />

          <Divider sx={{ mb: 2 }} />

          <Grid container spacing={2} sx={{ mb: 2 }}>
            <Grid item xs={12} sm={6} md={3}>
              <TextField
                fullWidth
                size="small"
                type="date"
                label={t('requiredBy')}
                value={requiredBy}
                onChange={(e) => setRequiredBy(e.target.value)}
                InputLabelProps={{ shrink: true }}
              />
            </Grid>
            <Grid item xs={12} sm={6} md={3}>
              <Autocomplete
                freeSolo
                fullWidth
                size="small"
                options={departmentOptions}
                value={department}
                inputValue={department}
                onInputChange={(_e, newValue) => setDepartment(newValue)}
                onChange={(_e, newValue) => setDepartment(newValue ?? '')}
                onBlur={() => rememberDepartment(department)}
                renderInput={(params) => <TextField {...params} label={t('department')} />}
              />
            </Grid>
            <Grid item xs={12} sm={6} md={3}>
              <TextField
                fullWidth
                size="small"
                select
                label={t('priorityLabel')}
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              >
                <MenuItem value="Normal">{t('priority.Normal')}</MenuItem>
                <MenuItem value="Urgent">{t('priority.Urgent')}</MenuItem>
                <MenuItem value="Critical">{t('priority.Critical')}</MenuItem>
              </TextField>
            </Grid>
            <Grid item xs={12} sm={6} md={3}>
              <TextField
                fullWidth
                size="small"
                select
                label={t('requestRaisedBy')}
                value={requestRaisedById}
                onChange={(e) => setRequestRaisedById(e.target.value)}
              >
                <MenuItem value=""><em>{t('select')}</em></MenuItem>
                {users.map((u) => (
                  <MenuItem key={u.id} value={u.id}>{u.name}</MenuItem>
                ))}
              </TextField>
            </Grid>
            <Grid item xs={12} sm={6} md={3}>
              <TextField
                fullWidth
                size="small"
                label={t('voucherNumber')}
                value={voucherNumber}
                onChange={(e) => setVoucherNumber(e.target.value)}
                inputProps={{ maxLength: 100 }}
              />
            </Grid>
          </Grid>

          {isServiceTab && (
            <Grid container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} sm={6} md={4}>
                <Autocomplete
                  freeSolo
                  fullWidth
                  size="small"
                  options={[...SERVICE_CATEGORY_OPTIONS]}
                  value={serviceCategory}
                  inputValue={serviceCategory}
                  onInputChange={(_e, newValue) => setServiceCategory(newValue)}
                  onChange={(_e, newValue) => setServiceCategory(newValue ?? '')}
                  renderOption={(props, opt) => <li {...props}>{serviceCategoryLabel(opt)}</li>}
                  renderInput={(params) => <TextField {...params} label={t('serviceCategory')} />}
                />
              </Grid>
              <Grid item xs={12} sm={3} md={4}>
                <TextField
                  fullWidth
                  size="small"
                  type="date"
                  label={t('periodFrom')}
                  value={servicePeriodStart}
                  onChange={(e) => setServicePeriodStart(e.target.value)}
                  InputLabelProps={{ shrink: true }}
                />
              </Grid>
              <Grid item xs={12} sm={3} md={4}>
                <TextField
                  fullWidth
                  size="small"
                  type="date"
                  label={t('periodTo')}
                  value={servicePeriodEnd}
                  onChange={(e) => setServicePeriodEnd(e.target.value)}
                  InputLabelProps={{ shrink: true }}
                />
              </Grid>
            </Grid>
          )}

          {/* Delivery & Billing Information */}
          <Typography variant="subtitle2" sx={{ mt: 1, mb: 1 }}>{t('deliveryBilling')}</Typography>
          <Grid container spacing={2} sx={{ mb: 2 }}>
            <Grid item xs={12} md={6}>
              <Box sx={{ p: 1, border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
                <Typography variant="caption" fontWeight={700} color="primary">{t('deliveryAddressCaps')}</Typography>
                <TextField fullWidth size="small" label={t('deliveryAddress')} value={deliveryAddress} onChange={(e) => setDeliveryAddress(e.target.value)} placeholder={t('deliveryPlaceholder')} sx={{ mt: 1 }} />
                <TextField fullWidth size="small" label={t('contactPerson')} value={contactPerson} onChange={(e) => setContactPerson(e.target.value)} sx={{ mt: 1 }} />
                <TextField fullWidth size="small" label={t('contactNumber')} value={contactNumber} onChange={(e) => setContactNumber(e.target.value)} sx={{ mt: 1 }} />
              </Box>
            </Grid>
            <Grid item xs={12} md={6}>
              <Box sx={{ p: 1, border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
                <Typography variant="caption" fontWeight={700} color="primary">{t('billTo')}</Typography>
                <TextField fullWidth size="small" label={t('billingAddress')} value={billingAddress} onChange={(e) => setBillingAddress(e.target.value)} placeholder={t('billingPlaceholder')} sx={{ mt: 1 }} />
                <TextField fullWidth size="small" label={t('stateCode')} value={stateCode} onChange={(e) => setStateCode(e.target.value)} sx={{ mt: 1 }} />
              </Box>
            </Grid>
          </Grid>

          <TextField
            fullWidth
            size="small"
            label={t('purpose')}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t('purposePlaceholder')}
            sx={{ mb: 2 }}
          />

          {/* Items table */}
          <Typography variant="subtitle2" sx={{ mb: 1 }}>{isServiceTab ? t('serviceDetails') : t('materialDetails')}</Typography>
          <TableContainer component={Paper} variant="outlined" sx={{ mb: 2, overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>{isServiceTab ? t('colServiceDesc') : t('colMaterialDesc')}</TableCell>
                  <TableCell>{isServiceTab ? t('colServiceCode') : t('colMaterialCode')}</TableCell>
                  <TableCell>{isServiceTab ? t('colScope') : t('colSpec')}</TableCell>
                  <TableCell align="right">{t('colQty')}</TableCell>
                  <TableCell>{t('colUnit')}</TableCell>
                  <TableCell>{isServiceTab ? t('colServiceDate') : t('colRequiredDate')}</TableCell>
                  <TableCell align="right">{t('colPrice')}</TableCell>
                  <TableCell>{t('gstRateLabel')}</TableCell>
                  <TableCell align="right">{t('colAmountWithGst')}</TableCell>
                  <TableCell>{t('colRemarks')}</TableCell>
                  <TableCell></TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {items.map((item, index) => (
                  <TableRow key={index}>
                    <TableCell>
                      <MaterialAutocomplete
                        value={item.materialName}
                        catalog={materialCatalog}
                        onTyped={(name, exact) => typeMaterial(index, name, exact)}
                        onPicked={(m) => pickMaterial(index, m)}
                        sx={{ minWidth: 160 }}
                      />
                    </TableCell>
                    <TableCell>
                      {/* The code comes from the item catalog (one material, one code). */}
                      <Typography variant="body2" sx={{ whiteSpace: 'nowrap' }} color={catalogItemOf(item) ? 'text.primary' : 'text.secondary'}>
                        {catalogItemOf(item)?.materialCode ?? (item.materialName.trim() ? t('newCode') : '')}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <SpecAutocomplete
                        item={catalogItemOf(item)}
                        value={item.specification ?? ''}
                        onChange={(spec) => updateItem(index, 'specification', spec)}
                        sx={{ minWidth: 150 }}
                      />
                    </TableCell>
                    <TableCell>
                      <TextField
                        size="small"
                        type="number"
                        value={item.quantity}
                        onChange={(e) => updateItem(index, 'quantity', e.target.value)}
                        sx={{ width: 60 }}
                        inputProps={{ style: { textAlign: 'right' }, inputMode: 'decimal' }}
                      />
                    </TableCell>
                    <TableCell>
                      <TextField
                        select
                        size="small"
                        value={item.unit ?? (isServiceTab ? 'hrs' : 'nos')}
                        onChange={(e) => updateItem(index, 'unit', e.target.value)}
                        sx={{ width: 90 }}
                      >
                        {(isServiceTab ? SERVICE_UNIT_OPTIONS : QTY_UNIT_OPTIONS).map((opt) => (
                          <MenuItem key={opt.value} value={opt.value}>{unitLabel(isServiceTab && opt.value === 'nos' ? 'nosUnits' : opt.value)}</MenuItem>
                        ))}
                      </TextField>
                    </TableCell>
                    <TableCell>
                      <TextField
                        size="small"
                        type="date"
                        value={item.requiredDate ?? ''}
                        onChange={(e) => updateItem(index, 'requiredDate', e.target.value)}
                        sx={{ width: 130 }}
                        InputLabelProps={{ shrink: true }}
                      />
                    </TableCell>
                    <TableCell>
                      <TextField
                        size="small"
                        type="number"
                        value={item.estimatedRate ?? ''}
                        onChange={(e) => updateItem(index, 'estimatedRate', e.target.value)}
                        placeholder={t('optional')}
                        sx={{ width: 100 }}
                        inputProps={{ min: 0, style: { textAlign: 'right' }, inputMode: 'decimal' }}
                      />
                      <PriceFlag result={priceChecks[index] ?? null} rate={item.estimatedRate} unit={item.unit} />
                    </TableCell>
                    <TableCell>
                      <TextField
                        select
                        size="small"
                        value={String(Number(item.gstRate) || 0)}
                        onChange={(e) => updateItem(index, 'gstRate', e.target.value)}
                        sx={{ width: 90 }}
                      >
                        {GST_RATES.map((r) => <MenuItem key={r} value={String(r)}>{r}%</MenuItem>)}
                      </TextField>
                    </TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap', fontWeight: 600 }}>
                      {lineBase(item) > 0
                        ? `₹${(lineBase(item) + lineGst(item)).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                        : '—'}
                    </TableCell>
                    <TableCell>
                      <TextField
                        size="small"
                        value={item.remarks ?? ''}
                        onChange={(e) => updateItem(index, 'remarks', e.target.value)}
                        sx={{ minWidth: 100 }}
                      />
                    </TableCell>
                    <TableCell>
                      <IconButton size="small" onClick={() => removeItem(index)} disabled={items.length <= 1}>
                        <DeleteIcon fontSize="small" />
                      </IconButton>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>

          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1, mb: 2 }}>
            <Button size="small" startIcon={<AddIcon />} onClick={addItem}>{t('addItem')}</Button>
            {estimatedTotal > 0 && (
              <Box sx={{ textAlign: 'right' }}>
                {estimatedGstAmount > 0 && (
                  <Typography variant="body2" color="text.secondary">
                    {t('subTotal')}: ₹{estimatedSubtotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    {' + '}{t('gstTotalLabel')}: ₹{estimatedGstAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </Typography>
                )}
                <Typography variant="subtitle2">
                  {t('estimatedTotal')}: ₹{estimatedTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </Typography>
                <Typography variant="caption" color="text.secondary">{t('estimatedTotalHint')}</Typography>
              </Box>
            )}
          </Box>

          {/* Technical Requirements */}
          <Typography variant="subtitle2" sx={{ mb: 1 }}>{isServiceTab ? t('termsService') : t('termsMaterial')}</Typography>
          <TextField
            fullWidth
            size="small"
            multiline
            minRows={3}
            value={technicalRequirements}
            onChange={(e) => setTechnicalRequirements(e.target.value)}
            placeholder={isServiceTab ? t('termsServicePlaceholder') : t('termsMaterialPlaceholder')}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setCreateOpen(false)}>{t('cancel')}</Button>
          {(!editRow || editRow.status === MPRStatus.DRAFT) && (
            <Button
              variant="outlined"
              onClick={() => handleSave(true)}
              disabled={createMutation.isPending}
              startIcon={createMutation.isPending && createMutation.variables?.asDraft ? <CircularProgress size={16} /> : null}
            >
              {t('saveDraft')}
            </Button>
          )}
          <Button
            variant="contained"
            onClick={() => handleSave()}
            disabled={createMutation.isPending}
            startIcon={createMutation.isPending && !createMutation.variables?.asDraft ? <CircularProgress size={16} /> : null}
          >
            {editRow ? t('updateMpr') : t('createMpr')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* Approve / Reject Dialog */}
      <ApprovalActionDialog
        open={approvalAction !== null}
        action={approvalAction?.action ?? 'approve'}
        entityLabel={approvalAction?.row.requestType === 'SERVICE' ? t('entityService') : t('entityMaterial')}
        pending={approveMutation.isPending || rejectMutation.isPending}
        error={error}
        onClearError={() => setError('')}
        onClose={() => setApprovalAction(null)}
        onConfirm={(payload) => {
          if (!approvalAction) return;
          if (approvalAction.action === 'approve') {
            approveMutation.mutate({ mprId: approvalAction.row.id, comments: payload.comments });
          } else {
            rejectMutation.mutate({ mprId: approvalAction.row.id, reason: payload.reason! });
          }
        }}
      />

      {/* Receipt Upload Dialog — NON_VENDOR fast path */}
      <ResponsiveDialog open={receiptRow !== null} onClose={() => { setReceiptRow(null); setReceiptFile(null); setReceiptNotes(''); }} maxWidth="sm" fullWidth>
        <DialogTitle>{t('receiptTitle', { n: receiptRow?.mprNumber })}</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '12px !important' }}>
          {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
          <Alert severity="info">{t('receiptInfo')}</Alert>
          <FilePicker
            file={receiptFile}
            onChange={setReceiptFile}
            accept="application/pdf,image/*"
            startIcon={<ReceiptIcon />}
            label={t('chooseReceipt')}
          />
          <TextField label={t('notesOptional')} value={receiptNotes} onChange={(e) => setReceiptNotes(e.target.value)} multiline minRows={2} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { setReceiptRow(null); setReceiptFile(null); setReceiptNotes(''); }} disabled={receiptMutation.isPending}>{t('cancel')}</Button>
          <Button variant="contained" disabled={!receiptFile || receiptMutation.isPending} onClick={() => receiptMutation.mutate()}>
            {receiptMutation.isPending ? <CircularProgress size={16} /> : t('uploadClose')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* Variance Dialog — Requested vs Quoted vs Ordered */}
      <ResponsiveDialog open={varianceRow !== null} onClose={() => setVarianceRow(null)} maxWidth="md" fullWidth>
        <DialogTitle>{t('varianceTitle', { n: varianceRow?.mprNumber })}</DialogTitle>
        <DialogContent>
          {varianceLoading ? (
            <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={28} /></Box>
          ) : varianceItems.length === 0 ? (
            <Typography color="text.secondary" sx={{ py: 2 }}>{t('noItemsCompare')}</Typography>
          ) : (
            <ResponsiveTable>
            <TableContainer sx={{ overflowX: 'auto' }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>{t('colMaterial')}</TableCell>
                    <TableCell align="right">{t('requested')}</TableCell>
                    <TableCell align="right">{t('quoted')}</TableCell>
                    <TableCell align="right">{t('ordered')}</TableCell>
                    <TableCell align="right">{t('qtyDeltaQuoted')}</TableCell>
                    <TableCell align="right">{t('qtyDeltaOrdered')}</TableCell>
                    <TableCell align="right">{t('rateDelta')}</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {varianceItems.map((row, i) => (
                    <TableRow key={i}>
                      <TableCell data-label={t('colMaterial')}>{row.materialName}</TableCell>
                      <TableCell data-label={t('requested')} align="right">{row.requestedQty}{row.unit ? ` ${row.unit}` : ''}</TableCell>
                      <TableCell data-label={t('quoted')} align="right">{row.quotedQty || '—'}</TableCell>
                      <TableCell data-label={t('ordered')} align="right">{row.orderedQty || '—'}</TableCell>
                      <TableCell data-label={t('qtyDeltaQuoted')} align="right" sx={{ color: row.qtyVarianceVsRequested !== 0 ? 'warning.main' : 'success.main', fontWeight: 600 }}>
                        {row.qtyVarianceVsRequested > 0 ? '+' : ''}{row.qtyVarianceVsRequested || 0}
                      </TableCell>
                      <TableCell data-label={t('qtyDeltaOrdered')} align="right" sx={{ color: row.qtyVarianceVsQuoted !== 0 ? 'warning.main' : 'success.main', fontWeight: 600 }}>
                        {row.qtyVarianceVsQuoted > 0 ? '+' : ''}{row.qtyVarianceVsQuoted || 0}
                      </TableCell>
                      <TableCell data-label={t('rateDelta')} align="right" sx={{ color: row.rateVarianceVsQuoted !== 0 ? 'warning.main' : 'success.main', fontWeight: 600 }}>
                        {row.rateVarianceVsQuoted > 0 ? '+' : ''}₹{row.rateVarianceVsQuoted || 0}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
            </ResponsiveTable>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setVarianceRow(null)}>{t('close')}</Button>
        </DialogActions>
      </ResponsiveDialog>
    </Box>
  );
}
