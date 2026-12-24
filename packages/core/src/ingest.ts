import { db, one, q, tx, withAdvisoryLock, type Queryable } from '@tf/db';
import { DAY, formatINR, formatIST, normalizeBuyer, normalizeTenderNumber, sameValue } from '@tf/domain';
import { isPossibleGap, PortalBlockedError, RateLimitedError, type ListedTender, type PageRequest, type RawPage, type TenderSource } from '@tf/connectors';
import { applyTenderChanges, type TenderRow } from './changes';
import { currentRules, enqueue, getSettings, JOBS, svc } from './infra';
import { notifyAdmins } from './notify';

export type CheckType = 'fast' | 'keyword' | 'nightly' | 'catchup' | 'manual';

interface SourceRow {
  id: string;
  name: string;
  status: 'active' | 'paused' | 'disabled';
  paused_reason: string | null;
  consecutive_failures: number;
  last_success_at: Date | null;
  last_portal_total: number | null;
  check_intervals: Record<string, number>;
}

interface RunTotals { pages: number; rows: number; new: number; changed: number; rejected: number; portalTotal: number | null; warnings: string[]; newTenderIds: string[]; refs: string[]; }

class RunFailure extends Error {
  constructor(message: string, readonly pause: boolean = false) {
    super(message);
  }
}

/**
 * One run of one check against one source (PRD §5 "Steps for one run").
 * Takes a lock so runs never overlap; a skipped run is still recorded.
 */
export async function runSourceCheck(sourceId: string, checkType: CheckType, opts: { keywordBatch?: string[] } = {}) {
  const pool = db();
  // One lock per source and check type, so the same run never overlaps itself. Keyword batches are
  // separate pieces of work (different search terms), so each batch has its own key; requests to the
  // portal are still one at a time, because the HTTP client serialises them per host.
  const lockKey = `source:${sourceId}:${checkType}${opts.keywordBatch ? ':' + opts.keywordBatch.join('|') : ''}`;
  const lock = await withAdvisoryLock(lockKey, async () => {
    const source = await one<SourceRow>(pool, 'select * from sources where id = $1', [sourceId]);
    if (!source) throw new Error(`Unknown source ${sourceId}`);
    if (source.status !== 'active' && checkType !== 'manual') {
      await pool.query(`insert into source_runs (source_id, check_type, status, ended_at, error) values ($1,$2,'skipped',now(),$3)`, [sourceId, checkType, `Source ${source.status}${source.paused_reason ? `: ${source.paused_reason}` : ''}`]);
      return { status: 'skipped' as const };
    }
    const connector = svc().sources[sourceId];
    if (!connector) throw new Error(`No connector for ${sourceId}`);
    // EC-09: the server (or the worker) was off. A fast check that finds the last success too old
    // becomes a full catch-up: every open bid and keyword is reread and older finds arrive quietly.
    const downtimeMinutes = (await getSettings()).health.catchupAfterMinutes;
    if (checkType === 'fast' && source.last_success_at && Date.now() - source.last_success_at.getTime() > downtimeMinutes * 60_000) checkType = 'catchup';
    const run = (await one<{ id: number; started_at: Date }>(pool, `insert into source_runs (source_id, check_type, status) values ($1,$2,'running') returning id, started_at`, [sourceId, checkType]))!;
    const totals: RunTotals = { pages: 0, rows: 0, new: 0, changed: 0, rejected: 0, portalTotal: null, warnings: [], newTenderIds: [], refs: [] };
    const started = Date.now();
    // First run ever, or a catch-up after downtime: import quietly and send one summary (EC-09, EC-10).
    const quiet = !source.last_success_at || checkType === 'catchup';
    try {
      const settings = await getSettings();
      const requests = await planRequests(connector, checkType, opts.keywordBatch);
      for (const plan of requests) {
        let req: PageRequest | null = plan;
        let unchangedPagesInRow = 0;
        while (req) {
          if (totals.pages >= settings.health.maxPagesPerRun * (checkType === 'fast' || checkType === 'manual' ? 1 : 4)) {
            totals.warnings.push(`Page cap of ${settings.health.maxPagesPerRun} reached; catch-up run started`);
            await enqueue(null, JOBS.sourceCheck, { sourceId, checkType: 'catchup' }, { singletonKey: `catchup:${sourceId}` });
            break;
          }
          const page = await fetchAndStore(connector, sourceId, run.id, req);
          totals.pages++;
          if (totals.pages === 1) {
            const drift = await checkClock(sourceId, page, settings.health.maxClockDriftSeconds);
            if (drift) totals.warnings.push(drift);
          }
          const health = connector.checkHealth(page);
          if (!health.ok) throw new RunFailure(health.message, health.problem === 'captcha' || health.problem === 'login');
          const parsed = connector.parsePage(page, req);
          if (plan.page === req.page && parsed.portalTotal !== null && !plan.keyword) totals.portalTotal = parsed.portalTotal;
          totals.rows += parsed.tenders.length + parsed.rejectedRows.length;
          totals.rejected += parsed.rejectedRows.length;
          let pageAllUnchanged = parsed.tenders.length > 0;
          totals.refs.push(...(parsed.feedRefs ?? parsed.tenders.map((t) => t.sourceRef)));
          for (const listed of parsed.tenders) {
            const r = await saveListing(sourceId, listed, { quiet, runStartedAt: run.started_at });
            if (r.outcome === 'new') {
              totals.new++;
              totals.newTenderIds.push(r.tenderId);
            }
            if (r.outcome === 'changed') totals.changed++;
            if (r.outcome !== 'unchanged') pageAllUnchanged = false;
          }
          // Stop rule: two full pages in a row where every bid is stored and unchanged. Never stop at the
          // first known bid: future start dates and reverse auctions disturb the order.
          unchangedPagesInRow = pageAllUnchanged ? unchangedPagesInRow + 1 : 0;
          if ((checkType === 'fast' || checkType === 'manual') && unchangedPagesInRow >= 2) break;
          req = parsed.nextPage;
        }
      }
      // Silent breakage: a normal-looking page with nothing usable is a failure, not "no tenders today".
      if (totals.rows === 0 && checkType !== 'keyword') throw new RunFailure('Zero rows on a source that normally has rows (EC-06)');
      if (totals.rows > 0 && (totals.rejected / totals.rows) * 100 > settings.health.maxRejectedPercent) {
        throw new RunFailure(`${totals.rejected} of ${totals.rows} rows failed validation (more than ${settings.health.maxRejectedPercent}%)`);
      }
      if (totals.portalTotal !== null && source.last_portal_total && checkType !== 'keyword') {
        const change = (Math.abs(totals.portalTotal - source.last_portal_total) / source.last_portal_total) * 100;
        if (change > settings.health.maxTotalChangePercent) throw new RunFailure(`Portal total changed by ${change.toFixed(0)}% (from ${source.last_portal_total} to ${totals.portalTotal})`);
      }
      // A feed shows only the latest rows. Two checks with nothing in common means rows may have been
      // published and pushed off in between: record a possible gap (PRD §4). The gap count decides whether
      // a licensed feed is worth buying, so it is recorded openly and never hidden.
      let possibleGap = false;
      if (connector.listing === 'feed') {
        const prev = await one<{ row_refs: string[] | null; started_at: Date }>(pool, `select row_refs, started_at from source_runs where source_id = $1 and status = 'succeeded' and row_refs is not null and id <> $2 order by started_at desc limit 1`, [sourceId, run.id]);
        possibleGap = isPossibleGap(prev?.row_refs, totals.refs);
        if (possibleGap) totals.warnings.push(`Possible gap: no rows in common with the previous check at ${formatIST(prev!.started_at)}. Tenders published in between may have been pushed off the home page.`);
      }
      // Move the "last successful run" marker only if the whole run succeeded.
      await tx(async (c) => {
        await c.query('update source_runs set row_refs = $2, possible_gap = $3 where id = $1', [run.id, connector.listing === 'feed' ? totals.refs : null, possibleGap]);
        await c.query(
          `update source_runs set status = 'succeeded', ended_at = now(), pages = $2, rows = $3, new_count = $4, changed_count = $5, rejected_count = $6, duration_ms = $7, portal_total = $8, warnings = $9 where id = $1`,
          [run.id, totals.pages, totals.rows, totals.new, totals.changed, totals.rejected, Date.now() - started, totals.portalTotal, JSON.stringify(totals.warnings)],
        );
        await c.query(
          `update sources set last_success_at = now(), consecutive_failures = 0, last_error = null,
             last_portal_total = coalesce($2, last_portal_total), last_new_tender_at = case when $3 > 0 then now() else last_new_tender_at end,
             status = case when status = 'paused' and paused_reason like 'Auto:%' then 'active' else status end,
             paused_reason = case when status = 'paused' and paused_reason like 'Auto:%' then null else paused_reason end
           where id = $1`,
          [sourceId, checkType === 'keyword' ? null : totals.portalTotal, totals.new],
        );
      });
      if (quiet && totals.new > 0) await sendImportSummary(sourceId, totals.newTenderIds, checkType, run.id);
      // Rows leaving a feed is normal, so only full lists check for tenders that disappeared (EC-08).
      if (checkType === 'nightly' && connector.listing === 'paged') await checkDisappeared(sourceId, run.started_at);
      return { status: 'succeeded' as const, ...totals };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const pause = (e instanceof RunFailure && e.pause) || e instanceof PortalBlockedError;
      await recordFailure(source, run.id, totals, started, message, pause, e instanceof RateLimitedError ? e.retryAfterMs : null);
      return { status: 'failed' as const, error: message };
    }
  });
  if (!lock.ran) {
    // The previous run is still going: skip this one and log it.
    await pool.query(`insert into source_runs (source_id, check_type, status, ended_at, error) values ($1,$2,'skipped',now(),'Previous run still in progress')`, [sourceId, checkType]);
    return { status: 'skipped' as const };
  }
  return lock.value;
}

/** Each connector plans its own pages; search terms come from the current rules version, never from code. */
async function planRequests(connector: TenderSource, checkType: CheckType, keywordBatch?: string[]): Promise<PageRequest[]> {
  const terms = checkType === 'fast' || checkType === 'manual' ? [] : keywordBatch ?? Object.values((await currentRules()).terms.software).flat();
  return connector.planRequests(checkType, terms);
}

/**
 * EC-24: the server clock decides reminders and "Missed". Compare it with the portal's Date header and
 * alert the admin (once a day) if they differ by more than the limit. The run itself still succeeds.
 */
export async function checkClock(sourceId: string, page: RawPage, maxSeconds: number): Promise<string | null> {
  if (!page.serverDate) return null;
  const driftSeconds = Math.round((page.fetchedAt.getTime() - page.serverDate.getTime()) / 1000);
  await db().query(
    `insert into settings (key, value) values ('clock', jsonb_build_object('sourceId', $1::text, 'driftSeconds', $2::int, 'checkedAt', now()))
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [sourceId, driftSeconds],
  );
  if (Math.abs(driftSeconds) <= maxSeconds) return null;
  const msg = `Server clock differs from ${sourceId} by ${Math.abs(driftSeconds)} seconds (${driftSeconds > 0 ? 'ahead' : 'behind'}). Reminders and closing times depend on it: check time sync on the server.`;
  await tx((t) => notifyAdmins(t, { tenderId: null, type: 'clock_drift', version: 0, slot: `clock:${new Date().toISOString().slice(0, 10)}`, text: `*Clock drift*\n${msg}` }));
  return msg;
}

async function fetchAndStore(connector: TenderSource, sourceId: string, runId: number, req: PageRequest): Promise<RawPage> {
  const page = await connector.fetchPage(req);
  const key = `raw/${sourceId}/${new Date().toISOString().slice(0, 10)}/${runId}-${req.keyword ? encodeURIComponent(req.keyword).slice(0, 40) : 'list'}-p${req.page}.html`;
  await svc().files.put(key, page.body);
  await db().query('insert into raw_pages (source_id, run_id, url, status_code, content_hash, storage_key, bytes) values ($1,$2,$3,$4,$5,$6,$7)', [sourceId, runId, page.url, page.status, page.hash, key, page.body.length]);
  return page;
}

async function recordFailure(source: SourceRow, runId: number, totals: RunTotals, started: number, message: string, pause: boolean, retryAfterMs: number | null) {
  const settings = await getSettings();
  await tx(async (c) => {
    await c.query(`update source_runs set status = 'failed', ended_at = now(), pages = $2, rows = $3, new_count = $4, changed_count = $5, rejected_count = $6, duration_ms = $7, error = $8 where id = $1`, [runId, totals.pages, totals.rows, totals.new, totals.changed, totals.rejected, Date.now() - started, message]);
    const s = (await one<{ consecutive_failures: number }>(c, `update sources set consecutive_failures = consecutive_failures + 1, last_failure_at = now(), last_error = $2 where id = $1 returning consecutive_failures`, [source.id, message]))!;
    // Captcha, login or 403: do not retry. Pause the connector and alert the admin (never bypass).
    const autoPause = !pause && s.consecutive_failures >= settings.health.consecutiveFailuresToPause;
    if (pause || autoPause) {
      const reason = pause ? `Blocked: ${message}` : `Auto: ${s.consecutive_failures} failed runs in a row; testing every 15 minutes`;
      await c.query(`update sources set status = 'paused', paused_reason = $2 where id = $1`, [source.id, reason]);
    }
    if (retryAfterMs) await c.query(`update sources set next_run_at = now() + ($2 || ' milliseconds')::interval where id = $1`, [source.id, retryAfterMs]);
    // At most one source-failure message per source per hour.
    await notifyAdmins(c, {
      tenderId: null, type: 'source_failure', version: 0, slot: new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000),
      text: `*Source failing: ${source.name}*\n${message}\n${pause ? 'The source is paused. Resuming needs a written reason.' : `Failed runs in a row: ${s.consecutive_failures}`}\n${svc().webUrl}/sources`,
      urgent: true,
    });
  });
}

/** Insert or update one listing in a single transaction, with its follow-up work queued in the same transaction. */
export async function saveListing(sourceId: string, l: ListedTender, opts: { quiet: boolean; runStartedAt: Date }): Promise<{ outcome: 'new' | 'changed' | 'unchanged'; tenderId: string }> {
  return tx(async (c) => {
    const now = new Date();
    const listing = {
      title: l.fullTitle ?? l.title, listedTitle: l.title, buyer: l.buyer, closingAt: l.closingAt.toISOString(), startAt: l.startAt?.toISOString() ?? null,
      department: l.department, state: l.state, docs: [l.documentUrl, ...l.changeNoticeUrls].filter(Boolean),
    };
    const docUrls = [...(l.documentUrl ? [{ url: l.documentUrl, kind: 'bid' }] : []), ...l.changeNoticeUrls.map((url) => ({ url, kind: 'corrigendum' }))];
    const sighting = await one<{ id: number; tender_id: string; last_listing: typeof listing | null }>(c, 'select id, tender_id, last_listing from tender_sightings where source_id = $1 and source_ref = $2 for update', [sourceId, l.sourceRef]);
    const portalStatus = l.startAt && l.startAt.getTime() > now.getTime() ? 'upcoming' : 'open';

    if (sighting) {
      // Rule 1: same source and same source ID is the same tender.
      await c.query('update tender_sightings set last_seen_at = now(), last_listing = $2, doc_urls = $3 where id = $1', [sighting.id, JSON.stringify(listing), JSON.stringify(docUrls)]);
      if (JSON.stringify(sighting.last_listing) === JSON.stringify(listing)) return { outcome: 'unchanged', tenderId: sighting.tender_id };
      const t = (await one<TenderRow>(c, 'select * from tenders where id = $1', [sighting.tender_id]))!;
      const newNotices = l.changeNoticeUrls.filter((u) => !(sighting.last_listing?.docs ?? []).includes(u));
      const { changed } = await applyTenderChanges(c, t.id, {
        closing_at: l.closingAt, closing_time_stated: l.closingTimeStated, start_at: l.startAt,
        portal_status: t.portal_status === 'upcoming' || t.portal_status === 'unknown' ? portalStatus : t.portal_status,
      }, newNotices.length ? 'corrigendum' : 'listing_update');
      if (changed.some((x) => x.field === 'closing_at')) await saveListingFact(c, t.id, l);
      if (newNotices.length) await enqueue(c, JOBS.download, { tenderId: t.id }, { singletonKey: `download:${t.id}` });
      return { outcome: changed.length || newNotices.length ? 'changed' : 'unchanged', tenderId: t.id };
    }

    const numberNorm = normalizeTenderNumber(l.tenderNumber);
    const buyerNorm = normalizeBuyer(l.buyer);
    // Rule 2: same official number and same buyer on another source joins automatically. Never on number alone (EC-13).
    const existing = await one<{ id: string }>(c, `select t.id from tenders t where t.tender_number_norm = $1 and t.buyer_norm = $2 and not exists (select 1 from tender_sightings s where s.tender_id = t.id and s.source_id = $3) limit 1`, [numberNorm, buyerNorm, sourceId]);
    if (existing) {
      await c.query('insert into tender_sightings (tender_id, source_id, source_ref, url, last_listing, doc_urls) values ($1,$2,$3,$4,$5,$6)', [existing.id, sourceId, l.sourceRef, l.url, JSON.stringify(listing), JSON.stringify(docUrls)]);
      return { outcome: 'changed', tenderId: existing.id };
    }

    // EC-04 / EC-05: a reverse auction is a price round, linked to its original bid, never a new opportunity.
    const parent = l.parentNumber ? await one<{ id: string; team_status: string }>(c, 'select id, team_status from tenders where tender_number_norm = $1 and buyer_norm = $2', [normalizeTenderNumber(l.parentNumber), buyerNorm]) : null;
    const isLimited = /limited tender|invited sellers/i.test(`${l.title} ${l.fullTitle ?? ''}`);
    // Catch-up and first import: one summary, and instant alerts only for those closing within N days (EC-09, EC-10).
    const instantDays = (await getSettings(c)).alerts.catchupInstantDays;
    const quiet = opts.quiet && !(l.closingAt.getTime() - now.getTime() < instantDays * DAY);
    const t = (await one<{ id: string }>(
      c,
      `insert into tenders (tender_number, tender_number_norm, title, buyer, buyer_norm, department, state, bid_type, start_at, published_at, closing_at, closing_time_stated,
         portal_status, is_reverse_auction, is_limited, parent_tender_id, relation, portal_url, quiet_import, flags, pipeline_stage)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) returning id`,
      [
        l.tenderNumber, numberNorm, listing.title, l.buyer, buyerNorm, l.department, l.state, l.bidType, l.startAt, l.closingAt, l.closingTimeStated,
        portalStatus, l.isReverseAuction, isLimited, parent?.id ?? null, l.isReverseAuction ? 'reverse_auction' : null, l.url, quiet,
        // foundInImport: published before the system was looking (first import or catch-up). Discovery and
        // alert delays are measured only on tenders found by normal checks.
        JSON.stringify({ listedTitle: l.title, ministry: l.ministry, office: l.office, quantity: l.quantity, ...(opts.quiet ? { foundInImport: true } : {}), ...(l.isReverseAuction && !parent ? { missedOriginal: true } : {}) }),
        l.isReverseAuction ? 'assessed' : 'listed',
      ],
    ))!;
    await c.query('insert into tender_sightings (tender_id, source_id, source_ref, url, last_listing, doc_urls) values ($1,$2,$3,$4,$5,$6)', [t.id, sourceId, l.sourceRef, l.url, JSON.stringify(listing), JSON.stringify(docUrls)]);
    await c.query(`insert into tender_versions (tender_id, version, changes, reason) values ($1, 1, $2, 'first_seen')`, [t.id, JSON.stringify([{ field: 'first_seen', old: null, new: `${sourceId}:${l.sourceRef}` }])]);
    await saveListingFact(c, t.id, l);
    if (l.listedValue) await saveListedValue(c, t.id, sourceId, l);
    if (l.isReverseAuction) {
      await c.query(`update tenders set alert_level = 'dashboard', work_type = (select work_type from tenders where id = $2) where id = $1`, [t.id, parent?.id ?? null]);
      // Notify only if the team submitted the original bid.
      if (parent && ['submitted', 'won', 'lost'].includes(parent.team_status)) {
        await notifyAdmins(c, { tenderId: t.id, type: 'reverse_auction', version: 1, text: `*Reverse auction started*\nPrice round for a bid you submitted: ${l.parentNumber}\nRA no.: ${l.tenderNumber}\n${svc().webUrl}/tenders/${t.id}`, urgent: true });
      }
    } else {
      await enqueue(c, JOBS.classify, { tenderId: t.id }, { singletonKey: `classify:${t.id}` });
    }
    return { outcome: 'new', tenderId: t.id };
  });
}

/** The portal page is the second source in "which source wins" for closing and opening dates. */
async function saveListingFact(c: Queryable, tenderId: string, l: ListedTender) {
  await upsertSimpleFact(c, tenderId, {
    field: 'closing_at', value: { at: l.closingAt.toISOString(), timeStated: l.closingTimeStated }, display: formatIST(l.closingAt, l.closingTimeStated),
    rawText: l.closingAt.toISOString(), quote: `End Date: ${formatIST(l.closingAt, l.closingTimeStated)} (portal listing)`, method: 'listing', rank: 2,
  });
}

/**
 * A value shown in the portal list (Gujarat nProcure) is evidence with the lowest rank: the tender document,
 * buyer terms and change notices all outrank it, and none of them is replaced by it.
 */
async function saveListedValue(c: Queryable, tenderId: string, sourceId: string, l: ListedTender) {
  const v = l.listedValue!;
  const cur = await one<{ source_rank: number }>(c, `select source_rank from facts where tender_id = $1 and field = 'estimated_value' and superseded_by is null`, [tenderId]);
  if (cur && cur.source_rank <= 5) return;
  await upsertSimpleFact(c, tenderId, {
    field: 'estimated_value', value: v.paise, display: formatINR(v.paise), rawText: v.text,
    quote: `Estimated Contract Value (Rs.): ${v.text} (${sourceId} portal listing)`, method: 'listing', rank: 5, confidence: 0.9,
  });
  await c.query('update tenders set value_paise = $2 where id = $1 and value_paise is null', [tenderId, v.paise]);
}

/** Saves a fact from the listing or a person, superseding the current one for that field. */
export async function upsertSimpleFact(
  c: Queryable,
  tenderId: string,
  f: { field: string; value: unknown; display: string; rawText?: string | null; quote?: string | null; page?: number | null; documentId?: string | null; method: string; rank: number; confidence?: number; certainty?: string; userId?: string | null; reason?: string | null },
) {
  const cur = await one<{ id: string; value: unknown }>(c, 'select id, value from facts where tender_id = $1 and field = $2 and superseded_by is null', [tenderId, f.field]);
  if (cur && sameValue(cur.value, f.value) && f.method !== 'person') return cur.id;
  const id = (await one<{ id: string }>(c, 'select gen_random_uuid() as id'))!.id;
  await c.query(
    `insert into facts (id, tender_id, document_id, field, value, display, raw_text, page, quote, confidence, method, certainty, source_rank, superseded_by, corrected_by, correction_reason)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$1,$14,$15)`,
    [id, tenderId, f.documentId ?? null, f.field, JSON.stringify(f.value), f.display, f.rawText ?? null, f.page ?? null, f.quote ?? null, f.confidence ?? 0.99, f.method, f.certainty ?? 'certain', f.rank, f.userId ?? null, f.reason ?? null],
  );
  if (cur) await c.query('update facts set superseded_by = $2 where id = $1', [cur.id, id]);
  await c.query('update facts set superseded_by = null where id = $1', [id]);
  return id;
}

async function sendImportSummary(sourceId: string, tenderIds: string[], checkType: CheckType, runId: string | number) {
  await tx(async (c) => {
    const days = (await getSettings(c)).alerts.catchupInstantDays;
    const name = (await one<{ name: string }>(c, 'select name from sources where id = $1', [sourceId]))?.name ?? sourceId;
    await notifyAdmins(c, {
      tenderId: null, type: 'import_summary', version: 0, slot: `${sourceId}:run:${runId}`,
      text: `*${checkType === 'catchup' ? 'Catch-up' : 'First import'} finished*\n${tenderIds.length} open tenders were imported quietly from ${name}. Software matches appear in the dashboard and the next digest; only tenders closing within ${days} days alert individually.\n${svc().webUrl}/tenders`,
    });
  });
}

/** EC-08: a tender that disappears before closing is checked on its own page, never assumed cancelled. */
async function checkDisappeared(sourceId: string, runStartedAt: Date) {
  const missing = await q<{ tender_id: string; source_ref: string; url: string | null }>(
    db(),
    `select s.tender_id, s.source_ref, s.url from tender_sightings s join tenders t on t.id = s.tender_id
      where s.source_id = $1 and s.last_seen_at < $2 and t.closing_at > now() and t.portal_status in ('open','upcoming') limit 50`,
    [sourceId, runStartedAt],
  );
  const connector = svc().sources[sourceId]!;
  for (const m of missing) {
    let status: string = 'unknown';
    try {
      const detail = connector.parseDetail(await connector.fetchDetail({ sourceRef: m.source_ref, url: null }));
      status = detail.portalStatus;
    } catch {
      status = 'unknown';
    }
    await tx((c) => applyTenderChanges(c, m.tender_id, { portal_status: status }, 'disappeared_from_listing'));
  }
}
