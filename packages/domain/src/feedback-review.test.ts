import { describe, expect, it } from 'vitest';
import { outcomeOf, reviewFeedback, type FeedbackItem } from './feedback-review';

const item = (p: Partial<FeedbackItem> & { tenderId: string }): FeedbackItem => ({
  title: `Tender ${p.tenderId}`,
  relevant: true,
  reason: null,
  correctedWorkType: null,
  decision: { status: 'score', workType: 'custom_build', method: 'document', alertLevel: 'instant' },
  titleRule: { rule: 'title:software:"web portal"', softwareTerms: ['web portal'], nonSoftwareTerms: [] },
  ...p,
});

describe('PRD §7 weekly feedback review', () => {
  it('sorts each answer by what the system did and what the person said', () => {
    expect(outcomeOf(item({ tenderId: 'a' }))).toBe('correct_alert');
    expect(outcomeOf(item({ tenderId: 'b', relevant: false }))).toBe('false_alert');
    expect(outcomeOf(item({ tenderId: 'c', decision: { status: 'reject', workType: 'hardware', method: 'title_rule', alertLevel: 'dashboard' } }))).toBe('missed');
    expect(outcomeOf(item({ tenderId: 'd', relevant: false, decision: { status: 'reject', workType: 'hardware', method: 'title_rule', alertLevel: 'dashboard' } }))).toBe('correct_reject');
    expect(outcomeOf(item({ tenderId: 'e', decision: { status: 'review', workType: 'unsure', method: 'listing_check', alertLevel: null } }))).toBe('in_review');
    // Scored but below the digest is a "no": marking it relevant means it was missed.
    expect(outcomeOf(item({ tenderId: 'f', decision: { status: 'score', workType: 'mixed', method: 'document', alertLevel: 'dashboard' } }))).toBe('missed');
  });

  it('names the software term behind false alerts, with how often it was right', () => {
    const r = reviewFeedback([
      item({ tenderId: '1', relevant: false, reason: 'Mostly CCTV', titleRule: { rule: 'x', softwareTerms: ['system integrator'], nonSoftwareTerms: [] } }),
      item({ tenderId: '2', relevant: false, titleRule: { rule: 'x', softwareTerms: ['system integrator'], nonSoftwareTerms: [] } }),
      item({ tenderId: '3', relevant: true, titleRule: { rule: 'x', softwareTerms: ['system integrator'], nonSoftwareTerms: [] } }),
      item({ tenderId: '4', relevant: true }),
    ]);
    const si = r.causes.find((c) => c.key === 'sw:system integrator')!;
    expect(si).toMatchObject({ wrong: 2, right: 1, kind: 'software_term' });
    expect(si.examples.map((e) => e.reason)).toContain('Mostly CCTV');
    expect(si.suggestion).toMatch(/second software term/);
    expect(r.causes[0]!.key).toBe('sw:system integrator'); // the worst cause comes first
    expect(r.causes.some((c) => c.key === 'sw:web portal')).toBe(false); // never wrong: not listed
    expect(r.instantPrecision).toBeCloseTo(2 / 4);
  });

  it('names the non-software term behind a relevant tender that was rejected on its title', () => {
    const r = reviewFeedback([
      item({ tenderId: '1', relevant: true, decision: { status: 'reject', workType: 'other_services', method: 'title_rule', alertLevel: 'dashboard' }, titleRule: { rule: 'title:other_services:"social media"', softwareTerms: [], nonSoftwareTerms: [{ category: 'other_services', term: 'social media' }] } }),
    ]);
    expect(r.counts.missed).toBe(1);
    expect(r.causes[0]).toMatchObject({ key: 'nsw:social media', kind: 'non_software_term', wrong: 1 });
    expect(r.causes[0]!.suggestion).toMatch(/document reading/);
    expect(r.instantPrecision).toBeNull(); // no instant alert had feedback
  });

  it('counts only the latest answer per tender, and records corrected work types', () => {
    const r = reviewFeedback([
      item({ tenderId: '1', relevant: false, correctedWorkType: 'hardware' }), // newest first
      item({ tenderId: '1', relevant: true }),
    ]);
    expect(r.counts.total).toBe(1);
    expect(r.counts.false_alert).toBe(1);
    expect(r.workTypeCorrections).toEqual([{ from: 'custom_build', to: 'hardware', count: 1 }]);
  });

  it('suggests dropping a term from matching when it was never right', () => {
    const r = reviewFeedback([item({ tenderId: '1', relevant: false, titleRule: { rule: 'x', softwareTerms: ['dashboard'], nonSoftwareTerms: [] } })]);
    expect(r.causes.find((c) => c.key === 'sw:dashboard')!.suggestion).toMatch(/keyword search only/);
  });
});
