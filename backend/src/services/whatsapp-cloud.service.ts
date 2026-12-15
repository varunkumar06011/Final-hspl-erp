import { createHmac, timingSafeEqual } from 'crypto';
import { env } from '../config/env';
import { prisma } from '../config/prisma';
import { logger } from '../utils/logger';
import { ingestPhoto } from './progress-intake.service';

/**
 * Option A: the official WhatsApp Business (Cloud API) webhook. Meta posts every incoming message
 * to us; image messages of a project's registered number (and optionally one group) are downloaded
 * and handed to the intake pipeline. Nothing else in the message is stored.
 */
export interface CloudPhoto {
  phoneNumberId: string;
  groupId: string | null;
  messageId: string;
  mediaId: string;
  mime: string;
  caption: string | null;
  sender: string | null;
  takenAt: Date | null;
}

export const isCloudConfigured = () => Boolean(env.WHATSAPP_APP_SECRET && env.WHATSAPP_VERIFY_TOKEN && env.WHATSAPP_ACCESS_TOKEN);

/** Meta signs the raw body with the app secret: header `x-hub-signature-256: sha256=<hex>`. */
export function isValidSignature(rawBody: Buffer | undefined, header: unknown): boolean {
  if (!env.WHATSAPP_APP_SECRET || !rawBody || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', env.WHATSAPP_APP_SECRET).update(rawBody).digest();
  const given = Buffer.from(header.slice(7), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function isValidVerifyToken(token: unknown): boolean {
  return Boolean(env.WHATSAPP_VERIFY_TOKEN) && typeof token === 'string' && token === env.WHATSAPP_VERIFY_TOKEN;
}

interface WebhookPayload {
  entry?: {
    changes?: {
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: { wa_id?: string; profile?: { name?: string } }[];
        messages?: {
          id?: string;
          from?: string;
          type?: string;
          timestamp?: string;
          group_id?: string;
          image?: { id?: string; caption?: string; mime_type?: string };
        }[];
      };
    }[];
  }[];
}

/** The image messages in a webhook body. */
export function photosInWebhook(payload: unknown): CloudPhoto[] {
  const out: CloudPhoto[] = [];
  for (const entry of (payload as WebhookPayload)?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      if (!phoneNumberId) continue;
      for (const msg of value?.messages ?? []) {
        if (msg.type !== 'image' || !msg.image?.id || !msg.id) continue;
        const contact = value?.contacts?.find((c) => c.wa_id === msg.from);
        const seconds = Number(msg.timestamp);
        out.push({
          phoneNumberId,
          groupId: msg.group_id ?? null,
          messageId: msg.id,
          mediaId: msg.image.id,
          mime: msg.image.mime_type || 'image/jpeg',
          caption: msg.image.caption?.trim() || null,
          // A name only: the sender's phone number is never kept.
          sender: contact?.profile?.name ?? null,
          takenAt: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null,
        });
      }
    }
  }
  return out;
}

async function downloadMedia(mediaId: string): Promise<Buffer> {
  const auth = { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}` };
  const meta = await fetch(`https://graph.facebook.com/${env.WHATSAPP_GRAPH_VERSION}/${encodeURIComponent(mediaId)}`, { headers: auth });
  if (!meta.ok) throw new Error(`media lookup ${meta.status}`);
  const { url } = (await meta.json()) as { url?: string };
  if (!url || !/^https:\/\/[^/]*(fbcdn\.net|facebook\.com|whatsapp\.net)\//.test(url)) throw new Error('unexpected media address');
  const file = await fetch(url, { headers: auth });
  if (!file.ok) throw new Error(`media download ${file.status}`);
  return Buffer.from(await file.arrayBuffer());
}

/** Files every image of a webhook body under the project that registered the receiving number. */
export async function handleWebhook(payload: unknown): Promise<{ handled: number; skipped: number }> {
  let handled = 0;
  let skipped = 0;
  for (const photo of photosInWebhook(payload)) {
    const settings = await prisma.progressIntakeSettings.findUnique({ where: { cloudPhoneNumberId: photo.phoneNumberId } });
    if (!settings || !settings.enabled || (settings.cloudGroupId && settings.cloudGroupId !== photo.groupId)) {
      skipped++;
      continue;
    }
    try {
      const buffer = await downloadMedia(photo.mediaId);
      await ingestPhoto({
        projectId: settings.projectId,
        source: 'WHATSAPP_API',
        externalId: photo.messageId,
        sender: photo.sender,
        caption: photo.caption,
        takenAt: photo.takenAt,
        buffer,
        mime: photo.mime,
      });
      handled++;
    } catch (err) {
      skipped++;
      logger.warn({ msg: `[whatsapp] photo ${photo.messageId} failed: ${(err as Error).message}` });
    }
  }
  return { handled, skipped };
}
