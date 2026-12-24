'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { formatINR } from '@tf/domain';
import { Badge, Button, Card, CardHeader, cx, EmptyState, ErrorState, Kbd, LoadingRows, Notice, useAction } from '@/components/ui';
import { api, useApi } from '@/lib/api';

export function Kpi({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: 'ok' | 'bad' | 'warn' }) {
  return (
    <div className="rounded-xl border border-line bg-surface px-4 py-3.5">
      <p className="text-[12px] font-medium text-muted">{label}</p>
      <p className={cx('mt-1 font-semibold tabular-nums tracking-tight text-[22px]', tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : tone === 'ok' ? 'text-ok' : 'text-ink')}>{value}</p>
      {sub && <p className="mt-0.5 text-[12px] text-muted">{sub}</p>}
    </div>
  );
}

interface DelayStat { n: number; p95Seconds: number | null; withinTarget: number | null; targetMinutes: number }
interface Targets {
  discovery: DelayStat & { note: string };
  alert: DelayStat & { heldForQuietHours: number };
  precision: { alerts: number; marked: number; relevant: number; share: number | null };
  recall: { sampleId: number | null; closedAt: string | null; labelledRelevant: number; caught: number; share: number | null; open: { id: number; labelled: number; total: number } | null };
  closingDates: { correctedByPerson: number; openConflicts: number; remindersOnOutdatedVersion: number };
  silentFailures: { sourcesFailingWithoutAlarm: string[]; alarmsRaised: number };
  operations: {
    runFailures24h: number; possibleGaps7d: number; oldestQueuedJobSeconds: number | null; queuedJobs: number;
    reviewQueueOpen: number; oldestReviewItemHours: number | null; aiCostTodayPaise: number; aiCost7dPaise: number; messageFailures24h: number;
  };
}

const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`);
function duration(s: number | null) {
  if (s === null) return '—';
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172_800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} days`;
}

type Verdict = 'met' | 'missed' | 'no_data';
const VERDICT: Record<Verdict, { label: string; tone: 'ok' | 'bad' | 'neutral' }> = {
  met: { label: 'Met', tone: 'ok' },
  missed: { label: 'Not met', tone: 'bad' },
  no_data: { label: 'Not enough data', tone: 'neutral' },
};
const atLeast = (x: number | null, target: number, n: number): Verdict => (x === null || n === 0 ? 'no_data' : x >= target ? 'met' : 'missed');

export function TargetsTab({ onOpenRecall }: { onOpenRecall: () => void }) {
  const d = useApi<Targets>('/reports/targets', { refreshMs: 60_000 });
  if (d.error && !d.data) return <Card><ErrorState error={d.error} onRetry={d.reload} /></Card>;
  if (!d.data) return <Card><LoadingRows rows={6} /></Card>;
  const t = d.data;
  const rows: { measure: string; target: string; now: React.ReactNode; verdict: Verdict; how: React.ReactNode }[] = [
    {
      measure: 'Discovery delay, GeM', target: '95% within 10 min of appearing in search',
      now: t.discovery.n ? <>{pct(t.discovery.withinTarget)} on time <span className="text-muted">· 95th percentile {duration(t.discovery.p95Seconds)}</span></> : 'No new GeM software bids found by a normal check this week',
      verdict: atLeast(t.discovery.withinTarget, 0.95, t.discovery.n),
      how: <>Start time to first seen, {t.discovery.n} relevant {t.discovery.n === 1 ? 'bid' : 'bids'} in 7 days. {t.discovery.note}. First imports and catch-ups are left out.</>,
    },
    {
      measure: 'Alert delay', target: '95% of instant alerts within 5 min',
      now: t.alert.n ? <>{pct(t.alert.withinTarget)} on time <span className="text-muted">· 95th percentile {duration(t.alert.p95Seconds)}</span></> : 'No instant alerts this week',
      verdict: atLeast(t.alert.withinTarget, 0.95, t.alert.n),
      how: <>First seen to WhatsApp accepted, {t.alert.n} {t.alert.n === 1 ? 'tender' : 'tenders'}.{t.alert.heldForQuietHours ? ` ${t.alert.heldForQuietHours} held for quiet hours are counted apart.` : ''}</>,
    },
    {
      measure: 'Recall', target: 'At least 95% of relevant tenders caught',
      now: t.recall.share !== null ? <>{pct(t.recall.share)} <span className="text-muted">· {t.recall.caught} of {t.recall.labelledRelevant} relevant listings</span></> : t.recall.open ? `Sample in progress: ${t.recall.open.labelled} of ${t.recall.open.total} labelled` : 'No sample labelled yet',
      verdict: atLeast(t.recall.share, 0.95, t.recall.labelledRelevant),
      how: <>Weekly sample of up to 200 raw listings, labelled blind. The review queue counts as caught. <button className="font-medium text-brand underline-offset-2 hover:underline" onClick={onOpenRecall}>Open the sample</button></>,
    },
    {
      measure: 'Precision', target: 'At least 80% of instant alerts marked relevant',
      now: t.precision.marked ? <>{pct(t.precision.share)} <span className="text-muted">· {t.precision.relevant} of {t.precision.marked} with feedback</span></> : 'No feedback on instant alerts yet',
      verdict: atLeast(t.precision.share, 0.8, t.precision.marked),
      how: <>Relevant or Not relevant on {t.precision.alerts} instant alerts in 30 days. Alerts nobody rated are not counted.</>,
    },
    {
      measure: 'Closing date accuracy', target: 'No reminder ever uses an outdated date',
      now: <>{t.closingDates.remindersOnOutdatedVersion} reminders on an outdated date <span className="text-muted">· {t.closingDates.correctedByPerson} corrected by a person, {t.closingDates.openConflicts} open conflicts</span></>,
      verdict: t.closingDates.remindersOnOutdatedVersion === 0 ? 'met' : 'missed',
      how: <>Reminders sent after their tender&apos;s closing date changed. The labelled test documents and change-notice tests run in the test suite.</>,
    },
    {
      measure: 'Silent failures', target: 'A broken source raises an alarm within 30 min',
      now: t.silentFailures.sourcesFailingWithoutAlarm.length ? <span className="text-bad">{t.silentFailures.sourcesFailingWithoutAlarm.join(', ')}</span> : <>None <span className="text-muted">· {t.silentFailures.alarmsRaised} alarms raised in 7 days</span></>,
      verdict: t.silentFailures.sourcesFailingWithoutAlarm.length ? 'missed' : 'met',
      how: <>Active sources with no success for 30 minutes and no alarm sent. The failure drills prove the alarm path.</>,
    },
  ];
  const o = t.operations;
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="Targets" icon="check" description="PRD section 1, measured the way the PRD says. Refreshes every minute." />
        <div className="divide-y divide-line">
          {rows.map((r) => (
            <div key={r.measure} className="grid gap-2 px-5 py-3.5 md:grid-cols-[200px_minmax(0,1fr)_120px] md:items-start md:gap-4">
              <div>
                <p className="text-[13.5px] font-medium text-ink">{r.measure}</p>
                <p className="text-[12px] text-muted">{r.target}</p>
              </div>
              <div className="min-w-0">
                <p className="text-[13.5px] text-ink">{r.now}</p>
                <p className="mt-0.5 text-[12px] text-muted">{r.how}</p>
              </div>
              <div className="md:text-right"><Badge tone={VERDICT[r.verdict].tone} dot>{VERDICT[r.verdict].label}</Badge></div>
            </div>
          ))}
        </div>
      </Card>
      <Card>
        <CardHeader title="Monitoring" icon="pulse" description="What PRD section 12 asks to track, besides the delays above." />
        <div className="grid grid-cols-2 gap-3 p-5 lg:grid-cols-4">
          <Kpi label="Failed runs (24 h)" value={o.runFailures24h} tone={o.runFailures24h ? 'warn' : undefined} />
          <Kpi label="Possible gaps (7 days)" value={o.possibleGaps7d} sub="Feed checks with no rows in common" tone={o.possibleGaps7d ? 'warn' : undefined} />
          <Kpi label="Oldest waiting job" value={duration(o.oldestQueuedJobSeconds)} sub={`${o.queuedJobs} jobs waiting`} tone={(o.oldestQueuedJobSeconds ?? 0) > 600 ? 'warn' : undefined} />
          <Kpi label="Review queue" value={o.reviewQueueOpen} sub={o.oldestReviewItemHours !== null ? `Oldest ${o.oldestReviewItemHours} h` : 'Empty'} tone={(o.oldestReviewItemHours ?? 0) > 4 ? 'warn' : undefined} />
          <Kpi label="AI cost today" value={formatINR(o.aiCostTodayPaise)} sub={`${formatINR(o.aiCost7dPaise)} in 7 days`} />
          <Kpi label="Message failures (24 h)" value={o.messageFailures24h} sub="Failed or uncertain" tone={o.messageFailures24h ? 'warn' : undefined} />
          <Kpi label="Instant alert precision" value={pct(t.precision.share)} sub="Feedback, 30 days" tone={t.precision.share !== null && t.precision.share < 0.8 ? 'bad' : undefined} />
          <Kpi label="Recall (last sample)" value={pct(t.recall.share)} sub={t.recall.closedAt ? new Date(t.recall.closedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) : 'No sample yet'} tone={t.recall.share !== null && t.recall.share < 0.95 ? 'bad' : undefined} />
        </div>
      </Card>
    </div>
  );
}

// ---------- recall sample ----------

interface SampleItem { tender_id: string; position: number; title: string; buyer: string; source: string | null; label: boolean | null; system_verdict: 'software' | 'review' | 'rejected' | null }
interface Sample { id: number; created_at: string; closed_at: string | null; created_by_name: string; items: SampleItem[] }

export function RecallTab() {
  const d = useApi<{ sample: Sample | null }>('/reports/recall-sample');
  const { busy, run } = useAction();
  const [index, setIndex] = useState(0);
  const sample = d.data?.sample ?? null;
  const open = !!sample && !sample.closed_at;
  const items = sample?.items ?? [];
  const labelled = items.filter((i) => i.label !== null).length;

  const label = useCallback(async (item: SampleItem, software: boolean) => {
    if (!sample) return;
    d.setData((x) => (x?.sample ? { sample: { ...x.sample, items: x.sample.items.map((i) => (i.tender_id === item.tender_id ? { ...i, label: software } : i)) } } : x));
    try {
      await api(`/reports/recall-sample/${sample.id}/label`, { method: 'POST', json: { tenderId: item.tender_id, software } });
      // Move on to the next unlabelled listing.
      const next = items.findIndex((i, n) => n > items.indexOf(item) && i.label === null);
      if (next >= 0) setIndex(next);
    } catch {
      void d.reload();
    }
  }, [sample, items, d]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(t.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      const cur = items[index];
      if (k === 'j' || e.key === 'ArrowDown') { e.preventDefault(); setIndex((i) => Math.min(i + 1, items.length - 1)); }
      else if (k === 'k' || e.key === 'ArrowUp') { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); }
      else if (cur && k === 'y') void label(cur, true);
      else if (cur && k === 'n') void label(cur, false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, items, index, label]);

  const start = () => void run('start', async () => { await api('/reports/recall-sample', { method: 'POST' }); setIndex(0); await d.reload(); }, 'Sample drawn').catch(() => undefined);
  const close = () => void run('close', async () => { await api(`/reports/recall-sample/${sample!.id}/close`, { method: 'POST' }); await d.reload(); }, 'Sample closed').catch(() => undefined);

  if (d.error && !d.data) return <Card><ErrorState error={d.error} onRetry={d.reload} /></Card>;
  if (!d.data) return <Card><LoadingRows rows={6} /></Card>;

  if (!sample) {
    return (
      <Card>
        <EmptyState icon="check" title="No recall sample yet" action={<Button variant="primary" icon="plus" loading={busy === 'start'} onClick={start}>Draw this week&apos;s sample</Button>}>
          Up to 200 raw listings first seen in the last 7 days, chosen at random from every source. You label each one without seeing what the system decided, then recall is worked out from your labels.
        </EmptyState>
      </Card>
    );
  }

  if (!open) {
    const relevant = items.filter((i) => i.label);
    const caught = relevant.filter((i) => i.system_verdict !== 'rejected');
    const missed = relevant.filter((i) => i.system_verdict === 'rejected');
    const falseAlarms = items.filter((i) => i.label === false && i.system_verdict === 'software');
    const recall = relevant.length ? caught.length / relevant.length : null;
    return (
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi label="Recall" value={pct(recall)} sub="Target 95%" tone={recall === null ? undefined : recall >= 0.95 ? 'ok' : 'bad'} />
          <Kpi label="Relevant listings" value={relevant.length} sub={`of ${items.length} labelled`} />
          <Kpi label="Missed" value={missed.length} tone={missed.length ? 'bad' : undefined} />
          <Kpi label="Scored but not software" value={falseAlarms.length} tone={falseAlarms.length ? 'warn' : undefined} />
        </div>
        <Card>
          <CardHeader title="Missed tenders" icon="alert" description="Each one needs a written cause and a new test (PRD section 13)." actions={<Button icon="plus" loading={busy === 'start'} onClick={start}>Draw a new sample</Button>} />
          {missed.length === 0 ? <p className="px-5 py-4 text-[13px] text-muted">None. Every listing labelled as software work was scored or sent to review.</p> : (
            <ul className="divide-y divide-line">
              {missed.map((i) => (
                <li key={i.tender_id} className="flex items-center justify-between gap-3 px-5 py-3">
                  <div className="min-w-0"><Link href={`/tenders/${i.tender_id}`} className="block truncate text-[13.5px] font-medium text-ink hover:text-brand">{i.title}</Link><p className="truncate text-[12px] text-muted">{i.buyer} · {i.source}</p></div>
                  <Badge tone="bad">Rejected</Badge>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <p className="text-[12px] text-muted">Sample #{sample.id}, drawn by {sample.created_by_name}, closed {new Date(sample.closed_at!).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })}.</p>
      </div>
    );
  }

  return (
    <Card>
      <CardHeader
        title={`Recall sample #${sample.id}`}
        icon="check"
        description={<>Is each listing software work the company does? Answer from the title and buyer, or open it. <span className="hidden md:inline">Keys: <Kbd>Y</Kbd> yes, <Kbd>N</Kbd> no, <Kbd>J</Kbd>/<Kbd>K</Kbd> move.</span></>}
        actions={<Button variant="primary" icon="check" disabled={labelled < items.length} loading={busy === 'close'} onClick={close}>{labelled < items.length ? `${items.length - labelled} left` : 'Close and show recall'}</Button>}
      />
      <div className="border-b border-line px-5 py-2.5">
        <div className="h-1.5 rounded-full bg-brand-soft"><div className="h-1.5 rounded-full bg-brand transition-[width]" style={{ width: `${(labelled / Math.max(1, items.length)) * 100}%` }} /></div>
        <p className="mt-1.5 text-[12px] text-muted">{labelled} of {items.length} labelled. What the system decided stays hidden until the sample is closed.</p>
      </div>
      <Notice tone="neutral" className="mx-5 mt-3" title="Blind on purpose">Seeing the system&apos;s answer first would make the sample agree with it.</Notice>
      <ul className="mt-2 divide-y divide-line">
        {items.map((i, n) => (
          <li key={i.tender_id} onClick={() => setIndex(n)} className={cx('grid gap-2 px-5 py-2.5 sm:grid-cols-[32px_minmax(0,1fr)_auto] sm:items-center', n === index && 'bg-brand-soft/50')}>
            <span className="hidden text-[12px] tabular-nums text-faint sm:block">{i.position}</span>
            <div className="min-w-0">
              <Link href={`/tenders/${i.tender_id}`} target="_blank" className="block truncate text-[13.5px] text-ink hover:text-brand" title={i.title}>{i.title}</Link>
              <p className="truncate text-[12px] text-muted">{i.buyer}{i.source ? ` · ${i.source}` : ''}</p>
            </div>
            <div className="flex gap-1.5" role="group" aria-label={`Is listing ${i.position} software work?`}>
              <Button size="sm" variant={i.label === true ? 'primary' : 'secondary'} aria-pressed={i.label === true} onClick={() => void label(i, true)}>Software</Button>
              <Button size="sm" variant={i.label === false ? 'primary' : 'secondary'} aria-pressed={i.label === false} onClick={() => void label(i, false)}>Not software</Button>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

