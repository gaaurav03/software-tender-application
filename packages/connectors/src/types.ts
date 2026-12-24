import type { RawPage } from './http';

/** The connector contract from PRD §12. Portal-specific details stay inside each connector's folder. */

export type CheckType = 'fast' | 'keyword' | 'nightly' | 'catchup' | 'manual';

export interface PageRequest {
  checkType: CheckType;
  page: number;
  bidType?: 'service' | 'product' | 'custom' | 'boq' | null;
  keyword?: string | null;
}

export interface TenderRef {
  sourceRef: string;
  url: string | null;
}

export interface ListedTender {
  sourceRef: string; // the portal's own id, unique per source
  tenderNumber: string;
  parentNumber: string | null; // for reverse auctions: the original bid number
  isReverseAuction: boolean;
  title: string; // as listed (may be cut short)
  fullTitle: string | null;
  buyer: string;
  department: string | null;
  ministry: string | null;
  office: string | null;
  state: string | null;
  bidType: string | null;
  quantity: number | null;
  startAt: Date | null;
  closingAt: Date;
  closingTimeStated: boolean;
  url: string; // the portal page for people
  documentUrl: string | null;
  changeNoticeUrls: string[];
  /** Some lists show an estimated value (Gujarat nProcure). Saved as evidence; a document value outranks it. */
  listedValue?: { paise: number; text: string } | null;
}

export interface ParseResult {
  tenders: ListedTender[];
  rejectedRows: { reason: string; raw: string }[];
  portalTotal: number | null;
  nextPage: PageRequest | null;
  /**
   * For a feed: the rows of the rolling "latest" list that the gap check compares. A home page's change
   * notice list rolls over on its own, so a notice seen in both checks does not mean the tender list overlapped.
   */
  feedRefs?: string[];
}

export interface TenderDetail {
  sourceRef: string | null;
  portalStatus: 'upcoming' | 'open' | 'closed' | 'cancelled' | 'unknown';
  closingAt: Date | null;
}

export type HealthProblem = 'captcha' | 'login' | 'markers_missing' | 'blocked';
export type HealthResult = { ok: true } | { ok: false; problem: HealthProblem; message: string };

export interface TenderSource {
  readonly id: string;
  /**
   * 'paged': a full list, read until the stop rule. 'feed': a short public list (a NIC home page shows the
   * latest 10) that can be replaced between checks; two checks with no rows in common record a possible gap.
   */
  readonly listing: 'paged' | 'feed';
  /** The pages to start from for one check. Search terms come from the rules; portals without search ignore them. */
  planRequests(checkType: CheckType, searchTerms: string[]): PageRequest[];
  fetchPage(request: PageRequest): Promise<RawPage>;
  parsePage(page: RawPage, request: PageRequest): ParseResult; // no network, easy to test
  fetchDetail(ref: TenderRef): Promise<RawPage>;
  parseDetail(page: RawPage): TenderDetail; // no network, easy to test
  checkHealth(page: RawPage): HealthResult; // captcha, login, layout change
  fetchDocument(url: string): Promise<RawPage>;
}
