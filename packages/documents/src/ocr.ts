import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * OCR for scanned pages (PRD §8 step 3, EC-25): Tesseract with English and Hindi, running on our own
 * machine. The language data ships as npm packages and is copied into one local folder, so OCR never
 * downloads anything at run time. Pages are rendered with pdf.js, which applies the PDF's own /Rotate,
 * so rotated scans come out upright before Tesseract reads them.
 */

export interface OcrPage { page: number; text: string; confidence: number; }

let langDir: string | null = null;

/** One folder with eng and hin data side by side, which is how Tesseract expects to find them. */
function languageFolder(): string {
  if (langDir) return langDir;
  const dir = join(process.cwd(), 'var', 'tessdata');
  mkdirSync(dir, { recursive: true });
  for (const lang of ['eng', 'hin']) {
    const target = join(dir, `${lang}.traineddata.gz`);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pkg = require(`@tesseract.js-data/${lang}`) as { langPath: string };
    if (!existsSync(target)) copyFileSync(join(pkg.langPath, `${lang}.traineddata.gz`), target);
  }
  langDir = dir;
  return dir;
}

/** Renders the listed pages at about 200 dpi and reads them. Unreadable pages return empty text. */
export async function ocrPdfPages(bytes: Uint8Array, pageNumbers: number[]): Promise<OcrPage[]> {
  if (!pageNumbers.length) return [];
  const { renderPageAsImage } = await import('unpdf');
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker(['eng', 'hin'], 1, { langPath: languageFolder(), cachePath: languageFolder(), gzip: true, logger: () => undefined });
  const out: OcrPage[] = [];
  try {
    for (const n of pageNumbers) {
      // A fresh copy per page: pdf.js takes ownership of the buffer it is given.
      const image = await renderPageAsImage(new Uint8Array(bytes), n, { canvas: () => import('@napi-rs/canvas') as never, scale: 2.8 });
      const { data } = await worker.recognize(Buffer.from(image));
      out.push({ page: n, text: data.text.replace(/[ \t]+\n/g, '\n').trim(), confidence: data.confidence / 100 });
    }
  } finally {
    await worker.terminate();
  }
  return out;
}

/** A scanned page sent as an image file rather than a PDF. */
export async function ocrImage(bytes: Uint8Array): Promise<Omit<OcrPage, 'page'>> {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker(['eng', 'hin'], 1, { langPath: languageFolder(), cachePath: languageFolder(), gzip: true, logger: () => undefined });
  try {
    const { data } = await worker.recognize(Buffer.from(bytes));
    return { text: data.text.trim(), confidence: data.confidence / 100 };
  } finally {
    await worker.terminate();
  }
}
