import { db, one, q, tx } from '@tf/db';
import { formatIST, SKIP_REASON_LABEL, TEAM_STATUS_LABEL, type SkipReason, type TeamStatus } from '@tf/domain';
import { parseWebhook, SKIP_REASON_BUTTONS, type InboundEvent } from '@tf/messaging';
import { getTender } from './changes';
import { enqueue, getSettings, JOBS, tenderUrl } from './infra';
import { notifyAdmins, queueMessage, type UserRow } from './notify';
import { assignTender, changeTeamStatus, DomainError, recordFeedback } from './workflow';

/**
 * Webhook intake: save, answer immediately, process from the queue. Repeated and out-of-order calls
 * are expected: the provider message ID is unique, so the same button press is processed once (EC-44).
 */
export async function acceptWebhook(body: unknown): Promise<number> {
  const events = parseWebhook(body);
  let accepted = 0;
  for (const e of events) {
    if (e.kind === 'status') {
      await applyStatus(e);
      continue;
    }
    const row = await one<{ id: number }>(db(), `insert into inbound_messages (provider_message_id, sender, content) values ($1,$2,$3) on conflict (provider_message_id) do nothing returning id`, [e.providerMessageId, e.from, JSON.stringify(e)]);
    if (row) {
      accepted++;
      await enqueue(null, JOBS.inbound, { inboundId: row.id }, { singletonKey: `inbound:${row.id}` });
    }
  }
  return accepted;
}

const ORDER = ['queued', 'held', 'sending', 'uncertain', 'accepted', 'delivered', 'read'];
/** Delivery updates may arrive out of order; a state only moves forward. */
async function applyStatus(e: Extract<InboundEvent, { kind: 'status' }>) {
  const map = { sent: 'accepted', delivered: 'delivered', read: 'read', failed: 'failed' } as const;
  const target = map[e.status];
  const m = await one<{ id: string; state: string }>(db(), 'select id, state from messages where provider_id = $1', [e.providerMessageId]);
  if (!m) return;
  if (target !== 'failed' && ORDER.indexOf(target) <= ORDER.indexOf(m.state)) return;
  await db().query(`update messages set state = $2, delivered_at = case when $2 in ('delivered','read') then coalesce(delivered_at, $3) else delivered_at end, error = $4 where id = $1`, [m.id, target, e.at, e.error]);
}

type Reply = { text: string; buttons?: { id: string; title: string }[] };

export async function handleInbound(inboundId: number) {
  const c = db();
  const row = await one<{ id: number; sender: string; content: Extract<InboundEvent, { kind: 'message' }>; handled_at: Date | null }>(c, 'select * from inbound_messages where id = $1', [inboundId]);
  if (!row || row.handled_at) return;
  const done = (result: string) => c.query('update inbound_messages set handled_at = now(), result = $2 where id = $1', [inboundId, result]);
  // Accept replies only from active users whose phone number is registered. Ignore and log everyone else (EC-47).
  const user = await one<UserRow>(c, 'select * from users where phone = $1', [row.sender]);
  if (!user || !user.active) return void (await done(user ? 'ignored: deactivated user' : 'ignored: unknown sender'));
  await c.query('update inbound_messages set user_id = $2 where id = $1', [inboundId, user.id]);
  const reply = async (r: Reply, tenderId: string | null) =>
    tx((t) => queueMessage(t, { recipient: user, tenderId, type: 'reply', text: r.text, buttons: r.buttons, version: 0, slot: `in:${inboundId}`, urgent: true }));
  const e = row.content;
  const text = (e.text ?? '').trim();

  if (/^stop$/i.test(text)) {
    await tx(async (t) => {
      await t.query('update users set whatsapp_opted_out_at = now() where id = $1', [user.id]);
      await notifyAdmins(t, { tenderId: null, type: 'opt_out', version: 0, slot: user.id, text: `${user.name} replied STOP and turned off WhatsApp alerts. They still get email.`, channels: ['email'] });
    });
    return void (await done('opted out'));
  }
  if (/^start$/i.test(text)) {
    await c.query('update users set whatsapp_opted_out_at = null where id = $1', [user.id]);
    await reply({ text: 'WhatsApp alerts are on again.' }, null);
    return void (await done('opted in'));
  }

  let action: { kind: string; tenderId: string; reason?: string } | null = null;
  if (e.buttonId) {
    const [kind, tenderId, reason] = e.buttonId.split(':');
    if (kind && tenderId) action = { kind, tenderId, reason };
  } else if (/^(yes|interested|y)$/i.test(text)) {
    // Free text YES with no tender attached: use the one alert from the last 24 hours, else ask which.
    const recent = await q<{ tender_id: string; title: string }>(c, `select distinct on (m.tender_id) m.tender_id, t.title from messages m join tenders t on t.id = m.tender_id where m.recipient_id = $1 and m.type in ('new_tender','alert_update') and m.created_at > now() - interval '24 hours' order by m.tender_id, m.created_at desc`, [user.id]);
    if (recent.length === 1) action = { kind: 'int', tenderId: recent[0]!.tender_id };
    else if (recent.length > 1) {
      await reply({ text: 'Which tender are you interested in?', buttons: recent.slice(0, 3).map((r) => ({ id: `int:${r.tender_id}`, title: r.title.slice(0, 20) })) }, null);
      return void (await done('asked which tender'));
    } else {
      await reply({ text: 'There is no recent alert to reply to. Open the dashboard to pick a tender.' }, null);
      return void (await done('no recent alert'));
    }
  }

  if (!action) {
    // Anything else: a short help message, at most once every 24 hours.
    const s = await getSettings(c);
    const recentHelp = await one(c, `select 1 from messages where recipient_id = $1 and type = 'reply' and body->'meta'->>'help' = 'true' and created_at > now() - ($2 || ' hours')::interval`, [user.id, s.alerts.helpEveryHours]);
    if (!recentHelp) {
      await tx((t) => queueMessage(t, { recipient: user, tenderId: null, type: 'reply', text: `Use the buttons on an alert (Interested, Skip, Not relevant), or open the dashboard: ${tenderUrl('').replace(/\/tenders\/$/, '')}`, version: 0, slot: `help:${inboundId}`, meta: { help: true } }));
    }
    return void (await done(recentHelp ? 'ignored: help already sent' : 'help sent'));
  }

  const tender = await getTender(c, action.tenderId);
  if (!tender) return void (await done('unknown tender'));
  // If the tender has closed, reply with that fact and do not change the status.
  if (tender.closing_at && tender.closing_at.getTime() < Date.now()) {
    await reply({ text: `This tender closed on ${formatIST(tender.closing_at, tender.closing_time_stated)}. No change was made.\n${tenderUrl(tender.id)}` }, tender.id);
    return void (await done('closed tender'));
  }
  const actor = { id: user.id, role: user.role, name: user.name };
  const alreadyDecided = async () => {
    const d = await one<{ to_status: TeamStatus; name: string | null; created_at: Date }>(c, `select d.to_status, u.name, d.created_at from decisions d left join users u on u.id = d.user_id where d.tender_id = $1 order by d.created_at desc limit 1`, [tender.id]);
    return d ? `${d.name ?? 'The system'} already marked it ${TEAM_STATUS_LABEL[d.to_status]} at ${formatIST(d.created_at)}. You can change it in the dashboard: ${tenderUrl(tender.id)}` : null;
  };
  // The first saved answer stands (EC-45): only New or Reviewing tenders take a WhatsApp decision.
  const undecided = ['new', 'reviewing'].includes(tender.team_status);

  try {
    switch (action.kind) {
      case 'int': {
        if (user.role === 'member') {
          await recordFeedback(actor, tender.id, true, 'Interested via WhatsApp', null, 'whatsapp');
          await reply({ text: `Noted. A reviewer decides whether to pursue it.\n${tenderUrl(tender.id)}` }, tender.id);
          return void (await done('member interest recorded'));
        }
        if (!undecided) {
          await reply({ text: (await alreadyDecided()) ?? 'This tender was already decided.' }, tender.id);
          return void (await done('already decided'));
        }
        await changeTeamStatus(actor, { tenderId: tender.id, to: 'interested', channel: 'whatsapp', reason: 'Interested via WhatsApp', expectedVersion: tender.version });
        const items = await q<{ title: string; source_page: number | null; expires_on: Date | null }>(c, 'select title, source_page, expires_on from checklist_items where tender_id = $1 order by sort', [tender.id]);
        const list = items.slice(0, 12).map((i, n) => `${n + 1}. ${i.title}${i.source_page ? ` (p. ${i.source_page})` : ''}${i.expires_on && tender.closing_at && i.expires_on < tender.closing_at ? ' — expires before closing' : ''}`).join('\n');
        await reply({ text: `*Marked Interested*\n${tender.title}\n\n*Document checklist*\n${list || 'Checklist will appear once documents are read.'}\n\nWant to own this bid?`, buttons: [{ id: `asg:${tender.id}`, title: 'Assign me' }] }, tender.id);
        return void (await done('interested'));
      }
      case 'skip':
        if (!undecided) {
          await reply({ text: (await alreadyDecided()) ?? 'This tender was already decided.' }, tender.id);
          return void (await done('already decided'));
        }
        await reply({ text: `Why skip “${tender.title.slice(0, 60)}”?`, buttons: SKIP_REASON_BUTTONS(tender.id) }, tender.id);
        return void (await done('asked skip reason'));
      case 'skr':
      case 'nr': {
        const reason = (action.kind === 'nr' ? 'not_relevant' : action.reason ?? 'other') as SkipReason;
        if (action.kind === 'nr') await recordFeedback(actor, tender.id, false, 'Not relevant via WhatsApp', null, 'whatsapp');
        if (user.role === 'member') {
          await reply({ text: 'Thanks, your feedback was saved. A reviewer decides on the tender.' }, tender.id);
          return void (await done('member feedback'));
        }
        if (!undecided) {
          await reply({ text: (await alreadyDecided()) ?? 'This tender was already decided.' }, tender.id);
          return void (await done('already decided'));
        }
        await changeTeamStatus(actor, { tenderId: tender.id, to: 'skipped', channel: 'whatsapp', reason: SKIP_REASON_LABEL[reason] ?? reason, expectedVersion: tender.version });
        await reply({ text: `Skipped (${SKIP_REASON_LABEL[reason] ?? reason}).${action.kind === 'nr' ? ' This helps tune the matching.' : ''}` }, tender.id);
        return void (await done(`skipped: ${reason}`));
      }
      case 'asg': {
        if (tender.assignee_id && tender.assignee_id !== user.id) {
          await reply({ text: 'Someone else is already assigned. Change it in the dashboard if needed.' }, tender.id);
          return void (await done('already assigned'));
        }
        await assignTender(actor, tender.id, user.id);
        await reply({ text: `You own this bid now. Reminders will come to you.\n${tenderUrl(tender.id)}` }, tender.id);
        return void (await done('assigned self'));
      }
      default:
        return void (await done(`unknown button ${action.kind}`));
    }
  } catch (err) {
    // EC-45: another answer was saved between reading the tender and saving this one. The first stands.
    if (err instanceof DomainError && err.code === 'VERSION_CONFLICT') {
      await reply({ text: (await alreadyDecided()) ?? 'Someone else answered first. Check the dashboard.' }, tender.id);
      return void (await done('already decided (concurrent answer)'));
    }
    const msg = err instanceof DomainError ? err.message : 'Something went wrong. Please use the dashboard.';
    await reply({ text: `${msg}\n${tenderUrl(tender.id)}` }, tender.id);
    await done(`error: ${err instanceof Error ? err.message : String(err)}`);
  }
}
