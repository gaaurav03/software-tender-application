'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { TEAM_STATUS_LABEL, WORK_TYPE_LABEL } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan } from '@/components/session';
import { Badge, Button, Card, CardHeader, cx, EmptyState, ErrorState, LoadingRows, Notice, PageHeader, Segmented, Tabs, useAction } from '@/components/ui';
import { api, useApi } from '@/lib/api';

type Outcome = 'correct_alert' | 'false_alert' | 'missed' | 'correct_reject' | 'in_review';
interface Cause {
  key: string; kind: string; label: string; wrong: number; right: number; suggestion: string;
  examples: { tenderId: string; title: string; reason: string | null; outcome: Outcome }[];
}
interface Reports {
  days: number;
  feedback: {
    days: number; counts: Record<Outcome, number> & { total: number }; instantPrecision: number | null; instantWithFeedback: number;
    causes: Cause[]; workTypeCorrections: { from: string; to: string; count: number }[];
  };
  sources: { sourceId: string; name: string; status: string; listings: number; software: number; surfaced: number; interested: number; submitted: number; won: number }[];
  skips: { reason: string; count: number }[];
  results: { byStatus: Record<string, number>; won: number; lost: number; submitted: number; winRate: number | null };
  accuracy: { week: string; alerts: number; withFeedback: number; relevant: number; precision: number | null; reviewItems: number; missedAdded: number }[];
}

const TABS = ['feedback', 'sources', 'outcomes', 'accuracy'] as const;
type Tab = (typeof TABS)[number];
const PERIODS = ['7', '30', '90'] as const;
const PRECISION_TARGET = 0.8; // PRD §1: at least 80% of instant alerts are marked relevant

const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`);
const weekLabel = (iso: string) => new Date(`${iso}T00:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

export default function ReportsPage() {
  return (
    <Suspense fallback={<Card><LoadingRows rows={6} /></Card>}>
      <Reports />
    </Suspense>
  );
}

function Reports() {
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const tab: Tab = (TABS as readonly string[]).includes(search.get('tab') ?? '') ? (search.get('tab') as Tab) : 'feedback';
  const period = (PERIODS as readonly string[]).includes(search.get('days') ?? '') ? (search.get('days') as (typeof PERIODS)[number]) : null;
  const set = (key: 'tab' | 'days', value: string | null) => {
    const p = new URLSearchParams(search.toString());
    if (value) p.set(key, value); else p.delete(key);
    router.replace(`${pathname}${p.size ? `?${p}` : ''}`, { scroll: false });
  };
  const d = useApi<Reports>(`/reports${period ? `?days=${period}` : ''}`);
  const isAdmin = useCan('admin');
  const { busy, run } = useAction();

  return (
    <>
      <PageHeader
        title="Reports"
        description="Which sources produce useful tenders, why tenders are skipped, how bids end, and whether the matching is getting better. Computed from stored records each time you open it."
        actions={isAdmin && tab === 'feedback' ? (
          <Button icon="send" loading={busy === 'send'} onClick={() => void run('send', () => api('/reports/feedback-review/send', { method: 'POST' }), 'Feedback review sent to admins').catch(() => undefined)}>
            Send review now
          </Button>
        ) : undefined}
      />
      <div className="mb-4 flex min-w-0 flex-col gap-3 md:flex-row md:items-center md:justify-between">
        {/* min-w-0 lets the tab strip scroll on a phone instead of widening the page. */}
        <div className="min-w-0">
        <Tabs value={tab} onChange={(t) => set('tab', t === 'feedback' ? null : t)} tabs={[
          { value: 'feedback', label: 'Feedback review' },
          { value: 'sources', label: 'Sources' },
          { value: 'outcomes', label: 'Skips and results' },
          { value: 'accuracy', label: 'Accuracy over time' },
        ]} />
        </div>
        {tab !== 'accuracy' && (
          <Segmented
            label="Period"
            value={period ?? (tab === 'feedback' ? '7' : '30')}
            onChange={(v) => set('days', v === (tab === 'feedback' ? '7' : '30') ? null : v)}
            options={PERIODS.map((p) => ({ value: p, label: `${p} days` }))}
          />
        )}
      </div>

      {d.error && !d.data && <Card><ErrorState error={d.error} onRetry={d.reload} /></Card>}
      {d.loading && !d.data && <Card><LoadingRows rows={6} /></Card>}
      {d.data && (
        <div className={cx('transition-opacity', d.loading && 'opacity-60')}>
          {tab === 'feedback' && <FeedbackTab r={d.data.feedback} />}
          {tab === 'sources' && <SourcesTab rows={d.data.sources} days={d.data.days} />}
          {tab === 'outcomes' && <OutcomesTab skips={d.data.skips} results={d.data.results} days={d.data.days} />}
          {tab === 'accuracy' && <AccuracyTab rows={d.data.accuracy} />}
        </div>
      )}
    </>
  );
}

// ---------- shared pieces ----------

function Kpi({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: 'ok' | 'bad' | 'warn' }) {
  return (
    <div className="rounded-xl border border-line bg-surface px-4 py-3.5">
      <p className="text-[12px] font-medium text-muted">{label}</p>
      <p className={cx('mt-1 font-semibold tabular-nums tracking-tight text-[22px]', tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : tone === 'ok' ? 'text-ok' : 'text-ink')}>{value}</p>
      {sub && <p className="mt-0.5 text-[12px] text-muted">{sub}</p>}
    </div>
  );
}

/** One ratio against its whole on a same-hue track, with an optional target tick. The figure is printed beside it. */
function Meter({ value, max, target, label }: { value: number; max: number; target?: number; label: string }) {
  const share = max > 0 ? Math.min(1, value / max) : 0;
  return (
    <div className="relative h-2 w-full rounded-full bg-brand-soft" role="img" aria-label={label} title={label}>
      <div className="absolute inset-y-0 left-0 rounded-full bg-brand" style={{ width: `${share * 100}%` }} />
      {target !== undefined && <div className="absolute -inset-y-1 w-0.5 rounded bg-ink-2" style={{ left: `calc(${target * 100}% - 1px)` }} aria-hidden />}
    </div>
  );
}

/** Ranked horizontal bars, one hue, largest first, each with its name and figure. */
function RankedBars({ rows, unit }: { rows: { label: string; value: number }[]; unit: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="space-y-3">
      {rows.map((r) => (
        <li key={r.label} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 sm:grid-cols-[180px_minmax(0,1fr)_40px]">
          <span className="truncate text-[13px] text-ink-2" title={r.label}>{r.label}</span>
          <span className="text-right text-[13px] font-medium tabular-nums text-ink sm:order-last">{r.value}</span>
          <div className="col-span-2 sm:col-span-1">
            <div className="h-2.5 rounded-r bg-brand" style={{ width: `${Math.max(2, (r.value / max) * 100)}%` }} title={`${r.label}: ${r.value} ${unit}`} />
          </div>
        </li>
      ))}
    </ul>
  );
}

// ---------- feedback review ----------

const OUTCOME_LABEL: Record<Outcome, string> = {
  correct_alert: 'Right alert', false_alert: 'False alert', missed: 'Relevant, but rejected', correct_reject: 'Right rejection', in_review: 'Still in review',
};

function FeedbackTab({ r }: { r: Reports['feedback'] }) {
  if (r.counts.total === 0) {
    return (
      <Card>
        <EmptyState icon="target" title={`No feedback in the last ${r.days} days`}>
          Relevant and Not relevant answers on alerts and tender pages appear here, traced to the rule or term behind each decision.
        </EmptyState>
      </Card>
    );
  }
  const precisionTone = r.instantPrecision === null ? undefined : r.instantPrecision >= PRECISION_TARGET ? 'ok' : 'bad';
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label="Tenders with feedback" value={r.counts.total} sub={`last ${r.days} days`} />
        <Kpi
          label="Instant alerts marked relevant"
          value={pct(r.instantPrecision)}
          tone={precisionTone}
          sub={r.instantWithFeedback ? <>of {r.instantWithFeedback} with feedback · target 80%</> : 'no instant alert had feedback'}
        />
        <Kpi label="False alerts" value={r.counts.false_alert} tone={r.counts.false_alert ? 'warn' : undefined} sub="surfaced, marked Not relevant" />
        <Kpi label="Relevant, but rejected" value={r.counts.missed} tone={r.counts.missed ? 'bad' : undefined} sub="each one is a recall miss" />
      </div>

      <Card>
        <CardHeader
          icon="target"
          title="Rules and terms behind wrong results"
          description="Worst first. A term's right count is how often the same term led to a result people confirmed."
        />
        {r.causes.length === 0 ? (
          <EmptyState icon="check" title="No wrong results reported">Every tender with feedback was matched the way people judged it.</EmptyState>
        ) : (
          <ul className="divide-y divide-line">
            {r.causes.map((c) => (
              <li key={c.key} className="px-5 py-4">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[14px] font-medium text-ink">{c.label}</p>
                  <Badge tone="bad">{c.wrong} wrong</Badge>
                  {c.right > 0 && <Badge tone="ok">{c.right} right</Badge>}
                </div>
                <p className="mt-1.5 text-[13px] text-ink-2">{c.suggestion}</p>
                <ul className="mt-2.5 space-y-1.5">
                  {c.examples.map((e) => (
                    <li key={e.tenderId} className="flex flex-col gap-0.5 rounded-lg bg-sunken px-3 py-2 sm:flex-row sm:items-baseline sm:gap-3">
                      <Link href={`/tenders/${e.tenderId}`} className="min-w-0 truncate text-[13px] font-medium text-brand hover:underline">{e.title}</Link>
                      <span className="shrink-0 text-[12px] text-muted">{OUTCOME_LABEL[e.outcome]}{e.reason ? ` · “${e.reason}”` : ''}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
        <div className="border-t border-line px-5 py-3">
          <p className="flex items-start gap-2 text-[12.5px] text-muted">
            <Icon name="shield" size={14} className="mt-0.5 shrink-0" />
            Suggestions only. Rules never change by themselves: an admin edits them in Settings, previews the effect on the last 200 tenders, and saves a new rules version.
          </p>
        </div>
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader title="How the answers split" description="Each tender counts once, by its latest answer." />
          <div className="px-5 pb-5 pt-4">
            <RankedBars unit="tenders" rows={(Object.keys(OUTCOME_LABEL) as Outcome[]).map((o) => ({ label: OUTCOME_LABEL[o], value: r.counts[o] })).filter((x) => x.value > 0).sort((a, b) => b.value - a.value)} />
          </div>
        </Card>
        <Card>
          <CardHeader title="Work types corrected by people" description="What the system said, and what a person set instead." />
          {r.workTypeCorrections.length === 0 ? (
            <p className="px-5 pb-5 pt-4 text-[13px] text-muted">No work type corrections in this period.</p>
          ) : (
            <table className="w-full text-[13px]">
              <thead><tr className="border-b border-line text-left text-[12px] text-muted"><th className="px-5 py-2 font-medium">System said</th><th className="px-2 py-2 font-medium">Person set</th><th className="px-5 py-2 text-right font-medium">Tenders</th></tr></thead>
              <tbody>
                {r.workTypeCorrections.map((w) => (
                  <tr key={`${w.from}>${w.to}`} className="border-b border-line last:border-0">
                    <td className="px-5 py-2">{WORK_TYPE_LABEL[w.from as keyof typeof WORK_TYPE_LABEL] ?? w.from}</td>
                    <td className="px-2 py-2">{WORK_TYPE_LABEL[w.to as keyof typeof WORK_TYPE_LABEL] ?? w.to}</td>
                    <td className="px-5 py-2 text-right tabular-nums">{w.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  );
}

// ---------- sources ----------

function SourcesTab({ rows, days }: { rows: Reports['sources']; days: number }) {
  const used = rows.filter((s) => s.listings > 0 || s.status === 'active');
  const idle = rows.filter((s) => !used.includes(s));
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader icon="pulse" title={`Tenders by source, last ${days} days`} description="Counted by where each tender was first seen. Useful share is how many listings were software work worth a look (alert or digest)." />
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-[12px] text-muted">
                <th className="px-5 py-2 font-medium">Source</th>
                <th className="px-2 py-2 text-right font-medium">Listings</th>
                <th className="px-2 py-2 text-right font-medium">Software</th>
                <th className="px-2 py-2 font-medium">Useful share</th>
                <th className="px-2 py-2 text-right font-medium">Interested</th>
                <th className="px-2 py-2 text-right font-medium">Submitted</th>
                <th className="px-5 py-2 text-right font-medium">Won</th>
              </tr>
            </thead>
            <tbody>
              {used.map((s) => {
                const share = s.listings ? s.surfaced / s.listings : 0;
                return (
                  <tr key={s.sourceId} className="border-b border-line last:border-0">
                    <td className="px-5 py-3">
                      <span className="font-medium text-ink">{s.name}</span>
                      {s.status !== 'active' && <Badge tone={s.status === 'paused' ? 'warn' : 'neutral'} className="ml-2">{s.status === 'paused' ? 'Paused' : 'Off'}</Badge>}
                    </td>
                    <td className="px-2 py-3 text-right tabular-nums">{s.listings}</td>
                    <td className="px-2 py-3 text-right tabular-nums">{s.software}</td>
                    <td className="px-2 py-3">
                      <div className="flex items-center gap-2.5">
                        <div className="w-28"><Meter value={s.surfaced} max={s.listings} label={`${s.surfaced} of ${s.listings} listings surfaced`} /></div>
                        <span className="tabular-nums text-ink-2">{s.listings ? pct(share) : '—'}</span>
                      </div>
                    </td>
                    <td className="px-2 py-3 text-right tabular-nums">{s.interested}</td>
                    <td className="px-2 py-3 text-right tabular-nums">{s.submitted}</td>
                    <td className="px-5 py-3 text-right tabular-nums">{s.won}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {idle.length > 0 && (
          <p className="border-t border-line px-5 py-3 text-[12.5px] text-muted">
            No tenders in this period from: {idle.map((s) => s.name).join(', ')}. Sources can be paused or switched off on the <Link href="/sources" className="text-brand hover:underline">Sources</Link> page.
          </p>
        )}
      </Card>
    </div>
  );
}

// ---------- skips and results ----------

function OutcomesTab({ skips, results, days }: { skips: Reports['skips']; results: Reports['results']; days: number }) {
  const active = ['interested', 'preparing', 'ready_for_approval', 'approved'].reduce((n, s) => n + (results.byStatus[s] ?? 0), 0);
  const missed = results.byStatus.missed ?? 0;
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label="In progress" value={active} sub="Interested to Approved" />
        <Kpi label="Submitted" value={results.submitted} sub="including decided bids" />
        <Kpi label="Win rate" value={pct(results.winRate)} sub={results.won + results.lost ? `${results.won} won · ${results.lost} lost` : 'no decided bids yet'} />
        <Kpi label="Missed deadlines" value={missed} tone={missed ? 'bad' : undefined} sub="closed with no decision" />
      </div>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader icon="flag" title="Why tenders were skipped" description={`Reasons given when skipping, last ${days} days.`} />
          <div className="px-5 pb-5 pt-4">
            {skips.length === 0 ? <p className="text-[13px] text-muted">Nothing was skipped in this period.</p> : <RankedBars rows={skips.map((s) => ({ label: s.reason, value: s.count }))} unit="tenders" />}
          </div>
        </Card>
        <Card>
          <CardHeader icon="layers" title="Where tenders stand" description={`Team status of tenders first seen in the last ${days} days.`} />
          <div className="px-5 pb-5 pt-4">
            <RankedBars
              unit="tenders"
              rows={Object.entries(results.byStatus).map(([s, n]) => ({ label: TEAM_STATUS_LABEL[s as keyof typeof TEAM_STATUS_LABEL] ?? s, value: n })).sort((a, b) => b.value - a.value)}
            />
          </div>
        </Card>
      </div>
    </div>
  );
}

// ---------- accuracy over time ----------

function AccuracyTab({ rows }: { rows: Reports['accuracy'] }) {
  const weeksWithData = rows.filter((r) => r.alerts || r.reviewItems || r.missedAdded).length;
  return (
    <div className="space-y-5">
      {weeksWithData <= 1 && (
        <Notice tone="neutral" title="History starts this week">
          The first tenders were collected in the week of {rows[0] ? weekLabel(rows[0].week) : 'this week'}. A row is added each week, up to the last 8.
        </Notice>
      )}
      <Card>
        <CardHeader icon="target" title="Instant alert precision by week" description="Share of instant alerts with feedback that were marked relevant. The mark on each bar is the 80% target from the PRD." />
        <div className="overflow-x-auto">
          <table className="w-full min-w-[620px] text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-[12px] text-muted">
                <th className="px-5 py-2 font-medium">Week of</th>
                <th className="px-2 py-2 text-right font-medium">Instant alerts</th>
                <th className="px-2 py-2 text-right font-medium">With feedback</th>
                <th className="px-2 py-2 font-medium">Marked relevant</th>
                <th className="px-2 py-2 text-right font-medium">To review queue</th>
                <th className="px-5 py-2 text-right font-medium" title="Tenders people added by hand: each is a tender the collectors did not find">Added by hand</th>
              </tr>
            </thead>
            <tbody>
              {[...rows].reverse().map((w) => (
                <tr key={w.week} className="border-b border-line last:border-0">
                  <td className="px-5 py-3 font-medium text-ink">{weekLabel(w.week)}</td>
                  <td className="px-2 py-3 text-right tabular-nums">{w.alerts}</td>
                  <td className="px-2 py-3 text-right tabular-nums">{w.withFeedback}</td>
                  <td className="px-2 py-3">
                    {w.precision === null ? (
                      <span className="text-muted">No feedback yet</span>
                    ) : (
                      <div className="flex items-center gap-2.5">
                        <div className="w-32"><Meter value={w.relevant} max={w.withFeedback} target={PRECISION_TARGET} label={`${w.relevant} of ${w.withFeedback} relevant`} /></div>
                        <span className={cx('tabular-nums', w.precision >= PRECISION_TARGET ? 'text-ok' : 'text-bad')}>{pct(w.precision)}</span>
                        <span className="sr-only">{w.precision >= PRECISION_TARGET ? 'meets the target' : 'below the target'}</span>
                      </div>
                    )}
                  </td>
                  <td className="px-2 py-3 text-right tabular-nums">{w.reviewItems}</td>
                  <td className="px-5 py-3 text-right tabular-nums">{w.missedAdded}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="border-t border-line px-5 py-3 text-[12.5px] text-muted">
          Recall is measured by people: the weekly sample of 200 raw listings and every tender added by hand (PRD §1). A tender added by hand that the collectors never saw counts against recall.
        </p>
      </Card>
    </div>
  );
}
