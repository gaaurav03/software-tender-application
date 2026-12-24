import type { RulesConfig } from './rules';

/** Sanity checks on extracted values (PRD §8). Flags are shown, values are never discarded. */
export interface ExtractedForCheck {
  publishedAt?: Date | null;
  closingAt?: Date | null;
  openingAt?: Date | null;
  valuePaise?: number | null;
  depositPaise?: number | null;
  guaranteePercent?: number | null;
  contractMonths?: number | null;
}

export interface ValueFlag {
  field: string;
  severity: 'error' | 'warning';
  message: string;
}

export function checkExtractedValues(v: ExtractedForCheck, rules: RulesConfig): ValueFlag[] {
  const flags: ValueFlag[] = [];
  const t = rules.thresholds;
  if (v.publishedAt && v.closingAt && v.closingAt <= v.publishedAt) {
    flags.push({ field: 'closing_at', severity: 'error', message: 'Closing date is not after the published date' });
  }
  if (v.closingAt && v.openingAt && v.openingAt < v.closingAt) {
    flags.push({ field: 'opening_at', severity: 'error', message: 'Opening is before closing' });
  }
  if (v.depositPaise && v.valuePaise && v.depositPaise * 100 > v.valuePaise * t.depositFlagPercent) {
    flags.push({ field: 'emd', severity: 'warning', message: `Deposit is above ${t.depositFlagPercent}% of the estimated value` });
  }
  if (v.guaranteePercent && v.guaranteePercent > t.guaranteeFlagPercent) {
    flags.push({ field: 'epbg_percent', severity: 'warning', message: `Performance guarantee above ${t.guaranteeFlagPercent}%` });
  }
  if (v.contractMonths && v.contractMonths > t.contractFlagYears * 12) {
    flags.push({ field: 'contract_period', severity: 'warning', message: `Contract period above ${t.contractFlagYears} years` });
  }
  return flags;
}

/** CSV cell escaping, including formula-injection protection for cells starting with = + - @ (PRD §12). */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Normalise spacing for evidence checks: the quote must exist on the stated page after this. */
export function normalizeForEvidence(s: string): string {
  return s.replace(/[\u00a0\s]+/g, ' ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim().toLowerCase();
}

/** True if `quote` appears on `pageText` and `value` appears inside the quote (PRD §8 step 6). */
export function verifyEvidence(pageText: string, quote: string, valueText: string): boolean {
  const q = normalizeForEvidence(quote);
  if (q.length < 4) return false;
  if (!normalizeForEvidence(pageText).includes(q)) return false;
  const v = normalizeForEvidence(valueText);
  return v.length === 0 || q.includes(v) || q.replace(/[,\s]/g, '').includes(v.replace(/[,\s]/g, ''));
}

/**
 * JSON with object keys sorted. PostgreSQL's jsonb stores keys in its own order, so a value read back
 * never string-matches the same value freshly built in code; comparing canonical forms avoids marking
 * an unchanged fact as changed or in conflict every time a document is read again.
 */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );
}

export const sameValue = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
