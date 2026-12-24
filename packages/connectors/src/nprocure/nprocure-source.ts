import * as cheerio from 'cheerio';
import { parseIndianAmount, parseIndianDateTime } from '@tf/domain';
import type { PoliteClient, RawPage } from '../http';
import type { CheckType, HealthResult, ListedTender, PageRequest, ParseResult, TenderDetail, TenderRef, TenderSource } from '../types';

/**
 * Gujarat nProcure: a public active-tender list with up to 150 rows a page and, on many rows, an
 * estimated value (PRD §4, phase 2, every 15 minutes). Selectors stay in this file. See README.md.
 */
export const NPROCURE_SELECTORS = {
  listMarker: '[data-marker="nprocure-list"]',
  detailMarker: '[data-marker="nprocure-tender-detail"]',
  rows: '#tenderList tbody tr',
  id: '.tid',
  department: '.dept',
  title: '.desc a',
  org: '.desc .org',
  office: '.desc .office',
  value: '.value',
  lastDate: '.lastdate',
  document: 'a.doc',
  corrigendum: 'a.corrigendum',
  total: '#totalTenders',
  next: '.pager a.next',
  status: '.tender-status',
  closing: '.closing-date',
} as const;

export class NprocureSource implements TenderSource {
  readonly id = 'nprocure';
  readonly listing = 'paged' as const;
  constructor(private baseUrl: string, private http: PoliteClient) {}

  private url(path: string) {
    return new URL(path, this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`).toString();
  }

  /** The whole active list, newest first. The portal's search is not used. */
  planRequests(checkType: CheckType): PageRequest[] {
    return checkType === 'keyword' ? [] : [{ checkType, page: 1 }];
  }

  fetchPage(r: PageRequest) {
    return this.http.get(this.url(`tenders?page=${r.page}`), 'page');
  }

  fetchDetail(ref: TenderRef) {
    return this.http.get(ref.url ?? this.url(`tender/${encodeURIComponent(ref.sourceRef)}`), 'page');
  }

  fetchDocument(url: string) {
    return this.http.get(new URL(url, this.baseUrl).toString(), 'document');
  }

  checkHealth(page: RawPage): HealthResult {
    const $ = cheerio.load(page.body.toString('utf8'));
    if ($('form#captchaForm, input[name="captchaText"]').length) return { ok: false, problem: 'captcha', message: 'The portal returned a captcha page' };
    if ($('input[type="password"]').length) return { ok: false, problem: 'login', message: 'The portal returned a login page' };
    if (!$(NPROCURE_SELECTORS.listMarker).length && !$(NPROCURE_SELECTORS.detailMarker).length) {
      return { ok: false, problem: 'markers_missing', message: 'Known page markers are missing; the layout may have changed' };
    }
    return { ok: true };
  }

  parsePage(page: RawPage, request: PageRequest): ParseResult {
    const $ = cheerio.load(page.body.toString('utf8'));
    const tenders: ListedTender[] = [];
    const rejectedRows: ParseResult['rejectedRows'] = [];
    const seen = new Set<string>();
    $(NPROCURE_SELECTORS.rows).each((_, el) => {
      const r = $(el);
      const raw = r.text().replace(/\s+/g, ' ').trim().slice(0, 500);
      const id = r.find(NPROCURE_SELECTORS.id).text().trim();
      const title = r.find(NPROCURE_SELECTORS.title).text().trim();
      const buyer = r.find(NPROCURE_SELECTORS.org).text().trim() || r.find(NPROCURE_SELECTORS.department).text().trim();
      if (!id) return void rejectedRows.push({ reason: 'missing tender id', raw });
      if (!title) return void rejectedRows.push({ reason: 'missing title', raw });
      if (!buyer) return void rejectedRows.push({ reason: 'missing buyer', raw });
      const end = parseIndianDateTime(r.find(NPROCURE_SELECTORS.lastDate).text().trim());
      if (!end.ok) return void rejectedRows.push({ reason: `closing date: ${end.reason}`, raw });
      if (seen.has(id)) return; // EC-02
      seen.add(id);
      // "-" means the list does not show a value: unknown, never zero (PRD §6).
      const valueText = r.find(NPROCURE_SELECTORS.value).text().trim();
      const amount = valueText && valueText !== '-' ? parseIndianAmount(valueText) : null;
      const href = r.find(NPROCURE_SELECTORS.title).attr('href');
      const doc = r.find(NPROCURE_SELECTORS.document).attr('href');
      tenders.push({
        sourceRef: id,
        tenderNumber: id,
        parentNumber: null,
        isReverseAuction: false,
        title,
        fullTitle: null,
        buyer,
        department: r.find(NPROCURE_SELECTORS.department).text().trim() || null,
        ministry: 'Gujarat',
        office: r.find(NPROCURE_SELECTORS.office).text().trim() || null,
        state: 'Gujarat',
        bidType: null,
        quantity: null,
        startAt: null,
        closingAt: end.at,
        closingTimeStated: end.timeStated,
        url: href ? new URL(href, this.baseUrl).toString() : this.url(`tender/${id}`),
        documentUrl: doc ? new URL(doc, this.baseUrl).toString() : null,
        changeNoticeUrls: r.find(NPROCURE_SELECTORS.corrigendum).map((__, a) => new URL($(a).attr('href')!, this.baseUrl).toString()).get(),
        listedValue: amount?.ok ? { paise: amount.paise, text: valueText } : null,
      });
    });
    const total = $(NPROCURE_SELECTORS.total).attr('data-total');
    return {
      tenders,
      rejectedRows,
      portalTotal: total !== undefined ? Number(total) : null,
      nextPage: $(NPROCURE_SELECTORS.next).length ? { ...request, page: request.page + 1 } : null,
    };
  }

  parseDetail(page: RawPage): TenderDetail {
    if (page.status === 404) return { sourceRef: null, portalStatus: 'unknown', closingAt: null };
    const $ = cheerio.load(page.body.toString('utf8'));
    const status = $(NPROCURE_SELECTORS.status).text().trim().toLowerCase();
    const end = parseIndianDateTime($(NPROCURE_SELECTORS.closing).text().trim());
    return {
      sourceRef: $('.tender-id').text().trim() || null,
      portalStatus: status === 'active' ? 'open' : status === 'closed' ? 'closed' : status === 'cancelled' ? 'cancelled' : 'unknown',
      closingAt: end.ok ? end.at : null,
    };
  }
}
