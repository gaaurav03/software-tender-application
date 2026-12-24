/**
 * PRD §7 "Learning from feedback": once a week, show the admin which rules and terms caused wrong
 * results. This only explains and suggests. Rules are changed by a person, tested on the labelled set
 * and saved as a new version; nothing here changes a rule.
 */

export interface FeedbackItem {
  tenderId: string;
  title: string;
  relevant: boolean;
  reason: string | null;
  correctedWorkType: string | null;
  /** The system's decision at the time of the feedback (the assessment it was given on). */
  decision: { status: 'score' | 'reject' | 'review'; workType: string; method: string; alertLevel: string | null };
  /** The title rule saved when the listing was classified. */
  titleRule: { rule: string; softwareTerms: string[]; nonSoftwareTerms: { category: string; term: string }[] } | null;
}

export type FeedbackOutcome = 'correct_alert' | 'false_alert' | 'missed' | 'correct_reject' | 'in_review';

export interface Cause {
  key: string;
  kind: 'software_term' | 'non_software_term' | 'title_rule' | 'document_reading' | 'listing_check';
  label: string;
  /** Wrong results this cause took part in. */
  wrong: number;
  /** Results it took part in that people confirmed as right. */
  right: number;
  examples: { tenderId: string; title: string; reason: string | null; outcome: FeedbackOutcome }[];
  suggestion: string;
}

export interface FeedbackReview {
  counts: Record<FeedbackOutcome, number> & { total: number };
  /** Share of instant alerts with feedback that were marked relevant; null without any. */
  instantPrecision: number | null;
  instantWithFeedback: number;
  causes: Cause[];
  workTypeCorrections: { from: string; to: string; count: number }[];
}

const SURFACED = new Set(['instant', 'closing_soon', 'digest']);
const INSTANT = new Set(['instant', 'closing_soon']);

export function outcomeOf(i: FeedbackItem): FeedbackOutcome {
  if (i.decision.status === 'review') return 'in_review';
  const saidYes = i.decision.status === 'score' && SURFACED.has(i.decision.alertLevel ?? '');
  if (saidYes) return i.relevant ? 'correct_alert' : 'false_alert';
  return i.relevant ? 'missed' : 'correct_reject';
}

/** The parts of the decision that pushed it the way it went, one key per cause. */
function causesOf(i: FeedbackItem, outcome: FeedbackOutcome): { key: string; kind: Cause['kind']; label: string }[] {
  const out: { key: string; kind: Cause['kind']; label: string }[] = [];
  const saidYes = outcome === 'correct_alert' || outcome === 'false_alert';
  if (saidYes) {
    for (const t of i.titleRule?.softwareTerms ?? []) out.push({ key: `sw:${t.toLowerCase()}`, kind: 'software_term', label: `Software term "${t}"` });
    if (i.decision.method === 'document') out.push({ key: 'doc:yes', kind: 'document_reading', label: 'Scope of work read as software work' });
    if (i.decision.method === 'listing_check') out.push({ key: 'listing:yes', kind: 'listing_check', label: 'Quick listing check said software work' });
  } else if (outcome === 'missed' || outcome === 'correct_reject') {
    if (i.decision.method === 'title_rule' && i.titleRule) {
      const terms = i.titleRule.nonSoftwareTerms;
      if (terms.length) for (const t of terms) out.push({ key: `nsw:${t.term.toLowerCase()}`, kind: 'non_software_term', label: `Rejected on "${t.term}" (${t.category.replace('_', ' ')})` });
      else out.push({ key: `rule:${i.titleRule.rule}`, kind: 'title_rule', label: `Title rule ${i.titleRule.rule}` });
    } else if (i.decision.method === 'document') {
      out.push({ key: 'doc:no', kind: 'document_reading', label: 'Scope of work read as not software work' });
    } else if (i.decision.status === 'score') {
      out.push({ key: 'score:low', kind: 'title_rule', label: 'Scored below the digest level' });
    }
  }
  return out;
}

function suggestion(c: Omit<Cause, 'suggestion'>): string {
  const n = (k: number, word: string) => `${k} ${word}${k === 1 ? '' : 's'}`;
  switch (c.kind) {
    case 'software_term':
      return c.right === 0
        ? `Every tender it matched was marked Not relevant (${n(c.wrong, 'tender')}). Consider removing it from the matching terms and keeping it for the keyword search only.`
        : `Matched ${n(c.wrong, 'tender')} marked Not relevant and ${c.right} relevant. Consider requiring a second software term alongside it.`;
    case 'non_software_term':
      return `${n(c.wrong, 'tender')} rejected on this term alone ${c.wrong === 1 ? 'was' : 'were'} relevant. Consider sending such titles to document reading instead of rejecting them on the title.`;
    case 'document_reading':
      return c.key === 'doc:yes'
        ? 'The scope reading counted these as software work. Check the scope terms for the work types involved.'
        : 'The scope reading missed software work. Add the scope terms these tenders used.';
    case 'listing_check':
      return 'The quick listing check was confident but wrong. Check its confidence threshold.';
    default:
      return 'Check this rule against the labelled set before the next rules version.';
  }
}

export function reviewFeedback(items: FeedbackItem[]): FeedbackReview {
  // One answer per tender: the latest one counts (items arrive newest first).
  const seen = new Set<string>();
  const latest = items.filter((i) => (seen.has(i.tenderId) ? false : (seen.add(i.tenderId), true)));
  const counts = { correct_alert: 0, false_alert: 0, missed: 0, correct_reject: 0, in_review: 0, total: latest.length };
  const causes = new Map<string, Omit<Cause, 'suggestion'>>();
  const corrections = new Map<string, { from: string; to: string; count: number }>();
  let instantRelevant = 0;
  let instantTotal = 0;

  for (const i of latest) {
    const outcome = outcomeOf(i);
    counts[outcome]++;
    if (i.decision.status === 'score' && INSTANT.has(i.decision.alertLevel ?? '')) {
      instantTotal++;
      if (i.relevant) instantRelevant++;
    }
    const wrong = outcome === 'false_alert' || outcome === 'missed';
    for (const c of causesOf(i, outcome)) {
      const cur = causes.get(c.key) ?? { ...c, wrong: 0, right: 0, examples: [] };
      if (wrong) {
        cur.wrong++;
        cur.examples.push({ tenderId: i.tenderId, title: i.title, reason: i.reason, outcome });
      } else cur.right++;
      causes.set(c.key, cur);
    }
    if (i.correctedWorkType && i.correctedWorkType !== i.decision.workType) {
      const k = `${i.decision.workType}>${i.correctedWorkType}`;
      const cur = corrections.get(k) ?? { from: i.decision.workType, to: i.correctedWorkType, count: 0 };
      cur.count++;
      corrections.set(k, cur);
    }
  }

  return {
    counts,
    instantPrecision: instantTotal ? instantRelevant / instantTotal : null,
    instantWithFeedback: instantTotal,
    causes: [...causes.values()]
      .filter((c) => c.wrong > 0)
      .map((c) => ({ ...c, suggestion: suggestion(c) }))
      .sort((a, b) => b.wrong - a.wrong || a.right - b.right || a.label.localeCompare(b.label)),
    workTypeCorrections: [...corrections.values()].sort((a, b) => b.count - a.count),
  };
}
