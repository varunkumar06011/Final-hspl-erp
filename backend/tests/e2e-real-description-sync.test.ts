/**
 * Description sync across modules, over the real API and a real database.
 * Writes data, so it runs only when DESC_E2E_DB names a THROWAWAY database (schema already applied):
 *   DESC_E2E_DB=postgresql://... npx vitest run tests/e2e-real-description-sync.test.ts
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import supertest from 'supertest';
import app from '../src/app';
import { prisma } from '../src/config/prisma';
import { resolveCatalogLines } from '../src/services/catalog.service';

// Before the imports above run: point Prisma at the throwaway database and allow dev-token logins.
const run = vi.hoisted(() => {
  const url = process.env.DESC_E2E_DB;
  if (url) Object.assign(process.env, { DATABASE_URL: url, DIRECT_URL: url, NODE_ENV: 'development' });
  return !!url;
});
const tag = Date.now().toString(36).toUpperCase();
const OLD = `Hospital Bed ${tag}`;
const NEW = `Adjustable Electric Hospital Bed ${tag}`;

const ids = {} as Record<string, string>;
let admin = '';
let accountant = '';
const get = async (url: string) => {
  const res = await supertest(app).get(`/api${url}`).set('Authorization', admin);
  expect(res.status, `${url}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
  return res.body;
};
const patch = (url: string, body: object, auth = admin) => supertest(app).patch(`/api${url}`).set('Authorization', auth).send(body);
const row = (body: any, id: string) => (body.data ?? body.items ?? body).find((r: any) => r.id === id);

describe.skipIf(!run)('description sync across modules (real database)', () => {
  beforeAll(async () => {
    const project = await prisma.project.create({ data: { code: `T${tag}`, name: 'Test', totalBudget: 1000000, startDate: new Date() } });
    const user = async (role: string, n: number) =>
      prisma.user.create({ data: { firebaseUid: `${tag}${n}`, phone: `+91${tag}${n}`, name: role, role, projectId: project.id, termsAcceptedAt: new Date() } });
    const a = await user('ADMIN', 1);
    admin = `Bearer dev-token:${a.id}`;
    accountant = `Bearer dev-token:${(await user('ACCOUNTANT', 2)).id}`;
    const p = project.id;
    const vendor = await prisma.vendor.create({ data: { vendorCode: `V${tag}`, projectId: p, name: 'Acme', createdBy: a.id } });

    const [line] = await resolveCatalogLines([{ materialName: OLD, specification: '5 ft', unit: 'nos' }]);
    const [other] = await resolveCatalogLines([{ materialName: `Ward Trolley ${tag}`, unit: 'nos' }]);
    ids.item = line.itemId;
    const l = { materialName: line.materialName, itemId: line.itemId, specification: line.specification, unit: 'nos' };
    const o = { materialName: other.materialName, itemId: other.itemId, unit: 'nos' };
    const money = { quantity: 2, unitPrice: 100, amount: 200 };

    const mpr = await prisma.materialPurchaseRequest.create({
      data: { projectId: p, mprNumber: `M${tag}`, createdBy: a.id, status: 'APPROVED', vendorId: vendor.id, description: 'Beds for ward 2', items: { create: [{ ...l, quantity: 2 }, { ...o, quantity: 1 }] } },
    });
    const quote = await prisma.quotation.create({
      data: { projectId: p, vendorId: vendor.id, quotationNumber: `Q${tag}`, createdBy: a.id, mprId: mpr.id, status: 'APPROVED', finalizedAt: new Date(), notes: 'Beds for ward 2', items: { create: [{ ...l, ...money }] } },
    });
    const approved = await prisma.purchaseOrder.create({
      data: { projectId: p, vendorId: vendor.id, poNumber: `PO-A${tag}`, createdBy: a.id, quotationId: quote.id, mprId: mpr.id, status: 'APPROVED', notes: 'Beds for ward 2', items: { create: [{ ...l, ...money }] } },
      include: { items: true },
    });
    const pending = await prisma.purchaseOrder.create({
      data: { projectId: p, vendorId: vendor.id, poNumber: `PO-P${tag}`, createdBy: a.id, status: 'PENDING_APPROVAL', notes: 'Unrelated purchase', items: { create: [{ ...l, ...money }, { ...o, ...money }] } },
    });
    const gatePass = await prisma.gatePass.create({
      data: { projectId: p, passNumber: `G${tag}`, createdBy: a.id, poId: approved.id, status: 'APPROVED', remarks: 'Left at gate 2', items: { create: [{ ...l, quantity: 2 }] } },
    });
    const posted = await prisma.goodsReceipt.create({
      data: { projectId: p, poId: approved.id, gatePassId: gatePass.id, receiptNumber: `GR-P${tag}`, createdBy: a.id, status: 'POSTED', items: { create: [{ ...l, poItemId: approved.items[0].id, deliveredQty: 1, acceptedQty: 1 }] } },
    });
    const open = await prisma.goodsReceipt.create({
      data: { projectId: p, poId: approved.id, receiptNumber: `GR-O${tag}`, createdBy: a.id, status: 'PENDING_INSPECTION', items: { create: [{ ...l, poItemId: approved.items[0].id, deliveredQty: 1 }] } },
    });
    const stock = await prisma.inventoryItem.create({ data: { projectId: p, name: `${OLD} - 5 ft`, unit: 'nos', catalogItemId: line.itemId, specification: '5 ft', itemType: 'ASSET' } });
    const entry = await prisma.stockEntry.create({
      data: { projectId: p, entryNumber: `S${tag}`, sourceType: 'OPENING_STOCK', createdBy: a.id, notes: 'Counted by hand', items: { create: [{ ...l, quantity: 1 }] } },
    });
    const asset = await prisma.asset.create({ data: { projectId: p, inventoryItemId: stock.id, assetId: `AST${tag}`, notes: 'Scratch on leg' } });
    const invoice = await prisma.vendorInvoice.create({
      data: { projectId: p, vendorId: vendor.id, poId: approved.id, invoiceCode: `IC${tag}`, invoiceNumber: '1', amount: 200, totalAmount: 200, createdBy: a.id, notes: 'Original bill' },
    });
    Object.assign(ids, { project: p, mpr: mpr.id, quote: quote.id, approved: approved.id, pending: pending.id, gatePass: gatePass.id, posted: posted.id, open: open.id, stock: stock.id, entry: entry.id, asset: asset.id, invoice: invoice.id });
  }, 60000);

  const bed = (record: any) => {
    const hit = record.items?.find((i: any) => i.itemId === ids.item);
    expect(hit, JSON.stringify(record).slice(0, 600)).toBeDefined();
    return hit;
  };

  it('a user without catalog rights cannot rename', async () => {
    const res = await patch(`/catalog/items/${ids.item}`, { name: NEW }, accountant);
    expect(res.status).toBe(403);
  });

  it('rename saved from a related module reaches every open record and persists', async () => {
    const res = await patch(`/catalog/items/${ids.item}`, { name: NEW });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.name).toBe(NEW);

    expect(bed(await get(`/material-purchase-requests/${ids.mpr}`)).materialName).toBe(NEW);
    expect(bed(await get(`/purchase-orders/${ids.pending}`)).materialName).toBe(NEW);
    expect(bed(await get(`/gate-passes/${ids.gatePass}`)).materialName).toBe(NEW);
    expect(bed(await get(`/goods-receipts/${ids.open}`)).materialName).toBe(NEW);
    expect(bed(await get(`/stock-entries/${ids.entry}`)).materialName).toBe(NEW);
    expect(row(await get('/inventory/items?pageSize=100'), ids.stock).name).toBe(`${NEW} - 5 ft`);
    expect((await get(`/assets/${ids.asset}`)).inventoryItem.name).toBe(`${NEW} - 5 ft`);
    expect(row(await get('/catalog/items'), ids.item).name).toBe(NEW);
  });

  it('finalized documents keep their approved wording; the database still matches by the new name', async () => {
    expect(bed(await get(`/purchase-orders/${ids.approved}`)).materialName).toBe(OLD);
    expect(bed(await get(`/quotations/${ids.quote}`)).materialName).toBe(OLD);
    expect(bed(await get(`/goods-receipts/${ids.posted}`)).materialName).toBe(OLD);
    const stored = await prisma.pOItem.findFirst({ where: { poId: ids.approved } });
    expect(stored).toMatchObject({ materialName: NEW, recordedName: OLD, recordedSpecification: '5 ft' });
    // quantities still match across the renamed lines (gate pass screen, delivery trail)
    const available = await get('/gate-passes/approved-pos');
    expect(row(available, ids.approved).items[0]).toMatchObject({ materialName: NEW, orderedQuantity: 2, receivedQuantity: 1 });
    const trail = await get(`/purchase-orders/${ids.approved}/delivery-trail`);
    expect(trail.itemSummary[0]).toMatchObject({ materialName: OLD, acceptedQuantity: 1 });
  });

  it('PDFs are produced for finalized documents', async () => {
    for (const url of [`/purchase-orders/${ids.approved}/pdf`, `/quotations/${ids.quote}/pdf`]) {
      expect((await supertest(app).get(`/api${url}`).set('Authorization', admin)).status, url).toBe(200);
    }
  });

  it('other items, remarks and notes are untouched, and the change is audited', async () => {
    expect((await get(`/material-purchase-requests/${ids.mpr}`)).items.some((i: any) => i.materialName === `Ward Trolley ${tag}`)).toBe(true);
    expect((await get(`/gate-passes/${ids.gatePass}`)).remarks).toBe('Left at gate 2');
    expect((await get(`/assets/${ids.asset}`)).notes).toBe('Scratch on leg');
    expect((await prisma.vendorInvoice.findUnique({ where: { id: ids.invoice } }))!.notes).toBe('Original bill');
    expect((await prisma.stockEntry.findUnique({ where: { id: ids.entry } }))!.notes).toBe('Counted by hand');
    const audit = await prisma.auditLog.findFirst({ where: { entityType: 'CATALOG_ITEM', entityId: ids.item, action: 'UPDATE' } });
    expect(JSON.stringify(audit)).toContain(OLD);
  });

  it('a second rename keeps the first approved wording', async () => {
    expect((await patch(`/catalog/items/${ids.item}`, { name: `${NEW} Mk2` })).status).toBe(200);
    expect(bed(await get(`/purchase-orders/${ids.approved}`)).materialName).toBe(OLD);
    expect(bed(await get(`/purchase-orders/${ids.pending}`)).materialName).toBe(`${NEW} Mk2`);
  });

  it('renaming the specification follows the same rules, and the old one is not re-added', async () => {
    const spec = await prisma.catalogItemSpec.findFirst({ where: { itemId: ids.item, value: '5 ft' } });
    expect((await patch(`/catalog/specs/${spec!.id}`, { value: '6 ft' })).status).toBe(200);
    expect(bed(await get(`/purchase-orders/${ids.pending}`)).specification).toBe('6 ft');
    expect(bed(await get(`/purchase-orders/${ids.approved}`)).specification).toBe('5 ft');
    expect(row(await get('/inventory/items?pageSize=100'), ids.stock).name).toBe(`${NEW} Mk2 - 6 ft`);
    // an entry copied from the finalized document lands on the renamed specification
    const [copied] = await resolveCatalogLines([{ materialName: OLD, specification: '5 ft', itemId: ids.item }]);
    expect(copied).toMatchObject({ materialName: `${NEW} Mk2`, specification: '6 ft' });
    expect(await prisma.catalogItemSpec.count({ where: { itemId: ids.item } })).toBe(1);
  });

  it('renaming from Inventory reaches the other modules too', async () => {
    const [chair] = await resolveCatalogLines([{ materialName: `Chair ${tag}`, unit: 'nos' }]);
    const stock = await prisma.inventoryItem.create({ data: { projectId: ids.project, name: `Chair ${tag}`, unit: 'nos', catalogItemId: chair.itemId } });
    await prisma.pOItem.create({ data: { poId: ids.pending, materialName: chair.materialName, itemId: chair.itemId, quantity: 1, unitPrice: 1, amount: 1 } });
    const res = await patch(`/inventory/items/${stock.id}`, { name: `Visitor Chair ${tag}` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const po = await get(`/purchase-orders/${ids.pending}`);
    expect(po.items.find((i: any) => i.itemId === chair.itemId).materialName).toBe(`Visitor Chair ${tag}`);
  });

  const wholePurchase = async (text: string) => {
    expect((await get(`/material-purchase-requests/${ids.mpr}`)).description).toBe(text);
    expect((await get(`/quotations/${ids.quote}`)).notes).toBe(text);
    expect((await get(`/purchase-orders/${ids.approved}`)).notes).toBe(text);
    expect((await get(`/purchase-orders/${ids.pending}`)).notes).toBe('Unrelated purchase');
  };

  it.each([
    ['quotation', () => patch(`/quotations/${ids.quote}`, { notes: 'Edited on the quotation' }), 'Edited on the quotation'],
    ['purchase order', () => patch(`/purchase-orders/${ids.approved}`, { notes: 'Edited on the PO' }), 'Edited on the PO'],
  ])('the purchase description edited from the %s shows on the whole purchase', async (_from, edit, text) => {
    const res = await edit();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await wholePurchase(text);
  });

  it('the request can be edited until a PO is raised from it (existing rule), and its quotation follows', async () => {
    const put = (id: string) => supertest(app).put(`/api/material-purchase-requests/${id}`).set('Authorization', admin).send({ description: 'Edited on the request' });
    expect((await put(ids.mpr)).status).toBe(400);
    const before = await prisma.quotation.findUniqueOrThrow({ where: { id: ids.quote } });
    const mpr = await prisma.materialPurchaseRequest.create({ data: { projectId: ids.project, mprNumber: `M2${tag}`, createdBy: before.createdBy, status: 'DRAFT', description: 'First text' } });
    const quote = await prisma.quotation.create({ data: { projectId: ids.project, vendorId: before.vendorId, quotationNumber: `Q2${tag}`, createdBy: before.createdBy, mprId: mpr.id, notes: 'First text' } });
    const res = await put(mpr.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await get(`/quotations/${quote.id}`)).notes).toBe('Edited on the request');
    expect((await get(`/quotations/${ids.quote}`)).notes).toBe('Edited on the PO');
  });

  it('finalized lines keep their wording on vendor history and asset traceability too', async () => {
    const quotation = await get(`/quotations/${ids.quote}`);
    const history = await get(`/vendors/${quotation.vendorId ?? quotation.vendor.id}/history`);
    const text = JSON.stringify(history);
    expect(text).toContain(OLD);
    expect(text).not.toContain('"recordedName":"'); // applied, not passed through
  });

  it('goods can be received against an approved PO after a rename', async () => {
    // Free the unit held by the open receipt, so one is left to receive.
    await prisma.goodsReceipt.update({ where: { id: ids.open }, data: { status: 'REJECTED' } });
    // The page's list of receivable POs: its fixed path must not be taken for a receipt id.
    const listed = row(await get('/goods-receipts/available-pos'), ids.approved);
    expect(listed.items[0]).toMatchObject({ materialName: `${NEW} Mk2`, specification: '6 ft', remainingQuantity: 1 });

    const gatePass = await prisma.gatePass.create({
      data: {
        projectId: ids.project, passNumber: `G2${tag}`, createdBy: (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: ids.approved } })).createdBy,
        poId: ids.approved, status: 'APPROVED', photoProofPath: 'test.jpg',
        items: { create: [{ materialName: `${NEW} Mk2`, itemId: ids.item, specification: '6 ft', quantity: 1 }] },
      },
    });
    // Named as the approved PO still shows it, with no PO line id.
    const res = await supertest(app).post('/api/goods-receipts').set('Authorization', admin)
      .send({ poId: ids.approved, gatePassId: gatePass.id, items: [{ materialName: OLD, specification: '5 ft', deliveredQty: 1 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(bed(res.body)).toMatchObject({ materialName: `${NEW} Mk2`, specification: '6 ft' });
  });
});
