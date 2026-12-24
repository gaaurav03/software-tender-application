import { DAY } from './dates';
import { normalizeText } from './terms';

/** Remove spaces and normalise case for matching; the original is kept for display (PRD §6). */
export function normalizeTenderNumber(n: string): string {
  return n.replace(/\s+/g, '').toUpperCase();
}

export function normalizeBuyer(b: string): string {
  return normalizeText(b.replace(/\b(ltd|limited|pvt|private|the|of|india|govt|government)\b\.?/gi, ' ')).trim();
}

/** Token Jaccard similarity of two titles, 0..1. */
export function titleSimilarity(a: string, b: string): number {
  const ta = new Set(normalizeText(a).trim().split(' ').filter((w) => w.length > 2));
  const tb = new Set(normalizeText(b).trim().split(' ').filter((w) => w.length > 2));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / (ta.size + tb.size - inter);
}

export interface DupCandidate {
  tenderNumber: string;
  buyer: string;
  title: string;
  closingAt: Date | null;
  valuePaise: number | null;
  sourceId: string;
}

/**
 * Rules 2 and 3 of "Finding duplicates". Rule 1 (same source + source ID) is a database unique key.
 * Matching on the number alone is never enough (EC-13).
 */
export function duplicateVerdict(a: DupCandidate, b: DupCandidate): 'same' | 'suggest' | 'different' {
  const sameBuyer = normalizeBuyer(a.buyer) === normalizeBuyer(b.buyer);
  if (!sameBuyer) return 'different';
  if (normalizeTenderNumber(a.tenderNumber) === normalizeTenderNumber(b.tenderNumber)) {
    return a.sourceId !== b.sourceId ? 'same' : 'different';
  }
  const datesClose = !!a.closingAt && !!b.closingAt && Math.abs(a.closingAt.getTime() - b.closingAt.getTime()) <= 3 * DAY;
  const valuesClose =
    a.valuePaise !== null && b.valuePaise !== null && Math.abs(a.valuePaise - b.valuePaise) <= Math.max(a.valuePaise, b.valuePaise) * 0.02;
  if (titleSimilarity(a.title, b.title) >= 0.6 && datesClose && valuesClose) return 'suggest';
  return 'different';
}
