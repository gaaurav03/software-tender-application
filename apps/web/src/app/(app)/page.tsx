'use client';

import Link from 'next/link';
import { formatIST, WORK_TYPE_LABEL, type TeamStatus, type WorkType } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useSession } from '@/components/session';
import { Closing, EligibilityBadge, Money, ScoreRing, TeamStatusBadge } from '@/components/tender-bits';
import { Badge, ButtonLink, Card, CardHeader, cx, EmptyState, ErrorState, LoadingRows, PageHeader, Skeleton, Stat } from '@/components/ui';
import { useApi } from '@/lib/api';
import type { AlertLevel, Eligibility } from '@/lib/types';

interface Home {
  counts: { new_today: number; waiting: number; preparing: number; closing_3d: number; submitted_month: number; awaiting_approval: number; mine: number };
  needsAction: { id: string; tender_number: string; title: string; buyer: string; score: number | null; alert_level: AlertLevel; eligibility: Eligibility | null; team_status: TeamStatus; closing_at: string; closing_time_stated: boolean; value_paise: number | null; work_type: WorkType | null; assignee_name: string | null; why: string }[];
  reviewQueue: { n: number; oldest: string | null };
  recent: { id: string; title: string; score: number | null; alert_level: AlertLevel; first_seen_at: string; work_type: WorkType | null; pipeline_stage: string }[];
  sources: { id: string; name: string; type: string; status: string; health: 'ok' | 'failing' | 'off'; last_success_at: string | null; last_error: string | null; paused_reason: string | null; stale: boolean }[];
}

function greeting() {
  const h = Number(new Intl.DateTimeFormat('en-IN', { hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata' }).format(new Date()));
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

export default function HomePage() {
  const home = useApi<Home>('/home', { refreshMs: 30_000 });
  const me = useSession().data;
  const d = home.data;
  const failing = d?.sources.filter((s) => s.health === 'failing') ?? [];

  return (
    <>
      <PageHeader
        eyebrow={formatIST(new Date()).replace(/,.*/, '')}
        title={me ? `${greeting()}, ${me.user.name.split(' ')[0]}` : 'Home'}
        description="What is new, what needs a decision, and what is about to close."
        actions={<><ButtonLink href="/add" icon="plus">Add tender</ButtonLink><ButtonLink href="/tenders" variant="primary" icon="list">All tenders</ButtonLink></>}
      />

      {/* An empty list must never look the same as a broken source. */}
      {failing.map((s) => (
        <div key={s.id} role="alert" className="mb-4 flex flex-col gap-3 rounded-xl border border-[#efb9b2] bg-bad-soft px-4 py-3 text-bad sm:flex-row sm:items-center">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-bad text-white"><Icon name="alert" size={16} /></span>
          <div className="min-w-0 flex-1 text-[13px]">
            <p className="font-semibold">{s.name} is {s.status === 'paused' ? 'paused' : 'failing'}. New tenders from it may be missing.</p>
            <p className="opacity-85">
              Last successful check: {s.last_success_at ? formatIST(s.last_success_at) : 'never'}
              {(s.paused_reason || s.last_error) && <> · {s.paused_reason ?? s.last_error}</>}
            </p>
          </div>
          <ButtonLink href="/sources" size="sm" variant="danger">Open sources</ButtonLink>
        </div>
      ))}

      {home.error && !d && <Card><ErrorState error={home.error} onRetry={home.reload} /></Card>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {d ? (
          <>
            <Stat label="New today" value={d.counts.new_today} sub="Software tenders found" href="/tenders?newToday=true" />
            <Stat label="Waiting for decision" value={d.counts.waiting} sub="Alerted, no decision yet" href="/tenders?teamStatus=new,reviewing&alert=instant,closing_soon,digest&closing=open" tone={d.counts.waiting ? 'warn' : undefined} />
            <Stat label="Preparing" value={d.counts.preparing} sub={d.counts.awaiting_approval ? `${d.counts.awaiting_approval} awaiting approval` : 'Interested to approved'} href="/tenders?teamStatus=interested,preparing,ready_for_approval,approved&closing=open&sort=closing" />
            <Stat label="Closing within 3 days" value={d.counts.closing_3d} sub="Still open for the team" href="/tenders?closing=3d&sort=closing" tone={d.counts.closing_3d ? 'bad' : undefined} />
            <Stat label="Submitted this month" value={d.counts.submitted_month} sub="Marked submitted" href="/tenders?teamStatus=submitted,won,lost&view=all" />
          </>
        ) : (
          Array.from({ length: 5 }, (_, i) => <div key={i} className="rounded-[var(--radius-card)] border border-line bg-surface p-4"><Skeleton className="w-24" /><Skeleton className="mt-3 h-7 w-12" /><Skeleton className="mt-2 h-3 w-28" /></div>)
        )}
      </div>

      <div className="mt-5 grid grid-cols-[minmax(0,1fr)] gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Card>
          <CardHeader
            title="Needs action now"
            description="Sorted by closing time"
            icon="zap"
            actions={d && d.counts.mine > 0 ? <ButtonLink href="/tenders?assignee=me&closing=open&sort=closing" size="sm" variant="ghost">Mine ({d.counts.mine})</ButtonLink> : undefined}
          />
          {!d && home.loading && <LoadingRows rows={5} />}
          {d && d.needsAction.length === 0 && (
            <EmptyState icon="check" title="Nothing needs action">
              No open tenders are waiting for a decision or in preparation. New alerts appear here as the portals are checked.
            </EmptyState>
          )}
          {d && d.needsAction.length > 0 && (
            <ul className="divide-y divide-line">
              {d.needsAction.map((t) => (
                <li key={t.id}>
                  <Link href={`/tenders/${t.id}`} className="group flex items-center gap-3.5 px-4 py-3.5 transition-colors hover:bg-[#fbfbf9] sm:px-5">
                    <ScoreRing score={t.score} level={t.alert_level} size={40} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className={cx('text-[11.5px] font-semibold uppercase tracking-[0.04em]', t.why === 'Needs a decision' ? 'text-brand' : t.why === 'Waiting for approval' ? 'text-warn' : t.why === 'Needs an assignee' ? 'text-bad' : 'text-violet')}>{t.why}</span>
                      </div>
                      <p className="line-clamp-2 text-[14px] font-medium text-ink sm:line-clamp-none sm:truncate group-hover:underline group-hover:decoration-line-strong group-hover:underline-offset-2">{t.title}</p>
                      <p className="truncate text-[12.5px] text-muted">
                        {t.buyer} · <Money paise={t.value_paise} compact /> {t.work_type && <>· {WORK_TYPE_LABEL[t.work_type]}</>}
                      </p>
                    </div>
                    <div className="hidden shrink-0 flex-col items-end gap-1 md:flex">
                      <TeamStatusBadge status={t.team_status} />
                      <span className="text-[12px] text-muted">{t.assignee_name ?? 'Unassigned'}</span>
                    </div>
                    <div className="w-[104px] shrink-0 text-right"><Closing at={t.closing_at} timeStated={t.closing_time_stated} compact /></div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <div className="space-y-5">
          <Card>
            <CardHeader title="Review queue" icon="inbox" actions={<ButtonLink href="/review" size="sm" variant="ghost">Open</ButtonLink>} />
            <div className="px-5 py-4">
              {d ? (
                d.reviewQueue.n ? (
                  <div>
                    <div className="num text-[26px] font-semibold leading-none">{d.reviewQueue.n}</div>
                    <p className="mt-1.5 text-[13px] text-muted">items need a person: unsure work types, unreadable documents, conflicts and possible duplicates.</p>
                    {d.reviewQueue.oldest && <p className="mt-2 text-[12px] text-faint">Oldest waiting since {formatIST(d.reviewQueue.oldest)}</p>}
                  </div>
                ) : (
                  <p className="flex items-center gap-2 text-[13px] text-muted"><Icon name="check" size={15} className="text-ok" />Queue is clear.</p>
                )
              ) : <Skeleton className="h-12" />}
            </div>
          </Card>

          <Card>
            <CardHeader title="Sources" icon="pulse" actions={<ButtonLink href="/sources" size="sm" variant="ghost">Details</ButtonLink>} />
            <ul className="divide-y divide-line">
              {d?.sources.filter((s) => s.type === 'portal').map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-3 px-5 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-medium">{s.name}</p>
                    <p className="text-[12px] text-muted">{s.health === 'off' ? 'Not enabled' : s.last_success_at ? `Checked ${formatIST(s.last_success_at).split(', ')[1]}` : 'Never checked'}</p>
                  </div>
                  <Badge tone={s.health === 'ok' ? 'ok' : s.health === 'failing' ? 'bad' : 'neutral'} dot>{s.health === 'ok' ? 'Healthy' : s.health === 'failing' ? (s.status === 'paused' ? 'Paused' : 'Failing') : 'Off'}</Badge>
                </li>
              )) ?? <li className="p-5"><Skeleton /></li>}
            </ul>
          </Card>

          <Card>
            <CardHeader title="Recently found" icon="sparkle" />
            <ul className="divide-y divide-line">
              {d?.recent.map((t) => (
                <li key={t.id}>
                  <Link href={`/tenders/${t.id}`} className="flex items-center gap-3 px-5 py-2.5 hover:bg-[#fbfbf9]">
                    <ScoreRing score={t.score} level={t.alert_level} size={28} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px]">{t.title}</span>
                      <span className="block text-[11.5px] text-muted">{t.pipeline_stage === 'assessed' || t.pipeline_stage === 'review' ? (t.work_type ? WORK_TYPE_LABEL[t.work_type] : '') : 'Reading documents…'} · {formatIST(t.first_seen_at).split(', ')[1]}</span>
                    </span>
                  </Link>
                </li>
              )) ?? <li className="p-5"><Skeleton /></li>}
              {d && d.recent.length === 0 && <li className="px-5 py-4 text-[13px] text-muted">Nothing yet. The first check of each portal imports quietly and sends one summary.</li>}
            </ul>
          </Card>
        </div>
      </div>
    </>
  );
}
