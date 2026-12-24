'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { TEAM_STATUS_LABEL } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan } from '@/components/session';
import { Button, Card, CardHeader, Dialog, Input, Notice, useAction } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import type { TenderDetail, TenderListItem } from '@/lib/types';

/**
 * Duplicates across portals (PRD §6): a reviewer can join two tenders and split them again.
 * Joining is never automatic for similar tenders; this is the person doing it.
 */

/** Shown on a tender that was joined into another. Its decisions now happen on the kept tender. */
export function MergedBanner({ d, onChanged }: { d: TenderDetail; onChanged: () => void }) {
  const canReview = useCan('reviewer');
  const { busy, run } = useAction();
  const into = d.joined.find((j) => j.direction === 'merged_into');
  if (!into) return null;
  const split = async () => {
    await run('split', () => api(`/tenders/${d.tender.id}/split`, { method: 'POST' }), 'Split. This tender is separate again').catch(() => undefined);
    onChanged();
  };
  return (
    <Notice
      tone="neutral"
      icon="link"
      className="mb-5"
      title={<>Joined into <Link href={`/tenders/${into.id}`} className="font-mono underline">{into.tender_number}</Link></>}
      action={canReview ? <Button size="sm" icon="refresh" loading={busy === 'split'} onClick={split}>Split</Button> : undefined}
    >
      A reviewer marked this as the same tender. Its sightings now belong to the kept tender and its reminders have stopped. Facts and history stay here, and splitting restores everything.
    </Notice>
  );
}

/** Side card on the kept tender: what was joined into it, and a way to join another by hand. */
export function SameTenderCard({ d, onChanged }: { d: TenderDetail; onChanged: () => void }) {
  const canReview = useCan('reviewer');
  const { busy, run } = useAction();
  const [open, setOpen] = useState(false);
  const here = d.joined.filter((j) => j.direction === 'merged_here');
  if (d.joined.some((j) => j.direction === 'merged_into')) return null;
  if (!here.length && !canReview) return null;

  const split = async (id: string) => {
    await run(`split:${id}`, () => api(`/tenders/${id}/split`, { method: 'POST' }), 'Split. Both tenders are separate again').catch(() => undefined);
    onChanged();
  };

  return (
    <Card>
      <CardHeader title="Same tender elsewhere" icon="layers" />
      <div className="px-4 py-3 text-[13px]">
        {here.length > 0 ? (
          <ul className="space-y-2.5">
            {here.map((j) => (
              <li key={j.id} className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <Link href={`/tenders/${j.id}`} className="block truncate font-mono text-[12.5px] font-medium hover:underline">{j.tender_number}</Link>
                  <p className="truncate text-[12px] text-muted">{j.buyer}</p>
                </div>
                {canReview && <Button size="sm" loading={busy === `split:${j.id}`} onClick={() => split(j.id)}>Split</Button>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted">Not joined with any other listing.</p>
        )}
        {canReview && <Button size="sm" icon="link" className="mt-3 w-full" onClick={() => setOpen(true)}>Join a duplicate…</Button>}
      </div>
      {canReview && <JoinDialog open={open} onClose={() => setOpen(false)} d={d} onJoined={() => { setOpen(false); onChanged(); }} />}
    </Card>
  );
}

function JoinDialog({ open, onClose, d, onJoined }: { open: boolean; onClose: () => void; d: TenderDetail; onJoined: () => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<TenderListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<TenderListItem | null>(null);
  const { busy, run } = useAction();

  useEffect(() => {
    if (!open) return;
    setPick(null);
    setError(null);
    setQuery(d.tender.buyer.split(/[,(]/)[0]!.trim());
  }, [open, d.tender.buyer]);

  useEffect(() => {
    if (!open || query.trim().length < 3) { setResults(null); return; }
    const ctl = new AbortController();
    const h = setTimeout(() => {
      api<{ items: TenderListItem[] }>(`/tenders?view=all&limit=8&q=${encodeURIComponent(query.trim())}`, { signal: ctl.signal })
        .then((r) => { setResults(r.items.filter((x) => x.id !== d.tender.id)); setError(null); })
        .catch((e) => { if (!ctl.signal.aborted) setError(e instanceof ApiError ? e.message : 'Search failed'); });
    }, 250);
    return () => { clearTimeout(h); ctl.abort(); };
  }, [query, open, d.tender.id]);

  const join = async () => {
    if (!pick) return;
    await run('join', () => api(`/tenders/${d.tender.id}/join`, { method: 'POST', json: { mergeId: pick.id } }), `Joined ${pick.tender_number} into this tender`).catch(() => undefined);
    onJoined();
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Join a duplicate"
      description="Pick the listing of this same tender on another portal. Its sightings move here; you can split them again at any time."
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" icon="link" disabled={!pick} loading={busy === 'join'} onClick={join}>Join into this tender</Button></>}
    >
      <label htmlFor="join-q" className="mb-1.5 block text-[12.5px] font-medium text-ink-2">Search by tender number, title or buyer</label>
      <Input id="join-q" value={query} onChange={(e) => { setQuery(e.target.value); setPick(null); }} autoFocus placeholder="e.g. GEM/2026/B/7704518" />
      <div className="mt-3 max-h-72 overflow-y-auto rounded-lg border border-line">
        {error ? (
          <p className="px-3 py-4 text-[13px] text-bad">{error}</p>
        ) : results === null ? (
          <p className="px-3 py-4 text-[13px] text-muted">Type at least 3 characters.</p>
        ) : results.length === 0 ? (
          <p className="px-3 py-4 text-[13px] text-muted">No other tender matches “{query}”.</p>
        ) : (
          <ul role="listbox" aria-label="Matching tenders" className="divide-y divide-line">
            {results.map((r) => (
              <li key={r.id}>
                <button
                  role="option"
                  aria-selected={pick?.id === r.id}
                  onClick={() => setPick(r)}
                  className={`flex w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-sunken ${pick?.id === r.id ? 'bg-brand-soft' : ''}`}
                >
                  <Icon name={pick?.id === r.id ? 'check' : 'link'} size={14} className={`mt-0.5 shrink-0 ${pick?.id === r.id ? 'text-brand' : 'text-faint'}`} />
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-medium">{r.title}</span>
                    <span className="block truncate text-[12px] text-muted"><span className="font-mono">{r.tender_number}</span> · {r.buyer} · {TEAM_STATUS_LABEL[r.team_status]}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {pick && pick.buyer !== d.tender.buyer && (
        <Notice tone="warn" icon="alert" className="mt-3">The buyers differ (“{pick.buyer}”). Join only if it is the same tender.</Notice>
      )}
    </Dialog>
  );
}
