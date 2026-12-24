import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';

/** Polite HTTP for public portal pages (PRD §5 "Request limits and retries"). */

export interface RawPage {
  url: string;
  status: number;
  fetchedAt: Date;
  contentType: string;
  body: Buffer;
  hash: string;
  /** The portal's own clock, from its Date header (EC-24). */
  serverDate?: Date | null;
}

export class PortalBlockedError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}
export class RateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`Rate limited; retry after ${Math.round(retryAfterMs / 1000)}s`);
  }
}
export class DisallowedUrlError extends Error {}

export interface HttpPolicy {
  minGapMs: number; // at least 2 s between requests to one portal
  jitterMs: number; // plus up to 1 s random delay
  pageTimeoutMs: number;
  documentTimeoutMs: number;
  retryDelaysMs: number[]; // timeouts and 5xx: 10 s, 1 min, 5 min
  maxBytes: number;
}

export const DEFAULT_POLICY: HttpPolicy = {
  minGapMs: 2000,
  jitterMs: 1000,
  pageTimeoutMs: 30_000,
  documentTimeoutMs: 120_000,
  retryDelaysMs: [10_000, 60_000, 300_000],
  maxBytes: 200 * 1024 * 1024,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isPrivateAddress(ip: string): boolean {
  if (ip === '::1' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
  const m = ip.replace(/^::ffff:/, '').split('.').map(Number);
  if (m.length !== 4) return false;
  const [a, b] = m as [number, number, number, number];
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/**
 * One queue per portal host: one request at a time, a minimum gap plus jitter.
 * Downloads only from approved hosts; redirects are followed manually and each hop is checked.
 */
export class PoliteClient {
  private last = new Map<string, number>();
  private chains = new Map<string, Promise<unknown>>();

  constructor(
    private opts: { userAgent: string; approvedHosts: string[]; allowPrivateHosts: boolean; policy?: Partial<HttpPolicy> },
  ) {}

  get policy(): HttpPolicy {
    return { ...DEFAULT_POLICY, ...this.opts.policy };
  }

  async assertAllowed(raw: string): Promise<URL> {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) throw new DisallowedUrlError(`Scheme not allowed: ${url.protocol}`);
    const host = url.hostname.toLowerCase();
    if (!this.opts.approvedHosts.some((h) => host === h || host.endsWith(`.${h}`))) throw new DisallowedUrlError(`Host not approved: ${host}`);
    if (!this.opts.allowPrivateHosts) {
      const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
      if (addrs.some(isPrivateAddress)) throw new DisallowedUrlError(`Private network address blocked: ${host}`);
    }
    return url;
  }

  /** Serialises requests per host and enforces the gap. */
  private schedule<T>(host: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(host) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      const p = this.policy;
      const wait = (this.last.get(host) ?? 0) + p.minGapMs + Math.random() * p.jitterMs - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        this.last.set(host, Date.now());
      }
    });
    this.chains.set(host, next);
    return next;
  }

  async get(raw: string, kind: 'page' | 'document' = 'page'): Promise<RawPage> {
    const p = this.policy;
    let attempt = 0;
    for (;;) {
      try {
        return await this.once(raw, kind);
      } catch (e) {
        const retryable = !(e instanceof PortalBlockedError || e instanceof DisallowedUrlError || e instanceof RateLimitedError) &&
          (e instanceof TransientError || (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError' || /fetch failed|ECONNRESET|ECONNREFUSED/.test(String(e)));
        if (!retryable || attempt >= p.retryDelaysMs.length) throw e;
        await sleep(p.retryDelaysMs[attempt++]!);
      }
    }
  }

  private async once(raw: string, kind: 'page' | 'document'): Promise<RawPage> {
    let url = await this.assertAllowed(raw);
    const p = this.policy;
    for (let hop = 0; hop < 5; hop++) {
      const res = await this.schedule(url.host, () =>
        fetch(url, {
          redirect: 'manual',
          headers: { 'user-agent': this.opts.userAgent, accept: kind === 'page' ? 'text/html,application/json' : '*/*' },
          signal: AbortSignal.timeout(kind === 'page' ? p.pageTimeoutMs : p.documentTimeoutMs),
        }),
      );
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        url = await this.assertAllowed(new URL(res.headers.get('location')!, url).toString());
        continue;
      }
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after'));
        throw new RateLimitedError(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 15 * 60_000);
      }
      if (res.status === 403 || res.status === 401) throw new PortalBlockedError(`Portal refused access (${res.status})`, res.status);
      if (res.status >= 500) throw new TransientError(`Portal error ${res.status}`);
      const len = Number(res.headers.get('content-length') ?? 0);
      if (len > p.maxBytes) throw new Error(`File larger than ${p.maxBytes} bytes`);
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length > p.maxBytes) throw new Error(`File larger than ${p.maxBytes} bytes`);
      return { url: url.toString(), status: res.status, fetchedAt: new Date(), contentType: res.headers.get('content-type') ?? '', serverDate: parseHttpDate(res.headers.get('date')), body, hash: createHash('sha256').update(body).digest('hex') };
    }
    throw new Error('Too many redirects');
  }
}

export class TransientError extends Error {}

function parseHttpDate(v: string | null): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
