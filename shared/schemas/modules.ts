import { z } from 'zod';
import { VendorBankAccountType,
  VendorStatus,
  VendorType,
  QuotationStatus,
  POStatus,
  InvoiceVerificationStatus,
  InventoryTxnType,
  InventoryItemType,
  StockSourceType,
  AssetStatus,
  PhaseStatus,
  ActivityStatus,
  PhotoTag,
  IssueSeverity,
  WorkTaskType,
  WorkTaskStatus,
  WorkTaskPriority,
  InspectionStatus,
  ContractStatus,
  POPaymentType,
  PaymentMode,
  BudgetHeadStatus,
  BankTxnType,
  CashTxnType,
  JVType,
  JournalAccountType,
  VoucherType,
  SiteBillPaymentMode,
  MPRPaymentMethod,
  IFSC_PATTERN,
} from '../enums.js';

const uuid = z.string().uuid();
const money = z.coerce.number().finite().min(0);
const positiveMoney = z.coerce.number().finite().gt(0);
const qty = z.coerce.number().finite().min(0);
const positiveQty = z.coerce.number().finite().gt(0);
const dateStr = z.coerce.date();
const nonEmptyText = (max: number) => z.string().trim().min(1).max(max);
// Item catalog link on any material line: the picked item (optional; the server finds or
// creates the item from the name when it is missing) and its chosen specification.
const catalogLink = {
  itemId: z.preprocess((v) => (v === '' || v === null ? undefined : v), uuid.optional()),
  specification: z.preprocess((v) => (v === null ? undefined : v), z.string().trim().max(500).optional()),
};
const acknowledgement = z.preprocess(
  (value) => value === true || value === 'true',
  z.literal(true, { errorMap: () => ({ message: 'Acknowledgement is required' }) }),
);

// ═══ Transaction Description Standard ═══
// Format: "Payee · Item · Ref" — middle-dot (U+00B7) separated, 2-3 segments.
// Enforced at entry to keep the Recent Transactions list scannable & consistent.
// Forbidden: verbs ("paid to", "purchase of"), filler ("vide", "as on", "purpose"),
// amounts (Rs, ₹, arithmetic), and phone numbers in prose.
const MIDDLE_DOT = '\u00B7';
const TXN_DESC_FORBIDDEN = /\b(paid to|purchase of|vide|as on|purpose)\b|rs\.|₹|\d\s*[x×]\s*\d/i;
const txnDescStructure = (val: string): boolean => {
  const segments = val.split(MIDDLE_DOT).map((s) => s.trim());
  if (segments.length < 2 || segments.length > 3) return false;
  return segments.every((s) => s.length >= 1 && s.length <= 40);
};
// Required version — used by expense entry (the main user-facing description field)
export const transactionDescription = z
  .string()
  .trim()
  .min(1, 'Description is required')
  .max(120, 'Description too long (max 120 chars)')
  .refine(txnDescStructure, 'Format: Payee · Item · Ref  (2-3 segments separated by middle-dot ·)')
  .refine((val) => !TXN_DESC_FORBIDDEN.test(val), 'Remove forbidden words (paid to, vide, as on, purpose, Rs, amounts). Use Payee · Item · Ref.');
// Optional version — used by bank/cash deposit, withdrawal, and transfer descriptions
export const transactionDescriptionOptional = z
  .string()
  .trim()
  .max(120, 'Description too long (max 120 chars)')
  .refine((val) => val === '' || txnDescStructure(val), 'Format: Payee · Item · Ref  (2-3 segments separated by middle-dot ·)')
  .refine((val) => val === '' || !TXN_DESC_FORBIDDEN.test(val), 'Remove forbidden words (paid to, vide, as on, purpose, Rs, amounts). Use Payee · Item · Ref.')
  .optional()
  .or(z.literal(''));

const pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(20),
});

// ═══ Vendors ═══
// Vendor bank details captured on a request paid by bank transfer. They are saved on the
// vendor too (new vendor: created with them; existing vendor: updated).
export const mprAccountDetailsSchema = z.object({
  accountHolderName: z.string().trim().max(150).optional(),
  bankName: z.string().trim().max(100).optional(),
  accountNumber: z
    .string()
    .trim()
    .regex(/^[0-9]{6,20}$/, 'Account number must be 6 to 20 digits')
    .refine((v) => !/^0+$/.test(v), 'Account number cannot be all zeros'),
  ifscCode: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine((v) => IFSC_PATTERN.test(v), 'IFSC must be 11 characters, e.g. SBIN0001234'),
});

// ═══ Vendor bank accounts (a vendor can hold several; one is primary) ═══
export const vendorBankAccountBodySchema = mprAccountDetailsSchema.extend({
  branchName: z.string().trim().max(100).optional(),
  accountType: z.nativeEnum(VendorBankAccountType).optional(),
  confirmAccountNumber: z.string().trim().optional(),
  makePrimary: z.boolean().optional(),
});

const confirmMismatch = 'Account number and confirmation do not match';

// One entry of the vendor form's "Bank Account Details" section: no id = a new account.
const vendorFormBankAccountSchema = vendorBankAccountBodySchema
  .extend({ id: uuid.optional() })
  .superRefine((a, ctx) => {
    const given = a.confirmAccountNumber !== undefined && a.confirmAccountNumber !== '';
    if ((!a.id || given) && a.confirmAccountNumber !== a.accountNumber) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['confirmAccountNumber'], message: confirmMismatch });
    }
    if (!a.id && !a.accountHolderName) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['accountHolderName'], message: 'Account holder name is required' });
    }
    if (!a.id && !a.bankName) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bankName'], message: 'Bank name is required' });
    }
  });

const vendorFormBankAccountsSchema = z
  .array(vendorFormBankAccountSchema)
  .max(20)
  .superRefine((list, ctx) => {
    const keys = list.map((a) => `${a.accountNumber}|${a.ifscCode}`);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'The same bank account is listed twice' });
    }
    if (list.filter((a) => a.makePrimary).length > 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Only one bank account can be primary' });
    }
  });

export const createVendorBankAccountSchema = z.object({
  params: z.object({ id: uuid }),
  body: vendorBankAccountBodySchema.refine((a) => a.confirmAccountNumber === a.accountNumber, {
    path: ['confirmAccountNumber'],
    message: confirmMismatch,
  }),
});
export const updateVendorBankAccountSchema = z.object({
  params: z.object({ id: uuid, accountId: uuid }),
  body: vendorBankAccountBodySchema.partial(),
});
export const verifyVendorBankAccountSchema = z.object({
  params: z.object({ id: uuid, accountId: uuid }),
  // updatedAt of the account the approver looked at: a later change must be reviewed again.
  body: z.object({ approve: z.boolean(), updatedAt: z.string().min(1) }),
});

// The vendor bank account a bank-transfer payment goes to, and the payer's confirmation of it.
const payeeFields = {
  vendorBankAccountId: uuid.optional(),
  payeeConfirmed: z.preprocess((v) => v === true || v === 'true', z.boolean()).optional(),
};

const vendorMaterial = z.object({
  id: uuid.optional(),
  name: z.string().min(1).max(200),
  unit: z.string().max(20).nullish(),
});
export const createVendorSchema = z.object({
  body: z.object({
    name: z.string().min(1).max(200),
    // VENDOR = recurring supplier, goes through Quotation → PO.
    // NON_VENDOR = one-time supplier (e.g. transport); skips Quotation.
    vendorType: z.nativeEnum(VendorType).default(VendorType.VENDOR),
    contactPersonName: z.string().max(200).optional(),
    contactPersonPhone: z.string().max(20).optional(),
    referenceBy: z.string().max(200).optional(),
    gstNumber: z.string().max(20).optional(),
    panNumber: z.string().max(20).optional(),
    category: z.string().min(1).max(100).default('OTHER'),
    bankName: z.string().max(100).optional(),
    accountHolderName: z.string().max(150).optional(),
    bankAccountNumber: z.string().max(30).optional(),
    ifscCode: z.string().max(15).optional(),
    address: z.string().max(500).optional(),
    phone: z.string().max(20).optional(),
    email: z.string().email().optional().or(z.literal('')),
    description: z.string().max(1000).optional(),
    status: z.nativeEnum(VendorStatus).default(VendorStatus.ACTIVE), // workflow status — keep enum
    rating: z.coerce.number().int().min(0).max(5).default(0),
    materials: z.array(vendorMaterial).optional(),
    bankAccounts: vendorFormBankAccountsSchema.optional(),
  }),
});
export const updateVendorSchema = z.object({
  params: z.object({ id: uuid }),
  // Accounts left out of bankAccounts are kept; only the listed ids are removed.
  body: createVendorSchema.shape.body.partial().extend({ removedBankAccountIds: z.array(uuid).max(20).optional() }),
});
export const listVendorsSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    status: z.nativeEnum(VendorStatus).optional(),
    vendorType: z.nativeEnum(VendorType).optional(),
  }),
});

// Minimal vendor creation used inline from the MPR form — just enough to
// identify who the material is being requested from. Bank/GST/PAN details
// (and everything else) can be filled in later from the Vendors module.
export const quickCreateVendorSchema = z.object({
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(20).optional(),
  vendorType: z.nativeEnum(VendorType).default(VendorType.VENDOR),
});

// ═══ Quotations ═══
const quotationLineItem = z.object({
  materialName: nonEmptyText(200),
  ...catalogLink,
  quantity: positiveQty,
  unit: z.string().trim().max(20).optional(),
  unitPrice: money,
  gstRate: z.coerce.number().finite().min(0).max(100).default(0),
});

// Accept items as JSON string (multipart/form-data) or array (JSON body)
const itemsField = z.preprocess(
  (val) => (typeof val === 'string' ? JSON.parse(val) : val),
  z.array(quotationLineItem).min(1, 'At least one line item is required'),
);

export const createQuotationSchema = z.object({
  body: z.object({
    vendorId: uuid,
    items: itemsField,
    acknowledged: acknowledgement,
    workTaskId: uuid.optional(),
    // Links this quotation back to the Material Purchase Request it is
    // responding to, so the MPR-requested vs quoted quantity/amount
    // variance can be shown.
    mprId: uuid.optional(),
    notes: z.string().trim().max(2000).optional(),
  }),
});
export const updateQuotationSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    items: z.preprocess(
      (val) => (val === undefined ? undefined : typeof val === 'string' ? JSON.parse(val) : val),
      z.array(quotationLineItem).min(1).optional(),
    ),
    notes: z.string().trim().max(2000).optional(),
  }),
});
// Pick this quotation to buy from: it becomes approved and its PO is raised.
export const finalizeQuotationSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    comments: z.string().trim().max(500).optional(),
  }),
});
export const listQuotationsSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    vendorId: uuid.optional(),
    status: z.nativeEnum(QuotationStatus).optional(),
  }),
});

// ═══ Purchase Orders ═══
export const createPOSchema = z.object({
  body: z.object({
    vendorId: uuid,
    // Required for VENDOR suppliers; NON_VENDOR POs have no quotation and are raised from an approved MPR instead.
    quotationId: uuid.optional(),
    mprId: uuid.optional(),
    paymentType: z.nativeEnum(POPaymentType),
    // Agreed advance payable — required for ADVANCE / FULL_PAYMENT, must be 0/omitted for AFTER_DELIVERY.
    // Backend re-validates against the PO grand total.
    advanceAmount: money.optional(),
    paymentTerms: z.string().max(500).optional(),
    deliveryDate: z.coerce.date().optional().or(z.literal('').transform(() => undefined)),
    acknowledged: acknowledgement,
    // The person saw the "similar PO already exists" warning and still wants this PO.
    confirmDuplicate: z.boolean().optional(),
    budgetHeadId: uuid.optional(),
    // Optional PO-level description / notes
    notes: z.string().trim().max(1000).optional(),
    // Optional referrer — existing user name or a newly created custom name
    referredBy: z.string().trim().max(200).optional(),
    // Deductions applied at PO creation (TDS, retention, advance adjustment, etc.)
    deductions: z.array(z.object({
      amount: money,
      reason: z.string().trim().min(1, 'Reason is required').max(200),
    })).optional(),
  }),
});
export const updatePOSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({}),
});
export const editPOSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    items: z.array(z.object({
      poItemId: uuid.optional(),
      materialName: z.string().min(1).max(200),
      ...catalogLink,
      quantity: qty,
      unit: z.string().min(1).max(20),
      unitPrice: money,
      gstRate: z.coerce.number().min(0).max(100),
    })).min(1, 'At least one item is required'),
    editReason: z.string().min(1, 'Edit reason is required').max(500),
  }),
});

// Edit an un-approved PO (PENDING_APPROVAL or REJECTED) — payment type is NOT editable
// (it is fixed at creation). Items, payment terms, delivery date, and budget head remain editable.
export const editUnapprovedPOSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    paymentType: z.nativeEnum(POPaymentType).optional(),
    advanceAmount: money.optional(),
    paymentTerms: z.string().max(500).optional(),
    deliveryDate: z.coerce.date().optional().or(z.literal('').transform(() => undefined)),
    // Optional: a budget head can be set or changed at any time (change-budget-head).
    budgetHeadId: uuid.optional(),
    notes: z.string().trim().max(1000).optional(),
    referredBy: z.string().trim().max(200).optional(),
    items: z.array(z.object({
      materialName: z.string().min(1).max(200),
      ...catalogLink,
      quantity: qty,
      unit: z.string().min(1).max(20),
      unitPrice: money,
      gstRate: z.coerce.number().min(0).max(100),
    })).min(1, 'At least one item is required'),
    deductions: z.array(z.object({
      amount: money,
      reason: z.string().trim().min(1, 'Reason is required').max(200),
    })).optional(),
  }),
});
export const regeneratePOSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({}).optional(),
});
// Change an APPROVED PO's payment type — sends the PO back for re-approval.
// advanceAmount is required for ADVANCE / FULL_PAYMENT; ignored for AFTER_DELIVERY.
export const changePOPaymentTypeSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    paymentType: z.nativeEnum(POPaymentType),
    advanceAmount: money.optional(),
    reason: z.string().trim().max(500).optional(),
  }),
});
export const listPOsSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    vendorId: uuid.optional(),
    status: z.nativeEnum(POStatus).optional(),
    minAmount: z.coerce.number().optional(),
    maxAmount: z.coerce.number().optional(),
    dateFilter: z.enum(['today', 'this_week', 'this_month', 'last_month']).optional(),
    // 'contract' = contract POs only (the Contracts tab); 'po' = ordinary POs and sub-POs; default = everything
    kind: z.enum(['all', 'po', 'contract']).optional(),
  }),
});


// ═══ Contract POs (umbrella agreement + one sub-PO per billing period) ═══
// Suggested contract types; the field is free text on the backend so projects can add their own.
export const CONTRACT_PO_TYPES = [
  'LABOUR',
  'CIVIL_WORK',
  'ELECTRICAL',
  'PLUMBING',
  'EQUIPMENT_HIRE',
  'TRANSPORT',
  'SECURITY_HOUSEKEEPING',
  'AMC_MAINTENANCE',
  'CONSULTANCY',
  'OTHER',
] as const;

const optionalDate = z.coerce.date().optional().or(z.literal('').transform(() => undefined));
const deductionRows = z
  .array(z.object({ amount: money, reason: z.string().trim().min(1, 'Reason is required').max(200) }))
  .optional();

// Raise the contract itself. No items/amount: the estimate is optional and editable later.
export const createContractPOSchema = z.object({
  body: z.object({
    vendorId: uuid,
    contractTitle: z.string().trim().min(1, 'Contract title is required').max(200),
    contractType: z.string().trim().max(60).optional(),
    estimatedValue: z.preprocess((v) => (v === '' || v === null ? undefined : v), money.optional()),
    contractStart: optionalDate,
    contractEnd: optionalDate,
    budgetHeadId: uuid.optional(),
    paymentTerms: z.string().max(500).optional(),
    notes: z.string().trim().max(1000).optional(),
    referredBy: z.string().trim().max(200).optional(),
    acknowledged: acknowledgement,
  }),
});

// Turn an existing PO into a contract. The PO keeps its items, amount and payments; every
// sub-PO raised later adds to the contract total. All fields are optional (title defaults).
export const convertToContractSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    contractTitle: z.string().trim().max(200).optional(),
    contractType: z.string().trim().max(60).optional(),
    estimatedValue: z.preprocess((v) => (v === '' || v === null ? undefined : v), money.optional()),
    contractStart: optionalDate,
    contractEnd: optionalDate,
    acknowledged: acknowledgement,
  }),
});

/**
 * An umbrella contract is one raised from scratch: it carries no amount of its own. A contract
 * converted from a PO keeps that PO's amount, so it still receives goods, invoices and payments.
 */
export const isUmbrellaContract = (po: { isContract?: boolean | null; grandTotal?: unknown }) =>
  !!po.isContract && Number(po.grandTotal ?? 0) === 0;

// One billing period of a contract (week / month / milestone). Amounts vary per period.
export const createSubPOSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    periodLabel: z.string().trim().min(1, 'Period is required').max(100),
    periodFrom: optionalDate,
    periodTo: optionalDate,
    paymentType: z.nativeEnum(POPaymentType),
    advanceAmount: money.optional(),
    paymentTerms: z.string().max(500).optional(),
    budgetHeadId: uuid.optional(),
    notes: z.string().trim().max(1000).optional(),
    items: z
      .array(
        z.object({
          materialName: z.string().trim().min(1).max(200),
          ...catalogLink,
          quantity: positiveQty,
          unit: z.string().trim().min(1).max(20),
          unitPrice: money,
          gstRate: z.coerce.number().min(0).max(100),
        }),
      )
      .min(1, 'At least one line is required'),
    deductions: deductionRows,
    acknowledged: acknowledgement,
  }),
});

// A balance sub-PO of a normal PO (<PO>-SUB01 ...): the next part payment of an already approved PO.
// It is approved on its own but adds no budget commitment or vendor payable (the main PO holds the whole amount).
export const createPartPOSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    amount: money,
    paymentType: z.nativeEnum(POPaymentType).optional(),
    advanceAmount: money.optional(),
    paymentTerms: z.string().max(500).optional(),
    notes: z.string().trim().max(1000).optional(),
  }),
});

// Edit the contract's own terms at any time (estimate up/down, dates, close). No re-approval:
// the estimate is indicative and every sub-PO is approved on its own.
export const updateContractTermsSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    contractTitle: z.string().trim().min(1).max(200).optional(),
    contractType: z.string().trim().max(60).nullable().optional(),
    estimatedValue: money.nullable().optional(),
    contractStart: z.coerce.date().nullable().optional(),
    contractEnd: z.coerce.date().nullable().optional(),
    budgetHeadId: uuid.nullable().optional(),
    paymentTerms: z.string().max(500).nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    closed: z.boolean().optional(),
  }),
});
// ═══ Project Settings ═══
export const updateProjectSettingsSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'Hospital name is required').max(200).optional(),
    officeAddress: z.string().max(1000).optional(),
    hospitalAddress: z.string().max(1000).optional(),
    gstNumber: z.string().max(50).optional(),
    totalBudget: z.coerce.number().min(0).optional(),
  }),
});

// ═══ Vendor Invoices ═══
export const createInvoiceSchema = z
  .object({
    body: z.object({
      vendorId: uuid,
      poId: uuid.optional(),
      invoiceNumber: z.string().trim().max(50).optional(),
      // The date printed on the bill (defaults to today).
      date: dateStr.optional(),
      amount: positiveMoney,
      taxAmount: money.default(0),
      cgstAmount: money.optional(),
      sgstAmount: money.optional(),
      igstAmount: money.optional(),
      totalAmount: positiveMoney,
      advancePaid: money.optional(),
      advanceType: z.string().trim().max(50).optional(),
      advanceOtherType: z.string().trim().max(100).optional(),
      deliveryDate: dateStr.optional(),
      acknowledged: acknowledgement,
    }),
  })
  .superRefine((data, ctx) => {
    const { amount, taxAmount, totalAmount, advancePaid = 0 } = data.body;
    if (Math.abs(Number(totalAmount) - (Number(amount) + Number(taxAmount))) > 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body', 'totalAmount'],
        message: 'Total amount must equal invoice amount plus tax amount',
      });
    }
    if (Number(advancePaid) > Number(totalAmount)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body', 'advancePaid'],
        message: `Advance paid (${advancePaid}) cannot exceed invoice total (${totalAmount})`,
      });
    }
  });
export const updateInvoiceSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    amount: money.optional(),
    taxAmount: money.optional(),
    cgstAmount: money.optional(),
    sgstAmount: money.optional(),
    igstAmount: money.optional(),
    totalAmount: money.optional(),
    advancePaid: money.optional(),
    advanceType: z.string().max(50).optional(),
    advanceOtherType: z.string().max(100).optional(),
    deliveryDate: dateStr.optional(),
  }),
});
export const listInvoicesSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    vendorId: uuid.optional(),
    verificationStatus: z.nativeEnum(InvoiceVerificationStatus).optional(),
    minAmount: z.coerce.number().optional(),
    maxAmount: z.coerce.number().optional(),
    dateFilter: z.enum(['today', 'this_week', 'this_month', 'last_month']).optional(),
  }),
});

// ═══ Payment Requests ═══
export const createPaymentRequestSchema = z.object({
  body: z.object({
    ...payeeFields,
    invoiceId: uuid,
    vendorId: uuid,
    requestNumber: nonEmptyText(50),
    amount: positiveMoney,
    paymentMode: z.string().trim().max(50).optional(),
    chequeNumber: z.string().trim().max(50).optional(),
    notes: z.string().trim().max(1000).optional(),
    budgetHeadId: uuid.optional(),
  }),
});
export const createExpenseSchema = z.object({
  body: z.object({
    description: transactionDescription,
    amount: positiveMoney,
    category: nonEmptyText(100),
    expenseDate: dateStr.optional(),
    paymentMode: z.string().trim().max(50).optional(),
    budgetHeadId: uuid,
  }),
});
export const createAdvancePaymentSchema = z.object({
  body: z.object({
    ...payeeFields,
    poId: uuid,
    vendorId: uuid,
    requestNumber: nonEmptyText(50),
    amount: positiveMoney,
    paymentMode: z.string().trim().max(50).optional(),
    chequeNumber: z.string().trim().max(50).optional(),
    notes: z.string().trim().max(1000).optional(),
    acknowledged: acknowledgement,
    budgetHeadId: uuid.optional(),
  }),
});
export const listPaymentRequestsSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    vendorId: uuid.optional(),
    status: z.string().optional(),
    type: z.string().optional(),
    minAmount: z.coerce.number().optional(),
    maxAmount: z.coerce.number().optional(),
    dateFilter: z.enum(['today', 'this_week', 'this_month', 'last_month']).optional(),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }),
});
// Edit a payment request's details directly (e.g. correcting an entry made on
// a previous date). Does not touch status or the approval workflow — the route
// locks financial fields once the request has been posted to a voucher.
export const updatePaymentRequestSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    description: z.string().max(200).optional(),
    notes: z.string().max(500).optional().nullable(),
    expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
    category: z.string().max(60).optional().nullable(),
    paymentMode: z.string().max(50).optional().nullable(),
    chequeNumber: z.string().trim().max(50).optional().nullable(),
    budgetHeadId: uuid.optional().nullable(),
    amount: money.optional(),
  }),
});
export const recordPaymentSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    amount: money,
    mode: z.string().min(1).max(50),
    reference: z.string().max(100).optional(),
    bankAccountId: uuid.optional(),
    cashAccountId: uuid.optional(),
    ...payeeFields,
  }),
  // ── E11: Require at least one ledger account (bank or cash) ──
  // Without this, a payment can be recorded without touching any account,
  // breaking the "every payment posts to a real account" rule.
}).refine(
  (data) => !!data.body.bankAccountId || !!data.body.cashAccountId,
  { message: 'Either bankAccountId or cashAccountId is required to record a payment', path: ['body'] },
);
// Link an already-posted voucher to an approved payment request — used when
// the payment was recorded on the Vouchers page outside the request flow.
// One payment against several payable vouchers of a vendor.
const voucherAllocations = z
  .array(z.object({ voucherId: uuid, amount: z.coerce.number().positive().max(1e12) }))
  .min(1)
  .max(100)
  .refine((rows) => new Set(rows.map((r) => r.voucherId)).size === rows.length, 'The same voucher is selected twice');
const voucherPaymentBody = {
  allocations: voucherAllocations,
  /** The amount the payer sees; refused if it does not equal the allocations. */
  amount: z.coerce.number().positive(),
  paymentMode: z.enum(['BANK_TRANSFER', 'CHEQUE', 'CASH', 'UPI', 'DD']),
  chequeNumber: z.string().trim().max(50).optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
  vendorBankAccountId: uuid.optional(),
  payeeConfirmed: z.boolean().optional(),
};
export const createVoucherPaymentSchema = z.object({
  body: z.object({ vendorId: uuid, ...voucherPaymentBody }),
});
export const updateVoucherPaymentSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object(voucherPaymentBody),
});
export const linkPaymentVoucherSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    journalVoucherId: uuid,
  }),
});
// Several posted vouchers that together settle ONE approved payment request
// (the same PO paid in instalments).
export const linkPaymentVouchersSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    journalVoucherIds: z.array(uuid).min(2).max(50),
  }),
});
// Undo a wrong "link voucher": the request goes back to APPROVED, the vouchers stay posted.
export const unlinkPaymentVouchersSchema = z.object({
  params: z.object({ id: uuid }),
});
// One posted PAYMENT voucher that settles several approved payment requests
// (e.g. a single transfer covering four POs to the same vendor).
export const linkPaymentVoucherMultiSchema = z.object({
  body: z.object({
    journalVoucherId: uuid,
    paymentRequestIds: z.array(uuid).min(2).max(50),
  }),
});
export const approvalActionSchema = z.object({
  params: z.object({ id: uuid, stepId: uuid.optional() }),
  body: z.object({
    comments: z.string().max(500).optional(),
    reason: z.string().min(1).max(500).optional(),
    acknowledged: acknowledgement,
  }),
});

// ═══ Payment Sheets (daily printable register — standalone log) ═══
const paymentSheetStatus = z.enum(['PENDING', 'PAID', 'ADVANCE_PAID']);
export const createPaymentSheetSchema = z.object({
  body: z
    .object({
      // Exactly one source document per entry — a purchase order or a voucher.
      poId: uuid.optional(),
      voucherId: uuid.optional(),
      date: dateStr.optional(),
      amount: positiveMoney,
      paymentMode: z.nativeEnum(PaymentMode),
      reference: z.string().trim().max(100).optional(),
      notes: z.string().trim().max(1000).optional(),
      status: paymentSheetStatus.optional(),
    })
    .refine((b) => Boolean(b.poId) !== Boolean(b.voucherId), {
      message: 'Provide exactly one of poId or voucherId',
    }),
});
export const updatePaymentSheetSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    poId: uuid.optional(),
    voucherId: uuid.optional(),
    date: dateStr.optional(),
    amount: positiveMoney.optional(),
    paymentMode: z.nativeEnum(PaymentMode).optional(),
    reference: z.string().trim().max(100).optional(),
    notes: z.string().trim().max(1000).optional(),
    status: paymentSheetStatus.optional(),
  }),
});
export const listPaymentSheetsSchema = z.object({
  query: pagination.extend({
    // ISO date string (YYYY-MM-DD). Defaults to today when omitted.
    date: z.string().trim().max(20).optional(),
    startDate: z.string().trim().max(20).optional(),
    endDate: z.string().trim().max(20).optional(),
    poId: uuid.optional(),
    status: z.string().optional(),
  }),
});
export const upsertPaymentSheetNarrationSchema = z.object({
  body: z.object({
    // ISO date string (YYYY-MM-DD) the narration belongs to.
    date: z.string().trim().min(8).max(20),
    narration: z.string().trim().max(2000),
  }),
});

// ═══ Gate Passes ═══
const gatePassItem = z.object({
  materialName: nonEmptyText(200),
  ...catalogLink,
  quantity: positiveQty,
  unit: z.string().trim().max(20).nullable().optional(),
});
export const createGatePassSchema = z.object({
  body: z.object({
    gatePassCategory: z.enum(['MATERIAL', 'VISITOR']).default('MATERIAL'),
    poId: uuid.optional(),
    items: z.preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : value),
      z.array(gatePassItem).optional(),
    ),
    invoiceId: uuid.optional(),
    visitorName: z.string().trim().max(200).optional(),
    visitorPhone: z.string().trim().max(30).optional(),
    visitDate: dateStr.optional(),
    visitTime: z.string().trim().max(20).optional(),
    purpose: z.string().trim().max(500).optional(),
    vehicleType: z.enum(['LORRY', 'TRUCK', 'MINI_TRUCK', 'TRAILER', 'CAR', 'BIKE', 'AUTO', 'VAN', 'OTHER']).optional(),
    vehicleNumber: z.string().trim().max(20).optional(),
    driverName: z.string().trim().max(200).optional(),
    driverMobile: z.string().trim().max(30).optional(),
    materialMovement: z
      .preprocess((value) => value === true || value === 'true', z.boolean())
      .default(true),
    gatePassType: z.enum(['RETURNABLE', 'NON_RETURNABLE']).default('NON_RETURNABLE'),
    photoProofPath: z.string().trim().max(1000).optional(),
    remarks: z.string().trim().max(1000).optional(),
  }),
}).superRefine((data, ctx) => {
  const body = data.body;
  if (body.gatePassCategory === 'VISITOR' && !body.visitorName) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['body', 'visitorName'], message: 'Visitor name is required' });
  }
  if (body.gatePassCategory === 'MATERIAL') {
    if (!body.poId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['body', 'poId'], message: 'Purchase order is required for a material gatepass' });
    }
    if (!body.vehicleType) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['body', 'vehicleType'], message: 'Vehicle type is required for a material gatepass' });
    }
    if (body.vehicleNumber && !/^[A-Z]{2}[- ]?\d{1,2}[- ]?[A-Z]{1,3}[- ]?\d{1,4}$/i.test(body.vehicleNumber)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['body', 'vehicleNumber'], message: 'Enter a valid vehicle number, for example AP39AB1234' });
    }
  }
});
export const listGatePassesSchema = z.object({
  query: pagination.extend({ status: z.string().optional() }),
});
export const approveGatePassSchema = z.object({
  params: z.object({ id: uuid }),
});

// ═══ Goods Receipts ═══
const goodsReceiptDeliveredItem = z.object({
  materialName: nonEmptyText(200),
  ...catalogLink,
  // The PO line received (two lines may share a name: Steel 8mm / Steel 12mm).
  poItemId: uuid.optional(),
  deliveredQty: qty,
  unit: z.string().trim().max(20).nullable().optional(),
});
const goodsReceiptDispositionItem = z.object({
  id: uuid,
  acceptedQty: qty,
  rejectedQty: qty,
  rejectionReason: z.string().trim().max(500).optional(),
  itemType: z.nativeEnum(InventoryItemType).default(InventoryItemType.CONSUMABLE),
});
export const createGoodsReceiptSchema = z.object({
  body: z.object({
    // A goods receipt is raised against an approved PO and needs the gate pass
    // of the delivery (with its photo — checked by the route).
    poId: uuid,
    gatePassId: uuid,
    items: z.preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : value),
      z.array(goodsReceiptDeliveredItem).min(1),
    ),
  }),
});
export const inspectGoodsReceiptSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    items: z.preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : value),
      z.array(goodsReceiptDispositionItem).min(1),
    ),
  }),
});
export const postGoodsReceiptSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({}),
});

// ═══ Inventory ═══
export const createInventoryItemSchema = z.object({
  body: z.object({
    name: z.string().min(1).max(200),
    sku: z.string().max(50).optional(),
    category: z.string().max(100).optional(),
    unit: z.string().min(1).max(20),
    itemType: z.nativeEnum(InventoryItemType).default(InventoryItemType.CONSUMABLE),
    currentStock: qty.default(0),
    minStockLevel: qty.default(0),
    location: z.string().max(200).optional(),
  }),
});
export const updateInventoryItemSchema = z.object({
  params: z.object({ id: uuid }),
  body: createInventoryItemSchema.shape.body.partial(),
});
export const createInventoryTxnSchema = z.object({
  body: z.object({
    itemId: uuid,
    gatePassId: uuid.optional(),
    type: z.nativeEnum(InventoryTxnType),
    quantity: z.coerce
      .number()
      .finite()
      .refine((v) => v !== 0, 'Quantity cannot be zero'),
    notes: z.string().max(500).optional(),
    // Consumption tracking (OUT) / return context
    purpose: z.string().trim().max(200).optional(),
    phaseId: uuid.optional(),
    budgetHeadId: uuid.optional(),
    issuedTo: z.string().trim().max(200).optional(),
  }),
});
const stockEntryItem = z.object({
  materialName: nonEmptyText(200),
  ...catalogLink,
  unit: z.string().trim().min(1).max(20),
  quantity: positiveQty,
  unitCost: money.default(0),
  itemType: z.nativeEnum(InventoryItemType).default(InventoryItemType.CONSUMABLE),
  category: z.string().trim().max(100).optional(),
});
export const createStockEntrySchema = z.object({
  body: z.object({
    sourceType: z.nativeEnum(StockSourceType),
    entryDate: dateStr.optional(),
    supplierName: z.string().trim().max(200).optional(),
    referenceNo: z.string().trim().max(100).optional(),
    notes: z.string().trim().max(500).optional(),
    items: z.array(stockEntryItem).min(1).max(100),
  }),
});
// "Add Inventory": what arrived, typed by hand by someone who cannot see stock. The item type
// and (when no rate is given) the value come from the matching stock item on the server.
export const createInventoryIntakeSchema = z.object({
  body: z.object({
    sourceType: z.nativeEnum(StockSourceType).default(StockSourceType.MATERIAL_DELIVERY),
    entryDate: dateStr.optional(),
    supplierName: z.string().trim().max(200).optional(),
    referenceNo: z.string().trim().max(100).optional(),
    notes: z.string().trim().max(500).optional(),
    items: z
      .array(
        z.object({
          materialName: nonEmptyText(200),
          ...catalogLink,
          unit: z.string().trim().min(1).max(20),
          quantity: positiveQty,
          unitCost: money.optional(),
        }),
      )
      .min(1)
      .max(50),
  }),
});
export const rejectStockEntrySchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({ reason: nonEmptyText(500) }),
});
export const listInventorySchema = z.object({
  query: pagination.extend({ search: z.string().optional(), category: z.string().optional(), itemType: z.nativeEnum(InventoryItemType).optional() }),
});
export const listInventoryTxnsSchema = z.object({
  query: pagination.extend({
    itemId: uuid.optional(),
    type: z.nativeEnum(InventoryTxnType).optional(),
    phaseId: uuid.optional(),
    budgetHeadId: uuid.optional(),
  }),
});

// ═══ Assets ═══
export const listAssetsSchema = z.object({
  query: pagination.extend({
    inventoryItemId: uuid.optional(),
    status: z.nativeEnum(AssetStatus).optional(),
    location: z.string().optional(),
    search: z.string().optional(),
    category: z.string().optional(),
    warrantyExpiring: z.coerce.number().optional(), // days threshold
    amcExpiring: z.coerce.number().optional(), // days threshold
  }),
});
export const updateAssetSerialSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    serialNumber: z.string().max(200).optional(),
    notes: z.string().max(500).optional(),
  }),
});
export const updateAssetDetailsSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    serialNumber: z.string().max(200).optional(),
    notes: z.string().max(500).optional(),
    udi: z.string().max(200).optional(),
    gtin: z.string().max(200).optional(),
    warrantyExpiry: z.string().datetime().optional(),
    amcVendor: z.string().max(200).optional(),
    amcExpiry: z.string().datetime().optional(),
    usefulLifeYears: z.coerce.number().finite().min(0).max(100).optional(),
    depreciationMethod: z.enum(['STRAIGHT_LINE', 'WRITTEN_DOWN_VALUE']).optional(),
    salvageValue: money.optional(),
  }),
});
export const createAssetSchema = z.object({
  params: z.object({ itemId: uuid }),
  body: z.object({
    serialNumber: z.string().max(200).optional(),
    notes: z.string().max(500).optional(),
    location: z.string().min(1).max(200).default('Main Store'),
    udi: z.string().max(200).optional(),
    gtin: z.string().max(200).optional(),
    warrantyExpiry: z.string().datetime().optional(),
    amcVendor: z.string().max(200).optional(),
    amcExpiry: z.string().datetime().optional(),
    usefulLifeYears: z.coerce.number().finite().min(0).max(100).optional(),
    depreciationMethod: z.enum(['STRAIGHT_LINE', 'WRITTEN_DOWN_VALUE']).optional(),
    salvageValue: money.optional(),
    vendorName: z.string().max(200).optional(),
    poNumber: z.string().max(100).optional(),
    invoiceNumber: z.string().max(100).optional(),
    receiptNumber: z.string().max(100).optional(),
    unitPrice: money.optional(),
    totalCost: money.optional(),
    receiptDate: z.string().datetime().optional(),
  }),
});
export const issueAssetSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    issuedToDept: z.string().max(200).optional(),
    issuedToPerson: z.string().max(200).optional(),
    location: z.string().min(1).max(200),
    notes: z.string().max(500).optional(),
  }).refine((v) => v.issuedToDept || v.issuedToPerson, 'Either department or person must be provided'),
});
export const returnAssetSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    location: z.string().min(1).max(200).default('Main Store'),
    notes: z.string().max(500).optional(),
  }),
});
export const relocateAssetSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    location: z.string().min(1).max(200),
    reason: z.string().max(500).optional(),
  }),
});
export const sendMaintenanceSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    reason: z.string().min(1).max(500),
    maintenanceVendor: z.string().max(200).optional(),
    technician: z.string().max(200).optional(),
    notes: z.string().max(500).optional(),
    cost: money.optional(),
  }),
});
export const completeMaintenanceSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    completionNotes: z.string().max(500).optional(),
    finalCost: money.optional(),
    returnToLocation: z.string().max(200).optional(),
    issueDirectly: z.boolean().default(false),
    issuedToDept: z.string().max(200).optional(),
    issuedToPerson: z.string().max(200).optional(),
  }),
});
export const retireAssetSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    reason: z.string().min(1).max(500),
  }),
});
export const scanAssetSchema = z.object({
  params: z.object({ assetId: z.string().regex(/^VGH-AST-\d+$/) }),
  body: z.object({
    location: z.string().max(200).optional(),
  }).optional(),
});

export const generateAssetsSchema = z.object({
  params: z.object({ itemId: uuid }),
});

// ═══ Phases & Activities ═══
export const createPhaseSchema = z
  .object({
    body: z.object({
      name: nonEmptyText(200),
      plannedStart: dateStr.optional(),
      plannedEnd: dateStr.optional(),
      budgetAmount: money.default(0),
      status: z.nativeEnum(PhaseStatus).default(PhaseStatus.NOT_STARTED),
    }),
  })
  .superRefine((data, ctx) => {
    if (
      data.body.plannedStart &&
      data.body.plannedEnd &&
      data.body.plannedEnd < data.body.plannedStart
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body', 'plannedEnd'],
        message: 'Planned end date cannot be before planned start date',
      });
    }
  });
export const updatePhaseSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    name: z.string().min(1).max(200).optional(),
    plannedStart: dateStr.optional(),
    plannedEnd: dateStr.optional(),
    actualStart: dateStr.optional(),
    actualEnd: dateStr.optional(),
    budgetAmount: money.optional(),
    progressPercent: z.coerce.number().min(0).max(100).optional(),
    status: z.nativeEnum(PhaseStatus).optional(),
  }),
});
export const createActivitySchema = z
  .object({
    body: z.object({
      phaseId: uuid,
      name: nonEmptyText(200),
      plannedStart: dateStr.optional(),
      plannedEnd: dateStr.optional(),
      assignedVendorId: uuid.optional(),
      budgetAmount: money.default(0),
      status: z.nativeEnum(ActivityStatus).default(ActivityStatus.NOT_STARTED),
    }),
  })
  .superRefine((data, ctx) => {
    if (
      data.body.plannedStart &&
      data.body.plannedEnd &&
      data.body.plannedEnd < data.body.plannedStart
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body', 'plannedEnd'],
        message: 'Planned end date cannot be before planned start date',
      });
    }
  });
export const updateActivitySchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    name: z.string().min(1).max(200).optional(),
    actualStart: dateStr.optional(),
    actualEnd: dateStr.optional(),
    progressPercent: z.coerce.number().min(0).max(100).optional(),
    status: z.nativeEnum(ActivityStatus).optional(),
    assignedVendorId: uuid.optional().nullable(),
  }),
});
export const listPhasesSchema = z.object({ query: pagination.extend({ search: z.string().optional() }) });
export const listActivitiesSchema = z.object({
  query: pagination.extend({
    phaseId: uuid.optional(),
    status: z.nativeEnum(ActivityStatus).optional(),
    search: z.string().optional(),
  }),
});

// ═══ Site Photos ═══
export const createPhotoSchema = z.object({
  body: z.object({
    phaseId: uuid.optional(),
    activityId: uuid.optional(),
    zone: z.string().max(100).optional(),
    imageUrl: z.string().min(1),
    caption: z.string().max(500).optional(),
    takenAt: dateStr.optional(),
    tag: z.nativeEnum(PhotoTag).default(PhotoTag.DURING),
  }),
});
/** Correcting a photo after upload: its words and the day the work was done. */
export const updatePhotoSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    caption: nonEmptyText(500),
    takenAt: dateStr.optional(),
  }),
});
// Construction Progress photos: the words are optional (they are filed under a stage instead).
export const updateProgressPhotoSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({ caption: z.string().trim().max(500).optional(), takenAt: dateStr.optional() }),
});
export const listPhotosSchema = z.object({
  query: pagination.extend({ phaseId: uuid.optional(), tag: z.nativeEnum(PhotoTag).optional(), stageId: uuid.optional(), itemId: uuid.optional(), unsorted: z.enum(['true']).optional() }),
});

// ═══ Issues ═══
export const createIssueSchema = z.object({
  body: z.object({
    category: nonEmptyText(100),
    severity: z.nativeEnum(IssueSeverity).default(IssueSeverity.MEDIUM),
    title: nonEmptyText(200),
    description: z.string().trim().max(2000).optional(),
    addressTo: z.array(uuid).min(1, 'Select at least one person to address to'),
  }),
});
export const updateIssueSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    severity: z.nativeEnum(IssueSeverity).optional(),
    category: z.string().min(1).max(100).optional(),
    addressTo: z.array(uuid).optional(),
  }),
});
export const listIssuesSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    severity: z.nativeEnum(IssueSeverity).optional(),
    status: z.string().optional(),
  }),
});
export const closeIssueSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    closureNotes: z.string().trim().max(2000).optional(),
  }),
});

// ═══ Work Tasks (calendar) ═══
const workTaskBody = z.object({
  title: nonEmptyText(200),
  description: z.string().trim().max(2000).optional(),
  type: z.nativeEnum(WorkTaskType).default(WorkTaskType.OTHER),
  priority: z.nativeEnum(WorkTaskPriority).default(WorkTaskPriority.MEDIUM),
  status: z.nativeEnum(WorkTaskStatus).default(WorkTaskStatus.PLANNED),
  scheduledDate: dateStr,
  deadlineDate: dateStr.optional(),
  assignedTo: uuid.optional(),
  assignedVendorId: uuid.optional(),
  followUpBy: z.string().trim().max(200).optional(),
  linkedQuotationId: uuid.optional(),
  linkedPoId: uuid.optional(),
});
export const createWorkTaskSchema = z.object({
  body: workTaskBody,
});
export const updateWorkTaskSchema = z.object({
  params: z.object({ id: uuid }),
  body: workTaskBody.partial(),
});
export const listWorkTasksSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    status: z.nativeEnum(WorkTaskStatus).optional(),
    type: z.nativeEnum(WorkTaskType).optional(),
    priority: z.nativeEnum(WorkTaskPriority).optional(),
    assignedTo: uuid.optional(),
  }),
});
export const calendarWorkTasksSchema = z.object({
  query: z.object({
    startDate: dateStr,
    endDate: dateStr,
  }),
});

// Generate a quotation directly from a work task (Work tab). Reuses the same
// line-item shape as a normal quotation; the work task is linked afterwards.
export const generateWorkTaskQuotationSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    vendorId: uuid,
    items: itemsField,
  }),
});

// ═══ Inspections ═══
export const createInspectionSchema = z.object({
  body: z.object({
    name: nonEmptyText(200),
    date: dateStr.optional(),
    scheduledDate: dateStr.optional(),
  }),
});
export const updateInspectionSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    name: z.string().min(1).max(200).optional(),
    date: dateStr.optional(),
    scheduledDate: dateStr.optional(),
    checklist: z
      .array(z.object({ item: z.string(), result: z.enum(['PASS', 'FAIL', 'N/A']) }))
      .optional(),
    defects: z
      .array(z.object({ description: z.string(), severity: z.nativeEnum(IssueSeverity) }))
      .optional(),
    correctiveAction: z.string().max(2000).optional(),
    status: z.nativeEnum(InspectionStatus).optional(),
    completedDate: dateStr.optional(),
  }),
});
export const listInspectionsSchema = z.object({
  query: pagination.extend({ status: z.nativeEnum(InspectionStatus).optional() }),
});

// ═══ Documents ═══
export const createDocumentSchema = z.object({
  body: z.object({
    name: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    resolveTo: z.array(uuid).min(1, 'Select at least one person to resolve to'),
    fileName: z.string().min(1).max(255),
    filePath: z.string().min(1),
    mimeType: z.string().min(1).max(100),
  }),
});
export const listDocumentsSchema = z.object({
  query: pagination.extend({ search: z.string().optional() }),
});

// ═══ Contracts ═══
const milestone = z.object({
  name: nonEmptyText(200),
  dueDate: dateStr.optional(),
  amount: money,
});
export const createContractSchema = z
  .object({
    body: z.object({
      vendorId: uuid,
      type: nonEmptyText(100),
      startDate: dateStr,
      endDate: dateStr.optional(),
      value: money,
      advancePercent: z.coerce.number().finite().min(0).max(100).default(0),
      retentionPercent: z.coerce.number().finite().min(0).max(100).default(0),
      milestones: z.array(milestone).optional(),
    }),
  })
  .superRefine((data, ctx) => {
    if (data.body.endDate && data.body.endDate < data.body.startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body', 'endDate'],
        message: 'End date cannot be before start date',
      });
    }
  });
export const updateContractSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    status: z.nativeEnum(ContractStatus).optional(),
    endDate: dateStr.optional(),
  }),
});
export const listContractsSchema = z.object({
  query: pagination.extend({
    vendorId: uuid.optional(),
    status: z.nativeEnum(ContractStatus).optional(),
  }),
});

// ═══ Attendance (Staff + Daily Attendance) ═══
export const createStaffSchema = z.object({
  body: z.object({
    name: nonEmptyText(200),
    type: z.enum(['COMPANY', 'LABOUR']),
    role: z.string().trim().max(100).optional(),
    phone: z
      .string()
      .trim()
      .regex(/^[0-9+() .-]{7,20}$/, 'Enter a valid phone number')
      .optional()
      .or(z.literal('')),
    baseSalary: money,
  }),
});
export const updateStaffSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    name: z.string().trim().min(1).max(200).optional(),
    role: z.string().trim().max(100).optional(),
    phone: z
      .string()
      .trim()
      .regex(/^[0-9+() .-]{7,20}$/, 'Enter a valid phone number')
      .optional()
      .or(z.literal('')),
    baseSalary: money.optional(),
    active: z.boolean().optional(),
  }),
});
export const listStaffSchema = z.object({
  query: pagination.extend({
    type: z.enum(['COMPANY', 'LABOUR']).optional(),
    active: z.enum(['true', 'false']).optional(),
  }),
});
export const markAttendanceSchema = z.object({
  body: z.object({
    date: dateStr,
    records: z
      .array(
        z.object({
          staffId: uuid,
          present: z.boolean(),
          notes: z.string().max(500).optional(),
        }),
      )
      .min(1),
  }),
});
export const listAttendanceSchema = z
  .object({
    query: pagination.extend({
      staffId: uuid.optional(),
      type: z.enum(['COMPANY', 'LABOUR']).optional(),
      startDate: dateStr.optional(),
      endDate: dateStr.optional(),
    }),
  })
  .superRefine((data, ctx) => {
    if (data.query.startDate && data.query.endDate && data.query.endDate < data.query.startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'endDate'],
        message: 'End date cannot be before start date',
      });
    }
  });

// ═══ Dropdown Options ═══
export const createDropdownOptionSchema = z.object({
  body: z.object({
    type: z.string().min(1).max(100),
    value: z.string().min(1).max(200),
    label: z.string().max(200).optional(),
  }),
});
export const listDropdownOptionsSchema = z.object({
  query: pagination.extend({
    type: z.string().min(1).max(100),
    isActive: z.coerce.boolean().optional(),
  }),
});

// ═══ Attachments ═══
export const listAttachmentsSchema = z.object({
  query: pagination.extend({
    entityType: z.string().min(1).max(50).optional(),
    entityId: uuid.optional(),
    fileType: z.string().max(20).optional(),
  }),
});

// ═══ Document library ═══
export const listDocumentLibrarySchema = z.object({
  query: pagination.extend({
    category: z.string().min(1).max(30).optional(),
    fileType: z.enum(['IMAGE', 'DOCUMENT']).optional(),
    search: z.string().max(100).optional(),
    uploadedBy: uuid.optional(),
    from: dateStr.optional(),
    to: dateStr.optional(),
  }),
});

export const searchLibraryTargetsSchema = z.object({
  query: z.object({
    category: z.string().min(1).max(30),
    q: z.string().max(100).optional(),
  }),
});

// ═══════════════════════════════════════════════════════════
// Finance Module — Budget Heads, Bank, Cash
// ═══════════════════════════════════════════════════════════

// ── Budget Heads ──
export const createBudgetHeadSchema = z.object({
  body: z.object({
    slNo: z.coerce.number().int().min(1).optional(), // auto-assigned if omitted
    particulars: nonEmptyText(200),
    allocatedAmount: positiveMoney,
  }),
});
export const updateBudgetHeadSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    slNo: z.coerce.number().int().min(1).optional(),
    particulars: nonEmptyText(200).optional(),
    allocatedAmount: money.optional(),
    status: z.nativeEnum(BudgetHeadStatus).optional(),
  }),
});
export const listBudgetHeadsSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    status: z.nativeEnum(BudgetHeadStatus).optional(),
  }),
});
export const importBudgetSchema = z.object({
  body: z.object({
    items: z
      .array(
        z.object({
          sl_no: z.coerce.number().int().min(1),
          particulars: z.string().min(1).max(200),
          amount: positiveMoney,
        }),
      )
      .min(1, 'At least one budget item is required'),
  }),
});

// ── Bank Accounts ──
export const createBankAccountSchema = z.object({
  body: z.object({
    accountName: nonEmptyText(200),
    bankName: z.string().max(200).optional(),
    accountNumber: z.string().max(50).optional(),
    ifscCode: z.string().max(15).optional(),
    openingBalance: money.default(0),
  }),
});
export const updateBankAccountSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    accountName: nonEmptyText(200).optional(),
    bankName: z.string().max(200).optional(),
    accountNumber: z.string().max(50).optional(),
    ifscCode: z.string().max(15).optional(),
    isActive: z.boolean().optional(),
  }),
});
export const listBankAccountsSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    isActive: z.coerce.boolean().optional(),
  }),
});
export const bankDepositSchema = z.object({
  body: z.object({
    amount: positiveMoney,
    contraLedgerId: uuid,
    date: dateStr.optional(),
    description: transactionDescriptionOptional,
    budgetHeadId: uuid.optional(),
  }),
});
export const bankWithdrawSchema = bankDepositSchema;
export const bankTransferSchema = z.object({
  body: z.object({
    fromAccountId: uuid,
    toAccountId: uuid,
    amount: positiveMoney,
    date: dateStr.optional(),
    description: transactionDescriptionOptional,
  }),
});
export const listBankTransactionsSchema = z
  .object({
    query: pagination.extend({
      startDate: dateStr.optional(),
      endDate: dateStr.optional(),
      type: z.nativeEnum(BankTxnType).optional(),
      ledgerId: uuid.optional(),
    }),
  })
  .superRefine((data, ctx) => {
    if (data.query.startDate && data.query.endDate && data.query.endDate < data.query.startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'endDate'],
        message: 'End date cannot be before start date',
      });
    }
  });

// ── Cash Accounts ──
export const createCashAccountSchema = z.object({
  body: z.object({
    name: nonEmptyText(200),
    openingBalance: money.default(0),
  }),
});
export const updateCashAccountSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    name: nonEmptyText(200).optional(),
    isActive: z.boolean().optional(),
  }),
});
export const listCashAccountsSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    isActive: z.coerce.boolean().optional(),
  }),
});
export const cashTransferSchema = z.object({
  body: z.object({
    fromAccountId: uuid,
    toAccountId: uuid,
    amount: positiveMoney,
    date: dateStr.optional(),
    description: transactionDescriptionOptional,
  }),
});
// Bank → Cash withdrawal (money leaves bank, enters cash)
export const bankToCashSchema = z.object({
  body: z.object({
    bankAccountId: uuid,
    cashAccountId: uuid,
    amount: positiveMoney,
    date: dateStr.optional(),
    description: transactionDescriptionOptional,
  }),
});
// Cash → Bank deposit (money leaves cash, enters bank)
export const cashToBankSchema = bankToCashSchema;
export const listCashTransactionsSchema = z
  .object({
    query: pagination.extend({
      startDate: dateStr.optional(),
      endDate: dateStr.optional(),
      type: z.nativeEnum(CashTxnType).optional(),
    }),
  })
  .superRefine((data, ctx) => {
    if (data.query.startDate && data.query.endDate && data.query.endDate < data.query.startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'endDate'],
        message: 'End date cannot be before start date',
      });
    }
  });

// ═══════════════════════════════════════════════════════════
// Finance Module — Journal Vouchers & Owner Account (Phase 2)
// ═══════════════════════════════════════════════════════════

// ── Owner Account ──
export const createOwnerAccountSchema = z.object({
  body: z.object({
    ownerName: nonEmptyText(200),
    openingBalance: money.default(0),
  }),
});
export const updateOwnerAccountSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    ownerName: nonEmptyText(200).optional(),
    isActive: z.boolean().optional(),
  }),
});
export const listOwnerAccountsSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
  }),
});
// Owner contribution: money into company bank → owner balance increases
export const ownerContributionSchema = z.object({
  body: z.object({
    bankAccountId: uuid,
    amount: positiveMoney,
    date: dateStr.optional(),
    description: z.string().max(500).optional(),
  }),
});

// ── Journal Vouchers ──
const journalEntryInput = z.object({
  accountType: z.nativeEnum(JournalAccountType),
  accountId: uuid.optional(),      // bank/cash account ID if BANK/CASH
  budgetHeadId: uuid.optional(),   // if BUDGET_HEAD
  ownerAccountId: uuid.optional(), // if OWNER
  debit: money.default(0),
  credit: money.default(0),
  description: z.string().max(500).optional(),
});

export const createJournalVoucherSchema = z
  .object({
    body: z.object({
      type: z.nativeEnum(JVType),
      date: dateStr.optional(),
      description: z.string().max(1000).optional(),
      entries: z.array(journalEntryInput).min(2, 'At least 2 entries required (one debit, one credit)'),
    }),
  })
  .superRefine((data, ctx) => {
    const { entries } = data.body;
    const totalDebit = entries.reduce((sum, e) => sum + Number(e.debit), 0);
    const totalCredit = entries.reduce((sum, e) => sum + Number(e.credit), 0);

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body', 'entries'],
        message: `Total debit (${totalDebit}) must equal total credit (${totalCredit})`,
      });
    }

    if (totalDebit <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body', 'entries'],
        message: 'Total debit/credit must be greater than 0',
      });
    }

    // Validate that accountId is provided for BANK/CASH entries
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if ((entry.accountType === JournalAccountType.BANK || entry.accountType === JournalAccountType.CASH) && !entry.accountId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['body', 'entries', i, 'accountId'],
          message: `Account ID is required for ${entry.accountType} entries`,
        });
      }
      if (entry.accountType === JournalAccountType.BUDGET_HEAD && !entry.budgetHeadId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['body', 'entries', i, 'budgetHeadId'],
          message: 'Budget head ID is required for BUDGET_HEAD entries',
        });
      }
      if (entry.accountType === JournalAccountType.OWNER && !entry.ownerAccountId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['body', 'entries', i, 'ownerAccountId'],
          message: 'Owner account ID is required for OWNER entries',
        });
      }
      // Each entry should have either debit or credit, not both
      if (Number(entry.debit) > 0 && Number(entry.credit) > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['body', 'entries', i],
          message: 'An entry cannot have both debit and credit',
        });
      }
    }
  });

export const listJournalVouchersSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    type: z.nativeEnum(JVType).optional(),
    status: z.string().optional(),
  }),
});
export const jvApprovalActionSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    comments: z.string().max(1000).optional(),
    reason: z.string().max(1000).optional(),
  }),
});

// ═══════════════════════════════════════════════════════════
// Finance Module — Chart of Accounts (Ledgers) & Tally Vouchers
// ═══════════════════════════════════════════════════════════

// ── Ledger CRUD ──
export const createLedgerSchema = z.object({
  body: z.object({
    name: nonEmptyText(200),
    group: z.string().min(1, 'Group is required').max(100),
    openingBalance: money.default(0),
    isActive: z.boolean().default(true),
    budgetHeadId: uuid.nullable().optional(),
  }),
});
export const updateLedgerSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    name: nonEmptyText(200).optional(),
    group: z.string().min(1).max(100).optional(),
    isActive: z.boolean().optional(),
    budgetHeadId: uuid.nullable().optional(),
  }),
});
export const listLedgersSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    group: z.string().min(1).max(100).optional(),
    linkedEntityType: z.string().optional(),
    isActive: z.coerce.boolean().optional(),
  }),
});

// ── Tally voucher entry (Receipt / Payment / Contra / Journal / Purchase / Credit Note / Debit Note) ──
// Each entry references a ledger by ID. Debit must equal credit.
// Optional budgetHeadId tags the entry to a cost center (Tally-style).
const ledgerEntryInput = z.object({
  ledgerId: uuid,
  debit: money.default(0),
  credit: money.default(0),
  description: z.string().max(500).optional(),
  budgetHeadId: uuid.optional(), // cost center allocation
});

// Bill-wise settlement: for PAYMENT vouchers paying a vendor, link to specific invoices
const billSettlementInput = z.object({
  invoiceId: uuid,
  amount: positiveMoney,
});

export const createVoucherSchema = z
  .object({
    body: z.object({
      voucherType: z.nativeEnum(VoucherType),
      date: dateStr.optional(),
      description: z.string().max(1000).optional(),
      entries: z.array(ledgerEntryInput).min(2, 'At least 2 entries required (one debit, one credit)'),
      // For PURCHASE vouchers created from an invoice
      sourceInvoiceId: uuid.optional(),
      // The vendor's bill number, for a hand-made purchase / journal voucher
      billNumber: z.string().trim().max(50).optional(),
      // For PAYMENT vouchers: which invoices are being settled (bill-wise accounting)
      billSettlements: z.array(billSettlementInput).optional(),
      // For PAYMENT vouchers created from an approved payment request ("Post to Ledgers")
      paymentRequestId: uuid.optional(),
      // For PAYMENT vouchers paying a vendor from a bank ledger
      ...payeeFields,
      // Tally-style: cheque details for bank payments/receipts
      chequeNumber: z.string().max(50).optional(),
      chequeDate: dateStr.optional(),
    }),
  })
  .superRefine((data, ctx) => {
    const { entries, billSettlements } = data.body;
    const totalDebit = entries.reduce((sum, e) => sum + Number(e.debit), 0);
    const totalCredit = entries.reduce((sum, e) => sum + Number(e.credit), 0);

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body', 'entries'],
        message: `Total debit (${totalDebit}) must equal total credit (${totalCredit})`,
      });
    }

    if (totalDebit <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body', 'entries'],
        message: 'Total debit/credit must be greater than 0',
      });
    }

    // Each entry should have either debit or credit, not both
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (Number(entry.debit) > 0 && Number(entry.credit) > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['body', 'entries', i],
          message: 'An entry cannot have both debit and credit',
        });
      }
    }

    // If bill settlements are provided, their total must equal the vendor credit total
    if (billSettlements && billSettlements.length > 0) {
      const settlementTotal = billSettlements.reduce((sum, s) => sum + Number(s.amount), 0);
      // Find the vendor ledger credit entries (SUNDRY_CREDITORS group) — but we can't
      // know the group here without a DB lookup. Instead, validate that settlement total
      // doesn't exceed total credit. The backend does the precise validation.
      if (settlementTotal > totalCredit + 0.01) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['body', 'billSettlements'],
          message: `Settlement total (${settlementTotal}) cannot exceed voucher total credit (${totalCredit})`,
        });
      }
    }
  });

export const listVouchersSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    voucherType: z.nativeEnum(VoucherType).optional(),
    // comma-separated list, e.g. PAYMENT,JOURNAL
    voucherTypes: z.string().regex(/^[A-Z_]+(,[A-Z_]+)*$/).optional(),
    status: z.string().optional(),
    date: dateStr.optional(),
    startDate: dateStr.optional(),
    endDate: dateStr.optional(),
    minAmount: z.coerce.number().optional(),
    maxAmount: z.coerce.number().optional(),
    // 'true' = only vouchers not yet linked to a payment or a payment sheet entry (any voucher type)
    unlinked: z.enum(['true', 'false']).optional(),
  }),
});

// ── Credit Note / Debit Note (vendor credit or purchase return) ──
// Both use the same input shape: vendor, taxable amount, GST split, date, description.
export const creditDebitNoteSchema = z.object({
  body: z.object({
    vendorId: uuid,
    amount: positiveMoney,           // taxable amount being reversed
    cgstAmount: money.default(0),    // CGST portion to reverse
    sgstAmount: money.default(0),    // SGST portion to reverse
    igstAmount: money.default(0),    // IGST portion to reverse
    date: dateStr.optional(),
    description: z.string().max(1000).optional(),
    invoiceId: uuid.optional(),      // optional: link to a specific invoice
  }),
});

// ── Ledger statement query ──
export const ledgerStatementSchema = z
  .object({
    params: z.object({ id: uuid }),
    query: pagination.extend({
      startDate: dateStr.optional(),
      endDate: dateStr.optional(),
    }),
  })
  .superRefine((data, ctx) => {
    if (data.query.startDate && data.query.endDate && data.query.endDate < data.query.startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'endDate'],
        message: 'End date cannot be before start date',
      });
    }
  });

// ── Day book query ──
export const dayBookSchema = z.object({
  query: pagination.extend({
    date: dateStr.optional(),
    startDate: dateStr.optional(),
    endDate: dateStr.optional(),
    voucherType: z.nativeEnum(VoucherType).optional(),
  }),
});

// ── Trial balance / P&L / Balance Sheet query ──
export const trialBalanceSchema = z.object({
  query: z.object({
    asOfDate: dateStr.optional(),
  }),
});
export const profitLossSchema = z
  .object({
    query: z.object({
      startDate: dateStr.optional(),
      endDate: dateStr.optional(),
    }),
  })
  .superRefine((data, ctx) => {
    if (data.query.startDate && data.query.endDate && data.query.endDate < data.query.startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'endDate'],
        message: 'End date cannot be before start date',
      });
    }
  });
export const balanceSheetSchema = z.object({
  query: z.object({
    asOfDate: dateStr.optional(),
  }),
});

// ── Cost center report (expenses by Budget Head) ──
export const costCenterReportSchema = z
  .object({
    query: z.object({
      budgetHeadId: uuid.optional(),
      startDate: dateStr.optional(),
      endDate: dateStr.optional(),
    }),
  })
  .superRefine((data, ctx) => {
    if (data.query.startDate && data.query.endDate && data.query.endDate < data.query.startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'endDate'],
        message: 'End date cannot be before start date',
      });
    }
  });

// ── Invoice cross-link (full chain: PO → quotation → payments → ledger postings → settlements) ──
export const invoiceCrossLinkSchema = z.object({
  params: z.object({ id: uuid }),
});

// ═══════════════════════════════════════════════════════════
// Material Purchase Requests (MPR)
// ═══════════════════════════════════════════════════════════

// Date field that tolerates empty strings (treats '' as undefined)
const mprDateStr = z.preprocess(
  (val) => (val === '' || val === null ? undefined : val),
  z.coerce.date().optional()
);

const mprItemInput = z.object({
  materialName: nonEmptyText(200),
  ...catalogLink,
  materialCode: z.string().trim().max(50).optional(),
  quantity: positiveQty,
  unit: z.string().trim().max(20).optional(),
  requiredDate: mprDateStr.optional(),
  estimatedRate: money.default(0),
  // GST % of this line; left out = the request's own GST % (older clients, Miko).
  gstRate: z.coerce.number().min(0).max(100).optional(),
  remarks: z.string().trim().max(500).optional(),
});

export const createMPRSchema = z.object({
  body: z.object({
    requestType: z.enum(['MATERIAL', 'SERVICE']).default('MATERIAL'),
    serviceCategory: z.string().trim().max(100).optional(),
    servicePeriodStart: mprDateStr.optional(),
    servicePeriodEnd: mprDateStr.optional(),
    requiredBy: mprDateStr.optional(),
    department: z.string().trim().max(100).optional(),
    priority: z.string().trim().max(20).optional(),
    description: z.string().trim().max(2000).optional(),
    deliveryAddress: z.string().trim().max(1000).optional(),
    contactPerson: z.string().trim().max(100).optional(),
    contactNumber: z.string().trim().max(20).optional(),
    voucherNumber: z.string().trim().max(100).optional(),
    billingAddress: z.string().trim().max(1000).optional(),
    stateCode: z.string().trim().max(100).optional(),
    requestRaisedById: z.string().uuid().optional(),
    estimatedGstRate: z.coerce.number().min(0).max(100).default(0),
    technicalRequirements: z.string().trim().max(5000).optional(),
    items: z.array(mprItemInput).min(1, 'At least one item is required'),
    // Who the request is being raised against — either an existing vendor,
    // or a brand-new one created inline (which also gets saved to the
    // Vendors module). Exactly one of these should be provided.
    vendorId: uuid.optional(),
    newVendor: quickCreateVendorSchema.optional(),
    // Mandatory: bank transfer, cash or cheque. Bank transfer needs accountDetails
    // (or a vendor that already has them on file).
    paymentMethod: z.nativeEnum(MPRPaymentMethod, {
      required_error: 'Payment type is required',
      invalid_type_error: 'Payment type is required',
    }),
    accountDetails: mprAccountDetailsSchema.optional(),
    // A saved account of the vendor to pay to (bank transfer). Omitted = type the account in accountDetails.
    vendorBankAccountId: uuid.nullable().optional(),
  }),
});

export const updateMPRSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    requestType: z.enum(['MATERIAL', 'SERVICE']).optional(),
    serviceCategory: z.string().trim().max(100).optional(),
    servicePeriodStart: mprDateStr.optional(),
    servicePeriodEnd: mprDateStr.optional(),
    requiredBy: mprDateStr.optional(),
    department: z.string().trim().max(100).optional(),
    priority: z.string().trim().max(20).optional(),
    description: z.string().trim().max(2000).optional(),
    deliveryAddress: z.string().trim().max(1000).optional(),
    contactPerson: z.string().trim().max(100).optional(),
    contactNumber: z.string().trim().max(20).optional(),
    voucherNumber: z.string().trim().max(100).optional(),
    billingAddress: z.string().trim().max(1000).optional(),
    stateCode: z.string().trim().max(100).optional(),
    requestRaisedById: z.string().uuid().optional(),
    estimatedGstRate: z.coerce.number().min(0).max(100).optional(),
    technicalRequirements: z.string().trim().max(5000).optional(),
    items: z.array(mprItemInput).min(1, 'At least one item is required').optional(),
    vendorId: uuid.optional(),
    newVendor: quickCreateVendorSchema.optional(),
    paymentMethod: z.nativeEnum(MPRPaymentMethod).optional(),
    accountDetails: mprAccountDetailsSchema.optional(),
    // A saved account of the vendor to pay to (bank transfer). Omitted = type the account in accountDetails.
    vendorBankAccountId: uuid.nullable().optional(),
  }),
});

// "Save as draft" (saveAsDraft: true): the same fields, but nothing has to be filled in yet.
// A line still needs its name. POST /:id/submit checks that the draft is complete.
const mprDraftItemInput = mprItemInput.extend({ quantity: qty.default(0) });

export const createMPRDraftSchema = z.object({
  body: createMPRSchema.shape.body.extend({
    saveAsDraft: z.literal(true),
    items: z.array(mprDraftItemInput).default([]),
    paymentMethod: z.nativeEnum(MPRPaymentMethod).optional(),
  }),
});

export const updateMPRDraftSchema = z.object({
  params: z.object({ id: uuid }),
  body: updateMPRSchema.shape.body.extend({
    saveAsDraft: z.literal(true),
    items: z.array(mprDraftItemInput).optional(),
  }),
});

// Change only the payment type (and bank details) of a request, without re-approval.
export const changeMPRPaymentMethodSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    paymentMethod: z.nativeEnum(MPRPaymentMethod, { required_error: 'Payment type is required' }),
    accountDetails: mprAccountDetailsSchema.optional(),
    // A saved account of the vendor to pay to (bank transfer). Omitted = type the account in accountDetails.
    vendorBankAccountId: uuid.nullable().optional(),
  }),
});

// ═══ Edit access (Supervisor asks an admin to edit an approved request / PO) ═══
export const createEditAccessSchema = z.object({
  body: z.object({
    entityType: z.enum(['MATERIAL_PURCHASE_REQUEST', 'PURCHASE_ORDER']),
    entityId: uuid,
    reason: z.string().trim().min(5, 'Say why this needs to be edited (at least 5 characters)').max(500),
  }),
});

export const decideEditAccessSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({ note: z.string().trim().max(500).optional() }),
});

export const listMPRSchema = z.object({
  query: pagination.extend({
    search: z.string().optional(),
    status: z.string().optional(),
    requestType: z.enum(['MATERIAL', 'SERVICE']).optional(),
    vendorId: uuid.optional(),
  }),
});

// ═══ Site bills (≤ SITE_BILL_LIMIT, paid at site, reimbursed through one combined PO) ═══
const siteBillItem = z.object({
  materialName: nonEmptyText(200),
  ...catalogLink,
  quantity: positiveQty,
  unit: z.string().trim().max(20).optional(),
  rate: money,
});

// multipart/form-data: `items` arrives as a JSON string, the bill photo/PDF as `file`.
export const createSiteBillSchema = z.object({
  body: z.object({
    billDate: z.coerce.date(),
    shopName: z.string().trim().min(1).max(200),
    paymentMode: z.nativeEnum(SiteBillPaymentMode),
    description: z.string().trim().max(1000).optional(),
    voucherNumber: z.string().trim().max(100).optional(),
    // The number printed on the shop's bill, used for duplicate detection.
    billNumber: z.string().trim().max(50).optional(),
    paidById: uuid.optional(),
    budgetHeadId: uuid.optional(),
    items: z.preprocess(
      (val) => (typeof val === 'string' ? JSON.parse(val) : val),
      z.array(siteBillItem).min(1, 'At least one item is required'),
    ),
  }),
});

// Edit a site bill (same fields as a new one; extra files go in `files`). Sends it back for approval.
export const updateSiteBillSchema = z.object({
  params: z.object({ id: uuid }),
  body: createSiteBillSchema.shape.body,
});

// Set (or clear, with null) the budget head of one site bill that is not in a PO yet.
export const setSiteBillBudgetHeadSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({ budgetHeadId: uuid.nullable() }),
});

export const listSiteBillsSchema = z.object({
  query: z.object({
    filter: z.enum(['open', 'in_po', 'all']).optional(),
    dateFrom: z.coerce.date().optional(),
    dateTo: z.coerce.date().optional(),
    paymentMode: z.nativeEnum(SiteBillPaymentMode).optional(),
    search: z.string().optional(),
  }),
});

export const generateSiteBillPoSchema = z.object({
  body: z.object({
    billIds: z.array(uuid).min(1, 'Select at least one bill').max(200),
    paymentType: z.nativeEnum(POPaymentType).default(POPaymentType.FULL_PAYMENT),
    // reimburseTo / budgetHeadId are no longer asked: the payers and the bills' own heads decide.
    reimburseTo: z.string().trim().max(200).optional(),
    budgetHeadId: uuid.optional(),
    notes: z.string().trim().max(1000).optional(),
  }),
});

// Attach a receipt/bill and close a NON_VENDOR MPR directly, skipping the
// Quotation step entirely (multipart/form-data — the file itself is parsed
// by multer in the route, this schema covers the rest of the body).
export const mprReceiptSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    notes: z.string().trim().max(1000).optional(),
  }),
});
