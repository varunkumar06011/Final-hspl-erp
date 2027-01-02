/* eslint-disable @typescript-eslint/no-explicit-any */
/** A material gate pass opens its own goods receipt; posting refuses as before. Database faked. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { db, state } = vi.hoisted(() => {
  const state = { gatePass: null as any, po: null as any, existing: null as any, receipts: [] as any[], created: [] as any[], receipt: null as any, checklist: null as any };
  const db: any = {
    gatePass: { findFirst: vi.fn(async () => state.gatePass) },
    goodsReceipt: {
      findFirst: vi.fn(async () => state.existing),
      findMany: vi.fn(async () => state.receipts),
      create: vi.fn(async ({ data }: any) => {
        state.created.push(data);
        return { id: 'r1', ...data };
      }),
    },
    purchaseOrder: { findFirst: vi.fn(async () => state.po) },
  };
  return { db, state };
});

vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/middleware/auth', () => ({ authMiddleware: vi.fn(), requireProjectId: vi.fn(() => 'p1') }));
vi.mock('../src/middleware/rbac', () => ({ rbacMiddleware: () => vi.fn() }));
vi.mock('../src/middleware/validate', () => ({ validateMiddleware: () => vi.fn() }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock('../src/services/sequence.service', () => ({ generateProjectSequenceNumber: vi.fn(async () => 'VGH-GRN001') }));
vi.mock('../src/services/push.service', () => ({ notifyAllHeads: vi.fn(async () => undefined) }));
vi.mock('../src/services/part-po.service', () => ({ EXCLUDE_PART_POS: {} }));
vi.mock('../src/services/inventory-match.service', () => ({
  findInventoryItemForMaterial: vi.fn(),
  materialCodeForName: vi.fn(),
  suggestItemType: vi.fn(async () => 'CONSUMABLE'),
}));
vi.mock('../src/services/po-accrual.service', () => ({ hasPoAccrual: vi.fn() }));
vi.mock('../src/services/inventory-valuation.service', () => ({ applyInbound: vi.fn() }));
vi.mock('../src/services/inventory-checklist.service', () => ({ goodsReceiptChecklist: vi.fn(async () => state.checklist) }));
vi.mock('../src/routes/asset.routes', () => ({ generateAssetId: vi.fn() }));
vi.mock('../src/routes/ledger.routes', () => ({ ensureVendorLedger: vi.fn(), findLedgerByName: vi.fn() }));
vi.mock('../src/routes/voucher.routes', () => ({ postVoucher: vi.fn(), generateVoucherNumber: vi.fn() }));

import { createReceiptFromGatePass, postGoodsReceipt, ReceiptPostError } from '../src/routes/goods-receipt.routes';

const user = { id: 'u1' };
const gatePass = (over: Record<string, unknown> = {}) => ({
  id: 'g1', passNumber: 'VGH-GP001', poId: 'po1', status: 'APPROVED', photoProofPath: 'gate-passes/x.jpg', createdAt: new Date('2099-01-01'),
  items: [{ materialName: 'Cement', itemId: null, specification: null, quantity: 100, unit: 'bags' }], ...over,
});
const po = (over: Record<string, unknown> = {}) => ({
  id: 'po1', poNumber: 'VGH-PO055', status: 'APPROVED', isContract: false, parentPoId: null,
  items: [{ id: 'pi1', materialName: 'Cement', itemId: null, specification: null, quantity: 100, unit: 'bags' }], ...over,
});

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.AUTO_RECEIPT;
  delete process.env.AUTO_RECEIPT;
  Object.assign(state, { gatePass: gatePass(), po: po(), existing: null, receipts: [], created: [], receipt: null, checklist: null });
  vi.clearAllMocks();
});
afterEach(() => {
  if (saved === undefined) delete process.env.AUTO_RECEIPT;
  else process.env.AUTO_RECEIPT = saved;
});

describe('receipt opened from a gate pass', () => {
  it('uses the gate pass quantities, with the PO line, unit and a suggested type', async () => {
    const r = await createReceiptFromGatePass('g1', 'p1', user);
    expect(r).not.toBeNull();
    expect(state.created).toHaveLength(1);
    expect(state.created[0]).toMatchObject({
      projectId: 'p1', poId: 'po1', gatePassId: 'g1', receiptNumber: 'VGH-GRN001', status: 'PENDING_INSPECTION', createdBy: 'u1',
    });
    expect(state.created[0].items.create).toEqual([
      expect.objectContaining({ poItemId: 'pi1', materialName: 'Cement', deliveredQty: 100, unit: 'bags', itemType: 'CONSUMABLE' }),
    ]);
  });

  it('can be started from a later date with AUTO_RECEIPT_FROM', async () => {
    process.env.AUTO_RECEIPT_FROM = '2999-01-01T00:00:00Z';
    try {
      expect(await createReceiptFromGatePass('g1', 'p1', user)).toBeNull();
    } finally {
      delete process.env.AUTO_RECEIPT_FROM;
    }
  });

  it('does nothing when switched off', async () => {
    process.env.AUTO_RECEIPT = 'false';
    expect(await createReceiptFromGatePass('g1', 'p1', user)).toBeNull();
    expect(state.created).toEqual([]);
  });

  it.each([
    ['a gate pass with no photo', () => { state.gatePass = gatePass({ photoProofPath: null }); }],
    ['a gate pass made before automatic receipts started', () => { state.gatePass = gatePass({ createdAt: new Date('2020-01-01') }); }],
    ['a gate pass with no PO', () => { state.gatePass = null; }],
    ['a gate pass that already has a receipt', () => { state.existing = { id: 'old' }; }],
    ['a PO that is not approved', () => { state.po = po({ status: 'PENDING_APPROVAL' }); }],
    ['a line that is not on the PO', () => { state.gatePass = gatePass({ items: [{ materialName: 'Steel', quantity: 5, unit: 'kg' }] }); }],
    ['more than is still to receive', () => { state.receipts = [{ status: 'POSTED', items: [{ poItemId: 'pi1', materialName: 'Cement', acceptedQty: 30, deliveredQty: 30 }] }]; }],
    ['a receipt already waiting for the same goods', () => { state.receipts = [{ status: 'PENDING_INSPECTION', items: [{ poItemId: 'pi1', materialName: 'Cement', acceptedQty: 0, deliveredQty: 100 }] }]; }],
  ])('leaves it to be made by hand for %s', async (_name, setup) => {
    setup();
    expect(await createReceiptFromGatePass('g1', 'p1', user)).toBeNull();
    expect(state.created).toEqual([]);
  });

  it('allows the rest of a part-delivered order', async () => {
    state.receipts = [{ status: 'POSTED', items: [{ poItemId: 'pi1', materialName: 'Cement', acceptedQty: 60, deliveredQty: 60 }] }];
    state.gatePass = gatePass({ items: [{ materialName: 'Cement', quantity: 40, unit: 'bags' }] });
    expect(await createReceiptFromGatePass('g1', 'p1', user)).not.toBeNull();
    expect(state.created[0].items.create[0].deliveredQty).toBe(40);
  });

  it('never throws, so a gate pass is saved even if the receipt cannot be', async () => {
    db.gatePass.findFirst.mockRejectedValueOnce(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(createReceiptFromGatePass('g1', 'p1', user)).resolves.toBeNull();
    spy.mockRestore();
  });
});

describe('posting a receipt', () => {
  const post = () => postGoodsReceipt('r1', 'p1', { id: 'u1', name: 'Ravi' });

  it('refuses a receipt that does not exist', async () => {
    db.goodsReceipt.findFirst.mockResolvedValueOnce(null);
    await expect(post()).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a receipt that has not been inspected', async () => {
    db.goodsReceipt.findFirst.mockResolvedValueOnce({ id: 'r1', status: 'PENDING_INSPECTION', items: [] });
    const err = await post().catch((e) => e);
    expect(err).toBeInstanceOf(ReceiptPostError);
    expect(err.status).toBe(400);
  });

  it('refuses while the final checklist is incomplete', async () => {
    db.goodsReceipt.findFirst.mockResolvedValueOnce({ id: 'r1', status: 'READY_TO_POST', items: [] });
    state.checklist = { complete: false };
    const err = await post().catch((e) => e);
    expect(err.status).toBe(409);
    expect(err.body).toMatchObject({ code: 'CHECKLIST_INCOMPLETE' });
  });
});
