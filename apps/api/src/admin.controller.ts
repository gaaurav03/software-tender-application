import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  accuracyReport, aiSpentTodayPaise, boss, closeRecallSample, createRecallSample, currentProfile, currentRules, deactivateUser, DomainError, feedbackReview, getSettings, JOBS, previewRules, resultsReport, saveRules,
  getRecallSample, labelRecallItem, sendDigest, sendWeeklyFeedbackReview, setSetting, skipReasonsReport, sourcesReport, targetsReport,
  type Settings,
} from '@tf/core';
import { demoSignIn } from '@tf/config';
import { audit, db, one, q, tx } from '@tf/db';
import type { CompanyProfileData, RulesConfig } from '@tf/domain';
import { CurrentUser, MinRole, parse, Public, SESSION_COOKIE, sessionCookie, type SessionUser } from './http';
import { sourceHealth } from './queries';

@Controller()
export class AuthController {
  /** Development sign-in: pick an invited user. Production uses company SSO with two-step verification. */
  @Public()
  @Get('auth/users')
  async signInUsers() {
    return q(db(), `select id, name, email, role from users where active order by case role when 'admin' then 1 when 'reviewer' then 2 else 3 end, name`);
  }

  @Public()
  @Post('auth/dev-login')
  async devLogin(@Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    if (!demoSignIn()) throw new DomainError('DISABLED', 'Demo sign-in is off. Use company sign-in.', 403);
    const b = parse(z.object({ email: z.string().email() }), body);
    const u = await one<{ id: string }>(db(), 'select id from users where lower(email) = lower($1) and active', [b.email]);
    // Only invited users can enter.
    if (!u) throw new DomainError('NOT_INVITED', 'This email is not invited. Ask an admin.', 403);
    const c = sessionCookie(u.id);
    res.cookie(c.name, c.value, { httpOnly: true, sameSite: 'lax', maxAge: c.maxAge, path: '/', secure: process.env.NODE_ENV === 'production' });
    await audit(db(), { userId: u.id, action: 'auth.sign_in', recordType: 'user', recordId: u.id });
    return { ok: true };
  }

  @Public()
  @Post('auth/logout')
  logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  }

  @Get('me')
  async me(@CurrentUser() user: SessionUser) {
    const failing = (await sourceHealth()).filter((s) => s.health === 'failing').length;
    const review = (await one<{ n: number }>(db(), `select count(*)::int as n from review_items where state = 'open'`))!.n;
    const heartbeat = await one<{ value: { worker: string } }>(db(), `select value from settings where key = 'heartbeat'`);
    return { user, badges: { review, failingSources: failing }, workerSeenAt: heartbeat?.value.worker ?? null };
  }

  @Get('users')
  async users() {
    return q(db(), `select id, name, email, phone, role, active, quiet_start, quiet_end, whatsapp_consent, whatsapp_opted_out_at, alert_prefs from users order by active desc, name`);
  }
}

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-03-31');
const Registration = z.object({ type: z.string().trim().min(2, 'Name the registration'), number: z.string().max(80).nullable().optional(), validUntil: IsoDate.nullable().optional() });
/** Mirrors CompanyProfileData in @tf/domain. A missing turnover year is left out, never stored as zero. */
const Profile = z.object({
  name: z.string().trim().min(2, 'Enter the company name'),
  turnoverByFy: z.record(z.string().regex(/^\d{4}-\d{2}$/, 'Use financial years like 2025-26'), z.number().int().nonnegative()),
  incorporatedOn: IsoDate.nullable(),
  projects: z.array(z.object({ title: z.string().min(2), client: z.string().min(2), clientType: z.enum(['government', 'psu', 'private']), valuePaise: z.number().int().nonnegative(), completedOn: IsoDate.nullable() })),
  registrations: z.array(Registration),
  mainSkills: z.array(z.string().trim().min(1)).min(1, 'Add at least one main skill'),
  relatedSkills: z.array(z.string().trim().min(1)),
  preferredValue: z.object({ minPaise: z.number().int().nonnegative(), maxPaise: z.number().int().positive() }).refine((v) => v.maxPaise > v.minPaise, 'Maximum must be above minimum'),
  preferredStates: z.array(z.string()),
  remotePreferred: z.boolean(),
  onsiteStates: z.array(z.string()),
  standingDocuments: z.array(z.object({ title: z.string().min(2), expiresOn: IsoDate.nullable() })),
}).strict() satisfies z.ZodType<CompanyProfileData>;

@Controller()
@MinRole('admin')
export class AdminController {
  // ---------- sources ----------

  @Get('sources')
  @MinRole('member')
  async sources() {
    const list = await sourceHealth();
    const runs = await q(db(), `select * from (select r.*, row_number() over (partition by source_id order by started_at desc) as n from source_runs r) x where n <= 12 order by started_at desc`);
    const gaps = await q(db(), `select source_id, count(*)::int as n from source_runs where started_at > now() - interval '7 days' and possible_gap group by source_id`);
    const today = await q(db(), `select source_id, count(*) filter (where status = 'succeeded')::int as ok, count(*) filter (where status = 'failed')::int as failed, coalesce(sum(new_count),0)::int as new_count, coalesce(sum(rows),0)::int as rows from source_runs where started_at > now() - interval '24 hours' group by source_id`);
    const sweep = await q(db(), `select s.portal, s.day, s.found, s.note, u.name as user_name, s.created_at from sweep_checks s left join users u on u.id = s.user_id where s.day >= current_date - 1 order by s.created_at desc`);
    return { sources: list, runs, gaps, today, sweep };
  }

  @Post('sources/:id/pause')
  async pause(@Param('id') id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ reason: z.string().trim().min(3, 'Give a reason').max(300) }), body);
    return tx(async (c) => {
      const s = await one(c, `update sources set status = 'paused', paused_reason = $2 where id = $1 and status = 'active' returning id`, [id, `Manual: ${b.reason}`]);
      if (!s) throw new DomainError('NOT_ACTIVE', 'Only an active source can be paused', 422);
      await audit(c, { userId: user.id, action: 'source.pause', recordType: 'source', recordId: id, after: { reason: b.reason } });
      return { ok: true };
    });
  }

  /** Resuming after a block needs a written reason. A source cannot be enabled without an allowed policy review. */
  @Post('sources/:id/resume')
  async resume(@Param('id') id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ reason: z.string().trim().min(10, 'Explain why it is safe to resume (at least 10 characters)').max(500) }), body);
    return tx(async (c) => {
      const s = await one<{ status: string; policy_review: { decision?: string } | null }>(c, 'select status, policy_review from sources where id = $1 for update', [id]);
      if (!s) throw new DomainError('NOT_FOUND', 'Source not found', 404);
      if (s.policy_review?.decision !== 'allowed') throw new DomainError('POLICY_REVIEW_REQUIRED', 'Record an allowed policy review before enabling this source', 422);
      await c.query(`update sources set status = 'active', paused_reason = null, consecutive_failures = 0 where id = $1`, [id]);
      await audit(c, { userId: user.id, action: 'source.resume', recordType: 'source', recordId: id, before: { status: s.status }, after: { reason: b.reason } });
      return { ok: true };
    });
  }

  @Post('sources/:id/run')
  async run(@Param('id') id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ checkType: z.enum(['fast', 'keyword', 'nightly', 'manual']).default('manual') }), body ?? {});
    const s = await one<{ status: string }>(db(), 'select status from sources where id = $1', [id]);
    if (!s || s.status === 'disabled') throw new DomainError('DISABLED', 'This source is disabled', 422);
    const jobId = await (await boss()).send(JOBS.sourceCheck, { sourceId: id, checkType: b.checkType }, { priority: 10 });
    await audit(db(), { userId: user.id, action: 'source.run', recordType: 'source', recordId: id, after: b });
    return { queued: !!jobId };
  }

  @Post('sources/:id/policy-review')
  async policy(@Param('id') id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ decision: z.enum(['allowed', 'not_allowed', 'pending']), notes: z.string().trim().min(5, 'Record what you read and decided').max(2000) }), body);
    return tx(async (c) => {
      const review = { reviewedOn: new Date().toISOString().slice(0, 10), reviewer: user.name, decision: b.decision, notes: b.notes };
      await c.query(`update sources set policy_review = $2, status = case when $3 <> 'allowed' and status = 'active' then 'disabled' else status end where id = $1`, [id, JSON.stringify(review), b.decision]);
      await audit(c, { userId: user.id, action: 'source.policy_review', recordType: 'source', recordId: id, after: review });
      return review;
    });
  }

  /** Daily manual sweep for captcha portals: a person searches, completes the captcha themselves, and records it. */
  @Post('sweep')
  @MinRole('member')
  async sweep(@Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ portal: z.string().min(2).max(60), found: z.number().int().min(0).max(500), note: z.string().max(300).optional() }), body);
    await db().query(`insert into sweep_checks (portal, day, user_id, found, note) values ($1, (now() at time zone 'Asia/Kolkata')::date, $2, $3, $4)
                      on conflict (portal, day) do update set user_id = excluded.user_id, found = excluded.found, note = excluded.note, created_at = now()`, [b.portal, user.id, b.found, b.note ?? null]);
    return { ok: true };
  }

  // ---------- company profile ----------

  @Get('company-profile')
  @MinRole('member')
  async profile() {
    const p = await currentProfile();
    const history = await q(db(), `select p.version, p.active_from, p.note, u.name as created_by from company_profiles p left join users u on u.id = p.created_by order by version desc limit 20`);
    return { ...p, history };
  }

  /** Editing creates a new version. Open tenders are re-assessed against it. */
  @Put('company-profile')
  async saveProfile(@Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ data: Profile, note: z.string().trim().min(3, 'Describe the change').max(300) }), body);
    return tx(async (c) => {
      const cur = await currentProfile(c);
      const version = cur.version + 1;
      await c.query('insert into company_profiles (version, data, created_by, note) values ($1,$2,$3,$4)', [version, JSON.stringify(b.data), user.id, b.note]);
      await audit(c, { userId: user.id, action: 'profile.save', recordType: 'company_profile', recordId: String(version), before: { version: cur.version }, after: { version, note: b.note } });
      const open = await q<{ id: string }>(c, `select id from tenders where pipeline_stage = 'assessed' and closing_at > now() and not is_reverse_auction`);
      const b2 = await boss();
      for (const t of open) await b2.send(JOBS.assess, { tenderId: t.id }, { singletonKey: `assess:${t.id}`, db: { executeSql: (text: string, values: unknown[]) => c.query(text, values) } } as never);
      return { version, reassessing: open.length };
    });
  }

  // ---------- rules ----------

  @Get('rules')
  @MinRole('member')
  async rules() {
    const r = await currentRules();
    const history = await q(db(), `select r.version, r.created_at, r.note, u.name as created_by from rules_versions r left join users u on u.id = r.created_by order by version desc limit 20`);
    return { rules: r, history };
  }

  /** Before saving a rule change, show its effect on the last 200 tenders. */
  @Post('rules/preview')
  async preview(@Body() body: unknown) {
    return previewRules(validRules(body));
  }

  @Put('rules')
  async saveRulesVersion(@Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ note: z.string().trim().min(3, 'Describe the change').max(300), rules: z.unknown() }), body);
    return saveRules(user, validRules(b.rules), b.note);
  }

  // ---------- settings ----------

  @Get('settings')
  async settings() {
    const s = await getSettings();
    const spentToday = await aiSpentTodayPaise();
    const calls = await q(db(), `select provider, model, count(*)::int as n, coalesce(sum(cost_paise),0)::bigint as paise from ai_calls where created_at > now() - interval '7 days' group by provider, model`);
    const messages = await q(db(), `select channel, state, count(*)::int as n from messages where created_at > now() - interval '30 days' group by channel, state order by channel, state`);
    return { settings: s, aiSpentTodayPaise: spentToday, aiCalls: calls, messages };
  }

  @Put('settings/:key')
  async saveSetting(@Param('key') key: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const keys = ['ai', 'whatsapp', 'schedules', 'health', 'alerts'] as const;
    const k = parse(z.enum(keys), key) as keyof Settings;
    const v = parse(z.record(z.union([z.number().finite().nonnegative(), z.boolean(), z.record(z.number())])), body);
    await tx(async (c) => {
      const before = (await getSettings(c))[k];
      await setSetting(c, k, v, user.id);
      await audit(c, { userId: user.id, action: 'settings.save', recordType: 'settings', recordId: k, before, after: v });
    });
    return getSettings();
  }

  // ---------- users ----------

  @Post('users')
  async addUser(@Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({
      name: z.string().trim().min(2, 'Enter a name'), email: z.string().trim().email('Enter a valid email'),
      phone: z.string().trim().regex(/^\+[1-9]\d{7,14}$/, 'Use international format, for example +919812345678').nullable().optional().or(z.literal('')),
      role: z.enum(['admin', 'reviewer', 'member']),
    }), body);
    const row = await one(db(), 'insert into users (name, email, phone, role) values ($1,lower($2),$3,$4) returning id', [b.name, b.email, b.phone || null, b.role]);
    await audit(db(), { userId: user.id, action: 'user.invite', recordType: 'user', recordId: (row as { id: string }).id, after: { name: b.name, role: b.role } });
    return row;
  }

  @Put('users/:id')
  async updateUser(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({
      role: z.enum(['admin', 'reviewer', 'member']).optional(),
      phone: z.string().trim().regex(/^\+[1-9]\d{7,14}$/, 'Use international format').nullable().optional(),
      quietStart: z.string().regex(/^\d{2}:\d{2}$/).optional(), quietEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      whatsappConsent: z.boolean().optional(),
      active: z.boolean().optional(),
    }), body);
    if (b.active === false) return deactivateUser(user, id);
    if (id === user.id && b.role && b.role !== 'admin') throw new DomainError('SELF', 'You cannot remove your own admin role', 422);
    await db().query(
      `update users set role = coalesce($2, role), phone = case when $3 then $4 else phone end, quiet_start = coalesce($5, quiet_start), quiet_end = coalesce($6, quiet_end),
         whatsapp_consent = coalesce($7, whatsapp_consent), whatsapp_opted_out_at = case when $7 then null else whatsapp_opted_out_at end, active = coalesce($8, active) where id = $1`,
      [id, b.role ?? null, b.phone !== undefined, b.phone ?? null, b.quietStart ?? null, b.quietEnd ?? null, b.whatsappConsent ?? null, b.active ?? null],
    );
    await audit(db(), { userId: user.id, action: 'user.update', recordType: 'user', recordId: id, after: b });
    return { ok: true };
  }

  // ---------- jobs ----------

  /** Failed jobs appear in the admin screen with their error and a Retry button. */
  @Get('jobs/failed')
  async failedJobs() {
    const rows = await q(db(), `select id, name, data, output, retry_count, completed_on, created_on from pgboss.job where state = 'failed' order by completed_on desc nulls last limit 50`).catch(() => []);
    const queues = await q(db(), `select name, count(*) filter (where state in ('created','retry'))::int as waiting, count(*) filter (where state = 'active')::int as active, min(created_on) filter (where state in ('created','retry')) as oldest from pgboss.job group by name order by name`).catch(() => []);
    return { failed: rows, queues };
  }

  @Post('jobs/:name/:id/retry')
  async retry(@Param('name') name: string, @Param('id', ParseUUIDPipe) id: string) {
    await (await boss()).retry(name, id);
    return { ok: true };
  }

  // ---------- reports (PRD §14 phase 3) and the weekly feedback review (PRD §7) ----------

  @Get('reports')
  @MinRole('reviewer')
  async reports(@Query('days') daysRaw?: string) {
    const days = Math.min(365, Math.max(7, Number(daysRaw) || 30));
    const [feedback, sources, skips, results, accuracy] = await Promise.all([
      feedbackReview(daysRaw ? days : 7), // the review is weekly unless a period is chosen
      sourcesReport(days),
      skipReasonsReport(days),
      resultsReport(days),
      accuracyReport(8),
    ]);
    return { days, feedback, sources, skips, results, accuracy };
  }

  /** PRD §1 targets, measured the way the PRD says, and the §12 monitoring list. */
  @Get('reports/targets')
  @MinRole('reviewer')
  async targets() {
    return targetsReport(7);
  }

  /** The weekly recall sample: up to 200 raw listings, labelled blind (PRD §1, §13). */
  @Get('reports/recall-sample')
  @MinRole('reviewer')
  async recallSample(@Query('id') id?: string) {
    return { sample: await getRecallSample(id ? Number(id) : undefined) };
  }

  @Post('reports/recall-sample')
  @MinRole('reviewer')
  async startRecallSample(@CurrentUser() user: SessionUser) {
    const id = await createRecallSample(user.id);
    await audit(db(), { userId: user.id, action: 'recall_sample.create', recordType: 'recall_sample', recordId: String(id) });
    return { sample: await getRecallSample(id) };
  }

  @Post('reports/recall-sample/:id/label')
  @MinRole('reviewer')
  async labelRecall(@Param('id') id: string, @Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(z.object({ tenderId: z.string().uuid(), software: z.boolean() }), body);
    if (!(await labelRecallItem(Number(id), b.tenderId, b.software, user.id))) throw new DomainError('NOT_FOUND', 'That listing is not in an open sample', 404);
    return { ok: true };
  }

  @Post('reports/recall-sample/:id/close')
  @MinRole('reviewer')
  async closeRecall(@Param('id') id: string, @CurrentUser() user: SessionUser) {
    if (!(await closeRecallSample(Number(id), user.id))) throw new DomainError('NOT_FOUND', 'That sample is not open', 404);
    await audit(db(), { userId: user.id, action: 'recall_sample.close', recordType: 'recall_sample', recordId: id });
    return { sample: await getRecallSample(Number(id)) };
  }

  @Post('reports/feedback-review/send')
  async sendFeedbackReview() {
    const r = await sendWeeklyFeedbackReview();
    return { ok: true, causes: r.causes.length };
  }

  @Post('digest/send')
  async digestNow() {
    return sendDigest('manual');
  }

  @Get('audit')
  async auditLog() {
    return q(db(), `select a.id, a.action, a.record_type, a.record_id, a.after, a.created_at, u.name as user_name from audit_log a left join users u on u.id = a.user_id order by a.id desc limit 100`);
  }
}

function validRules(body: unknown): RulesConfig {
  const pts = z.record(z.number().int().min(0).max(100));
  const r = parse(z.object({
    points: z.object({ workType: pts, skills: pts, value: pts, eligibility: pts, timeLeft: pts, location: pts }),
    thresholds: z.object({ instantAlert: z.number().int().min(1).max(100), digest: z.number().int().min(0).max(100) }).passthrough(),
  }).passthrough().refine((v) => v.thresholds.digest < v.thresholds.instantAlert, { message: 'The digest score must be below the instant alert score', path: ['thresholds', 'digest'] }), body);
  return r as unknown as RulesConfig;
}
