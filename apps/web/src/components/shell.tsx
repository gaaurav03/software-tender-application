'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { formatIST } from '@tf/domain';
import { api, useApi } from '@/lib/api';
import type { Me } from '@/lib/types';
import { Icon, type IconName } from './icons';
import { SessionProvider } from './session';
import { Avatar, cx, Kbd, Skeleton, ToastProvider } from './ui';

interface NavItem { href: string; label: string; icon: IconName; badge?: number; tone?: 'bad'; admin?: boolean; reviewer?: boolean; }

export function Shell({ children }: { children: ReactNode }) {
  const me = useApi<Me>('/me', { refreshMs: 30_000 });
  const path = usePathname();
  const [menu, setMenu] = useState(false);
  const role = me.data?.user.role;
  const nav: NavItem[] = [
    { href: '/', label: 'Home', icon: 'home' },
    { href: '/tenders', label: 'Tenders', icon: 'list' },
    { href: '/review', label: 'Review queue', icon: 'inbox', badge: me.data?.badges.review, reviewer: true },
    { href: '/add', label: 'Add tender', icon: 'plus' },
    { href: '/whatsapp', label: 'WhatsApp', icon: 'chat' },
    { href: '/sources', label: 'Sources', icon: 'pulse', badge: me.data?.badges.failingSources, tone: 'bad' },
    { href: '/reports', label: 'Reports', icon: 'chart', reviewer: true },
    { href: '/settings', label: 'Settings', icon: 'settings', admin: true },
  ];
  const visible = nav.filter((n) => (!n.admin || role === 'admin') && (!n.reviewer || role !== 'member'));
  const active = (href: string) => (href === '/' ? path === '/' : path.startsWith(href));
  const workerStale = me.data && (!me.data.workerSeenAt || Date.now() - new Date(me.data.workerSeenAt).getTime() > 5 * 60_000);

  useEffect(() => setMenu(false), [path]);

  return (
    <SessionProvider value={me}>
      <ToastProvider>
        <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-ink focus:px-3 focus:py-2 focus:text-white">Skip to content</a>
        <div className="min-h-dvh lg:pl-[232px]">
          {/* Sidebar (desktop) */}
          <aside className="fixed inset-y-0 left-0 z-30 hidden w-[232px] flex-col border-r border-line bg-[#fbfbf9] lg:flex">
            <Brand />
            <div className="px-3 pb-2"><QuickSearch /></div>
            <nav className="flex-1 space-y-0.5 px-3 py-2" aria-label="Main">
              {visible.map((n) => <NavLink key={n.href} item={n} active={active(n.href)} />)}
            </nav>
            <div className="border-t border-line p-3">
              {workerStale && (
                <div className="mb-2 flex items-center gap-2 rounded-md bg-bad-soft px-2.5 py-1.5 text-[12px] font-medium text-bad" role="alert">
                  <Icon name="alert" size={13} /> Worker not running
                </div>
              )}
              <UserMenu me={me.data} />
            </div>
          </aside>

          {/* Top bar (mobile) */}
          <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-line bg-canvas/90 px-4 backdrop-blur lg:hidden">
            <Brand compact />
            <div className="flex items-center gap-1">
              <Link href="/tenders?focus=search" className="rounded-lg p-2 text-ink-2 hover:bg-sunken" aria-label="Search tenders"><Icon name="search" size={18} /></Link>
              <button onClick={() => setMenu((v) => !v)} className="rounded-lg p-2 text-ink-2 hover:bg-sunken" aria-label="Menu" aria-expanded={menu}><Icon name="menu" size={18} /></button>
            </div>
          </header>
          {menu && (
            <div className="fixed inset-x-0 top-14 z-30 animate-[var(--animate-fade-in)] border-b border-line bg-surface p-3 shadow-[var(--shadow-pop)] lg:hidden">
              <nav className="grid gap-0.5" aria-label="Main">{visible.map((n) => <NavLink key={n.href} item={n} active={active(n.href)} />)}</nav>
              <div className="mt-2 border-t border-line pt-2"><UserMenu me={me.data} /></div>
            </div>
          )}

          <main id="main" className="mx-auto w-full max-w-[1280px] px-4 pb-28 pt-5 sm:px-6 lg:px-8 lg:pb-12 lg:pt-7">
            {workerStale && (
              <div className="mb-4 flex items-center gap-2 rounded-lg border border-[#f3cbc6] bg-bad-soft px-3 py-2 text-[13px] text-bad lg:hidden" role="alert">
                <Icon name="alert" size={14} /> The background worker has not checked in for 5 minutes. Collection and alerts are stopped.
              </div>
            )}
            {children}
          </main>

          {/* Bottom tabs (mobile) */}
          <nav className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden" aria-label="Quick">
            {visible.filter((n) => ['/', '/tenders', '/review', '/whatsapp', '/sources', '/add'].includes(n.href)).slice(0, 5).map((n) => (
              <Link key={n.href} href={n.href} className={cx('relative flex flex-col items-center gap-0.5 py-2 text-[10.5px] font-medium', active(n.href) ? 'text-ink' : 'text-muted')} aria-current={active(n.href) ? 'page' : undefined}>
                <Icon name={n.icon} size={19} />
                {n.label.split(' ')[0]}
                {!!n.badge && <span className={cx('num absolute right-[22%] top-1 min-w-4 rounded-full px-1 text-[10px] leading-4 text-white', n.tone === 'bad' ? 'bg-bad' : 'bg-ink')}>{n.badge}</span>}
              </Link>
            ))}
          </nav>
        </div>
      </ToastProvider>
    </SessionProvider>
  );
}

function Brand({ compact }: { compact?: boolean }) {
  return (
    <Link href="/" className={cx('flex items-center gap-2.5', compact ? '' : 'px-5 pb-4 pt-5')}>
      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-ink text-white">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M4 12h10M4 17h6" /><circle cx="18" cy="16" r="3" /></svg>
      </span>
      <span className="leading-tight">
        <span className="block text-[14px] font-semibold tracking-[-0.01em]">Tender Desk</span>
        {!compact && <span className="block text-[11.5px] text-muted">Northwind Digital</span>}
      </span>
    </Link>
  );
}

function NavLink({ item, active }: { item: NavItem; active: boolean }) {
  return (
    <Link
      href={item.href}
      aria-current={active ? 'page' : undefined}
      className={cx('flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] font-medium transition-colors', active ? 'bg-surface text-ink shadow-[var(--shadow-card)] ring-1 ring-line' : 'text-ink-2 hover:bg-sunken hover:text-ink')}
    >
      <Icon name={item.icon} size={16} className={active ? 'text-ink' : 'text-muted'} />
      <span className="flex-1">{item.label}</span>
      {!!item.badge && (
        <span className={cx('num min-w-5 rounded-full px-1.5 text-center text-[11px] font-semibold leading-5', item.tone === 'bad' ? 'bg-bad text-white' : 'bg-sunken text-ink-2 ring-1 ring-line')}>{item.badge}</span>
      )}
    </Link>
  );
}

/** Press "/" anywhere to search by tender number, title, buyer or document text. */
function QuickSearch() {
  const router = useRouter();
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) && !t.isContentEditable) {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <form
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        const v = ref.current?.value.trim();
        router.push(v ? `/tenders?view=all&q=${encodeURIComponent(v)}` : '/tenders');
        ref.current?.blur();
      }}
      className="relative"
    >
      <Icon name="search" size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
      <input ref={ref} type="search" placeholder="Search tenders" aria-label="Search tenders" className="h-8 w-full rounded-lg border border-line bg-surface pl-8 pr-8 text-[13px] placeholder:text-faint focus:border-brand focus:outline-none focus:ring-3 focus:ring-brand/15" />
      <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2"><Kbd>/</Kbd></span>
    </form>
  );
}

function UserMenu({ me }: { me: Me | undefined }) {
  const [open, setOpen] = useState(false);
  if (!me) return <div className="flex items-center gap-2.5 px-1"><Skeleton className="h-7 w-7 rounded-full" /><Skeleton className="w-24" /></div>;
  return (
    <div className="relative">
      <button onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1.5 text-left hover:bg-sunken" aria-expanded={open}>
        <Avatar name={me.user.name} size={28} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium">{me.user.name}</span>
          <span className="block text-[11.5px] capitalize text-muted">{me.user.role}</span>
        </span>
        <Icon name="chevronDown" size={14} className="text-muted" />
      </button>
      {open && (
        <div className="absolute bottom-full left-0 right-0 z-40 mb-1 animate-[var(--animate-fade-in)] rounded-xl border border-line bg-surface p-1 shadow-[var(--shadow-pop)] max-lg:bottom-auto max-lg:top-full max-lg:mt-1">
          <div className="px-2.5 py-2 text-[12px] text-muted">{me.user.email}</div>
          <Link href="/login?switch=1" className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] hover:bg-sunken"><Icon name="users" size={14} />Switch user (demo)</Link>
          <button
            onClick={async () => {
              await api('/auth/logout', { method: 'POST' });
              location.href = '/login';
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] hover:bg-sunken"
          >
            <Icon name="logout" size={14} />Sign out
          </button>
          {me.workerSeenAt && <div className="border-t border-line px-2.5 py-1.5 text-[11px] text-faint">Worker seen {formatIST(me.workerSeenAt)}</div>}
        </div>
      )}
    </div>
  );
}
