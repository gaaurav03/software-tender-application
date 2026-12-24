'use client';

import Link from 'next/link';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { formatIST, formatISTTime } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan, useSession } from '@/components/session';
import { Avatar, Badge, Button, Card, CardHeader, Checkbox, cx, EmptyState, ErrorState, Notice, PageHeader, Skeleton, useAction } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Threads { users: { id: string; name: string; role: string; phone: string; active: boolean; whatsapp_opted_out_at: string | null; last_at: string | null; unread: number }[]; mode: string; outage: boolean; }
interface Out { id: string; type: string; body: { text: string; buttons?: { id: string; title: string }[]; subject?: string }; state: string; channel: 'whatsapp' | 'email'; created_at: string; sent_at: string | null; delivered_at: string | null; not_before: string; error: string | null; tender_id: string | null; }
interface In { id: number; content: { text: string | null; buttonId: string | null }; received_at: string; result: string | null; }

/** Renders WhatsApp's *bold* and line breaks; links become tappable. */
function WaText({ text }: { text: string }) {
  return (
    <>
      {text.split('\n').map((line, i) => (
        <Fragment key={i}>
          {i > 0 && <br />}
          {line.split(/(\*[^*]+\*|https?:\/\/\S+)/g).map((part, j) =>
            part.startsWith('*') && part.endsWith('*') && part.length > 2 ? <strong key={j}>{part.slice(1, -1)}</strong>
              : /^https?:\/\//.test(part) ? <a key={j} href={part.replace(/^https?:\/\/[^/]+/, '')} className="break-all text-[#027eb5] underline">{part.replace(/^https?:\/\//, '')}</a>
                : part,
          )}
        </Fragment>
      ))}
    </>
  );
}

const STATE_TICK: Record<string, { label: string; className: string }> = {
  delivered: { label: '✓✓', className: 'text-[#8696a0]' }, read: { label: '✓✓', className: 'text-[#53bdeb]' }, accepted: { label: '✓', className: 'text-[#8696a0]' },
  queued: { label: '🕓', className: '' }, sending: { label: '🕓', className: '' }, held: { label: 'Held for quiet hours', className: 'text-[#b07c00]' },
  failed: { label: 'Failed', className: 'text-[#d93025]' }, uncertain: { label: 'Uncertain', className: 'text-[#b07c00]' }, cancelled: { label: 'Cancelled', className: 'text-[#8696a0]' },
};

export default function WhatsAppPage() {
  const me = useSession().data;
  const isAdmin = useCan('admin');
  const threads = useApi<Threads>('/simulator/threads', { refreshMs: 10_000 });
  const [userId, setUserId] = useState<string | null>(null);
  useEffect(() => { if (!userId && threads.data?.users[0]) setUserId(threads.data.users.find((u) => u.id === me?.user.id)?.id ?? threads.data.users[0].id); }, [threads.data, userId, me]);
  const msgs = useApi<{ outgoing: Out[]; incoming: In[] }>(userId ? `/simulator/messages?userId=${userId}` : null, { refreshMs: 4_000 });
  const [text, setText] = useState('');
  const [dupe, setDupe] = useState(false);
  const { busy, run } = useAction();
  const scroller = useRef<HTMLDivElement>(null);
  const person = threads.data?.users.find((u) => u.id === userId);

  const timeline = useMemo(() => {
    const out = (msgs.data?.outgoing ?? []).filter((m) => m.channel === 'whatsapp').map((m) => ({ kind: 'out' as const, at: m.created_at, m }));
    const inc = (msgs.data?.incoming ?? []).map((m) => ({ kind: 'in' as const, at: m.received_at, m }));
    return [...out, ...inc].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  }, [msgs.data]);
  const emails = (msgs.data?.outgoing ?? []).filter((m) => m.channel === 'email');

  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [timeline.length, userId]);

  const reply = async (payload: { buttonId?: string; text?: string; contextMessageId?: string }) => {
    if (!userId) return;
    await run('reply', () => api<{ accepted: number; duplicateAccepted: number | null }>('/simulator/reply', { method: 'POST', json: { userId, ...payload, duplicate: dupe } }), (r) => (r.duplicateAccepted === 0 ? 'Sent twice; the duplicate was ignored' : 'Reply delivered to the webhook')).catch(() => undefined);
    setText('');
    setTimeout(() => void msgs.reload(), 900);
    setTimeout(() => void msgs.reload(), 2500);
  };

  return (
    <>
      <PageHeader
        title="WhatsApp"
        description="Every message the system sends, per person. Replies are signed and posted to the real webhook, so they take the production path."
        actions={isAdmin && threads.data ? (
          <Button variant={threads.data.outage ? 'danger' : 'secondary'} icon={threads.data.outage ? 'play' : 'pause'} loading={busy === 'outage'}
            onClick={async () => { await run('outage', () => api('/simulator/outage', { method: 'POST', json: { on: !threads.data!.outage } }), threads.data!.outage ? 'WhatsApp is back' : 'WhatsApp is now unavailable (drill)').catch(() => undefined); void threads.reload(); }}>
            {threads.data.outage ? 'End outage drill' : 'Simulate outage'}
          </Button>
        ) : undefined}
      />
      <Notice tone="brand" icon="info" className="mb-5" title={`Simulator mode${threads.data?.mode === 'cloud' ? ' (Cloud API configured)' : ''}`}>
        The WhatsApp Business Cloud API needs Meta business verification and approved templates. The adapter is built (<code className="font-mono text-[12px]">CloudApiWhatsApp</code>); set <code className="font-mono text-[12px]">WHATSAPP_MODE=cloud</code> with a token to switch. Nothing on this screen pretends to be a real phone.
      </Notice>
      {threads.data?.outage && <Notice tone="bad" icon="alert" className="mb-5" title="Outage drill running">Sends fail. After 10 minutes the same alert goes by email, and no duplicates follow when WhatsApp returns.</Notice>}
      {threads.error && <Card><ErrorState error={threads.error} onRetry={threads.reload} /></Card>}

      <div className="grid gap-5 lg:grid-cols-[260px_minmax(0,420px)_minmax(0,1fr)]">
        <Card>
          <CardHeader title="People" />
          <ul className="divide-y divide-line">
            {!threads.data && <li className="p-4"><Skeleton /></li>}
            {threads.data?.users.map((u) => (
              <li key={u.id}>
                <button onClick={() => setUserId(u.id)} className={cx('flex w-full items-center gap-3 px-4 py-3 text-left', u.id === userId ? 'bg-sunken' : 'hover:bg-[#fbfbf9]')}>
                  <Avatar name={u.name} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-[13px] font-medium">{u.name}{u.id === me?.user.id && <span className="text-[11px] font-normal text-muted">(you)</span>}</span>
                    <span className="block truncate font-mono text-[11.5px] text-muted">{u.phone}</span>
                  </span>
                  {!u.active ? <Badge>Inactive</Badge> : u.whatsapp_opted_out_at ? <Badge tone="warn">STOP</Badge> : u.unread ? <span className="num rounded-full bg-[#25d366] px-1.5 text-[11px] font-semibold leading-5 text-white">{u.unread}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        </Card>

        {/* Phone */}
        <div className="mx-auto w-full max-w-[420px]">
          <div className="overflow-hidden rounded-[28px] border-[6px] border-[#1f2c33] bg-[#1f2c33] shadow-[var(--shadow-pop)]">
            <div className="flex items-center gap-3 bg-[#202c33] px-4 py-3 text-white">
              {person ? <Avatar name="Tender Desk" size={34} /> : <Skeleton className="h-8 w-8 rounded-full" />}
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-medium">Tender Desk</p>
                <p className="truncate text-[11.5px] text-white/60">{person ? `Business account · to ${person.name}` : 'Loading'}</p>
              </div>
              <Icon name="phone" size={16} className="text-white/60" />
            </div>
            <div ref={scroller} className="scrollbar-thin h-[560px] space-y-2 overflow-y-auto bg-[#efeae2] px-3 py-4" style={{ backgroundImage: 'radial-gradient(#e2dbd0 1px, transparent 1px)', backgroundSize: '18px 18px' }}>
              {msgs.loading && <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20 w-4/5 rounded-xl" />)}</div>}
              {msgs.error && <ErrorState error={msgs.error} onRetry={msgs.reload} compact />}
              {msgs.data && timeline.length === 0 && <div className="mx-auto mt-20 max-w-[260px] rounded-lg bg-[#fff8c6] px-3 py-2 text-center text-[12px] text-[#54656f]">No messages yet. Instant alerts, digests and reminders for {person?.name.split(' ')[0]} appear here.</div>}
              {timeline.map((x) =>
                x.kind === 'out' ? (
                  <div key={x.m.id} className="max-w-[88%]">
                    <div className="rounded-lg rounded-tl-none bg-white px-2.5 pb-1 pt-1.5 text-[13.5px] leading-[1.4] text-[#111b21] shadow-[0_1px_0.5px_rgb(11_20_26/0.13)]">
                      <WaText text={x.m.body.text} />
                      <div className="mt-0.5 flex items-center justify-end gap-1 text-[10.5px] text-[#667781]">
                        {messageTypeLabel(x.m.type)} · {formatISTTime(x.m.sent_at ?? x.m.created_at)}
                        <span className={STATE_TICK[x.m.state]?.className}>{STATE_TICK[x.m.state]?.label ?? x.m.state}</span>
                      </div>
                    </div>
                    {x.m.state === 'held' && <p className="mt-0.5 px-1 text-[10.5px] text-[#667781]">Held until {formatIST(x.m.not_before)}</p>}
                    {x.m.body.buttons?.length ? (
                      <div className="mt-0.5 grid gap-0.5">
                        {x.m.body.buttons.map((b) => (
                          <button key={b.id} disabled={busy === 'reply' || !['delivered', 'read', 'accepted'].includes(x.m.state)} onClick={() => reply({ buttonId: b.id, contextMessageId: x.m.id })}
                            className="rounded-lg bg-white py-2 text-center text-[13.5px] font-medium text-[#027eb5] shadow-[0_1px_0.5px_rgb(11_20_26/0.13)] hover:bg-[#f7f8fa] disabled:opacity-50">
                            {b.title}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div key={`in-${x.m.id}`} className="ml-auto max-w-[80%]">
                    <div className="rounded-lg rounded-tr-none bg-[#d9fdd3] px-2.5 pb-1 pt-1.5 text-[13.5px] text-[#111b21] shadow-[0_1px_0.5px_rgb(11_20_26/0.13)]">
                      {x.m.content.text ?? <span className="italic text-[#54656f]">Tapped a button</span>}
                      <div className="mt-0.5 text-right text-[10.5px] text-[#667781]">{formatISTTime(x.m.received_at)}</div>
                    </div>
                    {x.m.result && <p className="mt-0.5 px-1 text-right text-[10.5px] text-[#667781]">{x.m.result}</p>}
                  </div>
                ),
              )}
            </div>
            <form onSubmit={(e) => { e.preventDefault(); if (text.trim()) void reply({ text: text.trim() }); }} className="flex items-center gap-2 bg-[#f0f2f5] px-2.5 py-2">
              <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Type a reply, e.g. YES or STOP" aria-label="Reply" className="h-10 flex-1 rounded-full bg-white px-4 text-[14px] text-[#111b21] outline-none placeholder:text-[#8696a0]" />
              <button type="submit" disabled={!text.trim() || busy === 'reply'} className="flex h-10 w-10 items-center justify-center rounded-full bg-[#00a884] text-white disabled:opacity-50" aria-label="Send"><Icon name="send" size={16} /></button>
            </form>
          </div>
          <div className="mt-3 flex justify-center"><Checkbox checked={dupe} onChange={setDupe} label="Deliver my next reply twice (duplicate webhook test, EC-44)" /></div>
        </div>

        <div className="space-y-5">
          <Card>
            <CardHeader title="How replies work" icon="info" />
            <ul className="space-y-2 px-5 py-4 text-[13px] text-ink-2">
              <li><strong className="font-semibold">Interested / YES</strong>: status becomes Interested, the checklist is sent and the sender is offered as assignee.</li>
              <li><strong className="font-semibold">Skip</strong>: asks for a reason. <strong className="font-semibold">Not relevant</strong>: skips and saves feedback.</li>
              <li>Only active, registered numbers can act. The first answer stands. WhatsApp can never approve or submit.</li>
              <li><strong className="font-semibold">STOP</strong> turns WhatsApp off for that person and tells the admin.</li>
            </ul>
          </Card>
          <Card>
            <CardHeader title="Email" icon="mail" description="Fallback after 10 minutes of WhatsApp failure. Closing reminders always go by both." />
            {emails.length === 0 ? <EmptyState icon="mail" title="No email sent">Emails appear here when WhatsApp fails or for closing reminders.</EmptyState> : (
              <ul className="scrollbar-thin max-h-[420px] divide-y divide-line overflow-y-auto">
                {emails.map((m) => (
                  <li key={m.id} className="px-5 py-3">
                    <div className="flex items-center justify-between gap-2"><p className="truncate text-[13px] font-medium">{m.body.subject ?? messageTypeLabel(m.type)}</p><Badge tone={m.state === 'delivered' ? 'ok' : 'neutral'}>{m.state}</Badge></div>
                    <p className="mt-1 line-clamp-3 whitespace-pre-line text-[12.5px] text-muted">{m.body.text.replace(/\*/g, '')}</p>
                    <p className="mt-1 text-[11.5px] text-faint">{formatIST(m.created_at)}{m.tender_id && <> · <Link className="text-brand hover:underline" href={`/tenders/${m.tender_id}`}>tender</Link></>}</p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}

const TYPE_LABEL: Record<string, string> = {
  new_tender: 'new tender', alert_update: 'update', import_summary: 'import summary', summary_item: 'summary', digest: 'digest',
  assignment: 'assignment', manual_reminder: 'reminder', date_changed: 'date changed', date_changed_skipped: 'date changed',
  cancelled: 'cancelled', source_failure: 'source failure', reply: 'reply', opt_out: 'opt-out',
};
/** "reminder:closing_soon" → "reminder · closing soon". */
function messageTypeLabel(type: string) {
  const [kind, sub] = type.split(':');
  const base = TYPE_LABEL[kind!] ?? kind!.replace(/_/g, ' ');
  return sub ? `${base} · ${sub.replace(/_/g, ' ')}` : base;
}
