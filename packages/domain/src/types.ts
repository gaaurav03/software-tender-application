/** Vocabulary shared by every layer. Names follow the PRD (closingAt, teamStatus, ...). */

export const PORTAL_STATUSES = ['upcoming', 'open', 'closed', 'under_evaluation', 'awarded', 'cancelled', 'unknown'] as const;
export type PortalStatus = (typeof PORTAL_STATUSES)[number];

export const TEAM_STATUSES = [
  'new', 'reviewing', 'interested', 'preparing', 'ready_for_approval', 'approved',
  'submitted', 'won', 'lost', 'skipped', 'missed',
] as const;
export type TeamStatus = (typeof TEAM_STATUSES)[number];

export const WORK_TYPES = [
  'custom_build', 'support', 'testing_integration', 'staffing', 'mixed',
  'licence_resale', 'hardware', 'other_services', 'unsure',
] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const SCORABLE_WORK_TYPES = ['custom_build', 'support', 'testing_integration', 'staffing', 'mixed'] as const;
export type ScorableWorkType = (typeof SCORABLE_WORK_TYPES)[number];
export const REJECTED_WORK_TYPES = ['licence_resale', 'hardware', 'other_services'] as const;

export function isScorable(w: WorkType | null | undefined): w is ScorableWorkType {
  return !!w && (SCORABLE_WORK_TYPES as readonly string[]).includes(w);
}

export type Role = 'admin' | 'reviewer' | 'member';
export const ROLES: readonly Role[] = ['admin', 'reviewer', 'member'];

export const SKIP_REASONS = ['too_small', 'too_large', 'not_eligible', 'too_little_time', 'location', 'not_relevant', 'other'] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export const TEAM_STATUS_LABEL: Record<TeamStatus, string> = {
  new: 'New', reviewing: 'Reviewing', interested: 'Interested', preparing: 'Preparing',
  ready_for_approval: 'Ready for approval', approved: 'Approved', submitted: 'Submitted',
  won: 'Won', lost: 'Lost', skipped: 'Skipped', missed: 'Missed',
};

export const PORTAL_STATUS_LABEL: Record<PortalStatus, string> = {
  upcoming: 'Upcoming', open: 'Open', closed: 'Closed', under_evaluation: 'Under evaluation',
  awarded: 'Awarded', cancelled: 'Cancelled', unknown: 'Unknown',
};

export const WORK_TYPE_LABEL: Record<WorkType, string> = {
  custom_build: 'Custom build', support: 'Support and enhancement', testing_integration: 'Testing and integration',
  staffing: 'Application staffing', mixed: 'Mixed', licence_resale: 'Licence or product resale',
  hardware: 'Hardware and infrastructure', other_services: 'Other services', unsure: 'Unsure',
};

export const SKIP_REASON_LABEL: Record<SkipReason, string> = {
  too_small: 'Too small', too_large: 'Too large', not_eligible: 'Not eligible', too_little_time: 'Too little time',
  location: 'Location', not_relevant: 'Not relevant', other: 'Other',
};

/** Team statuses in which the team is still working towards a submission. */
export const ACTIVE_PURSUIT: readonly TeamStatus[] = ['interested', 'preparing', 'ready_for_approval', 'approved'];
/** Statuses from which a passed closing time sets Missed. */
export const MISSABLE: readonly TeamStatus[] = ['new', 'reviewing', 'interested', 'preparing', 'ready_for_approval', 'approved'];
