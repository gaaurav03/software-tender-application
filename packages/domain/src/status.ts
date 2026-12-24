import { ACTIVE_PURSUIT, MISSABLE, type Role, type TeamStatus } from './types';

/** Team status machine (PRD §6). Portal status is a separate field and never changes here. */

export const TRANSITIONS: Record<TeamStatus, TeamStatus[]> = {
  new: ['reviewing', 'interested', 'skipped', 'missed'],
  reviewing: ['interested', 'skipped', 'missed'],
  interested: ['preparing', 'skipped', 'missed'],
  preparing: ['ready_for_approval', 'skipped', 'missed'],
  ready_for_approval: ['approved', 'preparing', 'missed'],
  approved: ['submitted', 'preparing', 'skipped', 'missed'],
  submitted: ['won', 'lost', 'approved'], // approved: admin reversal of a mistaken submission (EC-50)
  won: [],
  lost: [],
  skipped: ['reviewing'],
  missed: ['reviewing'],
};

export interface TransitionContext {
  from: TeamStatus;
  to: TeamStatus;
  actor: { role: Role } | 'system';
  channel: 'dashboard' | 'whatsapp' | 'system';
  reason?: string | null;
  assigneeId?: string | null;
  /** Required checklist items not done and not waived. */
  openRequiredItems?: number;
  submissionRef?: string | null;
  submittedAt?: Date | null;
  closingAt?: Date | null;
  portalStatus?: string;
  now: Date;
}

export type TransitionCheck = { ok: true } | { ok: false; code: string; message: string };

const fail = (code: string, message: string): TransitionCheck => ({ ok: false, code, message });

export function checkTransition(c: TransitionContext): TransitionCheck {
  if (c.from === c.to) return fail('NO_CHANGE', 'The tender already has this status');
  if (!TRANSITIONS[c.from].includes(c.to)) return fail('NOT_ALLOWED', `Cannot move from ${c.from} to ${c.to}`);
  const role = c.actor === 'system' ? 'system' : c.actor.role;

  if (c.to === 'missed') {
    if (role !== 'system') return fail('SYSTEM_ONLY', 'Missed is set automatically when the closing time passes');
    return MISSABLE.includes(c.from) ? { ok: true } : fail('NOT_ALLOWED', 'Only open work can be missed');
  }
  if (role === 'member') return fail('FORBIDDEN', 'Members cannot change the team status. Ask a reviewer.');
  if (c.channel === 'whatsapp' && ['approved', 'submitted', 'won', 'lost'].includes(c.to)) {
    return fail('DASHBOARD_ONLY', 'Approval and submission need a signed-in dashboard user');
  }
  const isOpen = !c.closingAt || c.closingAt.getTime() > c.now.getTime();
  if (ACTIVE_PURSUIT.includes(c.to) || c.to === 'reviewing') {
    if (!isOpen && c.from !== 'submitted') return fail('CLOSED', 'The tender has closed');
    if (c.portalStatus === 'cancelled') return fail('CANCELLED', 'The tender was cancelled on the portal');
  }
  switch (c.to) {
    case 'skipped':
      // The PRD only demands a reason from Reviewing, but every Skip path asks for one; we require it always.
      if (!c.reason?.trim()) return fail('REASON_REQUIRED', 'Skipping needs a reason');
      break;
    case 'preparing':
      if (c.from === 'interested' && !c.assigneeId) return fail('ASSIGNEE_REQUIRED', 'Assign someone before preparing');
      break;
    case 'ready_for_approval':
      if ((c.openRequiredItems ?? 0) > 0) return fail('CHECKLIST_OPEN', `${c.openRequiredItems} required checklist item(s) not done or waived`);
      break;
    case 'approved':
      if (role !== 'admin') return fail('ADMIN_ONLY', 'Only an admin can approve');
      if (c.from === 'submitted' && !c.reason?.trim()) return fail('REASON_REQUIRED', 'Reversing a submission needs a reason');
      break;
    case 'submitted':
      if (!c.submissionRef?.trim() || !c.submittedAt) return fail('SUBMISSION_REF_REQUIRED', "Enter the portal's submission reference and time");
      break;
    case 'reviewing':
      if ((c.from === 'skipped' || c.from === 'missed') && !isOpen) return fail('CLOSED', 'Only an open tender can be reopened');
      break;
  }
  return { ok: true };
}

/** All transitions from the current status, with the reason a button is disabled (PRD §10). */
export function availableActions(c: Omit<TransitionContext, 'to'>): { to: TeamStatus; allowed: boolean; code?: string; message?: string }[] {
  return TRANSITIONS[c.from]
    .filter((to) => to !== 'missed')
    .map((to) => {
      // Fields the user supplies in the action dialog do not disable the button.
      const r = checkTransition({ ...c, to, reason: c.reason ?? 'x', submissionRef: c.submissionRef ?? 'x', submittedAt: c.submittedAt ?? c.now });
      return r.ok ? { to, allowed: true } : { to, allowed: false, code: r.code, message: r.message };
    });
}
