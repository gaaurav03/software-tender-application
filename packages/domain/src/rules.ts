import type { ScorableWorkType, WorkType } from './types';

/**
 * Everything tunable lives in a versioned RulesConfig stored in the database.
 * Business code receives it as an argument and never hard-codes a term, limit or point value.
 * The starter values are in @tf/config (starter-rules.ts).
 */
export interface RulesConfig {
  version: number;
  points: {
    workType: Record<ScorableWorkType, number>;
    skills: { main: number; related: number; notStated: number; unknownToCompany: number };
    value: { inRange: number; nearRange: number; notStated: number; outside: number };
    eligibility: { pass: number; passRelaxation: number; unknown: number; fail: number };
    timeLeft: { tenPlus: number; fiveToNine: number; twoToFour: number; underTwo: number; none: number };
    location: { remoteOrPreferred: number; notStated: number; onsiteElsewhere: number };
  };
  thresholds: {
    instantAlert: number;
    digest: number;
    closingSoonHours: number;
    closingSoonMinPointsBeforeTime: number;
    autoScoreConfidence: number;
    aiRejectConfidence: number;
    depositFlagPercent: number;
    guaranteeFlagPercent: number;
    contractFlagYears: number;
    maxIndividualAlertsPerHour: number;
  };
  terms: {
    software: Record<string, string[]>;
    hardware: string[];
    resale: string[];
    otherServices: string[];
    genericTitles: string[];
  };
  /** Terms used to read the scope of work in documents. */
  scope: Record<Exclude<WorkType, 'unsure' | 'mixed'>, string[]>;
  /** Technology vocabulary for the skills part. */
  technologies: string[];
}

export function allSoftwareTerms(rules: RulesConfig): string[] {
  return Object.values(rules.terms.software).flat();
}
