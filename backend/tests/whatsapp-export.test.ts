import { describe, it, expect } from 'vitest';
import { deflateRawSync } from 'zlib';
import { parseChat, photosFromExport, readZip } from '../src/services/whatsapp-export';

/** A minimal zip writer (stored or deflated entries) so the reader is tested on real bytes. */
function makeZip(files: Record<string, string | Buffer>, deflate = false): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const data = deflate ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const ANDROID = `12/12/2026, 09:05 - Messages and calls are end-to-end encrypted.
12/12/2026, 10:15 - Ravi Supervisor: IMG-20261212-WA0004.jpg (file attached)
Ground floor pillars cast
12/12/2026, 10:20 - Ravi Supervisor: good morning all
13/12/2026, 04:30 pm - Kiran: IMG-20261213-WA0007.jpg (file attached)
13/12/2026, 04:31 pm - Kiran: VID-20261213-WA0008.mp4 (file attached)`;

const IPHONE = `[12/12/26, 10:15:30 AM] Ravi: ‎<attached: 00000012-PHOTO-2026-12-12-10-15-30.jpg>
[12/12/26, 11:00:00 PM] Ravi: 1st floor slab centering
[12/12/26, 11:02:10 PM] Ravi: ‎<attached: 00000013-PHOTO-2026-12-12-23-02-10.jpg>`;

describe('chat export', () => {
  it('reads photo lines, captions, senders and times from an Android export', () => {
    const photos = parseChat(ANDROID);
    expect(photos.map((p) => p.fileName)).toEqual(['IMG-20261212-WA0004.jpg', 'IMG-20261213-WA0007.jpg']);
    expect(photos[0]).toMatchObject({ sender: 'Ravi Supervisor', caption: 'Ground floor pillars cast' });
    expect(photos[0].takenAt?.toISOString()).toBe('2026-12-12T04:45:00.000Z'); // 10:15 India time
    expect(photos[1].takenAt?.toISOString()).toBe('2026-12-13T11:00:00.000Z'); // 4:30 pm
    expect(photos[1].caption).toBeNull();
  });

  it('reads an iPhone export', () => {
    const photos = parseChat(IPHONE);
    expect(photos).toHaveLength(2);
    expect(photos[0].fileName).toBe('00000012-PHOTO-2026-12-12-10-15-30.jpg');
    expect(photos[1].takenAt?.toISOString()).toBe('2026-12-12T17:32:00.000Z'); // 11:02 pm India time
  });

  it('reads stored and deflated zips and pairs photos with their lines', () => {
    for (const deflate of [false, true]) {
      const zip = makeZip({ '_chat.txt': ANDROID, 'IMG-20261212-WA0004.jpg': Buffer.from('one'), 'folder/IMG-20261213-WA0007.jpg': Buffer.from('two') }, deflate);
      expect(readZip(zip).map((e) => e.name)).toContain('_chat.txt');
      const photos = photosFromExport(zip);
      expect(photos.map((p) => p.data().toString())).toEqual(['one', 'two']);
    }
  });

  it('refuses a file that is not a zip or has no chat', () => {
    expect(() => readZip(Buffer.from('not a zip at all, just some bytes here'))).toThrow();
    expect(() => photosFromExport(makeZip({ 'a.jpg': 'x' }))).toThrow(/No chat/);
  });
});
