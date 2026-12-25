import { strToU8, zipSync } from 'fflate';
import { degrees, PDFDocument } from 'pdf-lib';

/**
 * Attachments the way buyers really upload them (EC-25, EC-27): a Word scope document, an Excel BOQ,
 * a ZIP holding both, and a scanned, rotated copy of a bid document. Generated on the fly so the
 * repository carries no binary fixtures.
 */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CONTENT_TYPES = (parts: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${parts}</Types>`;

/** A minimal but valid .docx. Each inner array is one page; pages are separated by page breaks. */
export function makeDocx(pages: string[][]): Uint8Array {
  const paras = pages
    .map((lines, i) => (i ? '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' : '') + lines.map((l) => `<w:p><w:r><w:t xml:space="preserve">${esc(l)}</w:t></w:r></w:p>`).join(''))
    .join('');
  return zipSync({
    '[Content_Types].xml': strToU8(CONTENT_TYPES('<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>')),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras}</w:body></w:document>`),
  });
}

/** A minimal .xlsx with shared strings, as Excel itself writes them. Numbers stay numeric cells. */
export function makeXlsx(sheets: { name: string; rows: (string | number)[][] }[]): Uint8Array {
  const strings: string[] = [];
  const idx = (s: string) => (strings.includes(s) ? strings.indexOf(s) : strings.push(s) - 1);
  const col = (n: number) => String.fromCharCode(65 + n);
  const sheetXml = sheets.map((s) =>
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${s.rows
      .map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => (typeof v === 'number' ? `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${col(ci)}${ri + 1}" t="s"><v>${idx(v)}</v></c>`)).join('')}</row>`)
      .join('')}</sheetData></worksheet>`,
  );
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(CONTENT_TYPES(`<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>`)),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`),
  };
  sheetXml.forEach((x, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(x)));
  files['xl/sharedStrings.xml'] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">${strings.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join('')}</sst>`);
  return zipSync(files);
}

export const makeZip = (files: Record<string, Uint8Array>) => zipSync(files);

/**
 * A "scan" of a real PDF: the text of every page is printed onto an image, as a scanner would see a
 * printout, and placed in a new PDF with no text layer. With rotate=90 the images are stored sideways
 * and the page carries /Rotate 90, the way scanners often save landscape-fed pages; a correct reader
 * must apply the rotation before OCR.
 */
export async function makeScannedPdf(source: Uint8Array, rotate: 0 | 90 = 0): Promise<Uint8Array> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const { createCanvas } = await import('@napi-rs/canvas');
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(source)), { mergePages: false });
  const out = await PDFDocument.create();
  const W = 1240; // A4 at 150 dpi
  const H = 1754;
  // Lay the text out in printed lines first, then cut it into sheets, so nothing falls off the bottom.
  const measure = createCanvas(10, 10).getContext('2d');
  measure.font = '22px Arial, "Liberation Sans", "DejaVu Sans", sans-serif';
  const sheets: string[][] = [];
  for (const pageText of text as string[]) {
    let sheet: string[] = [];
    for (const line of pageText.split(/\r?\n/)) {
      let rest = line.trim();
      while (rest) {
        let cut = rest.length;
        while (measure.measureText(rest.slice(0, cut)).width > W - 160 && cut > 10) cut = rest.lastIndexOf(' ', cut - 1) > 0 ? rest.lastIndexOf(' ', cut - 1) : cut - 1;
        sheet.push(rest.slice(0, cut));
        rest = rest.slice(cut).trim();
        if (sheet.length >= 46) (sheets.push(sheet), (sheet = []));
      }
    }
    if (sheet.length) sheets.push(sheet);
  }
  for (const lines of sheets) {
    const c = createCanvas(W, H);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#111';
    ctx.font = '22px Arial, "Liberation Sans", "DejaVu Sans", sans-serif';
    lines.forEach((l, i) => ctx.fillText(l, 80, 90 + i * 34));
    let img = c;
    if (rotate === 90) {
      // Store the image turned a quarter anticlockwise; /Rotate 90 turns it back for display.
      const r = createCanvas(H, W);
      const rctx = r.getContext('2d');
      rctx.translate(0, W);
      rctx.rotate(-Math.PI / 2);
      rctx.drawImage(c, 0, 0);
      img = r;
    }
    const png = await out.embedPng(new Uint8Array(img.toBuffer('image/png')));
    const page = out.addPage([img.width * 0.48, img.height * 0.48]);
    page.drawImage(png, { x: 0, y: 0, width: img.width * 0.48, height: img.height * 0.48 });
    if (rotate) page.setRotation(degrees(rotate));
  }
  return out.save();
}
