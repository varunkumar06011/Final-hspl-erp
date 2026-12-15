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
