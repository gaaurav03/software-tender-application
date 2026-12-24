'use client';

import { useState } from 'react';
import { SKIP_REASON_LABEL, SKIP_REASONS, TEAM_STATUS_LABEL, type SkipReason, type TeamStatus } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan, useSession } from '@/components/session';
import { Button, Dialog, Field, Input, Notice, Select, Textarea, useAction } from '@/components/ui';
import { api, ApiError, useApi } from '@/lib/api';
import type { TenderDetail, UserLite } from '@/lib/types';

const ACTION_LABEL: Partial<Record<TeamStatus, string>> = {
  reviewing: 'Start review', interested: 'Interested', preparing: 'Start preparing', ready_for_approval: 'Ready for approval',
  approved: 'Approve', submitted: 'Mark submitted', won: 'Won', lost: 'Lost', skipped: 'Skip',
};
const PRIMARY: TeamStatus[] = ['interested', 'preparing', 'ready_for_approval', 'approved', 'submitted', 'reviewing'];

/** Actions follow the status table. Buttons that are not allowed say why. */
export function DecisionPanel({ d, onChanged }: { d: TenderDetail; onChanged: () => void }) {
  const t = d.tender;
  const canReview = useCan('reviewer');
  const me = useSession().data;
  const [dialog, setDialog] = useState<TeamStatus | null>(null);
  const [conflict, setConflict] = useState<{ message: string; teamStatus?: string; by?: string | null } | null>(null);
  const { busy, run } = useAction();
  const closed = !!t.closing_at && new Date(t.closing_at).getTime() <= Date.now();
  const users = useApi<UserLite[]>(canReview ? '/users' : null);

  const change = async (to: TeamStatus, extra: Record<string, unknown> = {}) => {
    setConflict(null);
    try {
      await run(`status:${to}`, () => api('/tenders/' + t.id + '/status', { method: 'POST', json: { to, expectedVersion: t.version, ...extra } }), `Marked ${TEAM_STATUS_LABEL[to].toLowerCase()}`);
      setDialog(null);
      onChanged();
    } catch (e) {
      // Two people acting on the same tender: the second save shows what changed.
      if (e instanceof ApiError && e.status === 409) {
        const det = e.details as { teamStatus?: string; lastDecision?: { name: string | null; to_status: string } | null };
        setConflict({ message: e.message, teamStatus: det.teamStatus, by: det.lastDecision?.name ?? null });
        setDialog(null);
      }
    }
  };

  const assign = async (assigneeId: string | null) => {
    await run('assign', () => api(`/tenders/${t.id}/assign`, { method: 'POST', json: { assigneeId, expectedVersion: t.version } }), assigneeId ? 'Assigned' : 'Unassigned').catch((e) => {
      if (e instanceof ApiError && e.status === 409) setConflict({ message: e.message });
    });
    onChanged();
  };

  const primary = d.actions.filter((a) => PRIMARY.includes(a.to));
  const secondary = d.actions.filter((a) => !PRIMARY.includes(a.to));

  return (
    <div className="space-y-4">
      {conflict && (
        <Notice tone="warn" icon="history" title="Someone else changed this tender" action={<Button size="sm" onClick={() => { setConflict(null); onChanged(); }}>Reload</Button>}>
          {conflict.teamStatus ? `It is now “${TEAM_STATUS_LABEL[conflict.teamStatus as TeamStatus] ?? conflict.teamStatus}”${conflict.by ? `, set by ${conflict.by}` : ''}. ` : ''}Reload to see the latest before you decide.
        </Notice>
      )}

      {!canReview && (
        <Notice tone="neutral" icon="info">Members can view, comment and work on assigned checklist items. A reviewer changes the tender status.</Notice>
      )}

      {canReview && closed && !['submitted', 'won', 'lost'].includes(t.team_status) && (
        <Notice tone="neutral" icon="clock">The closing time has passed. Status changes are limited to the outcome.</Notice>
      )}

      {canReview && (
        <div className="space-y-2">
          {primary.length === 0 && secondary.length === 0 && <p className="text-[13px] text-muted">No further status changes from {TEAM_STATUS_LABEL[t.team_status]}.</p>}
          {primary.map((a) => (
            <div key={a.to}>
              <Button
                variant={a.to === 'approved' ? 'brand' : 'primary'}
                className="w-full"
                disabled={!a.allowed}
                loading={busy === `status:${a.to}`}
                onClick={() => (a.to === 'submitted' || a.to === 'approved' ? setDialog(a.to) : change(a.to))}
                aria-describedby={!a.allowed ? `why-${a.to}` : undefined}
              >
                {ACTION_LABEL[a.to] ?? TEAM_STATUS_LABEL[a.to]}
              </Button>
              {!a.allowed && <p id={`why-${a.to}`} className="mt-1 flex items-start gap-1.5 text-[12px] text-muted"><Icon name="info" size={12} className="mt-0.5 shrink-0" />{a.message}</p>}
            </div>
          ))}
          {secondary.length > 0 && (
            <div className="flex flex-wrap gap-2 pt-1">
              {secondary.map((a) => (
                <Button key={a.to} size="sm" variant={a.to === 'skipped' ? 'danger' : 'secondary'} disabled={!a.allowed} title={a.message} loading={busy === `status:${a.to}`} onClick={() => (a.to === 'skipped' ? setDialog('skipped') : change(a.to))}>
                  {ACTION_LABEL[a.to] ?? TEAM_STATUS_LABEL[a.to]}
                </Button>
              ))}
            </div>
          )}
          {secondary.some((a) => !a.allowed) && <p className="text-[12px] text-muted">{secondary.filter((a) => !a.allowed).map((a) => `${TEAM_STATUS_LABEL[a.to]}: ${a.message}`).join(' ')}</p>}
        </div>
      )}

      <div className="border-t border-line pt-4">
        <Field label="Assignee" htmlFor="assignee">
          {canReview ? (
            <Select id="assignee" value={t.assignee_id ?? ''} disabled={busy === 'assign'} onChange={(e) => assign(e.target.value || null)}>
              <option value="">Unassigned</option>
              {users.data?.filter((u) => u.active || u.id === t.assignee_id).map((u) => <option key={u.id} value={u.id}>{u.name}{u.id === me?.user.id ? ' (you)' : ''}</option>)}
            </Select>
          ) : (
            <p className="text-[13.5px]">{t.assignee_name ?? 'Unassigned'}</p>
          )}
        </Field>
      </div>

      <SkipDialog open={dialog === 'skipped'} onClose={() => setDialog(null)} busy={busy === 'status:skipped'} onSubmit={(reasonCode, reason) => change('skipped', { reasonCode, reason })} />
      <SubmitDialog open={dialog === 'submitted'} onClose={() => setDialog(null)} busy={busy === 'status:submitted'} onSubmit={(submissionRef, submittedAt) => change('submitted', { submissionRef, submittedAt })} />
      <Dialog
        open={dialog === 'approved'}
        onClose={() => setDialog(null)}
        size="sm"
        title="Approve this bid?"
        description="Approval is the owner’s final check. The system never submits; a person submits on the portal and then records the reference here."
        footer={<><Button onClick={() => setDialog(null)}>Cancel</Button><Button variant="brand" loading={busy === 'status:approved'} onClick={() => change('approved')}>Approve</Button></>}
      >
        <Notice tone="warn" icon="alert">Check the official portal before acting. Dates and conditions can change.</Notice>
      </Dialog>
    </div>
  );
}

function SkipDialog({ open, onClose, onSubmit, busy }: { open: boolean; onClose: () => void; onSubmit: (code: SkipReason, note: string) => void; busy: boolean }) {
  const [code, setCode] = useState<SkipReason | ''>('');
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      title="Skip this tender"
      description="The reason is saved with the decision and feeds the weekly rule review."
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={() => (code ? onSubmit(code, note) : setErr('Choose a reason'))}>Skip tender</Button></>}
    >
      <div className="space-y-3">
        <fieldset>
          <legend className="mb-2 text-[13px] font-medium text-ink-2">Reason <span className="text-bad">*</span></legend>
          <div className="grid grid-cols-2 gap-1.5">
            {SKIP_REASONS.map((r) => (
              <label key={r} className="flex cursor-pointer items-center gap-2 rounded-lg border border-line px-3 py-2 text-[13px] has-[:checked]:border-ink has-[:checked]:bg-sunken">
                <input type="radio" name="skip" value={r} checked={code === r} onChange={() => { setCode(r); setErr(''); }} className="accent-[var(--color-ink)]" />
                {SKIP_REASON_LABEL[r]}
              </label>
            ))}
          </div>
          {err && <p className="mt-1.5 text-[12.5px] text-bad" role="alert">{err}</p>}
        </fieldset>
        <Field label="Note (optional)"><Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder={code === 'not_relevant' ? 'What made it not software work?' : ''} /></Field>
      </div>
    </Dialog>
  );
}

function SubmitDialog({ open, onClose, onSubmit, busy }: { open: boolean; onClose: () => void; onSubmit: (ref: string, at: string) => void; busy: boolean }) {
  const [ref, setRef] = useState('');
  const [at, setAt] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const submit = () => {
    const e: Record<string, string> = {};
    if (ref.trim().length < 3) e.ref = 'Enter the portal’s submission reference';
    if (!at.trim()) e.at = 'Enter when it was submitted';
    setErrs(e);
    if (!Object.keys(e).length) onSubmit(ref.trim(), at.trim());
  };
  return (
    <Dialog open={open} onClose={onClose} size="sm" title="Record the submission" description="A person submits on the portal. Record the reference it gave you." footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={submit}>Mark submitted</Button></>}>
      <div className="space-y-3">
        <Field label="Submission reference" required error={errs.ref}><Input value={ref} invalid={!!errs.ref} onChange={(e) => setRef(e.target.value)} placeholder="e.g. GEM/2026/B/7704518/S/1192" /></Field>
        <Field label="Submitted at (IST)" required error={errs.at} hint="Day-month-year, for example 20-08-2026 16:30"><Input value={at} invalid={!!errs.at} onChange={(e) => setAt(e.target.value)} placeholder="20-08-2026 16:30" /></Field>
      </div>
    </Dialog>
  );
}
