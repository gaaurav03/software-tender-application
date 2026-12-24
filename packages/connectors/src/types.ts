import type { RawPage } from './http';

/** The connector contract from PRD §12. Portal-specific details stay inside each connector's folder. */

export interface PageRequest {
  checkType: 'fast' | 'keyword' | 'nightly' | 'catchup' | 'manual';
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
}

export interface ParseResult {
  tenders: ListedTender[];
  rejectedRows: { reason: string; raw: string }[];
  portalTotal: number | null;
  nextPage: PageRequest | null;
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
  fetchPage(request: PageRequest): Promise<RawPage>;
  parsePage(page: RawPage, request: PageRequest): ParseResult; // no network, easy to test
  fetchDetail(ref: TenderRef): Promise<RawPage>;
  parseDetail(page: RawPage): TenderDetail; // no network, easy to test
  checkHealth(page: RawPage): HealthResult; // captcha, login, layout change
  fetchDocument(url: string): Promise<RawPage>;
}
