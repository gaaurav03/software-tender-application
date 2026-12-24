'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { SKIP_REASON_LABEL, SKIP_REASONS, TEAM_STATUS_LABEL, TEAM_STATUSES, WORK_TYPE_LABEL, WORK_TYPES, type SkipReason } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan } from '@/components/session';
import { AlertBadge, Closing, EligibilityBadge, Money, ScoreRing, SourceTag, TeamStatusBadge, WorkTypeTag } from '@/components/tender-bits';
import { Badge, Button, Card, Checkbox, cx, Dialog, EmptyState, ErrorState, Field, Input, LoadingRows, PageHeader, Segmented, Select, Spinner, Textarea, useAction } from '@/components/ui';
import { api, qs, useApi } from '@/lib/api';
import type { TenderListItem, UserLite } from '@/lib/types';

interface ListResponse { items: TenderListItem[]; nextCursor: string | null; total: number | null; }

const FILTER_KEYS = ['q', 'view', 'workType', 'teamStatus', 'scoreMin', 'valueMinLakh', 'valueMaxLakh', 'state', 'closing', 'source', 'assignee', 'eligibility', 'unknown', 'alert', 'newToday', 'sort'] as const;

function TendersInner() {
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const filters = useMemo(() => Object.fromEntries(FILTER_KEYS.map((k) => [k, sp.get(k) ?? ''])) as Record<(typeof FILTER_KEYS)[number], string>, [sp]);
  const view = (filters.view || 'software') as 'software' | 'rejected' | 'all';
  const sort = (filters.sort || 'newest') as 'newest' | 'closing' | 'score' | 'value';
  const query = qs({ ...filters, view, sort, limit: 25 });
  const list = useApi<ListResponse>(`/tenders${query}`);
  const [extra, setExtra] = useState<TenderListItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showFilters, setShowFilters] = useState(false);
  const [bulk, setBulk] = useState<'assign' | 'skip' | null>(null);
  const canReview = useCan('reviewer');
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setExtra([]);
    setCursor(list.data?.nextCursor ?? null);
    setSelected(new Set());
  }, [list.data]);
  useEffect(() => {
    if (sp.get('focus') === 'search') searchRef.current?.focus();
  }, [sp]);

  /** Filters stay in the page address so they can be shared. */
  const setFilter = (patch: Partial<Record<(typeof FILTER_KEYS)[number], string>>) => {
    const next = new URLSearchParams(sp.toString());
    next.delete('focus');
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    router.replace(`${path}${next.toString() ? `?${next}` : ''}`, { scroll: false });
  };
  const toggleIn = (key: 'teamStatus' | 'workType' | 'eligibility' | 'unknown' | 'alert', v: string) => {
    const cur = new Set(filters[key] ? filters[key].split(',') : []);
    if (cur.has(v)) cur.delete(v);
    else cur.add(v);
    setFilter({ [key]: [...cur].join(',') });
  };

  const items = [...(list.data?.items ?? []), ...extra];
  const loadMore = async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const r = await api<ListResponse>(`/tenders${qs({ ...filters, view, sort, limit: 25, cursor })}`);
      setExtra((x) => [...x, ...r.items]);
      setCursor(r.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  };

  const activeFilters = FILTER_KEYS.filter((k) => !['q', 'view', 'sort'].includes(k) && filters[k]);
  const allSelected = items.length > 0 && items.every((t) => selected.has(t.id));

  return (
    <>
      <PageHeader
        title="Tenders"
        description="Every tender collected, with its score, eligibility and where the team stands."
        actions={
          <>
            <a href={`/api/tenders/export.csv${query}`} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-3.5 text-sm font-medium hover:bg-sunken"><Icon name="download" size={15} />Export CSV</a>
            <Link href="/add" className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-ink px-3.5 text-sm font-medium text-white hover:bg-ink-2"><Icon name="plus" size={15} />Add tender</Link>
          </>
        }
      />

      <Card>
        {/* Toolbar */}
        <div className="flex flex-col gap-3 border-b border-line p-3 sm:p-4 lg:flex-row lg:items-center">
          <form className="relative flex-1" role="search" onSubmit={(e) => { e.preventDefault(); setFilter({ q: searchRef.current?.value.trim() ?? '' }); }}>
            <Icon name="search" size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
            <Input ref={searchRef} key={filters.q} defaultValue={filters.q} type="search" placeholder="Tender number, title, buyer or text inside documents" className="pl-9" aria-label="Search" />
          </form>
          <div className="flex flex-wrap items-center gap-2">
            <Segmented label="View" value={view} onChange={(v) => setFilter({ view: v === 'software' ? '' : v })} options={[{ value: 'software', label: 'Software' }, { value: 'rejected', label: 'Rejected' }, { value: 'all', label: 'All' }]} />
            <Select aria-label="Sort" value={sort} onChange={(e) => setFilter({ sort: e.target.value === 'newest' ? '' : e.target.value })} className="w-[150px]">
              <option value="newest">Newest first</option>
              <option value="closing">Closing soonest</option>
              <option value="score">Highest score</option>
              <option value="value">Highest value</option>
            </Select>
            <Button icon="filter" onClick={() => setShowFilters((v) => !v)} aria-expanded={showFilters} variant={showFilters || activeFilters.length ? 'primary' : 'secondary'}>
              Filters{activeFilters.length ? ` · ${activeFilters.length}` : ''}
            </Button>
          </div>
        </div>

        {showFilters && (
          <div className="grid animate-[var(--animate-fade-in)] gap-4 border-b border-line bg-[#fbfbf9] p-4 md:grid-cols-2 xl:grid-cols-4">
            <FilterGroup label="Team status">
              {TEAM_STATUSES.map((s) => <Chip key={s} on={filters.teamStatus.split(',').includes(s)} onClick={() => toggleIn('teamStatus', s)}>{TEAM_STATUS_LABEL[s]}</Chip>)}
            </FilterGroup>
            <FilterGroup label="Work type">
              {WORK_TYPES.map((w) => <Chip key={w} on={filters.workType.split(',').includes(w)} onClick={() => toggleIn('workType', w)}>{WORK_TYPE_LABEL[w]}</Chip>)}
            </FilterGroup>
            <FilterGroup label="Eligibility and alerts">
              {(['pass', 'pass_relaxation', 'unknown', 'fail'] as const).map((e) => <Chip key={e} on={filters.eligibility.split(',').includes(e)} onClick={() => toggleIn('eligibility', e)}>{{ pass: 'Eligible', pass_relaxation: 'Via relaxation', unknown: 'Needs checking', fail: 'Not eligible' }[e]}</Chip>)}
              {(['instant', 'closing_soon', 'digest', 'dashboard'] as const).map((a) => <Chip key={a} on={filters.alert.split(',').includes(a)} onClick={() => toggleIn('alert', a)}>{{ instant: 'Instant', closing_soon: 'Closing soon', digest: 'Digest', dashboard: 'Dashboard only' }[a]}</Chip>)}
            </FilterGroup>
            <FilterGroup label="Unknown fields">
              {(['value', 'deposit', 'closing'] as const).map((u) => <Chip key={u} on={filters.unknown.split(',').includes(u)} onClick={() => toggleIn('unknown', u)}>{{ value: 'Value not stated', deposit: 'Deposit not stated', closing: 'Closing uncertain' }[u]}</Chip>)}
            </FilterGroup>
            <div className="grid grid-cols-2 gap-3 md:col-span-2 xl:col-span-4 xl:grid-cols-6">
              <Field label="Closing">
                <Select value={filters.closing} onChange={(e) => setFilter({ closing: e.target.value })}>
                  <option value="">Any time</option><option value="3d">Within 3 days</option><option value="7d">Within 7 days</option><option value="30d">Within 30 days</option><option value="open">Still open</option><option value="closed">Closed</option>
                </Select>
              </Field>
              <Field label="Min score"><Input type="number" min={0} max={100} inputMode="numeric" defaultValue={filters.scoreMin} onBlur={(e) => setFilter({ scoreMin: e.target.value })} placeholder="0" /></Field>
              <Field label="Value from (₹ lakh)"><Input type="number" min={0} inputMode="decimal" defaultValue={filters.valueMinLakh} onBlur={(e) => setFilter({ valueMinLakh: e.target.value })} placeholder="5" /></Field>
              <Field label="Value to (₹ lakh)"><Input type="number" min={0} inputMode="decimal" defaultValue={filters.valueMaxLakh} onBlur={(e) => setFilter({ valueMaxLakh: e.target.value })} placeholder="500" /></Field>
              <Field label="State"><Input defaultValue={filters.state} onBlur={(e) => setFilter({ state: e.target.value.trim() })} placeholder="Maharashtra" /></Field>
              <Field label="Assignee">
                <Select value={filters.assignee} onChange={(e) => setFilter({ assignee: e.target.value })}>
                  <option value="">Anyone</option><option value="me">Me</option><option value="none">Unassigned</option>
                </Select>
              </Field>
            </div>
          </div>
        )}

        {/* Active filter summary */}
        {(activeFilters.length > 0 || filters.q) && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5 text-[12.5px]">
            <span className="text-muted">{list.data?.total ?? '…'} matching</span>
            {filters.q && <Badge tone="brand">“{filters.q}”</Badge>}
            {activeFilters.map((k) => <Badge key={k}>{labelFor(k, filters[k])}</Badge>)}
            <button className="ml-auto font-medium text-brand hover:underline" onClick={() => router.replace(view !== 'software' ? `${path}?view=${view}` : path)}>Clear all</button>
          </div>
        )}

        {/* Bulk bar */}
        {selected.size > 0 && canReview && (
          <div className="sticky top-14 z-20 flex flex-wrap items-center gap-2 border-b border-line bg-ink px-4 py-2 text-white lg:top-0">
            <span className="text-[13px] font-medium">{selected.size} selected</span>
            <div className="ml-auto flex gap-2">
              <Button size="sm" variant="secondary" icon="user" onClick={() => setBulk('assign')}>Assign</Button>
              <Button size="sm" variant="secondary" icon="x" onClick={() => setBulk('skip')}>Skip</Button>
              <Button size="sm" variant="ghost" className="text-white hover:bg-white/10 hover:text-white" onClick={() => setSelected(new Set())}>Clear</Button>
            </div>
          </div>
        )}

        {list.error && <ErrorState error={list.error} onRetry={list.reload} />}
        {list.loading && <LoadingRows rows={8} />}
        {!list.loading && !list.error && items.length === 0 && (
          <EmptyState icon="search" title={activeFilters.length || filters.q ? 'No tenders match these filters' : 'No tenders yet'} action={activeFilters.length || filters.q ? <Button onClick={() => router.replace(path)}>Clear filters</Button> : undefined}>
            {activeFilters.length || filters.q
              ? 'Try widening the filters, or switch to “All” to include rejected listings.'
              : 'Tenders appear here as soon as a portal check stores them. Check Sources if this stays empty.'}
          </EmptyState>
        )}

        {items.length > 0 && (
          <>
            {/* Desktop table */}
            <div className={cx('hidden overflow-x-auto lg:block', list.refreshing && 'opacity-60 transition-opacity')}>
              <table className="w-full text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line text-[12px] text-muted">
                    {canReview && <th className="w-10 py-2.5 pl-4"><Checkbox checked={allSelected} onChange={(v) => setSelected(v ? new Set(items.map((t) => t.id)) : new Set())} label={<span className="sr-only">Select all</span>} /></th>}
                    <th className="py-2.5 pl-4 font-medium">Score</th>
                    <th className="py-2.5 pr-4 font-medium">Tender</th>
                    <th className="py-2.5 pr-4 text-right font-medium">Value</th>
                    <th className="py-2.5 pr-4 text-right font-medium">Deposit</th>
                    <th className="py-2.5 pr-4 font-medium">Closing</th>
                    <th className="py-2.5 pr-4 font-medium">Eligibility</th>
                    <th className="py-2.5 pr-4 font-medium">Status</th>
                    <th className="py-2.5 pr-4 font-medium">Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {items.map((t) => (
                    <tr key={t.id} className={cx('group align-top transition-colors hover:bg-[#fbfbf9]', selected.has(t.id) && 'bg-brand-soft/50')}>
                      {canReview && (
                        <td className="py-3 pl-4">
                          <Checkbox checked={selected.has(t.id)} onChange={(v) => setSelected((s) => { const n = new Set(s); if (v) n.add(t.id); else n.delete(t.id); return n; })} label={<span className="sr-only">Select {t.title}</span>} />
                        </td>
                      )}
                      <td className="py-3 pl-4 pr-3"><ScoreRing score={t.score} level={t.alert_level} size={36} /></td>
                      <td className="max-w-[420px] py-3 pr-4">
                        <Link href={`/tenders/${t.id}`} className="font-medium text-ink hover:underline hover:decoration-line-strong hover:underline-offset-2">
                          <span className="line-clamp-2">{t.title}</span>
                        </Link>
                        <div className="mt-0.5 truncate text-[12px] text-muted">{t.buyer}{t.state ? ` · ${t.state}` : ''}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <WorkTypeTag type={t.work_type} />
                          {t.is_reverse_auction && <Badge tone="neutral">Price round</Badge>}
                          {t.is_limited && <Badge tone="warn">Limited tender</Badge>}
                          {t.pipeline_stage === 'documents' && <Badge tone="brand"><Spinner className="h-3 w-3" />Reading</Badge>}
                          {t.open_reviews > 0 && <Badge tone="warn">In review</Badge>}
                        </div>
                      </td>
                      <td className="py-3 pr-4 text-right"><Money paise={t.value_paise} compact /></td>
                      <td className="py-3 pr-4 text-right"><Money paise={t.deposit_paise} compact /></td>
                      <td className="py-3 pr-4"><Closing at={t.closing_at} timeStated={t.closing_time_stated} conflict={t.closing_conflict} /></td>
                      <td className="py-3 pr-4"><EligibilityBadge value={t.eligibility} short /></td>
                      <td className="py-3 pr-4">
                        <TeamStatusBadge status={t.team_status} />
                        <div className="mt-1 truncate text-[12px] text-muted">{t.assignee_name ?? 'Unassigned'}</div>
                      </td>
                      <td className="py-3 pr-4"><SourceTag sources={t.sources} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile cards */}
            <ul className="divide-y divide-line lg:hidden">
              {items.map((t) => (
                <li key={t.id} className="flex gap-3 px-4 py-3.5">
                  {canReview && <Checkbox checked={selected.has(t.id)} onChange={(v) => setSelected((s) => { const n = new Set(s); if (v) n.add(t.id); else n.delete(t.id); return n; })} label={<span className="sr-only">Select</span>} className="mt-2.5 self-start" />}
                  <Link href={`/tenders/${t.id}`} className="flex min-w-0 flex-1 gap-3">
                    <ScoreRing score={t.score} level={t.alert_level} size={38} />
                    <div className="min-w-0 flex-1">
                      <p className="line-clamp-2 text-[14px] font-medium leading-snug">{t.title}</p>
                      <p className="mt-0.5 truncate text-[12px] text-muted">{t.buyer}</p>
                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12.5px]">
                        <Closing at={t.closing_at} timeStated={t.closing_time_stated} compact />
                        <Money paise={t.value_paise} compact />
                        <EligibilityBadge value={t.eligibility} short />
                        <TeamStatusBadge status={t.team_status} />
                      </div>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>

            <div className="flex items-center justify-between border-t border-line px-4 py-3 text-[12.5px] text-muted">
              <span className="num">Showing {items.length}{list.data?.total !== null ? ` of ${list.data?.total}` : ''}</span>
              {cursor ? <Button size="sm" onClick={loadMore} loading={loadingMore}>Load more</Button> : <span>End of list</span>}
            </div>
          </>
        )}
      </Card>

      <BulkDialog mode={bulk} ids={[...selected]} onClose={() => setBulk(null)} onDone={() => { setBulk(null); setSelected(new Set()); void list.reload(); }} />
    </>
  );
}

function FilterGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <fieldset>
      <legend className="mb-2 text-[12px] font-medium text-muted">{label}</legend>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </fieldset>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} className={cx('h-7 rounded-full border px-2.5 text-[12.5px] font-medium transition-colors', on ? 'border-ink bg-ink text-white' : 'border-line-strong bg-surface text-ink-2 hover:border-[#c0beb5]')}>
      {children}
    </button>
  );
}

function labelFor(k: string, v: string) {
  const list = (x: string, map: Record<string, string>) => x.split(',').map((y) => map[y] ?? y).join(', ');
  switch (k) {
    case 'teamStatus': return list(v, TEAM_STATUS_LABEL);
    case 'workType': return list(v, WORK_TYPE_LABEL);
    case 'eligibility': return list(v, { pass: 'Eligible', pass_relaxation: 'Via relaxation', unknown: 'Needs checking', fail: 'Not eligible' });
    case 'alert': return list(v, { instant: 'Instant', closing_soon: 'Closing soon', digest: 'Digest', dashboard: 'Dashboard only' });
    case 'unknown': return list(v, { value: 'Value unknown', deposit: 'Deposit unknown', closing: 'Closing uncertain' });
    case 'closing': return { '3d': 'Closing ≤ 3 days', '7d': 'Closing ≤ 7 days', '30d': 'Closing ≤ 30 days', open: 'Open', closed: 'Closed' }[v] ?? v;
    case 'scoreMin': return `Score ≥ ${v}`;
    case 'valueMinLakh': return `Value ≥ ₹${v} lakh`;
    case 'valueMaxLakh': return `Value ≤ ₹${v} lakh`;
    case 'assignee': return v === 'me' ? 'Assigned to me' : v === 'none' ? 'Unassigned' : 'Assignee';
    case 'newToday': return 'New today';
    case 'state': return `State: ${v}`;
    case 'source': return `Source: ${v}`;
    default: return v;
  }
}

function BulkDialog({ mode, ids, onClose, onDone }: { mode: 'assign' | 'skip' | null; ids: string[]; onClose: () => void; onDone: () => void }) {
  const users = useApi<UserLite[]>(mode === 'assign' ? '/users' : null);
  const [assignee, setAssignee] = useState('');
  const [reasonCode, setReasonCode] = useState<SkipReason | ''>('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useAction();
  useEffect(() => { setError(null); setReasonCode(''); setReason(''); }, [mode]);
  const submit = async () => {
    if (mode === 'skip' && !reasonCode) return setError('Bulk skip needs one shared reason');
    const r = await run('bulk', () => api<{ results: { ok: boolean; message?: string }[] }>('/tenders/bulk', { method: 'POST', json: { ids, action: mode, assigneeId: assignee || null, reasonCode: reasonCode || undefined, reason: reason || undefined } }), (x) => {
      const failed = x.results.filter((y) => !y.ok).length;
      return failed ? `${x.results.length - failed} updated, ${failed} not allowed` : `${x.results.length} tenders updated`;
    }).catch(() => undefined);
    if (r) onDone();
  };
  return (
    <Dialog
      open={!!mode}
      onClose={onClose}
      title={mode === 'assign' ? `Assign ${ids.length} tenders` : `Skip ${ids.length} tenders`}
      description={mode === 'skip' ? 'One shared reason is saved with each decision.' : 'The assignee gets a WhatsApp message for each tender.'}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy === 'bulk'} onClick={submit}>{mode === 'assign' ? 'Assign' : 'Skip tenders'}</Button></>}
    >
      {mode === 'assign' ? (
        <Field label="Assignee">
          <Select value={assignee} onChange={(e) => setAssignee(e.target.value)}>
            <option value="">Unassigned</option>
            {users.data?.filter((u) => u.active).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
          </Select>
        </Field>
      ) : (
        <div className="space-y-3">
          <Field label="Reason" required error={error ?? undefined}>
            <Select value={reasonCode} invalid={!!error} onChange={(e) => { setReasonCode(e.target.value as SkipReason); setError(null); }}>
              <option value="">Choose a reason</option>
              {SKIP_REASONS.map((r) => <option key={r} value={r}>{SKIP_REASON_LABEL[r]}</option>)}
            </Select>
          </Field>
          <Field label="Note (optional)"><Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} /></Field>
        </div>
      )}
    </Dialog>
  );
}

export default function TendersPage() {
  return (
    <Suspense fallback={<Card><LoadingRows rows={8} /></Card>}>
      <TendersInner />
    </Suspense>
  );
}
