import { createHash } from 'node:crypto';

export type FileKind = 'pdf' | 'zip' | 'office_legacy' | 'png' | 'jpeg' | 'html' | 'unknown';

/** Real file type from magic bytes, never from the name or the server's content-type (PRD §8 step 2). */
export function sniffFileType(bytes: Uint8Array): FileKind {
  const b = bytes;
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'pdf'; // %PDF
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'zip'; // also docx/xlsx
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return 'office_legacy';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpeg';
  const head = Buffer.from(b.slice(0, 64)).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'html';
  return 'unknown';
}

export function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface ExtractedPage {
  page: number; // 1-based
  text: string;
  method: 'text' | 'needs_ocr';
}

export type ExtractResult =
  | { ok: true; pages: ExtractedPage[]; pageCount: number }
  | { ok: false; reason: 'encrypted' | 'damaged' | 'unsupported'; message: string };

/** Readable character count: letters and digits in any script. */
function readableChars(s: string) {
  return (s.match(/[\p{L}\p{N}]/gu) ?? []).length;
}

/**
 * Page-by-page text. A page with fewer than 50 readable characters, or mostly broken characters,
 * is marked for OCR (English + Hindi via Tesseract on the server; see README for status).
 */
export async function extractPdfPages(bytes: Uint8Array): Promise<ExtractResult> {
  const { getDocumentProxy, extractText } = await import('unpdf');
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/password/i.test(msg)) return { ok: false, reason: 'encrypted', message: 'The PDF is password-protected' };
    return { ok: false, reason: 'damaged', message: `The PDF could not be opened: ${msg.slice(0, 120)}` };
  }
  const { totalPages, text } = await extractText(pdf, { mergePages: false });
  const pages = (text as string[]).map((t, i) => {
    const clean = t.replace(/\u0000/g, '');
    const readable = readableChars(clean);
    const broken = (clean.match(/[\uFFFD?]/g) ?? []).length;
    const needsOcr = readable < 50 || broken > readable;
    return { page: i + 1, text: clean, method: needsOcr ? ('needs_ocr' as const) : ('text' as const) };
  });
  return { ok: true, pages, pageCount: totalPages };
}

/** Lines with their page numbers, for label reading and evidence. */
export function linesOf(pages: ExtractedPage[]) {
  const out: { page: number; line: string }[] = [];
  for (const p of pages) for (const line of p.text.split(/\r?\n/)) if (line.trim()) out.push({ page: p.page, line: line.trim() });
  return out;
}
