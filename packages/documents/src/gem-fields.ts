import { parseIndianAmount, parseIndianDateTime } from '@tf/domain';
import { linesOf, type ExtractedPage } from './extract';

/** One extracted fact with its evidence. A value without a verified quote is never shown as certain. */
export interface FactCandidate {
  field: string;
  value: unknown; // null = unknown
  display: string;
  rawText: string;
  page: number | null;
  quote: string | null;
  confidence: number;
  method: 'code' | 'ai' | 'change_notice' | 'listing';
  flags: string[];
}

/** Standard GeM labels, read with code (PRD §8 step 4). English labels extract cleanly. */
const LABELS: { label: string; field: string }[] = [
  { label: 'Bid Number', field: 'tender_number' },
  { label: 'Dated', field: 'published_at' },
  { label: 'Bid End Date/Time', field: 'closing_at' },
  { label: 'Bid Opening Date/Time', field: 'opening_at' },
  { label: 'Bid Offer Validity (From End Date)', field: 'bid_validity_days' },
  { label: 'Ministry/State Name', field: 'ministry' },
  { label: 'Department Name', field: 'department' },
  { label: 'Organisation Name', field: 'buyer' },
  { label: 'Office Name', field: 'office' },
  { label: 'Total Quantity', field: 'quantity' },
  { label: 'Item Category', field: 'item_category' },
  { label: 'Contract Period', field: 'contract_period' },
  { label: 'Minimum Average Annual Turnover of the bidder', field: 'turnover_requirement' },
  { label: 'Years of Past Experience Required for same/similar service', field: 'experience_years' },
  { label: 'MSE Relaxation for Years Of Experience and Turnover', field: 'mse_relaxation' },
  { label: 'Startup Relaxation for Years Of Experience and Turnover', field: 'startup_relaxation' },
  { label: 'Document required from seller', field: 'documents_required' },
  { label: 'Bid to RA enabled', field: 'reverse_auction_enabled' },
  { label: 'Type of Bid', field: 'bid_packets' },
  { label: 'Bid Type', field: 'limited_tender' },
  { label: 'Estimated Bid Value', field: 'estimated_value' },
  { label: 'Evaluation Method', field: 'evaluation_method' },
  { label: 'Pre Bid Date and Time', field: 'prebid_at' },
  { label: 'Pre Bid Venue', field: 'prebid_venue' },
  { label: 'Required', field: 'emd_required' },
  { label: 'EMD Amount', field: 'emd_amount' },
  { label: 'MSE Exemption for EMD', field: 'mse_emd_exempt' },
  { label: 'ePBG Percentage(%)', field: 'epbg_percent' },
  { label: 'Duration of ePBG required (Months)', field: 'epbg_months' },
  // NIC (GePNIC) and nProcure "Tender Details" documents label the same facts differently.
  { label: 'Tender ID', field: 'tender_number' },
  { label: 'Published Date', field: 'published_at' },
  { label: 'Bid Submission End Date', field: 'closing_at' },
  { label: 'Bid Opening Date', field: 'opening_at' },
  { label: 'Tender Value in Rs.', field: 'estimated_value' },
  { label: 'EMD Amount in Rs.', field: 'emd_amount' },
  { label: 'Period Of Work', field: 'contract_period' },
  { label: 'Pre Bid Meeting Date', field: 'prebid_at' },
  { label: 'Pre Bid Meeting Place', field: 'prebid_venue' },
  { label: 'Documents to be Uploaded', field: 'documents_required' },
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LABEL_RES = LABELS.map((l) => ({ ...l, re: new RegExp(`^${escapeRe(l.label)}(?:\\s*\\([^)]*\\))?\\s*:\\s*(.*)$`, 'i') }));
const ANY_LABEL = /^[A-Z][A-Za-z/()%.\s-]{2,80}:\s/;

interface Logical { page: number; field: string; label: string; value: string; quote: string; }

/** Join wrapped continuation lines to the label they belong to. */
function logicalFields(pages: ExtractedPage[]): Logical[] {
  const out: Logical[] = [];
  let cur: Logical | null = null;
  for (const { page, line } of linesOf(pages)) {
    const hit = LABEL_RES.find((l) => l.re.test(line));
    if (hit) {
      const value = line.match(hit.re)![1]!.trim();
      cur = { page, field: hit.field, label: hit.label, value, quote: line };
      out.push(cur);
      continue;
    }
    if (cur && cur.page === page && !ANY_LABEL.test(line) && cur.field === 'documents_required' && !/^(EMD|ePBG|Bid|Scope)/.test(line)) {
      cur.value += ` ${line}`;
      cur.quote += ` ${line}`;
    } else cur = null;
  }
  return out;
}

const yesNo = (v: string) => (/^yes\b/i.test(v) ? 'yes' : /^no\b/i.test(v) ? 'no' : 'unknown');

/** Reads the standard fields of a GeM bid document. */
export function readGemFields(pages: ExtractedPage[]): FactCandidate[] {
  const facts: FactCandidate[] = [];
  const seen = new Set<string>();
  const push = (f: Omit<FactCandidate, 'method' | 'flags' | 'confidence'> & { flags?: string[]; confidence?: number }) => {
    if (seen.has(f.field)) return; // first occurrence wins inside one document
    seen.add(f.field);
    facts.push({ method: 'code', confidence: f.value === null ? 0 : 0.98, flags: [], ...f });
  };
  const fields = logicalFields(pages);
  const emdRequired = fields.find((f) => f.field === 'emd_required');

  for (const f of fields) {
    const base = { rawText: f.value, page: f.page, quote: f.quote };
    switch (f.field) {
      case 'closing_at':
      case 'opening_at':
      case 'prebid_at':
      case 'published_at': {
        const d = parseIndianDateTime(f.value.replace(/\(.*\)$/, '').trim());
        if (d.ok) push({ field: f.field, value: { at: d.at.toISOString(), timeStated: d.timeStated }, display: f.value, ...base, flags: d.flags });
        else push({ field: f.field, value: null, display: 'Needs checking', ...base, flags: [`unparsed:${d.reason}`] });
        break;
      }
      case 'estimated_value':
      case 'emd_amount': {
        const a = parseIndianAmount(f.value);
        push({ field: f.field === 'emd_amount' ? 'emd' : 'estimated_value', value: a.ok ? a.paise : null, display: a.ok ? f.value : 'Not stated', ...base, flags: a.ok ? [] : [`unparsed:${a.reason}`] });
        break;
      }
      case 'turnover_requirement': {
        if (/not applicable|not required|nil/i.test(f.value)) {
          push({ field: f.field, value: { minAvgPaise: 0, years: 0 }, display: 'Not required', ...base });
          break;
        }
        const years = Number(f.quote.match(/For\s+(\d+)\s+Years?/i)?.[1] ?? 3);
        const a = parseIndianAmount(f.value);
        push({ field: f.field, value: a.ok ? { minAvgPaise: a.paise, years } : null, display: a.ok ? `${f.value} average over ${years} years` : 'Needs checking', ...base, flags: a.ok ? [] : [`unparsed:${a.reason}`] });
        break;
      }
      case 'experience_years': {
        const n = f.value.match(/(\d+)/);
        push({ field: f.field, value: /not applicable/i.test(f.value) ? 0 : n ? Number(n[1]) : null, display: f.value, ...base });
        break;
      }
      case 'contract_period': {
        const y = f.value.match(/(\d+)\s*Year/i);
        const m = f.value.match(/(\d+)\s*Month/i);
        const months = y ? Number(y[1]) * 12 : m ? Number(m[1]) : null;
        push({ field: f.field, value: months, display: f.value, ...base });
        break;
      }
      case 'mse_relaxation':
      case 'startup_relaxation': {
        const v = yesNo(f.value);
        push({ field: f.field, value: { turnover: v, experience: v }, display: f.value, ...base });
        break;
      }
      case 'documents_required': {
        const items = f.value.split(/,\s*/).map((s) => s.trim()).filter(Boolean);
        push({ field: f.field, value: items, display: items.join(', '), ...base });
        break;
      }
      case 'reverse_auction_enabled':
      case 'mse_emd_exempt':
        push({ field: f.field, value: yesNo(f.value), display: f.value, ...base });
        break;
      case 'limited_tender':
        push({ field: f.field, value: /limited/i.test(f.value), display: f.value, ...base });
        break;
      case 'epbg_percent':
      case 'epbg_months':
      case 'quantity':
      case 'bid_validity_days': {
        const n = f.value.match(/(\d+(?:\.\d+)?)/);
        push({ field: f.field, value: n ? Number(n[1]) : null, display: f.value, ...base });
        break;
      }
      case 'emd_required':
        break; // folded into "emd" below
      case 'tender_number': {
        // GeM "GEM/2026/B/7704518", NIC "2026_PMC_904211_1", nProcure "521407".
        const n = f.value.match(/[A-Z]{2,}\/\d{4}\/[A-Z]\/\d+|\d{4}_[A-Z0-9]+_\d+_\d+|^\d{5,}$/);
        if (n) push({ field: f.field, value: n[0], display: n[0], ...base });
        break;
      }
      default:
        push({ field: f.field, value: f.value, display: f.value, ...base });
    }
  }
  // "Required: No" under EMD Detail means no deposit, stated explicitly: zero with evidence (PRD §6).
  if (!seen.has('emd') && emdRequired && yesNo(emdRequired.value) === 'no') {
    facts.push({ field: 'emd', value: 0, display: 'Not required', rawText: emdRequired.value, page: emdRequired.page, quote: emdRequired.quote, confidence: 0.95, method: 'code', flags: [] });
  }
  return facts;
}

/** Reads a corrigendum (change notice). Its values rank first for the fields it changes. */
export function readChangeNotice(pages: ExtractedPage[]): FactCandidate[] {
  return readGemFields(pages)
    .filter((f) => ['closing_at', 'opening_at', 'estimated_value', 'emd', 'turnover_requirement', 'experience_years'].includes(f.field))
    .map((f) => ({ ...f, method: 'change_notice' as const }));
}

/** Free-form sections (scope of work, buyer-added terms) with their pages, for the AI reader. */
export function freeFormSections(pages: ExtractedPage[]): { heading: string; page: number; text: string }[] {
  const HEADINGS = /^(Scope of Work|Buyer Added Bid Specific Terms and Conditions|Additional Terms|Qualification Criteria|Payment Terms|Disclaimer|Eligibility Criteria)\s*$/i;
  const out: { heading: string; page: number; text: string }[] = [];
  let cur: { heading: string; page: number; text: string } | null = null;
  for (const { page, line } of linesOf(pages)) {
    if (HEADINGS.test(line)) {
      cur = { heading: line, page, text: '' };
      out.push(cur);
    } else if (cur) {
      if (page !== cur.page) {
        cur = { heading: cur.heading, page, text: '' };
        out.push(cur);
      }
      if (!/^(Bid Number|Tender ID): .*\|/.test(line)) cur.text += `${cur.text ? '\n' : ''}${line}`;
    }
  }
  return out.filter((s) => s.text.trim());
}
