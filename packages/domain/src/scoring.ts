import { DAY } from './dates';
import type { EligibilityResult } from './eligibility';
import { formatINRCompact } from './money';
import type { RulesConfig } from './rules';
import { findTerms } from './terms';
import { WORK_TYPE_LABEL, type ScorableWorkType } from './types';

/** Stage 2. Plain arithmetic in code: the AI supplies facts and the work type, never the score. */

export type SkillsMatch = 'main' | 'related' | 'not_stated' | 'unknown_to_company';
export type LocationMatch = 'remote_or_preferred' | 'not_stated' | 'onsite_elsewhere';

export interface ScoreInput {
  workType: ScorableWorkType;
  skills: SkillsMatch;
  skillTerms?: string[];
  valuePaise: number | null;
  preferredValue: { minPaise: number; maxPaise: number };
  eligibility: EligibilityResult['overall'];
  closingAt: Date | null;
  now: Date;
  location: LocationMatch;
}

export interface ScorePart {
  key: 'work_type' | 'skills' | 'value' | 'eligibility' | 'time_left' | 'location';
  label: string;
  points: number;
  max: number;
  reason: string;
}

export interface ScoreResult {
  total: number;
  parts: ScorePart[];
  /** Total without the time-left part, used by the "Closing soon" rule. */
  pointsBeforeTimeLeft: number;
}

export function matchSkills(text: string, profile: { mainSkills: string[]; relatedSkills: string[] }, vocabulary: string[]) {
  const main = findTerms(text, profile.mainSkills);
  if (main.length) return { match: 'main' as const, terms: main };
  const related = findTerms(text, profile.relatedSkills);
  if (related.length) return { match: 'related' as const, terms: related };
  const tech = findTerms(text, vocabulary);
  if (tech.length) return { match: 'unknown_to_company' as const, terms: tech };
  return { match: 'not_stated' as const, terms: [] };
}

export function scoreValue(valuePaise: number | null, range: { minPaise: number; maxPaise: number }) {
  if (valuePaise === null) return 'not_stated' as const;
  if (valuePaise >= range.minPaise && valuePaise <= range.maxPaise) return 'in_range' as const;
  if ((valuePaise < range.minPaise && valuePaise * 2 >= range.minPaise) || (valuePaise > range.maxPaise && valuePaise <= range.maxPaise * 2)) {
    return 'near_range' as const;
  }
  return 'outside' as const;
}

export function timeLeftBand(closingAt: Date | null, now: Date) {
  if (!closingAt) return 'none' as const;
  const ms = closingAt.getTime() - now.getTime();
  if (ms >= 10 * DAY) return 'ten_plus' as const;
  if (ms >= 5 * DAY) return 'five_to_nine' as const;
  if (ms >= 2 * DAY) return 'two_to_four' as const;
  return 'under_two' as const;
}

export function scoreTender(input: ScoreInput, rules: RulesConfig): ScoreResult {
  const P = rules.points;
  const parts: ScorePart[] = [];
  const maxWork = Math.max(...Object.values(P.workType));

  parts.push({ key: 'work_type', label: 'Work type', points: P.workType[input.workType], max: maxWork, reason: WORK_TYPE_LABEL[input.workType] });

  const skillPts = { main: P.skills.main, related: P.skills.related, not_stated: P.skills.notStated, unknown_to_company: P.skills.unknownToCompany }[input.skills];
  const skillReason = {
    main: `Main skill needed${input.skillTerms?.length ? `: ${input.skillTerms.slice(0, 3).join(', ')}` : ''}`,
    related: `Related skill${input.skillTerms?.length ? `: ${input.skillTerms.slice(0, 3).join(', ')}` : ''}`,
    not_stated: 'Technology not stated',
    unknown_to_company: `Technology unknown to the company${input.skillTerms?.length ? `: ${input.skillTerms.slice(0, 3).join(', ')}` : ''}`,
  }[input.skills];
  parts.push({ key: 'skills', label: 'Skills', points: skillPts, max: P.skills.main, reason: skillReason });

  const vBand = scoreValue(input.valuePaise, input.preferredValue);
  const range = `${formatINRCompact(input.preferredValue.minPaise)} to ${formatINRCompact(input.preferredValue.maxPaise)}`;
  parts.push({
    key: 'value', label: 'Value', max: P.value.inRange,
    points: { in_range: P.value.inRange, near_range: P.value.nearRange, not_stated: P.value.notStated, outside: P.value.outside }[vBand],
    reason: {
      in_range: `${formatINRCompact(input.valuePaise)} is inside ${range}`,
      near_range: `${formatINRCompact(input.valuePaise)} is near ${range}`,
      not_stated: 'Value not stated',
      outside: `${formatINRCompact(input.valuePaise)} is far outside ${range}`,
    }[vBand],
  });

  parts.push({
    key: 'eligibility', label: 'Eligibility', max: P.eligibility.pass,
    points: { pass: P.eligibility.pass, pass_relaxation: P.eligibility.passRelaxation, unknown: P.eligibility.unknown, fail: P.eligibility.fail }[input.eligibility],
    reason: { pass: 'All checks pass', pass_relaxation: 'Passes through a stated relaxation', unknown: 'Something needs checking', fail: 'A check fails' }[input.eligibility],
  });

  const tBand = timeLeftBand(input.closingAt, input.now);
  parts.push({
    key: 'time_left', label: 'Time left', max: P.timeLeft.tenPlus,
    points: { ten_plus: P.timeLeft.tenPlus, five_to_nine: P.timeLeft.fiveToNine, two_to_four: P.timeLeft.twoToFour, under_two: P.timeLeft.underTwo, none: P.timeLeft.none }[tBand],
    reason: { ten_plus: '10 days or more', five_to_nine: '5 to 9 days', two_to_four: '2 to 4 days', under_two: 'Less than 2 days', none: 'No closing date' }[tBand],
  });

  parts.push({
    key: 'location', label: 'Location', max: P.location.remoteOrPreferred,
    points: { remote_or_preferred: P.location.remoteOrPreferred, not_stated: P.location.notStated, onsite_elsewhere: P.location.onsiteElsewhere }[input.location],
    reason: { remote_or_preferred: 'Remote or a preferred state', not_stated: 'Location not confirmed', onsite_elsewhere: 'On-site outside preferred states' }[input.location],
  });

  const total = parts.reduce((s, p) => s + p.points, 0);
  const timePts = parts.find((p) => p.key === 'time_left')!.points;
  return { total, parts, pointsBeforeTimeLeft: total - timePts };
}
