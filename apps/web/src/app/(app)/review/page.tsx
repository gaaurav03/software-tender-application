'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { formatIST, SCORABLE_WORK_TYPES, WORK_TYPE_LABEL, type WorkType } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan } from '@/components/session';
import { Closing, Money } from '@/components/tender-bits';
import { Badge, Button, ButtonLink, Card, CardHeader, cx, EmptyState, ErrorState, Kbd, LoadingRows, Notice, PageHeader, Select, useAction, type Tone } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Item {
  id: string; kind: 'unsure_work_type' | 'unreadable_document' | 'conflict' | 'possible_duplicate' | 'needs_checking'; detail: Record<string, unknown>; created_at: string;
  tender_id: string; title: string; buyer: string; tender_number: string; closing_at: string | null; closing_time_stated: boolean; work_type: WorkType | null;
  work_type_confidence: number | null; value_paise: number | null; listed_title: string | null; scope: string | null;
  assessment: { workType: WorkType; confidence: number | null; reasons: string[] } | null;
  other: { id: string; title: string; tenderNumber: string; buyer: string } | null;
}

const KIND: Record<Item['kind'], { label: string; tone: Tone; help: string }> = {
  unsure_work_type: { label: 'Unsure work type', tone: 'warn', help: 'Confidence below 0.75, or a generic title with no readable scope. Decide whether it is software work.' },
  unreadable_document: { label: 'Unreadable document', tone: 'bad', help: 'Upload a readable copy from the tender page, or decide from what is known.' },
  conflict: { label: 'Conflicting facts', tone: 'warn', help: 'Two official sources disagree. Reminders use the earlier closing date until this is resolved.' },
  possible_duplicate: { label: 'Possible duplicate', tone: 'brand', help: 'Similar title, same buyer, close dates and values. Never joined automatically.' },
  needs_checking: { label: 'Needs checking', tone: 'warn', help: 'A key fact could not be verified with evidence.' },
};

export default function ReviewPage() {
  const q = useApi<{ items: Item[] }>('/review-queue', { refreshMs: 30_000 });
  const canReview = useCan('reviewer');
  const router = useRouter();
  const [index, setIndex] = useState(0);
  const [workType, setWorkType] = useState<WorkType>('custom_build');
  const { busy, run } = useAction();
  const items = useMemo(() => q.data?.items ?? [], [q.data]);
  const current = items[Math.min(index, items.length - 1)];

  useEffect(() => {
    if (current?.assessment?.workType && (SCORABLE_WORK_TYPES as readonly string[]).includes(current.assessment.workType)) setWorkType(current.assessment.workType);
    else setWorkType('custom_build');
  }, [current?.id, current?.assessment?.workType]);

  const resolve = useCallback(async (action: 'relevant' | 'not_relevant' | 'join' | 'keep_separate' | 'dismiss') => {
    if (!current || busy) return;
    const label = { relevant: 'Marked relevant, scoring now', not_relevant: 'Marked not relevant', join: 'Tenders joined', keep_separate: 'Kept separate', dismiss: 'Resolved' }[action];
    await run(action, () => api(`/review-queue/${current.id}/resolve`, { method: 'POST', json: { action, workType: action === 'relevant' ? workType : undefined } }), label).catch(() => undefined);
    q.setData((d) => (d ? { items: d.items.filter((i) => i.id !== current.id) } : d));
    void q.reload();
  }, [current, busy, run, workType, q]);

  /** Each item can be handled from the keyboard. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (!current) return;
      const k = e.key.toLowerCase();
      if (k === 'j' || e.key === 'ArrowDown') { e.preventDefault(); setIndex((i) => Math.min(i + 1, items.length - 1)); }
      else if (k === 'k' || e.key === 'ArrowUp') { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); }
      else if (k === 'o' || e.key === 'Enter') router.push(`/tenders/${current.tender_id}`);
      else if (current.kind === 'possible_duplicate') {
        if (k === 'm') void resolve('join');
        else if (k === 's') void resolve('keep_separate');
      } else if (k === 'r') void resolve('relevant');
      else if (k === 'n') void resolve('not_relevant');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, items.length, resolve, router]);

  if (!canReview) {
    return <><PageHeader title="Review queue" /><Card><EmptyState icon="shield" title="Reviewers only">The review queue is handled by reviewers and admins.</EmptyState></Card></>;
  }

  return (
    <>
      <PageHeader
        title="Review queue"
        description="Items that need a person. Closest to closing first, then oldest."
        actions={<span className="hidden items-center gap-1.5 text-[12px] text-muted md:flex"><Kbd>J</Kbd><Kbd>K</Kbd> move <Kbd>R</Kbd> relevant <Kbd>N</Kbd> not relevant <Kbd>M</Kbd> join <Kbd>S</Kbd> keep separate <Kbd>O</Kbd> open</span>}
      />
      {q.error && <Card><ErrorState error={q.error} onRetry={q.reload} /></Card>}
      {q.loading && <Card><LoadingRows rows={6} /></Card>}
      {q.data && items.length === 0 && (
        <Card><EmptyState icon="check" title="The queue is clear" action={<ButtonLink href="/tenders">Browse tenders</ButtonLink>}>Unsure work types, unreadable documents, conflicts and possible duplicates appear here.</EmptyState></Card>
      )}
      {items.length > 0 && current && (
        <div className="grid gap-5 lg:grid-cols-[360px_minmax(0,1fr)]">
          <Card className="lg:sticky lg:top-6 lg:self-start">
            <CardHeader title={`${items.length} waiting`} />
            <ul className="scrollbar-thin max-h-[70vh] divide-y divide-line overflow-y-auto" role="listbox" aria-label="Review items">
              {items.map((i, n) => (
                <li key={i.id} role="option" aria-selected={i.id === current.id}>
                  <button onClick={() => setIndex(n)} className={cx('block w-full px-4 py-3 text-left transition-colors', i.id === current.id ? 'bg-brand-soft/60 shadow-[inset_3px_0_0_var(--color-brand)]' : 'hover:bg-[#fbfbf9]')}>
                    <div className="flex items-center justify-between gap-2">
                      <Badge tone={KIND[i.kind].tone}>{KIND[i.kind].label}</Badge>
                      <span className="text-[11.5px] text-faint">{formatIST(i.created_at).split(', ')[1]}</span>
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-[13px] font-medium">{i.title}</p>
                    <p className="mt-0.5 truncate text-[12px] text-muted">{i.buyer}</p>
                  </button>
                </li>
              ))}
            </ul>
          </Card>

          <Card className="animate-[var(--animate-fade-in)]" key={current.id}>
            <div className="border-b border-line px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={KIND[current.kind].tone}>{KIND[current.kind].label}</Badge>
                <span className="font-mono text-[12px] text-muted">{current.tender_number}</span>
              </div>
              <h2 className="mt-2 text-[18px] font-semibold leading-snug">{current.title}</h2>
              <p className="mt-0.5 text-[13px] text-muted">{current.buyer}</p>
              {current.listed_title && current.listed_title !== current.title && <p className="mt-1 text-[12px] text-faint">Listed as “{current.listed_title}”</p>}
            </div>
            <div className="space-y-4 px-5 py-4">
              <Notice tone="neutral" icon="info">{KIND[current.kind].help}</Notice>
              <dl className="grid gap-4 sm:grid-cols-3">
                <div><dt className="text-[12px] font-medium text-muted">Closes</dt><dd className="mt-0.5"><Closing at={current.closing_at} timeStated={current.closing_time_stated} /></dd></div>
                <div><dt className="text-[12px] font-medium text-muted">Value</dt><dd className="mt-0.5 text-[13.5px]"><Money paise={current.value_paise} /></dd></div>
                <div><dt className="text-[12px] font-medium text-muted">Best guess</dt><dd className="mt-0.5 text-[13.5px]">{current.assessment ? <>{WORK_TYPE_LABEL[current.assessment.workType]} <span className="num text-muted">({current.assessment.confidence !== null ? Number(current.assessment.confidence).toFixed(2) : '—'})</span></> : 'Not classified'}</dd></div>
              </dl>
              {current.scope ? (
                <div>
                  <h3 className="mb-1 text-[12px] font-medium text-muted">Scope from the document</h3>
                  <p className="rounded-lg border border-line bg-canvas px-3.5 py-3 text-[13.5px] leading-relaxed text-ink-2">{current.scope}</p>
                </div>
              ) : (
                <p className="text-[13px] italic text-muted">No readable scope of work. Open the tender to see the documents.</p>
              )}
              {current.assessment?.reasons?.filter(Boolean).length ? <ul className="list-disc space-y-0.5 pl-5 text-[12.5px] text-muted">{current.assessment.reasons.filter(Boolean).map((r, i) => <li key={i}>{r}</li>)}</ul> : null}
              {current.kind === 'possible_duplicate' && current.other && (
                <div className="rounded-lg border border-[#d5dcf7] bg-brand-soft/50 p-3.5">
                  <p className="text-[12px] font-medium text-brand-ink">Looks like</p>
                  <Link href={`/tenders/${current.other.id}`} className="mt-0.5 block text-[13.5px] font-medium hover:underline">{current.other.title}</Link>
                  <p className="font-mono text-[12px] text-muted">{current.other.tenderNumber}</p>
                </div>
              )}
            </div>
            <div className="flex flex-col gap-3 border-t border-line bg-canvas/60 px-5 py-3.5 sm:flex-row sm:items-center">
              {current.kind === 'possible_duplicate' ? (
                <>
                  <Button variant="primary" icon="link" loading={busy === 'join'} onClick={() => resolve('join')}>Join <Kbd>M</Kbd></Button>
                  <Button loading={busy === 'keep_separate'} onClick={() => resolve('keep_separate')}>Keep separate <Kbd>S</Kbd></Button>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <Select aria-label="Work type" value={workType} onChange={(e) => setWorkType(e.target.value as WorkType)} className="w-[200px]">
                      {SCORABLE_WORK_TYPES.map((w) => <option key={w} value={w}>{WORK_TYPE_LABEL[w]}</option>)}
                    </Select>
                    <Button variant="primary" icon="check" loading={busy === 'relevant'} onClick={() => resolve('relevant')}>Relevant <Kbd>R</Kbd></Button>
                  </div>
                  <Button icon="x" loading={busy === 'not_relevant'} onClick={() => resolve('not_relevant')}>Not relevant <Kbd>N</Kbd></Button>
                </>
              )}
              <ButtonLink href={`/tenders/${current.tender_id}`} variant="ghost" icon="external" className="sm:ml-auto">Open tender</ButtonLink>
            </div>
          </Card>
        </div>
      )}
    </>
  );
}
