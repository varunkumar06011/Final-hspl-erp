import { describe, it, expect } from 'vitest';
import { paymentMessageText, paymentScope, pickRecipients, STAFF_NOTE } from '../src/services/payment-message.service';
import { templateParams, waNumber } from '../src/services/whatsapp-send.service';

const facts = {
  projectName: 'V Grand Health Care Pvt Ltd', amount: 2969, vendorName: 'K Srinivasa Rao (Srinu Sir)', vendorBank: 'SBI',
  vendorAccountLast4: '9370', materials: ['Electricity Bill - Office 1st Floor', 'Electricity Bill - Office 2nd Floor'],
  poNumber: 'VGH-PO228', suppliedOn: '2026-12-08T06:00:00Z', paidOn: '2026-12-13T06:00:00Z', mode: 'BANK_TRANSFER',
};
const staff = [
  { name: 'Nagarjuna Sir', phone: '9030143333', role: 'PROJECT_HEAD' },
  { name: 'Ashok Sir', phone: '9247817812', role: 'HEAD_OF_CONSTRUCTION' },
  { name: 'Avinash', phone: '9182490089', role: 'SUPERVISOR' },
];

describe('payment done message', () => {
  it('reads like the agreed example and only staff get the PO line', () => {
    const vendor = paymentMessageText(facts, false);
    expect(vendor).toBe([
      'V Grand Health Care Pvt Ltd has paid ₹2,969 to K Srinivasa Rao (Srinu Sir) (SBI a/c ending 9370)',
      'For: Electricity Bill - Office 1st Floor, Electricity Bill - Office 2nd Floor',
      'PO: VGH-PO228', 'Supplied on: 08 Dec 2026', 'Payment done on: 13 Dec 2026', 'Mode: BANK TRANSFER',
    ].join('\n'));
    expect(vendor).not.toContain('PO for it');
    expect(paymentMessageText(facts, true)).toContain(STAFF_NOTE);
  });

  it('office spending goes to the Project Head only, site work to all three', () => {
    expect(paymentScope(['Electricity Bill - Office 1st Floor'])).toBe('OFFICE');
    expect(paymentScope(['Steel - 12mm TMT Bar'])).toBe('SITE');
    const vendor = { name: 'Ramesh', phone: '9999999999' };
    const office = pickRecipients({ scope: 'OFFICE', vendor, payers: [], staff });
    expect(office.map((r) => r.role)).toEqual(['VENDOR', 'PROJECT_HEAD']);
    expect(pickRecipients({ scope: 'SITE', vendor, payers: [], staff }).map((r) => r.role)).toEqual(['VENDOR', 'PROJECT_HEAD', 'HEAD_OF_CONSTRUCTION', 'SUPERVISOR']);
  });

  it('only the vendor is ticked; a one-off shop tells whoever paid for it instead', () => {
    const withVendor = pickRecipients({ scope: 'SITE', vendor: { name: 'Ramesh', phone: null }, payers: [], staff });
    expect(withVendor.filter((r) => r.checked).map((r) => r.key)).toEqual(['vendor']);
    const shop = pickRecipients({ scope: 'SITE', vendor: null, payers: [{ id: 'u1', name: 'Site Engineer', phone: '9000000000' }], staff });
    expect(shop.find((r) => r.role === 'VENDOR')).toBeUndefined();
    expect(shop.filter((r) => r.checked).map((r) => r.key)).toEqual(['payer:u1']);
  });

  it('template variables carry no line breaks', () => {
    const p = templateParams(facts, true);
    expect(p.join('')).not.toContain('\n');
    expect(p[2]).toBe(STAFF_NOTE);
    expect(waNumber('90301 43333')).toBe('919030143333');
  });
});

import { autoRecipients } from '../src/services/payment-confirmation.service';
describe('always-told people', () => {
  it('reads PAYMENT_DONE_AUTO_RECIPIENTS', () => {
    process.env.PAYMENT_DONE_AUTO_RECIPIENTS = 'Kaushal:7989745925, bad:12';
    expect(autoRecipients()).toEqual([{ name: 'Kaushal', phone: '7989745925' }]);
    delete process.env.PAYMENT_DONE_AUTO_RECIPIENTS;
  });
});

import { vi, afterEach } from 'vitest';
import { sendPaymentDone, whatsappConfigured } from '../src/services/whatsapp-send.service';

describe('automatic WhatsApp sending (env only)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const k of ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_PAYMENT_TEMPLATE']) delete process.env[k];
  });

  it('is off until the three values are set, then posts the template', async () => {
    expect(whatsappConfigured()).toBe(false);
    process.env.WHATSAPP_ACCESS_TOKEN = 'tok';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    process.env.WHATSAPP_PAYMENT_TEMPLATE = 'payment_done';
    expect(whatsappConfigured()).toBe(true);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    await sendPaymentDone('90301 43333', facts, true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/123/messages');
    const body = JSON.parse(init.body);
    expect(body.to).toBe('919030143333');
    expect(body.template.name).toBe('payment_done');
    expect(body.template.components[0].parameters).toHaveLength(3);
  });

  it('reports Meta\'s own error text', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'tok';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    process.env.WHATSAPP_PAYMENT_TEMPLATE = 'payment_done';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { message: 'Template not found' } }) }));
    await expect(sendPaymentDone('9030143333', facts, false)).rejects.toThrow('Template not found');
  });
});
