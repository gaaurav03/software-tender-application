/**
 * Times are stored in UTC and shown in IST. Indian portals publish IST and write dates
 * day-month-year (EC-22). IST has no daylight saving, so a fixed +05:30 offset is exact.
 */

export const IST_OFFSET_MIN = 330;
const IST_OFFSET_MS = IST_OFFSET_MIN * 60_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export type DateParse =
  | { ok: true; at: Date; timeStated: boolean; flags: DateFlag[]; text: string }
  | { ok: false; reason: string; text: string };
export type DateFlag = 'midnight_needs_confirmation' | 'end_of_day_2400';

/** Build a UTC Date from IST wall-clock parts. */
export function fromIST(y: number, mon: number, d: number, h = 0, mi = 0, s = 0): Date {
  return new Date(Date.UTC(y, mon - 1, d, h, mi, s) - IST_OFFSET_MS);
}

/** IST wall-clock parts of a UTC Date. */
export function istParts(at: Date) {
  const t = new Date(at.getTime() + IST_OFFSET_MS);
  return {
    year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate(),
    hour: t.getUTCHours(), minute: t.getUTCMinutes(), weekday: t.getUTCDay(), // 0 = Sunday
  };
}

function validDay(y: number, m: number, d: number) {
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * Accepts the forms seen on Indian portals:
 *   "21-08-2026 11:00:00", "21/08/2026 11:00 AM", "21-08-2026", "21 Aug 2026, 11:00 AM",
 *   "21-Aug-2026 11:00", "2026-08-21T11:00:00" (ISO, read as IST unless it carries an offset).
 * Numeric dates are always day-month-year, never US order.
 */
export function parseIndianDateTime(text: string): DateParse {
  const raw = text.trim().replace(/\s+/g, ' ');
  if (!raw) return { ok: false, reason: 'empty', text };

  // ISO with explicit zone: trust it.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(raw)) {
    const at = new Date(raw);
    return isNaN(at.getTime()) ? { ok: false, reason: 'invalid date', text } : { ok: true, at, timeStated: true, flags: [], text };
  }

  let y: number, mo: number, d: number;
  let rest: string;
  let m: RegExpMatchArray | null;
  if ((m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](.*))?$/))) {
    y = +m[1]!; mo = +m[2]!; d = +m[3]!; rest = m[4] ?? '';
  } else if ((m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:[ ,T]+(.*))?$/))) {
    d = +m[1]!; mo = +m[2]!; y = +m[3]!; rest = m[4] ?? '';
  } else if ((m = raw.match(/^(\d{1,2})[- ]([A-Za-z]{3,9})[- ,]+(\d{4})(?:[ ,]+(.*))?$/))) {
    d = +m[1]!; mo = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1; y = +m[3]!; rest = m[4] ?? '';
    if (mo === 0) return { ok: false, reason: 'unknown month', text };
  } else {
    return { ok: false, reason: 'unrecognised date format', text };
  }
  if (!validDay(y, mo, d)) return { ok: false, reason: 'invalid calendar date', text };

  rest = rest.trim();
  if (!rest) return { ok: true, at: fromIST(y, mo, d), timeStated: false, flags: [], text };

  const t = rest.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?:\s*(?:hrs?|ist))*\s*$/i);
  if (!t) return { ok: false, reason: 'unrecognised time', text };
  let h = +t[1]!;
  const mi = +t[2]!;
  const s = +(t[3] ?? 0);
  const ampm = t[4]?.replace(/\./g, '').toLowerCase();
  if (ampm) {
    if (h < 1 || h > 12) return { ok: false, reason: 'invalid 12-hour time', text };
    if (ampm === 'pm' && h !== 12) h += 12;
    if (ampm === 'am' && h === 12) h = 0;
  }
  const flags: DateFlag[] = [];
  if (h === 24 && mi === 0 && s === 0) {
    // EC-21: 24:00 on the 24th means the end of the 24th.
    flags.push('end_of_day_2400');
    return { ok: true, at: fromIST(y, mo, d + 1, 0, 0, 0), timeStated: true, flags, text };
  }
  if (h > 23 || mi > 59 || s > 59) return { ok: false, reason: 'invalid time', text };
  if (h === 0 && mi === 0 && !ampm) flags.push('midnight_needs_confirmation'); // EC-21: flag 00:00 for a person
  return { ok: true, at: fromIST(y, mo, d, h, mi, s), timeStated: true, flags, text };
}

const MON_LABEL = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "24 Dec 2026" */
export function formatISTDate(at: Date | string | null | undefined): string {
  if (!at) return 'Not stated';
  const p = istParts(new Date(at));
  return `${p.day} ${MON_LABEL[p.month - 1]} ${p.year}`;
}

/** "24 Dec 2026, 3:00 PM"; with timeStated=false: "24 Dec 2026 (time not stated)". */
export function formatIST(at: Date | string | null | undefined, timeStated = true): string {
  if (!at) return 'Not stated';
  const date = formatISTDate(at);
  if (!timeStated) return `${date} (time not stated)`;
  return `${date}, ${formatISTTime(at)}`;
}

export function formatISTTime(at: Date | string): string {
  const p = istParts(new Date(at));
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h12}:${String(p.minute).padStart(2, '0')} ${p.hour < 12 ? 'AM' : 'PM'}`;
}

/** "3 days 4 hours", "5 hours", "Closed". */
export function formatTimeLeft(closingAt: Date | string | null | undefined, now: Date): string {
  if (!closingAt) return 'No closing date';
  const ms = new Date(closingAt).getTime() - now.getTime();
  if (ms <= 0) return 'Closed';
  const mins = Math.floor(ms / 60_000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  if (days >= 2) return `${days} days${hours ? ` ${hours}h` : ''}`;
  if (days === 1) return `1 day ${hours}h`;
  if (hours >= 1) return `${hours}h ${mins % 60}m`;
  return `${mins} min`;
}

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** Start of the IST day containing `at`, as UTC. */
export function startOfISTDay(at: Date): Date {
  const p = istParts(at);
  return fromIST(p.year, p.month, p.day);
}

/** The last `count` completed Indian financial years (April–March) before `at`, newest first: ["2025-26", ...]. */
export function completedFinancialYears(at: Date, count: number): string[] {
  const p = istParts(at);
  // FY y-(y+1) ends 31 March y+1. If we're in Apr 2026 or later, FY 2025-26 is complete.
  let lastEndYear = p.month >= 4 ? p.year : p.year - 1;
  const out: string[] = [];
  for (let i = 0; i < count; i++, lastEndYear--) {
    out.push(`${lastEndYear - 1}-${String(lastEndYear % 100).padStart(2, '0')}`);
  }
  return out;
}
