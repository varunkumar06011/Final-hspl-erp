import { describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';

vi.mock('../src/config/prisma', () => ({ prisma: {} }));
vi.mock('../src/routes/document.routes', () => ({ isUnlocked: () => true }));
vi.mock('../src/services/chat.service', () => ({ findAccessibleConversation: vi.fn() }));
vi.mock('../src/services/linked-files.service', () => ({ chainTypeOf: () => null }));
vi.mock('../src/services/storage.service', () => ({ getDerivedStorageService: vi.fn(), getStorageService: vi.fn() }));

import { rotateFile } from '../src/services/image-rotation.service';

const makePdf = async (pages = 2) => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) doc.addPage([300, 400]);
  return Buffer.from(await doc.save());
};

describe('rotating a PDF', () => {
  it('turns every page from the file as uploaded, without redrawing it', async () => {
    const original = await makePdf();
    const out = await rotateFile(original, 90);
    expect(out.mimeType).toBe('application/pdf');
    const doc = await PDFDocument.load(out.data);
    expect(doc.getPages().map((p) => p.getRotation().angle)).toEqual([90, 90]);
    expect(doc.getPages()[0].getSize()).toEqual({ width: 300, height: 400 });
  });
  it('is measured from the original, so turning back returns to upright', async () => {
    const original = await makePdf(1);
    const doc = await PDFDocument.load((await rotateFile(original, 270)).data);
    expect(doc.getPages()[0].getRotation().angle).toBe(270);
    const back = await PDFDocument.load((await rotateFile(original, 0)).data);
    expect(back.getPages()[0].getRotation().angle).toBe(0);
  });
  it('refuses something that is not an image or a PDF', async () => {
    await expect(rotateFile(Buffer.from('hello'), 90)).rejects.toThrow();
  });
});
