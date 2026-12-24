import { db, one, q, tx, withAdvisoryLock, type Queryable } from '@tf/db';
import {
  checkEligibility, checkExtractedValues, classifyTitle, hasIndicScript, decideAlertLevel, decideWorkType, duplicateVerdict, formatIST, isScorable,
  matchSkills, sameValue, scoreTender, WORK_TYPE_LABEL, type EligibilityResult, type LocationMatch, type RulesConfig, type TenderRequirements,
  type WorkType, type WorkTypeJudgement,
} from '@tf/domain';
import { extractInSandbox, freeFormSections, inputHash, type AiReader, type AiResult, readChangeNotice, readGemFields, sha256, sniffFileType, verifyAnswerEvidence, type FactCandidate } from '@tf/documents';
import { composeTenderAlert } from '@tf/messaging';
import { applyTenderChanges, getTender, replanReminders, scheduleNoDecision, type TenderRow } from './changes';
import { aiSpentTodayPaise, currentProfile, currentRules, enqueue, getSettings, JOBS, svc, tenderUrl } from './infra';
import { env } from '@tf/config';
import { upsertSimpleFact } from './ingest';
import { activeUsers, queueMessage } from './notify';

// ---------- step: classify ----------

/** tender.classify: title rules, then the quick listing check. Every listing not clearly rejected gets its documents read. */
export async function classifyTender(tenderId: string) {
  const rules = await currentRules();
  await tx(async (c) => {
    // Lock the tender row first, then check the stage: two overlapping runs (a retry, the seed and the
    // worker) queue up here and the second finds the step already done. Safe to run twice, even at once.
    const t = await getTender(c, tenderId, true);
    if (!t || t.pipeline_stage !== 'listed') return;
    if ((await applyTitleChecks(c, t, rules)) === 'rejected') return;
    await c.query(`update tenders set pipeline_stage = 'documents' where id = $1`, [tenderId]);
    await enqueue(c, JOBS.download, { tenderId }, { singletonKey: `download:${tenderId}` });
    // Wait up to 5 minutes for document reading, then alert with listing details if it is still running.
    const s = await getSettings(c);
    await enqueue(c, JOBS.alertDeadline, { tenderId }, { startAfter: new Date(Date.now() + s.alerts.alertWaitMinutes * 60_000), singletonKey: `deadline:${tenderId}` });
  });
}

/**
 * Stage 1, steps 1 and 2: title rules, then the quick listing check. Shared by portal listings and
 * tenders added by hand, so both go through the same matching.
 */
export async function applyTitleChecks(c: Queryable, t: TenderRow, rules: RulesConfig): Promise<'rejected' | 'continue'> {
  // EC-12: keep the original, store an English rendering beside it, and match on both.
  let titleEn = t.title_en;
  if (!titleEn && hasIndicScript(t.title)) {
    const tr = await callAiWithBudget(c, 'translate', { tenderId: t.id, documentId: null }, t.title, (reader) => reader.translate(t.title));
    if (tr) {
      titleEn = tr.text;
      await c.query('update tenders set title_en = $2 where id = $1', [t.id, titleEn]);
      await upsertSimpleFact(c, t.id, {
        field: 'title_translation', value: tr, method: svc().ai.provider === 'deterministic' ? 'code' : 'ai', rank: 2, confidence: tr.complete ? 0.9 : 0.6,
        display: tr.complete ? titleEn : `${titleEn} (partial: ${tr.untranslated.length} word(s) not in the glossary)`,
      });
    }
  }
  const matchText = titleEn ? `${t.title} ${titleEn}` : t.title;
  const title = classifyTitle(matchText, rules);
  await upsertSimpleFact(c, t.id, { field: 'title_rule', value: title, display: title.rule, method: 'code', rank: 2 });
  if (title.outcome === 'reject') {
    await saveRejection(c, t, { status: 'reject', judgement: { workType: title.workType!, confidence: 0.95, reason: `Title rule ${title.rule}`, method: 'title_rule' }, why: 'Clear non-software terms in the title and no software-work terms' }, rules);
    return 'rejected';
  }
  if (!title.generic) {
    const listing = await svc().fallbackAi.classifyListing({ title: matchText, buyer: t.buyer }, rules);
    if (listing.ok) await upsertSimpleFact(c, t.id, { field: 'listing_work_type', value: listing.value, display: WORK_TYPE_LABEL[listing.value.workType], method: 'listing', rank: 2, confidence: listing.value.confidence });
  }
  return 'continue';
}

async function saveRejection(c: Queryable, t: TenderRow, decision: ReturnType<typeof decideWorkType>, rules: RulesConfig) {
  const profile = await currentProfile(c);
  const a = (await one<{ id: string }>(
    c,
    `insert into assessments (tender_id, tender_version, profile_version, rules_version, work_type, work_type_confidence, work_type_status, classification, alert_level, reasons)
     values ($1,$2,$3,$4,$5,$6,'reject',$7,'dashboard',$8) returning id`,
    [t.id, t.version, profile.version, rules.version, decision.judgement.workType, decision.judgement.confidence, JSON.stringify(decision), JSON.stringify([decision.why, decision.judgement.reason])],
  ))!;
  await c.query(`update tenders set pipeline_stage = 'rejected', work_type = $2, work_type_confidence = $3, latest_assessment_id = $4, alert_level = 'dashboard', score = null where id = $1`, [t.id, decision.judgement.workType, decision.judgement.confidence, a.id]);
  await c.query(`update review_items set state = 'resolved', resolution = 'rejected by rules', resolved_at = now() where tender_id = $1 and state = 'open' and kind = 'unsure_work_type'`, [t.id]);
}

// ---------- step: download ----------

/** Files the readers can open: PDF (with OCR for scans), Word, Excel, ZIP and scanned images. */
const READABLE = new Set(['pdf', 'zip', 'png', 'jpeg']);
const EXT: Record<string, string> = { pdf: '.pdf', zip: '.zip', png: '.png', jpeg: '.jpg' };

/** document.download: the bid document and every change notice from approved addresses only. */
export async function downloadDocuments(tenderId: string) {
  const c = db();
  const sightings = await q<{ source_id: string; doc_urls: { url: string; kind: string }[] }>(c, 'select source_id, doc_urls from tender_sightings where tender_id = $1', [tenderId]);
  let added = 0;
  for (const s of sightings) {
    for (const d of s.doc_urls) if (await fetchDocument(c, tenderId, s.source_id, d.url, d.kind, null)) added++;
  }
  if (!added) await enqueue(null, JOBS.assess, { tenderId }, { singletonKey: `assess:${tenderId}` });
}

/**
 * Downloads one file, stores it and queues reading. Returns true when a new readable file was queued.
 * The connector's client only fetches approved hosts and blocks private addresses on every redirect.
 */
async function fetchDocument(c: Queryable, tenderId: string, sourceId: string, url: string, kind: string, parentId: string | null): Promise<boolean> {
  const connector = svc().sources[sourceId];
  if (!connector) return false;
  const known = await one(c, `select 1 from documents where tender_id = $1 and url = $2 and read_status <> 'failed'`, [tenderId, url]);
  if (known) return false;
  try {
    const page = await connector.fetchDocument(url);
    const type = sniffFileType(page.body);
    const hash = sha256(page.body);
    const readable = READABLE.has(type);
    const key = `documents/${tenderId}/${hash}${EXT[type] ?? '.bin'}`;
    await svc().files.put(key, page.body);
    const last = decodeURIComponent(new URL(page.url).pathname.split('/').filter(Boolean).pop() ?? 'document');
    const fileName = /\.\w{2,4}$/.test(last) ? last : `${decodeURIComponent(new URL(page.url).pathname.split('/').filter(Boolean).join('-'))}${EXT[type] ?? ''}`;
    // Unique on tender + hash: the same document under a new name is not read again (EC-30).
    const row = await one<{ id: string }>(
      c,
      `insert into documents (tender_id, kind, file_name, url, hash, size_bytes, mime, storage_key, read_status, parent_document_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict (tender_id, hash) do nothing returning id`,
      [tenderId, kind, fileName, url, hash, page.body.length, type, key, readable ? 'pending' : 'needs_manual', parentId],
    );
    if (row && readable) {
      await enqueue(null, JOBS.read, { documentId: row.id }, { singletonKey: `read:${row.id}` });
      return true;
    }
    if (row) await openReview(c, tenderId, 'unreadable_document', { documentId: row.id, reason: `Unsupported file type: ${type}` });
  } catch (e) {
    // EC-29: link expired or blocked. Show "Document needs manual download" with an upload button.
    await c.query(
      `insert into documents (tender_id, kind, file_name, url, read_status, error, parent_document_id) values ($1,$2,$3,$4,'needs_manual',$5,$6)`,
      [tenderId, kind, url.split('/').pop() ?? 'document', url, `Document needs manual download: ${e instanceof Error ? e.message : String(e)}`, parentId],
    );
    await openReview(c, tenderId, 'unreadable_document', { url, reason: 'Download failed' });
  }
  return false;
}

/** Links written in a bid document's text (GeM lists ATC and scope attachments this way). */
function linksIn(pages: { text: string }[]): string[] {
  const urls = new Set<string>();
  for (const p of pages) for (const m of p.text.replace(/\s*\n\s*/g, ' ').matchAll(/https?:\/\/[^\s<>"')]+/g)) urls.add(m[0].replace(/[.,;:]+$/, ''));
  return [...urls];
}

export async function openReview(c: Queryable, tenderId: string, kind: string, detail: object) {
  await c.query(`insert into review_items (tender_id, kind, detail) values ($1,$2,$3) on conflict (tender_id, kind) where state = 'open' do update set detail = excluded.detail`, [tenderId, kind, JSON.stringify(detail)]);
}

// ---------- step: read ----------

/** "Which source wins" (PRD §8): change notice 1, portal page 2, buyer terms 3, main document 4, provider 5. */
function rankFor(f: FactCandidate, docKind: string): number {
  if (docKind === 'corrigendum' || f.method === 'change_notice') return 1;
  // Files the buyer attached (linked from the bid document's terms) are "buyer-specific terms attached
  // to the tender" and outrank the main bid document.
  if (docKind === 'attachment' || (f.method === 'ai' && /buyer added/i.test(f.rawText))) return 3;
  return 4;
}

const MUST_BE_EVIDENCED = new Set(['closing_at', 'estimated_value', 'emd', 'turnover_requirement']);

/** document.read: text page by page, standard fields with code, free-form sections with the AI reader, evidence verified. */
export async function readDocument(documentId: string) {
  // One reader per document at a time. A second run (retry, seed and worker together) skips; if a
  // reader dies, PostgreSQL drops its lock with the connection, so the retry is never blocked.
  await withAdvisoryLock(`document.read:${documentId}`, () => readDocumentLocked(documentId));
}

async function readDocumentLocked(documentId: string) {
  const c = db();
  const doc = await one<{ id: string; tender_id: string; kind: string; storage_key: string; read_status: string; hash: string; file_name: string; parent_document_id: string | null }>(c, 'select * from documents where id = $1', [documentId]);
  if (!doc || doc.read_status === 'read') return;
  await c.query(`update documents set read_status = 'reading' where id = $1`, [documentId]);
  const bytes = await svc().files.get(doc.storage_key);
  // PRD §12: documents open in a separate process with no network, 2 GB memory and a 5-minute limit.
  const ex = await extractInSandbox(new Uint8Array(bytes), doc.file_name, { ocr: env().OCR_ENABLED });
  if (!ex.ok) {
    // EC-26: mark it, continue with the other files, and ask a person for a readable copy.
    await c.query(`update documents set read_status = 'needs_manual', error = $2 where id = $1`, [documentId, ex.message]);
    await openReview(c, doc.tender_id, 'unreadable_document', { documentId, reason: ex.message });
    await enqueue(null, JOBS.assess, { tenderId: doc.tender_id }, { singletonKey: `assess:${doc.tender_id}` });
    return;
  }
  await tx(async (t) => {
    for (const p of ex.pages) {
      await t.query(
        `insert into document_pages (document_id, page, text, method, label, confidence) values ($1,$2,$3,$4,$5,$6)
         on conflict (document_id, page) do update set text = excluded.text, method = excluded.method, label = excluded.label, confidence = excluded.confidence`,
        [documentId, p.page, p.text, p.method, p.label ?? null, p.confidence ?? null],
      );
    }
    await t.query(`update documents set pages = $2, format = $3, notes = $4 where id = $1`, [documentId, ex.pageCount, ex.format ?? null, JSON.stringify(ex.notes ?? [])]);
  });
  // EC-27: follow links in the bid document one level deep. Attachments are not followed further.
  if (doc.kind === 'bid' && !doc.parent_document_id) {
    const sighting = await one<{ source_id: string }>(c, 'select source_id from tender_sightings where tender_id = $1 order by first_seen_at limit 1', [doc.tender_id]);
    if (sighting) for (const url of linksIn(ex.pages)) await fetchDocument(c, doc.tender_id, sighting.source_id, url, 'attachment', documentId);
  }
  const unreadPages = ex.pages.filter((p) => p.method === 'needs_ocr').length;
  const ocrPages = ex.pages.filter((p) => p.method === 'ocr');
  const ocrPageSet = new Set(ocrPages.map((p) => p.page));
  const rules = await currentRules();
  // EC-25: facts read from OCR text carry the page's OCR confidence. Key money and date fields read
  // this way are shown as "Needs checking": OCR can turn 8 into 3 and nobody should rely on that.
  const coded = (doc.kind === 'corrigendum' ? readChangeNotice(ex.pages) : readGemFields(ex.pages)).map((f) =>
    f.page !== null && ocrPageSet.has(f.page) ? { ...f, confidence: Math.min(f.confidence, ex.pages[f.page - 1]?.confidence ?? 0.7), flags: [...f.flags, 'ocr_read'] } : f,
  );
  let aiFacts: FactCandidate[] = [];
  let judgement: WorkTypeJudgement | null = null;
  let injection = false;
  if (doc.kind !== 'corrigendum') {
    const sections = freeFormSections(ex.pages);
    const answer = await readFreeFormWithBudget(doc.tender_id, documentId, sections, rules);
    if (answer) {
      aiFacts = verifyAnswerEvidence(answer.facts, (p) => ex.pages[p - 1]?.text);
      judgement = answer.workType;
      injection = answer.injectionSuspected;
      if (ocrPages.length) judgement = { ...judgement, confidence: Math.max(0, judgement.confidence - 0.15) }; // EC-25: lower confidence after OCR
    } else {
      await c.query(`update documents set error = 'Needs manual reading' where id = $1`, [documentId]);
      await openReview(c, doc.tender_id, 'unreadable_document', { documentId, reason: 'Needs manual reading (AI step failed or over budget)' });
    }
  }
  await tx(async (t) => {
    for (const f of [...coded, ...aiFacts]) await saveFact(t, doc.tender_id, documentId, f, rankFor(f, doc.kind));
    if (judgement) {
      const scopeQuote = aiFacts.find((f) => f.field === 'scope_summary');
      await upsertSimpleFact(t, doc.tender_id, { field: 'document_work_type', value: judgement, display: `${WORK_TYPE_LABEL[judgement.workType]} (${judgement.confidence.toFixed(2)})`, method: 'ai', rank: 4, page: scopeQuote?.page ?? null, quote: scopeQuote?.quote ?? null, documentId, confidence: judgement.confidence });
    }
    if (injection) await upsertSimpleFact(t, doc.tender_id, { field: 'injection_text', value: true, display: 'Document contains instructions aimed at automated readers; ignored', method: 'code', rank: 4, documentId });
    await t.query(`update documents set read_status = 'read', read_at = now(), error = $2 where id = $1`, [documentId, unreadPages ? `${unreadPages} scanned page(s) could not be read` : null]);
    // EC-25: a scan that left key fields unread goes to a person.
    if (ocrPages.length && doc.kind === 'bid') {
      const missing = ['closing_at', 'estimated_value', 'emd'].filter((k) => !coded.some((f) => f.field === k && f.value !== null));
      if (missing.length) await openReview(t, doc.tender_id, 'unreadable_document', { documentId, reason: `Scanned document: ${missing.join(', ')} not found by OCR` });
    }
    await syncTenderFromFacts(t, doc.tender_id, doc.kind === 'corrigendum' ? 'corrigendum' : 'document_read');
  });
  await enqueue(null, JOBS.assess, { tenderId: doc.tender_id }, { singletonKey: `assess:${doc.tender_id}` });
}

/**
 * Every AI call goes through here: the daily cap, the provider-down fallback, the answer cache and the
 * cost log (PRD §8, §12). At the cap, or when the provider fails, reading continues on the rule-based reader.
 */
async function callAiWithBudget<T>(
  // The caller's connection: a caller inside a transaction that holds the tender row must log on that
  // same transaction, or the log row's foreign key waits for the caller's own lock forever.
  c: Queryable,
  kind: 'free_form' | 'translate',
  ids: { tenderId: string; documentId: string | null },
  input: unknown,
  call: (reader: AiReader) => Promise<AiResult<T>>,
): Promise<T | null> {
  const s = await getSettings(c);
  const ai = svc().ai;
  const spent = await aiSpentTodayPaise(c);
  const useFallback = ai.provider === 'deterministic' || s.ai.paused || spent >= s.ai.dailyCapPaise;
  const reader = useFallback ? svc().fallbackAi : ai;
  const hash = inputHash({ kind, input, provider: reader.provider, model: reader.model, promptVersion: reader.promptVersion });
  const cached = await one<{ result: T }>(c, `select result from ai_calls where input_hash = $1 and prompt_version = $2 and ok and result is not null`, [hash, reader.promptVersion]);
  if (cached) return cached.result;
  const r = await call(reader);
  await c.query(
    `insert into ai_calls (tender_id, document_id, provider, model, prompt_version, input_hash, input_tokens, output_tokens, cost_paise, ok, error, result, kind)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) on conflict do nothing`,
    [ids.tenderId, ids.documentId, reader.provider, reader.model, reader.promptVersion, hash, r.usage.inputTokens, r.usage.outputTokens, r.usage.costPaise, r.ok, r.ok ? null : r.error, r.ok ? JSON.stringify(r.value) : null, kind],
  );
  if (!r.ok && reader !== svc().fallbackAi) {
    const fb = await call(svc().fallbackAi); // provider down: keep going on rules
    return fb.ok ? fb.value : null;
  }
  return r.ok ? r.value : null;
}

const readFreeFormWithBudget = (tenderId: string, documentId: string, sections: { heading: string; page: number; text: string }[], rules: RulesConfig) =>
  callAiWithBudget(db(), 'free_form', { tenderId, documentId }, sections, (reader) => reader.readFreeForm({ sections }, rules));

interface CurrentFact { id: string; field: string; value: unknown; method: string; source_rank: number; display: string; certainty: string; }

/**
 * Saves a candidate against the current value for its field. Lower rank wins; the loser is kept as
 * evidence. Equal rank and a different value is a Conflict. A person's correction is kept during later
 * reads; a new change notice that touches it asks them to confirm again.
 */
async function saveFact(c: Queryable, tenderId: string, documentId: string, f: FactCandidate, rank: number) {
  const cur = await one<CurrentFact>(c, 'select id, field, value, method, source_rank, display, certainty from facts where tender_id = $1 and field = $2 and superseded_by is null', [tenderId, f.field]);
  const certain = f.value !== null && (f.method === 'code' || f.method === 'change_notice' || (f.method === 'ai' && !f.flags.includes('evidence_not_found')));
  const flagged = f.flags.some((x) => x.startsWith('unparsed') || x === 'midnight_needs_confirmation') || (f.flags.includes('ocr_read') && MUST_BE_EVIDENCED.has(f.field));
  const certainty = !certain || flagged ? 'needs_checking' : MUST_BE_EVIDENCED.has(f.field) && !f.quote ? 'needs_checking' : 'certain';
  const insert = async (supersededBy: string | null, cert = certainty) => {
    const id = (await one<{ id: string }>(c, 'select gen_random_uuid() as id'))!.id;
    await c.query(
      `insert into facts (id, tender_id, document_id, field, value, display, raw_text, page, quote, confidence, method, certainty, source_rank, superseded_by, flags)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [id, tenderId, documentId, f.field, JSON.stringify(f.value), f.display, f.rawText, f.page, f.quote, f.confidence, f.method, cert, rank, supersededBy ?? id, JSON.stringify(f.flags)],
    );
    return id;
  };
  if (!cur) {
    const id = await insert(null);
    await c.query('update facts set superseded_by = null where id = $1', [id]);
    return;
  }
  const same = sameValue(cur.value, f.value);
  if (cur.method === 'person') {
    if (rank === 1 && !same) await c.query('update facts set needs_reconfirmation = true where id = $1', [cur.id]);
    await insert(cur.id);
    return;
  }
  if (same) return;
  if (rank < cur.source_rank || (rank === cur.source_rank && cur.value === null)) {
    const id = await insert(null);
    await c.query('update facts set superseded_by = $2 where id = $1', [cur.id, id]);
    await c.query('update facts set superseded_by = null where id = $1', [id]);
    return;
  }
  if (rank === cur.source_rank && f.value !== null && rank <= 4) {
    // Two official sources still disagree: show both and mark the field Conflict.
    await insert(cur.id, 'conflict');
    await c.query(`update facts set certainty = 'conflict' where id = $1`, [cur.id]);
    await openReview(c, tenderId, 'conflict', { field: f.field, values: [cur.display, f.display] });
    return;
  }
  await insert(cur.id); // lower priority source: kept as evidence only (EC-23)
}

type FactMap = Map<string, { value: unknown; display: string; certainty: string; method: string; page: number | null; quote: string | null; all: unknown[] }>;

async function currentFacts(c: Queryable, tenderId: string): Promise<FactMap> {
  const rows = await q<{ field: string; value: unknown; display: string; certainty: string; method: string; page: number | null; quote: string | null; superseded_by: string | null }>(
    c, 'select field, value, display, certainty, method, page, quote, superseded_by from facts where tender_id = $1 order by created_at', [tenderId],
  );
  const m: FactMap = new Map();
  for (const r of rows.filter((x) => x.superseded_by === null)) m.set(r.field, { ...r, all: [] });
  for (const r of rows) m.get(r.field)?.all.push(r.value);
  return m;
}

/** Copies the winning facts onto the tender row as one new version. Conflicting closing dates use the earlier one for reminders. */
async function syncTenderFromFacts(c: Queryable, tenderId: string, reason: string) {
  const f = await currentFacts(c, tenderId);
  const at = (k: string) => {
    const v = f.get(k)?.value as { at: string; timeStated: boolean } | null | undefined;
    return v?.at ? { at: new Date(v.at), timeStated: v.timeStated } : null;
  };
  const patch: Partial<TenderRow> & Record<string, unknown> = {};
  const closing = at('closing_at');
  if (closing) {
    const cf = f.get('closing_at')!;
    if (cf.certainty === 'conflict') {
      const dates = (cf.all as ({ at: string } | null)[]).filter(Boolean).map((v) => new Date(v!.at).getTime());
      patch.closing_at = new Date(Math.min(...dates));
      patch.closing_conflict = true;
    } else {
      patch.closing_at = closing.at;
      patch.closing_conflict = false;
    }
    patch.closing_time_stated = closing.timeStated;
  }
  const opening = at('opening_at');
  if (opening) patch.opening_at = opening.at;
  const prebid = at('prebid_at');
  if (prebid) patch.prebid_at = prebid.at;
  const value = f.get('estimated_value');
  if (value) patch.value_paise = value.value as number | null;
  const emd = f.get('emd');
  if (emd) patch.deposit_paise = emd.value as number | null;
  if (f.get('department')?.value) patch.department = f.get('department')!.value as string;
  if (f.get('limited_tender')?.value === true) patch.is_limited = true;
  await applyTenderChanges(c, tenderId, patch, reason);
}

// ---------- step: assess ----------

function requirementsFrom(f: FactMap): TenderRequirements {
  const v = <T>(k: string) => f.get(k)?.value as T | undefined;
  const emdAmount = f.has('emd') ? (v<number | null>('emd') ?? null) : undefined;
  const onsite = v<{ onsiteRequired: boolean; place: string | null }>('onsite');
  return {
    turnover: f.has('turnover_requirement') ? (v<{ minAvgPaise: number; years: number } | null>('turnover_requirement') ?? null) : undefined,
    experienceYears: f.has('experience_years') ? (v<number | null>('experience_years') ?? null) : undefined,
    mseRelaxation: v('mse_relaxation') ?? null,
    startupRelaxation: v('startup_relaxation') ?? null,
    certificates: v<string[]>('certificates') ?? null,
    similarProjects: v('similar_projects') ?? null,
    consortium: v<'allowed' | 'not_allowed'>('consortium') ?? 'not_stated',
    subcontracting: v<'allowed' | 'not_allowed'>('subcontracting') ?? 'not_stated',
    location: onsite ?? null,
    emd: emdAmount === undefined ? null : { amountPaise: emdAmount, mseExempt: (v<'yes' | 'no' | 'unknown'>('mse_emd_exempt') ?? 'unknown') },
    declarations: v<string[]>('declarations') ?? null,
  };
}

/**
 * tender.assess: work type, eligibility and score, each saved as a new assessment row with the rules
 * and profile versions it used (EC-43). Then decides the alert. `preliminary` uses listing facts only.
 */
export async function assessTender(tenderId: string, opts: { preliminary?: boolean } = {}) {
  return tx(async (c) => {
    const t = await getTender(c, tenderId, true);
    if (!t || t.pipeline_stage === 'rejected' || t.is_reverse_auction) return null;
    const pendingDocs = (await one<{ n: number }>(c, `select count(*)::int as n from documents where tender_id = $1 and read_status in ('pending','downloading','reading')`, [tenderId]))!.n;
    if (pendingDocs && !opts.preliminary) return null; // the last document to finish triggers the assessment
    const rules = await currentRules(c);
    const profile = await currentProfile(c);
    const facts = await currentFacts(c, tenderId);
    const now = new Date();
    const title = (facts.get('title_rule')?.value as ReturnType<typeof classifyTitle>) ?? classifyTitle(t.title_en ? `${t.title} ${t.title_en}` : t.title, rules);
    const person = facts.get('work_type')?.method === 'person' ? (facts.get('work_type')!.value as WorkType) : null;
    const decision = person
      ? { status: isScorable(person) ? ('score' as const) : ('reject' as const), judgement: { workType: person, confidence: 1, reason: 'Set by a reviewer', method: 'person' as const }, why: 'Reviewer decision' }
      : decideWorkType({ title, listing: (facts.get('listing_work_type')?.value as WorkTypeJudgement) ?? null, document: (facts.get('document_work_type')?.value as WorkTypeJudgement) ?? null }, rules);

    if (decision.status === 'reject') {
      await saveRejection(c, t, decision, rules);
      return { level: 'dashboard' as const };
    }

    const req = requirementsFrom(facts);
    const elig: EligibilityResult = checkEligibility(req, profile.data, t.closing_at, now);
    const scopeText = [t.title, facts.get('scope_summary')?.value, (facts.get('technologies')?.value as string[] | undefined)?.join(' ')].filter(Boolean).join(' ');
    const skills = matchSkills(scopeText, profile.data, rules.technologies);
    const onsite = req.location;
    const location: LocationMatch = !onsite ? 'not_stated' : !onsite.onsiteRequired
      ? 'remote_or_preferred'
      : [...profile.data.preferredStates, ...profile.data.onsiteStates].some((s) => (t.state ?? '').toLowerCase() === s.toLowerCase())
        ? 'remote_or_preferred'
        : 'onsite_elsewhere';
    const scorable = decision.status === 'score' && isScorable(decision.judgement.workType);
    const score = scorable
      ? scoreTender({ workType: decision.judgement.workType as never, skills: skills.match, skillTerms: skills.terms, valuePaise: t.value_paise, preferredValue: profile.data.preferredValue, eligibility: elig.overall, closingAt: t.closing_at, now, location }, rules)
      : null;
    const alert = decideAlertLevel(
      { isSoftware: scorable, total: score?.total ?? null, pointsBeforeTimeLeft: score?.pointsBeforeTimeLeft ?? null, eligibility: elig.overall, closingAt: t.closing_at, now, isLimitedTender: t.is_limited, portalStatus: t.portal_status },
      rules,
    );
    const valueFlags = checkExtractedValues({
      publishedAt: t.published_at, closingAt: t.closing_at, openingAt: t.opening_at, valuePaise: t.value_paise, depositPaise: t.deposit_paise,
      guaranteePercent: (facts.get('epbg_percent')?.value as number) ?? null, contractMonths: (facts.get('contract_period')?.value as number) ?? null,
    }, rules);
    const unknowns: string[] = [];
    if (t.value_paise === null) unknowns.push('Value not stated');
    if (!t.closing_time_stated) unknowns.push('Closing time not stated');
    if ((t as unknown as { closing_conflict: boolean }).closing_conflict) unknowns.push('Closing date conflict; using the earlier date');
    if (location === 'not_stated') unknowns.push('On-site requirement not confirmed');
    if (t.deposit_paise === null) unknowns.push('Deposit not stated');
    for (const m of elig.missingProfile) unknowns.push(`Company profile missing: ${m}`);
    for (const ch of elig.checks.filter((x) => x.result === 'unknown')) unknowns.push(`${ch.label}: ${ch.requirement}`);
    if (opts.preliminary) unknowns.unshift('Documents still being read');
    for (const fl of valueFlags) unknowns.push(fl.message);
    if (decision.judgement.workType === 'mixed' && decision.judgement.nonSoftwareParts?.length) unknowns.push(`Non-software part: ${decision.judgement.nonSoftwareParts.slice(0, 4).join(', ')}`);

    const level = decision.status === 'review' ? 'dashboard' : alert.level;
    const a = (await one<{ id: string }>(
      c,
      `insert into assessments (tender_id, tender_version, profile_version, rules_version, work_type, work_type_confidence, work_type_status, classification, eligibility, score_parts, total, points_before_time_left, alert_level, reasons, unknowns)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning id`,
      [t.id, t.version, profile.version, rules.version, decision.judgement.workType, decision.judgement.confidence, decision.status, JSON.stringify({ ...decision, preliminary: !!opts.preliminary, scoreInput: scorable ? { workType: decision.judgement.workType, skills: skills.match, skillTerms: skills.terms, valuePaise: t.value_paise, eligibility: elig.overall, closingAt: t.closing_at, location, isLimited: t.is_limited } : null }),
        JSON.stringify(elig), JSON.stringify(score?.parts ?? null), score?.total ?? null, score?.pointsBeforeTimeLeft ?? null, level, JSON.stringify(decision.status === 'review' ? [decision.why] : [alert.reason, decision.why]), JSON.stringify(unknowns)],
    ))!;
    await c.query(
      `update tenders set latest_assessment_id = $2, score = $3, alert_level = $4, eligibility = $5, work_type = $6, work_type_confidence = $7,
         pipeline_stage = case when $8 then pipeline_stage else $9 end where id = $1`,
      [t.id, a.id, score?.total ?? null, level, elig.overall, decision.judgement.workType, decision.judgement.confidence, !!opts.preliminary, decision.status === 'review' ? 'review' : 'assessed'],
    );
    if (decision.status === 'review') {
      await openReview(c, t.id, 'unsure_work_type', { why: decision.why, guess: decision.judgement.workType, confidence: decision.judgement.confidence });
    } else {
      await c.query(`update review_items set state = 'resolved', resolution = 'classified', resolved_at = now() where tender_id = $1 and kind = 'unsure_work_type' and state = 'open'`, [t.id]);
      await suggestDuplicates(c, t);
    }
    if (!opts.preliminary) await buildChecklist(c, t.id, facts, profile.data);
    await dispatchAlert(c, t, { assessmentId: a.id, level, total: score?.total ?? null, elig, unknowns, preliminary: !!opts.preliminary, workType: decision.judgement.workType });
    return { level, total: score?.total ?? null };
  });
}

/** Rule 3: similar title, same buyer, closing within 3 days and value within 2% is suggested to a reviewer, never joined. */
async function suggestDuplicates(c: Queryable, t: TenderRow) {
  if (t.value_paise === null) return;
  const cands = await q<{ id: string; tender_number: string; buyer: string; title: string; closing_at: Date | null; value_paise: number | null; source_id: string }>(
    c,
    `select t.id, t.tender_number, t.buyer, t.title, t.closing_at, t.value_paise, (select source_id from tender_sightings where tender_id = t.id limit 1) as source_id
       from tenders t where t.id <> $1 and t.buyer_norm = $2 and similarity(t.title, $3) > 0.3 limit 10`,
    [t.id, (await one<{ buyer_norm: string }>(c, 'select buyer_norm from tenders where id = $1', [t.id]))!.buyer_norm, t.title],
  );
  for (const d of cands) {
    const verdict = duplicateVerdict(
      { tenderNumber: t.tender_number, buyer: t.buyer, title: t.title, closingAt: t.closing_at, valuePaise: t.value_paise, sourceId: 'x' },
      { tenderNumber: d.tender_number, buyer: d.buyer, title: d.title, closingAt: d.closing_at, valuePaise: d.value_paise, sourceId: d.source_id },
    );
    if (verdict === 'suggest') await openReview(c, t.id, 'possible_duplicate', { otherId: d.id, otherNumber: d.tender_number, otherTitle: d.title });
  }
}

/** Checklist from the tender's required documents, plus the company's standing documents with expiry. Never deletes people's work. */
export async function buildChecklist(c: Queryable, tenderId: string, facts: FactMap, profile: { standingDocuments: { title: string; expiresOn: string | null }[] }) {
  const required = facts.get('documents_required');
  const factRow = await one<{ id: string; page: number | null; document_id: string | null }>(c, `select id, page, document_id from facts where tender_id = $1 and field = 'documents_required' and superseded_by is null`, [tenderId]);
  const items = [
    ...((required?.value as string[] | undefined) ?? []).map((title) => ({ title, origin: 'tender', required: true })),
    ...profile.standingDocuments.map((d) => ({ title: d.title, origin: 'standing', required: true, expires: d.expiresOn })),
  ];
  const deposit = facts.get('emd')?.value as number | null | undefined;
  if (deposit && deposit > 0) items.push({ title: `EMD of ${facts.get('emd')!.display} (or MSE exemption proof)`, origin: 'tender', required: true });
  const existing = await q<{ id: string; title: string; origin: string; state: string }>(c, 'select id, title, origin, state from checklist_items where tender_id = $1', [tenderId]);
  let sort = existing.length;
  for (const it of items) {
    if (existing.some((e) => e.title.toLowerCase() === it.title.toLowerCase())) continue;
    await c.query(
      `insert into checklist_items (tender_id, title, origin, source_fact_id, source_page, source_document_id, required, expires_on, sort) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [tenderId, it.title, it.origin, it.origin === 'tender' ? factRow?.id ?? null : null, it.origin === 'tender' ? factRow?.page ?? null : null, it.origin === 'tender' ? factRow?.document_id ?? null : null, it.required, (it as { expires?: string | null }).expires ?? null, sort++],
    );
  }
  // A re-read may mark old items "No longer listed", but never deletes them.
  const wanted = new Set(items.map((i) => i.title.toLowerCase()));
  for (const e of existing.filter((x) => x.origin === 'tender' && x.state === 'todo' && !wanted.has(x.title.toLowerCase()))) {
    await c.query(`update checklist_items set state = 'no_longer_listed', updated_at = now() where id = $1`, [e.id]);
  }
}

// ---------- alerts ----------

interface AlertCtx { assessmentId: string; level: string; total: number | null; elig: EligibilityResult; unknowns: string[]; preliminary: boolean; workType: string; }

/**
 * Sends the instant alert, or one follow-up when the final reading changes eligibility, crosses an
 * alert level or finds a new closing date (PRD §9 "When to send").
 */
async function dispatchAlert(c: Queryable, t: TenderRow, a: AlertCtx) {
  const prior = await one<{ body: { meta: { level: string; eligibility: string; closingAt: string | null; preliminary: boolean } } }>(
    c, `select body from messages where tender_id = $1 and type = 'new_tender' order by created_at asc limit 1`, [t.id],
  );
  const instant = a.level === 'instant' || a.level === 'closing_soon';
  if (t.quiet_import && !prior) return; // EC-09 / EC-10: covered by the import summary and digests
  const fresh = (await getTender(c, t.id))!;
  const view = {
    tenderId: t.id, score: a.total, title: fresh.title, buyer: fresh.buyer, office: (fresh.flags.office as string | undefined)?.split(',')[0] ?? null,
    valuePaise: fresh.value_paise, valueTaxNote: null, depositPaise: fresh.deposit_paise, closingAt: fresh.closing_at, closingTimeStated: fresh.closing_time_stated,
    eligibilityLabel: a.elig.label, eligibilityNote: a.elig.checks.find((x) => x.result === 'pass_relaxation')?.note ?? a.elig.checks.find((x) => x.result === 'fail')?.label ?? null,
    checks: a.unknowns.filter((u) => u !== 'Documents still being read'), tenderNumber: fresh.tender_number, workType: a.workType as WorkType, dashboardUrl: tenderUrl(t.id),
    documentsPending: a.preliminary, label: a.level === 'closing_soon' ? ('Closing soon' as const) : null,
  };
  const meta = { level: a.level, eligibility: a.elig.overall, closingAt: fresh.closing_at?.toISOString() ?? null, preliminary: a.preliminary, assessmentId: a.assessmentId };
  const recipients = (await activeUsers(c)).filter((u) => u.alert_prefs.instant !== false);

  if (!prior) {
    if (!instant) return;
    // EC-49: after the top N in an hour, the rest go into one summary. Closing within 48 hours is always individual.
    const s = await currentRules(c);
    const lastHour = (await one<{ n: number }>(c, `select count(distinct tender_id)::int as n from messages where type = 'new_tender' and created_at > now() - interval '1 hour'`))!.n;
    const urgent = !!fresh.closing_at && fresh.closing_at.getTime() - Date.now() < s.thresholds.closingSoonHours * 3_600_000;
    if (lastHour >= s.thresholds.maxIndividualAlertsPerHour && !urgent) {
      for (const u of recipients) await queueMessage(c, { recipient: u, tenderId: t.id, type: 'summary_item', text: `${fresh.title} · ${a.total}/100`, version: 0, meta });
      await c.query(`update messages set state = 'held' where tender_id = $1 and type = 'summary_item' and state = 'queued'`, [t.id]);
      return;
    }
    const msg = composeTenderAlert(view);
    for (const u of recipients) await queueMessage(c, { recipient: u, tenderId: t.id, type: 'new_tender', text: msg.text, buttons: msg.buttons, version: 0, closingAt: fresh.closing_at, urgent: a.level === 'closing_soon', meta });
    await scheduleNoDecision(c, fresh, new Date());
    return;
  }
  if (!prior.body.meta.preliminary || a.preliminary) return;
  const crossed = (prior.body.meta.level === 'instant' || prior.body.meta.level === 'closing_soon') !== instant;
  const changed = prior.body.meta.eligibility !== a.elig.overall || crossed || prior.body.meta.closingAt !== meta.closingAt;
  if (!changed) return;
  const msg = composeTenderAlert({ ...view, label: null });
  const text = `*Update after reading the documents*\n${msg.text.split('\n').slice(1).join('\n')}${!instant ? '\n_Now below the instant alert level._' : ''}`;
  for (const u of recipients) await queueMessage(c, { recipient: u, tenderId: t.id, type: 'alert_update', text, buttons: msg.buttons, version: 0, closingAt: fresh.closing_at, meta });
}

/** alert.deadline: documents still being read after 5 minutes → alert from the listing with "Documents still being read". */
export async function alertDeadline(tenderId: string) {
  const t = await getTender(db(), tenderId);
  if (!t || t.pipeline_stage !== 'documents') return;
  await assessTender(tenderId, { preliminary: true });
}

export { replanReminders, formatIST };
