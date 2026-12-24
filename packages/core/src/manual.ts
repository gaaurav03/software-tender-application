import { audit, db, one, q, tx } from '@tf/db';
import {
  decideAlertLevel, duplicateVerdict, formatIST, normalizeBuyer, normalizeTenderNumber, parseIndianAmount, scoreTender,
  type EligibilityResult, type LocationMatch, type RulesConfig, type ScorableWorkType, type SkillsMatch,
} from '@tf/domain';
import { sha256, sniffFileType } from '@tf/documents';
import { follow, getTender, replanReminders, type TenderRow } from './changes';
import { currentProfile, currentRules, enqueue, JOBS, svc } from './infra';
import { upsertSimpleFact } from './ingest';
import { applyTitleChecks, openReview } from './pipeline';
import { changeTeamStatus, DomainError, recordFeedback, type Actor } from './workflow';

export interface ManualTenderInput {
  title: string;
  buyer: string;
  tenderNumber?: string | null;
  closingAt: Date;
  closingTimeStated: boolean;
  portalUrl?: string | null;
  valueText?: string | null;
  state?: string | null;
  sourceLabel: string;
  note?: string | null;
  force?: boolean;
}

export interface UploadedFile { name: string; body: Buffer; }

const MAX_FILE_BYTES = 200 * 1024 * 1024;

/** Finds existing tenders before saving (PRD §10 "Add tender"). Same number + buyer is a match; similar ones are suggestions. */
export async function findDuplicates(input: { title: string; buyer: string; tenderNumber?: string | null; closingAt: Date | null; valuePaise: number | null }) {
  const buyerNorm = normalizeBuyer(input.buyer);
  const rows = await q<{ id: string; tender_number: string; buyer: string; title: string; closing_at: Date | null; value_paise: number | null; team_status: string }>(
    db(),
    `select id, tender_number, buyer, title, closing_at, value_paise, team_status from tenders
      where buyer_norm = $1 or ($2::text is not null and tender_number_norm = $2) or similarity(title, $3) > 0.45
      order by similarity(title, $3) desc limit 20`,
    [buyerNorm, input.tenderNumber ? normalizeTenderNumber(input.tenderNumber) : null, input.title],
  );
  const me = { tenderNumber: input.tenderNumber ?? '', buyer: input.buyer, title: input.title, closingAt: input.closingAt, valuePaise: input.valuePaise, sourceId: 'manual' };
  const exact: typeof rows = [];
  const similar: typeof rows = [];
  for (const r of rows) {
    const other = { tenderNumber: r.tender_number, buyer: r.buyer, title: r.title, closingAt: r.closing_at, valuePaise: r.value_paise, sourceId: 'gem' };
    if (input.tenderNumber && duplicateVerdict(me, other) === 'same') exact.push(r);
    else if (duplicateVerdict(me, other) === 'suggest') similar.push(r);
  }
  return { exact, similar };
}

/** Add by hand. The new tender goes through the same reading and scoring as any other. */
export async function addManualTender(actor: Actor, input: ManualTenderInput, files: UploadedFile[]) {
  const value = input.valueText ? parseIndianAmount(input.valueText) : null;
  if (value && !value.ok) throw new DomainError('VALIDATION', 'Check the value', 400, { fieldErrors: { valueText: value.reason } });
  const valuePaise = value && value.ok ? value.paise : null;
  for (const f of files) if (f.body.length > MAX_FILE_BYTES) throw new DomainError('VALIDATION', `${f.name} is larger than 200 MB`, 400);

  const dups = await findDuplicates({ ...input, valuePaise });
  if (dups.exact.length) {
    throw new DomainError('DUPLICATE', 'This tender is already stored', 409, { existingId: dups.exact[0]!.id, title: dups.exact[0]!.title });
  }
  if (dups.similar.length && !input.force) {
    throw new DomainError('POSSIBLE_DUPLICATE', 'Similar tenders already exist. Check them, or save anyway.', 409, { similar: dups.similar.map((d) => ({ id: d.id, title: d.title, tenderNumber: d.tender_number })) });
  }

  const number = input.tenderNumber?.trim() || `MANUAL/${new Date().getFullYear()}/${Date.now().toString(36).toUpperCase()}`;
  const stored: { key: string; hash: string; name: string; kind: string; size: number }[] = [];
  for (const f of files) {
    const hash = sha256(f.body);
    const kind = sniffFileType(f.body);
    const key = `uploads/${hash}${UPLOAD_EXT[kind] ?? ''}`;
    await svc().files.put(key, f.body);
    stored.push({ key, hash, name: f.name.replace(/[^\w.\- ]+/g, '_').slice(0, 120), kind, size: f.body.length });
  }

  return tx(async (c) => {
    const t = (await one<TenderRow>(
      c,
      `insert into tenders (tender_number, tender_number_norm, title, buyer, buyer_norm, state, value_paise, value_text, closing_at, closing_time_stated,
         portal_status, portal_url, added_by, pipeline_stage, flags)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'open',$11,$12,'listed',$13) returning *`,
      [number, normalizeTenderNumber(number), input.title.trim(), input.buyer.trim(), normalizeBuyer(input.buyer), input.state ?? null, valuePaise, input.valueText ?? null,
        input.closingAt, input.closingTimeStated, input.portalUrl ?? null, actor.id, JSON.stringify({ manualSource: input.sourceLabel, note: input.note ?? null })],
    ))!;
    await c.query(`insert into tender_sightings (tender_id, source_id, source_ref, url, last_listing) values ($1,'manual',$2,$3,$4)`, [t.id, `${t.id}`, input.portalUrl ?? null, JSON.stringify({ addedBy: actor.name, source: input.sourceLabel })]);
    await c.query(`insert into tender_versions (tender_id, version, changes, reason, actor_id) values ($1,1,$2,'added_by_hand',$3)`, [t.id, JSON.stringify([{ field: 'first_seen', old: null, new: `manual:${input.sourceLabel}` }]), actor.id]);
    await upsertSimpleFact(c, t.id, {
      field: 'closing_at', value: { at: input.closingAt.toISOString(), timeStated: input.closingTimeStated }, display: formatIST(input.closingAt, input.closingTimeStated),
      quote: `Entered by ${actor.name} from ${input.sourceLabel}`, method: 'person', rank: 2, userId: actor.id, reason: 'Added by hand',
    });
    if (valuePaise !== null) {
      await upsertSimpleFact(c, t.id, { field: 'estimated_value', value: valuePaise, display: input.valueText!, quote: `Entered by ${actor.name}`, method: 'person', rank: 4, userId: actor.id, reason: 'Added by hand' });
    }
    for (const s of stored) {
      const doc = await one<{ id: string }>(
        c,
        `insert into documents (tender_id, kind, file_name, hash, size_bytes, mime, storage_key, read_status, uploaded_by)
         values ($1,'upload',$2,$3,$4,$5,$6,$7,$8) on conflict (tender_id, hash) do nothing returning id`,
        [t.id, s.name, s.hash, s.size, s.kind, s.key, readableUpload(s.kind, s.name) ? 'pending' : 'needs_manual', actor.id],
      );
      if (doc && !readableUpload(s.kind, s.name)) await openReview(c, t.id, 'unreadable_document', { documentId: doc.id, reason: unreadableReason(s.kind) });
    }
    await follow(c, t.id, actor.id, 'added');
    await audit(c, { userId: actor.id, action: 'tender.add', recordType: 'tender', recordId: t.id, after: { title: t.title, source: input.sourceLabel, files: stored.length } });
    // Same matching as portal listings: title rules and the listing check first (PRD §10 "Add tender").
    if ((await applyTitleChecks(c, t, await currentRules(c))) === 'rejected') return t;
    // Uploaded files take the place of portal downloads; they are then read like any other.
    await c.query(`update tenders set pipeline_stage = 'documents' where id = $1`, [t.id]);
    const pending = await q<{ id: string }>(c, `select id from documents where tender_id = $1 and read_status = 'pending'`, [t.id]);
    for (const d of pending) await enqueue(c, JOBS.read, { documentId: d.id }, { singletonKey: `read:${d.id}` });
    if (!pending.length) await enqueue(c, JOBS.assess, { tenderId: t.id }, { singletonKey: `assess:${t.id}` });
    return t;
  });
}

const UPLOAD_EXT: Record<string, string> = { pdf: '.pdf', zip: '.zip', png: '.png', jpeg: '.jpg' };

/** PDF (scans via OCR), Word, Excel and ZIP (all sniffed as zip), images, and plain text or CSV. */
function readableUpload(kind: string, name: string) {
  return kind in UPLOAD_EXT || (kind === 'unknown' && /\.(txt|csv)$/i.test(name));
}

function unreadableReason(kind: string) {
  return kind === 'office_legacy'
    ? 'Old Word or Excel format (.doc or .xls). Save it as PDF, .docx or .xlsx and upload again'
    : `This file type (${kind}) cannot be read. Upload a PDF, Word, Excel, ZIP or image file`;
}

/** EC-26 / EC-29: a person uploads a readable copy of a document that could not be read or downloaded. */
export async function uploadDocument(actor: Actor, tenderId: string, file: UploadedFile, replacesId: string | null) {
  if (file.body.length > MAX_FILE_BYTES) throw new DomainError('VALIDATION', 'Files must be 200 MB or smaller', 400);
  const hash = sha256(file.body);
  const kind = sniffFileType(file.body);
  if (!readableUpload(kind, file.name)) throw new DomainError('UNSUPPORTED', unreadableReason(kind), 422);
  const key = `uploads/${hash}${UPLOAD_EXT[kind] ?? ''}`;
  await svc().files.put(key, file.body);
  return tx(async (c) => {
    const t = await one(c, 'select id from tenders where id = $1', [tenderId]);
    if (!t) throw new DomainError('NOT_FOUND', 'Tender not found', 404);
    const doc = await one<{ id: string }>(
      c,
      `insert into documents (tender_id, kind, file_name, hash, size_bytes, mime, storage_key, read_status, uploaded_by)
       values ($1,'upload',$2,$3,$4,$5,$6,'pending',$7) on conflict (tender_id, hash) do nothing returning id`,
      [tenderId, file.name.replace(/[^\w.\- ]+/g, '_').slice(0, 120), hash, file.body.length, kind, key, actor.id],
    );
    if (!doc) throw new DomainError('DUPLICATE_FILE', 'This exact file is already attached to the tender', 409);
    if (replacesId) await c.query(`update documents set error = coalesce(error,'') || ' Replaced by an upload.' where id = $1 and tender_id = $2`, [replacesId, tenderId]);
    await c.query(`update review_items set state = 'resolved', resolution = 'readable copy uploaded', resolved_by = $2, resolved_at = now() where tender_id = $1 and kind = 'unreadable_document' and state = 'open'`, [tenderId, actor.id]);
    await enqueue(c, JOBS.read, { documentId: doc.id }, { singletonKey: `read:${doc.id}` });
    await audit(c, { userId: actor.id, action: 'document.upload', recordType: 'tender', recordId: tenderId, after: { documentId: doc.id, name: file.name } });
    return { documentId: doc.id };
  });
}

export type ReviewAction = 'relevant' | 'not_relevant' | 'join' | 'keep_separate' | 'dismiss';

/** Resolves a review-queue item from the keyboard: relevant, not relevant, join, keep separate. */
export async function resolveReviewItem(actor: Actor, itemId: string, action: ReviewAction, opts: { workType?: string; reason?: string }) {
  const item = await one<{ id: string; tender_id: string; kind: string; state: string; detail: Record<string, unknown> }>(db(), 'select * from review_items where id = $1', [itemId]);
  if (!item) throw new DomainError('NOT_FOUND', 'Review item not found', 404);
  if (item.state !== 'open') throw new DomainError('ALREADY_RESOLVED', 'Someone already handled this item', 409);

  if (action === 'not_relevant') {
    await recordFeedback(actor, item.tender_id, false, opts.reason ?? 'Not software work (review queue)', opts.workType ?? null, 'review_queue');
    const wt = opts.workType ?? 'other_services';
    await tx(async (c) => {
      await upsertSimpleFact(c, item.tender_id, { field: 'work_type', value: wt, display: wt, method: 'person', rank: 0, userId: actor.id, reason: opts.reason ?? 'Not software work (review queue)', quote: `Marked not relevant by ${actor.name}`, certainty: 'certain' });
      await c.query(`update tenders set pipeline_stage = 'assessed' where id = $1 and pipeline_stage in ('review','documents','listed')`, [item.tender_id]);
    });
    const t = await one<{ team_status: string }>(db(), 'select team_status from tenders where id = $1', [item.tender_id]);
    if (t && ['new', 'reviewing'].includes(t.team_status)) {
      await changeTeamStatus(actor, { tenderId: item.tender_id, to: 'skipped', reason: 'not_relevant', channel: 'dashboard' }).catch(() => undefined);
    }
  } else if (action === 'relevant') {
    await recordFeedback(actor, item.tender_id, true, opts.reason ?? null, opts.workType ?? null, 'review_queue');
    if (item.kind === 'unsure_work_type') {
      const wt = opts.workType ?? 'custom_build';
      await tx(async (c) => {
        await upsertSimpleFact(c, item.tender_id, { field: 'work_type', value: wt, display: wt, method: 'person', rank: 0, userId: actor.id, reason: opts.reason ?? 'Confirmed in the review queue', quote: `Confirmed by ${actor.name}`, certainty: 'certain' });
        await c.query(`update tenders set pipeline_stage = 'assessed' where id = $1`, [item.tender_id]);
      });
    }
  } else if (action === 'join') {
    const otherId = String(item.detail.otherId ?? '');
    if (!otherId) throw new DomainError('NOT_A_DUPLICATE', 'This item is not a possible duplicate', 422);
    await joinTenders(actor, otherId, item.tender_id);
    // joinTenders resolves this item along with the merged tender's other open items.
    await audit(db(), { userId: actor.id, action: 'review.resolve', recordType: 'review_item', recordId: itemId, after: { action, ...opts } });
    return;
  }

  await tx(async (c) => {
    const done = await one(c, `update review_items set state = 'resolved', resolution = $2, resolved_by = $3, resolved_at = now() where id = $1 and state = 'open' returning id`, [itemId, action, actor.id]);
    if (!done) throw new DomainError('ALREADY_RESOLVED', 'Someone already handled this item', 409);
    await audit(c, { userId: actor.id, action: 'review.resolve', recordType: 'review_item', recordId: itemId, after: { action, ...opts } });
    await enqueue(c, JOBS.assess, { tenderId: item.tender_id }, { singletonKey: `assess:${item.tender_id}` });
  });
}

/**
 * A reviewer joins two tenders. Sightings move to the kept tender; the merged one is kept for history
 * and can be split again. Its pending reminders stop and its followers move across.
 */
export async function joinTenders(actor: Actor, keepId: string, mergeId: string) {
  if (keepId === mergeId) throw new DomainError('SAME', 'Pick two different tenders', 422);
  return tx(async (c) => {
    // Lock in a fixed order so two reviewers joining the same pair cannot deadlock.
    for (const id of [keepId, mergeId].sort()) await getTender(c, id, true);
    const keep = await getTender(c, keepId);
    const merge = await getTender(c, mergeId);
    if (!keep || !merge) throw new DomainError('NOT_FOUND', 'Tender not found', 404);
    if (keep.flags?.mergedInto) throw new DomainError('ALREADY_JOINED', 'The tender to keep was itself joined into another. Open that one instead.', 422);
    if (merge.flags?.mergedInto) throw new DomainError('ALREADY_JOINED', 'That tender is already joined to another', 422);
    const moved = await q<{ id: number }>(c, 'update tender_sightings set tender_id = $1 where tender_id = $2 returning id', [keepId, mergeId]);
    await c.query(`update tenders set flags = flags || $2::jsonb, pipeline_stage = 'rejected', alert_level = 'dashboard', version = version + 1 where id = $1`, [mergeId, JSON.stringify({ mergedInto: keepId, mergedSightings: moved.map((m) => m.id), stageBeforeMerge: merge.pipeline_stage })]);
    await c.query(`insert into tender_versions (tender_id, version, changes, reason, actor_id) values ($1,$2,$3,'merge',$4)`, [mergeId, merge.version + 1, JSON.stringify([{ field: 'merged_into', old: null, new: `${keep.tender_number}` }]), actor.id]);
    await c.query('update tenders set version = version + 1 where id = $1', [keepId]);
    await c.query(`insert into tender_versions (tender_id, version, changes, reason, actor_id) values ($1,$2,$3,'merge',$4)`, [keepId, keep.version + 1, JSON.stringify([{ field: 'joined', old: null, new: `${merge.tender_number}` }]), actor.id]);
    await c.query(`update reminders set state = 'cancelled', handled_at = now(), note = 'joined into another tender' where tender_id = $1 and state = 'pending'`, [mergeId]);
    await c.query(`insert into tender_followers (tender_id, user_id, reason) select $1, user_id, 'joined' from tender_followers where tender_id = $2 on conflict do nothing`, [keepId, mergeId]);
    await c.query(`update review_items set state = 'resolved', resolution = 'joined', resolved_by = $2, resolved_at = now() where tender_id = $1 and state = 'open'`, [mergeId, actor.id]);
    await c.query(
      `update review_items set state = 'resolved', resolution = 'joined', resolved_by = $3, resolved_at = now()
        where tender_id = $1 and state = 'open' and kind = 'possible_duplicate' and detail ->> 'otherId' = $2`,
      [keepId, mergeId, actor.id],
    );
    await audit(c, { userId: actor.id, action: 'tender.join', recordType: 'tender', recordId: keepId, after: { merged: mergeId, sightings: moved.length } });
  });
}

/** Splitting restores the original sightings, facts and history, and its reminders. */
export async function splitTender(actor: Actor, mergedId: string) {
  return tx(async (c) => {
    const t = await getTender(c, mergedId, true);
    if (!t?.flags?.mergedInto) throw new DomainError('NOT_MERGED', 'This tender was not joined to another', 422);
    const flags = t.flags as { mergedInto: string; mergedSightings?: number[]; stageBeforeMerge?: string };
    await c.query('update tender_sightings set tender_id = $1 where id = any($2)', [mergedId, flags.mergedSightings ?? []]);
    await c.query(
      `update tenders set flags = flags - 'mergedInto' - 'mergedSightings' - 'stageBeforeMerge', pipeline_stage = $2, version = version + 1 where id = $1`,
      [mergedId, flags.stageBeforeMerge ?? 'assessed'],
    );
    await c.query(`insert into tender_versions (tender_id, version, changes, reason, actor_id) values ($1,$2,$3,'split',$4)`, [mergedId, t.version + 1, JSON.stringify([{ field: 'merged_into', old: flags.mergedInto, new: null }]), actor.id]);
    // Facts and history never moved, so they are already back. Reminders follow the restored status.
    const restored = (await getTender(c, mergedId))!;
    await replanReminders(c, restored);
    await audit(c, { userId: actor.id, action: 'tender.split', recordType: 'tender', recordId: mergedId, after: { from: flags.mergedInto } });
    await enqueue(c, JOBS.assess, { tenderId: mergedId }, { singletonKey: `assess:${mergedId}` });
  });
}

// ---------- rules preview ----------

interface StoredScoreInput {
  workType: ScorableWorkType; skills: SkillsMatch; skillTerms: string[]; valuePaise: number | null;
  eligibility: EligibilityResult['overall']; closingAt: string | null; location: LocationMatch; isLimited: boolean;
}

/**
 * Before saving a rule change, show its effect on the last 200 tenders: which would move up, down or out (PRD §10).
 * Re-scores from the inputs each assessment stored, so the preview is exact for the points and thresholds.
 */
export async function previewRules(candidate: RulesConfig) {
  const profile = await currentProfile();
  const now = new Date();
  const rows = await q<{ id: string; title: string; total: number | null; alert_level: string; classification: { scoreInput?: StoredScoreInput | null }; portal_status: string }>(
    db(),
    `select t.id, t.title, a.total, a.alert_level, a.classification, t.portal_status
       from tenders t join assessments a on a.id = t.latest_assessment_id
      where a.work_type_status = 'score' order by t.first_seen_at desc limit 200`,
  );
  const level = { instant: 3, closing_soon: 3, digest: 2, dashboard: 1 } as Record<string, number>;
  const out = rows.flatMap((r) => {
    const si = r.classification.scoreInput;
    if (!si) return [];
    const closingAt = si.closingAt ? new Date(si.closingAt) : null;
    const s = scoreTender({ workType: si.workType, skills: si.skills, skillTerms: si.skillTerms, valuePaise: si.valuePaise, preferredValue: profile.data.preferredValue, eligibility: si.eligibility, closingAt, now, location: si.location }, candidate);
    const a = decideAlertLevel({ isSoftware: true, total: s.total, pointsBeforeTimeLeft: s.pointsBeforeTimeLeft, eligibility: si.eligibility, closingAt, now, isLimitedTender: si.isLimited, portalStatus: r.portal_status }, candidate);
    return [{ id: r.id, title: r.title, oldTotal: r.total, newTotal: s.total, oldLevel: r.alert_level, newLevel: a.level, move: (level[a.level] ?? 0) - (level[r.alert_level] ?? 0) }];
  });
  return {
    compared: out.length,
    up: out.filter((x) => x.move > 0),
    down: out.filter((x) => x.move < 0 && x.newLevel !== 'dashboard'),
    out: out.filter((x) => x.move < 0 && x.newLevel === 'dashboard'),
    scoreChanged: out.filter((x) => x.oldTotal !== x.newTotal).length,
  };
}

export async function saveRules(actor: Actor, candidate: RulesConfig, note: string) {
  if (!note.trim()) throw new DomainError('VALIDATION', 'Describe the change', 400, { fieldErrors: { note: 'Required' } });
  return tx(async (c) => {
    const cur = await currentRules(c);
    const version = cur.version + 1;
    await c.query('insert into rules_versions (version, data, created_by, note) values ($1,$2,$3,$4)', [version, JSON.stringify({ ...candidate, version }), actor.id, note]);
    await audit(c, { userId: actor.id, action: 'rules.save', recordType: 'rules', recordId: String(version), before: { version: cur.version }, after: { version, note } });
    return { version };
  });
}
