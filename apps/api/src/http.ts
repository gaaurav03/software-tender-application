import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  type ArgumentsHost, type CanActivate, Catch, createParamDecorator, type ExceptionFilter, type ExecutionContext, HttpException,
  Injectable, Logger, SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import { z, type ZodTypeAny } from 'zod';
import { env } from '@tf/config';
import { DomainError, type Actor } from '@tf/core';
import { db, one } from '@tf/db';
import type { Role } from '@tf/domain';

// ---------- request id ----------

export function requestId(req: Request, res: Response, next: NextFunction) {
  const id = (req.headers['x-request-id'] as string | undefined)?.slice(0, 64) || randomUUID();
  (req as Request & { id: string }).id = id;
  res.setHeader('x-request-id', id);
  next();
}

// ---------- sessions ----------

/**
 * Signed session cookie. Production sign-in is company Google or Microsoft SSO with two-step verification
 * (see README); this build uses a development sign-in that picks one of the invited users.
 */
const COOKIE = 'tf_session';
const sign = (v: string) => createHmac('sha256', env().SESSION_SECRET).update(v).digest('base64url');

export function sessionCookie(userId: string, days = 7) {
  const exp = Date.now() + days * 86_400_000;
  const payload = `${userId}.${exp}`;
  return { name: COOKIE, value: `${payload}.${sign(payload)}`, maxAge: days * 86_400_000 };
}
export const SESSION_COOKIE = COOKIE;

function readSession(raw: string | undefined): string | null {
  if (!raw) return null;
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  const [userId, exp, sig] = parts as [string, string, string];
  const expected = Buffer.from(sign(`${userId}.${exp}`));
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
  if (Number(exp) < Date.now()) return null;
  return userId;
}

export interface SessionUser extends Actor { email: string; phone: string | null; }

const ROLES_KEY = 'roles';
const PUBLIC_KEY = 'public';
/** Minimum role. Admin ⊃ Reviewer ⊃ Member. */
export const MinRole = (role: Role) => SetMetadata(ROLES_KEY, role);
export const Public = () => SetMetadata(PUBLIC_KEY, true);
const RANK: Record<Role, number> = { member: 1, reviewer: 2, admin: 3 };
export const atLeast = (have: Role, need: Role) => RANK[have] >= RANK[need];

/** Roles are checked here on every request, not only in the interface (PRD §12). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private reflector: Reflector) {}
  async canActivate(ctx: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;
    const req = ctx.switchToHttp().getRequest<Request & { user?: SessionUser }>();
    const userId = readSession(req.cookies?.[COOKIE]);
    const uuid = z.string().uuid().safeParse(userId);
    if (!uuid.success) throw new DomainError('UNAUTHENTICATED', 'Sign in to continue', 401);
    const u = await one<SessionUser & { active: boolean }>(db(), 'select id, name, email, phone, role, active from users where id = $1', [uuid.data]);
    // Deactivated users lose access immediately (EC-47).
    if (!u || !u.active) throw new DomainError('UNAUTHENTICATED', 'Your access has ended. Ask an admin.', 401);
    req.user = { id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role };
    const need = this.reflector.getAllAndOverride<Role | undefined>(ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (need && !atLeast(u.role, need)) throw new DomainError('FORBIDDEN', `This needs the ${need} role`, 403);
    return true;
  }
}

export const CurrentUser = createParamDecorator((_d: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<{ user: SessionUser }>().user);

// ---------- validation ----------

/** Validate outside data where it enters. Errors come back as fieldErrors in the standard format. */
export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const fieldErrors: Record<string, string> = {};
  for (const i of r.error.issues) fieldErrors[i.path.join('.') || '_'] ??= i.message;
  throw new DomainError('VALIDATION', 'Some fields need attention', 400, { fieldErrors });
}

// ---------- errors ----------

/** One error format: code, message, fieldErrors, requestId. Outdated expectedVersion → 409, disallowed status → 422. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private log = new Logger('http');
  catch(e: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request & { id?: string }>();
    let status = 500;
    let body: Record<string, unknown> = { code: 'INTERNAL', message: 'Something went wrong on our side. Try again.' };
    if (e instanceof DomainError) {
      status = e.status;
      const details = (e.details ?? {}) as Record<string, unknown>;
      const { fieldErrors, ...rest } = details;
      body = { code: e.code, message: e.message, fieldErrors: fieldErrors ?? {}, details: rest };
    } else if (e instanceof HttpException) {
      status = e.getStatus();
      const r = e.getResponse();
      body = { code: status === 404 ? 'NOT_FOUND' : status === 413 ? 'TOO_LARGE' : 'HTTP_ERROR', message: typeof r === 'string' ? r : ((r as { message?: string }).message ?? e.message) };
    } else if (isPgError(e) && e.code === '23505') {
      status = 409;
      body = { code: 'ALREADY_EXISTS', message: 'That record already exists' };
    } else {
      // Never log document contents, secrets or phone numbers: only the message and stack.
      this.log.error(`${req.method} ${req.path} ${req.id}: ${e instanceof Error ? e.stack : String(e)}`);
    }
    res.status(status).json({ fieldErrors: {}, ...body, requestId: req.id ?? null });
  }
}

const isPgError = (e: unknown): e is { code: string } => typeof e === 'object' && !!e && typeof (e as { code?: unknown }).code === 'string';

// ---------- short-lived file links ----------

/** File links expire in 10 minutes (PRD §12). */
export function fileToken(documentId: string, minutes = 10) {
  const exp = Date.now() + minutes * 60_000;
  const p = `${documentId}.${exp}`;
  return `${p}.${sign(`file:${p}`)}`;
}
export function readFileToken(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [id, exp, sig] = parts as [string, string, string];
  const expected = Buffer.from(sign(`file:${id}.${exp}`));
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !timingSafeEqual(expected, got) || Number(exp) < Date.now()) return null;
  return id;
}
