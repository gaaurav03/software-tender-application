import { fromIST, istParts, HOUR } from './dates';

export interface WorkingHours {
  startHour: number; // IST, inclusive
  endHour: number; // IST, exclusive
  days: number[]; // 0 = Sunday
}
export const DEFAULT_WORKING_HOURS: WorkingHours = { startHour: 10, endHour: 19, days: [1, 2, 3, 4, 5, 6] };

/** Add working hours (default 10 AM–7 PM IST, Monday–Saturday). Used for "no decision" reminders. */
export function addWorkingHours(from: Date, hours: number, wh: WorkingHours = DEFAULT_WORKING_HOURS): Date {
  let remaining = hours * HOUR;
  let cursor = new Date(from);
  for (let guard = 0; guard < 400 && remaining > 0; guard++) {
    const p = istParts(cursor);
    const dayStart = fromIST(p.year, p.month, p.day, wh.startHour);
    const dayEnd = fromIST(p.year, p.month, p.day, wh.endHour);
    if (!wh.days.includes(p.weekday) || cursor >= dayEnd) {
      cursor = fromIST(p.year, p.month, p.day + 1, wh.startHour);
      continue;
    }
    if (cursor < dayStart) cursor = dayStart;
    const available = dayEnd.getTime() - cursor.getTime();
    if (remaining <= available) return new Date(cursor.getTime() + remaining);
    remaining -= available;
    cursor = fromIST(p.year, p.month, p.day + 1, wh.startHour);
  }
  return cursor;
}

export function isWithinWorkingHours(at: Date, wh: WorkingHours = DEFAULT_WORKING_HOURS): boolean {
  const p = istParts(at);
  return wh.days.includes(p.weekday) && p.hour >= wh.startHour && p.hour < wh.endHour;
}

export interface QuietHours {
  start: string; // "21:00" IST
  end: string; // "08:00" IST
}
export const DEFAULT_QUIET_HOURS: QuietHours = { start: '21:00', end: '08:00' };

const toMin = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

export function isQuietTime(at: Date, q: QuietHours = DEFAULT_QUIET_HOURS): boolean {
  const p = istParts(at);
  const now = p.hour * 60 + p.minute;
  const s = toMin(q.start);
  const e = toMin(q.end);
  return s <= e ? now >= s && now < e : now >= s || now < e;
}

/**
 * When a normal message may go out. Quiet hours (default 9 PM–8 AM) hold it until they end,
 * except urgent messages and tenders closing before noon the next day (PRD §9).
 */
export function deliveryTime(
  at: Date,
  opts: { quiet?: QuietHours; urgent?: boolean; closingAt?: Date | null } = {},
): Date {
  const q = opts.quiet ?? DEFAULT_QUIET_HOURS;
  if (opts.urgent || !isQuietTime(at, q)) return at;
  const p = istParts(at);
  const endMin = toMin(q.end);
  // The quiet window ends at q.end today (if we're past midnight) or tomorrow.
  const nowMin = p.hour * 60 + p.minute;
  const endToday = fromIST(p.year, p.month, p.day, Math.floor(endMin / 60), endMin % 60);
  const end = nowMin < endMin ? endToday : fromIST(p.year, p.month, p.day + 1, Math.floor(endMin / 60), endMin % 60);
  if (opts.closingAt) {
    const ep = istParts(end);
    const noonOfEndDay = fromIST(ep.year, ep.month, ep.day, 12);
    if (opts.closingAt.getTime() < noonOfEndDay.getTime()) return at;
  }
  return end;
}
