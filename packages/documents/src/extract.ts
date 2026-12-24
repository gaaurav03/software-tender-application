import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { ArchiveLimitError, DEFAULT_ZIP_LIMITS, ooxmlKind, readDocx, readXlsx, unzipWithLimits, type TextPage, type ZipLimits } from './office';
import { ocrImage, ocrPdfPages } from './ocr';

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
  /** needs_ocr: a scan that OCR could not read (or OCR was off); the page stays empty of facts. */
  method: 'text' | 'needs_ocr' | 'ocr';
  /** For pages from inside a ZIP or workbook: the file and sheet they came from. */
  label?: string;
  /** OCR confidence 0..1, when the page was read by OCR. */
  confidence?: number;
}

export type ExtractResult =
  | { ok: true; pages: ExtractedPage[]; pageCount: number; format?: string; notes?: string[] }
  | { ok: false; reason: 'encrypted' | 'damaged' | 'unsupported' | 'too_large'; message: string };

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

export interface ExtractOptions {
  /** Run OCR on scanned pages and images. Off in unit tests that do not need it. */
  ocr?: boolean;
  limits?: ZipLimits;
}

const TEXT_NAME = /\.(txt|csv)$/i;

/**
 * One entry point for every file a tender links to: the real type decides the reader (PRD §8 step 2,
 * EC-27). Scanned PDF pages and images go through OCR when it is on (EC-25).
 */
export async function extractDocument(bytes: Uint8Array, opts: ExtractOptions = {}, depth = 1, name = ''): Promise<ExtractResult> {
  const limits = opts.limits ?? DEFAULT_ZIP_LIMITS;
  const kind = sniffFileType(bytes);
  if (kind === 'pdf') {
    const r = await extractPdfPages(bytes);
    if (!r.ok || !opts.ocr) return { ...r, ...(r.ok ? { format: 'pdf' } : {}) };
    const scanned = r.pages.filter((p) => p.method === 'needs_ocr').map((p) => p.page);
    if (!scanned.length) return { ...r, format: 'pdf' };
    const read = await ocrPdfPages(bytes, scanned);
    for (const o of read) {
      const p = r.pages[o.page - 1]!;
      if (readableChars(o.text) >= 20) Object.assign(p, { text: o.text, method: 'ocr' as const, confidence: o.confidence });
    }
    return { ...r, format: 'pdf', notes: [`${read.filter((o) => readableChars(o.text) >= 20).length} of ${scanned.length} scanned page(s) read by OCR`] };
  }
  if (kind === 'png' || kind === 'jpeg') {
    if (!opts.ocr) return { ok: false, reason: 'unsupported', message: 'Image file: OCR is switched off' };
    const o = await ocrImage(bytes);
    const ok = readableChars(o.text) >= 20;
    return { ok: true, format: kind, pageCount: 1, pages: [{ page: 1, text: o.text, method: ok ? 'ocr' : 'needs_ocr', confidence: o.confidence }] };
  }
  if (kind === 'office_legacy') return { ok: false, reason: 'unsupported', message: 'Old Word or Excel format (.doc or .xls). Ask for a PDF or the newer format' };
  if (kind !== 'zip') {
    if (TEXT_NAME.test(name)) {
      const text = Buffer.from(bytes).toString('utf8');
      return { ok: true, format: 'text', pageCount: 1, pages: [{ page: 1, text, method: 'text' }] };
    }
    return { ok: false, reason: 'unsupported', message: `Unsupported file type (${kind})` };
  }
  // A ZIP: an Office file, or an archive of attachments.
  const names: string[] = [];
  try {
    unzipSync(bytes, { filter: (f) => (names.push(f.name), false) });
  } catch (e) {
    return { ok: false, reason: 'damaged', message: `The ZIP could not be opened: ${e instanceof Error ? e.message : e}` };
  }
  const office = ooxmlKind(names);
  try {
    if (office === 'docx') return pagesResult(readDocx(bytes), 'docx');
    if (office === 'xlsx') return pagesResult(readXlsx(bytes), 'xlsx');
    if (office === 'pptx') return { ok: false, reason: 'unsupported', message: 'PowerPoint file. Ask for a PDF' };
  } catch (e) {
    return { ok: false, reason: 'damaged', message: `The ${office} file could not be read: ${e instanceof Error ? e.message : e}` };
  }
  if (depth > limits.maxDepth) return { ok: false, reason: 'too_large', message: `ZIP nested more than ${limits.maxDepth} levels deep` };
  let files;
  try {
    files = unzipWithLimits(bytes, limits);
  } catch (e) {
    if (e instanceof ArchiveLimitError) return { ok: false, reason: 'too_large', message: e.message };
    return { ok: false, reason: 'damaged', message: `The ZIP could not be unpacked: ${e instanceof Error ? e.message : e}` };
  }
  const pages: ExtractedPage[] = [];
  const notes: string[] = [];
  for (const inner of Object.keys(files).sort()) {
    const r = await extractDocument(files[inner]!, opts, depth + 1, inner);
    if (!r.ok) {
      notes.push(`${inner}: ${r.message}`);
      continue;
    }
    for (const p of r.pages) pages.push({ ...p, page: pages.length + 1, label: p.label ? `${inner} › ${p.label}` : inner });
    for (const n of r.notes ?? []) notes.push(`${inner}: ${n}`);
  }
  if (!pages.length) return { ok: false, reason: 'unsupported', message: `Nothing readable in the ZIP. ${notes.join('; ')}`.trim() };
  return { ok: true, format: 'zip', pageCount: pages.length, pages, notes };
}

function pagesResult(pages: TextPage[], format: string): ExtractResult {
  if (!pages.length) return { ok: false, reason: 'unsupported', message: `The ${format} file has no text` };
  return { ok: true, format, pageCount: pages.length, pages: pages.map((p) => ({ ...p, method: 'text' as const })) };
}

/** Lines with their page numbers, for label reading and evidence. */
export function linesOf(pages: ExtractedPage[]) {
  const out: { page: number; line: string }[] = [];
  for (const p of pages) for (const line of p.text.split(/\r?\n/)) if (line.trim()) out.push({ page: p.page, line: line.trim() });
  return out;
}
