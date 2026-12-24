import * as cheerio from 'cheerio';
import { parseIndianDateTime } from '@tf/domain';
import type { PoliteClient, RawPage } from '../http';
import type { CheckType, HealthResult, ListedTender, PageRequest, ParseResult, TenderDetail, TenderRef, TenderSource } from '../types';

/**
 * NIC (GePNIC) state portal: public home page feed only (PRD §4 "Approach for NIC portals", step 1).
 * The home page shows the latest 10 tenders and the latest 10 change notices without a captcha; the full
 * Active Tenders list asks for a captcha, so this connector never requests it. Selectors stay in this file.
 * See README.md in this folder.
 */
export const NIC_SELECTORS = {
  homeMarker: '[data-marker="nic-home"]',
  detailMarker: '[data-marker="nic-tender-detail"]',
  tenderRows: '#activeTenders tr',
  changeRows: '#latestCorrigendum tr',
  link: 'a.tender-link',
  orgChain: '.org-chain',
  tenderId: '.tender-id',
  refNo: '.ref-no',
  closing: '.closing-date',
  status: '.tender-status',
} as const;

export class NicHomeSource implements TenderSource {
  readonly listing = 'feed' as const;
  /**
   * @param id the source id, one per state portal (for example "mahatenders")
   * @param state the state the portal belongs to, stored on each tender
   */
  constructor(readonly id: string, private baseUrl: string, private state: string, private http: PoliteClient) {}

  private url(path: string) {
    return new URL(path, this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`).toString();
  }

  /** One page, whatever the check: the home page is the only public list. Search is not used. */
  planRequests(checkType: CheckType): PageRequest[] {
    return checkType === 'keyword' ? [] : [{ checkType, page: 1 }];
  }

  fetchPage() {
    return this.http.get(this.url(''), 'page');
  }

  fetchDetail(ref: TenderRef) {
    return this.http.get(ref.url ?? this.url(`tender/${encodeURIComponent(ref.sourceRef)}`), 'page');
  }

  fetchDocument(url: string) {
    return this.http.get(new URL(url, this.baseUrl).toString(), 'document');
  }

  checkHealth(page: RawPage): HealthResult {
    const html = page.body.toString('utf8');
    const $ = cheerio.load(html);
    // The home page itself links to the captcha-protected list; only a captcha form means we were blocked.
    if ($('form#captchaForm, input[name="captchaText"]').length || /enter the characters shown/i.test($('body').text())) {
      return { ok: false, problem: 'captcha', message: 'The portal returned a captcha page' };
    }
    if ($('input[type="password"]').length) return { ok: false, problem: 'login', message: 'The portal returned a login page' };
    if (!$(NIC_SELECTORS.homeMarker).length && !$(NIC_SELECTORS.detailMarker).length) {
      return { ok: false, problem: 'markers_missing', message: 'Known page markers are missing; the layout may have changed' };
    }
    return { ok: true };
  }

  parsePage(page: RawPage): ParseResult {
    const $ = cheerio.load(page.body.toString('utf8'));
    const rejectedRows: ParseResult['rejectedRows'] = [];
    const byId = new Map<string, ListedTender>();

    const read = (el: Parameters<typeof $>[0], kind: 'tender' | 'change') => {
      const r = $(el);
      if (r.find('th').length) return; // header row
      const raw = r.text().replace(/\s+/g, ' ').trim().slice(0, 500);
      const a = r.find(NIC_SELECTORS.link).first();
      const id = r.find(NIC_SELECTORS.tenderId).text().trim();
      const chain = r.find(NIC_SELECTORS.orgChain).text().split('||').map((s) => s.trim());
      const fullTitle = a.attr('data-full-title')?.trim() || null;
      const title = (fullTitle ?? a.text().replace(/^Corrigendum\s+\d+:\s*/i, '')).trim();
      const buyer = chain[0] ?? '';
      // A record needs a tender number, title, buyer and closing date (PRD §5 step 3).
      if (!id) return void rejectedRows.push({ reason: 'missing tender id', raw });
      if (!title) return void rejectedRows.push({ reason: 'missing title', raw });
      if (!buyer) return void rejectedRows.push({ reason: 'missing buyer', raw });
      const end = parseIndianDateTime(r.find(NIC_SELECTORS.closing).text().trim());
      if (!end.ok) return void rejectedRows.push({ reason: `closing date: ${end.reason}`, raw });
      const href = a.attr('href');
      const existing = byId.get(id);
      if (kind === 'change') {
        // A change notice row carries the new closing date. It also reveals a tender the feed may have dropped.
        const notice = href ? new URL(href, this.baseUrl).toString() : null;
        if (existing) {
          if (notice && !existing.changeNoticeUrls.includes(notice)) existing.changeNoticeUrls.push(notice);
          existing.closingAt = end.at;
          existing.closingTimeStated = end.timeStated;
          return;
        }
        byId.set(id, this.listed(id, title, fullTitle, chain, end, null, notice ? [notice] : []));
        return;
      }
      if (existing) return; // EC-02: the same tender twice on one page
      byId.set(id, this.listed(id, title, fullTitle, chain, end, href ?? null, []));
    };
    $(NIC_SELECTORS.tenderRows).each((_, el) => read(el, 'tender'));
    const feedRefs = [...byId.keys()];
    $(NIC_SELECTORS.changeRows).each((_, el) => read(el, 'change'));
    // A feed has no total and no next page: the gap check in the collector covers what it cannot show.
    return { tenders: [...byId.values()], rejectedRows, portalTotal: null, nextPage: null, feedRefs };
  }

  private listed(id: string, title: string, fullTitle: string | null, chain: string[], end: { at: Date; timeStated: boolean }, href: string | null, notices: string[]): ListedTender {
    const detail = href ? new URL(href, this.baseUrl).toString() : this.url(`tender/${encodeURIComponent(id)}`);
    return {
      sourceRef: id,
      tenderNumber: id,
      parentNumber: null,
      isReverseAuction: false,
      title: fullTitle ?? title,
      fullTitle,
      buyer: chain[0]!,
      department: chain[1] || null,
      ministry: this.state,
      office: chain[2] || null,
      state: this.state,
      bidType: null,
      quantity: null,
      startAt: null,
      closingAt: end.at,
      closingTimeStated: end.timeStated,
      url: detail,
      documentUrl: this.url(`tender/${encodeURIComponent(id)}/document.pdf`),
      changeNoticeUrls: notices,
    };
  }

  parseDetail(page: RawPage): TenderDetail {
    if (page.status === 404) return { sourceRef: null, portalStatus: 'unknown', closingAt: null };
    const $ = cheerio.load(page.body.toString('utf8'));
    const status = $(NIC_SELECTORS.status).text().trim().toLowerCase();
    const end = parseIndianDateTime($(NIC_SELECTORS.closing).text().trim());
    return {
      sourceRef: $(NIC_SELECTORS.tenderId).text().trim() || null,
      portalStatus: status === 'active' ? 'open' : status === 'closed' ? 'closed' : status === 'cancelled' ? 'cancelled' : 'unknown',
      closingAt: end.ok ? end.at : null,
    };
  }
}
