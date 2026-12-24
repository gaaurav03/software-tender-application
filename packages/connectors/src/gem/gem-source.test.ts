import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GemSource } from './gem-source';
import { PoliteClient, type RawPage } from '../http';

const FIX = join(__dirname, '..', '..', 'fixtures', 'gem');
const page = (file: string, status = 200): RawPage => {
  const body = readFileSync(join(FIX, file));
  return { url: 'http://localhost:4100/all-bids', status, fetchedAt: new Date(), contentType: 'text/html', body, hash: 'x' };
};
const gem = new GemSource('http://localhost:4100', new PoliteClient({ userAgent: 't', approvedHosts: ['localhost'], allowPrivateHosts: true }));
const req = { checkType: 'fast' as const, page: 1, bidType: 'service' as const };

describe('GeM connector (saved pages)', () => {
  it('parses a normal listing page', () => {
    const r = gem.parsePage(page('listing-page1.html'), req);
    expect(gem.checkHealth(page('listing-page1.html'))).toEqual({ ok: true });
    expect(r.tenders).toHaveLength(10);
    expect(r.rejectedRows).toHaveLength(0);
    expect(r.portalTotal).toBeGreaterThan(10);
    expect(r.nextPage).toMatchObject({ page: 2 });
    const t = r.tenders[0]!;
    expect(t.tenderNumber).toMatch(/^GEM\/2026\/[BR]\/\d+$/);
    expect(t.closingAt).toBeInstanceOf(Date);
    expect(t.buyer.length).toBeGreaterThan(3);
  });
  it('EC-03: the first row can have a future start date', () => {
    const r = gem.parsePage(page('listing-page1.html'), req);
    expect(r.tenders[0]!.startAt!.getTime()).toBeGreaterThan(r.tenders[1]!.startAt!.getTime());
  });
  it('EC-04: reverse auction rows carry the original bid number', () => {
    const all = [...gem.parsePage(page('listing-page1.html'), req).tenders, ...gem.parsePage(page('listing-last.html'), req).tenders];
    const ra = all.find((t) => t.isReverseAuction);
    expect(ra?.tenderNumber).toMatch(/\/R\//);
    expect(ra?.parentNumber).toMatch(/\/B\//);
  });
  it('EC-12: keeps Hindi titles as Unicode', () => {
    const all = [...gem.parsePage(page('listing-page1.html'), req).tenders, ...gem.parsePage(page('listing-last.html'), req).tenders];
    expect(all.some((t) => /[\u0900-\u097F]/.test(t.title))).toBe(true);
  });
  it('the last page has no next page', () => {
    expect(gem.parsePage(page('listing-last.html'), { ...req, page: 3 }).nextPage).toBeNull();
  });
  it('EC-06: an empty page parses to zero rows with healthy markers (the run decides it is a failure)', () => {
    expect(gem.checkHealth(page('empty.html'))).toEqual({ ok: true });
    expect(gem.parsePage(page('empty.html'), req)).toMatchObject({ tenders: [], portalTotal: 0 });
  });
  it('EC-07: captcha and login pages returned with status 200 are detected', () => {
    expect(gem.checkHealth(page('captcha.html'))).toMatchObject({ ok: false, problem: 'captcha' });
    expect(gem.checkHealth(page('login.html'))).toMatchObject({ ok: false, problem: 'login' });
  });
  it('a changed layout is detected by missing markers', () => {
    expect(gem.checkHealth(page('changed-layout.html'))).toMatchObject({ ok: false, problem: 'markers_missing' });
  });
  it('rejects rows missing required fields instead of storing them', () => {
    const html = Buffer.from('<div data-marker="gem-bid-list"><div class="bid-card"><p class="bid_no"><a>GEM/2026/B/1</a></p><a class="bid-items">X service</a><div class="bid-dept"><span class="organisation">Org</span></div><span class="end_date">not a date</span></div></div>');
    const r = gem.parsePage({ ...page('empty.html'), body: html }, req);
    expect(r.tenders).toHaveLength(0);
    expect(r.rejectedRows[0]!.reason).toMatch(/closing date/);
  });
});

describe('polite HTTP client', () => {
  it('downloads only from approved hosts and blocks private addresses', async () => {
    const strict = new PoliteClient({ userAgent: 't', approvedHosts: ['bidplus.gem.gov.in'], allowPrivateHosts: false });
    await expect(strict.assertAllowed('http://evil.example.com/x.pdf')).rejects.toThrow(/not approved/);
    await expect(strict.assertAllowed('file:///etc/passwd')).rejects.toThrow(/Scheme/);
    const local = new PoliteClient({ userAgent: 't', approvedHosts: ['127.0.0.1'], allowPrivateHosts: false });
    await expect(local.assertAllowed('http://127.0.0.1/x')).rejects.toThrow(/Private network/);
  });
});
