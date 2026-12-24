import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  materialPurchaseRequest: { findMany: vi.fn() },
  quotation: { findMany: vi.fn() },
  purchaseOrder: { findMany: vi.fn(), groupBy: vi.fn() },
  vendorInvoice: { findMany: vi.fn() },
  paymentRequest: { findMany: vi.fn() },
  goodsReceipt: { findMany: vi.fn() },
  billIdentity: { findMany: vi.fn() },
  editAccessRequest: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
}));
const paymentSummary = vi.hoisted(() => vi.fn());
vi.mock('../src/services/invoice-payment.service', () => ({
  getInvoicePaymentSummaries: async (ids: string[]) => new Map(await Promise.all(ids.map(async (id) => [id, await paymentSummary(id)] as const))),
}));
vi.mock('../src/config/prisma', () => ({ prisma: db }));

import { buildFlags, describeWaiting, getMyWork, summarizeLines } from '../src/services/my-work.service';

const day = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * day);

describe('my work helpers', () => {
  it('says who a record is waiting on and since when', () => {
    const created = daysAgo(5);
    const w = describeWaiting(
      {
        approvalPolicy: null,
        createdAt: created,
        steps: [
          { approverRole: 'PROJECT_HEAD', approverUserId: 'u1', status: 'APPROVED', decidedAt: daysAgo(2) },
          { approverRole: 'ADMIN', approverUserId: null, status: 'PENDING', decidedAt: null },
        ],
      },
      created,
    );
    expect(w.waitingOn).toEqual(['ADMIN']);
    expect(Math.round((Date.now() - w.since.getTime()) / day)).toBe(2);
  });

  it('flags a total well above the estimate, a missing budget head and a long wait', () => {
    const flags = buildFlags({ amount: 1120, estimate: 1000, budgetHeadMissing: true, waitingSince: daysAgo(4) });
    expect(flags.map((f) => f.code)).toEqual(['OVER_ESTIMATE', 'NO_BUDGET_HEAD', 'WAITING_LONG']);
    expect(flags[0].value).toBe(12);
  });

  it('does not flag a small difference or a fresh record', () => {
    expect(buildFlags({ amount: 1020, estimate: 1000, waitingSince: daysAgo(0) })).toEqual([]);
  });

  it('shortens the item list', () => {
    expect(summarizeLines([])).toBeNull();
    expect(
      summarizeLines([
        { materialName: 'Cement', quantity: 50, unit: 'bag' },
        { materialName: 'Sand', quantity: 2 },
        { materialName: 'Steel', quantity: 1 },
      ]),
    ).toBe('Cement × 50 bag, Sand × 2 +1');
  });
});

describe('getMyWork', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.materialPurchaseRequest.findMany.mockResolvedValue([]);
    db.quotation.findMany.mockResolvedValue([]);
    db.purchaseOrder.findMany.mockResolvedValue([]);
    db.purchaseOrder.groupBy.mockResolvedValue([]);
    db.vendorInvoice.findMany.mockResolvedValue([]);
    db.paymentRequest.findMany.mockResolvedValue([]);
    db.goodsReceipt.findMany.mockResolvedValue([]);
    db.billIdentity.findMany.mockResolvedValue([]);
    db.editAccessRequest.findMany.mockResolvedValue([]);
    db.user.findMany.mockResolvedValue([]);
    paymentSummary.mockResolvedValue({ outstanding: 1000 });
  });

  describe('accounts roles', () => {
    const po = {
      id: 'po1', poNumber: 'VGH-PO055', status: 'DELIVERED', grandTotal: 42000, notes: null,
      updatedAt: daysAgo(2), vendor: { name: 'Lakshmi' }, createdByUser: { name: 'Ravi' }, items: [], mpr: null,
    };
    const bill = (over: Record<string, unknown> = {}) => ({
      id: 'i1', invoiceCode: 'VGH-INV012', verificationStatus: 'VERIFIED', totalAmount: 84003, notes: null,
      updatedAt: daysAgo(1), vendor: { name: 'Lakshmi' }, createdByUser: { name: 'Ravi' },
      purchaseOrder: { poNumber: 'VGH-PO052', mpr: null }, paymentRequests: [], ...over,
    });
    const request = {
      id: 'pr1', invoiceId: null, paymentCode: 'VGH-PAY007', status: 'APPROVED', amount: 500, description: null, notes: null,
      createdAt: daysAgo(0), vendor: { name: 'Lakshmi' }, createdByUser: { name: 'Ravi' },
    };
    // The shared lists read the same tables first; answer only the role's own queries.
    const give = (data: { po?: unknown[]; bill?: unknown[]; request?: unknown[] }) => {
      db.purchaseOrder.findMany.mockImplementation(async (q: { where: Record<string, unknown> }) => (q.where.invoices ? data.po ?? [] : []));
      db.vendorInvoice.findMany.mockImplementation(async (q: { where: Record<string, unknown> }) => (q.where.paymentStatus ? data.bill ?? [] : []));
      db.paymentRequest.findMany.mockResolvedValue(data.request ?? []);
    };
    const accountant = () => getMyWork('p1', { id: 'acc', role: 'ACCOUNTANT' });
    const states = (i: { steps?: { state: string }[] }) => i.steps?.map((s) => s.state);

    it('starts a purchase at "add bill" once its goods are in stock', async () => {
      give({ po: [po] });
      const r = await accountant();
      expect(r.needsAction.map((i) => [i.action, i.number])).toEqual([['ADD_BILL', 'VGH-PO055']]);
      expect(states(r.needsAction[0])).toEqual(['current', 'todo', 'todo']);
      expect(db.purchaseOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          projectId: 'p1',
          goodsReceipts: { some: { deletedAt: null, status: 'POSTED' } },
          invoices: { none: { deletedAt: null, verificationStatus: { not: 'REJECTED' } } },
        }),
      }));
    });

    it('keeps the card while the bill waits for approval, without counting it as work to do', async () => {
      give({ bill: [bill({ verificationStatus: 'PENDING' })] });
      const r = await accountant();
      expect(r.needsAction).toEqual([]);
      expect(r.inProgress).toHaveLength(1);
      expect(r.inProgress[0].steps?.[1]).toEqual({ key: 'REQUEST_PAYMENT', state: 'waiting', wait: 'BILL_APPROVAL' });
    });

    it('moves the same card to "request payment" once the bill is approved', async () => {
      give({ bill: [bill()] });
      const r = await accountant();
      expect(r.needsAction.map((i) => [i.action, i.number])).toEqual([['REQUEST_PAYMENT', 'VGH-PO052']]);
      expect(states(r.needsAction[0])).toEqual(['done', 'current', 'todo']);
    });

    it('moves it to "pay" once the request is raised, as one card and not two', async () => {
      give({ bill: [bill({ paymentRequests: [{ id: 'pr1', status: 'APPROVED' }] })], request: [{ ...request, invoiceId: 'i1' }] });
      const r = await accountant();
      expect(r.needsAction).toHaveLength(1);
      expect(r.needsAction[0]).toMatchObject({ action: 'PAY', path: '/payments?id=pr1' });
      expect(states(r.needsAction[0])).toEqual(['done', 'done', 'current']);
    });

    it('drops the card once the bill is fully paid', async () => {
      give({ bill: [bill()] });
      paymentSummary.mockResolvedValue({ outstanding: 0 });
      const r = await accountant();
      expect([...r.needsAction, ...r.inProgress]).toEqual([]);
      expect(db.vendorInvoice.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ paymentStatus: { not: 'PAID' } }),
      }));
    });

    it('holds a bill that looks like a duplicate as waiting', async () => {
      give({ bill: [bill()] });
      db.billIdentity.findMany.mockResolvedValue([{ sourceId: 'i1' }]);
      const r = await accountant();
      expect(r.needsAction).toEqual([]);
      expect(r.inProgress[0].steps?.[1].wait).toBe('DUPLICATE_REVIEW');
    });

    it('shows a payment request with no bill (an advance or expense) as a pay-only card', async () => {
      give({ request: [request] });
      const r = await accountant();
      expect(r.needsAction.map((i) => [i.action, i.number])).toEqual([['PAY', 'VGH-PAY007']]);
      expect(r.needsAction[0].steps).toEqual([{ key: 'PAY', state: 'current' }]);
    });

    it('leaves out purchases and requests from before 15 Dec 2026', async () => {
      give({});
      await accountant();
      const since = { gte: new Date('2026-12-15T00:00:00+05:30') };
      const billSince = { OR: [{ poId: null, createdAt: since }, { purchaseOrder: { createdAt: since } }] };
      expect(db.purchaseOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ createdAt: since, invoices: expect.anything() }),
      }));
      expect(db.vendorInvoice.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ paymentStatus: { not: 'PAID' }, ...billSince }),
      }));
      expect(db.paymentRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { poId: { not: null }, purchaseOrder: { createdAt: since } },
            { poId: null, invoiceId: { not: null }, invoice: billSince },
            { poId: null, invoiceId: null, createdAt: since },
          ],
        }),
      }));
    });

    it('puts the newest work first', async () => {
      give({ request: [
        { ...request, id: 'old', paymentCode: 'VGH-PAY001', createdAt: daysAgo(2) },
        { ...request, id: 'new', paymentCode: 'VGH-PAY002', createdAt: daysAgo(0) },
      ] });
      const r = await accountant();
      expect(r.needsAction.map((i) => i.number)).toEqual(['VGH-PAY002', 'VGH-PAY001']);
    });

    it('gives the Accounts Head the bills held for duplicate review, and no payments', async () => {
      give({ po: [po], bill: [bill()], request: [request] });
      db.billIdentity.findMany.mockResolvedValue([
        { id: 'b1', reference: 'VGH-INV018', vendorName: 'Lakshmi', amount: 9000, billNumber: '77', reason: 'Same number', status: 'REVIEW', updatedAt: daysAgo(1) },
      ]);
      const r = await getMyWork('p1', { id: 'ah', role: 'ACCOUNTS_HEAD' });
      expect(r.needsAction.map((i) => [i.action, i.number, i.path])).toEqual([['REVIEW_BILL', 'VGH-INV018', '/duplicate-bills']]);
      expect(r.inProgress).toEqual([]);
    });

    it.each(['ADMIN', 'PROJECT_HEAD', 'SUPERVISOR', 'SITE_SUPERVISOR'])('adds none of these for %s', async (role) => {
      give({ po: [po], bill: [bill()], request: [request] });
      const r = await getMyWork('p1', { id: 'x', role });
      expect(r.needsAction.some((i) => ['ADD_BILL', 'REQUEST_PAYMENT', 'PAY', 'REVIEW_BILL'].includes(i.action))).toBe(false);
    });
  });

  const mpr = (over: Record<string, unknown>) => ({
    id: 'm1',
    mprNumber: 'VGH-MPR001',
    status: 'SUBMITTED',
    createdBy: 'creator',
    description: 'Pipes for block B',
    department: null,
    priority: 'Urgent',
    requiredBy: null,
    estimatedTotal: 5000,
    updatedAt: daysAgo(1),
    vendor: { name: 'Lakshmi' },
    createdByUser: { name: 'Ravi' },
    items: [{ materialName: 'Pipe', quantity: 10, unit: 'm' }],
    approvalWorkflow: {
      approvalPolicy: null,
      createdAt: daysAgo(1),
      steps: [{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING', decidedAt: null }],
    },
    ...over,
  });

  it('puts a request the viewer can approve in "needs action", with its reason', async () => {
    db.materialPurchaseRequest.findMany.mockResolvedValue([mpr({})]);
    const r = await getMyWork('p1', { id: 'head', role: 'PROJECT_HEAD' });
    expect(r.needsAction).toHaveLength(1);
    expect(r.needsAction[0]).toMatchObject({ kind: 'MPR', action: 'APPROVE', why: 'Pipes for block B', summary: 'Pipe × 10 m' });
    expect(r.needsAction[0].flags.map((f) => f.code)).toContain('URGENT');
    expect(r.waiting).toHaveLength(0);
  });

  it('shows the creator the same request as "waiting" and not as something to approve', async () => {
    db.materialPurchaseRequest.findMany.mockResolvedValue([mpr({})]);
    const r = await getMyWork('p1', { id: 'creator', role: 'SITE_SUPERVISOR' });
    expect(r.needsAction).toHaveLength(0);
    expect(r.waiting).toHaveLength(1);
    expect(r.waiting[0].waitingOn).toEqual(['PROJECT_HEAD']);
  });

  it('ignores other people\'s requests that the viewer can neither approve nor started', async () => {
    db.materialPurchaseRequest.findMany.mockResolvedValue([mpr({})]);
    const r = await getMyWork('p1', { id: 'other', role: 'ACCOUNTANT' });
    expect(r.needsAction).toHaveLength(0);
    expect(r.waiting).toHaveLength(0);
  });

  it('lists the viewer\'s drafts and sent-back records', async () => {
    db.materialPurchaseRequest.findMany.mockResolvedValue([
      mpr({ id: 'd', status: 'DRAFT', approvalWorkflow: null }),
      mpr({ id: 'r', status: 'REJECTED' }),
    ]);
    const r = await getMyWork('p1', { id: 'creator', role: 'SITE_SUPERVISOR' });
    expect(r.drafts.map((i) => i.id)).toEqual(['d']);
    expect(r.sentBack.map((i) => i.id)).toEqual(['r']);
    expect(r.drafts[0].action).toBe('SUBMIT');
    expect(r.sentBack[0].action).toBe('FIX');
  });

  it('only lets finalizer roles act on a waiting quotation', async () => {
    db.quotation.findMany.mockResolvedValue([
      {
        id: 'q1',
        quotationNumber: 'VGH-Q001',
        status: 'SUBMITTED',
        createdBy: 'creator',
        grandTotal: 1200,
        notes: null,
        createdAt: daysAgo(1),
        vendor: { name: 'Lakshmi' },
        createdByUser: { name: 'Ravi' },
        items: [],
        mpr: { mprNumber: 'VGH-MPR001', description: 'Pipes', estimatedTotal: 1000 },
      },
    ]);
    const head = await getMyWork('p1', { id: 'head', role: 'PROJECT_HEAD' });
    expect(head.needsAction[0]).toMatchObject({ kind: 'QUOTATION', action: 'FINALIZE', why: 'Pipes' });
    expect(head.needsAction[0].flags.find((f) => f.code === 'OVER_ESTIMATE')?.value).toBe(20);
    const acct = await getMyWork('p1', { id: 'acct', role: 'ACCOUNTANT' });
    expect(acct.needsAction).toHaveLength(0);
  });

  it('reminds the store supervisor to receive paid POs and to inspect / post goods receipts', async () => {
    const po = (over: Record<string, unknown>) => ({
      id: 'po1', poNumber: 'VGH-PO010', status: 'APPROVED', paymentType: 'FULL_PAYMENT', grandTotal: 25000, notes: null,
      createdBy: 'x', updatedAt: daysAgo(4), vendor: { id: 'v', name: 'Lakshmi Steels' }, createdByUser: { name: 'Ravi' },
      items: [{ materialName: 'TMT 12mm', quantity: 10, unit: 'nos' }], mpr: { description: 'Columns block B' }, goodsReceipts: [], ...over,
    });
    // first findMany = POs awaiting approval (none), second = POs to receive
    db.purchaseOrder.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([po({}), po({ id: 'po2', goodsReceipts: [{ id: 'g' }] })]);
    db.goodsReceipt.findMany.mockResolvedValue([
      { id: 'g1', receiptNumber: 'VGH-GRN004', status: 'PENDING_INSPECTION', createdAt: daysAgo(1), updatedAt: daysAgo(1), inspectedAt: null,
        createdByUser: { name: 'Store' }, items: [{ materialName: 'Cement', deliveredQty: 50, unit: 'bags' }], purchaseOrder: { poNumber: 'VGH-PO009', vendor: { name: 'ABC' } } },
    ]);

    const r = await getMyWork('p1', { id: 'store', role: 'SUPERVISOR' });

    const receive = r.needsAction.find((i) => i.action === 'RECEIVE')!;
    expect(receive).toMatchObject({ kind: 'PO', id: 'po1', path: '/goods-receipts?po=po1', summary: 'TMT 12mm × 10 nos' });
    expect(receive.flags.map((f) => f.code)).toEqual(['PAID_IN_ADVANCE', 'WAITING_LONG']);
    expect(r.needsAction.some((i) => i.id === 'po2')).toBe(false); // its open receipt is the task instead
    expect(r.needsAction.find((i) => i.kind === 'GRN')).toMatchObject({ action: 'INSPECT', number: 'VGH-GRN004', why: 'VGH-PO009' });

    db.purchaseOrder.findMany.mockReset().mockResolvedValue([]);
    const head = await getMyWork('p1', { id: 'head', role: 'PROJECT_HEAD' });
    expect(head.needsAction.some((i) => i.action === 'RECEIVE' || i.kind === 'GRN')).toBe(false);
  });
});

describe('getMyWork: edit access requests', () => {
  const request = { id: 'r1', entityType: 'MATERIAL_PURCHASE_REQUEST', entityId: 'm1', entityNumber: 'VGH-MPR169', requestedById: 'sup', reason: 'Wrong quantity of sand', status: 'PENDING', createdAt: new Date('2026-12-18T05:00:00Z') };
  beforeEach(() => {
    vi.clearAllMocks();
    for (const m of [db.materialPurchaseRequest, db.quotation, db.purchaseOrder, db.vendorInvoice, db.paymentRequest, db.goodsReceipt, db.billIdentity]) m.findMany.mockResolvedValue([]);
    db.purchaseOrder.groupBy.mockResolvedValue([]);
    db.user.findMany.mockResolvedValue([{ id: 'sup', name: 'Avinash' }]);
    db.editAccessRequest.findMany.mockResolvedValue([request]);
  });

  it("puts a Supervisor's request in an admin's needs-action list, with the reason and who asked", async () => {
    const work = await getMyWork('p1', { id: 'adm', role: 'ADMIN' });
    const item = work.needsAction.find((i) => i.kind === 'EDIT_ACCESS');
    expect(item).toMatchObject({ id: 'r1', number: 'VGH-MPR169', action: 'APPROVE', why: 'Wrong quantity of sand', requestedBy: 'Avinash' });
  });
  it('shows the Supervisor their own request as waiting, only their own', async () => {
    const work = await getMyWork('p1', { id: 'sup', role: 'SUPERVISOR' });
    expect(work.needsAction.some((i) => i.kind === 'EDIT_ACCESS')).toBe(false);
    expect(work.waiting.find((i) => i.kind === 'EDIT_ACCESS')).toMatchObject({ id: 'r1', action: 'WAIT' });
    expect(db.editAccessRequest.findMany.mock.calls[0][0].where).toMatchObject({ requestedById: 'sup' });
  });
  it('still opens if the edit-access lookup fails', async () => {
    db.editAccessRequest.findMany.mockRejectedValue(new Error('table missing'));
    await expect(getMyWork('p1', { id: 'adm', role: 'ADMIN' })).resolves.toBeDefined();
  });
});
