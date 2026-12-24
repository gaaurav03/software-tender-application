import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Res, UploadedFile, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { z } from 'zod';
import {
  addManualTender, assignTender, changeTeamStatus, correctFact, DomainError, findDuplicates, follow, JOBS, enqueue, recordFeedback,
  resolveReviewItem, sendManualReminder, splitTender, svc, uploadDocument, joinTenders,
} from '@tf/core';
import { audit, db, one, q, tx } from '@tf/db';
import {
  csvCell, formatINR, formatIST, parseIndianAmount, parseIndianDateTime, SKIP_REASONS, TEAM_STATUSES, TEAM_STATUS_LABEL, WORK_TYPES,
  WORK_TYPE_LABEL, type TeamStatus, type WorkType,
} from '@tf/domain';
import { CurrentUser, fileToken, MinRole, parse, readFileToken, Public, type SessionUser } from './http';
import { exportRows, homeSummary, listTenders, ListQuery, tenderDetail } from './queries';

interface Upload { originalname: string; buffer: Buffer; size: number; }
const UPLOAD_LIMITS = { limits: { fileSize: 200 * 1024 * 1024, files: 10 } };

@Controller()
export class TendersController {
  @Get('home')
  home(@CurrentUser() user: SessionUser) {
    return homeSummary(user);
  }

  @Get('tenders')
  list(@Query() query: unknown, @CurrentUser() user: SessionUser) {
    return listTenders(parse(ListQuery, query), user);
  }

  /** CSV of the filtered list. Cells starting with = + - @ are escaped against formula injection. */
  @Get('tenders/export.csv')
  async export(@Query() query: unknown, @CurrentUser() user: SessionUser, @Res() res: Response) {
    const rows = await exportRows(parse(ListQuery, { ...(query as object), limit: 100 }), user);
    const head = ['Tender number', 'Title', 'Buyer', 'State', 'Score', 'Work type', 'Value', 'Deposit', 'Closing (IST)', 'Eligibility', 'Team status', 'Assignee', 'Sources'];
    const lines = rows.map((r) => [
      r.tender_number, r.title, r.buyer, r.state, r.score, r.work_type ? WORK_TYPE_LABEL[r.work_type as WorkType] : '',
      r.value_paise === null ? 'Not stated' : formatINR(r.value_paise as number), r.deposit_paise === null ? 'Not stated' : formatINR(r.deposit_paise as number),
      r.closing_at ? formatIST(r.closing_at as Date, r.closing_time_stated as boolean) : 'Not stated', r.eligibility ?? '', TEAM_STATUS_LABEL[r.team_status as TeamStatus],
      r.assignee_name ?? '', r.sources ?? '',
    ].map((v) => csvCell(v === null || v === undefined ? '' : String(v))).join(','));
    await audit(db(), { userId: user.id, action: 'tenders.export', recordType: 'tender', recordId: null, after: { rows: rows.length } });
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="tenders-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send('\uFEFF' + [head.join(','), ...lines].join('\r\n'));
  }

  @Get('tenders/:id')
  async detail(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: SessionUser) {
    const d = await tenderDetail(id, user);
    if (!d) throw new DomainError('NOT_FOUND', 'Tender not found', 404);
    return d;
  }

  @Post('tenders/check-duplicates')
  async checkDuplicates(@Body() body: unknown) {
    const b = parse(z.object({ title: z.string().min(3), buyer: z.string().min(2), tenderNumber: z.string().optional().nullable() }), body);
    const d = await findDuplicates({ ...b, closingAt: null, valuePaise: null });
    return { exact: d.exact.map(pick), similar: d.similar.map(pick) };
  }

  /** Add by hand: a portal link or number plus details, or uploaded files. */
  @Post('tenders')
  @UseInterceptors(FilesInterceptor('files', 10, UPLOAD_LIMITS))
  async add(@Body() body: unknown, @UploadedFiles() files: Upload[] | undefined, @CurrentUser() user: SessionUser) {
    const b = parse(
      z.object({
        title: z.string().trim().min(5, 'Enter the tender title').max(500),
        buyer: z.string().trim().min(2, 'Enter the buyer').max(300),
        tenderNumber: z.string().trim().max(80).optional().transform((v) => v || null),
        closingAt: z.string().trim().min(1, 'Enter the closing date'),
        portalUrl: z.string().trim().url('Enter a full address starting with https://').optional().or(z.literal('')).transform((v) => v || null),
        valueText: z.string().trim().max(60).optional().transform((v) => v || null),
        state: z.string().trim().max(80).optional().transform((v) => v || null),
        sourceLabel: z.string().trim().min(2, 'Say where you found it').max(80),
        note: z.string().trim().max(2000).optional().transform((v) => v || null),
        force: z.preprocess((v) => v === 'true' || v === true, z.boolean()).default(false),
      }).superRefine((v, ctx) => {
        // Checked inside the schema so every field error comes back in one response.
        if (v.closingAt) {
          const d = parseIndianDateTime(v.closingAt);
          if (!d.ok) ctx.addIssue({ code: 'custom', path: ['closingAt'], message: 'Use day-month-year, for example 21-08-2026 11:00' });
          else if (d.at.getTime() < Date.now() - 60_000) ctx.addIssue({ code: 'custom', path: ['closingAt'], message: 'The closing date has passed' });
        }
        if (v.valueText) {
          const a = parseIndianAmount(v.valueText);
          if (!a.ok) ctx.addIssue({ code: 'custom', path: ['valueText'], message: `Could not read this amount (${a.reason}). Try "38 lakh" or "₹38,00,000".` });
        }
      }),
      body,
    );
    const closing = parseIndianDateTime(b.closingAt);
    if (!closing.ok) throw new DomainError('VALIDATION', 'Check the closing date', 400); // unreachable: checked above
    const t = await addManualTender(user, { ...b, closingAt: closing.at, closingTimeStated: closing.timeStated }, (files ?? []).map((f) => ({ name: f.originalname, body: f.buffer })));
    return { id: t.id };
  }

  /** Change team status. Needs expectedVersion: outdated → 409, not allowed → 422. */
  @Post('tenders/:id/status')
  @MinRole('reviewer')
  async status(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(
      z.object({
        to: z.enum(TEAM_STATUSES),
        expectedVersion: z.number().int().positive(),
        reason: z.string().trim().max(500).optional().nullable(),
        reasonCode: z.enum(SKIP_REASONS).optional().nullable(),
        submissionRef: z.string().trim().max(120).optional().nullable(),
        submittedAt: z.string().optional().nullable(),
      }),
      body,
    );
    let submittedAt: Date | null = null;
    if (b.submittedAt) {
      const d = parseIndianDateTime(b.submittedAt);
      if (!d.ok) throw new DomainError('VALIDATION', 'Check the submission time', 400, { fieldErrors: { submittedAt: 'Use day-month-year, for example 20-08-2026 16:30' } });
      submittedAt = d.at;
    }
    const reason = b.reasonCode ? (b.reason ? `${b.reasonCode}: ${b.reason}` : b.reasonCode) : b.reason;
    const t = await changeTeamStatus(user, { tenderId: id, to: b.to, expectedVersion: b.expectedVersion, reason, submissionRef: b.submissionRef, submittedAt, channel: 'dashboard' });
    if (b.to === 'skipped' && b.reasonCode === 'not_relevant') await recordFeedback(user, id, false, b.reason ?? 'Skipped as not relevant', null);
    return { version: t.version, teamStatus: t.team_status };
  }

  /** Select several to assign or skip. Bulk skip needs one shared reason. Each tender reports its own result. */
  @Post('tenders/bulk')
  @MinRole('reviewer')
  async bulk(@Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(
      z.object({
        ids: z.array(z.string().uuid()).min(1).max(100),
        action: z.enum(['assign', 'skip']),
        assigneeId: z.string().uuid().nullable().optional(),
        reasonCode: z.enum(SKIP_REASONS).optional(),
        reason: z.string().trim().max(500).optional(),
      }).refine((v) => v.action !== 'skip' || !!v.reasonCode, { message: 'Bulk skip needs one shared reason', path: ['reasonCode'] }),
      body,
    );
    const results: { id: string; ok: boolean; message?: string }[] = [];
    for (const id of b.ids) {
      try {
        if (b.action === 'assign') await assignTender(user, id, b.assigneeId ?? null);
        else await changeTeamStatus(user, { tenderId: id, to: 'skipped', reason: b.reason ? `${b.reasonCode}: ${b.reason}` : b.reasonCode!, channel: 'dashboard' });
        results.push({ id, ok: true });
      } catch (e) {
        results.push({ id, ok: false, message: e instanceof Error ? e.message : 'Failed' });
      }
    }
    return { results };
  }

  @Post('tenders/:id/assign')
  @MinRole('reviewer')
  async assign(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ assigneeId: z.string().uuid().nullable(), expectedVersion: z.number().int().positive().optional() }), body);
    const t = await assignTender(user, id, b.assigneeId, b.expectedVersion);
    return { version: t.version };
  }

  /** Correct a fact with a reason. Typed fields are parsed with the same tested code the reader uses. */
  @Patch('tenders/:id/facts/:field')
  @MinRole('reviewer')
  async correct(@Param('id', ParseUUIDPipe) id: string, @Param('field') field: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ input: z.string().trim().min(1, 'Enter the correct value').max(500), reason: z.string().trim().min(3, 'Give a reason for the correction').max(500) }), body);
    if (!/^[a-z_]{2,40}$/.test(field)) throw new DomainError('VALIDATION', 'Unknown field', 400);
    let value: unknown = b.input;
    let display = b.input;
    if (['closing_at', 'opening_at', 'prebid_at', 'published_at', 'query_deadline_at'].includes(field)) {
      const d = parseIndianDateTime(b.input);
      if (!d.ok) throw new DomainError('VALIDATION', 'Check the date', 400, { fieldErrors: { input: 'Use day-month-year, for example 21-08-2026 11:00' } });
      value = { at: d.at.toISOString(), timeStated: d.timeStated };
      display = formatIST(d.at, d.timeStated);
    } else if (['estimated_value', 'emd', 'tender_fee'].includes(field)) {
      const a = parseIndianAmount(b.input);
      if (!a.ok) throw new DomainError('VALIDATION', 'Check the amount', 400, { fieldErrors: { input: `Could not read this amount (${a.reason})` } });
      value = a.paise;
      display = a.paise === 0 ? 'Not required' : formatINR(a.paise);
    } else if (field === 'work_type') {
      const w = z.enum(WORK_TYPES).safeParse(b.input);
      if (!w.success) throw new DomainError('VALIDATION', 'Pick a work type', 400, { fieldErrors: { input: 'Pick a work type' } });
      value = w.data;
      display = WORK_TYPE_LABEL[w.data];
    }
    await correctFact(user, id, field, value, display, b.reason);
    return { ok: true };
  }

  @Post('tenders/:id/feedback')
  async feedback(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ relevant: z.boolean(), reason: z.string().trim().max(500).optional().nullable(), correctedWorkType: z.enum(WORK_TYPES).optional().nullable() }), body);
    await recordFeedback(user, id, b.relevant, b.reason ?? null, b.correctedWorkType ?? null);
    return { ok: true };
  }

  /** Manual "Send reminder": once every 2 hours per tender and per person. */
  @Post('tenders/:id/reminders')
  @MinRole('reviewer')
  async remind(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ recipientIds: z.array(z.string().uuid()).max(20).optional(), note: z.string().trim().max(300).optional() }), body);
    return sendManualReminder(user, id, b.recipientIds ?? null, b.note ?? null);
  }

  @Post('tenders/:id/comments')
  async comment(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ body: z.string().trim().min(1, 'Write a comment').max(4000) }), body);
    return tx(async (c) => {
      const t = await one(c, 'select id from tenders where id = $1', [id]);
      if (!t) throw new DomainError('NOT_FOUND', 'Tender not found', 404);
      const row = await one(c, 'insert into comments (tender_id, user_id, body) values ($1,$2,$3) returning id, created_at', [id, user.id, b.body]);
      await follow(c, id, user.id, 'commented');
      return row;
    });
  }

  @Post('tenders/:id/follow')
  async followTender(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ follow: z.boolean() }), body);
    if (b.follow) await follow(db(), id, user.id, 'manual');
    else await db().query('delete from tender_followers where tender_id = $1 and user_id = $2', [id, user.id]);
    return { ok: true };
  }

  @Post('tenders/:id/documents')
  @UseInterceptors(FileInterceptor('file', UPLOAD_LIMITS))
  async upload(@Param('id', ParseUUIDPipe) id: string, @UploadedFile() file: Upload | undefined, @Body() body: { replaces?: string }, @CurrentUser() user: SessionUser) {
    if (!file) throw new DomainError('VALIDATION', 'Choose a file', 400, { fieldErrors: { file: 'Choose a PDF file' } });
    const replaces = z.string().uuid().safeParse(body?.replaces);
    return uploadDocument(user, id, { name: file.originalname, body: file.buffer }, replaces.success ? replaces.data : null);
  }

  @Post('tenders/:id/split')
  @MinRole('reviewer')
  async split(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: SessionUser) {
    await splitTender(user, id);
    return { ok: true };
  }

  @Post('tenders/:id/join')
  @MinRole('reviewer')
  async join(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ mergeId: z.string().uuid() }), body);
    await joinTenders(user, id, b.mergeId);
    return { ok: true };
  }

  @Post('tenders/:id/reassess')
  @MinRole('reviewer')
  async reassess(@Param('id', ParseUUIDPipe) id: string) {
    await enqueue(null, JOBS.assess, { tenderId: id }, { singletonKey: `assess:${id}` });
    return { ok: true };
  }

  // ---------- checklist ----------

  @Post('tenders/:id/checklist')
  async addItem(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ title: z.string().trim().min(2, 'Name the item').max(300), required: z.boolean().default(true) }), body);
    const row = await one(db(), `insert into checklist_items (tender_id, title, origin, required, created_by, sort) values ($1,$2,'person',$3,$4,1000) returning id`, [id, b.title, b.required, user.id]);
    return row;
  }

  /** Assignee or reviewer. Waiving needs a reason. Optimistic version check so two edits do not overwrite each other. */
  @Patch('checklist-items/:id')
  async updateItem(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(
      z.object({
        expectedVersion: z.number().int().positive(),
        state: z.enum(['todo', 'done', 'waived']).optional(),
        waiveReason: z.string().trim().max(300).optional().nullable(),
        title: z.string().trim().min(2).max(300).optional(),
        assigneeId: z.string().uuid().nullable().optional(),
        fileLink: z.string().trim().url().max(500).nullable().optional().or(z.literal('')),
      }).refine((v) => v.state !== 'waived' || !!v.waiveReason, { message: 'Waiving an item needs a reason', path: ['waiveReason'] }),
      body,
    );
    return tx(async (c) => {
      const item = await one<{ id: string; tender_id: string; version: number; assignee_id: string | null; state: string; title: string }>(c, 'select ci.* from checklist_items ci where ci.id = $1 for update', [id]);
      if (!item) throw new DomainError('NOT_FOUND', 'Item not found', 404);
      const t = (await one<{ assignee_id: string | null }>(c, 'select assignee_id from tenders where id = $1', [item.tender_id]))!;
      const mayEdit = user.role !== 'member' || t.assignee_id === user.id || item.assignee_id === user.id;
      if (!mayEdit) throw new DomainError('FORBIDDEN', 'Only the assignee or a reviewer can change this item', 403);
      if (item.version !== b.expectedVersion) throw new DomainError('VERSION_CONFLICT', 'Someone else changed this item', 409, { current: item });
      const row = await one(
        c,
        `update checklist_items set state = coalesce($2, state), waive_reason = case when $2 = 'waived' then $3 else waive_reason end, title = coalesce($4, title),
           assignee_id = case when $5 then $6 else assignee_id end, file_link = case when $7 then nullif($8, '') else file_link end, version = version + 1, updated_at = now()
         where id = $1 returning *`,
        [id, b.state ?? null, b.waiveReason ?? null, b.title ?? null, b.assigneeId !== undefined, b.assigneeId ?? null, b.fileLink !== undefined, b.fileLink ?? null],
      );
      await audit(c, { userId: user.id, action: 'checklist.update', recordType: 'checklist_item', recordId: id, before: { state: item.state, title: item.title }, after: b });
      return row;
    });
  }

  // ---------- documents ----------

  /** Returns a link that expires in 10 minutes. */
  @Get('documents/:id/link')
  async docLink(@Param('id', ParseUUIDPipe) id: string) {
    const d = await one<{ storage_key: string | null }>(db(), 'select storage_key from documents where id = $1', [id]);
    if (!d?.storage_key) throw new DomainError('NOT_FOUND', 'This document has no stored file', 404);
    return { url: `/api/files/${fileToken(id)}`, expiresInSeconds: 600 };
  }

  /** The token is the credential; the link opens in a new tab or the PDF viewer. */
  @Public()
  @Get('files/:token')
  async file(@Param('token') token: string, @Res() res: Response) {
    const id = readFileToken(token);
    if (!id) throw new DomainError('LINK_EXPIRED', 'This file link has expired. Open the document again from the tender page.', 410);
    const d = await one<{ storage_key: string; file_name: string; mime: string | null }>(db(), 'select storage_key, file_name, mime from documents where id = $1', [id]);
    if (!d) throw new DomainError('NOT_FOUND', 'Document not found', 404);
    const body = await svc().files.get(d.storage_key);
    // PDFs and images open in the browser; Word, Excel and ZIP files download. Never served as HTML.
    const type = ({ pdf: 'application/pdf', png: 'image/png', jpeg: 'image/jpeg' } as Record<string, string>)[d.mime ?? ''];
    res.setHeader('content-type', type ?? 'application/octet-stream');
    res.setHeader('content-disposition', `${type ? 'inline' : 'attachment'}; filename="${d.file_name.replace(/["\r\n]/g, '')}"`);
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.send(body);
  }

  /** Page text for the evidence viewer (never raw portal HTML). */
  @Get('documents/:id/pages/:page')
  async page(@Param('id', ParseUUIDPipe) id: string, @Param('page') page: string) {
    const n = z.coerce.number().int().positive().parse(page);
    const row = await one<{ text: string; method: string; label: string | null; confidence: number | null }>(db(), 'select text, method, label, confidence from document_pages where document_id = $1 and page = $2', [id, n]);
    const meta = await one<{ file_name: string; pages: number | null; format: string | null }>(db(), 'select file_name, pages, format from documents where id = $1', [id]);
    if (!row || !meta) throw new DomainError('NOT_FOUND', 'Page not found', 404);
    return { page: n, pages: meta.pages, fileName: meta.file_name, format: meta.format, text: row.text, method: row.method, label: row.label, confidence: row.confidence };
  }

  // ---------- review queue ----------

  /** Oldest and closest to closing first. */
  @Get('review-queue')
  @MinRole('reviewer')
  async review() {
    const items = await q(
      db(),
      `select r.id, r.kind, r.detail, r.created_at, t.id as tender_id, t.title, t.buyer, t.tender_number, t.closing_at, t.closing_time_stated, t.work_type,
              t.work_type_confidence, t.value_paise, t.flags ->> 'listedTitle' as listed_title,
              (select f.display from facts f where f.tender_id = t.id and f.field = 'scope_summary' and f.superseded_by is null) as scope,
              (select json_build_object('workType', a.work_type, 'confidence', a.work_type_confidence, 'reasons', a.reasons) from assessments a where a.id = t.latest_assessment_id) as assessment,
              (select json_build_object('id', o.id, 'title', o.title, 'tenderNumber', o.tender_number, 'buyer', o.buyer) from tenders o where o.id::text = r.detail ->> 'otherId') as other
         from review_items r join tenders t on t.id = r.tender_id
        where r.state = 'open'
        order by (t.closing_at is not null and t.closing_at < now() + interval '3 days') desc, r.created_at asc, t.closing_at asc nulls last
        limit 200`,
    );
    return { items };
  }

  @Post('review-queue/:id/resolve')
  @MinRole('reviewer')
  async resolve(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ action: z.enum(['relevant', 'not_relevant', 'join', 'keep_separate', 'dismiss']), workType: z.enum(WORK_TYPES).optional(), reason: z.string().trim().max(300).optional() }), body);
    await resolveReviewItem(user, id, b.action, { workType: b.workType, reason: b.reason });
    return { ok: true };
  }
}

const pick = (d: { id: string; title: string; tender_number: string; team_status: string }) => ({ id: d.id, title: d.title, tenderNumber: d.tender_number, teamStatus: d.team_status });
