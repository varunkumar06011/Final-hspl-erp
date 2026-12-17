import { inflateRawSync } from 'zlib';

/**
 * Reads a WhatsApp "Export chat (include media)" zip with no extra package: the zip index, the
 * chat text, and which photo each line sent, with its caption, sender and time.
 */
export interface ZipEntry {
  name: string;
  data: () => Buffer;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;

/** Entries of a zip held in memory (stored or deflated; no encryption, no zip64). */
export function readZip(buf: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== CENTRAL) throw new Error('Damaged zip file');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    entries.push({
      name,
      data: () => {
        const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
        const raw = buf.subarray(start, start + compSize);
        if (method === 0) return Buffer.from(raw);
        if (method === 8) return inflateRawSync(raw);
        throw new Error(`Unsupported zip method ${method}`);
      },
    });
  }
  return entries;
}

export interface ChatPhoto {
  fileName: string;
  sender: string | null;
  caption: string | null;
  takenAt: Date | null;
}

const IMAGE = /\.(jpe?g|png|webp)$/i;
// Android: "12/12/2026, 10:15 - Name: IMG-2026...jpg (file attached)"; iPhone: "[12/12/26, 10:15:30 AM] Name: <attached: 0001-PHOTO-....jpg>".
const LINE = /^‎?\[?(\d{1,2})[/.](\d{1,2})[/.](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp]\.?[Mm]\.?)?\]?\s*(?:-\s*)?(.*)$/;
const ATTACHED = /(?:<attached:\s*([^>]+)>|([^\s:<>]+\.\w{3,4})\s*\((?:file attached|attached)\))/i;

/** Photo lines of a chat text; lines after a photo line (until the next dated line) are its caption. */
export function parseChat(text: string): ChatPhoto[] {
  const out: ChatPhoto[] = [];
  const cur: { v: ChatPhoto | null } = { v: null };
  const caption: string[] = [];
  const flush = () => {
    if (cur.v) {
      const c = caption.join(' ').trim();
      cur.v.caption = c ? c.slice(0, 500) : null;
      out.push(cur.v);
    }
    cur.v = null;
    caption.length = 0;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^‎/, '');
    const m = LINE.exec(line);
    if (!m) {
      if (cur.v && line.trim()) caption.push(line.trim());
      continue;
    }
    flush();
    const body = m[7];
    const att = ATTACHED.exec(body);
    const file = (att?.[1] ?? att?.[2] ?? '').trim();
    if (!file || !IMAGE.test(file)) continue;
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    let hour = Number(m[4]);
    const ampm = m[6]?.toLowerCase().replace(/\./g, '');
    if (ampm === 'pm' && hour < 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    // Day first, as written in India; an impossible day/month pair is read the other way round.
    let day = Number(m[1]);
    let month = Number(m[2]);
    if (month > 12) [day, month] = [month, day];
    const takenAt = new Date(Date.UTC(year, month - 1, day, hour, Number(m[5])) - 5.5 * 3600_000);
    const beforeFile = body.slice(0, att?.index ?? 0);
    const colon = beforeFile.indexOf(': ');
    const sender = colon > 0 ? beforeFile.slice(0, colon).trim() : null;
    const inlineCaption = beforeFile.slice(colon > 0 ? colon + 2 : 0).trim();
    cur.v = { fileName: file, sender, caption: null, takenAt: Number.isNaN(takenAt.getTime()) ? null : takenAt };
    if (inlineCaption) caption.push(inlineCaption);
  }
  flush();
  return out;
}

const baseName = (n: string) => n.split('/').pop()!.toLowerCase();

/** The photos of an export: each chat photo line paired with its image in the zip. */
export function photosFromExport(zip: Buffer): { fileName: string; sender: string | null; caption: string | null; takenAt: Date | null; data: () => Buffer }[] {
  const entries = readZip(zip);
  const chat = entries.find((e) => /_chat\.txt$/i.test(e.name)) ?? entries.find((e) => /\.txt$/i.test(e.name));
  if (!chat) throw new Error('No chat text in the zip');
  const byName = new Map(entries.map((e) => [baseName(e.name), e]));
  const result = [];
  for (const photo of parseChat(chat.data().toString('utf8'))) {
    const entry = byName.get(baseName(photo.fileName));
    if (entry) result.push({ ...photo, data: entry.data });
  }
  return result;
}
