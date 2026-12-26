'use client';

import { useState } from 'react';
import { formatIST } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan } from '@/components/session';
import { Badge, Button, Card, CardHeader, cx, Dialog, EmptyState, ErrorState, Field, Input, LoadingRows, Notice, PageHeader, Select, Textarea, useAction } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Source {
  id: string; name: string; type: string; status: 'active' | 'paused' | 'disabled'; paused_reason: string | null; last_success_at: string | null; last_failure_at: string | null;
  last_error: string | null; consecutive_failures: number; last_new_tender_at: string | null; next_run_at: string | null; health: 'ok' | 'failing' | 'off'; stale: boolean;
  policy_review: { reviewedOn: string | null; reviewer?: string; decision: 'allowed' | 'not_allowed' | 'pending'; notes: string } | null; check_intervals: Record<string, number>;
}
interface Run { id: number; source_id: string; check_type: string; started_at: string; ended_at: string | null; status: string; pages: number; rows: number; new_count: number; changed_count: number; rejected_count: number; duration_ms: number | null; portal_total: number | null; warnings: string[]; error: string | null; }
interface Data { sources: Source[]; runs: Run[]; gaps: { source_id: string; n: number }[]; today: { source_id: string; ok: number; failed: number; new_count: number; rows: number }[]; sweep: { portal: string; day: string; found: number; note: string | null; user_name: string | null; created_at: string }[]; }

const CAPTCHA_PORTALS = ['CPPP (central eProcure)', 'Maharashtra tenders (NIC)', 'Karnataka KPPP', 'Other NIC state portals'];

export default function SourcesPage() {
  const data = useApi<Data>('/sources', { refreshMs: 15_000 });
  const isAdmin = useCan('admin');
  const { busy, run } = useAction();
  const [dialog, setDialog] = useState<{ kind: 'pause' | 'resume' | 'policy'; source: Source } | null>(null);
  const [reason, setReason] = useState('');
  const [decision, setDecision] = useState<'allowed' | 'not_allowed' | 'pending'>('allowed');
  const [showSkipped, setShowSkipped] = useState(false);

  const act = async () => {
    if (!dialog) return;
    const { kind, source } = dialog;
    const path = kind === 'policy' ? `/sources/${source.id}/policy-review` : `/sources/${source.id}/${kind}`;
    const body = kind === 'policy' ? { decision, notes: reason } : { reason };
    await run(kind, () => api(path, { method: 'POST', json: body }), kind === 'pause' ? 'Source paused' : kind === 'resume' ? 'Source resumed' : 'Policy review recorded').catch(() => undefined);
    setDialog(null);
    setReason('');
    void data.reload();
  };

  // Active sources first, then paused (needs attention), then never enabled.
  const rank = (s: Source) => (s.status === 'active' ? 0 : s.status === 'paused' ? 1 : 2);
  const portals = (data.data?.sources.filter((s) => s.type === 'portal') ?? []).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

  return (
    <>
      <PageHeader title="Sources" description="Health of every tender source. A broken source raises an alarm; an empty list never looks the same as a failure." />
      {data.error && <Card><ErrorState error={data.error} onRetry={data.reload} /></Card>}
      {data.loading && <Card><LoadingRows rows={3} /></Card>}

      <div className="space-y-5">
        {isAdmin && <DemoControls onDone={() => setTimeout(() => void data.reload(), 4000)} />}
        {portals.map((s) => {
          const allRuns = data.data!.runs.filter((r) => r.source_id === s.id);
          const skipped = allRuns.filter((r) => r.status === 'skipped').length;
          const runs = showSkipped ? allRuns : allRuns.filter((r) => r.status !== 'skipped');
          const today = data.data!.today.find((t) => t.source_id === s.id);
          const gaps = data.data!.gaps.find((g) => g.source_id === s.id)?.n ?? 0;
          return (
            <Card key={s.id}>
              <div className="flex flex-col gap-4 border-b border-line px-5 py-4 md:flex-row md:items-start">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[15px] font-semibold">{s.name}</h2>
                    <Badge tone={s.health === 'ok' ? 'ok' : s.health === 'failing' ? 'bad' : 'neutral'} dot>{s.health === 'ok' ? 'Healthy' : s.status === 'paused' ? 'Paused' : s.health === 'failing' ? 'Failing' : 'Not enabled'}</Badge>
                    {s.policy_review && <Badge tone={s.policy_review.decision === 'allowed' ? 'ok' : s.policy_review.decision === 'pending' ? 'warn' : 'bad'}>Policy: {s.policy_review.decision.replace('_', ' ')}</Badge>}
                  </div>
                  {(s.paused_reason || (s.health === 'failing' && s.last_error)) && <p className="mt-1.5 text-[13px] text-bad">{s.paused_reason ?? s.last_error}</p>}
                  {s.stale && s.status === 'active' && <p className="mt-1.5 text-[13px] text-bad">No successful check in the last 30 minutes.</p>}
                </div>
                {isAdmin && (
                  <div className="flex flex-wrap gap-2">
                    {s.status === 'active' && <Button size="sm" icon="refresh" loading={busy === `run:${s.id}`} onClick={() => run(`run:${s.id}`, () => api(`/sources/${s.id}/run`, { method: 'POST', json: { checkType: 'fast' } }), 'Check queued. Results appear below.').then(() => setTimeout(() => void data.reload(), 4000)).catch(() => undefined)}>Run now</Button>}
                    {s.status === 'active' && <Button size="sm" icon="pause" onClick={() => setDialog({ kind: 'pause', source: s })}>Pause</Button>}
                    {s.status !== 'active' && <Button size="sm" variant="primary" icon="play" disabled={s.policy_review?.decision !== 'allowed'} title={s.policy_review?.decision !== 'allowed' ? 'Record an allowed policy review first' : undefined} onClick={() => setDialog({ kind: 'resume', source: s })}>{s.status === 'disabled' ? 'Enable' : 'Resume'}</Button>}
                    <Button size="sm" variant="ghost" icon="shield" onClick={() => { setDecision(s.policy_review?.decision ?? 'pending'); setReason(''); setDialog({ kind: 'policy', source: s }); }}>Policy review</Button>
                  </div>
                )}
              </div>
              <dl className="grid grid-cols-2 gap-4 border-b border-line px-5 py-4 md:grid-cols-5">
                <Metric label="Last success" value={s.last_success_at ? formatIST(s.last_success_at) : 'Never'} />
                <Metric label="Last failure" value={s.last_failure_at ? formatIST(s.last_failure_at) : 'None'} tone={s.consecutive_failures ? 'bad' : undefined} />
                <Metric label="Runs today" value={today ? `${today.ok} ok · ${today.failed} failed` : '—'} />
                <Metric label="New tenders (24h)" value={today ? String(today.new_count) : '—'} />
                <Metric label="Possible gaps (7d)" value={String(gaps)} tone={gaps ? 'warn' : undefined} />
              </dl>
              {s.policy_review && (
                <div className="border-b border-line px-5 py-3 text-[12.5px] text-muted">
                  <Icon name="shield" size={12} className="mr-1 inline" />
                  Terms, website policy and robots.txt reviewed {s.policy_review.reviewedOn ?? '(not yet)'}{s.policy_review.reviewer ? ` by ${s.policy_review.reviewer}` : ''}: {s.policy_review.notes}
                </div>
              )}
              {skipped > 0 && (
                <div className="flex items-center justify-between border-b border-line px-5 py-2 text-[12.5px] text-muted">
                  <span>{skipped} skipped {skipped === 1 ? 'run' : 'runs'} in this list (source paused or the same run still going)</span>
                  <button type="button" className="font-medium text-ink hover:underline" onClick={() => setShowSkipped((v) => !v)}>{showSkipped ? 'Hide skipped' : 'Show skipped'}</button>
                </div>
              )}
              {runs.length === 0 ? <EmptyState icon="pulse" title="No runs yet">Runs appear here with their totals.</EmptyState> : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[12.5px]">
                    <thead><tr className="border-b border-line text-muted"><th className="px-5 py-2 font-medium">Started</th><th className="py-2 pr-4 font-medium">Check</th><th className="py-2 pr-4 font-medium">Result</th><th className="py-2 pr-4 text-right font-medium">Pages</th><th className="py-2 pr-4 text-right font-medium">Rows</th><th className="py-2 pr-4 text-right font-medium">New</th><th className="py-2 pr-4 text-right font-medium">Changed</th><th className="py-2 pr-4 text-right font-medium">Invalid</th><th className="py-2 pr-4 text-right font-medium">Portal total</th><th className="py-2 pr-5 text-right font-medium">Time</th></tr></thead>
                    <tbody className="divide-y divide-line">
                      {runs.map((r) => (
                        <tr key={r.id} className="align-top">
                          <td className="num whitespace-nowrap px-5 py-2">{formatIST(r.started_at)}</td>
                          <td className="py-2 pr-4 capitalize">{r.check_type}</td>
                          <td className="py-2 pr-4">
                            <Badge tone={r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'bad' : r.status === 'running' ? 'brand' : 'neutral'}>{r.status}</Badge>
                            {r.error && <p className="mt-1 max-w-[320px] text-bad">{r.error}</p>}
                            {r.warnings?.length > 0 && <p className="mt-1 max-w-[320px] text-warn">{r.warnings.join('; ')}</p>}
                          </td>
                          <td className="num py-2 pr-4 text-right">{r.pages}</td>
                          <td className="num py-2 pr-4 text-right">{r.rows}</td>
                          <td className={cx('num py-2 pr-4 text-right', r.new_count > 0 && 'font-semibold text-ok')}>{r.new_count}</td>
                          <td className="num py-2 pr-4 text-right">{r.changed_count}</td>
                          <td className={cx('num py-2 pr-4 text-right', r.rejected_count > 0 && 'text-warn')}>{r.rejected_count}</td>
                          <td className="num py-2 pr-4 text-right">{r.portal_total?.toLocaleString('en-IN') ?? '—'}</td>
                          <td className="num py-2 pr-5 text-right text-muted">{r.duration_ms !== null ? `${(r.duration_ms / 1000).toFixed(1)}s` : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          );
        })}

        {data.data && <SweepCard data={data.data} onDone={data.reload} />}
        <Notice tone="neutral" icon="shield" title="Rules for every source">
          Never solve, outsource or bypass a captcha. Never rotate IP addresses to escape a block. If a portal blocks us, the connector stops and the admin is alerted. Requests identify the system honestly with a contact address, one at a time per portal, at least 2 seconds apart.
        </Notice>
      </div>

      <Dialog
        open={!!dialog}
        onClose={() => setDialog(null)}
        size="sm"
        title={dialog?.kind === 'pause' ? `Pause ${dialog.source.name}` : dialog?.kind === 'resume' ? `${dialog.source.status === 'disabled' ? 'Enable' : 'Resume'} ${dialog.source.name}` : `Policy review: ${dialog?.source.name}`}
        description={dialog?.kind === 'resume' ? 'Resuming after a block needs a written reason.' : dialog?.kind === 'policy' ? 'Record the date, reviewer and decision after reading the terms of use, website policy and robots.txt.' : 'No new tenders are collected while paused.'}
        footer={<><Button onClick={() => setDialog(null)}>Cancel</Button><Button variant="primary" loading={!!busy} onClick={act} disabled={reason.trim().length < (dialog?.kind === 'resume' ? 10 : dialog?.kind === 'policy' ? 5 : 3)}>{dialog?.kind === 'policy' ? 'Save review' : dialog?.kind === 'pause' ? 'Pause' : 'Resume'}</Button></>}
      >
        <div className="space-y-3">
          {dialog?.kind === 'policy' && (
            <Field label="Decision"><Select value={decision} onChange={(e) => setDecision(e.target.value as typeof decision)}><option value="allowed">Allowed: automated reading of public pages</option><option value="pending">Pending: waiting for an answer</option><option value="not_allowed">Not allowed: manual route only</option></Select></Field>
          )}
          <Field label={dialog?.kind === 'policy' ? 'Notes' : 'Reason'} required hint={dialog?.kind === 'resume' ? 'At least 10 characters' : undefined}>
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} autoFocus />
          </Field>
        </div>
      </Dialog>
    </>
  );
}

function Metric({ label, value, tone }: { label: string; value: string; tone?: 'bad' | 'warn' }) {
  return <div><dt className="text-[12px] font-medium text-muted">{label}</dt><dd className={cx('num mt-0.5 text-[13px]', tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-ink')}>{value}</dd></div>;
}

/** The daily manual sweep for captcha portals (PRD §4, step 5). */
function SweepCard({ data, onDone }: { data: Data; onDone: () => void }) {
  const { busy, run } = useAction();
  const [found, setFound] = useState<Record<string, string>>({});
  const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  return (
    <Card>
      <div id="sweep" className="scroll-mt-20" />
      <CardHeader title="Daily sweep: captcha portals" icon="check" description="A team member searches each portal, completes the captcha personally, adds matches by hand, then ticks it off here." />
      <ul className="divide-y divide-line">
        {CAPTCHA_PORTALS.map((p) => {
          const done = data.sweep.find((s) => s.portal === p && s.day.slice(0, 10) === today);
          return (
            <li key={p} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <span className={cx('flex h-6 w-6 items-center justify-center rounded-full border', done ? 'border-ok bg-ok text-white' : 'border-line-strong text-transparent')}><Icon name="check" size={13} /></span>
              <div className="min-w-0 flex-1">
                <p className="text-[13.5px] font-medium">{p}</p>
                <p className="text-[12px] text-muted">{done ? `Done by ${done.user_name ?? 'someone'} at ${formatIST(done.created_at).split(', ')[1]} · ${done.found} added` : 'Not done today'}</p>
              </div>
              {!done && (
                <div className="flex items-center gap-2">
                  <Input aria-label={`Tenders added from ${p}`} type="number" min={0} className="w-20" placeholder="0" value={found[p] ?? ''} onChange={(e) => setFound((f) => ({ ...f, [p]: e.target.value }))} />
                  <Button size="sm" loading={busy === p} onClick={() => run(p, () => api('/sweep', { method: 'POST', json: { portal: p, found: Number(found[p] || 0) } }), 'Sweep recorded').then(onDone).catch(() => undefined)}>Mark done</Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

interface PortalState { scenario: string; queued: { id: number; bidNumber: string; title: string }[]; statePortals: Record<'mahatenders' | 'nprocure', { scenario: string; open: number; queued: number }>; }
const PORTAL_LABEL = { gem: 'GeM', mahatenders: 'Maharashtra', nprocure: 'Gujarat' } as const;
const MODES = [
  { value: 'normal', label: 'Normal' },
  { value: 'captcha', label: 'Captcha page' },
  { value: 'login', label: 'Login page' },
  { value: 'empty', label: 'Empty page (zero rows)' },
  { value: 'error', label: 'Server error (503)' },
] as const;

/**
 * Demo controls for the sample portal server, so the failure drills work on a hosted demo that has no
 * terminal. They change what the stand-in portals return; the system then reacts exactly as it would
 * to the real thing. Not a product feature.
 */
function DemoControls({ onDone }: { onDone: () => void }) {
  const st = useApi<PortalState>('/demo/portal', { refreshMs: 15_000 });
  const { busy, run } = useAction();
  const [portal, setPortal] = useState<keyof typeof PORTAL_LABEL>('gem');
  const [mode, setMode] = useState<(typeof MODES)[number]['value']>('captcha');
  const [bid, setBid] = useState('GEM/2026/B/7704518');
  const [shift, setShift] = useState('48');
  if (st.error?.status === 404) return null; // pointed at a real portal: no demo controls
  const send = (key: string, json: object, ok: string) =>
    run(key, () => api('/demo/portal', { method: 'POST', json }), ok).then(() => { void st.reload(); onDone(); }).catch(() => undefined);
  const scenarioOf = (p: keyof typeof PORTAL_LABEL) => (p === 'gem' ? st.data?.scenario : st.data?.statePortals[p]?.scenario) ?? 'normal';
  const broken = (Object.keys(PORTAL_LABEL) as (keyof typeof PORTAL_LABEL)[]).filter((p) => scenarioOf(p) !== 'normal');
  return (
    <Card>
      <CardHeader title="Demo controls: sample portals" icon="zap" description="These change what the stand-in portals return. The system then finds, alerts and pauses exactly as it would with the real portals. Admins only." />
      {st.error && <ErrorState error={st.error} onRetry={st.reload} compact />}
      {broken.length > 0 && (
        <div className="border-b border-line px-5 py-2.5 text-[13px] text-bad">
          <Icon name="alert" size={13} className="mr-1 inline" />
          Returning a failure now: {broken.map((p) => `${PORTAL_LABEL[p]} (${MODES.find((m) => m.value === scenarioOf(p))?.label ?? scenarioOf(p)})`).join(', ')}. Set it back to Normal, then resume the source above with a reason.
        </div>
      )}
      <div className="grid gap-px bg-line md:grid-cols-3 [&>*]:min-w-0">
        <div className="space-y-2.5 bg-surface px-5 py-4">
          <p className="text-[13.5px] font-medium">Publish a new tender</p>
          <p className="text-[12.5px] text-muted">The next check finds it, reads its documents, scores it and alerts the team within about a minute.</p>
          <div>
            <Button size="sm" variant="primary" icon="plus" loading={busy === 'publish'} disabled={!st.data?.queued.length} onClick={() => send('publish', { action: 'publish' }, 'Published on the sample GeM. Watch WhatsApp and Home.')}>
              {st.data?.queued.length ? `Publish next GeM bid (${st.data.queued.length} left)` : 'No GeM bids left'}
            </Button>
            {st.data?.queued[0] && <p className="mt-1.5 text-[12px] text-muted">Next: {st.data.queued[0].title}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            {(['mahatenders', 'nprocure'] as const).map((p) => (
              <Button key={p} size="sm" icon="plus" loading={busy === `pub:${p}`} disabled={!st.data?.statePortals[p]?.queued} onClick={() => send(`pub:${p}`, { action: 'publish-state', portal: p }, `Published on the sample ${PORTAL_LABEL[p]} portal`)}>
                {PORTAL_LABEL[p]} ({st.data?.statePortals[p]?.queued ?? 0} left)
              </Button>
            ))}
          </div>
        </div>
        <div className="space-y-2.5 bg-surface px-5 py-4">
          <p className="text-[13.5px] font-medium">Break or fix a portal</p>
          <p className="text-[12.5px] text-muted">A captcha or login page pauses the source and alerts the admin. Zero rows or a 503 fails the run without closing any tender.</p>
          <div className="grid grid-cols-2 gap-2 [&>*]:min-w-0">
            <Select aria-label="Portal" value={portal} onChange={(e) => setPortal(e.target.value as typeof portal)}>
              {(Object.keys(PORTAL_LABEL) as (keyof typeof PORTAL_LABEL)[]).map((p) => <option key={p} value={p}>{PORTAL_LABEL[p]}</option>)}
            </Select>
            <Select aria-label="What the portal returns" value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
              {MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </Select>
          </div>
          <Button size="sm" variant={mode === 'normal' ? 'secondary' : 'danger'} loading={busy === 'scenario'} onClick={() => send('scenario', { action: 'scenario', portal, mode }, mode === 'normal' ? `${PORTAL_LABEL[portal]} is back to normal` : `${PORTAL_LABEL[portal]} now returns: ${MODES.find((m) => m.value === mode)!.label}. Press Run now on it below.`)}>
            {mode === 'normal' ? `Set ${PORTAL_LABEL[portal]} back to normal` : `Make ${PORTAL_LABEL[portal]} return this`}
          </Button>
        </div>
        <div className="space-y-2.5 bg-surface px-5 py-4">
          <p className="text-[13.5px] font-medium">Issue a change notice</p>
          <p className="text-[12.5px] text-muted">Moves a GeM bid&apos;s closing date. The next check saves a new version, replaces reminders and tells followers.</p>
          <div className="grid grid-cols-[1fr_96px] gap-2 [&>*]:min-w-0">
            <Input aria-label="GeM bid number" value={bid} onChange={(e) => setBid(e.target.value)} placeholder="GEM/2026/B/…" />
            <Select aria-label="Move the closing date" value={shift} onChange={(e) => setShift(e.target.value)}>
              <option value="48">+2 days</option><option value="24">+1 day</option><option value="-24">−1 day</option><option value="-48">−2 days</option>
            </Select>
          </div>
          <Button size="sm" icon="calendar" loading={busy === 'corrigendum'} disabled={bid.trim().length < 3} onClick={() => send('corrigendum', { action: 'corrigendum', bid, shiftHours: Number(shift) }, 'Change notice issued. The next check picks it up.')}>Issue change notice</Button>
        </div>
      </div>
    </Card>
  );
}
