import { rgb, type PDFDocument, type PDFFont, type PDFPage } from 'pdf-lib';

/** A small text writer shared by the sample portals' PDF documents. */
export const A4: [number, number] = [595, 842];
const MARGIN = 50;

export function winAnsi(s: string): string {
  // Standard PDF fonts cover WinAnsi only. Real GeM documents embed Hindi fonts; the sample sticks to English labels.
  return s.replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?');
}

export function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const words = winAnsi(text).split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const cand = line ? `${line} ${w}` : w;
    if (font.widthOfTextAtSize(cand, size) > width && line) {
      lines.push(line);
      line = w;
    } else line = cand;
  }
  if (line) lines.push(line);
  return lines;
}

export class Writer {
  page!: PDFPage;
  y = 0;
  constructor(private doc: PDFDocument, private font: PDFFont, private bold: PDFFont, private header: string) {
    this.newPage();
  }
  newPage() {
    this.page = this.doc.addPage(A4);
    this.y = A4[1] - MARGIN;
    this.page.drawText(winAnsi(this.header), { x: MARGIN, y: A4[1] - 30, size: 8, font: this.font, color: rgb(0.4, 0.4, 0.4) });
  }
  ensure(h: number) {
    if (this.y - h < MARGIN) this.newPage();
  }
  heading(t: string) {
    this.ensure(30);
    this.y -= 8;
    this.page.drawText(winAnsi(t), { x: MARGIN, y: this.y, size: 13, font: this.bold });
    this.y -= 20;
  }
  // Label and value on one text line, the way GeM documents read after text extraction.
  field(label: string, value: string) {
    for (const [i, l] of wrap(`${label}: ${value}`, this.font, 10, A4[0] - 2 * MARGIN).entries()) {
      this.ensure(14);
      this.page.drawText(l, { x: MARGIN + (i ? 12 : 0), y: this.y, size: 10, font: this.font });
      this.y -= 14;
    }
  }
  para(t: string) {
    for (const l of wrap(t, this.font, 10, A4[0] - 2 * MARGIN)) {
      this.ensure(14);
      this.page.drawText(l, { x: MARGIN, y: this.y, size: 10, font: this.font });
      this.y -= 14;
    }
    this.y -= 6;
  }
}

