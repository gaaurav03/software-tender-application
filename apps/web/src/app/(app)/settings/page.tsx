'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { formatINR, formatIST, parseIndianAmount, WORK_TYPE_LABEL, type CompanyProfileData, type ScorableWorkType } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan, useSession } from '@/components/session';
import { Avatar, Badge, Button, Card, CardHeader, Checkbox, cx, Dialog, EmptyState, ErrorState, Field, Input, LoadingRows, Notice, PageHeader, Select, Tabs, Textarea, useAction } from '@/components/ui';
import { api, ApiError, useApi } from '@/lib/api';
import type { UserLite } from '@/lib/types';

type Tab = 'profile' | 'rules' | 'alerts' | 'users' | 'system';

export default function SettingsPage() {
  const isAdmin = useCan('admin');
  const [tab, setTab] = useState<Tab>('profile');
  if (!isAdmin) return <><PageHeader title="Settings" /><Card><EmptyState icon="shield" title="Admins only">Company profile, scoring, users and spending caps are managed by an admin.</EmptyState></Card></>;
  return (
    <>
      <PageHeader title="Settings" description="Company settings live in the database, never in code. Every change is versioned and audited." />
      <div className="mb-5 border-b border-line">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'profile', label: 'Company profile' }, { value: 'rules', label: 'Scoring and terms' }, { value: 'alerts', label: 'Alerts and limits' }, { value: 'users', label: 'Users' }, { value: 'system', label: 'System and drills' }]} />
      </div>
      {tab === 'profile' && <ProfileTab />}
      {tab === 'rules' && <RulesTab />}
      {tab === 'alerts' && <AlertsTab />}
      {tab === 'users' && <UsersTab />}
      {tab === 'system' && <SystemTab />}
    </>
  );
}

// ---------- profile ----------

/** The last five financial years, newest first, e.g. 2026-27 ... 2022-23 in Dec 2026 (FY starts 1 April). */
function recentFinancialYears(n = 5): string[] {
  const now = new Date(Date.now() + 5.5 * 3_600_000);
  const startYear = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  // The current FY has no audited figure yet, so start from the one before it.
  return Array.from({ length: n }, (_, i) => { const y = startYear - 1 - i; return `${y}-${String((y + 1) % 100).padStart(2, '0')}`; });
}

const splitList = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);

function ProfileTab() {
  const p = useApi<{ version: number; data: CompanyProfileData; history: { version: number; active_from: string; note: string; created_by: string | null }[] }>('/company-profile');
  const [draft, setDraft] = useState<CompanyProfileData | null>(null);
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { busy, run } = useAction();
  useEffect(() => { if (p.data) setDraft(structuredClone(p.data.data)); }, [p.data]);
  if (p.error) return <Card><ErrorState error={p.error} onRetry={p.reload} /></Card>;
  if (!draft || !p.data) return <Card><LoadingRows rows={4} /></Card>;
  const dirty = JSON.stringify(draft) !== JSON.stringify(p.data.data);
  const up = (patch: Partial<CompanyProfileData>) => setDraft((d) => ({ ...d!, ...patch }));
  const fieldError = (prefix: string) => Object.entries(errors).find(([k]) => k === `data.${prefix}` || k.startsWith(`data.${prefix}.`))?.[1];

  const save = async () => {
    try {
      await run('save', () => api<{ version: number; reassessing: number }>('/company-profile', { method: 'PUT', json: { data: draft, note } }), (r) => `Profile v${r.version} saved. Re-scoring ${r.reassessing} open tenders.`);
      setNote(''); setErrors({});
      void p.reload();
    } catch (e) {
      if (e instanceof ApiError) setErrors(e.fieldErrors);
    }
  };

  const years = Array.from(new Set([...recentFinancialYears(), ...Object.keys(draft.turnoverByFy)])).sort().reverse();
  const setTurnover = (fy: string, v: number | null) => {
    const next = { ...draft.turnoverByFy };
    if (v === null) delete next[fy]; else next[fy] = v; // a missing year is unknown, never zero
    up({ turnoverByFy: next });
  };
  const setReg = (i: number, patch: Partial<CompanyProfileData['registrations'][number]>) => up({ registrations: draft.registrations.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const setDoc = (i: number, patch: Partial<CompanyProfileData['standingDocuments'][number]>) => up({ standingDocuments: draft.standingDocuments.map((x, j) => (j === i ? { ...x, ...patch } : x)) });

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 xl:grid-cols-[minmax(0,1fr)_300px]">
      <div className="space-y-5">
        <Card>
          <CardHeader title="What we do" description="Skills drive the skills part of the score. States and value range drive location and value points." />
          <div className="grid gap-4 p-5 sm:grid-cols-2">
            <Field label="Company name" error={fieldError('name')}><Input value={draft.name} onChange={(e) => up({ name: e.target.value })} /></Field>
            <Field label="Incorporated on" hint="Used for years of experience" error={fieldError('incorporatedOn')}><Input type="date" value={draft.incorporatedOn ?? ''} onChange={(e) => up({ incorporatedOn: e.target.value || null })} /></Field>
            <Field label="Main skills" hint="Comma separated. A main skill match earns full skill points." error={fieldError('mainSkills')} className="sm:col-span-2"><Input value={draft.mainSkills.join(', ')} onChange={(e) => up({ mainSkills: splitList(e.target.value) })} /></Field>
            <Field label="Related skills" className="sm:col-span-2"><Input value={draft.relatedSkills.join(', ')} onChange={(e) => up({ relatedSkills: splitList(e.target.value) })} /></Field>
            <MoneyField label="Preferred value from" paise={draft.preferredValue.minPaise} onChange={(v) => v !== null && up({ preferredValue: { ...draft.preferredValue, minPaise: v } })} />
            <MoneyField label="Preferred value up to" paise={draft.preferredValue.maxPaise} onChange={(v) => v !== null && up({ preferredValue: { ...draft.preferredValue, maxPaise: v } })} error={fieldError('preferredValue')} />
            <Field label="Preferred states" hint="Empty means all India"><Input value={draft.preferredStates.join(', ')} onChange={(e) => up({ preferredStates: splitList(e.target.value) })} placeholder="All India" /></Field>
            <Field label="States where we can staff on-site"><Input value={draft.onsiteStates.join(', ')} onChange={(e) => up({ onsiteStates: splitList(e.target.value) })} placeholder="None" /></Field>
            <div className="sm:col-span-2"><Checkbox checked={draft.remotePreferred} onChange={(v) => up({ remotePreferred: v })} label="Remote work preferred" /></div>
          </div>
        </Card>

        <Card>
          <CardHeader title="Turnover by financial year" description="Eligibility uses the exact years each tender asks for. Leave a year empty if the figure is not final: it shows “Needs checking”, never Pass." />
          <div className="grid gap-3 p-5 sm:grid-cols-3 lg:grid-cols-5">
            {years.map((y) => <MoneyField key={y} label={`FY ${y}`} paise={draft.turnoverByFy[y] ?? null} allowEmpty onChange={(v) => setTurnover(y, v)} />)}
          </div>
        </Card>

        <Card>
          <CardHeader title="Registrations and certificates" description="A certificate that expires before a tender closes fails that check." actions={<Button size="sm" icon="plus" onClick={() => up({ registrations: [...draft.registrations, { type: '', number: null, validUntil: null }] })}>Add</Button>} />
          {fieldError('registrations') && <p className="px-5 pt-3 text-[12.5px] text-bad">{fieldError('registrations')}</p>}
          <ul className="divide-y divide-line">
            {draft.registrations.map((r, i) => (
              <li key={i} className="grid items-end gap-3 px-5 py-3 sm:grid-cols-[1fr_1fr_160px_auto]">
                <Field label="Type"><Input value={r.type} onChange={(e) => setReg(i, { type: e.target.value })} placeholder="Udyam (MSE)" /></Field>
                <Field label="Number"><Input value={r.number ?? ''} onChange={(e) => setReg(i, { number: e.target.value || null })} /></Field>
                <Field label="Valid until"><Input type="date" value={r.validUntil ?? ''} onChange={(e) => setReg(i, { validUntil: e.target.value || null })} /></Field>
                <Button size="sm" variant="ghost" icon="x" aria-label={`Remove ${r.type || 'registration'}`} onClick={() => up({ registrations: draft.registrations.filter((_, j) => j !== i) })} />
              </li>
            ))}
          </ul>
        </Card>

        <Card>
          <CardHeader title="Standing documents" description="Added to every checklist. “Expires before closing” is shown when relevant." actions={<Button size="sm" icon="plus" onClick={() => up({ standingDocuments: [...draft.standingDocuments, { title: '', expiresOn: null }] })}>Add</Button>} />
          <ul className="divide-y divide-line">
            {draft.standingDocuments.map((d, i) => (
              <li key={i} className="grid items-end gap-3 px-5 py-3 sm:grid-cols-[1fr_160px_auto]">
                <Field label="Document"><Input value={d.title} onChange={(e) => setDoc(i, { title: e.target.value })} /></Field>
                <Field label="Expires on"><Input type="date" value={d.expiresOn ?? ''} onChange={(e) => setDoc(i, { expiresOn: e.target.value || null })} /></Field>
                <Button size="sm" variant="ghost" icon="x" aria-label={`Remove ${d.title || 'document'}`} onClick={() => up({ standingDocuments: draft.standingDocuments.filter((_, j) => j !== i) })} />
              </li>
            ))}
          </ul>
        </Card>

        <Card>
          <CardHeader title="Completed projects" description="Used for similar-project experience." />
          <ul className="divide-y divide-line text-[13px]">
            {draft.projects.map((pr, i) => (
              <li key={i} className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5">
                <span><span className="font-medium">{pr.title}</span> <span className="text-muted">· {pr.client}</span></span>
                <span className="text-muted">{{ government: 'Government', psu: 'PSU', private: 'Private' }[pr.clientType]} · {formatINR(pr.valuePaise)}{pr.completedOn ? ` · ${pr.completedOn}` : ''}</span>
              </li>
            ))}
          </ul>
        </Card>
      </div>

      <div className="space-y-4 xl:sticky xl:top-6 xl:self-start">
        <Card>
          <CardHeader title={`Version ${p.data.version}`} description="Editing creates a new version. Open tenders are re-scored." />
          <div className="space-y-3 p-4">
            {Object.keys(errors).length > 0 && <Notice tone="bad" icon="alert">Some fields need attention.</Notice>}
            <Field label="What changed" required error={errors.note}><Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="e.g. FY 2025-26 audited turnover added" /></Field>
            <Button variant="primary" className="w-full" disabled={!dirty || note.trim().length < 3} loading={busy === 'save'} onClick={save}>Save as version {p.data.version + 1}</Button>
            {dirty && <Button variant="ghost" className="w-full" onClick={() => { setDraft(structuredClone(p.data!.data)); setErrors({}); }}>Discard changes</Button>}
          </div>
        </Card>
        <Card>
          <CardHeader title="History" icon="history" />
          <ol className="divide-y divide-line text-[12.5px]">
            {p.data.history.map((h) => <li key={h.version} className="px-4 py-2.5"><span className="font-medium">v{h.version}</span> · {h.note}<div className="text-faint">{h.created_by ?? 'system'} · {formatIST(h.active_from)}</div></li>)}
          </ol>
        </Card>
      </div>
    </div>
  );
}

function MoneyField({ label, paise, onChange, allowEmpty, error }: { label: string; paise: number | null; onChange: (v: number | null) => void; allowEmpty?: boolean; error?: string }) {
  const [text, setText] = useState(paise === null ? '' : formatINR(paise).replace('₹', ''));
  const [err, setErr] = useState('');
  useEffect(() => { setText(paise === null ? '' : formatINR(paise).replace('₹', '')); }, [paise]);
  return (
    <Field label={label} error={err || error} hint={paise === null ? 'Unknown' : undefined}>
      <Input value={text} invalid={!!(err || error)} onChange={(e) => setText(e.target.value)} placeholder={allowEmpty ? 'Unknown' : '5 lakh'}
        onBlur={() => {
          if (!text.trim()) { if (allowEmpty) onChange(null); return; }
          const a = parseIndianAmount(text);
          if (!a.ok) return setErr('Try “5 lakh” or “1,50,00,000”');
          setErr('');
          onChange(a.paise);
        }}
      />
    </Field>
  );
}

// ---------- rules ----------

interface Rules { version: number; points: Record<string, Record<string, number>>; thresholds: Record<string, number>; terms: { software: Record<string, string[]>; hardware: string[]; resale: string[]; otherServices: string[]; genericTitles: string[] }; [k: string]: unknown; }
interface Preview { compared: number; up: Moved[]; down: Moved[]; out: Moved[]; scoreChanged: number; }
interface Moved { id: string; title: string; oldTotal: number | null; newTotal: number; oldLevel: string; newLevel: string; }

const POINT_LABEL: Record<string, string> = {
  workType: 'Work type', skills: 'Skills', value: 'Value', eligibility: 'Eligibility', timeLeft: 'Time left', location: 'Location',
  custom_build: 'Custom build', support: 'Support', testing_integration: 'Testing and integration', staffing: 'Staffing', mixed: 'Mixed',
  main: 'Main skill', related: 'Related skill', notStated: 'Not stated', unknownToCompany: 'Unknown to company', inRange: 'Inside range', nearRange: 'Within 2× / half', outside: 'Outside',
  pass: 'All pass', passRelaxation: 'Via relaxation', unknown: 'Something unknown', fail: 'Any fail', tenPlus: '10+ days', fiveToNine: '5–9 days', twoToFour: '2–4 days', underTwo: 'Under 2 days', none: 'No closing date',
  remoteOrPreferred: 'Remote or preferred state', onsiteElsewhere: 'On-site elsewhere',
};

function RulesTab() {
  const r = useApi<{ rules: Rules; history: { version: number; created_at: string; note: string; created_by: string | null }[] }>('/rules');
  const [draft, setDraft] = useState<Rules | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const { busy, run } = useAction();
  useEffect(() => { if (r.data) setDraft(structuredClone(r.data.rules)); }, [r.data]);
  const dirty = !!draft && !!r.data && JSON.stringify(draft) !== JSON.stringify(r.data.rules);
  useEffect(() => setPreview(null), [draft]);
  if (r.error) return <Card><ErrorState error={r.error} onRetry={r.reload} /></Card>;
  if (!draft || !r.data) return <Card><LoadingRows rows={5} /></Card>;

  const setPoint = (group: string, key: string, v: number) => setDraft((d) => ({ ...d!, points: { ...d!.points, [group]: { ...d!.points[group], [key]: v } } }));
  const setThreshold = (key: string, v: number) => setDraft((d) => ({ ...d!, thresholds: { ...d!.thresholds, [key]: v } }));
  const maxTotal = Object.values(draft.points).reduce((a, g) => a + Math.max(...Object.values(g)), 0);

  const runPreview = async () => {
    setErr(null);
    try {
      const p = await run('preview', () => api<Preview>('/rules/preview', { method: 'POST', json: draft }));
      if (p) setPreview(p);
    } catch (e) {
      if (e instanceof ApiError) setErr(Object.values(e.fieldErrors)[0] ?? e.message);
    }
  };
  const save = async () => {
    await run('save', () => api<{ version: number }>('/rules', { method: 'PUT', json: { rules: draft, note } }), (x) => `Rules v${x.version} saved`).catch(() => undefined);
    setNote('');
    void r.reload();
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
      <div className="space-y-5">
        <Notice tone="neutral" icon="info">Rule changes are made by a person, previewed on the last 200 tenders, and saved as a new version. Each score uses one saved version from start to finish. Rules never change automatically.</Notice>
        <Card>
          <CardHeader title="Score points" description={<>Maximum possible: <span className={cx('num font-medium', maxTotal !== 100 && 'text-warn')}>{maxTotal}</span>{maxTotal !== 100 && ' (should be 100)'}</>} />
          <div className="grid gap-x-8 gap-y-5 p-5 md:grid-cols-2">
            {Object.entries(draft.points).map(([group, vals]) => (
              <fieldset key={group}>
                <legend className="mb-2 text-[13px] font-semibold">{POINT_LABEL[group] ?? group} <span className="num font-normal text-muted">max {Math.max(...Object.values(vals))}</span></legend>
                <div className="space-y-1.5">
                  {Object.entries(vals).map(([k, v]) => (
                    <label key={k} className="flex items-center justify-between gap-3 text-[13px]">
                      <span className="text-ink-2">{(group === 'workType' ? WORK_TYPE_LABEL[k as ScorableWorkType] : null) ?? POINT_LABEL[k] ?? k}</span>
                      <Input type="number" min={0} max={100} value={v} onChange={(e) => setPoint(group, k, Number(e.target.value))} className="h-8 w-20 text-right num" />
                    </label>
                  ))}
                </div>
              </fieldset>
            ))}
          </div>
        </Card>
        <Card>
          <CardHeader title="Alert levels and confidence" />
          <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
            {([['instantAlert', 'Instant alert score'], ['digest', 'Digest score'], ['closingSoonHours', 'Closing soon (hours)'], ['closingSoonMinPointsBeforeTime', 'Closing soon: min points before time left'], ['autoScoreConfidence', 'Work type confidence to score'], ['aiRejectConfidence', 'AI-only rejection confidence'], ['maxIndividualAlertsPerHour', 'Individual alerts per hour']] as const).map(([k, label]) => (
              <Field key={k} label={label}><Input type="number" step={k.includes('Confidence') ? 0.05 : 1} value={draft.thresholds[k] ?? ''} onChange={(e) => setThreshold(k, Number(e.target.value))} className="num" /></Field>
            ))}
          </div>
        </Card>
        <Card>
          <CardHeader title="Terms" description="Whole-word matching; short terms like ERP and MIS never match inside longer words. Non-software terms lower confidence and reject on the title only when no software term is present." />
          <div className="grid gap-4 p-5 md:grid-cols-2">
            {Object.entries(draft.terms.software).map(([k, list]) => <TermList key={k} label={`Software: ${k}`} list={list} onChange={(l) => setDraft((d) => ({ ...d!, terms: { ...d!.terms, software: { ...d!.terms.software, [k]: l } } }))} />)}
            <TermList label="Hardware" list={draft.terms.hardware} tone="bad" onChange={(l) => setDraft((d) => ({ ...d!, terms: { ...d!.terms, hardware: l } }))} />
            <TermList label="Resale" list={draft.terms.resale} tone="bad" onChange={(l) => setDraft((d) => ({ ...d!, terms: { ...d!.terms, resale: l } }))} />
            <TermList label="Other services" list={draft.terms.otherServices} tone="bad" onChange={(l) => setDraft((d) => ({ ...d!, terms: { ...d!.terms, otherServices: l } }))} />
            <TermList label="Generic titles (always read documents)" list={draft.terms.genericTitles} onChange={(l) => setDraft((d) => ({ ...d!, terms: { ...d!.terms, genericTitles: l } }))} />
          </div>
        </Card>
      </div>

      <div className="space-y-4 xl:sticky xl:top-6 xl:self-start">
        <Card>
          <CardHeader title={`Rules version ${r.data.rules.version}`} description={dirty ? 'Unsaved changes. Preview before saving.' : 'No changes'} />
          <div className="space-y-3 p-4">
            {err && <Notice tone="bad" icon="alert">{err}</Notice>}
            <Button className="w-full" icon="eye" disabled={!dirty} loading={busy === 'preview'} onClick={runPreview}>Preview on last 200 tenders</Button>
            {preview && (
              <div className="space-y-2 rounded-lg border border-line bg-canvas p-3 text-[12.5px]">
                <p className="text-muted">{preview.compared} compared · {preview.scoreChanged} score changes</p>
                <MoveList label="Move up" tone="ok" items={preview.up} />
                <MoveList label="Move down" tone="warn" items={preview.down} />
                <MoveList label="Drop to dashboard only" tone="bad" items={preview.out} />
                {!preview.up.length && !preview.down.length && !preview.out.length && <p>No tender changes alert level.</p>}
              </div>
            )}
            <Field label="What changed" required><Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} /></Field>
            <Button variant="primary" className="w-full" disabled={!dirty || !preview || note.trim().length < 3} title={!preview ? 'Preview the effect first' : undefined} loading={busy === 'save'} onClick={save}>Save as version {r.data.rules.version + 1}</Button>
            {dirty && <Button variant="ghost" className="w-full" onClick={() => setDraft(structuredClone(r.data!.rules))}>Discard</Button>}
          </div>
        </Card>
        <Card>
          <CardHeader title="History" icon="history" />
          <ol className="divide-y divide-line text-[12.5px]">{r.data.history.map((h) => <li key={h.version} className="px-4 py-2.5"><span className="font-medium">v{h.version}</span> · {h.note}<div className="text-faint">{h.created_by ?? 'system'} · {formatIST(h.created_at)}</div></li>)}</ol>
        </Card>
      </div>
    </div>
  );
}

function MoveList({ label, tone, items }: { label: string; tone: 'ok' | 'warn' | 'bad'; items: Moved[] }) {
  if (!items.length) return null;
  return (
    <div>
      <p className="mb-1 font-medium"><Badge tone={tone}>{items.length}</Badge> {label}</p>
      <ul className="space-y-0.5">{items.slice(0, 6).map((m) => <li key={m.id} className="truncate"><Link href={`/tenders/${m.id}`} className="hover:underline">{m.title}</Link> <span className="num text-muted">{m.oldTotal}→{m.newTotal}</span></li>)}</ul>
    </div>
  );
}

function TermList({ label, list, onChange, tone }: { label: string; list: string[]; onChange: (l: string[]) => void; tone?: 'bad' }) {
  const [text, setText] = useState(list.join(', '));
  useEffect(() => setText(list.join(', ')), [list]);
  return (
    <Field label={label}>
      <Textarea value={text} rows={3} className={cx('text-[12.5px]', tone === 'bad' && 'bg-bad-soft/30')} onChange={(e) => setText(e.target.value)} onBlur={() => onChange(text.split(',').map((s) => s.trim()).filter(Boolean))} />
    </Field>
  );
}

// ---------- alerts and limits ----------

interface SettingsData { settings: Record<string, Record<string, number | boolean | Record<string, number>>>; aiSpentTodayPaise: number; aiCalls: { provider: string; model: string; n: number; paise: number }[]; messages: { channel: string; state: string; n: number }[]; }

const SETTING_LABEL: Record<string, Record<string, string>> = {
  ai: { dailyCapPaise: 'Daily AI spending cap (paise)', paused: 'AI reading paused' },
  alerts: { alertWaitMinutes: 'Wait for document reading (minutes)', manualReminderHours: 'Manual reminder limit (hours)', helpEveryHours: 'Help message at most every (hours)', reviewQueueAlertHours: 'Review item alert after (working hours)', catchupInstantDays: 'Catch-up: instant alerts for closing within (days)' },
  health: { maxRejectedPercent: 'Invalid rows before failure (%)', maxTotalChangePercent: 'Portal total change before failure (%)', noNewTenderMinutes: 'No new GeM tender alarm (minutes)', maxPagesPerRun: 'Page cap per fast check', consecutiveFailuresToPause: 'Failed runs before pausing' },
  schedules: { fastMinutes: 'Fast check (minutes)', keywordMinutes: 'Keyword check (minutes)', followedMinutes: 'Followed tenders recheck (minutes)', followedFinalMinutes: 'Recheck in last 48 hours (minutes)' },
  whatsapp: { fallbackAfterMinutes: 'Email fallback after (minutes)', deliveryTimeoutMinutes: 'No delivery update before email (minutes)' },
};

function AlertsTab() {
  const s = useApi<SettingsData>('/settings');
  const { busy, run } = useAction();
  const [draft, setDraft] = useState<SettingsData['settings'] | null>(null);
  useEffect(() => { if (s.data) setDraft(structuredClone(s.data.settings)); }, [s.data]);
  if (s.error) return <Card><ErrorState error={s.error} onRetry={s.reload} /></Card>;
  if (!draft || !s.data) return <Card><LoadingRows rows={4} /></Card>;
  const cap = Number(draft.ai?.dailyCapPaise ?? 0);
  const pct = cap ? Math.min(100, (s.data.aiSpentTodayPaise / cap) * 100) : 0;
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="AI spending today" icon="sparkle" description="At 80% the admin is warned. At 100% AI reading pauses; collection continues with title rules and basic alerts." />
        <div className="px-5 py-4">
          <div className="flex items-baseline justify-between text-[13px]"><span className="num font-semibold">{formatINR(s.data.aiSpentTodayPaise)}</span><span className="num text-muted">of {formatINR(cap)}</span></div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-sunken"><div className={cx('h-full rounded-full', pct >= 100 ? 'bg-bad' : pct >= 80 ? 'bg-warn' : 'bg-ok')} style={{ width: `${pct}%` }} /></div>
          <p className="mt-2 text-[12px] text-muted">{s.data.aiCalls.length ? s.data.aiCalls.map((c) => `${c.provider}/${c.model}: ${c.n} calls, ${formatINR(c.paise)} (7 days)`).join(' · ') : 'No AI calls in 7 days. The deterministic reader is in use (no ANTHROPIC_API_KEY set).'}</p>
        </div>
      </Card>
      <div className="grid gap-5 lg:grid-cols-2">
        {Object.entries(SETTING_LABEL).map(([group, labels]) => (
          <Card key={group}>
            <CardHeader title={{ ai: 'AI', alerts: 'Alerts and reminders', health: 'Silent-failure detection', schedules: 'Schedules', whatsapp: 'WhatsApp delivery' }[group] ?? group}
              actions={<Button size="sm" variant="primary" loading={busy === group} disabled={JSON.stringify(draft[group]) === JSON.stringify(s.data!.settings[group])} onClick={() => run(group, () => api(`/settings/${group}`, { method: 'PUT', json: draft[group] }), 'Saved').then(() => s.reload()).catch(() => undefined)}>Save</Button>} />
            <div className="space-y-2.5 p-5">
              {Object.entries(labels).map(([k, label]) => {
                const v = draft[group]?.[k];
                return typeof v === 'boolean' ? (
                  <Checkbox key={k} checked={v} onChange={(x) => setDraft((d) => ({ ...d!, [group]: { ...d![group], [k]: x } }))} label={label} />
                ) : (
                  <label key={k} className="flex items-center justify-between gap-3 text-[13px]">
                    <span className="text-ink-2">{label}</span>
                    <Input type="number" min={0} value={typeof v === 'number' ? v : ''} onChange={(e) => setDraft((d) => ({ ...d!, [group]: { ...d![group], [k]: Number(e.target.value) } }))} className="h-8 w-28 text-right num" />
                  </label>
                );
              })}
            </div>
          </Card>
        ))}
      </div>
      <Card>
        <CardHeader title="Messages (30 days)" icon="chat" description="About ₹0.115 per utility message in India plus 18% GST; confirm against Meta’s current rate card." />
        <div className="flex flex-wrap gap-2 px-5 py-4">{s.data.messages.map((m) => <Badge key={`${m.channel}-${m.state}`} tone={m.state === 'failed' ? 'bad' : m.state === 'delivered' || m.state === 'read' ? 'ok' : 'neutral'}>{m.channel} · {m.state}: {m.n}</Badge>)}</div>
      </Card>
    </div>
  );
}

// ---------- users ----------

interface FullUser extends UserLite { phone: string | null; quiet_start: string; quiet_end: string; whatsapp_consent: boolean; whatsapp_opted_out_at: string | null; active: boolean; }

function UsersTab() {
  const users = useApi<FullUser[]>('/users');
  const me = useSession().data;
  const { busy, run } = useAction();
  const [invite, setInvite] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', phone: '', role: 'member' });
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState<FullUser | null>(null);
  const update = (u: FullUser, patch: Record<string, unknown>, msg: string) => run(`u:${u.id}`, () => api(`/users/${u.id}`, { method: 'PUT', json: patch }), msg).then(() => users.reload()).catch(() => undefined);
  const sorted = useMemo(() => users.data ?? [], [users.data]);
  return (
    <Card>
      <CardHeader title="Users" description="Only invited users can sign in. Phone numbers are in international format and unique." actions={<Button size="sm" variant="primary" icon="plus" onClick={() => setInvite(true)}>Invite</Button>} />
      {users.error && <ErrorState error={users.error} onRetry={users.reload} />}
      {users.loading && <LoadingRows rows={4} />}
      <ul className="divide-y divide-line">
        {sorted.map((u) => (
          <li key={u.id} className={cx('flex flex-wrap items-center gap-3 px-5 py-3', !u.active && 'opacity-55')}>
            <Avatar name={u.name} size={32} />
            <div className="min-w-[180px] flex-1">
              <p className="text-[13.5px] font-medium">{u.name}{u.id === me?.user.id && <span className="ml-1 text-[12px] font-normal text-muted">(you)</span>}</p>
              <p className="text-[12px] text-muted">{u.email} · <span className="font-mono">{u.phone ?? 'no phone'}</span></p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[12px]">
              {u.whatsapp_opted_out_at ? <Badge tone="warn">Replied STOP</Badge> : u.whatsapp_consent ? <Badge tone="ok">WhatsApp on</Badge> : <Badge>No consent</Badge>}
              <span className="text-muted">Quiet {u.quiet_start}–{u.quiet_end}</span>
              <Select aria-label="Role" value={u.role} disabled={!u.active || busy === `u:${u.id}`} onChange={(e) => update(u, { role: e.target.value }, 'Role updated')} className="h-8 w-[120px] text-[13px]">
                <option value="admin">Admin</option><option value="reviewer">Reviewer</option><option value="member">Member</option>
              </Select>
              {u.active ? <Button size="sm" variant="ghost" disabled={u.id === me?.user.id} onClick={() => setConfirm(u)}>Deactivate</Button> : <Badge>Deactivated</Badge>}
            </div>
          </li>
        ))}
      </ul>
      <Dialog open={invite} onClose={() => setInvite(false)} size="sm" title="Invite a person"
        footer={<><Button onClick={() => setInvite(false)}>Cancel</Button><Button variant="primary" loading={busy === 'invite'} onClick={async () => {
          try { await run('invite', () => api('/users', { method: 'POST', json: form }), 'Invited'); setInvite(false); setForm({ name: '', email: '', phone: '', role: 'member' }); setErrs({}); void users.reload(); }
          catch (e) { if (e instanceof ApiError) setErrs(e.fieldErrors); }
        }}>Invite</Button></>}>
        <div className="space-y-3">
          <Field label="Name" required error={errs.name}><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Work email" required error={errs.email}><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
          <Field label="WhatsApp number" error={errs.phone} hint="International format, e.g. +919812345678"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="font-mono" /></Field>
          <Field label="Role"><Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}><option value="member">Member</option><option value="reviewer">Reviewer</option><option value="admin">Admin</option></Select></Field>
        </div>
      </Dialog>
      <Dialog open={!!confirm} onClose={() => setConfirm(null)} size="sm" title={`Deactivate ${confirm?.name}?`} description="They lose access immediately and their number can no longer act on tenders. Their open tenders become unassigned and you are told."
        footer={<><Button onClick={() => setConfirm(null)}>Cancel</Button><Button variant="danger" loading={!!confirm && busy === `u:${confirm.id}`} onClick={async () => { if (confirm) await update(confirm, { active: false }, 'Deactivated'); setConfirm(null); }}>Deactivate</Button></>} />
    </Card>
  );
}

// ---------- system ----------

function SystemTab() {
  const jobs = useApi<{ failed: { id: string; name: string; data: unknown; output: { message?: string } | null; retry_count: number; completed_on: string | null }[]; queues: { name: string; waiting: number; active: number; oldest: string | null }[] }>('/jobs/failed', { refreshMs: 10_000 });
  const auditLog = useApi<{ id: number; action: string; record_type: string; record_id: string | null; created_at: string; user_name: string | null }[]>('/audit');
  const { busy, run } = useAction();
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="Failure drills" icon="zap" description="From PRD §13. Each one is safe to run on this demo." />
        <ul className="divide-y divide-line text-[13px]">
          {[
            ['Return a captcha page from the fake GeM server', 'The source pauses and the admin is alerted.', 'npm run drill -- captcha'],
            ['Return a normal page with zero rows', 'The run fails and no tender is closed.', 'npm run drill -- empty'],
            ['Stop the worker for 6 hours', 'It catches up with one summary; only tenders closing soon alert individually.', 'npm run drill -- catchup'],
            ['Make WhatsApp unavailable', 'Emails go out and no duplicates follow.', 'npm run drill -- whatsapp'],
            ['Change a closing date 2 hours before a reminder', 'Only the new date is used.', 'npm run drill -- corrigendum'],
            ['Make the AI provider unavailable', 'Listings still arrive and basic alerts still work.', 'npm run test:integration'],
            ['Reach the AI spending cap', 'Collection continues and the admin is told.', 'npm run test:integration'],
            ["Restore yesterday's backup to a new database", 'The dashboard opens on the restored copy.', 'npm run backup:restore-drill'],
            ['Replace the whole Maharashtra home page between two checks', 'A possible gap is recorded on the Sources page.', 'npm run drill -- gap'],
          ].map(([t, r, how]) => (
            <li key={t} className="grid gap-1 px-5 py-3 md:grid-cols-[1fr_1fr_auto] md:items-center md:gap-4">
              <span className="font-medium">{t}</span><span className="text-muted">{r}</span><code className="rounded bg-sunken px-2 py-1 font-mono text-[11.5px] text-ink-2">{how}</code>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2 border-t border-line px-5 py-3">
          <Button size="sm" icon="send" loading={busy === 'digest'} onClick={() => run('digest', () => api<{ sent: number }>('/digest/send', { method: 'POST' }), 'Digest queued').catch(() => undefined)}>Send digest now</Button>
        </div>
      </Card>
      <Card>
        <CardHeader title="Job queues" icon="layers" description="Failed jobs retry five times with growing delays, then wait here with their error." />
        {jobs.error && <ErrorState error={jobs.error} onRetry={jobs.reload} />}
        <div className="flex flex-wrap gap-2 px-5 py-4">{jobs.data?.queues.filter((q) => !q.name.startsWith('__')).map((q) => <Badge key={q.name} tone={q.waiting > 20 ? 'warn' : 'neutral'}>{q.name}: {q.waiting} waiting{q.active ? `, ${q.active} running` : ''}</Badge>)}</div>
        {jobs.data && jobs.data.failed.length === 0 ? <p className="border-t border-line px-5 py-3 text-[13px] text-muted"><Icon name="check" size={13} className="mr-1 inline text-ok" />No failed jobs.</p> : (
          <ul className="divide-y divide-line border-t border-line">
            {jobs.data?.failed.map((j) => (
              <li key={j.id} className="flex flex-wrap items-center gap-3 px-5 py-2.5 text-[12.5px]">
                <code className="font-mono">{j.name}</code>
                <span className="min-w-0 flex-1 truncate text-bad">{j.output?.message ?? 'Failed'}</span>
                <span className="text-muted">{j.retry_count} retries · {j.completed_on ? formatIST(j.completed_on) : ''}</span>
                <Button size="sm" icon="refresh" loading={busy === j.id} onClick={() => run(j.id, () => api(`/jobs/${j.name}/${j.id}/retry`, { method: 'POST' }), 'Retry queued').then(() => jobs.reload()).catch(() => undefined)}>Retry</Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="Audit log" icon="history" description="Append only." />
        <ul className="scrollbar-thin max-h-[420px] divide-y divide-line overflow-y-auto text-[12.5px]">
          {auditLog.data?.map((a) => <li key={a.id} className="flex flex-wrap gap-x-3 px-5 py-2"><span className="num text-faint">{formatIST(a.created_at)}</span><span className="font-medium">{a.user_name ?? 'system'}</span><code className="font-mono text-ink-2">{a.action}</code><span className="text-muted">{a.record_type}</span></li>)}
        </ul>
      </Card>
    </div>
  );
}
