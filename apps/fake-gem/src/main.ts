/**
 * Fake GeM server for development, tests and failure drills (PRD §13: "never run full tests against live portals").
 * Serves a bid listing in the shape of the public GeM listing, bid documents as PDFs, corrigenda,
 * and control endpoints to publish new bids or return captcha, login, empty and error pages.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import pg from 'pg';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { Writer } from './pdf';
import { makeDocx, makeScannedPdf, makeXlsx, makeZip } from './attachments';
import { BIDS, type BidDef } from './bids';
import { corrigendumPdf as stateCorrigendumPdf, detailHtml, liveTenders, nicCaptchaHtml, nicHomeHtml, nprocureListHtml, publishQueued, STATE_PATHS, STATE_TENDERS, tenderPdf, type Portal, type StateState } from './state-portals';

const PORT = Number(process.env.FAKE_GEM_PORT ?? 4100);
const STATE_FILE = resolve(process.env.FAKE_GEM_STATE ?? join(process.cwd(), 'var', 'fake-gem', 'state.json'));
const PAGE_SIZE = 10;
const HOUR = 3_600_000;
const IST = 330 * 60_000;

type Scenario = 'normal' | 'captcha' | 'login' | 'empty' | 'error' | 'slow';
interface Corrigendum { n: number; shiftHours: number; at: string; }
interface State {
  dayStart: string; // IST midnight of the first run; keeps dates stable across restarts
  published: Record<string, string>; // queued bid id → published at
  corrigenda: Record<string, Corrigendum[]>;
  cancelled: string[];
  scenario: Scenario;
  requests: number;
  clockSkewSeconds?: number; // EC-24 drill: the portal's Date header runs ahead or behind
  statePortals?: StateState; // Phase 2 sample portals: queued tenders published so far
  portalScenarios?: Partial<Record<Portal, Scenario>>;
}

function istMidnight(at: Date): Date {
  const t = new Date(at.getTime() + IST);
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - IST);
}

function freshState(): State {
  return { dayStart: istMidnight(new Date()).toISOString(), published: {}, corrigenda: {}, cancelled: [], scenario: 'normal', requests: 0, statePortals: { published: {} }, portalScenarios: {} };
}

let state: State = existsSync(STATE_FILE) ? (JSON.parse(readFileSync(STATE_FILE, 'utf8')) as State) : freshState();
const PORTALS: Portal[] = ['mahatenders', 'nprocure'];

// On a host whose disk is wiped on restart (free Render), the state also lives in PostgreSQL. Without it
// every restart would begin a new demo calendar, shift every sample date and look like a change notice
// on every tender. Writes are queued so they land in order.
const STATE_IN_DB = process.env.FAKE_PORTAL_STATE === 'db';
const statePool = STATE_IN_DB ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 20_000, application_name: 'tender-finder-sample-portal' }) : null;
let dbWrite: Promise<unknown> = Promise.resolve();

function save() {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  if (statePool) {
    const json = JSON.stringify(state);
    dbWrite = dbWrite
      .then(() => statePool.query('insert into fake_portal_state (id, state, updated_at) values (1, $1, now()) on conflict (id) do update set state = excluded.state, updated_at = now()', [json]))
      .catch((e: Error) => console.error(`[fake-gem] could not save state to the database: ${e.message}`));
  }
}

async function loadState() {
  if (statePool) {
    const r = await statePool.query<{ state: State }>('select state from fake_portal_state where id = 1');
    if (r.rows[0]) state = r.rows[0].state;
  }
  state.statePortals ??= { published: {} };
  state.portalScenarios ??= {};
  save();
}

interface LiveBid extends BidDef { start: Date; end: Date; opening: Date; prebid: Date | null; corrigenda: Corrigendum[]; cancelled: boolean; }

function live(b: BidDef): LiveBid | null {
  const base = b.queued ? (state.published[b.id] ? new Date(state.published[b.id]!) : null) : new Date(state.dayStart);
  if (!base) return null;
  const corr = state.corrigenda[b.id] ?? [];
  const shift = corr.reduce((s, c) => s + c.shiftHours, 0);
  const start = new Date(base.getTime() + (b.queued ? 0 : b.startH * HOUR));
  const end = new Date(base.getTime() + (b.endH + shift) * HOUR);
  return {
    ...b, start, end, opening: new Date(end.getTime() + HOUR / 2), corrigenda: corr, cancelled: state.cancelled.includes(String(b.id)),
    prebid: b.prebidH !== undefined ? new Date(base.getTime() + b.prebidH * HOUR) : null,
  };
}

function allLive(): LiveBid[] {
  return BIDS.map(live).filter((b): b is LiveBid => !!b);
}

// GeM shows IST as "21-08-2026 11:00 AM" in the list and "21-08-2026 11:00:00" in documents.
function ist(at: Date) {
  const t = new Date(at.getTime() + IST);
  const p = (n: number) => String(n).padStart(2, '0');
  return { d: `${p(t.getUTCDate())}-${p(t.getUTCMonth() + 1)}-${t.getUTCFullYear()}`, h: t.getUTCHours(), m: p(t.getUTCMinutes()) };
}
const listDate = (at: Date) => {
  const x = ist(at);
  const h12 = x.h % 12 === 0 ? 12 : x.h % 12;
  return `${x.d} ${String(h12).padStart(2, '0')}:${x.m} ${x.h < 12 ? 'AM' : 'PM'}`;
};
const docDate = (at: Date) => {
  const x = ist(at);
  return `${x.d} ${String(x.h).padStart(2, '0')}:${x.m}:00`;
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function listingHtml(url: URL): string {
  const now = Date.now();
  const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
  const type = url.searchParams.get('bid_type');
  const q = (url.searchParams.get('q') ?? '').toLowerCase().trim();
  let bids = allLive().filter((b) => b.end.getTime() > now && !b.cancelled);
  if (type === 'service') bids = bids.filter((b) => b.bidType === 'service' || b.bidType === 'custom');
  else if (type) bids = bids.filter((b) => b.bidType === type);
  if (q) bids = bids.filter((b) => `${b.listTitle} ${b.fullTitle}`.toLowerCase().includes(q));
  bids.sort((a, b) => b.start.getTime() - a.start.getTime()); // newest start date first (future starts come first)
  const total = state.scenario === 'empty' ? 0 : bids.length;
  const rows = state.scenario === 'empty' ? [] : bids.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const cards = rows
    .map((b) => `
    <div class="card bid-card" data-bid-id="${b.id}">
      <div class="block_header">
        <p class="bid_no pull-left">BID NO: <a class="bid_no_hover" href="/showbidDocument/${b.id}">${b.bidNumber}</a></p>
        ${b.raNumber ? `<p class="ra_no pull-left">RA NO: <a class="ra_no_hover" href="/showradocumentPdf/${b.id}">${b.raNumber}</a></p>` : ''}
      </div>
      <div class="card-body">
        <div class="col-md-4">
          <div class="row"><strong>Items:</strong> <a data-toggle="popover" data-content="${esc(b.fullTitle)}" class="bid-items">${esc(b.listTitle)}</a></div>
          <div class="row"><strong>Quantity:</strong> <span class="bid-qty">${b.quantity}</span></div>
          <div class="row"><strong>Bid Type:</strong> <span class="bid-type">${b.bidType}</span></div>
        </div>
        <div class="col-md-5">
          <div class="row"><strong>Department Name And Address:</strong></div>
          <div class="row bid-dept"><span class="ministry">${esc(b.ministry)}</span><br><span class="department">${esc(b.department)}</span><br><span class="organisation">${esc(b.organisation)}</span><br><span class="office">${esc(b.office)}, ${esc(b.state)}</span></div>
        </div>
        <div class="col-md-3">
          <div class="row"><strong>Start Date:</strong> <span class="start_date">${listDate(b.start)}</span></div>
          <div class="row"><strong>End Date:</strong> <span class="end_date">${listDate(b.end)}</span></div>
        </div>
        ${b.corrigenda.length ? `<a class="corrigendum-link" href="/showCorrigendum/${b.id}/${b.corrigenda.length}">View Corrigendum/Representation</a>` : ''}
      </div>
    </div>`)
    .join('\n');
  const from = total ? (page - 1) * PAGE_SIZE + 1 : 0;
  const to = Math.min(page * PAGE_SIZE, total);
  const next = to < total ? `<a class="page-link next" href="?${new URLSearchParams({ ...Object.fromEntries(url.searchParams), page: String(page + 1) })}">Next</a>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>All Bids | GeM (sample server)</title></head>
<body><div id="pagi_content" data-marker="gem-bid-list">
<div class="pos-top"><span id="totalRecords" data-total="${total}">Showing ${from} to ${to} of ${total} records</span></div>
<div id="bidCard">${cards}</div>
<div class="pagination">${next}</div>
</div></body></html>`;
}

function blockedHtml(kind: 'captcha' | 'login') {
  return kind === 'captcha'
    ? `<!doctype html><html><head><title>GeM</title></head><body><form id="captchaForm"><p>Please enter the captcha shown below to continue.</p><img src="/captcha.png" alt="captcha"><input name="captcha_code"></form></body></html>`
    : `<!doctype html><html><head><title>Login | GeM</title></head><body><form id="loginForm" action="/login" method="post"><label>User ID <input name="username"></label><label>Password <input type="password" name="password"></label><button>Login</button></form></body></html>`;
}

// ---------- PDF documents ----------

async function bidPdf(b: LiveBid): Promise<Uint8Array> {
  if (b.brokenDoc) return new TextEncoder().encode('%PDF-1.4\n% damaged upload, truncated by the buyer\n1 0 obj << /Type /Catalog');
  const doc = await PDFDocument.create();
  doc.setTitle(`Bid Document ${b.bidNumber}`);
  doc.setProducer('fake-gem sample server');
  // Fixed dates keep the bytes (and hash) stable unless the content changes.
  doc.setCreationDate(new Date(state.dayStart));
  doc.setModificationDate(new Date(state.dayStart));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w = new Writer(doc, font, bold, `Bid Number: ${b.bidNumber}   |   GeM Bid Document (sample)`);
  w.heading('Bid Details');
  w.field('Bid Number', b.bidNumber);
  w.field('Dated', docDate(b.start).slice(0, 10));
  // Corrigenda change the closing date on the portal; the original document keeps the original date (EC-23).
  const originalEnd = new Date(b.end.getTime() - b.corrigenda.reduce((s, c) => s + c.shiftHours, 0) * HOUR);
  w.field('Bid End Date/Time', docDate(originalEnd));
  w.field('Bid Opening Date/Time', docDate(new Date(originalEnd.getTime() + HOUR / 2)));
  w.field('Bid Offer Validity (From End Date)', '90 (Days)');
  w.field('Ministry/State Name', b.ministry);
  w.field('Department Name', b.department);
  w.field('Organisation Name', b.organisation);
  w.field('Office Name', `${b.office}, ${b.state}`);
  w.field('Total Quantity', String(b.quantity));
  w.field('Item Category', b.fullTitle);
  if (b.contractMonths) w.field('Contract Period', b.contractMonths % 12 === 0 ? `${b.contractMonths / 12} Year(s)` : `${b.contractMonths} Month(s)`);
  w.field('Minimum Average Annual Turnover of the bidder (For 3 Years)', b.turnoverLakh !== undefined ? `${b.turnoverLakh} Lakh (s)` : 'Not Applicable');
  w.field('Years of Past Experience Required for same/similar service', b.experienceYears !== undefined ? `${b.experienceYears} Year (s)` : 'Not Applicable');
  w.field('MSE Relaxation for Years Of Experience and Turnover', b.mse ?? 'No');
  w.field('Startup Relaxation for Years Of Experience and Turnover', b.startup ?? 'No');
  w.field('Document required from seller', (b.documentsRequired ?? ['Not specified']).join(', '));
  w.field('Bid to RA enabled', b.raNumber ? 'Yes' : 'No');
  w.field('Type of Bid', b.bidType === 'service' || b.bidType === 'custom' ? 'Two Packet Bid' : 'Single Packet Bid');
  if (b.limited) w.field('Bid Type', 'Limited Tender (invited sellers only)');
  w.field('Estimated Bid Value', b.valueRupees !== undefined ? String(b.valueRupees) : 'Refer to bid document');
  w.field('Evaluation Method', 'Total value wise evaluation');
  if (b.prebid) {
    w.field('Pre Bid Date and Time', docDate(b.prebid));
    w.field('Pre Bid Venue', `${b.organisation}, ${b.office} (also online)`);
  }
  w.heading('EMD Detail');
  if (b.emdRupees === 'nil' || b.emdRupees === undefined) w.field('Required', 'No');
  else {
    w.field('Required', 'Yes');
    w.field('EMD Amount', String(b.emdRupees));
  }
  w.field('MSE Exemption for EMD', b.mseEmdExempt ?? 'No');
  if (b.epbgPercent) {
    w.heading('ePBG Detail');
    w.field('ePBG Percentage(%)', b.epbgPercent.toFixed(2));
    w.field('Duration of ePBG required (Months)', String((b.contractMonths ?? 12) + 2));
  }
  w.newPage();
  w.heading('Scope of Work');
  for (const p of b.scope) w.para(p);
  if (b.atc?.length) {
    w.heading('Buyer Added Bid Specific Terms and Conditions');
    b.atc.forEach((t, i) => w.para(`${i + 1}. ${t.replace('{{attachment}}', attachmentUrl(b))}`));
  }
  w.heading('Disclaimer');
  w.para('The bidder shall submit a declaration that it has not been blacklisted by any Central or State Government department or PSU.');
  return doc.save({ useObjectStreams: false });
}

function attachmentUrl(b: BidDef): string {
  return b.attachment ? `http://localhost:${PORT}/resources/upload/${b.id}/${b.attachment.file}` : '';
}

/** EC-27: the ZIP a buyer attaches, holding the real scope (Word) and the BOQ (Excel). */
function attachmentZip(b: BidDef): Uint8Array {
  const a = b.attachment!;
  return makeZip({
    'Scope of Work.docx': makeDocx(a.scope),
    'BOQ.xlsx': makeXlsx([{ name: 'BOQ', rows: a.boq }]),
  });
}

async function corrigendumPdf(b: LiveBid, n: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date(state.dayStart));
  doc.setModificationDate(new Date(state.dayStart));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w = new Writer(doc, font, bold, `Corrigendum ${n} to ${b.bidNumber}`);
  const upTo = b.corrigenda.slice(0, n);
  const before = new Date(b.end.getTime() - b.corrigenda.slice(n - 1).reduce((s, c) => s + c.shiftHours, 0) * HOUR);
  const after = new Date(before.getTime() + upTo[n - 1]!.shiftHours * HOUR);
  w.heading(`Corrigendum No. ${n}`);
  w.field('Bid Number', b.bidNumber);
  w.field('Corrigendum Date', docDate(new Date(upTo[n - 1]!.at)));
  w.para('The following changes have been made to the bid. All other terms and conditions remain unchanged.');
  w.field('Bid End Date/Time', `${docDate(after)} (earlier ${docDate(before)})`);
  w.field('Bid Opening Date/Time', `${docDate(new Date(after.getTime() + HOUR / 2))}`);
  return doc.save({ useObjectStreams: false });
}

// ---------- Phase 2 sample portals ----------

async function statePortalPage(res: ServerResponse, path: string, url: URL) {
  const portal: Portal = path.startsWith(STATE_PATHS.MAHA) ? 'mahatenders' : 'nprocure';
  const base = portal === 'mahatenders' ? STATE_PATHS.MAHA : STATE_PATHS.GUJ;
  const rest = path.slice(base.length) || '/';
  const scenario = state.portalScenarios![portal] ?? 'normal';
  if (scenario === 'error') return send(res, 503, '<html><body>Service Unavailable</body></html>');
  if (scenario === 'captcha') return send(res, 200, nicCaptchaHtml());
  if (scenario === 'login') return send(res, 200, blockedHtml('login'));
  const dayStart = new Date(state.dayStart);
  const tenders = scenario === 'empty' ? [] : liveTenders(state.statePortals!, dayStart, portal);
  const find = (id: string) => liveTenders(state.statePortals!, dayStart, portal).find((t) => t.id === id);
  if (rest === '/robots.txt') return send(res, 200, `User-agent: *\nAllow: ${base}/\nDisallow: ${base}/active\nCrawl-delay: 2\n`, 'text/plain');
  if (portal === 'mahatenders') {
    if (rest === '/' || rest === '/home') return send(res, 200, nicHomeHtml(tenders));
    if (rest === '/active') return send(res, 200, nicCaptchaHtml()); // the full list always asks for a captcha
  } else if (rest === '/tenders') {
    return send(res, 200, nprocureListHtml(tenders, Math.max(1, Number(url.searchParams.get('page') ?? 1))));
  }
  let m: RegExpMatchArray | null;
  if ((m = rest.match(/^\/tender\/([\w-]+)\/document\.pdf$/))) {
    const t = find(m[1]!);
    return t ? send(res, 200, await tenderPdf(t, dayStart), 'application/pdf') : send(res, 404, 'Not Found', 'text/plain');
  }
  if ((m = rest.match(/^\/(?:tender\/([\w-]+)\/corrigendum|corrigendum\/([\w-]+))\/1$/))) {
    const t = find(m[1] ?? m[2]!);
    return t?.corrigendumShiftH ? send(res, 200, await stateCorrigendumPdf(t, dayStart), 'application/pdf') : send(res, 404, 'Not Found', 'text/plain');
  }
  if ((m = rest.match(/^\/tender\/([\w-]+)$/))) {
    const t = find(m[1]!);
    return send(res, t ? 200 : 404, detailHtml(t, portal, false));
  }
  return send(res, 404, 'Not Found', 'text/plain');
}

// ---------- HTTP ----------

function send(res: ServerResponse, status: number, body: string | Uint8Array, type = 'text/html; charset=utf-8') {
  const date = new Date(Date.now() + (state.clockSkewSeconds ?? 0) * 1000).toUTCString();
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'access-control-allow-origin': '*', date });
  res.end(body);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try {
    return chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function byNumberOrId(v: unknown): LiveBid | undefined {
  return allLive().find((b) => b.bidNumber === v || String(b.id) === String(v));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const path = url.pathname;
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST' });
      return res.end();
    }
    // ----- control endpoints (demo + failure drills) -----
    if (path === '/__control/state') {
      const queued = BIDS.filter((b) => b.queued && !state.published[b.id]).map((b) => ({ id: b.id, bidNumber: b.bidNumber, title: b.fullTitle }));
      const statePortals = Object.fromEntries(PORTALS.map((p) => [p, {
        scenario: state.portalScenarios![p] ?? 'normal',
        open: liveTenders(state.statePortals!, new Date(state.dayStart), p).length,
        queued: STATE_TENDERS.filter((t) => t.portal === p && t.queued && !state.statePortals!.published[`${p}:${t.id}`]).length,
      }]));
      return send(res, 200, JSON.stringify({ scenario: state.scenario, requests: state.requests, dayStart: state.dayStart, queued, corrigenda: state.corrigenda, cancelled: state.cancelled, statePortals }), 'application/json');
    }
    if (path === '/__control/publish' && req.method === 'POST') {
      const next = BIDS.find((b) => b.queued && !state.published[b.id]);
      if (!next) return send(res, 409, JSON.stringify({ error: 'No queued bids left. Reset to start again.' }), 'application/json');
      state.published[next.id] = new Date().toISOString();
      save();
      return send(res, 200, JSON.stringify({ published: next.bidNumber, title: next.fullTitle }), 'application/json');
    }
    if (path === '/__control/scenario' && req.method === 'POST') {
      const body = await readJson(req);
      const mode = String(body.mode ?? 'normal') as Scenario;
      if (!['normal', 'captcha', 'login', 'empty', 'error', 'slow'].includes(mode)) return send(res, 400, '{"error":"unknown mode"}', 'application/json');
      const portal = body.portal ? String(body.portal) : 'gem';
      if (portal === 'gem') state.scenario = mode;
      else if (PORTALS.includes(portal as Portal)) state.portalScenarios![portal as Portal] = mode;
      else return send(res, 400, '{"error":"unknown portal"}', 'application/json');
      save();
      return send(res, 200, JSON.stringify({ portal, scenario: mode }), 'application/json');
    }
    // Phase 2 portals: publish the next N queued tenders. Publishing more than 10 between two checks of the
    // NIC home page replaces every row, which is the "possible gap" the connector must record.
    if (path === '/__control/state-publish' && req.method === 'POST') {
      const body = await readJson(req);
      const portal = String(body.portal ?? '') as Portal;
      if (!PORTALS.includes(portal)) return send(res, 400, '{"error":"portal must be mahatenders or nprocure"}', 'application/json');
      const published = publishQueued(state.statePortals!, portal, Math.max(1, Number(body.count ?? 1)));
      save();
      if (!published.length) return send(res, 409, JSON.stringify({ error: 'No queued tenders left for this portal. Reset to start again.' }), 'application/json');
      return send(res, 200, JSON.stringify({ portal, published: published.map((t) => ({ id: t.id, title: t.title })) }), 'application/json');
    }
    if (path === '/__control/clock' && req.method === 'POST') {
      const body = await readJson(req);
      state.clockSkewSeconds = Number(body.skewSeconds ?? 0);
      save();
      return send(res, 200, JSON.stringify({ clockSkewSeconds: state.clockSkewSeconds }), 'application/json');
    }
    if (path === '/__control/corrigendum' && req.method === 'POST') {
      const body = await readJson(req);
      const b = byNumberOrId(body.bid);
      if (!b) return send(res, 404, '{"error":"bid not found"}', 'application/json');
      const shiftHours = Number(body.shiftHours ?? 72);
      const list = (state.corrigenda[b.id] ??= []);
      list.push({ n: list.length + 1, shiftHours, at: new Date().toISOString() });
      save();
      return send(res, 200, JSON.stringify({ bid: b.bidNumber, corrigendum: list.length, shiftHours }), 'application/json');
    }
    if (path === '/__control/cancel' && req.method === 'POST') {
      const body = await readJson(req);
      const b = byNumberOrId(body.bid);
      if (!b) return send(res, 404, '{"error":"bid not found"}', 'application/json');
      if (!state.cancelled.includes(String(b.id))) state.cancelled.push(String(b.id));
      save();
      return send(res, 200, JSON.stringify({ cancelled: b.bidNumber }), 'application/json');
    }
    if (path === '/__control/reset' && req.method === 'POST') {
      state = freshState();
      save();
      return send(res, 200, '{"reset":true}', 'application/json');
    }

    // ----- portal pages -----
    state.requests++;
    if (path.startsWith(STATE_PATHS.MAHA) || path.startsWith(STATE_PATHS.GUJ)) return await statePortalPage(res, path, url);
    if (path === '/robots.txt') return send(res, 200, 'User-agent: *\nAllow: /all-bids\nAllow: /showbidDocument\nCrawl-delay: 2\n', 'text/plain');
    if (state.scenario === 'error') return send(res, 503, '<html><body>Service Unavailable</body></html>');
    if (state.scenario === 'slow') await new Promise((r) => setTimeout(r, 35_000));
    if (path === '/all-bids') {
      if (state.scenario === 'captcha') return send(res, 200, blockedHtml('captcha'));
      if (state.scenario === 'login') return send(res, 200, blockedHtml('login'));
      return send(res, 200, listingHtml(url));
    }
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/showbidDocument\/(\d+)$/)) || (m = path.match(/^\/showradocumentPdf\/(\d+)$/))) {
      const b = byNumberOrId(m[1]);
      if (!b) return send(res, 404, 'Not Found', 'text/plain');
      const pdf = await bidPdf(b);
      return send(res, 200, b.scanned ? await makeScannedPdf(pdf, 90) : pdf, 'application/pdf');
    }
    if ((m = path.match(/^\/resources\/upload\/(\d+)\/([\w.-]+)$/))) {
      const b = byNumberOrId(m[1]);
      if (!b?.attachment || b.attachment.file !== m[2]) return send(res, 404, 'Not Found', 'text/plain');
      return send(res, 200, attachmentZip(b), 'application/zip');
    }
    if ((m = path.match(/^\/showCorrigendum\/(\d+)\/(\d+)$/))) {
      const b = byNumberOrId(m[1]);
      const n = Number(m[2]);
      if (!b || n < 1 || n > b.corrigenda.length) return send(res, 404, 'Not Found', 'text/plain');
      return send(res, 200, await corrigendumPdf(b, n), 'application/pdf');
    }
    if ((m = path.match(/^\/bid\/(.+)$/))) {
      const b = byNumberOrId(decodeURIComponent(m[1]!));
      if (!b) return send(res, 404, '<html><body>Bid not found</body></html>');
      const status = b.cancelled ? 'Cancelled' : b.end.getTime() < Date.now() ? 'Closed' : b.start.getTime() > Date.now() ? 'Upcoming' : 'Active';
      return send(res, 200, `<!doctype html><html><body><div data-marker="gem-bid-detail"><span class="bid_no">${b.bidNumber}</span><span class="bid_status">${status}</span><span class="end_date">${listDate(b.end)}</span></div></body></html>`);
    }
    if (path === '/') return send(res, 200, '<html><body><h1>Fake GeM sample server</h1><p><a href="/all-bids?bid_type=service">Service bids</a></p></body></html>');
    return send(res, 404, 'Not Found', 'text/plain');
  } catch (e) {
    console.error(e);
    return send(res, 500, 'Internal error', 'text/plain');
  }
});

loadState()
  .then(() => server.listen(PORT, () => console.log(`fake-gem listening on http://localhost:${PORT} (scenario: ${state.scenario}, state: ${STATE_IN_DB ? 'database' : STATE_FILE})`)))
  .catch((e: Error) => {
    console.error(`[fake-gem] could not load state: ${e.message}`);
    process.exit(1);
  });
