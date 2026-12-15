/**
 * Sends the "payment done" message straight from the server through the WhatsApp Business
 * (Cloud) API, so nobody has to open WhatsApp. Off until these exist in the server environment:
 *   WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_PAYMENT_TEMPLATE
 *   (optional WHATSAPP_TEMPLATE_LANG, default "en"; WHATSAPP_GRAPH_VERSION, default "v21.0").
 * The approved template has a body of three variables, one per paragraph:
 *   {{1}}
 *   {{2}}
 *   {{3}}
 * {{1}} = who paid whom, {{2}} = the details on one line, {{3}} = closing line.
 */
import { paymentMessageText, STAFF_NOTE, type PaymentMessageFacts } from './payment-message.service';

export function whatsappConfigured(): boolean {
  return !!(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_PAYMENT_TEMPLATE);
}

/** Digits with the India code added to a bare 10-digit number. */
export function waNumber(raw: string | null | undefined): string | null {
  const d = (raw ?? '').replace(/\D/g, '');
  if (d.length < 10) return null;
  return d.length === 10 ? `91${d}` : d;
}

/** Template variables may not hold line breaks, so the details are joined on one line. */
export function templateParams(f: PaymentMessageFacts, staff: boolean): [string, string, string] {
  const [head, ...rest] = paymentMessageText(f, false).split('\n');
  return [head, rest.join(' | ') || '-', staff ? STAFF_NOTE : 'Thank you.'];
}

export async function sendPaymentDone(phone: string, f: PaymentMessageFacts, staff: boolean): Promise<void> {
  const to = waNumber(phone);
  if (!to) throw new Error('No valid phone number');
  const url = `https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION ?? 'v21.0'}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: process.env.WHATSAPP_PAYMENT_TEMPLATE,
        language: { code: process.env.WHATSAPP_TEMPLATE_LANG ?? 'en' },
        components: [{ type: 'body', parameters: templateParams(f, staff).map((text) => ({ type: 'text', text })) }],
      },
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `WhatsApp refused the message (${res.status})`);
  }
}
