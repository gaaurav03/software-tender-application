import type { PortalStatus, Role, TeamStatus, WorkType } from '@tf/domain';

export type AlertLevel = 'instant' | 'closing_soon' | 'digest' | 'dashboard';
export type Eligibility = 'pass' | 'pass_relaxation' | 'fail' | 'unknown';

export interface Me {
  user: { id: string; name: string; email: string; phone: string | null; role: Role };
  badges: { review: number; failingSources: number };
  workerSeenAt: string | null;
}

export interface TenderListItem {
  id: string;
  tender_number: string;
  title: string;
  buyer: string;
  state: string | null;
  value_paise: number | null;
  deposit_paise: number | null;
  closing_at: string | null;
  closing_time_stated: boolean;
  closing_conflict: boolean;
  start_at: string | null;
  portal_status: PortalStatus;
  team_status: TeamStatus;
  work_type: WorkType | null;
  score: number | null;
  alert_level: AlertLevel | null;
  eligibility: Eligibility | null;
  pipeline_stage: string;
  is_reverse_auction: boolean;
  is_limited: boolean;
  first_seen_at: string;
  version: number;
  assignee_id: string | null;
  assignee_name: string | null;
  sources: string | null;
  open_reviews: number;
}

export interface ScorePart { key: string; label: string; points: number; max: number; reason: string; }
export interface EligibilityCheck { key: string; label: string; result: 'pass' | 'pass_relaxation' | 'fail' | 'unknown' | 'info'; requirement: string; ours: string; note?: string; factField?: string; }

export interface Fact {
  id: string;
  field: string;
  value: unknown;
  display: string | null;
  page: number | null;
  quote: string | null;
  confidence: number | null;
  method: string;
  certainty: 'certain' | 'needs_checking' | 'conflict';
  source_rank: number;
  flags: string[] | { code: string; message: string }[];
  needs_reconfirmation: boolean;
  correction_reason: string | null;
  corrected_by_name: string | null;
  created_at: string;
  document_id: string | null;
  file_name: string | null;
  earlier: { display: string; page: number | null; quote: string | null; method: string; fileName: string | null; documentId: string | null }[] | null;
}

export interface TenderDetail {
  tender: TenderListItem & {
    title_en: string | null; department: string | null; bid_type: string | null; value_text: string | null; deposit_text: string | null;
    published_at: string | null; opening_at: string | null; prebid_at: string | null; query_deadline_at: string | null;
    portal_url: string | null; submission_ref: string | null; submitted_at: string | null; work_type_confidence: number | null;
    flags: Record<string, unknown>; parent_tender_id: string | null; relation: string | null; added_by_name: string | null; last_checked_at: string | null;
  };
  sightings: { source_id: string; source_name: string; label: string | null; source_ref: string; url: string | null; first_seen_at: string; last_seen_at: string }[];
  assessment: null | {
    id: string; created_at: string; tender_version: number; profile_version: number; rules_version: number; work_type: WorkType; work_type_confidence: number | null;
    work_type_status: 'score' | 'reject' | 'review'; total: number | null; points_before_time_left: number | null; alert_level: AlertLevel;
    score_parts: ScorePart[] | null; eligibility: { overall: Eligibility; label: string; checks: EligibilityCheck[]; missingProfile: string[] } | null;
    reasons: string[]; unknowns: string[]; classification: { why?: string; judgement?: { reason: string; method: string; confidence: number }; preliminary?: boolean; alertReason?: string };
  };
  facts: Fact[];
  documents: {
    id: string; kind: string; file_name: string; url: string | null; size_bytes: number | null; pages: number | null; mime: string | null; format: string | null;
    notes: string[]; parent_document_id: string | null; read_status: string; error: string | null; created_at: string; read_at: string | null;
    ocr_pages: number; ocr_confidence: number | null;
  }[];
  checklist: ChecklistItem[];
  comments: { id: number; body: string; created_at: string; user_name: string; user_id: string }[];
  versions: { version: number; changes: { field: string; old: unknown; new: unknown }[]; seen_at: string; reason: string; actor_name: string | null }[];
  decisions: { from_status: TeamStatus; to_status: TeamStatus; reason: string | null; channel: string; created_at: string; user_name: string | null }[];
  reminders: { id: string; type: string; due_at: string; state: string; audience: string }[];
  reviews: { id: string; kind: string; detail: Record<string, unknown>; created_at: string }[];
  followers: { id: string; name: string; reason: string }[];
  related: { id: string; tender_number: string; title: string; relation: string | null; team_status: TeamStatus }[];
  messages: { type: string; channel: string; state: string; created_at: string; recipient: string | null }[];
  feedback: { relevant: boolean; reason: string | null; created_at: string; user_name: string | null }[];
  joined: { id: string; tender_number: string; title: string; buyer: string; team_status: TeamStatus; direction: 'merged_here' | 'merged_into' }[];
  actions: { to: TeamStatus; allowed: boolean; code?: string; message?: string }[];
}

export interface ChecklistItem {
  id: string; title: string; origin: 'tender' | 'standing' | 'person'; required: boolean; state: 'todo' | 'done' | 'waived' | 'no_longer_listed';
  waive_reason: string | null; source_page: number | null; source_document_id: string | null; expires_on: string | null; assignee_id: string | null;
  assignee_name: string | null; file_link: string | null; version: number; due_at: string | null;
}

export interface UserLite { id: string; name: string; email: string; role: Role; active?: boolean; phone?: string | null; }
