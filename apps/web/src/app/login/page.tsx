'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { Icon } from '@/components/icons';
import { Avatar, Badge, ErrorState, Skeleton, Spinner } from '@/components/ui';
import { api, ApiError, useApi } from '@/lib/api';
import type { UserLite } from '@/lib/types';

const ROLE_COPY = {
  admin: 'Sources, profile, scoring, users. Only role that can approve a bid.',
  reviewer: 'Decides on tenders, corrects facts, clears the review queue.',
  member: 'Views tenders, works on assigned checklist items, adds tenders.',
} as const;

function LoginInner() {
  const users = useApi<UserLite[]>('/auth/users');
  const router = useRouter();
  const sp = useSearchParams();
  const next = sp.get('next') || '/';
  const as = sp.get('as');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);

  const signIn = async (email: string) => {
    setBusy(email);
    setErr(null);
    try {
      await api('/auth/dev-login', { method: 'POST', json: { email } });
      const dest = next.startsWith('/') && !next.startsWith('//') ? next : '/';
      if (as) location.replace(dest);
      else router.replace(dest);
    } catch (e) {
      setErr(e as ApiError);
      setBusy(null);
    }
  };

  // Demo convenience: /login?as=<email>&next=/path signs in directly (the API refuses this in production).
  useEffect(() => {
    if (as) void signIn(as);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [as]);

  return (
    <div className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-[420px]">
        <div className="mb-7 flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-ink text-white">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M4 12h10M4 17h6" /><circle cx="18" cy="16" r="3" /></svg>
          </span>
          <div>
            <h1 className="text-[18px] font-semibold tracking-[-0.01em]">Tender Desk</h1>
            <p className="text-[13px] text-muted">Software tenders from GeM and state portals, read with evidence</p>
          </div>
        </div>

        <div className="rounded-2xl border border-line bg-surface shadow-[var(--shadow-card)]">
          <div className="border-b border-line px-5 py-4">
            <h2 className="text-[15px] font-semibold">Sign in</h2>
            <p className="mt-0.5 text-[13px] text-muted">Demo sign-in: pick a person to see the app as their role. A real deployment uses company Google or Microsoft sign-in, open to invited users only.</p>
          </div>
          <div className="p-2">
            {users.loading && <div className="space-y-2 p-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12" />)}</div>}
            {users.error && <ErrorState error={users.error} onRetry={users.reload} compact />}
            {users.data?.map((u) => (
              <button key={u.id} onClick={() => signIn(u.email)} disabled={!!busy} className="group flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-sunken disabled:opacity-60">
                <Avatar name={u.name} size={34} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="text-[14px] font-medium">{u.name}</span>
                    <Badge tone={u.role === 'admin' ? 'ink' : u.role === 'reviewer' ? 'brand' : 'neutral'}>{u.role}</Badge>
                  </span>
                  <span className="block truncate text-[12px] text-muted">{ROLE_COPY[u.role]}</span>
                </span>
                {busy === u.email ? <Spinner /> : <Icon name="arrowRight" size={15} className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink" />}
              </button>
            ))}
          </div>
          {err && <div className="px-4 pb-4"><ErrorState error={err} compact /></div>}
        </div>

        <p className="mt-4 flex items-start gap-2 px-1 text-[12px] leading-relaxed text-muted">
          <Icon name="shield" size={14} className="mt-0.5 shrink-0" />
          Demo sign-in. In production this screen is company Google or Microsoft single sign-on with two-step verification; the roles and invite list stay the same.
        </p>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginInner />
    </Suspense>
  );
}
