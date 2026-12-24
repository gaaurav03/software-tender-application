/**
 * Sample state portals for the Phase 2 connectors (PRD §4, §14):
 *  - Maharashtra on NIC software: the public home page shows the latest 10 tenders and 10 change notices;
 *    the full Active Tenders list asks for a captcha (as observed on 24 Dec 2026).
 *  - Gujarat nProcure: a public active-tender list, up to 150 rows a page, many rows with an estimated value.
 * Buyers are real public bodies; tender ids, values and texts are illustrative. Most rows are works and
 * goods, as on the real portals, with a few software tenders among them.
 */
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { Writer } from './pdf';

export type Portal = 'mahatenders' | 'nprocure';

export interface StateTender {
  portal: Portal;
  id: string; // the portal's own tender id
  ref: string; // the buyer's reference number
  title: string;
  buyer: string;
  department: string;
  office: string;
  valueRupees: number | null;
  emdRupees: number | null;
  publishH: number; // hours from the start of today (IST); negative = published earlier
  closeH: number;
  queued?: boolean; // published later through the control endpoint
  software?: { scope: string[]; turnoverLakh?: number; experienceYears?: number; contractMonths: number; documents: string[]; prebidH?: number };
  corrigendumShiftH?: number; // a change notice already published for this tender
}

const D = 24;

// ---------- software tenders (the ones the connectors must not miss) ----------

const SOFTWARE: StateTender[] = [
  {
    // The same project as GeM bid GEM/2026/B/7740311, posted again on the state portal under its own number.
    // Same buyer, near-identical title, value within 2% and close dates within 3 days: rule 3 suggests a match.
    portal: 'mahatenders', id: '2026_PMC_904211_1', ref: 'PMC/IT/2026-27/18',
    title: 'Development of Mobile Application and Web Portal for Citizen Grievance Redressal',
    buyer: 'Pune Municipal Corporation', department: 'Information Technology Department', office: 'Pune',
    valueRupees: 4_250_000, emdRupees: 42_500, publishH: -6, closeH: 13 * D + 15,
    software: {
      contractMonths: 18, turnoverLakh: 50, experienceYears: 2, prebidH: 4 * D + 11,
      documents: ['Experience Certificates', 'Turnover Certificate', 'Technical Proposal', 'Udyam Registration'],
      scope: [
        'Design and development of an Android and iOS mobile app and a web portal for citizens to register grievances with photo and location, and track their status.',
        'Officer workflow modules with escalation, an analytics dashboard and integration with the existing ERP using REST API.',
        'Maintenance and support for 12 months after go-live.',
      ],
    },
  },
  {
    portal: 'mahatenders', id: '2026_NMC_887302_1', ref: 'NMC/TAX/IT/2026/41',
    title: 'Design, Development and Maintenance of Property Tax Web Portal and Mobile App',
    buyer: 'Nagpur Municipal Corporation', department: 'Property Tax Department', office: 'Nagpur',
    valueRupees: 18_500_000, emdRupees: 185_000, publishH: -26, closeH: 9 * D + 15, corrigendumShiftH: 72,
    software: {
      contractMonths: 36, turnoverLakh: 150, experienceYears: 3,
      documents: ['Experience Certificates', 'Audited Balance Sheets', 'Technical Proposal', 'CMMI Level 3 Certificate'],
      scope: [
        'Development of a web portal and mobile application for property tax assessment, online payment and receipts, integrated with the payment gateway.',
        'Data migration of 6 lakh property records from the existing database and a GIS-based property search.',
        'Annual maintenance and support of the software for 3 years after go-live.',
      ],
    },
  },
  {
    portal: 'mahatenders', id: '2026_NSK_912877_1', ref: 'NSK/GRV/2026-27/07', queued: true,
    title: 'Development of Online Grievance Redressal System for Nashik Municipal Corporation',
    buyer: 'Nashik Municipal Corporation', department: 'Information Technology Cell', office: 'Nashik',
    valueRupees: 4_800_000, emdRupees: 48_000, publishH: 0, closeH: 15 * D + 15,
    software: {
      contractMonths: 24, turnoverLakh: 40, experienceYears: 2,
      documents: ['Experience Certificates', 'Turnover Certificate', 'Technical Proposal'],
      scope: ['Development of a web application and mobile app for grievance registration, tracking and escalation, with SMS alerts and an officer dashboard.', 'Maintenance and support for 24 months.'],
    },
  },
  {
    // "Software" in the title, but the work is cameras and cabling (EC-35): rejected on the title.
    portal: 'mahatenders', id: '2026_POL_879910_1', ref: 'SP/SOL/CCTV/2026/12',
    title: 'Supply and Installation of CCTV Cameras with Video Management Software at Police Stations',
    buyer: 'Superintendent of Police, Solapur Rural', department: 'Home Department', office: 'Solapur',
    valueRupees: 9_600_000, emdRupees: 96_000, publishH: -9, closeH: 11 * D + 15,
  },
  {
    portal: 'nprocure', id: '521407', ref: 'GUDM/IT/IFMS/2026/03',
    title: 'Design, Development, Implementation and Maintenance of Integrated Financial Management System (IFMS) for Urban Local Bodies',
    buyer: 'Gujarat Urban Development Mission', department: 'Urban Development and Urban Housing Department', office: 'Gandhinagar',
    valueRupees: 24_000_000, emdRupees: 480_000, publishH: -30, closeH: 16 * D + 18,
    software: {
      contractMonths: 60, turnoverLakh: 500, experienceYears: 5,
      documents: ['Audited Balance Sheets', 'Experience Certificates', 'CMMI Level 3 Certificate', 'Technical Proposal'],
      scope: [
        'Design, development and implementation of an integrated financial management system for 170 urban local bodies: budgeting, accounting, payroll and pension modules.',
        'Integration with the state treasury system and payment gateways using API, and a management dashboard.',
        'Operation and maintenance of the application for five years.',
      ],
    },
  },
  {
    portal: 'nprocure', id: '521893', ref: 'GIL/eNagar/AMC/2026/11',
    title: 'Annual Maintenance and Enhancement of e-Nagar Citizen Services Application',
    buyer: 'Gujarat Informatics Limited', department: 'Department of Science and Technology', office: 'Gandhinagar',
    valueRupees: 3_600_000, emdRupees: 72_000, publishH: -14, closeH: 10 * D + 18,
    software: {
      contractMonths: 24, turnoverLakh: 50, experienceYears: 2,
      documents: ['Experience Certificates', 'Turnover Certificate', 'Technical Proposal', 'GST Registration'],
      scope: [
        'Maintenance and enhancement of the existing e-Nagar web application for citizen services: bug fixes, change requests and new modules.',
        'Upgrade of the application framework and database, and support for the mobile app.',
      ],
    },
  },
  {
    portal: 'nprocure', id: '522140', ref: 'GTU/ADM/2026/22', queued: true,
    title: 'Development of Online Admission Portal for Affiliated Colleges',
    buyer: 'Gujarat Technological University', department: 'Education Department', office: 'Ahmedabad',
    valueRupees: 1_850_000, emdRupees: 37_000, publishH: 0, closeH: 12 * D + 18,
    software: {
      contractMonths: 12, turnoverLakh: 25, experienceYears: 1,
      documents: ['Experience Certificates', 'Turnover Certificate', 'Technical Proposal'],
      scope: ['Development of an online admission portal with application forms, merit lists, fee payment and an admin dashboard for affiliated colleges.', 'Hosting support and maintenance for 12 months.'],
    },
  },
];

// ---------- works and goods (most of every state portal) ----------

/** Small deterministic generator, so the same rows (and document hashes) come back after a restart. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
}

const MAHA_PLACES = ['Pune', 'Nashik', 'Satara', 'Kolhapur', 'Solapur', 'Nagpur', 'Amravati', 'Latur', 'Jalna', 'Ratnagiri', 'Sangli', 'Ahmednagar'];
const GUJ_PLACES = ['Ahmedabad', 'Surat', 'Vadodara', 'Rajkot', 'Bhavnagar', 'Jamnagar', 'Gandhinagar', 'Anand', 'Bharuch', 'Mehsana', 'Junagadh', 'Kutch'];

// Every template names works, goods or a non-software service, as almost all real state portal rows do.
const WORKS: { title: string; buyer: (p: string) => string; department: string; min: number; max: number }[] = [
  { title: 'Construction of CC Road from {p} Bus Stand to Market Yard', buyer: (p) => `Executive Engineer, Public Works Division ${p}`, department: 'Public Works Department', min: 30, max: 400 },
  { title: 'Repair of Building of Zilla Parishad School at {p}', buyer: (p) => `Zilla Parishad ${p}`, department: 'Rural Development Department', min: 5, max: 60 },
  { title: 'Supply of Medicines and Surgical Items for District Hospital {p}', buyer: (p) => `Civil Surgeon, District Hospital ${p}`, department: 'Public Health Department', min: 10, max: 200 },
  { title: 'Providing and Laying Drainage Line in Ward No. 7, {p}', buyer: (p) => `${p} Municipal Council`, department: 'Urban Development Department', min: 8, max: 120 },
  { title: 'Electrical Works for Taluka Office Building, {p}', buyer: (p) => `Executive Engineer, PWD Electrical Division ${p}`, department: 'Public Works Department', min: 4, max: 40 },
  { title: 'Hiring of Vehicle for Taluka Health Office {p}', buyer: (p) => `District Health Officer ${p}`, department: 'Public Health Department', min: 2, max: 15 },
  { title: 'Housekeeping Services for Civil Hospital {p}', buyer: (p) => `Civil Surgeon, District Hospital ${p}`, department: 'Public Health Department', min: 10, max: 90 },
  { title: 'Annual Maintenance Contract of Lifts at Collectorate, {p}', buyer: (p) => `Collector Office ${p}`, department: 'Revenue Department', min: 2, max: 12 },
  { title: 'Supply of Furniture for Anganwadi Centres in {p} Block', buyer: (p) => `Child Development Project Officer, ${p}`, department: 'Women and Child Development Department', min: 5, max: 50 },
  { title: 'Painting Work of Primary Health Centre at {p}', buyer: (p) => `Zilla Parishad ${p}`, department: 'Rural Development Department', min: 2, max: 20 },
  { title: 'Supply of Desktop Computers and Printers for Tahsil Office {p}', buyer: (p) => `Tahsildar ${p}`, department: 'Revenue Department', min: 5, max: 40 },
  { title: 'Security Guard Services for Market Yard, {p}', buyer: (p) => `Agricultural Produce Market Committee ${p}`, department: 'Cooperation Department', min: 6, max: 60 },
  { title: 'Construction of Minor Bridge on Village Road near {p}', buyer: (p) => `Executive Engineer, Public Works Division ${p}`, department: 'Public Works Department', min: 80, max: 600 },
  { title: 'Supply of Chemicals for Water Treatment Plant, {p}', buyer: (p) => `Water Supply and Sanitation Division ${p}`, department: 'Water Supply Department', min: 5, max: 80 },
];

function worksFor(portal: Portal, count: number, seed: number, firstId: number): StateTender[] {
  const r = rng(seed);
  const places = portal === 'mahatenders' ? MAHA_PLACES : GUJ_PLACES;
  const out: StateTender[] = [];
  for (let i = 0; i < count; i++) {
    const w = WORKS[Math.floor(r() * WORKS.length)]!;
    const p = places[Math.floor(r() * places.length)]!;
    const lakh = Math.round(w.min + r() * (w.max - w.min));
    const value = lakh * 100_000;
    const n = firstId + i;
    const id = portal === 'mahatenders' ? `2026_MAH_${String(800_000 + n * 37).padStart(6, '0')}_1` : String(500_000 + n);
    out.push({
      portal, id, ref: `${portal === 'mahatenders' ? 'MH' : 'GJ'}/${p.slice(0, 3).toUpperCase()}/2026-27/${100 + i}`,
      title: w.title.replace('{p}', p), buyer: w.buyer(p), department: w.department, office: p,
      // About a third of Gujarat rows and most NIC rows show no value in the list.
      valueRupees: portal === 'nprocure' && r() < 0.7 ? value : null,
      emdRupees: Math.round(value * 0.01),
      publishH: -Math.round(1 + r() * 70), closeH: Math.round((4 + r() * 20) * D) + 15,
    });
  }
  return out;
}

export const STATE_TENDERS: StateTender[] = [
  ...SOFTWARE,
  ...worksFor('mahatenders', 14, 11, 1), // published before today: more than one home page's worth
  ...worksFor('mahatenders', 30, 23, 100).map((t) => ({ ...t, queued: true, publishH: 0 })), // the churn that can outrun a 10-row feed
  ...worksFor('nprocure', 160, 37, 1),
  ...worksFor('nprocure', 12, 41, 400).map((t) => ({ ...t, queued: true, publishH: 0 })),
];

// ---------- live view and pages ----------

const HOUR = 3_600_000;
const IST = 330 * 60_000;

export interface StateState { published: Record<string, string>; }
export interface LiveTender extends StateTender { publishedAt: Date; closesAt: Date; originalCloseAt: Date; }

export function liveTenders(st: StateState, dayStart: Date, portal: Portal): LiveTender[] {
  const out: LiveTender[] = [];
  for (const t of STATE_TENDERS) {
    if (t.portal !== portal) continue;
    const published = t.queued ? st.published[`${portal}:${t.id}`] : null;
    if (t.queued && !published) continue;
    const publishedAt = published ? new Date(published) : new Date(dayStart.getTime() + t.publishH * HOUR);
    const base = published ? new Date(published) : dayStart;
    const originalCloseAt = new Date(base.getTime() + t.closeH * HOUR);
    const closesAt = new Date(originalCloseAt.getTime() + (t.corrigendumShiftH ?? 0) * HOUR);
    out.push({ ...t, publishedAt, closesAt, originalCloseAt });
  }
  return out.filter((t) => t.closesAt.getTime() > Date.now()).sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());
}

/** Publishes the next queued tenders of one portal; returns what was published. */
export function publishQueued(st: StateState, portal: Portal, count: number): StateTender[] {
  const next = STATE_TENDERS.filter((t) => t.portal === portal && t.queued && !st.published[`${portal}:${t.id}`]).slice(0, count);
  const now = Date.now();
  // A few seconds apart, so the newest-first order is stable.
  next.forEach((t, i) => (st.published[`${portal}:${t.id}`] = new Date(now + i * 1000).toISOString()));
  return next;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number) => String(n).padStart(2, '0');
function istParts(at: Date) {
  const t = new Date(at.getTime() + IST);
  return { d: t.getUTCDate(), mo: t.getUTCMonth(), y: t.getUTCFullYear(), h: t.getUTCHours(), mi: t.getUTCMinutes() };
}
/** NIC writes "05-Jan-2027 03:00 PM". */
export function nicDate(at: Date) {
  const x = istParts(at);
  const h12 = x.h % 12 === 0 ? 12 : x.h % 12;
  return `${p2(x.d)}-${MON[x.mo]}-${x.y} ${p2(h12)}:${p2(x.mi)} ${x.h < 12 ? 'AM' : 'PM'}`;
}
/** nProcure writes "05/01/2027 18:00". */
function gujDate(at: Date) {
  const x = istParts(at);
  return `${p2(x.d)}/${p2(x.mo + 1)}/${x.y} ${p2(x.h)}:${p2(x.mi)}`;
}
const inr = (n: number) => {
  const s = String(n);
  const last3 = s.slice(-3);
  const rest = s.slice(0, -3);
  return (rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' : '') + last3;
};
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3).trimEnd()}...` : s);

const MAHA = '/nic/mahatenders';
const GUJ = '/nprocure';

export function nicHomeHtml(tenders: LiveTender[]): string {
  const latest = tenders.slice(0, 10);
  const changes = tenders.filter((t) => t.corrigendumShiftH).slice(0, 10);
  const row = (t: LiveTender, i: number, kind: 'tender' | 'corrigendum') => `
      <tr class="${i % 2 ? 'odd' : 'even'}">
        <td><a class="tender-link" href="${MAHA}/${kind === 'tender' ? 'tender' : 'corrigendum'}/${t.id}${kind === 'corrigendum' ? '/1' : ''}" data-full-title="${esc(t.title)}">${kind === 'corrigendum' ? 'Corrigendum 1: ' : ''}${esc(cut(t.title, 60))}</a>
          <span class="org-chain">${esc(t.buyer)}||${esc(t.department)}||${esc(t.office)}</span></td>
        <td class="tender-id">${t.id}</td>
        <td class="ref-no">${esc(t.ref)}</td>
        <td class="closing-date">${nicDate(t.closesAt)}</td>
        <td class="opening-date">${nicDate(new Date(t.closesAt.getTime() + 2 * HOUR))}</td>
      </tr>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>eTenders | Government of Maharashtra (sample server)</title></head>
<body><div id="content" data-marker="nic-home">
  <h2>Latest Tenders</h2>
  <table id="activeTenders" class="list_table"><tr><th>Tender Title</th><th>Tender ID</th><th>Reference No</th><th>Closing Date</th><th>Bid Opening Date</th></tr>${latest.map((t, i) => row(t, i, 'tender')).join('')}
  </table>
  <p><a href="${MAHA}/active">More...</a> (full Active Tenders list)</p>
  <h2>Latest Corrigendum</h2>
  <table id="latestCorrigendum" class="list_table"><tr><th>Corrigendum Title</th><th>Tender ID</th><th>Reference No</th><th>Closing Date</th><th>Bid Opening Date</th></tr>${changes.map((t, i) => row(t, i, 'corrigendum')).join('')}
  </table>
  <p id="tendersClosingToday">Tenders closing today: ${tenders.filter((t) => t.closesAt.getTime() - Date.now() < D * HOUR).length}</p>
</div></body></html>`;
}

/** The full list sits behind a captcha (PRD §4). The connector never solves it: people use the daily sweep. */
export function nicCaptchaHtml(): string {
  return `<!doctype html><html><head><title>Active Tenders | eTenders</title></head><body><form id="captchaForm" action="${MAHA}/active" method="post"><p>Enter the characters shown in the captcha image.</p><img src="${MAHA}/captcha.png" alt="captcha"><input name="captchaText"><button>Search</button></form></body></html>`;
}

export function nprocureListHtml(tenders: LiveTender[], page: number, pageSize = 150): string {
  const rows = tenders.slice((page - 1) * pageSize, page * pageSize);
  const more = page * pageSize < tenders.length;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>nProcure | Active Tenders (sample server)</title></head>
<body><div class="content" data-marker="nprocure-list">
  <p id="totalTenders" data-total="${tenders.length}">Total Active Tenders : ${tenders.length}</p>
  <table id="tenderList"><thead><tr><th>Sr. No.</th><th>Tender Id</th><th>Department</th><th>Tender Name</th><th>Estimated Contract Value (Rs.)</th><th>Last Date of Submission</th><th>Document</th></tr></thead><tbody>${rows
    .map(
      (t, i) => `
    <tr><td>${(page - 1) * pageSize + i + 1}</td><td class="tid">${t.id}</td><td class="dept">${esc(t.department)}</td>
      <td class="desc"><a href="${GUJ}/tender/${t.id}">${esc(t.title)}</a><br><span class="org">${esc(t.buyer)}</span>, <span class="office">${esc(t.office)}</span></td>
      <td class="value">${t.valueRupees !== null ? `${inr(t.valueRupees)}.00` : '-'}</td><td class="lastdate">${gujDate(t.closesAt)}</td>
      <td><a class="doc" href="${GUJ}/tender/${t.id}/document.pdf">Download</a>${t.corrigendumShiftH ? ` <a class="corrigendum" href="${GUJ}/tender/${t.id}/corrigendum/1">Corrigendum</a>` : ''}</td></tr>`,
    )
    .join('')}
  </tbody></table>
  <div class="pager">${more ? `<a class="next" href="${GUJ}/tenders?page=${page + 1}">Next</a>` : ''}</div>
</div></body></html>`;
}

export function detailHtml(t: LiveTender | undefined, portal: Portal, cancelled: boolean): string {
  const marker = portal === 'mahatenders' ? 'nic-tender-detail' : 'nprocure-tender-detail';
  if (!t) return `<!doctype html><html><body><div data-marker="${marker}"><p class="tender-status">Not Found</p></div></body></html>`;
  const status = cancelled ? 'Cancelled' : t.closesAt.getTime() < Date.now() ? 'Closed' : 'Active';
  return `<!doctype html><html><body><div data-marker="${marker}"><span class="tender-id">${t.id}</span><span class="tender-status">${status}</span><span class="closing-date">${nicDate(t.closesAt)}</span></div></body></html>`;
}

/** A NIC-style "Tender Details" document. English labels, one label and value per line. */
export async function tenderPdf(t: LiveTender, dayStart: Date): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Tender Document ${t.id}`);
  doc.setProducer('fake state portal sample server');
  doc.setCreationDate(dayStart);
  doc.setModificationDate(dayStart);
  const w = new Writer(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold), `Tender ID: ${t.id}   |   ${t.portal === 'mahatenders' ? 'eTenders, Government of Maharashtra' : 'nProcure, Government of Gujarat'} (sample)`);
  w.heading('Tender Details');
  w.field('Organisation Chain', `${t.buyer}||${t.department}||${t.office}`);
  w.field('Tender Reference Number', t.ref);
  w.field('Tender ID', t.id);
  w.field('Tender Type', 'Open Tender');
  w.field('Published Date', nicDate(t.publishedAt));
  // A change notice moves the date on the portal; the original document keeps the original date (EC-23).
  w.field('Bid Submission End Date', nicDate(t.originalCloseAt));
  w.field('Bid Opening Date', nicDate(new Date(t.originalCloseAt.getTime() + 2 * HOUR)));
  w.field('Tender Value in Rs.', t.valueRupees !== null ? inr(t.valueRupees) : 'NA');
  w.field('EMD Amount in Rs.', t.emdRupees !== null ? inr(t.emdRupees) : 'NA');
  const s = t.software;
  if (s) {
    w.field('Period Of Work', `${s.contractMonths} Months`);
    if (s.prebidH !== undefined) {
      w.field('Pre Bid Meeting Date', nicDate(new Date(t.publishedAt.getTime() - t.publishH * HOUR + s.prebidH * HOUR)));
      w.field('Pre Bid Meeting Place', `${t.buyer}, ${t.office} (also online)`);
    }
    w.heading('Eligibility Criteria');
    w.field('Minimum Average Annual Turnover of the bidder (For 3 Years)', s.turnoverLakh !== undefined ? `${s.turnoverLakh} Lakh (s)` : 'Not Applicable');
    w.field('Years of Past Experience Required for same/similar service', s.experienceYears !== undefined ? `${s.experienceYears} Year (s)` : 'Not Applicable');
    w.field('Documents to be Uploaded', s.documents.join(', '));
    w.newPage();
    w.heading('Scope of Work');
    for (const p of s.scope) w.para(p);
  } else {
    w.heading('Scope of Work');
    w.para(`${t.title}, as per the specifications, drawings and bill of quantities in this tender.`);
  }
  return doc.save({ useObjectStreams: false });
}

export async function corrigendumPdf(t: LiveTender, dayStart: Date): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setCreationDate(dayStart);
  doc.setModificationDate(dayStart);
  const w = new Writer(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold), `Corrigendum 1 to Tender ID ${t.id}`);
  w.heading('Corrigendum No. 1');
  w.field('Tender ID', t.id);
  w.para('The bid submission end date is extended as below. All other terms and conditions remain unchanged.');
  w.field('Bid Submission End Date', `${nicDate(t.closesAt)} (earlier ${nicDate(t.originalCloseAt)})`);
  w.field('Bid Opening Date', nicDate(new Date(t.closesAt.getTime() + 2 * HOUR)));
  return doc.save({ useObjectStreams: false });
}

export const STATE_PATHS = { MAHA, GUJ };
