import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NicHomeSource } from './nic-home-source';
import { NprocureSource } from '../nprocure/nprocure-source';
import { isPossibleGap } from '../feed-gap';
import { PoliteClient, type RawPage } from '../http';

const FIX = join(__dirname, '..', '..', 'fixtures');
const raw = (body: string | Buffer, status = 200): RawPage => ({ url: 'http://localhost:4100/nic/mahatenders/', status, fetchedAt: new Date(), contentType: 'text/html', body: Buffer.from(body), hash: 'x' });
const file = (f: string) => raw(readFileSync(join(FIX, f)));
const http = new PoliteClient({ userAgent: 't', approvedHosts: ['localhost'], allowPrivateHosts: true });
const nic = new NicHomeSource('mahatenders', 'http://localhost:4100/nic/mahatenders', 'Maharashtra', http);
const guj = new NprocureSource('http://localhost:4100/nprocure', http);
const req = { checkType: 'fast' as const, page: 1 };

describe('NIC home page feed (saved pages)', () => {
  it('reads the latest tenders from the public home page, one page and no search', () => {
    expect(nic.checkHealth(file('nic/home.html'))).toEqual({ ok: true });
    const r = nic.parsePage(file('nic/home.html'));
    expect(r.tenders).toHaveLength(10);
    expect(r.rejectedRows).toHaveLength(0);
    expect(r.nextPage).toBeNull();
    const pmc = r.tenders.find((t) => t.tenderNumber === '2026_PMC_904211_1')!;
    expect(pmc).toMatchObject({ buyer: 'Pune Municipal Corporation', department: 'Information Technology Department', state: 'Maharashtra' });
    // The list cuts titles short; the full title comes from the link.
    expect(pmc.title).toBe('Development of Mobile Application and Web Portal for Citizen Grievance Redressal');
    expect(pmc.documentUrl).toBe('http://localhost:4100/nic/mahatenders/tender/2026_PMC_904211_1/document.pdf');
    expect(nic.planRequests('fast')).toEqual([{ checkType: 'fast', page: 1 }]);
    expect(nic.planRequests('keyword')).toEqual([]);
  });

  it('attaches a change notice row to its tender, with the new closing date', () => {
    const r = nic.parsePage(file('nic/home.html'));
    const nmc = r.tenders.find((t) => t.tenderNumber === '2026_NMC_887302_1')!;
    expect(nmc.changeNoticeUrls).toEqual(['http://localhost:4100/nic/mahatenders/corrigendum/2026_NMC_887302_1/1']);
    expect(r.tenders.filter((t) => t.tenderNumber === '2026_NMC_887302_1')).toHaveLength(1);
  });

  it('the gap check compares the latest-tenders rows only, not the change notice list', () => {
    const html = `<div data-marker="nic-home"><table id="activeTenders"><tr><td><a class="tender-link" href="/t/a">Road works</a><span class="org-chain">PWD||Public Works</span></td><td class="tender-id">A</td><td class="closing-date">12-Jan-2027 03:00 PM</td></tr></table>
      <table id="latestCorrigendum"><tr><td><a class="tender-link" href="/c/b/1">Corrigendum 1: Web portal</a><span class="org-chain">ZP||Rural</span></td><td class="tender-id">B</td><td class="closing-date">14-Jan-2027 03:00 PM</td></tr></table></div>`;
    const r = nic.parsePage(raw(html));
    expect(r.tenders.map((t) => t.tenderNumber)).toEqual(['A', 'B']);
    expect(r.feedRefs).toEqual(['A']);
  });

  it('a change notice for a tender no longer in the feed still records that tender', () => {
    const html = `<div data-marker="nic-home"><table id="activeTenders"><tr><th>Title</th></tr></table>
      <table id="latestCorrigendum"><tr><td><a class="tender-link" href="/nic/mahatenders/corrigendum/2026_X_1_1/1" data-full-title="Web Portal for Zilla Parishad">Corrigendum 1: Web Portal</a>
      <span class="org-chain">Zilla Parishad Satara||Rural Development Department||Satara</span></td><td class="tender-id">2026_X_1_1</td><td class="ref-no">ZP/1</td><td class="closing-date">12-Jan-2027 03:00 PM</td></tr></table></div>`;
    const r = nic.parsePage(raw(html));
    expect(r.tenders).toHaveLength(1);
    expect(r.tenders[0]).toMatchObject({ tenderNumber: '2026_X_1_1', buyer: 'Zilla Parishad Satara', title: 'Web Portal for Zilla Parishad' });
    expect(r.tenders[0]!.changeNoticeUrls).toHaveLength(1);
  });

  it('rejects a row without a closing date instead of guessing one', () => {
    const html = `<div data-marker="nic-home"><table id="activeTenders"><tr><td><a class="tender-link" href="/t/1">Construction of road</a>
      <span class="org-chain">PWD Pune||Public Works Department</span></td><td class="tender-id">2026_PWD_1_1</td><td class="closing-date">To be announced</td></tr></table></div>`;
    const r = nic.parsePage(raw(html));
    expect(r.tenders).toHaveLength(0);
    expect(r.rejectedRows[0]!.reason).toMatch(/closing date/);
  });

  it('EC-07: the full list behind a captcha is detected, never solved', () => {
    expect(nic.checkHealth(file('nic/active-captcha.html'))).toMatchObject({ ok: false, problem: 'captcha' });
    // The home page links to that list; a link alone is not a block.
    expect(nic.checkHealth(file('nic/home.html')).ok).toBe(true);
  });

  it('a changed layout is a failure, not an empty feed', () => {
    expect(nic.checkHealth(raw('<html><body><div id="new-design">Welcome</div></body></html>'))).toMatchObject({ ok: false, problem: 'markers_missing' });
  });
});

describe('possible gap between two feed checks (PRD §4)', () => {
  it('records a gap only when two non-empty checks share no rows', () => {
    expect(isPossibleGap(['a', 'b', 'c'], ['c', 'd'])).toBe(false);
    expect(isPossibleGap(['a', 'b', 'c'], ['d', 'e'])).toBe(true);
    expect(isPossibleGap(null, ['d'])).toBe(false); // first check: nothing to compare with
    expect(isPossibleGap([], ['d'])).toBe(false);
    expect(isPossibleGap(['a'], [])).toBe(false); // zero rows is a run failure, handled elsewhere
  });
});

describe('Gujarat nProcure list (saved pages)', () => {
  it('reads 150 rows a page, the portal total and the next page', () => {
    const r = guj.parsePage(file('nprocure/list-page1.html'), req);
    expect(guj.checkHealth(file('nprocure/list-page1.html'))).toEqual({ ok: true });
    expect(r.tenders).toHaveLength(150);
    expect(r.rejectedRows).toHaveLength(0);
    expect(r.portalTotal).toBeGreaterThan(150);
    expect(r.nextPage).toMatchObject({ page: 2 });
    expect(guj.parsePage(file('nprocure/list-page2.html'), { ...req, page: 2 }).nextPage).toBeNull();
  });

  it('keeps the listed value as paise, and "-" as unknown rather than zero', () => {
    const all = [...guj.parsePage(file('nprocure/list-page1.html'), req).tenders, ...guj.parsePage(file('nprocure/list-page2.html'), { ...req, page: 2 }).tenders];
    const ifms = all.find((t) => t.tenderNumber === '521407')!;
    expect(ifms.listedValue).toEqual({ paise: 24_000_000_00, text: '2,40,00,000.00' });
    expect(ifms).toMatchObject({ buyer: 'Gujarat Urban Development Mission', state: 'Gujarat' });
    const unstated = all.filter((t) => t.listedValue === null);
    expect(unstated.length).toBeGreaterThan(0);
  });
});
