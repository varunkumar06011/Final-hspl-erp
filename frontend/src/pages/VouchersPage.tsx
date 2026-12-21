import { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Box,
  Typography,
  Button,
  Card,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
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
  Select,
  Stack,
  Tooltip,
  Divider,
} from '@mui/material';
import {
  Add as AddIcon,
  Search as SearchIcon,
  Refresh as RefreshIcon,
  Visibility as ViewIcon,
  Edit as EditIcon,
  Cancel as CancelIcon,
  Delete as DeleteIcon,
  ArrowDownward as ReceiptIcon,
  ArrowUpward as PaymentIcon,
  SwapHoriz as ContraIcon,
  ReceiptLong as JournalIcon,
  Undo as CreditNoteIcon,
  Description as DebitNoteIcon,
  ContentCopy as DuplicateIcon,
  Print as PrintIcon,
  Sort as ArrangeIcon,
} from '@mui/icons-material';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api, { extractErrorMessage } from '../config/api';
import { patchRow, pendingProps, removeRow, useOptimistic } from '../utils/optimistic';
import { fetchAllLedgers } from '../utils/ledgers';
import ResponsiveDialog from '../components/ResponsiveDialog';
import ResponsiveTable from '../components/ResponsiveTable';
import RefreshButton from '../components/RefreshButton';
import { enumLabel, formatCurrency, formatIndianNumber, formatDate, amountToWords, todayLocalDate } from '../utils/enumOptions';
import { VoucherType, LedgerGroup, Permission, UserRole, hasPermission } from '@hospital-erp/shared';
import LedgerAutocomplete, { type LedgerOption } from '../components/LedgerAutocomplete';
import PayeeAccountSelect, { NO_PAYEE, PayeeChoice, payeePayload } from '../components/bank/PayeeAccountSelect';
import { useAuthStore } from '../stores/authStore';
import VoucherProofAttachment from '../components/VoucherProofAttachment';
import { useDeepLinkRow } from '../hooks/useDeepLinkRow';
import {
  mapVoucher, printVoucherSheet,
  PaymentVoucherPrintPreview, ReceiptVoucherPrintPreview, JournalVoucherPrintPreview,
  type Voucher,
} from '../components/VoucherPrint';
import voucherTemplate from '../vochuer.png';
import receiptVoucherTemplate from '../Receipt.png';
import journalVoucherTemplate from '../Journal voucher.png';
import CommentsButton from '../components/CommentsButton';

import { useTranslation } from 'react-i18next';
import { useCreateReview } from '../components/CreateReview';
import { SavingCard } from '../components/SavingCard';
import { useToast } from '../components/ToastProvider';
import { useSavingCards, type SavingCardData } from '../utils/savingCards';
interface Ledger {
  id: string;
  name: string;
  group: string;
  currentBalance: number;
  isActive: boolean;
  linkedEntityType: string | null;
  linkedEntityId: string | null;
}

interface AuditLogEntry {
  id: string;
  action: string;
  timestamp: string;
  oldValue: Record<string, unknown> | null;
  newValue: Record<string, unknown> | null;
  user: { id: string; name: string; role: string } | null;
}

interface EntryForm {
  ledgerId: string;
  ledgerName: string;
  ledgerGroup: string;
  debit: string;
  credit: string;
  description: string;
  budgetHeadId: string;
}

interface BudgetHead {
  id: string;
  particulars: string;
  allocatedAmount?: number;
  actualAmount?: number;
  paidAmount?: number;
}

interface PendingInvoice {
  id: string;
  invoiceCode: string;
  invoiceNumber: string;
  vendorId: string;
  vendorName: string;
  totalAmount: number;
  totalSettled: number;
  outstanding: number;
}

interface BillSettlementForm {
  invoiceId: string;
  amount: string;
}

/** Paid / part-paid state of a voucher and links to the payments behind it. */
function VoucherPaymentRefs({ voucher, detailed }: { voucher: Voucher; detailed?: boolean }) {
  const navigate = useNavigate();
  const open = (id: string) => (e: React.MouseEvent) => {
    e.stopPropagation();
    navigate(`/payments?id=${id}`);
  };
  const { settlement, paidBy = [], records = [] } = voucher;
  return (
    <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', flexDirection: detailed ? 'column' : 'row', alignItems: 'flex-start' }}>
      {settlement && !detailed && (
        <Chip
          size="small"
          variant="outlined"
          color={settlement.status === 'PAID' ? 'success' : settlement.status === 'PARTIALLY_PAID' ? 'warning' : 'default'}
          label={enumLabel(settlement.status)}
        />
      )}
      {paidBy.map((p) => (
        <Chip
          key={p.id}
          size="small"
          variant="outlined"
          color="primary"
          onClick={open(p.payment.id)}
          label={detailed ? `${p.payment.paymentCode} · ${formatCurrency(p.amount)} · ${enumLabel(p.payment.status)}` : p.payment.paymentCode}
          sx={{ opacity: p.payment.status === 'PAID' ? 1 : 0.65 }}
        />
      ))}
      {records.map((r) => (
        <Chip key={r.id} size="small" variant="outlined" color="primary" onClick={open(r.id)} label={r.paymentCode} />
      ))}
    </Box>
  );
}

const VOUCHER_TYPES = [
  { value: VoucherType.RECEIPT, label: 'Receipt (F6)', icon: <ReceiptIcon />, color: 'success' as const, desc: 'Money received — debit bank/cash, credit party/income' },
  { value: VoucherType.PAYMENT, label: 'Payment (F5)', icon: <PaymentIcon />, color: 'error' as const, desc: 'Money paid — debit expense/party, credit bank/cash' },
  { value: VoucherType.CONTRA, label: 'Contra (F4)', icon: <ContraIcon />, color: 'info' as const, desc: 'Bank↔Cash transfer — no P&L impact' },
  { value: VoucherType.JOURNAL, label: 'Journal (F7)', icon: <JournalIcon />, color: 'default' as const, desc: 'Generic adjustment entry' },
  { value: VoucherType.CREDIT_NOTE, label: 'Credit Note', icon: <CreditNoteIcon />, color: 'warning' as const, desc: 'Sales return / vendor refund' },
  { value: VoucherType.DEBIT_NOTE, label: 'Debit Note', icon: <DebitNoteIcon />, color: 'warning' as const, desc: 'Purchase return / expense debit' },
];

const VOUCHER_TYPE_COLORS: Record<string, 'success' | 'error' | 'info' | 'warning' | 'default' | 'primary'> = {
  RECEIPT: 'success',
  PAYMENT: 'error',
  CONTRA: 'info',
  JOURNAL: 'default',
  PURCHASE: 'primary',
  CREDIT_NOTE: 'warning',
  DEBIT_NOTE: 'warning',
};

export default function VouchersPage() {
  const { t: tr } = useTranslation('vouchers2');
  const { t: tv } = useTranslation('vendors');
  const { t: tc } = useTranslation();
  const toast = useToast();
  // Vouchers sent and not yet confirmed (page state, not the query cache: a refetch would make them vanish).
  const saving = useSavingCards();
  const user = useAuthStore((s) => s.user);
  const canReverseVoucher = !!user && hasPermission(user.role as UserRole, Permission.REVERSE_VOUCHER, user.extraPermissions);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(20);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [minAmount, setMinAmount] = useState('');
  const [maxAmount, setMaxAmount] = useState('');
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  // Create dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedVoucherType, setSelectedVoucherType] = useState<VoucherType>(VoucherType.RECEIPT);
  const [voucherNumberSuffix, setVoucherNumberSuffix] = useState('');
  const [voucherDate, setVoucherDate] = useState('');
  const [voucherDescription, setVoucherDescription] = useState('');
  const [vendorBillNumber, setVendorBillNumber] = useState('');
  const { t: td } = useTranslation('dupbills');
  const [entries, setEntries] = useState<EntryForm[]>([]);
  // Bill-wise settlement (for PAYMENT vouchers paying a vendor)
  const [billSettlements, setBillSettlements] = useState<BillSettlementForm[]>([]);
  // Cost center popup state (Tally-style: popup after amount entry)
  const [costCenterPopup, setCostCenterPopup] = useState<{ entryIndex: number } | null>(null);
  // Bill settlement popup state (Tally-style: popup when paying a vendor)
  const [billPopupOpen, setBillPopupOpen] = useState(false);

  // Simple voucher form state (Payment/Receipt/Contra — no table, just a form)
  // For Receipt: partyLedger = who gave money (Cr), cashBankLedger = where deposited (Dr)
  // For Payment: partyLedger = who receives money (Dr), cashBankLedger = where paid from (Cr)
  // For Contra:  fromLedger = source (Cr), toLedger = destination (Dr)
  const [simplePartyLedger, setSimplePartyLedger] = useState('');
  const [simplePartyLedgerGroup, setSimplePartyLedgerGroup] = useState('');
  const [simpleCashBankLedger, setSimpleCashBankLedger] = useState('');
  const [simpleAmount, setSimpleAmount] = useState('');
  const [simpleCostCenter, setSimpleCostCenter] = useState('');
  // For Contra — two bank/cash ledgers
  const [simpleFromLedger, setSimpleFromLedger] = useState('');
  const [simpleToLedger, setSimpleToLedger] = useState('');
  // Tally-style: cheque details for bank payments/receipts
  const [chequeNumber, setChequeNumber] = useState('');
  const [chequeDate, setChequeDate] = useState('');
  // Proof attachment — pending file held in memory until voucher is saved
  const [pendingProofFile, setPendingProofFile] = useState<File | null>(null);

  // Detail dialog
  const [detailVoucher, setDetailVoucher] = useState<Voucher | null>(null);
  // Print preview uses a fresh persisted voucher read, never the list row state.
  const [printVoucherId, setPrintVoucherId] = useState<string | null>(null);
  // Editing state — when set, the create dialog acts as an edit dialog
  const [editingVoucherId, setEditingVoucherId] = useState<string | null>(null);
  // updatedAt of the voucher when its edit dialog was opened (stale-edit guard).
  const [editingVoucherOpenedAt, setEditingVoucherOpenedAt] = useState<string | undefined>(undefined);
  // Set when the voucher form was opened from a payment request ("Post to Ledgers")
  const [linkedPaymentRequest, setLinkedPaymentRequest] = useState<{
    id: string; paymentCode: string; type: string; amount: number;
    vendorId?: string | null; paymentMode?: string | null; vendorBankAccountId?: string | null;
  } | null>(null);
  // The vendor bank account a bank payment goes to, confirmed by the payer.
  const [payee, setPayee] = useState<PayeeChoice>(NO_PAYEE);

  const queryClient = useQueryClient();
  // Status changes show on the list at once and are undone if the server refuses.
  const { apply, undo } = useOptimistic();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['/vouchers', page, pageSize, search, typeFilter, dateFilter, minAmount, maxAmount],
    queryFn: async () => {
      const params: Record<string, unknown> = { page: page + 1, pageSize };
      if (search) params.search = search;
      if (typeFilter) params.voucherType = typeFilter;
      if (dateFilter) params.date = dateFilter;
      if (minAmount) params.minAmount = minAmount;
      if (maxAmount) params.maxAmount = maxAmount;
      const response = await api.get('/vouchers', { params });
      return response.data;
    },
  });

  // Fetch all ledgers for entry selection (include inactive — Tally shows all)
  const { data: ledgersData } = useQuery({
    queryKey: ['/ledgers', 'all-for-voucher'],
    queryFn: () => fetchAllLedgers(),
  });

  // Fetch budget heads for cost center allocation
  const { data: budgetHeadsData } = useQuery({
    queryKey: ['/budget-heads', 'all-active'],
    queryFn: async () => {
      const response = await api.get('/budget-heads', { params: { page: 1, pageSize: 100 } });
      return response.data;
    },
  });

  // Fetch pending vendor invoices for bill-wise settlement (only for PAYMENT vouchers)
  const { data: pendingInvoicesData } = useQuery({
    queryKey: ['/invoices', 'pending-for-settlement'],
    queryFn: async () => {
      const response = await api.get('/invoices', { params: { page: 1, pageSize: 100, verificationStatus: 'VERIFIED' } });
      return response.data;
    },
    enabled: selectedVoucherType === VoucherType.PAYMENT && createOpen,
  });

  // Fetch audit logs for the voucher shown in the detail dialog
  const { data: voucherAuditLogs } = useQuery({
    queryKey: ['/audit-logs', 'voucher', detailVoucher?.id],
    queryFn: async () => {
      const response = await api.get('/audit-logs', {
        params: { entityType: 'VOUCHER', entityId: detailVoucher!.id, page: 1, pageSize: 50 },
      });
      return response.data;
    },
    enabled: !!detailVoucher,
    retry: false,
  });

  const { data: printVoucher, isLoading: isPrintVoucherLoading, isError: isPrintVoucherError } = useQuery<Voucher>({
    queryKey: ['/vouchers', 'print', printVoucherId],
    queryFn: async () => mapVoucher((await api.get(`/vouchers/${printVoucherId}`)).data),
    enabled: !!printVoucherId,
  });

  // Deep-link from Payments page: /vouchers?paymentRequest=<id> opens a
  // pre-filled PAYMENT voucher. On save, the backend marks the request PAID.
  useEffect(() => {
    const prId = searchParams.get('paymentRequest');
    if (!prId) return;
    const params = new URLSearchParams(searchParams);
    params.delete('paymentRequest');
    setSearchParams(params, { replace: true });
    api.get(`/payments/${prId}/voucher-prefill`)
      .then((res) => {
        const { paymentRequest: pr, partyLedger } = res.data;
        openCreate(VoucherType.PAYMENT);
        setLinkedPaymentRequest({
          id: pr.id, paymentCode: pr.paymentCode, type: pr.type, amount: Number(pr.amount),
          vendorId: pr.vendor?.id, paymentMode: pr.paymentMode, vendorBankAccountId: pr.vendorBankAccountId,
        });
        setSimpleAmount(String(Number(pr.amount)));
        setVoucherDescription(`Payment: ${pr.paymentCode} (${pr.type})`);
        setVoucherDate(todayLocalDate());
        if (pr.chequeNumber) setChequeNumber(String(pr.chequeNumber));
        if (pr.budgetHead?.id) setSimpleCostCenter(pr.budgetHead.id);
        if (partyLedger) {
          // Ensure the resolved ledger is in the autocomplete's list so it displays
          queryClient.setQueryData(['/ledgers', 'all-for-voucher'], (old: { data?: LedgerOption[] } | undefined) => {
            if (!old?.data || old.data.some((l) => l.id === partyLedger.id)) return old;
            return { ...old, data: [...old.data, partyLedger as LedgerOption] };
          });
          setSimplePartyLedger(partyLedger.id);
          setSimplePartyLedgerGroup(partyLedger.group);
        }
      })
      .catch((err) => setError(extractErrorMessage(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const review = useCreateReview();
  // Everything the save needs is captured when the person confirms (the form closes at once and may be
  // changed later), so neither the request nor its success handler reads the form afterwards.
  type CreateVoucherVars = {
    payload: Record<string, unknown>;
    proofFile: File | null;
    linked: typeof linkedPaymentRequest;
    card: Omit<SavingCardData, 'id'>;
  };
  const createMutation = useMutation({
    mutationFn: async ({ payload }: CreateVoucherVars) => {
      const response = await api.post('/vouchers', payload);
      return response.data;
    },
    // The dialog closes and a "Saving…" card shows at once; the posting runs behind it.
    onMutate: ({ card }) => {
      setCreateOpen(false);
      setError('');
      return { pendingId: saving.add(card) };
    },
    onSuccess: async (data, { proofFile, linked }) => {
      // Voucher was created from a payment request — the request is now PAID.
      // Return to the Payments page so the updated status is visible.
      const finishLinked = () => {
        if (!linked) return;
        queryClient.invalidateQueries({ queryKey: ['/payments'] });
        setLinkedPaymentRequest(null);
        // The request is now PAID: the Payments page opens the "send confirmation" window for it.
        navigate('/payments', { state: { justPaid: [linked.id] } });
      };
      // Upload proof attachment if one was selected (non-blocking — voucher is already saved)
      if (proofFile && data.voucherId) {
        try {
          const formData = new FormData();
          formData.append('file', proofFile);
          formData.append('entityType', 'VOUCHER');
          formData.append('entityId', data.voucherId);
          formData.append('description', 'Proof attachment for voucher');
          await api.post('/attachments/upload', formData, {
            headers: { 'Content-Type': 'multipart/form-data' },
          });
        } catch {
          // Voucher is saved — attachment failure is non-fatal, just show a note
          setSuccessMsg(tr('okPostedNoProof', { n: data.jvNumber }));
          setPendingProofFile(null);
          setCreateOpen(false);
          queryClient.invalidateQueries({ queryKey: ['/vouchers'] });
          queryClient.invalidateQueries({ queryKey: ['/ledgers'] });
          queryClient.invalidateQueries({ queryKey: ['/bank-accounts'] });
          queryClient.invalidateQueries({ queryKey: ['/cash-accounts'] });
          setTimeout(() => setSuccessMsg(''), 6000);
          finishLinked();
          return;
        }
      }
      setPendingProofFile(null);
      queryClient.invalidateQueries({ queryKey: ['/vouchers'] });
      queryClient.invalidateQueries({ queryKey: ['/ledgers'] });
      queryClient.invalidateQueries({ queryKey: ['/bank-accounts'] });
      queryClient.invalidateQueries({ queryKey: ['/cash-accounts'] });
      setCreateOpen(false);
      setSuccessMsg(tr('okPosted', { n: data.jvNumber }));
      setTimeout(() => setSuccessMsg(''), 4000);
      finishLinked();
    },
    // Refused: the dialog comes back with everything typed and the reason on top; nothing was posted.
    onError: (err: unknown, _vars, context) => {
      saving.remove(context?.pendingId);
      setCreateOpen(true);
      setError(extractErrorMessage(err));
    },
    onSettled: (_data, _err, _vars, context) => {
      saving.removeAfter(context?.pendingId, queryClient.invalidateQueries({ queryKey: ['/vouchers'] }));
    },
  });

  const updateMutation = useMutation({
    mutationFn: async (payload: { id: string; data: Record<string, unknown>; openedAt?: string }) => {
      const response = await api.patch(`/vouchers/${payload.id}`, payload.data, payload.openedAt ? { headers: { 'x-expected-updated-at': payload.openedAt } } : undefined);
      return response.data;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/vouchers'] });
      queryClient.invalidateQueries({ queryKey: ['/ledgers'] });
      queryClient.invalidateQueries({ queryKey: ['/bank-accounts'] });
      queryClient.invalidateQueries({ queryKey: ['/cash-accounts'] });
      queryClient.invalidateQueries({ queryKey: ['/audit-logs'] });
      setCreateOpen(false);
      setEditingVoucherId(null);
      setDetailVoucher(null);
      setSuccessMsg(tr('okUpdated', { n: data.jvNumber }));
      setTimeout(() => setSuccessMsg(''), 4000);
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
  });

  const cancelMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await api.post(`/vouchers/${id}/cancel`);
      return response.data;
    },
    onSuccess: () => {
      setSuccessMsg(tr('okCancelled'));
      setTimeout(() => setSuccessMsg(''), 4000);
    },
    onMutate: (id) => {
      setDetailVoucher(null);
      return apply(['/vouchers'], patchRow(id, { status: 'CANCELLED' }));
    },
    onError: (err: unknown, _vars, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/vouchers'] });
      queryClient.invalidateQueries({ queryKey: ['/ledgers'] });
      queryClient.invalidateQueries({ queryKey: ['/bank-accounts'] });
      queryClient.invalidateQueries({ queryKey: ['/cash-accounts'] });
      queryClient.invalidateQueries({ queryKey: ['/audit-logs'] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await api.delete(`/vouchers/${id}`);
      return response.data;
    },
    onSuccess: () => {
      setSuccessMsg(tr('okDeleted'));
      setTimeout(() => setSuccessMsg(''), 4000);
    },
    onMutate: (id) => {
      setDetailVoucher(null);
      return apply(['/vouchers'], removeRow(id));
    },
    onError: (err: unknown, _vars, snapshot) => {
      undo(snapshot, err);
      setError(extractErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/vouchers'] });
      queryClient.invalidateQueries({ queryKey: ['/audit-logs'] });
    },
  });

  // Re-hands the existing voucher numbers out in date order; nothing else on a voucher changes.
  const arrangeMutation = useMutation({
    mutationFn: async (voucherType: string) => {
      const response = await api.post('/vouchers/arrange-by-date', voucherType ? { voucherType } : {});
      return response.data as { renumbered: number };
    },
    onSuccess: (data) => {
      setSuccessMsg(data.renumbered ? tr('okArranged', { n: data.renumbered }) : tr('okAlreadyArranged'));
      setTimeout(() => setSuccessMsg(''), 5000);
    },
    onError: (err: unknown) => setError(extractErrorMessage(err)),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['/vouchers'] });
      queryClient.invalidateQueries({ queryKey: ['/ledgers'] });
      queryClient.invalidateQueries({ queryKey: ['/bank-accounts'] });
      queryClient.invalidateQueries({ queryKey: ['/cash-accounts'] });
      queryClient.invalidateQueries({ queryKey: ['/audit-logs'] });
    },
  });

  const resetForm = () => {
    setVoucherDate('');
    setVoucherDescription('');
    setVendorBillNumber('');
    setEntries([
      { ledgerId: '', ledgerName: '', ledgerGroup: '', debit: '', credit: '', description: '', budgetHeadId: '' },
      { ledgerId: '', ledgerName: '', ledgerGroup: '', debit: '', credit: '', description: '', budgetHeadId: '' },
    ]);
    setBillSettlements([]);
    setCostCenterPopup(null);
    setBillPopupOpen(false);
    // Reset simple form
    setSimplePartyLedger('');
    setSimplePartyLedgerGroup('');
    setSimpleCashBankLedger('');
    setSimpleAmount('');
    setSimpleCostCenter('');
    setSimpleFromLedger('');
    setSimpleToLedger('');
    setChequeNumber('');
    setChequeDate('');
    setPendingProofFile(null);
    setLinkedPaymentRequest(null);
    setError('');
  };

  const openCreate = (type: VoucherType) => {
    // The form still holds a voucher that is being saved; a refused save reopens it with everything typed.
    if (createMutation.isPending) { toast.info(tc('optimistic.saving')); return; }
    setSelectedVoucherType(type);
    setEditingVoucherId(null);
    resetForm();
    setPayee(NO_PAYEE);
    setCreateOpen(true);
  };

  // Keyboard shortcuts: F4=Contra, F5=Payment, F6=Receipt, F7=Journal
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Don't trigger when a dialog is open or when typing in a field
      if (createOpen || detailVoucher) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const map: Record<string, VoucherType> = {
        F4: VoucherType.CONTRA,
        F5: VoucherType.PAYMENT,
        F6: VoucherType.RECEIPT,
        F7: VoucherType.JOURNAL,
      };
      const vt = map[e.key];
      if (vt) {
        e.preventDefault();
        openCreate(vt);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [createOpen, detailVoucher]);

  // Duplicate a voucher — opens create dialog pre-filled with the voucher's data
  const duplicateVoucher = (voucher: Voucher) => {
    // The form still holds a voucher that is being saved; a refused save reopens it with everything typed.
    if (createMutation.isPending) { toast.info(tc('optimistic.saving')); return; }
    setEditingVoucherId(null);
    setSelectedVoucherType(voucher.voucherType as VoucherType);
    setPayee(NO_PAYEE);
    setVoucherDate(todayLocalDate()); // today, not the original date
    setVoucherDescription(voucher.description ?? '');
    setBillSettlements([]);
    setError('');
    setDetailVoucher(null);

    // For simple vouchers, fill the simple form
    const vType = voucher.voucherType as VoucherType;
    if (vType === VoucherType.PAYMENT || vType === VoucherType.RECEIPT || vType === VoucherType.CONTRA) {
      // Find the party entry (non-bank/cash) and the bank/cash entry
      const partyEntry = voucher.entries.find((e) =>
        e.ledgerGroup !== LedgerGroup.BANK && e.ledgerGroup !== LedgerGroup.CASH
      );
      const cashBankEntry = voucher.entries.find((e) =>
        e.ledgerGroup === LedgerGroup.BANK || e.ledgerGroup === LedgerGroup.CASH
      );
      if (vType === VoucherType.CONTRA) {
        // For contra: Dr = to, Cr = from
        const drEntry = voucher.entries.find((e) => e.debit > 0);
        const crEntry = voucher.entries.find((e) => e.credit > 0);
        setSimpleFromLedger(crEntry?.ledgerName ? (ledgers.find((l) => l.name === crEntry.ledgerName)?.id ?? '') : '');
        setSimpleToLedger(drEntry?.ledgerName ? (ledgers.find((l) => l.name === drEntry.ledgerName)?.id ?? '') : '');
      } else {
        // Can't reuse ledger IDs — user must re-select by typing
        setSimplePartyLedger('');
        setSimplePartyLedgerGroup(partyEntry?.ledgerGroup ?? '');
        setSimpleCashBankLedger(cashBankEntry?.ledgerName ? (ledgers.find((l) => l.name === cashBankEntry.ledgerName)?.id ?? '') : '');
        setSimpleAmount(String(partyEntry?.debit || partyEntry?.credit || ''));
        setSimpleCostCenter('');
      }
    } else {
      // For journal/multi-line, fill the entries table
      setEntries(
        voucher.entries.map((e) => ({
          ledgerId: '',
          ledgerName: e.ledgerName,
          ledgerGroup: e.ledgerGroup,
          debit: String(e.debit),
          credit: String(e.credit),
          description: e.description ?? '',
          budgetHeadId: '',
        })),
      );
    }
    setCreateOpen(true);
  };

  // Edit a posted voucher — opens create dialog pre-filled with the voucher's data, keeping ledger IDs
  const editVoucher = (voucher: Voucher) => {
    // The form still holds a voucher that is being saved; a refused save reopens it with everything typed.
    if (createMutation.isPending) { toast.info(tc('optimistic.saving')); return; }
    setEditingVoucherId(voucher.id);
    setEditingVoucherOpenedAt((voucher as { updatedAt?: string }).updatedAt);
    setSelectedVoucherType(voucher.voucherType as VoucherType);
    setVoucherNumberSuffix(voucher.jvNumber.match(/(\d+)$/)?.[1] ?? '');
    setVoucherDate(voucher.date ? new Date(voucher.date).toISOString().split('T')[0] : '');
    setVoucherDescription(voucher.description ?? '');
    setBillSettlements([]);
    setChequeNumber(voucher.chequeNumber ?? '');
    setChequeDate(voucher.chequeDate ? new Date(voucher.chequeDate).toISOString().split('T')[0] : '');
    setError('');
    setDetailVoucher(null);

    const vType = voucher.voucherType as VoucherType;
    if (vType === VoucherType.PAYMENT || vType === VoucherType.RECEIPT || vType === VoucherType.CONTRA) {
      const partyEntry = voucher.entries.find((e) =>
        e.ledgerGroup !== LedgerGroup.BANK && e.ledgerGroup !== LedgerGroup.CASH
      );
      const cashBankEntry = voucher.entries.find((e) =>
        e.ledgerGroup === LedgerGroup.BANK || e.ledgerGroup === LedgerGroup.CASH
      );
      if (vType === VoucherType.CONTRA) {
        const drEntry = voucher.entries.find((e) => e.debit > 0);
        const crEntry = voucher.entries.find((e) => e.credit > 0);
        setSimpleFromLedger(crEntry?.ledgerId ?? '');
        setSimpleToLedger(drEntry?.ledgerId ?? '');
      } else {
        setSimplePartyLedger(partyEntry?.ledgerId ?? '');
        setSimplePartyLedgerGroup(partyEntry?.ledgerGroup ?? '');
        setSimpleCashBankLedger(cashBankEntry?.ledgerId ?? '');
        setSimpleAmount(String(partyEntry?.debit || partyEntry?.credit || ''));
        setSimpleCostCenter(partyEntry?.budgetHead?.id ?? '');
      }
    } else {
      // For journal/multi-line, fill the entries table with actual ledger IDs
      setEntries(
        voucher.entries.map((e) => ({
          ledgerId: e.ledgerId,
          ledgerName: e.ledgerName,
          ledgerGroup: e.ledgerGroup,
          debit: String(e.debit),
          credit: String(e.credit),
          description: e.description ?? '',
          budgetHeadId: e.budgetHead?.id ?? '',
        })),
      );
    }
    setCreateOpen(true);
  };

  const addEntry = () => {
    setEntries([...entries, { ledgerId: '', ledgerName: '', ledgerGroup: '', debit: '', credit: '', description: '', budgetHeadId: '' }]);
  };

  const removeEntry = (index: number) => {
    if (entries.length <= 2) return;
    setEntries(entries.filter((_, i) => i !== index));
  };

  const updateEntry = (index: number, field: keyof EntryForm, value: string) => {
    const updated = [...entries];
    updated[index] = { ...updated[index], [field]: value };
    if (field === 'debit' && value) updated[index].credit = '';
    if (field === 'credit' && value) updated[index].debit = '';
    setEntries(updated);
  };

  // Handle ledger selection from Autocomplete
  const selectLedger = (index: number, ledgerId: string, ledger: LedgerOption | null) => {
    const updated = [...entries];
    updated[index] = {
      ...updated[index],
      ledgerId,
      ledgerName: ledger?.name ?? '',
      ledgerGroup: ledger?.group ?? '',
    };
    setEntries(updated);
  };

  // ── Tally-style smart defaults ──
  // For Payment: row 0 = Dr (party/expense), row 1 = Cr (Cash/Bank auto)
  // For Receipt: row 0 = Cr (party/income), row 1 = Dr (Cash/Bank auto)
  // For Contra: both rows = Bank/Cash only
  // For Journal: free entry
  const isSimpleVoucher = selectedVoucherType === VoucherType.PAYMENT
    || selectedVoucherType === VoucherType.RECEIPT
    || selectedVoucherType === VoucherType.CONTRA;

  // Which side does the user enter amount on? (row 0)
  const userEntrySide: 'debit' | 'credit' = selectedVoucherType === VoucherType.PAYMENT ? 'debit' : 'credit';
  // Which side is auto-filled? (row 1)
  const autoSide: 'debit' | 'credit' = userEntrySide === 'debit' ? 'credit' : 'debit';

  // For Payment/Receipt/Contra, the bank/cash side is restricted to these groups
  const cashBankGroups = [LedgerGroup.BANK, LedgerGroup.CASH];

  // Auto-balance: when user enters amount on row 0, auto-fill row 1
  const handleAmountChange = (index: number, field: 'debit' | 'credit', value: string) => {
    const updated = [...entries];
    updated[index] = { ...updated[index], [field]: value.replace(/,/g, '') };
    // Clear the other side on this row
    const otherSide = field === 'debit' ? 'credit' : 'debit';
    updated[index][otherSide] = '';

    const numValue = Number(value.replace(/,/g, '')) || 0;

    // For simple vouchers (Payment/Receipt/Contra) with exactly 2 rows:
    // auto-fill the opposite side on the other row
    if (isSimpleVoucher && entries.length === 2) {
      const otherIndex = index === 0 ? 1 : 0;
      if (field === userEntrySide) {
        // User entered amount on their side → auto-fill the auto side on the other row
        updated[otherIndex][userEntrySide] = '';
        updated[otherIndex][autoSide] = String(numValue);
      } else if (field === autoSide && index === 1) {
        // User manually changed the auto side → back-fill the user side on row 0
        updated[0][userEntrySide] = String(numValue);
        updated[0][autoSide] = '';
      }
    } else if (entries.length === 2) {
      // For Journal/Credit Note/Debit Note with exactly 2 rows:
      // auto-fill the opposite side on the other row
      const otherIndex = index === 0 ? 1 : 0;
      updated[otherIndex][field] = '';
      updated[otherIndex][otherSide] = String(numValue);
    }
    setEntries(updated);
  };

  const ledgerIsExpense = (group: string) => {
    return group === LedgerGroup.DIRECT_EXPENSE || group === LedgerGroup.INDIRECT_EXPENSE || group === LedgerGroup.PURCHASE;
  };

  const totalDebit = entries.reduce((sum, e) => sum + (Number(e.debit) || 0), 0);
  const totalCredit = entries.reduce((sum, e) => sum + (Number(e.credit) || 0), 0);
  const isBalanced = Math.abs(totalDebit - totalCredit) < 0.01 && totalDebit > 0;
  const balanceDiff = totalDebit - totalCredit;

  // A new payment from a bank account to a vendor (not by cheque) needs the vendor's account.
  const payeeVendorId = (() => {
    if (editingVoucherId || selectedVoucherType !== VoucherType.PAYMENT || chequeNumber.trim()) return null;
    const linkOf = (id: string) => ((ledgersData?.data ?? []) as Ledger[]).find((l) => l.id === id);
    if (linkOf(simpleCashBankLedger)?.linkedEntityType !== 'BANK_ACCOUNT') return null;
    if (linkedPaymentRequest) {
      const mode = linkedPaymentRequest.paymentMode;
      return !mode || mode === 'BANK_TRANSFER' ? (linkedPaymentRequest.vendorId ?? null) : null;
    }
    const party = linkOf(simplePartyLedger);
    return party?.linkedEntityType === 'VENDOR' ? party.linkedEntityId : null;
  })();

  const submitVoucher = (payload: Record<string, unknown>) => {
    if (editingVoucherId) {
      updateMutation.mutate({ id: editingVoucherId, data: { ...payload, jvNumber: voucherNumberSuffix }, openedAt: editingVoucherOpenedAt });
    } else {
      const entries = (payload.entries as { debit?: number }[] | undefined) ?? [];
      const amount = entries.reduce((sum, e) => sum + (Number(e.debit) || 0), 0);
      const vars: CreateVoucherVars = {
        payload,
        proofFile: pendingProofFile,
        linked: linkedPaymentRequest,
        card: {
          heading: tr(`vt_${selectedVoucherType}`),
          chips: voucherDate ? [formatDate(voucherDate)] : [],
          lines: [String(payload.description ?? ''), formatCurrency(amount)],
        },
      };
      review(() => createMutation.mutate(vars));
    }
  };

  const handleCreate = () => {
    setError('');

    // Block future dates
    if (voucherDate) {
      const today = todayLocalDate();
      if (voucherDate > today) {
        setError(tr('errFuture'));
        return;
      }
    }

    // ── For simple vouchers (Payment/Receipt/Contra), build entries from the form ──
    if (isSimpleVoucher) {
      const amount = Number(simpleAmount.replace(/,/g, '')) || 0;
      if (amount <= 0) {
        setError(tr('errAmount'));
        return;
      }

      if (selectedVoucherType === VoucherType.CONTRA) {
        // Contra: Dr toLedger, Cr fromLedger
        if (!simpleFromLedger) { setError(tr('errFrom')); return; }
        if (!simpleToLedger) { setError(tr('errTo')); return; }
        if (simpleFromLedger === simpleToLedger) { setError(tr('errSame')); return; }
        const payload = {
          voucherType: selectedVoucherType,
          date: voucherDate || undefined,
          description: voucherDescription || undefined,
          entries: [
            { ledgerId: simpleToLedger, debit: amount, credit: 0 },
            { ledgerId: simpleFromLedger, debit: 0, credit: amount },
          ],
        };
        submitVoucher(payload);
        return;
      }

      // Payment: Dr party, Cr cashBank
      // Receipt: Dr cashBank, Cr party
      if (!simplePartyLedger) { setError(tr('errLedger')); return; }
      if (!simpleCashBankLedger) { setError(tr('errCashBank')); return; }

      const isPayment = selectedVoucherType === VoucherType.PAYMENT;
      const partyEntry = {
        ledgerId: simplePartyLedger,
        debit: isPayment ? amount : 0,
        credit: isPayment ? 0 : amount,
        budgetHeadId: simpleCostCenter || undefined,
      };
      const cashBankEntry = {
        ledgerId: simpleCashBankLedger,
        debit: isPayment ? 0 : amount,
        credit: isPayment ? amount : 0,
      };

      // Validate bill settlements
      const validSettlements = billSettlements.filter((s) => s.invoiceId && Number(s.amount) > 0);
      const settlementTotal = validSettlements.reduce((s, b) => s + (Number(b.amount) || 0), 0);
      if (settlementTotal > amount + 0.01) {
        setError(tr('errSettlePay', { a: formatIndianNumber(settlementTotal), b: formatIndianNumber(amount) }));
        return;
      }

      if (payeeVendorId && !payee.ready) {
        setError(tv('payeeRequired'));
        return;
      }

      const payload = {
        ...(payeeVendorId ? payeePayload(payee) : {}),
        voucherType: selectedVoucherType,
        date: voucherDate || undefined,
        description: voucherDescription || undefined,
        entries: [partyEntry, cashBankEntry],
        chequeNumber: chequeNumber || undefined,
        chequeDate: chequeDate || undefined,
        billSettlements: validSettlements.length > 0
          ? validSettlements.map((s) => ({ invoiceId: s.invoiceId, amount: Number(s.amount) }))
          : undefined,
        paymentRequestId: linkedPaymentRequest?.id || undefined,
      };
      submitVoucher(payload);
      return;
    }

    // ── For Journal / Credit Note / Debit Note — use the table-based entries ──
    if (!isBalanced) {
      setError(tr('errBalance', { a: formatIndianNumber(totalDebit), b: formatIndianNumber(totalCredit) }));
      return;
    }
    for (let i = 0; i < entries.length; i++) {
      if (!entries[i].ledgerId) {
        setError(tr('errEntryLedger', { i: i + 1 }));
        return;
      }
    }
    const validSettlements = billSettlements.filter((s) => s.invoiceId && Number(s.amount) > 0);
    const settlementTotal = validSettlements.reduce((s, b) => s + (Number(b.amount) || 0), 0);
    if (settlementTotal > totalCredit + 0.01) {
      setError(tr('errSettleCr', { a: formatIndianNumber(settlementTotal), b: formatIndianNumber(totalCredit) }));
      return;
    }
    const payload = {
      voucherType: selectedVoucherType,
      date: voucherDate || undefined,
      description: voucherDescription || undefined,
      billNumber: !editingVoucherId && (selectedVoucherType === VoucherType.PURCHASE || selectedVoucherType === VoucherType.JOURNAL) ? vendorBillNumber.trim() || undefined : undefined,
      entries: entries.map((e) => ({
        ledgerId: e.ledgerId,
        debit: Number(e.debit) || 0,
        credit: Number(e.credit) || 0,
        description: e.description || undefined,
        budgetHeadId: e.budgetHeadId || undefined,
      })),
      billSettlements: validSettlements.length > 0
        ? validSettlements.map((s) => ({ invoiceId: s.invoiceId, amount: Number(s.amount) }))
        : undefined,
    };
    submitVoucher(payload);
  };

  // Map backend response (ledgerEntries with nested ledger) to frontend Voucher format (entries with flat fields)
  const rows: Voucher[] = (data?.data ?? []).map(mapVoucher);
  const pagination = data?.pagination ?? { page: 1, pageSize: 20, total: 0, totalPages: 0 };

  // Deep-link from a push notification or global search: ?id=<voucherId> scrolls
  // to and briefly highlights the matching row.
  const { highlightId, rowRef } = useDeepLinkRow<Voucher>('/vouchers', rows, 'jvNumber', (v) => { setSearch(v); setPage(0); });
  const ledgers: Ledger[] = ledgersData?.data ?? [];
  const budgetHeads: BudgetHead[] = budgetHeadsData?.data ?? [];
  const pendingInvoices: PendingInvoice[] = (pendingInvoicesData?.data ?? []).map((inv: any) => ({
    id: inv.id,
    invoiceCode: inv.invoiceCode,
    invoiceNumber: inv.invoiceNumber,
    vendorId: inv.vendorId,
    vendorName: inv.vendor?.name ?? '',
    totalAmount: Number(inv.totalAmount),
    totalSettled: 0,
    outstanding: Number(inv.totalAmount),
  }));

  // Group ledgers by group for the dropdown
  const groupedLedgers: Record<string, Ledger[]> = {};
  for (const l of ledgers) {
    if (!groupedLedgers[l.group]) groupedLedgers[l.group] = [];
    groupedLedgers[l.group].push(l);
  }

  return (
    <Box sx={{ minWidth: 0, overflow: 'hidden' }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: { xs: 'flex-start', sm: 'center' }, mb: 2, flexWrap: 'wrap', gap: 1 }}>
        <Typography variant="h5" fontWeight={600} sx={{ fontSize: { xs: '1.25rem', sm: '1.5rem' } }}>
          {tr('title')}
        </Typography>
        <RefreshButton onClick={() => refetch()} />
      </Box>

      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert>}
      {successMsg && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setSuccessMsg('')}>{successMsg}</Alert>}
      {saving.cards.map((card) => <SavingCard key={card.id} card={card} />)}

      {/* Voucher type cards — Tally-style quick entry buttons */}
      <Box sx={{ mb: 3 }}>
        <Typography variant="subtitle2" sx={{ mb: 1 }}>{tr('createNewVoucher')}</Typography>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          {VOUCHER_TYPES.map((vt) => (
            <Button
              key={vt.value}
              variant="outlined"
              startIcon={vt.icon}
              onClick={() => openCreate(vt.value)}
              disabled={createMutation.isPending}
              sx={{ borderColor: `${vt.color}.main`, color: `${vt.color}.main` }}
            >
              {tr(`vt_${vt.value}`)}
            </Button>
          ))}
        </Box>
      </Box>

      {/* Filters */}
      <Card sx={{ overflow: 'hidden', mb: 2 }}>
        <Box sx={{ p: 2, display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          <TextField
            size="small"
            placeholder={tr('searchVoucherNumber')}
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(0); }}
            InputProps={{ startAdornment: (<InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>) }}
            sx={{ width: { xs: '100%', sm: 250 } }}
          />
          <TextField select size="small" label={tr('type')} value={typeFilter} onChange={(e) => { setTypeFilter(e.target.value); setPage(0); }} sx={{ width: 180 }}>
            <MenuItem value="">{tr('allTypes')}</MenuItem>
            {VOUCHER_TYPES.map((vt) => <MenuItem key={vt.value} value={vt.value}>{tr(`vt_${vt.value}`)}</MenuItem>)}
            <MenuItem value="PURCHASE">{tr('purchaseF8')}</MenuItem>
          </TextField>
          <TextField
            size="small"
            type="date"
            label={tr('date')}
            value={dateFilter}
            onChange={(e) => { setDateFilter(e.target.value); setPage(0); }}
            InputLabelProps={{ shrink: true }}
            sx={{ width: 160 }}
          />
          <TextField
            size="small"
            label={tr('minAmount')}
            type="text"
            value={minAmount}
            onChange={(e) => { setMinAmount(e.target.value.replace(/[^0-9.]/g, '')); setPage(0); }}
            inputMode="decimal"
            InputProps={{ startAdornment: (<InputAdornment position="start">₹</InputAdornment>) }}
            sx={{ width: 130 }}
          />
          <TextField
            size="small"
            label={tr('maxAmount')}
            type="text"
            value={maxAmount}
            onChange={(e) => { setMaxAmount(e.target.value.replace(/[^0-9.]/g, '')); setPage(0); }}
            inputMode="decimal"
            InputProps={{ startAdornment: (<InputAdornment position="start">₹</InputAdornment>) }}
            sx={{ width: 130 }}
          />
          {canReverseVoucher && (
            <Tooltip title={tr('arrangeHint')}>
              <span>
                <Button
                  variant="outlined"
                  startIcon={arrangeMutation.isPending ? <CircularProgress size={16} /> : <ArrangeIcon />}
                  disabled={arrangeMutation.isPending}
                  onClick={() => {
                    const scope = typeFilter ? enumLabel(typeFilter) : tr('allTypes');
                    if (confirm(tr('confirmArrange', { t: scope }))) arrangeMutation.mutate(typeFilter);
                  }}
                >
                  {tr('arrangeByDate')}
                </Button>
              </span>
            </Tooltip>
          )}
        </Box>
      </Card>

      {/* Voucher list */}
      <Card sx={{ overflow: 'hidden' }}>
        <ResponsiveTable>
        <TableContainer sx={{ overflowX: 'auto' }}>
          <Table size="small" sx={{ '@media (min-width: 900px)': { minWidth: 'max-content', '& .MuiTableCell-root': { whiteSpace: 'nowrap' } } }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ fontWeight: 600 }}>{tr('voucherNo')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('date')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('type')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('description')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }} align="right">{tr('amount')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('status')}</TableCell>
                <TableCell sx={{ fontWeight: 600 }}>{tr('createdBy')}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 600 }}>{tr('actions')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {isLoading ? (
                <TableRow><TableCell colSpan={8} align="center" sx={{ py: 4 }}><CircularProgress size={32} /></TableCell></TableRow>
              ) : isError ? (
                <TableRow><TableCell colSpan={8} align="center" sx={{ py: 4 }}>
                  <Alert severity="error" sx={{ mb: 1 }}>{tr('errLoad')}</Alert>
                  <Button size="small" onClick={() => refetch()} startIcon={<RefreshIcon />}>{tr('retry')}</Button>
                </TableCell></TableRow>
              ) : rows.length === 0 ? (
                <TableRow><TableCell colSpan={8} align="center" sx={{ py: 4 }}>
                  <Typography color="text.secondary">{tr('noVouchers')}</Typography>
                </TableCell></TableRow>
              ) : (
                rows.map((v) => (
                  <TableRow
                    key={v.id}
                    hover
                    {...pendingProps(v)}
                    ref={rowRef(v.id)}
                    sx={highlightId === v.id ? { bgcolor: 'action.selected', transition: 'background-color 0.3s ease' } : undefined}
                  >
                    <TableCell sx={{ fontWeight: 600 }} data-label={tr('voucherNo')}>{v.jvNumber}</TableCell>
                    <TableCell data-label={tr('date')}>{formatDate(v.date)}</TableCell>
                    <TableCell data-label={tr('type')}><Chip label={v.voucherType.replace(/_/g, ' ')} size="small" color={VOUCHER_TYPE_COLORS[v.voucherType] ?? 'default'} /></TableCell>
                    <TableCell sx={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis' }} data-label={tr('description')}>{v.description ?? '—'}</TableCell>
                    <TableCell align="right" data-label={tr('amount')}>{formatCurrency(v.totalDebit)}</TableCell>
                    <TableCell data-label={tr('status')}>
                      <Stack spacing={0.5} alignItems="flex-start">
                        <Chip label={v.status} size="small" color={v.status === 'POSTED' ? 'success' : v.status === 'CANCELLED' ? 'error' : 'default'} />
                        <VoucherPaymentRefs voucher={v} />
                      </Stack>
                    </TableCell>
                    <TableCell data-label={tr('createdBy')}>{v.createdBy ?? '—'}</TableCell>
                    <TableCell align="right" data-label={tr('actions')}>
                      <Stack direction="row" spacing={0.5} justifyContent="flex-end">
                        <CommentsButton entityType="VOUCHER" entityId={v.id} entityLabel={v.jvNumber} url="/vouchers" />
                        <Tooltip title={tr('viewDetails')}><IconButton size="small" onClick={() => setDetailVoucher(v)}><ViewIcon fontSize="small" /></IconButton></Tooltip>
                        {v.status === 'POSTED' && canReverseVoucher && (
                          <Tooltip title={tr('edit')}>
                            <IconButton size="small" color="primary" onClick={() => editVoucher(v)}>
                              <EditIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                        )}
                        {v.status === 'CANCELLED' && canReverseVoucher && (
                          <Tooltip title={tr('deleteVoucher')}>
                            <IconButton size="small" color="error" onClick={() => {
                              if (confirm(tr('confirmDelete', { n: v.jvNumber, t: enumLabel(v.voucherType) }))) {
                                deleteMutation.mutate(v.id);
                              }
                            }}>
                              <DeleteIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                        )}
                        <Tooltip title={tr('print')}>
                          <IconButton size="small" color="secondary" onClick={() => setPrintVoucherId(v.id)}>
                            <PrintIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        <Tooltip title={tr('duplicate')}><IconButton size="small" onClick={() => duplicateVoucher(v)}><DuplicateIcon fontSize="small" /></IconButton></Tooltip>
                        {v.status === 'POSTED' && canReverseVoucher && (
                          <Tooltip title={tr('cancelReverse')}>
                            <IconButton size="small" onClick={() => {
                              if (confirm(tr('confirmCancel', { n: v.jvNumber }))) {
                                cancelMutation.mutate(v.id);
                              }
                            }}>
                              <CancelIcon fontSize="small" color="error" />
                            </IconButton>
                          </Tooltip>
                        )}
                      </Stack>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </TableContainer>
        </ResponsiveTable>
        <TablePagination
          component="div"
          count={pagination.total}
          page={page}
          onPageChange={(_e, newPage) => setPage(newPage)}
          rowsPerPage={pageSize}
          onRowsPerPageChange={(e) => { setPageSize(Number(e.target.value)); setPage(0); }}
          rowsPerPageOptions={[10, 20, 50, 100]}
        />
      </Card>

      {/* ── Create/Edit voucher dialog — Tally-style ── */}
      <ResponsiveDialog open={createOpen} onClose={() => { setCreateOpen(false); setEditingVoucherId(null); setPendingProofFile(null); setLinkedPaymentRequest(null); }} maxWidth="md" fullWidth>
        <DialogTitle>
          {editingVoucherId ? tr('editTitle', { t: tr(`vt_${selectedVoucherType}`) }) : tr(`vt_${selectedVoucherType}`)}
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            {tr(`vtd_${selectedVoucherType}`)}
          </Typography>
        </DialogTitle>
        <DialogContent>
          {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}

          {linkedPaymentRequest && (
            <Alert severity="info" sx={{ mb: 2 }}>
              {tr('postingFor')} <strong>{linkedPaymentRequest.paymentCode}</strong> ({linkedPaymentRequest.type}) — {formatCurrency(linkedPaymentRequest.amount)}.
              Saving this voucher marks the request as PAID.
            </Alert>
          )}

          {/* Date — Tally shows date at top */}
          <Box sx={{ display: 'flex', gap: 2, mb: 2, mt: 1 }}>
            {editingVoucherId && (
              <TextField
                size="small"
                label={tr('voucherNo')}
                value={voucherNumberSuffix}
                onChange={(e) => setVoucherNumberSuffix(e.target.value.replace(/\D/g, ''))}
                inputProps={{ inputMode: 'numeric' }}
                helperText={tr('savingResequencesThisVoucher')}
                sx={{ width: 220 }}
              />
            )}
            <TextField
              size="small"
              type="date"
              label={tr('date')}
              value={voucherDate}
              onChange={(e) => setVoucherDate(e.target.value)}
              InputLabelProps={{ shrink: true }}
              inputProps={{ max: todayLocalDate() }}
              sx={{ width: 180 }}
            />
          </Box>

          {/* ═══════════════════════════════════════════════════════════════
              SIMPLE VOUCHERS (Payment / Receipt / Contra) — Form-based, no table
              Like Tally: type party name, enter amount, pick bank, save.
              ═══════════════════════════════════════════════════════════════ */}
          {isSimpleVoucher ? (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
              {selectedVoucherType === VoucherType.CONTRA ? (
                /* ── Contra: Transfer from one bank/cash to another ── */
                <>
                  <Box>
                    <Typography variant="subtitle2" sx={{ mb: 1 }}>{tr('transferFrom')}</Typography>
                    <LedgerAutocomplete
                      value={simpleFromLedger}
                      onChange={(id) => setSimpleFromLedger(id)}
                      ledgers={ledgers as LedgerOption[]}
                      allowedGroups={cashBankGroups}
                      autoFocus
                      placeholder={tr('selectCashBankAccount')}
                      onError={(msg) => setError(msg)}
                    />
                  </Box>
                  <Box>
                    <Typography variant="subtitle2" sx={{ mb: 1 }}>{tr('amount')}</Typography>
                    <TextField
                      fullWidth
                      size="small"
                      value={formatIndianNumber(simpleAmount)}
                      onChange={(e) => setSimpleAmount(e.target.value.replace(/,/g, ''))}
                      inputProps={{ style: { textAlign: 'right' }, inputMode: 'decimal' }}
                      placeholder="0.00"
                    />
                    {Number(simpleAmount.replace(/,/g, '')) > 0 && (
                      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, fontStyle: 'italic' }}>
                        {amountToWords(simpleAmount)}
                      </Typography>
                    )}
                  </Box>
                  <Box>
                    <Typography variant="subtitle2" sx={{ mb: 1 }}>{tr('transferTo')}</Typography>
                    <LedgerAutocomplete
                      value={simpleToLedger}
                      onChange={(id) => setSimpleToLedger(id)}
                      ledgers={ledgers as LedgerOption[]}
                      allowedGroups={cashBankGroups}
                      placeholder={tr('selectCashBankAccount2')}
                      onError={(msg) => setError(msg)}
                    />
                  </Box>
                </>
              ) : (
                /* ── Payment / Receipt — the main Tally flow ── */
                <>
                  <Box>
                    <Typography variant="subtitle2" sx={{ mb: 1 }}>
                      {selectedVoucherType === VoucherType.PAYMENT ? tr('paidTo') : tr('receivedFrom')}
                    </Typography>
                    <LedgerAutocomplete
                      value={simplePartyLedger}
                      onChange={(id, ledger) => {
                        setSimplePartyLedger(id);
                        setSimplePartyLedgerGroup(ledger?.group ?? '');
                      }}
                      ledgers={ledgers as LedgerOption[]}
                      preferredGroups={selectedVoucherType === VoucherType.PAYMENT
                        ? [LedgerGroup.SUNDRY_CREDITORS, LedgerGroup.DIRECT_EXPENSE, LedgerGroup.INDIRECT_EXPENSE]
                        : [LedgerGroup.SUNDRY_DEBTORS, LedgerGroup.INDIRECT_INCOME, LedgerGroup.DIRECT_INCOME, LedgerGroup.SALES]
                      }
                      autoFocus
                      placeholder={selectedVoucherType === VoucherType.PAYMENT
                        ? tr('phParty')
                        : tr('phIncome')}
                      onError={(msg) => setError(msg)}
                    />
                    {/* Show ledger group chip */}
                    {simplePartyLedgerGroup && (
                      <Chip
                        label={simplePartyLedgerGroup.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}
                        size="small"
                        variant="outlined"
                        sx={{ mt: 0.5, fontSize: '0.65rem', height: 18 }}
                      />
                    )}
                    {/* Budget Head — for PAYMENT/RECEIPT vouchers always; for others only expense ledgers */}
                    {(selectedVoucherType === VoucherType.PAYMENT || selectedVoucherType === VoucherType.RECEIPT || ledgerIsExpense(simplePartyLedgerGroup)) && budgetHeads.length > 0 && (
                      <Box sx={{ mt: 1 }}>
                        {simpleCostCenter ? (
                          <Chip
                            label={budgetHeads.find((b) => b.id === simpleCostCenter)?.particulars ?? 'CC'}
                            size="small"
                            color="primary"
                            variant="outlined"
                            onDelete={() => setSimpleCostCenter('')}
                          />
                        ) : (
                          <Button
                            size="small"
                            onClick={() => setCostCenterPopup({ entryIndex: -1 })}
                            sx={{ textTransform: 'none', fontSize: '0.75rem' }}
                          >
                            {selectedVoucherType === VoucherType.PAYMENT ? tr('setBudgetHead') : selectedVoucherType === VoucherType.RECEIPT ? tr('setBudgetHead') : tr('setCostCenter')}
                          </Button>
                        )}
                      </Box>
                    )}
                  </Box>

                  <Box>
                    <Typography variant="subtitle2" sx={{ mb: 1 }}>{tr('amount')}</Typography>
                    <TextField
                      fullWidth
                      size="small"
                      value={formatIndianNumber(simpleAmount)}
                      onChange={(e) => setSimpleAmount(e.target.value.replace(/,/g, ''))}
                      inputProps={{ style: { textAlign: 'right' }, inputMode: 'decimal' }}
                      placeholder="0.00"
                    />
                    {Number(simpleAmount.replace(/,/g, '')) > 0 && (
                      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, fontStyle: 'italic' }}>
                        {amountToWords(simpleAmount)}
                      </Typography>
                    )}
                  </Box>

                  <Box>
                    <Typography variant="subtitle2" sx={{ mb: 1 }}>
                      {selectedVoucherType === VoucherType.PAYMENT ? tr('payFrom') : tr('depositTo')}
                    </Typography>
                    <LedgerAutocomplete
                      value={simpleCashBankLedger}
                      onChange={(id) => setSimpleCashBankLedger(id)}
                      ledgers={ledgers as LedgerOption[]}
                      allowedGroups={cashBankGroups}
                      placeholder={tr('selectCashBankAccount3')}
                      onError={(msg) => setError(msg)}
                    />
                  </Box>

                  {payeeVendorId && (
                    <PayeeAccountSelect
                      vendorId={payeeVendorId}
                      value={payee}
                      onChange={setPayee}
                      preferredId={linkedPaymentRequest?.vendorBankAccountId}
                    />
                  )}

                  {/* Bill-wise settlement — only for Payment */}
                  {selectedVoucherType === VoucherType.PAYMENT && pendingInvoices.length > 0 && (
                    <Box>
                      {billSettlements.length > 0 ? (
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                          <Typography variant="body2" fontWeight={500}>{tr('billWiseSettlements')}</Typography>
                          {billSettlements.map((bs, idx) => {
                            const inv = pendingInvoices.find((i) => i.id === bs.invoiceId);
                            return inv ? (
                              <Chip
                                key={idx}
                                label={`${inv.invoiceCode}: ₹${formatIndianNumber(Number(bs.amount) || 0)}`}
                                size="small"
                                onDelete={() => setBillSettlements(billSettlements.filter((_, i) => i !== idx))}
                              />
                            ) : null;
                          })}
                          <Button size="small" onClick={() => setBillPopupOpen(true)}>{tr('edit')}</Button>
                        </Box>
                      ) : (
                        <Button
                          size="small"
                          variant="outlined"
                          onClick={() => setBillPopupOpen(true)}
                        >
                          {tr('linkToVendorInvoices')}
                        </Button>
                      )}
                    </Box>
                  )}
                </>
              )}

              {/* Cheque details (Tally-style: shown when bank ledger is involved) */}
              <Stack direction="row" spacing={2} sx={{ flexWrap: 'wrap', gap: 1 }}>
                <TextField
                  size="small"
                  label={tr('chequeNumber2')}
                  value={chequeNumber}
                  onChange={(e) => setChequeNumber(e.target.value)}
                  placeholder={tr('optionalEG000045')}
                  sx={{ flex: 1 }}
                />
                <TextField
                  size="small"
                  type="date"
                  label={tr('chequeDate2')}
                  value={chequeDate}
                  onChange={(e) => setChequeDate(e.target.value)}
                  InputLabelProps={{ shrink: true }}
                  inputProps={{ max: todayLocalDate() }}
                  sx={{ flex: 1 }}
                />
              </Stack>

              {/* Narration — single field at bottom */}
              <TextField
                fullWidth
                size="small"
                label={tr('narration')}
                value={voucherDescription}
                onChange={(e) => setVoucherDescription(e.target.value)}
                placeholder={tr('enterNarrationForThis')}
              />

              {/* Proof Attachment — optional, after narration */}
              <VoucherProofAttachment
                voucherId={editingVoucherId}
                pendingFile={pendingProofFile}
                onPendingFileChange={setPendingProofFile}
              />
            </Box>
          ) : (
            /* ═══════════════════════════════════════════════════════════════
                JOURNAL / CREDIT NOTE / DEBIT NOTE — Table-based multi-line entry
                ═══════════════════════════════════════════════════════════════ */
            <>
              <ResponsiveTable>
              <TableContainer component={Card} variant="outlined" sx={{ overflowX: 'auto' }}>
                <Table size="small">
                  <TableHead>
                    <TableRow sx={{ bgcolor: 'grey.50' }}>
                      <TableCell sx={{ fontWeight: 600, width: '40%' }}>{tr('particulars')}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 600, width: '15%' }}>{tr('debitDr')}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 600, width: '15%' }}>{tr('creditCr')}</TableCell>
                      <TableCell sx={{ fontWeight: 600, width: '20%' }}>{tr('costCenter')}</TableCell>
                      <TableCell sx={{ width: '10%' }} />
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {entries.map((entry, index) => (
                      <TableRow key={index} sx={{ '&:hover': { bgcolor: 'action.hover' } }}>
                        <TableCell data-label={tr('particulars')}>
                          <LedgerAutocomplete
                            value={entry.ledgerId}
                            onChange={(ledgerId, ledger) => selectLedger(index, ledgerId, ledger)}
                            ledgers={ledgers as LedgerOption[]}
                            autoFocus={index === 0}
                            placeholder={tr('typeLedgerName')}
                            onError={(msg) => setError(msg)}
                          />
                          {entry.ledgerGroup && (
                            <Chip
                              label={entry.ledgerGroup.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}
                              size="small"
                              variant="outlined"
                              sx={{ mt: 0.5, fontSize: '0.65rem', height: 18 }}
                            />
                          )}
                        </TableCell>
                        <TableCell align="right" data-label={tr('debitDr')}>
                          <TextField
                            size="small"
                            value={formatIndianNumber(entry.debit)}
                            onChange={(e) => handleAmountChange(index, 'debit', e.target.value)}
                            sx={{ width: 130 }}
                            inputProps={{ style: { textAlign: 'right' }, inputMode: 'decimal' }}
                          />
                        </TableCell>
                        <TableCell align="right" data-label={tr('creditCr')}>
                          <TextField
                            size="small"
                            value={formatIndianNumber(entry.credit)}
                            onChange={(e) => handleAmountChange(index, 'credit', e.target.value)}
                            sx={{ width: 130 }}
                            inputProps={{ style: { textAlign: 'right' }, inputMode: 'decimal' }}
                          />
                        </TableCell>
                        <TableCell data-label={tr('costCenter')}>
                          {entry.budgetHeadId ? (
                            <Chip
                              label={budgetHeads.find((b) => b.id === entry.budgetHeadId)?.particulars ?? 'CC'}
                              size="small"
                              color="primary"
                              variant="outlined"
                              onDelete={() => updateEntry(index, 'budgetHeadId', '')}
                            />
                          ) : ledgerIsExpense(entry.ledgerGroup) && budgetHeads.length > 0 ? (
                            <Button
                              size="small"
                              onClick={() => setCostCenterPopup({ entryIndex: index })}
                              sx={{ textTransform: 'none', fontSize: '0.75rem' }}
                            >
                              {tr('setCostCenter')}
                            </Button>
                          ) : (
                            <Typography variant="caption" color="text.disabled">—</Typography>
                          )}
                        </TableCell>
                        <TableCell data-label={tr('actions')}>
                          {entries.length > 2 && (
                            <IconButton size="small" onClick={() => removeEntry(index)}><CancelIcon fontSize="small" /></IconButton>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                  <TableHead>
                    <TableRow sx={{ borderTop: 2, borderColor: 'divider' }}>
                      <TableCell sx={{ fontWeight: 700 }}>{tr('total')}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700, color: isBalanced ? 'success.main' : 'error.main' }}>{formatCurrency(totalDebit)}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700, color: isBalanced ? 'success.main' : 'error.main' }}>{formatCurrency(totalCredit)}</TableCell>
                      <TableCell />
                      <TableCell />
                    </TableRow>
                    {balanceDiff !== 0 && (
                      <TableRow>
                        <TableCell colSpan={2} align="right" sx={{ color: 'error.main', fontSize: '0.8rem' }}>
                          {balanceDiff > 0 ? tr('excessDr') : tr('excessCr')}
                        </TableCell>
                        <TableCell align="right" sx={{ color: 'error.main', fontWeight: 600, fontSize: '0.8rem' }}>
                          {formatCurrency(Math.abs(balanceDiff))}
                        </TableCell>
                        <TableCell colSpan={2} />
                      </TableRow>
                    )}
                  </TableHead>
                </Table>
              </TableContainer>
              </ResponsiveTable>

              {totalDebit > 0 && (
                <Typography variant="body2" color="text.secondary" sx={{ mt: 1, fontStyle: 'italic' }}>
                  {amountToWords(totalDebit)}
                </Typography>
              )}

              <Button startIcon={<AddIcon />} onClick={addEntry} sx={{ mt: 1 }}>{tr('addRow')}</Button>

              <TextField
                fullWidth
                size="small"
                label={tr('narration')}
                value={voucherDescription}
                onChange={(e) => setVoucherDescription(e.target.value)}
                sx={{ mt: 2 }}
                placeholder={tr('enterNarrationForThis')}
              />

              {!editingVoucherId && (selectedVoucherType === VoucherType.PURCHASE || selectedVoucherType === VoucherType.JOURNAL) && (
                <TextField
                  fullWidth
                  size="small"
                  label={td('billNumber')}
                  value={vendorBillNumber}
                  onChange={(e) => setVendorBillNumber(e.target.value)}
                  sx={{ mt: 2 }}
                />
              )}

              {/* Proof Attachment — optional, after narration */}
              <Box sx={{ mt: 2 }}>
                <VoucherProofAttachment
                  voucherId={editingVoucherId}
                  pendingFile={pendingProofFile}
                  onPendingFileChange={setPendingProofFile}
                />
              </Box>
            </>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => { setCreateOpen(false); setEditingVoucherId(null); setPendingProofFile(null); }}>{tr('cancel')}</Button>
          <Button
            variant="contained"
            onClick={handleCreate}
            disabled={createMutation.isPending || updateMutation.isPending || (isSimpleVoucher ? !(Number(simpleAmount.replace(/,/g, '')) > 0) : !isBalanced)}
          >
            {(createMutation.isPending || updateMutation.isPending) ? <CircularProgress size={20} /> : (editingVoucherId ? tr('update') : tr('save'))}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* ── Cost center popup (Tally-style: appears when allocating expense) ── */}
      <ResponsiveDialog
        open={costCenterPopup !== null}
        onClose={() => setCostCenterPopup(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>{tr('allocateToCostCenter')}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            {tr('selectABudgetHead')}
          </Typography>
          <Select
            fullWidth
            value={costCenterPopup
              ? (costCenterPopup.entryIndex === -1
                ? simpleCostCenter
                : entries[costCenterPopup.entryIndex]?.budgetHeadId ?? '')
              : ''}
            onChange={(e) => {
              if (costCenterPopup) {
                if (costCenterPopup.entryIndex === -1) {
                  setSimpleCostCenter(e.target.value);
                } else {
                  updateEntry(costCenterPopup.entryIndex, 'budgetHeadId', e.target.value);
                }
              }
            }}
            displayEmpty
          >
            <MenuItem value=""><em>{tr('noBudgetHead')}</em></MenuItem>
            {budgetHeads.map((bh) => {
              const allocated = Number(bh.allocatedAmount ?? 0);
              const actual = Number(bh.actualAmount ?? 0);
              const remaining = allocated - actual;
              return (
                <MenuItem key={bh.id} value={bh.id}>
                  {bh.particulars}
                  {allocated > 0 && (
                    <Typography variant="caption" color="text.secondary" sx={{ ml: 1 }}>
                      (Avail: ₹{remaining.toLocaleString('en-IN')})
                    </Typography>
                  )}
                </MenuItem>
              );
            })}
          </Select>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setCostCenterPopup(null)}>{tr('cancel')}</Button>
          <Button
            variant="contained"
            onClick={() => setCostCenterPopup(null)}
          >
            {tr('done')}
          </Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* ── Bill-wise settlement popup (Tally-style: appears when paying a vendor) ── */}
      <ResponsiveDialog
        open={billPopupOpen}
        onClose={() => setBillPopupOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>{tr('billWiseSettlement')}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            {tr('selectWhichVendorInvoices')}
          </Typography>
          {pendingInvoices.map((inv) => {
            const existing = billSettlements.find((bs) => bs.invoiceId === inv.id);
            return (
              <Box key={inv.id} sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
                <Box sx={{ flex: 1 }}>
                  <Typography variant="body2">{inv.invoiceCode} — {inv.vendorName}</Typography>
                  <Typography variant="caption" color="text.secondary">
                    Outstanding: ₹{formatIndianNumber(inv.outstanding)}
                  </Typography>
                </Box>
                <TextField
                  size="small"
                  value={existing ? formatIndianNumber(existing.amount) : ''}
                  onChange={(e) => {
                    const amount = e.target.value.replace(/,/g, '');
                    const updated = billSettlements.filter((bs) => bs.invoiceId !== inv.id);
                    if (amount && Number(amount) > 0) {
                      updated.push({ invoiceId: inv.id, amount });
                    }
                    setBillSettlements(updated);
                  }}
                  sx={{ width: 130 }}
                  inputProps={{ style: { textAlign: 'right' }, inputMode: 'decimal' }}
                  placeholder="0"
                />
              </Box>
            );
          })}
          <Divider sx={{ my: 1 }} />
          <Typography variant="body2" fontWeight={600}>
            Settlement Total: ₹{formatIndianNumber(billSettlements.reduce((s, bs) => s + (Number(bs.amount) || 0), 0))}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setBillPopupOpen(false)}>{tr('close')}</Button>
        </DialogActions>
      </ResponsiveDialog>

      {/* Detail dialog */}
      <ResponsiveDialog open={!!detailVoucher} onClose={() => setDetailVoucher(null)} maxWidth="md" fullWidth>
        {detailVoucher && (
          <>
            <DialogTitle>
              <Stack direction="row" alignItems="center" justifyContent="space-between">
                <Box>{detailVoucher.jvNumber}</Box>
                <Chip label={enumLabel(detailVoucher.voucherType)} size="small" color={VOUCHER_TYPE_COLORS[detailVoucher.voucherType] ?? 'default'} />
              </Stack>
            </DialogTitle>
            <DialogContent>
              <Box sx={{ mb: 2 }}>
                <Typography variant="body2"><strong>{tr('date2')}</strong> {formatDate(detailVoucher.date)}</Typography>
                <Typography variant="body2"><strong>{tr('description2')}</strong> {detailVoucher.description ?? '—'}</Typography>
                {detailVoucher.chequeNumber && (
                  <Typography variant="body2"><strong>{tr('chequeNumber')}</strong> {detailVoucher.chequeNumber}</Typography>
                )}
                {detailVoucher.chequeDate && (
                  <Typography variant="body2"><strong>{tr('chequeDate')}</strong> {formatDate(detailVoucher.chequeDate)}</Typography>
                )}
                <Typography variant="body2"><strong>{tr('createdBy2')}</strong> {detailVoucher.createdBy}</Typography>
                {detailVoucher.updatedBy && (
                  <Typography variant="body2"><strong>{tr('lastEditedBy')}</strong> {detailVoucher.updatedBy} on {formatDate(detailVoucher.updatedAt)}</Typography>
                )}
                <Typography variant="body2"><strong>{tr('status2')}</strong> <Chip label={enumLabel(detailVoucher.status)} size="small" color={detailVoucher.status === 'POSTED' ? 'success' : 'error'} /></Typography>
              </Box>
              <ResponsiveTable>
              <TableContainer component={Card} variant="outlined" sx={{ overflowX: 'auto' }}>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>{tr('ledger')}</TableCell>
                      <TableCell>{tr('group')}</TableCell>
                      <TableCell align="right">{tr('debit')}</TableCell>
                      <TableCell align="right">{tr('credit')}</TableCell>
                      <TableCell>{tr('description')}</TableCell>
                      <TableCell>{tr('costCenter')}</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {detailVoucher.entries.map((entry, i) => (
                      <TableRow key={i}>
                        <TableCell sx={{ fontWeight: 500 }} data-label={tr('ledger')}>{entry.ledgerName}</TableCell>
                        <TableCell data-label={tr('group')}><Chip label={entry.ledgerGroup.replace(/_/g, ' ')} size="small" variant="outlined" /></TableCell>
                        <TableCell align="right" sx={{ color: 'error.main' }} data-label={tr('debit')}>{entry.debit > 0 ? formatCurrency(entry.debit) : '—'}</TableCell>
                        <TableCell align="right" sx={{ color: 'success.main' }} data-label={tr('credit')}>{entry.credit > 0 ? formatCurrency(entry.credit) : '—'}</TableCell>
                        <TableCell data-label={tr('description')}>{entry.description ?? '—'}</TableCell>
                        <TableCell data-label={tr('costCenter')}>{entry.budgetHead ? <Chip label={entry.budgetHead.particulars} size="small" color="primary" variant="outlined" /> : '—'}</TableCell>
                      </TableRow>
                    ))}
                    <TableRow>
                      <TableCell colSpan={2} align="right" sx={{ fontWeight: 600 }}>{tr('total')}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 600 }}>{formatCurrency(detailVoucher.totalDebit)}</TableCell>
                      <TableCell align="right" sx={{ fontWeight: 600 }}>{formatCurrency(detailVoucher.totalCredit)}</TableCell>
                      <TableCell />
                      <TableCell />
                    </TableRow>
                  </TableBody>
                </Table>
              </TableContainer>
              </ResponsiveTable>

              {/* Amount in words — Tally-style */}
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1, fontStyle: 'italic' }}>
                {amountToWords(detailVoucher.totalDebit)}
              </Typography>

              {(detailVoucher.settlement || !!detailVoucher.paidBy?.length || !!detailVoucher.records?.length) && (
                <Box sx={{ mt: 3 }}>
                  <Typography variant="subtitle2" gutterBottom>{tr('vpPayments')}</Typography>
                  {detailVoucher.settlement && (
                    <Typography variant="body2" sx={{ mb: 1 }}>
                      {tr('vpBalance', {
                        total: formatCurrency(detailVoucher.settlement.total),
                        paid: formatCurrency(detailVoucher.settlement.paid),
                        due: formatCurrency(detailVoucher.settlement.outstanding),
                      })}
                    </Typography>
                  )}
                  <VoucherPaymentRefs voucher={detailVoucher} detailed />
                </Box>
              )}

              {/* Bill settlements section */}
              {detailVoucher.billSettlements && detailVoucher.billSettlements.length > 0 && (
                <Box sx={{ mt: 3 }}>
                  <Typography variant="subtitle2" gutterBottom>{tr('billWiseSettlements2')}</Typography>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>{tr('voucher')}</TableCell>
                        <TableCell>{tr('date')}</TableCell>
                        <TableCell align="right">{tr('amountSettled')}</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {detailVoucher.billSettlements.map((bs) => (
                        <TableRow key={bs.id}>
                          <TableCell>{bs.voucher.jvNumber}</TableCell>
                          <TableCell>{new Date(bs.voucher.date).toLocaleDateString()}</TableCell>
                          <TableCell align="right">{formatCurrency(bs.amount)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </Box>
              )}

              {/* Audit history — who created/edited/cancelled and when */}
              {voucherAuditLogs && (voucherAuditLogs.data as AuditLogEntry[])?.length > 0 && (
                <Box sx={{ mt: 3 }}>
                  <Typography variant="subtitle2" gutterBottom>{tr('auditHistory')}</Typography>
                  <ResponsiveTable>
                  <TableContainer component={Card} variant="outlined" sx={{ overflowX: 'auto' }}>
                    <Table size="small">
                      <TableHead>
                        <TableRow>
                          <TableCell sx={{ fontWeight: 600 }}>{tr('action')}</TableCell>
                          <TableCell sx={{ fontWeight: 600 }}>{tr('by')}</TableCell>
                          <TableCell sx={{ fontWeight: 600 }}>{tr('when')}</TableCell>
                          <TableCell sx={{ fontWeight: 600 }}>{tr('details')}</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {(voucherAuditLogs.data as AuditLogEntry[]).map((log) => (
                          <TableRow key={log.id} hover>
                            <TableCell data-label={tr('action')}>
                              <Chip
                                label={enumLabel(log.action)}
                                size="small"
                                color={log.action === 'CREATE' ? 'success' : log.action === 'DELETE' ? 'error' : 'warning'}
                                variant="outlined"
                              />
                            </TableCell>
                            <TableCell data-label={tr('by')}>{log.user?.name ?? '—'}</TableCell>
                            <TableCell data-label={tr('when')}>{new Date(log.timestamp).toLocaleString()}</TableCell>
                            <TableCell data-label={tr('details')}>
                              {log.newValue && Object.keys(log.newValue).length > 0
                                ? Object.entries(log.newValue)
                                    .filter(([k]) => k !== 'edited')
                                    .map(([k, v]) => {
                                      const oldVal = log.oldValue?.[k];
                                      const newValStr = typeof v === 'object' ? JSON.stringify(v) : String(v);
                                      if (oldVal !== undefined && String(oldVal) !== newValStr) {
                                        return `${k}: ${String(oldVal)} → ${newValStr}`;
                                      }
                                      return `${k}: ${newValStr}`;
                                    })
                                    .join(', ')
                                : '—'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </TableContainer>
                  </ResponsiveTable>
                </Box>
              )}

              {/* Proof Attachments — view/open/download/delete */}
              <Box sx={{ mt: 3 }}>
                <VoucherProofAttachment voucherId={detailVoucher.id} />
              </Box>
            </DialogContent>
            <DialogActions>
              {detailVoucher.status === 'POSTED' && canReverseVoucher && (
                <Button
                  color="error"
                  startIcon={<CancelIcon />}
                  onClick={() => {
                    if (confirm(tr('confirmCancel', { n: detailVoucher.jvNumber }))) {
                      cancelMutation.mutate(detailVoucher.id);
                    }
                  }}
                >
                  {tr('cancelReverse')}
                </Button>
              )}
              {detailVoucher.status === 'CANCELLED' && canReverseVoucher && (
                <Button
                  color="error"
                  startIcon={<DeleteIcon />}
                  onClick={() => {
                    if (confirm(tr('confirmDelete', { n: detailVoucher.jvNumber, t: enumLabel(detailVoucher.voucherType) }))) {
                      deleteMutation.mutate(detailVoucher.id);
                    }
                  }}
                >
                  {tr('delete')}
                </Button>
              )}
              {detailVoucher.status === 'POSTED' && canReverseVoucher && (
                <Button
                  color="primary"
                  startIcon={<EditIcon />}
                  onClick={() => editVoucher(detailVoucher)}
                >
                  {tr('edit')}
                </Button>
              )}
              <Button startIcon={<DuplicateIcon />} onClick={() => duplicateVoucher(detailVoucher)}>
                {tr('duplicate')}
              </Button>
              <Button onClick={() => setDetailVoucher(null)}>{tr('close')}</Button>
            </DialogActions>
          </>
        )}
      </ResponsiveDialog>

      {/* Persisted voucher print preview. The preview is separate from the application UI and
          the print stylesheet hides every other element when the browser print command runs. */}
      <ResponsiveDialog open={!!printVoucherId} onClose={() => setPrintVoucherId(null)} maxWidth="lg" fullWidth>
        <DialogTitle>{printVoucher?.voucherType === VoucherType.RECEIPT ? tr('prevReceipt') : printVoucher?.voucherType === VoucherType.JOURNAL ? tr('prevJournal') : tr('prevPayment')}</DialogTitle>
        <DialogContent sx={{ bgcolor: '#eef1f5', p: { xs: 1, sm: 2 } }}>
          {isPrintVoucherLoading && <Box sx={{ py: 8, textAlign: 'center' }}><CircularProgress /></Box>}
          {isPrintVoucherError && <Alert severity="error">{tr('errPrintLoad')}</Alert>}
          {printVoucher && (
            printVoucher.voucherType === VoucherType.RECEIPT
              ? <ReceiptVoucherPrintPreview voucher={printVoucher} template={receiptVoucherTemplate} />
              : printVoucher.voucherType === VoucherType.JOURNAL
                ? <JournalVoucherPrintPreview voucher={printVoucher} template={journalVoucherTemplate} />
                : <PaymentVoucherPrintPreview voucher={printVoucher} template={voucherTemplate} />
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPrintVoucherId(null)}>{tr('close')}</Button>
          <Button variant="contained" startIcon={<PrintIcon />} disabled={!printVoucher} onClick={printVoucherSheet}>{tr('printVoucher')}</Button>
        </DialogActions>
      </ResponsiveDialog>
    </Box>
  );
}
