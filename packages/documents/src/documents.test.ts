import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { makeDocx, makeScannedPdf, makeXlsx, makeZip } from '../../../apps/fake-gem/src/attachments';
import { extractDocument } from './extract';
import { readGemFields } from './gem-fields';
import { readDocx, readXlsx } from './office';

describe('EC-27 Word, Excel and ZIP attachments', () => {
  it('EC-27 reads a Word document page by page, following its page breaks', () => {
    const pages = readDocx(makeDocx([['Scope of Work', 'Develop a hostel management web application.'], ['Support', 'Three years of maintenance.']]));
    expect(pages).toEqual([
      { page: 1, text: 'Scope of Work\nDevelop a hostel management web application.' },
      { page: 2, text: 'Support\nThree years of maintenance.' },
    ]);
  });

  it('EC-27 reads an Excel sheet with each value labelled by its column heading', () => {
    const pages = readXlsx(makeXlsx([{ name: 'BOQ', rows: [['Item', 'Estimated cost (Rs lakh)'], ['Web application', 18]] }]));
    expect(pages).toHaveLength(1);
    expect(pages[0]!.label).toBe('BOQ');
    // EC-33: the unit is only in the heading, and it travels with the number.
    expect(pages[0]!.text).toContain('Item: Web application | Estimated cost (Rs lakh): 18');
  });

  it('EC-27 unpacks a ZIP and labels each page with the file it came from', async () => {
    const zip = makeZip({ 'scope.docx': makeDocx([['Scope of Work', 'Mobile app for citizens.']]), 'boq.xlsx': makeXlsx([{ name: 'Sheet1', rows: [['Item'], ['App']] }]) });
    const r = await extractDocument(zip);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.format).toBe('zip');
    expect(r.pages.map((p) => p.label)).toEqual(['boq.xlsx › Sheet1', 'scope.docx']);
    expect(r.pages.map((p) => p.page)).toEqual([1, 2]);
  });

  it('EC-27 refuses a ZIP with more than 100 files before unpacking it', async () => {
    const files = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}.txt`, strToU8('x')]));
    const r = await extractDocument(zipSync(files));
    expect(r).toMatchObject({ ok: false, reason: 'too_large' });
  });

  it('EC-27 refuses a ZIP that unpacks to more than the limit (a ZIP bomb) without inflating it', async () => {
    const bomb = zipSync({ 'big.txt': new Uint8Array(3 * 1024 * 1024) }, { level: 9 }); // a few KB packed
    const r = await extractDocument(bomb, { limits: { maxFiles: 100, maxUnpackedBytes: 1024 * 1024, maxDepth: 2 } });
    expect(r).toMatchObject({ ok: false, reason: 'too_large' });
  });

  it('EC-27 reads at most 2 levels of nested ZIPs', async () => {
    const level3 = makeZip({ 'deep.txt': strToU8('Scope of work: never read') });
    const level2 = makeZip({ 'inner.zip': level3, 'ok.txt': strToU8('Scope of work: read at level 2') });
    const r = await extractDocument(makeZip({ 'outer.zip': level2 }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages.map((p) => p.text)).toEqual(['Scope of work: read at level 2']);
    expect(r.notes?.join(' ')).toMatch(/nested more than 2 levels/);
  });

  it('EC-27 explains old .doc and .xls files instead of guessing at them', async () => {
    const legacy = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
    const r = await extractDocument(legacy);
    expect(r).toMatchObject({ ok: false, reason: 'unsupported' });
    if (!r.ok) expect(r.message).toMatch(/\.doc or \.xls/);
  });
});

describe('EC-25 scanned and rotated PDFs', () => {
  it('EC-25 marks scanned pages for OCR when OCR is off, and reads nothing from them', async () => {
    const scan = await makeScannedPdf(await textPdf(['Bid End Date/Time: 05-01-2027 15:00:00']), 90);
    const r = await extractDocument(scan, { ocr: false });
    expect(r.ok && r.pages.every((p) => p.method === 'needs_ocr')).toBe(true);
  });

  // OCR itself (Tesseract and the native canvas) cannot start under the test runner on Windows, so it
  // is verified the production way by `npm run drill -- documents`, which reads the rotated sample scan
  // through the sandbox and checks the fields against the listing and their "Needs checking" status.
});

describe('PRD §12 document sandbox', () => {
  const child = join(__dirname, '..', 'dist', 'sandbox-child.js');
  it.skipIf(!existsSync(child))('blocks network access inside the reader process', async () => {
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(process.execPath, ['-e', `require(${JSON.stringify(child)}); fetch('http://example.com').then(() => console.log('reached'), (e) => console.log(e.message))`], { encoding: 'utf8', env: { ...process.env, WATCH_REPORT_DEPENDENCIES: '' } });
    expect(out.trim()).toBe('Network access is disabled inside the document sandbox');
  });
});

/** A one-page text PDF in the GeM label layout, to scan. */
async function textPdf(lines: string[]): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  lines.forEach((l, i) => page.drawText(l, { x: 50, y: 780 - i * 22, size: 12, font }));
  return doc.save();
}
