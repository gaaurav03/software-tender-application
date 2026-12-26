import { Body, Controller, Get, Post } from '@nestjs/common';
import { z } from 'zod';
import { env } from '@tf/config';
import { DomainError } from '@tf/core';
import { audit, db } from '@tf/db';
import { CurrentUser, MinRole, parse, type SessionUser } from './http';

/**
 * Demo controls for the sample portal server: publish a bid, break or fix a portal, issue a change notice.
 * Not part of the product. They exist because a hosted demo has no terminal and the sample server's own
 * control port is not public, so the failure drills would otherwise only work on a developer's machine.
 * Switched off automatically when GEM_BASE_URL points anywhere but the local sample server.
 */
function sampleServer(): string {
  const base = env().GEM_BASE_URL;
  const host = new URL(base).hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') throw new DomainError('DISABLED', 'Demo controls only work with the sample portal server', 404);
  return base.replace(/\/$/, '');
}

async function control(path: string, body?: unknown) {
  const r = await fetch(`${sampleServer()}/__control/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new DomainError('SAMPLE_PORTAL', String(data.error ?? `Sample portal answered ${r.status}`), r.status === 409 ? 409 : 422);
  return data;
}

const Action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('publish') }),
  z.object({ action: z.literal('publish-state'), portal: z.enum(['mahatenders', 'nprocure']) }),
  z.object({ action: z.literal('scenario'), portal: z.enum(['gem', 'mahatenders', 'nprocure']), mode: z.enum(['normal', 'captcha', 'login', 'empty', 'error']) }),
  z.object({
    action: z.literal('corrigendum'),
    bid: z.string().trim().min(3, 'Enter a GeM bid number, e.g. GEM/2026/B/7704518').max(40),
    shiftHours: z.coerce.number().int().min(-240, 'At most 10 days earlier').max(240, 'At most 10 days later').refine((n) => n !== 0, 'Move the date by at least an hour'),
  }),
]);

@Controller()
@MinRole('admin')
export class DemoController {
  @Get('demo/portal')
  async state() {
    const s = await control('state');
    return { scenario: s.scenario, queued: s.queued, statePortals: s.statePortals };
  }

  @Post('demo/portal')
  async act(@Body() body: unknown, @CurrentUser() user: SessionUser) {
    const b = parse(Action, body);
    const result =
      b.action === 'publish' ? await control('publish', {})
        : b.action === 'publish-state' ? await control('state-publish', { portal: b.portal, count: 1 })
          : b.action === 'scenario' ? await control('scenario', { portal: b.portal, mode: b.mode })
            : await control('corrigendum', { bid: b.bid, shiftHours: b.shiftHours });
    await audit(db(), { userId: user.id, action: `demo.${b.action}`, recordType: 'sample_portal', recordId: 'sample', after: { ...b, result } });
    return result;
  }
}
