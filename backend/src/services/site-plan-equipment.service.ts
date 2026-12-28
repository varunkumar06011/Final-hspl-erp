/**
 * Equipment (the long-lead items of the plan): several vendors per item with name, phone and the quote's details, one of
 * them finalized, and the finalization shown for every item. Heads and admins keep it; everyone who sees the plan reads it.
 * Files and comments hang off the generic attachments / comments tables (entityType SITE_PLAN_EQUIPMENT for the item,
 * SITE_PLAN_QUOTE for one vendor's quote).
 */
import { Prisma } from '@prisma/client';
import { isPlanHead } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { SitePlanError, logEvent, requirePlan } from './site-plan.service';
import { listOffice } from './site-plan-extras.service';

const fail = (status: number, message: string, code?: string): never => {
  throw new SitePlanError(status, message, code);
};

export interface Actor {
  id: string;
  role: string;
  extraPermissions?: string[];
}
const mustEdit = (actor: Actor): void => {
  if (!isPlanHead(actor.role, actor.extraPermissions)) fail(403, 'Only a head or an admin can change equipment vendors.', 'FORBIDDEN');
};

export interface QuoteInput {
  vendorName?: string;
  phone?: string | null;
  contactPerson?: string | null;
  email?: string | null;
  price?: number | null;
  leadWeeks?: number | null;
  notes?: string | null;
}

const clean = (v: string | null | undefined, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** Validates and cleans a quote. Throws a short message; returns only the fields that were given. */
export function cleanQuote(input: QuoteInput, creating: boolean): Prisma.SitePlanVendorQuoteUncheckedUpdateInput {
  const out: Prisma.SitePlanVendorQuoteUncheckedUpdateInput = {};
  if (input.vendorName !== undefined || creating) {
    const name = clean(input.vendorName ?? '', 120);
    if (!name || name.length < 2) fail(400, "Type the vendor's name.", 'NAME_REQUIRED');
    out.vendorName = name as string;
  }
  if (input.phone !== undefined) {
    const phone = clean(input.phone, 30);
    if (phone && !/^[+()\d][\d\s()+-]{5,}$/.test(phone)) fail(400, 'The phone number is not valid.', 'BAD_PHONE');
    out.phone = phone;
  }
  if (input.contactPerson !== undefined) out.contactPerson = clean(input.contactPerson, 80);
  if (input.email !== undefined) {
    const email = clean(input.email, 120);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'The email is not valid.', 'BAD_EMAIL');
    out.email = email;
  }
  if (input.price !== undefined) {
    if (input.price !== null && (!Number.isFinite(input.price) || input.price < 0 || input.price > 1e11)) fail(400, 'The price is not valid.', 'BAD_PRICE');
    out.price = input.price;
  }
  if (input.leadWeeks !== undefined) {
    if (input.leadWeeks !== null && (!Number.isInteger(input.leadWeeks) || input.leadWeeks < 0 || input.leadWeeks > 520)) fail(400, 'Lead weeks is not valid.', 'BAD_LEAD');
    out.leadWeeks = input.leadWeeks;
  }
  if (input.notes !== undefined) out.notes = clean(input.notes, 500);
  return out;
}

async function equipmentItem(projectId: string, officeItemId: string) {
  const row = await prisma.sitePlanOfficeItem.findFirst({ where: { id: officeItemId, projectId, kind: 'LONG_LEAD' } });
  return row ?? fail(404, 'That equipment item was not found.', 'NOT_FOUND');
}

export interface QuoteDto {
  id: string;
  vendorName: string;
  phone: string | null;
  contactPerson: string | null;
  email: string | null;
  price: number | null;
  leadWeeks: number | null;
  notes: string | null;
  finalized: boolean;
  finalizedAt: Date | null;
  finalizedByName: string | null;
  createdAt: Date;
}

/** Every equipment item with its vendors, which one is finalized, and the totals. */
export async function listEquipment(projectId: string, now: Date = new Date()) {
  const items = (await listOffice(projectId, now)).filter((o) => o.kind === 'LONG_LEAD');
  const quotes = await prisma.sitePlanVendorQuote.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } });
  const userIds = [...new Set(quotes.map((q) => q.finalizedBy).filter((x): x is string => !!x))];
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const uname = new Map(users.map((u) => [u.id, u.name]));
  const byItem = new Map<string, QuoteDto[]>();
  for (const q of quotes) {
    const dto: QuoteDto = {
      id: q.id, vendorName: q.vendorName, phone: q.phone, contactPerson: q.contactPerson, email: q.email, price: q.price == null ? null : Number(q.price), leadWeeks: q.leadWeeks,
      notes: q.notes, finalized: q.finalized, finalizedAt: q.finalizedAt, finalizedByName: q.finalizedBy ? uname.get(q.finalizedBy) ?? null : null, createdAt: q.createdAt,
    };
    if (!byItem.has(q.officeItemId)) byItem.set(q.officeItemId, []);
    (byItem.get(q.officeItemId) as QuoteDto[]).push(dto);
  }
  const rows = items.map((i) => {
    const list = byItem.get(i.id) ?? [];
    return { ...i, quotes: list, finalizedQuote: list.find((q) => q.finalized) ?? null };
  });
  return {
    summary: { total: rows.length, finalized: rows.filter((r) => r.finalizedQuote).length, withVendors: rows.filter((r) => r.quotes.length > 0).length },
    items: rows,
  };
}

export async function addEquipment(projectId: string, actor: Actor, input: { title: string; category?: string | null }) {
  mustEdit(actor);
  const { plan } = await requirePlan(projectId);
  const title = clean(input.title, 120);
  if (!title || title.length < 2) fail(400, 'Type what the equipment is.', 'NAME_REQUIRED');
  const existing = await prisma.sitePlanOfficeItem.findMany({ where: { projectId, kind: 'LONG_LEAD' }, select: { code: true } });
  const n = existing.map((e) => Number(/^E(\d+)$/.exec(e.code)?.[1] ?? 0)).reduce((a, b) => Math.max(a, b), 0) + 1;
  const code = `E${String(n).padStart(2, '0')}`;
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.sitePlanOfficeItem.create({
      data: { projectId, planId: plan.id, kind: 'LONG_LEAD', code, status: 'NOT_ORDERED', data: { code, item: title, category: clean(input.category ?? 'Added by a head', 80), added: true }, updatedBy: actor.id },
    });
    await logEvent(tx, { projectId, action: 'EQUIPMENT', toData: { code, item: title, change: 'added' }, byUserId: actor.id });
    return created;
  });
  return row;
}

export async function addQuote(projectId: string, actor: Actor, officeItemId: string, input: QuoteInput) {
  mustEdit(actor);
  const item = await equipmentItem(projectId, officeItemId);
  const data = cleanQuote(input, true) as Prisma.SitePlanVendorQuoteUncheckedCreateInput;
  const created = await prisma.$transaction(async (tx) => {
    const q = await tx.sitePlanVendorQuote.create({ data: { ...data, projectId, officeItemId, createdBy: actor.id } });
    await logEvent(tx, { projectId, action: 'EQUIPMENT', toData: { code: item.code, vendor: q.vendorName, change: 'vendor added' }, byUserId: actor.id });
    return q;
  });
  return created;
}

async function loadQuote(projectId: string, quoteId: string) {
  const q = await prisma.sitePlanVendorQuote.findFirst({ where: { id: quoteId, projectId } });
  return q ?? fail(404, 'That vendor was not found.', 'NOT_FOUND');
}

export async function updateQuote(projectId: string, actor: Actor, quoteId: string, input: QuoteInput) {
  mustEdit(actor);
  const q = await loadQuote(projectId, quoteId);
  const data = cleanQuote(input, false);
  return prisma.$transaction(async (tx) => {
    const updated = await tx.sitePlanVendorQuote.update({ where: { id: q.id }, data });
    await logEvent(tx, { projectId, action: 'EQUIPMENT', toData: { vendor: updated.vendorName, change: 'vendor changed' }, byUserId: actor.id });
    return updated;
  });
}

export async function deleteQuote(projectId: string, actor: Actor, quoteId: string) {
  mustEdit(actor);
  const q = await loadQuote(projectId, quoteId);
  if (q.finalized) fail(409, 'This vendor is finalized. Take the finalization back first.', 'FINALIZED');
  await prisma.$transaction(async (tx) => {
    await tx.sitePlanVendorQuote.delete({ where: { id: q.id } });
    await logEvent(tx, { projectId, action: 'EQUIPMENT', toData: { vendor: q.vendorName, change: 'vendor removed' }, byUserId: actor.id });
  });
}

/** Finalizes one vendor for the item (the others stay listed, not finalized), or takes the finalization back. */
export async function setFinalized(projectId: string, actor: Actor, quoteId: string, finalized: boolean) {
  mustEdit(actor);
  const q = await loadQuote(projectId, quoteId);
  const item = await equipmentItem(projectId, q.officeItemId);
  await prisma.$transaction(async (tx) => {
    if (finalized) {
      await tx.sitePlanVendorQuote.updateMany({ where: { projectId, officeItemId: q.officeItemId, finalized: true, id: { not: q.id } }, data: { finalized: false, finalizedBy: null, finalizedAt: null } });
      await tx.sitePlanVendorQuote.update({ where: { id: q.id }, data: { finalized: true, finalizedBy: actor.id, finalizedAt: new Date() } });
    } else {
      await tx.sitePlanVendorQuote.update({ where: { id: q.id }, data: { finalized: false, finalizedBy: null, finalizedAt: null } });
    }
    await logEvent(tx, { projectId, action: 'EQUIPMENT', toData: { code: item.code, vendor: q.vendorName, change: finalized ? 'vendor finalized' : 'finalization taken back' }, byUserId: actor.id });
  });
  return (await listEquipment(projectId)).items.find((i) => i.id === item.id);
}
