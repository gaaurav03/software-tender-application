import { HOUR } from './dates';
import type { RulesConfig } from './rules';

export type AlertLevel = 'instant' | 'closing_soon' | 'digest' | 'dashboard';

export interface AlertInput {
  isSoftware: boolean;
  total: number | null;
  pointsBeforeTimeLeft: number | null;
  eligibility: 'pass' | 'pass_relaxation' | 'fail' | 'unknown' | null;
  closingAt: Date | null;
  now: Date;
  isReverseAuction?: boolean;
  isLimitedTender?: boolean;
  companyNamedInLimited?: boolean;
  portalStatus?: string;
}

/** What the score triggers (PRD §7). Returns the level and the reason shown with it. */
export function decideAlertLevel(i: AlertInput, rules: RulesConfig): { level: AlertLevel; reason: string } {
  const t = rules.thresholds;
  if (!i.isSoftware || i.total === null) return { level: 'dashboard', reason: 'Not software work' };
  if (i.closingAt && i.closingAt.getTime() <= i.now.getTime()) return { level: 'dashboard', reason: 'Already closed' };
  if (i.portalStatus && ['cancelled', 'closed', 'awarded'].includes(i.portalStatus)) return { level: 'dashboard', reason: `Portal status ${i.portalStatus}` };
  if (i.isReverseAuction) return { level: 'dashboard', reason: 'Price round for earlier bidders' }; // EC-04/05
  if (i.isLimitedTender && !i.companyNamedInLimited) return { level: 'dashboard', reason: 'Limited tender for invited sellers' }; // EC-11
  // Software work that fails eligibility is never hidden, but never an instant alert either.
  if (i.eligibility === 'fail') return { level: 'digest', reason: 'Fails eligibility; shown with the failed condition' };
  const closingSoon = !!i.closingAt && i.closingAt.getTime() - i.now.getTime() < t.closingSoonHours * HOUR;
  if (closingSoon && (i.pointsBeforeTimeLeft ?? 0) >= t.closingSoonMinPointsBeforeTime) {
    return { level: 'closing_soon', reason: `Closes within ${t.closingSoonHours} hours` };
  }
  if (i.total >= t.instantAlert) return { level: 'instant', reason: `Score ${i.total} ≥ ${t.instantAlert}` };
  if (i.total >= t.digest) return { level: 'digest', reason: `Score ${i.total} between ${t.digest} and ${t.instantAlert - 1}` };
  return { level: 'dashboard', reason: `Score ${i.total} below ${t.digest}` };
}

/** EC-49: send the top N individually, then one summary. Tenders closing within 48 hours are always individual. */
export function splitAlertBurst<T extends { total: number; closingAt: Date | null }>(items: T[], now: Date, maxIndividual: number, closingSoonHours = 48) {
  const urgent = items.filter((x) => x.closingAt && x.closingAt.getTime() - now.getTime() < closingSoonHours * HOUR);
  const rest = items.filter((x) => !urgent.includes(x)).sort((a, b) => b.total - a.total);
  const slots = Math.max(0, maxIndividual - urgent.length);
  return { individual: [...urgent, ...rest.slice(0, slots)], summary: rest.slice(slots) };
}
