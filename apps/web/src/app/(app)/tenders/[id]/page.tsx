'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { use, useState } from 'react';
import { formatIST, WORK_TYPE_LABEL } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan } from '@/components/session';
import { AlertBadge, EligibilityBadge, Money, PortalStatusBadge, ScoreRing, TeamStatusBadge, TimeLeft } from '@/components/tender-bits';
import { Badge, Button, Card, CardHeader, cx, Dialog, ErrorState, Field, Notice, Skeleton, Tabs, Textarea, useAction } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import type { TenderDetail } from '@/lib/types';
import { DecisionPanel } from './actions';
import { EvidenceViewer, type EvidenceTarget } from './evidence';
import { MergedBanner, SameTenderCard } from './joins';
import { ActivityPanel, ChecklistPanel, DocumentsPanel, EligibilityTable, FactsPanel, ScoreBreakdown } from './sections';

const TABS = ['overview', 'facts', 'documents', 'checklist', 'activity'] as const;
type Tab = (typeof TABS)[number];

export default function TenderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const d = useApi<TenderDetail>(`/tenders/${id}`, { refreshMs: 20_000 });
  // The open tab lives in the address, so a link can point straight at a tender's documents or facts.
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const tab: Tab = (TABS as readonly string[]).includes(search.get('tab') ?? '') ? (search.get('tab') as Tab) : 'overview';
  const setTab = (t: Tab) => {
    const p = new URLSearchParams(search.toString());
    if (t === 'overview') p.delete('tab'); else p.set('tab', t);
    router.replace(`${pathname}${p.size ? `?${p}` : ''}`, { scroll: false });
  };
  const [evidence, setEvidence] = useState<EvidenceTarget | null>(null);

  if (d.error && !d.data) {
    return (
      <div className="mx-auto max-w-xl py-10">
        <Card><ErrorState error={d.error} onRetry={d.error.status === 404 ? undefined : d.reload} /></Card>
        <Link href="/tenders" className="mt-4 inline-flex items-center gap-1 text-[13px] font-medium text-brand hover:underline"><Icon name="chevronLeft" size={14} />Back to tenders</Link>
      </div>
    );
  }
  if (!d.data) return <DetailSkeleton />;

  const { tender: t, assessment: a } = d.data;
  const reading = t.pipeline_stage === 'documents' || d.data.documents.some((x) => ['pending', 'downloading', 'reading'].includes(x.read_status));
  const factsNeedingCheck = d.data.facts.filter((f) => f.certainty !== 'certain').length;
  const checklistOpen = d.data.checklist.filter((i) => i.required && i.state === 'todo').length;
  const primarySource = d.data.sightings[0];
  const listed = (t.flags?.listedTitle as string | undefined) ?? null;
  const mergedInto = d.data.joined.find((j) => j.direction === 'merged_into');

  return (
    <>
      <Link href="/tenders" className="mb-3 inline-flex items-center gap-1 text-[13px] font-medium text-muted hover:text-ink"><Icon name="chevronLeft" size={14} />Tenders</Link>

      {/* Header */}
      <div className="mb-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[12.5px] text-muted">{t.tender_number}</span>
          <TeamStatusBadge status={t.team_status} />
          <PortalStatusBadge status={t.portal_status} />
          <AlertBadge level={t.alert_level} />
          {t.is_reverse_auction && <Badge tone="neutral">Price round for earlier bidders</Badge>}
          {t.is_limited && <Badge tone="warn">Limited tender, invited sellers</Badge>}
          {reading && <Badge tone="brand"><Icon name="refresh" size={11} className="animate-spin" />Documents still being read</Badge>}
        </div>
        <h1 className="mt-2 text-[21px] font-semibold leading-snug tracking-[-0.015em] sm:text-[24px]">{t.title}</h1>
        {t.title_en && <p className="mt-0.5 text-[14px] text-muted">{t.title_en}</p>}
        <p className="mt-1 text-[13.5px] text-ink-2">{t.buyer}{t.department ? ` · ${t.department}` : ''}{t.state ? ` · ${t.state}` : ''}</p>
        {listed && listed !== t.title && <p className="mt-1 text-[12px] text-faint">Listed on the portal as “{listed}”</p>}
      </div>

      {/* Key facts strip */}
      <Card className="mb-5">
        <div className="grid grid-cols-2 divide-line sm:grid-cols-3 lg:grid-cols-[auto_repeat(4,minmax(0,1fr))] lg:divide-x [&>*]:border-line max-lg:[&>*]:border-b">
          <div className="col-span-2 flex items-center gap-3.5 p-4 sm:col-span-3 lg:col-span-1 lg:pr-6">
            <ScoreRing score={t.score} level={t.alert_level} size={56} />
            <div>
              <div className="text-[12px] font-medium text-muted">Match score</div>
              <div className="text-[13.5px] font-medium">{t.work_type ? WORK_TYPE_LABEL[t.work_type] : 'Not classified'}</div>
              <div className="mt-0.5"><EligibilityBadge value={t.eligibility} /></div>
            </div>
          </div>
          <KeyFact label="Closes">
            {t.closing_at ? <><TimeLeft at={t.closing_at} className="text-[18px]" /><div className="num text-[12px] text-muted">{formatIST(t.closing_at, t.closing_time_stated)}</div></> : <span className="text-faint italic">No closing date</span>}
            {t.closing_conflict && <Badge tone="warn" className="mt-1">Conflict: using the earlier date</Badge>}
          </KeyFact>
          <KeyFact label="Estimated value"><span className="text-[17px] font-semibold"><Money paise={t.value_paise} /></span>{t.value_text && <div className="truncate text-[12px] text-muted" title={t.value_text}>“{t.value_text}”</div>}</KeyFact>
          <KeyFact label="Deposit (EMD)"><span className="text-[17px] font-semibold"><Money paise={t.deposit_paise} /></span></KeyFact>
          <KeyFact label="Source">
            <span className="text-[13.5px] font-medium">{primarySource ? primarySource.source_name : mergedInto ? `Moved to ${mergedInto.tender_number}` : 'Unknown'}</span>
            {primarySource?.label && <div className="truncate text-[12px] text-muted" title={primarySource.label}>{primarySource.label}</div>}
            {t.portal_url ? (
              <a href={t.portal_url} target="_blank" rel="noopener noreferrer" className="mt-0.5 flex items-center gap-1 text-[12.5px] font-medium text-brand hover:underline">Open on portal<Icon name="external" size={12} /></a>
            ) : <div className="text-[12px] text-muted">{t.added_by_name ? `Added by ${t.added_by_name}` : ''}</div>}
          </KeyFact>
        </div>
        <div className="flex items-center gap-2 border-t border-line bg-warn-soft/60 px-4 py-2 text-[12.5px] font-medium text-warn">
          <Icon name="alert" size={14} />Check the official portal before acting. Dates and conditions can change.
        </div>
      </Card>

      <MergedBanner d={d.data} onChanged={d.reload} />
      {d.data.reviews.length > 0 && (
        <Notice tone="warn" icon="inbox" className="mb-5" title="In the review queue" action={<Link href="/review" className="text-[13px] font-medium underline">Open queue</Link>}>
          {d.data.reviews.map((r) => ({ unsure_work_type: 'Work type is unsure', unreadable_document: 'A document could not be read', conflict: 'Two official sources disagree', possible_duplicate: 'Possible duplicate of another tender', needs_checking: 'Key facts need checking' }[r.kind] ?? r.kind)).join(' · ')}
        </Notice>
      )}
      {d.data.related.length > 0 && (
        <Notice tone="neutral" icon="link" className="mb-5" title="Linked tenders">
          {d.data.related.map((r) => <Link key={r.id} href={`/tenders/${r.id}`} className="mr-3 underline">{r.relation === 'reverse_auction' ? 'Price round' : 'Original bid'}: {r.tender_number}</Link>)}
        </Notice>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
          <div className="mb-4 border-b border-line">
            <Tabs value={tab} onChange={setTab} tabs={[
              { value: 'overview', label: 'Overview' },
              { value: 'facts', label: 'Facts and evidence', count: factsNeedingCheck || null },
              { value: 'documents', label: 'Documents', count: d.data.documents.length },
              { value: 'checklist', label: 'Checklist', count: checklistOpen || null },
              { value: 'activity', label: 'Activity', count: d.data.comments.length || null },
            ]} />
          </div>
          <div className="space-y-5">
            {tab === 'overview' && (
              <>
                {a?.classification?.preliminary && <Notice tone="brand" icon="refresh" title="Preliminary assessment">Based on listing details while documents are read. A follow-up is sent only if eligibility, the alert level or the closing date changes.</Notice>}
                {a && a.unknowns.length > 0 && (
                  <Card>
                    <CardHeader title="Unknown or to check" icon="info" description="Unknown values are never guessed." />
                    <ul className="grid gap-x-6 gap-y-1.5 px-5 py-3.5 text-[13px] sm:grid-cols-2">
                      {a.unknowns.map((u, i) => <li key={i} className="flex gap-2"><span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />{u}</li>)}
                    </ul>
                  </Card>
                )}
                <ScoreBreakdown d={d.data} />
                <EligibilityTable d={d.data} onEvidence={setEvidence} />
                <ScopeCard d={d.data} onEvidence={setEvidence} />
              </>
            )}
            {tab === 'facts' && <FactsPanel d={d.data} onEvidence={setEvidence} onChanged={d.reload} />}
            {tab === 'documents' && <DocumentsPanel d={d.data} onChanged={d.reload} />}
            {tab === 'checklist' && <ChecklistPanel d={d.data} onChanged={d.reload} />}
            {tab === 'activity' && <ActivityPanel d={d.data} onChanged={d.reload} />}
          </div>
        </div>

        <aside className="space-y-4 lg:sticky lg:top-6 lg:self-start">
          <Card>
            <CardHeader title="Decision" icon="flag" />
            <div className="p-4">
              {mergedInto ? (
                <p className="text-[13px] text-muted">Decide on <Link href={`/tenders/${mergedInto.id}`} className="font-medium text-brand hover:underline">{mergedInto.tender_number}</Link>, the tender this was joined into.</p>
              ) : (
                <DecisionPanel d={d.data} onChanged={d.reload} />
              )}
            </div>
          </Card>
          <SideTools d={d.data} onChanged={d.reload} />
          <SameTenderCard d={d.data} onChanged={d.reload} />
        </aside>
      </div>

      <EvidenceViewer target={evidence} onClose={() => setEvidence(null)} />
    </>
  );
}

function KeyFact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 p-4">
      <div className="mb-1 text-[12px] font-medium text-muted">{label}</div>
      {children}
    </div>
  );
}

function ScopeCard({ d, onEvidence }: { d: TenderDetail; onEvidence: (t: EvidenceTarget) => void }) {
  const get = (f: string) => d.facts.find((x) => x.field === f);
  const scope = get('scope_summary');
  const rows = ['technologies', 'contract_period', 'onsite', 'evaluation_method', 'prebid_at', 'documents_required'].map(get).filter((x): x is NonNullable<typeof x> => !!x);
  if (!scope && rows.length === 0) return null;
  return (
    <Card>
      <CardHeader title="Scope at a glance" icon="layers" />
      <div className="space-y-3 px-5 py-4">
        {scope && (
          <button className="block w-full text-left" onClick={() => scope.document_id && scope.page && onEvidence({ documentId: scope.document_id, page: scope.page, quote: scope.quote, label: 'Scope of work', fileName: scope.file_name })}>
            <p className="text-[13.5px] leading-relaxed text-ink-2">{scope.display}</p>
            {scope.page && <span className="mt-1 inline-flex items-center gap-1 text-[12px] font-medium text-brand"><Icon name="quote" size={11} />Page {scope.page}</span>}
          </button>
        )}
        {rows.length > 0 && (
          <dl className="grid gap-x-6 gap-y-3 border-t border-line pt-3 sm:grid-cols-2">
            {rows.map((r) => (
              <div key={r.id} className="min-w-0">
                <dt className="text-[12px] font-medium text-muted">{{ technologies: 'Technologies', contract_period: 'Contract period', onsite: 'On-site staff', evaluation_method: 'Evaluation', prebid_at: 'Pre-bid meeting', documents_required: 'Required documents' }[r.field]}</dt>
                <dd className={cx('mt-0.5 text-[13px]', r.value === null && 'italic text-faint')}>
                  {r.display ?? 'Not stated'}
                  {r.document_id && r.page && <button onClick={() => onEvidence({ documentId: r.document_id!, page: r.page!, quote: r.quote, label: r.field, fileName: r.file_name })} className="ml-1.5 text-[11.5px] font-medium text-brand hover:underline">p. {r.page}</button>}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </Card>
  );
}

function SideTools({ d, onChanged }: { d: TenderDetail; onChanged: () => void }) {
  const canReview = useCan('reviewer');
  const [remind, setRemind] = useState(false);
  const [note, setNote] = useState('');
  const { busy, run } = useAction();
  const feedback = async (relevant: boolean) => {
    await run('fb', () => api(`/tenders/${d.tender.id}/feedback`, { method: 'POST', json: { relevant } }), 'Thanks. Feedback is reviewed weekly; rules never change automatically.').catch(() => undefined);
    onChanged();
  };
  const sendReminder = async () => {
    await run('remind', () => api<{ sent: string[]; limited: string[] }>(`/tenders/${d.tender.id}/reminders`, { method: 'POST', json: { note: note || undefined } }), (r) => (r.sent.length ? `Reminder sent to ${r.sent.join(', ')}` : `Already reminded in the last 2 hours: ${r.limited.join(', ')}`)).catch(() => undefined);
    setRemind(false);
    setNote('');
    onChanged();
  };
  const myFeedback = d.feedback[0];
  return (
    <>
      <Card>
        <div className="space-y-3 p-4">
          {canReview && <Button className="w-full" icon="bell" onClick={() => setRemind(true)} disabled={!d.tender.assignee_id} title={!d.tender.assignee_id ? 'Assign someone first' : undefined}>Send reminder</Button>}
          {canReview && !d.tender.assignee_id && <p className="-mt-1 text-[12px] text-muted">Assign someone to send a reminder.</p>}
          <div>
            <p className="mb-1.5 text-[12px] font-medium text-muted">Was this match right?</p>
            <div className="grid grid-cols-2 gap-2">
              <Button size="sm" icon="check" loading={busy === 'fb'} onClick={() => feedback(true)}>Relevant</Button>
              <Button size="sm" icon="x" loading={busy === 'fb'} onClick={() => feedback(false)}>Not relevant</Button>
            </div>
            {myFeedback && <p className="mt-1.5 text-[12px] text-muted">Last: {myFeedback.relevant ? 'Relevant' : 'Not relevant'} by {myFeedback.user_name}</p>}
          </div>
        </div>
      </Card>
      <Card>
        <CardHeader title="Following" icon="users" />
        <div className="px-4 py-3 text-[13px]">
          {d.followers.length ? <ul className="space-y-1">{d.followers.map((f) => <li key={f.id} className="flex justify-between"><span>{f.name}</span><span className="text-[12px] text-muted">{f.reason}</span></li>)}</ul> : <p className="text-muted">Nobody yet.</p>}
          <p className="mt-2 text-[12px] text-muted">Followers hear about date changes and cancellations immediately.</p>
        </div>
      </Card>
      <Card>
        <CardHeader title="Sources" icon="link" />
        <ul className="divide-y divide-line text-[13px]">
          {d.sightings.map((s) => (
            <li key={`${s.source_id}:${s.source_ref}`} className="px-4 py-2.5">
              <p className="font-medium">{s.source_name}{s.label ? <span className="font-normal text-muted"> · {s.label}</span> : null}</p>
              <p className="text-[12px] text-muted">First seen {formatIST(s.first_seen_at)}</p>
              {s.url && <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-[12px] font-medium text-brand hover:underline">Portal page</a>}
            </li>
          ))}
        </ul>
      </Card>
      <Dialog open={remind} onClose={() => setRemind(false)} size="sm" title="Send a reminder" description={`To ${d.tender.assignee_name ?? 'the assignee'} on WhatsApp. Works once every 2 hours per person.`}
        footer={<><Button onClick={() => setRemind(false)}>Cancel</Button><Button variant="primary" icon="send" loading={busy === 'remind'} onClick={sendReminder}>Send</Button></>}>
        <Field label="Note (optional)"><Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="e.g. Please upload the turnover certificate today" maxLength={300} /></Field>
      </Dialog>
    </>
  );
}

function DetailSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading tender">
      <Skeleton className="mb-4 h-4 w-20" />
      <Skeleton className="h-4 w-64" />
      <Skeleton className="mt-3 h-7 w-3/4" />
      <Skeleton className="mt-2 h-4 w-1/3" />
      <div className="mt-5 grid grid-cols-2 gap-4 rounded-xl border border-line bg-surface p-4 lg:grid-cols-5">{Array.from({ length: 5 }, (_, i) => <div key={i}><Skeleton className="h-3 w-20" /><Skeleton className="mt-2 h-6 w-28" /></div>)}</div>
      <div className="mt-5 grid gap-5 lg:grid-cols-[1fr_300px]"><Skeleton className="h-72 rounded-xl" /><Skeleton className="h-56 rounded-xl" /></div>
    </div>
  );
}
