import * as cheerio from 'cheerio';
import { parseIndianDateTime } from '@tf/domain';
import type { PoliteClient, RawPage } from '../http';
import type { CheckType, HealthResult, ListedTender, PageRequest, ParseResult, TenderDetail, TenderRef, TenderSource } from '../types';

/**
 * GeM bid listing connector. Selectors and markers are kept here and nowhere else (PRD §12).
 * See README.md in this folder for the terms review, sample pages and known problems.
 */
export const GEM_SELECTORS = {
  listMarker: '[data-marker="gem-bid-list"]',
  card: '.bid-card',
  bidNo: '.bid_no a',
  raNo: '.ra_no a',
  items: '.bid-items',
  qty: '.bid-qty',
  type: '.bid-type',
  ministry: '.bid-dept .ministry',
  department: '.bid-dept .department',
  organisation: '.bid-dept .organisation',
  office: '.bid-dept .office',
  start: '.start_date',
  end: '.end_date',
  corrigendum: 'a.corrigendum-link',
  total: '#totalRecords',
  next: '.pagination a.next',
  detailMarker: '[data-marker="gem-bid-detail"]',
} as const;

export class GemSource implements TenderSource {
  readonly id = 'gem';
  readonly listing = 'paged' as const;
  constructor(private baseUrl: string, private http: PoliteClient) {}

  /** PRD §5: the fast check reads service bids newest first with no keyword; keyword checks catch products, custom and BOQ bids. */
  planRequests(checkType: CheckType, searchTerms: string[]): PageRequest[] {
    const service: PageRequest = { checkType, page: 1, bidType: 'service' };
    if (checkType === 'fast' || checkType === 'manual') return [service];
    const keyword = searchTerms.map((k): PageRequest => ({ checkType, page: 1, keyword: k, bidType: null }));
    if (checkType === 'keyword') return keyword;
    return [service, ...keyword]; // nightly and catch-up reread everything
  }

  listUrl(r: PageRequest): string {
    const u = new URL('/all-bids', this.baseUrl);
    u.searchParams.set('page', String(r.page));
    u.searchParams.set('sort', 'start_date_desc');
    if (r.bidType) u.searchParams.set('bid_type', r.bidType);
    if (r.keyword) u.searchParams.set('q', r.keyword);
    return u.toString();
  }

  fetchPage(r: PageRequest) {
    return this.http.get(this.listUrl(r), 'page');
  }

  fetchDetail(ref: TenderRef) {
    return this.http.get(ref.url ?? new URL(`/bid/${ref.sourceRef}`, this.baseUrl).toString(), 'page');
  }

  fetchDocument(url: string) {
    return this.http.get(new URL(url, this.baseUrl).toString(), 'document');
  }

  checkHealth(page: RawPage): HealthResult {
    const html = page.body.toString('utf8');
    // A captcha or login page often comes back with status 200 (EC-07).
    if (/captcha/i.test(html)) return { ok: false, problem: 'captcha', message: 'The portal returned a captcha page' };
    if (/<input[^>]+type=["']?password/i.test(html) || /id=["']loginForm/i.test(html)) return { ok: false, problem: 'login', message: 'The portal returned a login page' };
    const $ = cheerio.load(html);
    if (!$(GEM_SELECTORS.listMarker).length && !$(GEM_SELECTORS.detailMarker).length) {
      return { ok: false, problem: 'markers_missing', message: 'Known page markers are missing; the layout may have changed' };
    }
    return { ok: true };
  }

  parsePage(page: RawPage, request: PageRequest): ParseResult {
    const $ = cheerio.load(page.body.toString('utf8'));
    const tenders: ListedTender[] = [];
    const rejectedRows: ParseResult['rejectedRows'] = [];
    const seen = new Set<string>();
    $(GEM_SELECTORS.card).each((_, el) => {
      const c = $(el);
      const raw = c.text().replace(/\s+/g, ' ').trim().slice(0, 500);
      const bidNo = c.find(GEM_SELECTORS.bidNo).first().text().trim();
      const raNo = c.find(GEM_SELECTORS.raNo).first().text().trim() || null;
      const title = c.find(GEM_SELECTORS.items).first().text().trim();
      const fullTitle = c.find(GEM_SELECTORS.items).first().attr('data-content')?.trim() || null;
      const buyer = c.find(GEM_SELECTORS.organisation).text().trim();
      const endText = c.find(GEM_SELECTORS.end).text().trim();
      const startText = c.find(GEM_SELECTORS.start).text().trim();
      // A record needs a tender number, title, buyer and closing date (PRD §5 step 3).
      if (!bidNo) return void rejectedRows.push({ reason: 'missing tender number', raw });
      if (!title) return void rejectedRows.push({ reason: 'missing title', raw });
      if (!buyer) return void rejectedRows.push({ reason: 'missing buyer', raw });
      const end = parseIndianDateTime(endText);
      if (!end.ok) return void rejectedRows.push({ reason: `closing date: ${end.reason}`, raw });
      const start = startText ? parseIndianDateTime(startText) : null;
      const sourceRef = raNo ?? bidNo;
      if (seen.has(sourceRef)) return; // EC-02: the same bid twice in one page
      seen.add(sourceRef);
      const docHref = c.find(GEM_SELECTORS.bidNo).attr('href');
      const office = c.find(GEM_SELECTORS.office).text().trim();
      const qty = Number(c.find(GEM_SELECTORS.qty).text().trim());
      tenders.push({
        sourceRef,
        tenderNumber: raNo ?? bidNo,
        parentNumber: raNo ? bidNo : null,
        isReverseAuction: !!raNo,
        title,
        fullTitle,
        buyer,
        department: c.find(GEM_SELECTORS.department).text().trim() || null,
        ministry: c.find(GEM_SELECTORS.ministry).text().trim() || null,
        office: office || null,
        state: office.includes(',') ? office.split(',').pop()!.trim() : null,
        bidType: c.find(GEM_SELECTORS.type).text().trim() || null,
        quantity: Number.isFinite(qty) && qty > 0 ? qty : null,
        startAt: start && start.ok ? start.at : null,
        closingAt: end.at,
        closingTimeStated: end.timeStated,
        url: docHref ? new URL(docHref, this.baseUrl).toString() : this.listUrl(request),
        documentUrl: docHref ? new URL(docHref, this.baseUrl).toString() : null,
        changeNoticeUrls: c.find(GEM_SELECTORS.corrigendum).map((__, a) => new URL($(a).attr('href')!, this.baseUrl).toString()).get(),
      });
    });
    const totalAttr = $(GEM_SELECTORS.total).attr('data-total');
    const totalText = $(GEM_SELECTORS.total).text().match(/of\s+([\d,]+)\s+records/i)?.[1];
    const portalTotal = totalAttr !== undefined ? Number(totalAttr) : totalText ? Number(totalText.replace(/,/g, '')) : null;
    const hasNext = $(GEM_SELECTORS.next).length > 0;
    return { tenders, rejectedRows, portalTotal, nextPage: hasNext ? { ...request, page: request.page + 1 } : null };
  }

  parseDetail(page: RawPage): TenderDetail {
    if (page.status === 404) return { sourceRef: null, portalStatus: 'unknown', closingAt: null };
    const $ = cheerio.load(page.body.toString('utf8'));
    const status = $('.bid_status').text().trim().toLowerCase();
    const end = parseIndianDateTime($('.end_date').text().trim());
    return {
      sourceRef: $('.bid_no').text().trim() || null,
      portalStatus: status === 'active' ? 'open' : status === 'closed' ? 'closed' : status === 'cancelled' ? 'cancelled' : status === 'upcoming' ? 'upcoming' : 'unknown',
      closingAt: end.ok ? end.at : null,
    };
  }
}
