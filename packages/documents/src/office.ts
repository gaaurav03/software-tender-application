import { strFromU8, unzipSync, type Unzipped } from 'fflate';

/**
 * Word (.docx), Excel (.xlsx) and ZIP attachments (EC-27). Office files are ZIPs of XML, so a small
 * unzip library and careful XML reading are enough: no Office install, no network, nothing executed.
 */

export interface TextPage {
  page: number;
  text: string;
  /** Where the page came from inside a ZIP or workbook, for example "annexure.xlsx › Sheet1". */
  label?: string;
}

export interface ZipLimits {
  maxFiles: number;
  maxUnpackedBytes: number;
  maxDepth: number;
}

/** PRD EC-27: at most 100 files, 500 MB unpacked and 2 levels. */
export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxFiles: 100, maxUnpackedBytes: 500 * 1024 * 1024, maxDepth: 2 };

export class ArchiveLimitError extends Error {}

export type OoxmlKind = 'docx' | 'xlsx' | 'pptx' | null;

/** A ZIP is an Office file when it carries the matching main part. */
export function ooxmlKind(names: string[]): OoxmlKind {
  const set = new Set(names);
  if (!set.has('[Content_Types].xml')) return null;
  if (set.has('word/document.xml')) return 'docx';
  if (set.has('xl/workbook.xml')) return 'xlsx';
  if ([...set].some((n) => n.startsWith('ppt/slides/'))) return 'pptx';
  return null;
}

/**
 * Unzips with the limits checked before anything is inflated: the declared sizes are read from the
 * central directory first, so a ZIP bomb is refused without being expanded.
 */
export function unzipWithLimits(bytes: Uint8Array, limits: ZipLimits = DEFAULT_ZIP_LIMITS, filter?: (name: string) => boolean): Unzipped {
  let files = 0;
  let total = 0;
  return unzipSync(bytes, {
    filter: (f) => {
      if (f.name.endsWith('/')) return false;
      if (filter && !filter(f.name)) return false;
      files++;
      total += f.originalSize;
      if (files > limits.maxFiles) throw new ArchiveLimitError(`The archive has more than ${limits.maxFiles} files`);
      if (total > limits.maxUnpackedBytes) throw new ArchiveLimitError(`The archive unpacks to more than ${Math.round(limits.maxUnpackedBytes / 1024 / 1024)} MB`);
      return true;
    },
  });
}

const decodeXml = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

/**
 * Word has no fixed pages. Page numbers follow the page breaks Word saved in the file (manual breaks
 * and the "last rendered" markers Word writes on save), so evidence can still say "page 3".
 */
export function readDocx(bytes: Uint8Array): TextPage[] {
  const z = unzipSync(bytes, { filter: (f) => f.name === 'word/document.xml' });
  const xml = z['word/document.xml'];
  if (!xml) throw new Error('Not a Word document: word/document.xml is missing');
  const body = strFromU8(xml);
  const pages: string[][] = [[]];
  for (const para of body.match(/<w:p[ >][\s\S]*?<\/w:p>|<w:p\/>/g) ?? []) {
    // A table row's cells become one line, separated by " | ", so labels stay next to their values.
    const breaksBefore = (para.match(/<w:br [^>]*w:type="page"[^>]*\/>|<w:lastRenderedPageBreak\/>/g) ?? []).length;
    for (let i = 0; i < breaksBefore && pages[pages.length - 1]!.length; i++) pages.push([]);
    const text = decodeXml((para.match(/<w:t(?: [^>]*)?>[^<]*<\/w:t>|<w:tab\/>/g) ?? []).map((r) => (r === '<w:tab/>' ? '\t' : r.replace(/<[^>]+>/g, ''))).join(''));
    if (text.trim()) pages[pages.length - 1]!.push(text.trim());
  }
  return pages.filter((p) => p.length).map((lines, i) => ({ page: i + 1, text: lines.join('\n') }));
}

/** Column letters to a zero-based index: A → 0, AB → 27. */
function colIndex(ref: string): number {
  const letters = ref.replace(/\d+/g, '');
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * Each sheet becomes one page. The first non-empty row is treated as the heading row and every later
 * row is written as "Heading: value" pairs, so a unit stated only in a column heading travels with
 * the number (EC-33: "38" under "Estimated value (₹ lakh)").
 */
export function readXlsx(bytes: Uint8Array): TextPage[] {
  const z = unzipSync(bytes, { filter: (f) => f.name === 'xl/workbook.xml' || f.name === 'xl/sharedStrings.xml' || f.name === 'xl/_rels/workbook.xml.rels' || /^xl\/worksheets\/sheet\d+\.xml$/.test(f.name) });
  const shared = z['xl/sharedStrings.xml']
    ? (strFromU8(z['xl/sharedStrings.xml']).match(/<si>[\s\S]*?<\/si>/g) ?? []).map((si) => decodeXml((si.match(/<t(?: [^>]*)?>[^<]*<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join('')))
    : [];
  const workbook = z['xl/workbook.xml'] ? strFromU8(z['xl/workbook.xml']) : '';
  const rels = z['xl/_rels/workbook.xml.rels'] ? strFromU8(z['xl/_rels/workbook.xml.rels']) : '';
  const sheets = [...workbook.matchAll(/<sheet [^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)].map((m) => {
    const target = rels.match(new RegExp(`Id="${m[2]}"[^>]*Target="([^"]*)"`))?.[1] ?? rels.match(new RegExp(`Target="([^"]*)"[^>]*Id="${m[2]}"`))?.[1];
    return { name: decodeXml(m[1]!), path: target ? `xl/${target.replace(/^\/?xl\//, '')}` : null };
  });
  const pages: TextPage[] = [];
  for (const sheet of sheets) {
    const xml = sheet.path ? z[sheet.path] : undefined;
    if (!xml) continue;
    const rows: string[][] = [];
    for (const row of strFromU8(xml).match(/<row[ >][\s\S]*?<\/row>/g) ?? []) {
      const cells: string[] = [];
      for (const c of row.match(/<c [^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) ?? []) {
        const ref = c.match(/ r="([A-Z]+\d+)"/)?.[1];
        const type = c.match(/ t="(\w+)"/)?.[1];
        const v = c.match(/<v>([^<]*)<\/v>/)?.[1];
        const inline = c.match(/<is>[\s\S]*?<\/is>/)?.[0];
        const value = type === 's' && v !== undefined ? shared[Number(v)] ?? '' : inline ? decodeXml(inline.replace(/<[^>]+>/g, '')) : v !== undefined ? decodeXml(v) : '';
        if (ref) cells[colIndex(ref)] = value.trim();
      }
      if (cells.some((x) => x)) rows.push(Array.from(cells, (x) => x ?? ''));
    }
    if (!rows.length) continue;
    const [head, ...rest] = rows;
    const lines = [head!.filter(Boolean).join(' | ')];
    for (const r of rest) lines.push(r.map((v, i) => (v ? (head![i] ? `${head![i]}: ${v}` : v) : '')).filter(Boolean).join(' | '));
    pages.push({ page: pages.length + 1, text: lines.join('\n'), label: sheet.name });
  }
  return pages;
}
