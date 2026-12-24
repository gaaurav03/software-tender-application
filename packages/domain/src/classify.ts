import { allSoftwareTerms, type RulesConfig } from './rules';
import { countTerms, findTerms, normalizeText } from './terms';
import { isScorable, type WorkType } from './types';

/** Stage 1, step 1: title rules (PRD §7). */
export interface TitleResult {
  outcome: 'reject' | 'read_documents';
  workType: WorkType | null;
  /** Saved with the result so a reviewer can see which rule matched. */
  rule: string;
  softwareTerms: string[];
  nonSoftwareTerms: { category: 'hardware' | 'resale' | 'other_services' | 'works_and_goods'; term: string }[];
  /** Cut-off or generic titles skip the quick listing check and go straight to the documents. */
  generic: boolean;
}

export function classifyTitle(title: string, rules: RulesConfig): TitleResult {
  const softwareTerms = findTerms(title, allSoftwareTerms(rules));
  const nonSoftwareTerms = [
    ...findTerms(title, rules.terms.hardware).map((term) => ({ category: 'hardware' as const, term })),
    ...findTerms(title, rules.terms.resale).map((term) => ({ category: 'resale' as const, term })),
    ...findTerms(title, rules.terms.otherServices).map((term) => ({ category: 'other_services' as const, term })),
    ...findTerms(title, rules.terms.worksAndGoods ?? []).map((term) => ({ category: 'works_and_goods' as const, term })),
  ];
  const trimmed = title.trim();
  const generic =
    /(\.\.\.|…)$/.test(trimmed) ||
    rules.terms.genericTitles.some((g) => normalizeText(trimmed).startsWith(normalizeText(g))) ||
    normalizeText(trimmed).trim().split(' ').length < 3;

  if (softwareTerms.length === 0 && nonSoftwareTerms.length > 0 && !generic) {
    const first = nonSoftwareTerms[0]!;
    const workType: WorkType =
      first.category === 'hardware' ? 'hardware' : first.category === 'resale' ? 'licence_resale' : 'other_services';
    return { outcome: 'reject', workType, rule: `title:${first.category}:"${first.term}"`, softwareTerms, nonSoftwareTerms, generic };
  }
  return {
    outcome: 'read_documents',
    workType: null,
    rule: generic ? 'title:generic' : softwareTerms.length ? `title:software:"${softwareTerms[0]}"` : 'title:no_clear_terms',
    softwareTerms,
    nonSoftwareTerms,
    generic,
  };
}

export interface WorkTypeJudgement {
  workType: WorkType;
  confidence: number; // 0..1
  reason: string;
  /** Non-software parts found, listed for Mixed tenders (EC-37). */
  nonSoftwareParts?: string[];
  method: 'title_rule' | 'listing_check' | 'document' | 'person';
}

/**
 * Deterministic reading of a scope of work. Counts scope terms per work type and judges by the
 * balance. Used as the default AiReader and as a cross-check when an AI model is configured.
 */
export function classifyScopeText(scope: string, rules: RulesConfig): WorkTypeJudgement {
  const counts = Object.fromEntries(
    Object.entries(rules.scope).map(([k, terms]) => [k, countTerms(scope, terms)]),
  ) as Record<keyof RulesConfig['scope'], number>;
  // "Annual maintenance" of lifts is not software support: support terms need something software nearby.
  const context = rules.terms.softwareContext;
  if (context?.length && counts.support > 0 && countTerms(scope, context) === 0) counts.support = 0;

  const software = counts.custom_build + counts.support + counts.testing_integration + counts.staffing;
  const nonSoftware = counts.hardware + counts.licence_resale + counts.other_services;
  const total = software + nonSoftware;
  if (total === 0) return { workType: 'unsure', confidence: 0.3, reason: 'No recognisable scope terms', method: 'document' };

  const nonSoftwareParts = [
    ...findTerms(scope, rules.scope.hardware),
    ...findTerms(scope, rules.scope.other_services),
    ...findTerms(scope, rules.scope.licence_resale),
  ];

  if (software === 0) {
    const best = (['hardware', 'licence_resale', 'other_services'] as const).reduce((a, b) => (counts[b] > counts[a] ? b : a));
    const conf = Math.min(0.97, 0.75 + 0.05 * counts[best]);
    return { workType: best, confidence: conf, reason: `Scope mentions only non-software work (${nonSoftwareParts.slice(0, 3).join(', ')})`, method: 'document' };
  }

  const softwareShare = software / total;
  if (nonSoftware > 0 && softwareShare < 0.35) {
    // Mostly non-software with some software terms. Software in a minor role is still not software work.
    const best = (['hardware', 'licence_resale', 'other_services'] as const).reduce((a, b) => (counts[b] > counts[a] ? b : a));
    return { workType: best, confidence: 0.6 + 0.3 * (1 - softwareShare), reason: `Scope is mainly ${best.replace('_', ' ')}; software is incidental`, method: 'document' };
  }
  if (nonSoftware > 0 && softwareShare < 0.7) {
    return { workType: 'mixed', confidence: 0.8, reason: 'Scope combines software with non-software work', nonSoftwareParts, method: 'document' };
  }

  // Pure software: pick the sub-type. Staffing wins only when it clearly dominates.
  const order = ['custom_build', 'support', 'testing_integration', 'staffing'] as const;
  let best: (typeof order)[number] = 'custom_build';
  for (const k of order) if (counts[k] > counts[best]) best = k;
  if (counts.staffing >= 2 && counts.staffing >= counts[best] * 0.8) best = 'staffing';
  const margin = counts[best] / Math.max(1, software);
  const conf = Math.min(0.97, 0.7 + 0.04 * software + 0.1 * margin);
  return {
    workType: best,
    confidence: Number(conf.toFixed(2)),
    reason: `Scope describes ${best.replace('_', ' ')} work (${software} software term${software === 1 ? '' : 's'})`,
    nonSoftwareParts: nonSoftwareParts.length ? nonSoftwareParts : undefined,
    method: 'document',
  };
}

export interface WorkTypeDecision {
  status: 'score' | 'reject' | 'review';
  judgement: WorkTypeJudgement;
  why: string;
}

/**
 * Combines the steps in the PRD's order: title rules, quick listing check, documents, confidence rule.
 * The scope of work overrides the title. Below 0.75 goes to the review queue. A model alone may
 * never reject below 0.90.
 */
export function decideWorkType(
  input: { title: TitleResult; listing?: WorkTypeJudgement | null; document?: WorkTypeJudgement | null },
  rules: RulesConfig,
): WorkTypeDecision {
  const { autoScoreConfidence, aiRejectConfidence } = rules.thresholds;
  if (input.title.outcome === 'reject' && input.title.workType) {
    return {
      status: 'reject',
      judgement: { workType: input.title.workType, confidence: 0.95, reason: `Title rule ${input.title.rule}`, method: 'title_rule' },
      why: 'Clear non-software terms in the title and no software-work terms',
    };
  }
  const j = input.document ?? (input.title.generic ? null : input.listing) ?? null;
  if (!j) {
    return {
      status: 'review',
      judgement: { workType: 'unsure', confidence: 0, reason: 'Vague title and no readable document', method: 'listing_check' },
      why: 'Nothing readable to decide from',
    };
  }
  if (j.workType === 'unsure' || j.confidence < autoScoreConfidence) {
    return { status: 'review', judgement: j, why: `Confidence ${j.confidence.toFixed(2)} is below ${autoScoreConfidence}` };
  }
  if (isScorable(j.workType)) return { status: 'score', judgement: j, why: j.reason };
  if (j.confidence < aiRejectConfidence) {
    return { status: 'review', judgement: j, why: `Would reject, but confidence ${j.confidence.toFixed(2)} is below ${aiRejectConfidence}` };
  }
  return { status: 'reject', judgement: j, why: j.reason };
}
