'use client';

import { useState } from 'react';
import { formatINR, formatIST, REMINDER_LABEL, TEAM_STATUS_LABEL, WORK_TYPE_LABEL, WORK_TYPES, type TeamStatus } from '@tf/domain';
import { Icon } from '@/components/icons';
import { useCan, useSession } from '@/components/session';
import { DateIST, NotStated } from '@/components/tender-bits';
import { Avatar, Badge, Button, Card, CardHeader, Checkbox, cx, Dialog, EmptyState, Field, Input, Notice, Select, Textarea, useAction, type Tone } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import type { ChecklistItem, EligibilityCheck, Fact, TenderDetail } from '@/lib/types';
import type { EvidenceTarget } from './evidence';

// ---------- score ----------

export function ScoreBreakdown({ d }: { d: TenderDetail }) {
  const a = d.assessment;
  if (!a) return <Card><CardHeader title="Score" icon="target" /><EmptyState icon="clock" title="Not assessed yet">The documents are still being read. The score appears when reading finishes.</EmptyState></Card>;
  if (a.work_type_status !== 'score' || !a.score_parts) {
    return (
      <Card>
        <CardHeader title="Why it is not scored" icon="target" />
        <div className="space-y-3 px-5 py-4 text-[13.5px]">
          <p><span className="font-medium">{WORK_TYPE_LABEL[a.work_type]}</span>{a.work_type_confidence !== null && <span className="text-muted"> · confidence {Number(a.work_type_confidence).toFixed(2)}</span>}</p>
          <ul className="list-disc space-y-1 pl-5 text-ink-2">{a.reasons.filter(Boolean).map((r, i) => <li key={i}>{r}</li>)}</ul>
          {a.work_type_status === 'review' && <Notice tone="warn" icon="inbox">In the review queue. A reviewer decides whether it is software work.</Notice>}
        </div>
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader
        title={<>Score <span className="num text-muted">{a.total}/100</span></>}
        description="Plain arithmetic in code. The AI supplies facts, never the score."
        icon="target"
      />
      <ul className="divide-y divide-line">
        {a.score_parts.map((p) => (
          <li key={p.key} className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1.5 px-5 py-3 sm:grid-cols-[150px_1fr_64px]">
            <span className="text-[13px] font-medium">{p.label}</span>
            <span className="num text-right text-[13px] font-semibold sm:order-last">{p.points}<span className="font-normal text-faint">/{p.max}</span></span>
            <div className="col-span-2 sm:col-span-1">
              <div className="h-1.5 overflow-hidden rounded-full bg-sunken" role="img" aria-label={`${p.points} of ${p.max}`}>
                <div className={cx('h-full rounded-full', p.points === p.max ? 'bg-ok' : p.points === 0 ? 'bg-bad' : p.points / p.max >= 0.6 ? 'bg-ink-2' : 'bg-warn')} style={{ width: `${(p.points / p.max) * 100}%` }} />
              </div>
              <p className="mt-1 text-[12px] text-muted">{p.reason}</p>
            </div>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-5 py-2.5 text-[12px] text-muted">
        <span>{a.reasons[0]}</span>
        <span>Rules v{a.rules_version} · Profile v{a.profile_version} · assessed {formatIST(a.created_at)}</span>
      </div>
    </Card>
  );
}

// ---------- eligibility ----------

const RESULT: Record<EligibilityCheck['result'], { label: string; tone: Tone; icon: 'check' | 'x' | 'info' }> = {
  pass: { label: 'Pass', tone: 'ok', icon: 'check' },
  pass_relaxation: { label: 'Pass by relaxation', tone: 'ok', icon: 'check' },
  fail: { label: 'Fail', tone: 'bad', icon: 'x' },
  unknown: { label: 'Unknown', tone: 'warn', icon: 'info' },
  info: { label: 'For a person to confirm', tone: 'neutral', icon: 'info' },
};

export function EligibilityTable({ d, onEvidence }: { d: TenderDetail; onEvidence: (t: EvidenceTarget) => void }) {
  const e = d.assessment?.eligibility;
  if (!e) return null;
  const factBy = new Map(d.facts.map((f) => [f.field, f]));
  return (
    <Card>
      <CardHeader title={e.label} description="The buyer makes the final decision. Declarations are for a person to confirm." icon="shield" />
      {e.missingProfile.length > 0 && (
        <div className="px-5 pt-4"><Notice tone="warn" icon="info" title="Company profile is incomplete">Eligibility stays “Needs checking” until an admin adds: {e.missingProfile.join(', ')}.</Notice></div>
      )}
      {/* Phones: one block per check. The four-column table needs at least a tablet width. */}
      <ul className="divide-y divide-line md:hidden">
        {e.checks.map((c) => {
          const f = c.factField ? factBy.get(c.factField) : undefined;
          const r = RESULT[c.result] ?? RESULT.unknown;
          return (
            <li key={c.key} className="space-y-1.5 px-4 py-3 text-[13px]">
              <div className="flex items-start justify-between gap-3">
                <span className="font-medium">{c.label}</span>
                <Badge tone={r.tone}><Icon name={r.icon} size={12} />{r.label}</Badge>
              </div>
              <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-ink-2">
                <dt className="text-[12px] text-muted">Tender asks</dt><dd>{c.requirement}</dd>
                <dt className="text-[12px] text-muted">Our figure</dt><dd>{c.ours}</dd>
              </dl>
              {c.note && <p className="text-[12px] text-muted">{c.note}</p>}
              {f?.document_id && f.page && (
                <button className="flex items-center gap-1 text-[12px] font-medium text-brand hover:underline" onClick={() => onEvidence({ documentId: f.document_id!, page: f.page!, quote: f.quote, label: c.label, fileName: f.file_name })}>
                  <Icon name="quote" size={11} />Evidence, page {f.page}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-left text-[13px]">
          <thead><tr className="border-b border-line text-[12px] text-muted"><th className="px-5 py-2.5 font-medium">Check</th><th className="py-2.5 pr-4 font-medium">Tender asks</th><th className="py-2.5 pr-4 font-medium">Our figure</th><th className="py-2.5 pr-5 font-medium">Result</th></tr></thead>
          <tbody className="divide-y divide-line">
            {e.checks.map((c) => {
              const f = c.factField ? factBy.get(c.factField) : undefined;
              const r = RESULT[c.result] ?? RESULT.unknown;
              return (
                <tr key={c.key} className="align-top">
                  <td className="px-5 py-3 font-medium">{c.label}</td>
                  <td className="max-w-[280px] py-3 pr-4 text-ink-2">
                    {c.requirement}
                    {f?.document_id && f.page && (
                      <button className="mt-1 flex items-center gap-1 text-[12px] font-medium text-brand hover:underline" onClick={() => onEvidence({ documentId: f.document_id!, page: f.page!, quote: f.quote, label: c.label, fileName: f.file_name })}>
                        <Icon name="quote" size={11} />Evidence, page {f.page}
                      </button>
                    )}
                  </td>
                  <td className="max-w-[220px] py-3 pr-4 text-ink-2">{c.ours}</td>
                  <td className="py-3 pr-5">
                    <Badge tone={r.tone}><Icon name={r.icon} size={12} />{r.label}</Badge>
                    {c.note && <p className="mt-1 max-w-[220px] text-[12px] text-muted">{c.note}</p>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// ---------- facts ----------

export const FACT_LABEL: Record<string, string> = {
  tender_number: 'Tender number', buyer: 'Buyer', ministry: 'Ministry', department: 'Department', office: 'Office', bid_packets: 'Bid packets', item_category: 'Item category',
  published_at: 'Published', closing_at: 'Closing date', opening_at: 'Opening date', prebid_at: 'Pre-bid meeting', prebid_venue: 'Pre-bid venue', query_deadline_at: 'Last date for questions', bid_validity_days: 'Bid validity',
  estimated_value: 'Estimated value', emd: 'Deposit (EMD)', epbg_percent: 'Performance guarantee', epbg_months: 'Guarantee duration', payment_terms: 'Payment terms', penalties: 'Penalties', tender_fee: 'Tender fee',
  scope_summary: 'Scope of work', technologies: 'Technologies', contract_period: 'Contract period', support_period: 'Support period', onsite: 'On-site staff', hosting: 'Hosting', source_code: 'Source code ownership', integrations: 'Integrations', deliverables: 'Deliverables', quantity: 'Quantity',
  turnover_requirement: 'Turnover required', experience_years: 'Experience required', similar_projects: 'Similar projects', certificates: 'Certificates', mse_relaxation: 'MSE relaxation', startup_relaxation: 'Startup relaxation', mse_emd_exempt: 'MSE deposit exemption', consortium: 'Consortium', subcontracting: 'Subcontracting', location: 'Location condition',
  evaluation_method: 'Evaluation method', technical_marks: 'Technical marks', reverse_auction_enabled: 'Reverse auction', demo: 'Demo or presentation', limited_tender: 'Limited tender',
  documents_required: 'Required documents', declarations: 'Declarations',
  title_rule: 'Title rule', listing_work_type: 'Work type from listing', document_work_type: 'Work type from documents', work_type: 'Work type (set by a person)',
};
const GROUPS: { title: string; fields: string[] }[] = [
  { title: 'Dates', fields: ['published_at', 'closing_at', 'opening_at', 'prebid_at', 'prebid_venue', 'query_deadline_at', 'bid_validity_days'] },
  { title: 'Money', fields: ['estimated_value', 'emd', 'mse_emd_exempt', 'epbg_percent', 'epbg_months', 'tender_fee', 'payment_terms', 'penalties'] },
  { title: 'Work', fields: ['scope_summary', 'technologies', 'deliverables', 'contract_period', 'support_period', 'onsite', 'hosting', 'source_code', 'integrations', 'quantity', 'document_work_type', 'listing_work_type', 'work_type'] },
  { title: 'Eligibility', fields: ['turnover_requirement', 'experience_years', 'similar_projects', 'certificates', 'mse_relaxation', 'startup_relaxation', 'consortium', 'subcontracting', 'location'] },
  { title: 'Evaluation', fields: ['evaluation_method', 'technical_marks', 'reverse_auction_enabled', 'demo', 'limited_tender'] },
  { title: 'Identity', fields: ['tender_number', 'buyer', 'ministry', 'department', 'office', 'bid_packets', 'item_category'] },
  { title: 'Submission', fields: ['documents_required', 'declarations'] },
];
const METHOD: Record<string, string> = { code: 'Read by code', ai: 'Read by AI, quote verified', person: 'Corrected by a person', listing: 'Portal listing', change_notice: 'Change notice' };

export function FactsPanel({ d, onEvidence, onChanged }: { d: TenderDetail; onEvidence: (t: EvidenceTarget) => void; onChanged: () => void }) {
  const canReview = useCan('reviewer');
  const [editing, setEditing] = useState<Fact | null>(null);
  const by = new Map(d.facts.filter((f) => f.field !== 'title_rule').map((f) => [f.field, f]));
  const grouped = GROUPS.map((g) => ({ ...g, facts: g.fields.map((f) => by.get(f)).filter((x): x is Fact => !!x) }));
  const placed = new Set(GROUPS.flatMap((g) => g.fields));
  const other = [...by.values()].filter((f) => !placed.has(f.field));
  if (other.length) grouped.push({ title: 'Other', fields: [], facts: other });
  const needs = d.facts.filter((f) => f.certainty !== 'certain' || f.needs_reconfirmation).length;

  if (!d.facts.length) return <Card><EmptyState icon="file" title="No facts yet">Facts appear once the bid document is read. Each one links to the page and sentence it came from.</EmptyState></Card>;

  return (
    <div className="space-y-4">
      <Notice tone="neutral" icon="quote">
        Every fact links to the page and sentence it came from. Without evidence a field stays unknown. {needs > 0 && <strong className="font-semibold text-warn">{needs} need checking.</strong>}
      </Notice>
      {grouped.filter((g) => g.facts.length).map((g) => (
        <Card key={g.title}>
          <CardHeader title={g.title} />
          <ul className="divide-y divide-line">
            {g.facts.map((f) => (
              <li key={f.id} className="grid gap-x-4 gap-y-1 px-5 py-3 sm:grid-cols-[180px_1fr_auto]">
                <span className="text-[12.5px] font-medium text-muted">{FACT_LABEL[f.field] ?? f.field.replace(/_/g, ' ')}</span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={cx('text-[13.5px]', f.value === null && 'text-faint italic')}>{f.display ?? 'Not stated'}</span>
                    {f.certainty === 'needs_checking' && <Badge tone="warn">Needs checking</Badge>}
                    {f.certainty === 'conflict' && <Badge tone="warn">Conflict</Badge>}
                    {f.needs_reconfirmation && <Badge tone="warn">Confirm again: a change notice affects this</Badge>}
                    {Array.isArray(f.flags) && f.flags.filter((x): x is string => typeof x === 'string').filter((x) => !x.startsWith('unparsed')).map((x) => <Badge key={x} tone="warn">{x.replace(/_/g, ' ')}</Badge>)}
                  </div>
                  {f.quote && (
                    <button
                      disabled={!f.document_id || !f.page}
                      onClick={() => f.document_id && f.page && onEvidence({ documentId: f.document_id, page: f.page, quote: f.quote, label: FACT_LABEL[f.field] ?? f.field, fileName: f.file_name })}
                      className="group mt-1 block max-w-full text-left text-[12.5px] text-muted enabled:hover:text-ink"
                    >
                      <span className="line-clamp-2">“{f.quote}”</span>
                      <span className="mt-0.5 inline-flex items-center gap-1 text-[11.5px] font-medium text-brand group-disabled:text-faint">
                        {f.page ? <><Icon name="file" size={11} />{f.file_name ?? 'Document'}, page {f.page}</> : METHOD[f.method] ?? f.method}
                      </span>
                    </button>
                  )}
                  {f.certainty === 'conflict' && f.earlier?.length ? (
                    <div className="mt-2 rounded-md border border-[#f1dcb2] bg-warn-soft px-2.5 py-1.5 text-[12px] text-warn">
                      Other official value: {f.earlier.map((e) => `${e.display} (${e.fileName ?? METHOD[e.method] ?? e.method}${e.page ? `, p. ${e.page}` : ''})`).join('; ')}. Reminders use the earlier closing date until a person resolves it.
                    </div>
                  ) : null}
                  {f.method === 'person' && f.correction_reason && <p className="mt-1 text-[12px] text-muted">{f.corrected_by_name ?? 'A reviewer'}: {f.correction_reason}</p>}
                </div>
                <div className="flex items-start gap-2 sm:justify-end">
                  <span className="text-[11.5px] text-faint">{METHOD[f.method] ?? f.method}</span>
                  {canReview && <Button size="sm" variant="ghost" onClick={() => setEditing(f)} aria-label={`Correct ${FACT_LABEL[f.field] ?? f.field}`}>Correct</Button>}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      ))}
      <CorrectFactDialog fact={editing} tenderId={d.tender.id} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged(); }} />
    </div>
  );
}

function CorrectFactDialog({ fact, tenderId, onClose, onSaved }: { fact: Fact | null; tenderId: string; onClose: () => void; onSaved: () => void }) {
  const [input, setInput] = useState('');
  const [reason, setReason] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const { busy, run } = useAction();
  const isWorkType = fact?.field === 'work_type' || fact?.field === 'document_work_type' || fact?.field === 'listing_work_type';
  const field = isWorkType ? 'work_type' : fact?.field;
  const hint = fact && ['closing_at', 'opening_at', 'prebid_at', 'published_at', 'query_deadline_at'].includes(fact.field) ? 'Day-month-year in IST, for example 21-08-2026 11:00' : fact && ['estimated_value', 'emd', 'tender_fee'].includes(fact.field) ? 'For example 38 lakh, ₹1,90,000 or Not required' : undefined;
  const save = async () => {
    try {
      await run('fact', () => api(`/tenders/${tenderId}/facts/${field}`, { method: 'PATCH', json: { input, reason } }), 'Correction saved. Re-scoring the tender.');
      setInput(''); setReason(''); setErrs({});
      onSaved();
    } catch (e) {
      if (e instanceof ApiError) setErrs(e.fieldErrors);
    }
  };
  return (
    <Dialog open={!!fact} onClose={onClose} size="sm" title={`Correct ${fact ? (FACT_LABEL[fact.field] ?? fact.field) : ''}`} description="Your value is kept during later reads. If a change notice affects it, you will be asked to confirm again."
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy === 'fact'} onClick={save}>Save correction</Button></>}>
      {fact && (
        <div className="space-y-3">
          <div className="rounded-lg bg-sunken px-3 py-2 text-[13px]"><span className="text-muted">Current: </span>{fact.display ?? 'Not stated'}</div>
          <Field label="Correct value" required error={errs.input} hint={hint}>
            {isWorkType ? (
              <Select value={input} invalid={!!errs.input} onChange={(e) => setInput(e.target.value)}>
                <option value="">Choose a work type</option>
                {WORK_TYPES.map((w) => <option key={w} value={w}>{WORK_TYPE_LABEL[w]}</option>)}
              </Select>
            ) : (
              <Input value={input} invalid={!!errs.input} onChange={(e) => setInput(e.target.value)} autoFocus />
            )}
          </Field>
          <Field label="Reason" required error={errs.reason}><Textarea value={reason} invalid={!!errs.reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="e.g. Corrigendum 2 on the portal moves the date" /></Field>
        </div>
      )}
    </Dialog>
  );
}

// ---------- documents ----------

const READ: Record<string, { label: string; tone: Tone }> = {
  pending: { label: 'Queued', tone: 'neutral' }, downloading: { label: 'Downloading', tone: 'brand' }, reading: { label: 'Reading', tone: 'brand' },
  read: { label: 'Read', tone: 'ok' }, failed: { label: 'Could not read', tone: 'bad' }, needs_manual: { label: 'Needs manual download', tone: 'warn' },
};

const UPLOAD_ACCEPT = '.pdf,.docx,.xlsx,.zip,.png,.jpg,.jpeg,.txt,.csv';
const FORMAT_LABEL: Record<string, string> = { pdf: 'PDF', docx: 'Word', xlsx: 'Excel', zip: 'ZIP', png: 'Image', jpeg: 'Image', text: 'Text' };

export function DocumentsPanel({ d, onChanged }: { d: TenderDetail; onChanged: () => void }) {
  const { busy, run } = useAction();
  const [replaces, setReplaces] = useState<string | null>(null);
  const open = async (id: string) => {
    const { url } = await api<{ url: string }>(`/documents/${id}/link`);
    window.open(url, '_blank', 'noopener');
  };
  const upload = async (file: File | undefined) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    if (replaces) fd.append('replaces', replaces);
    await run('upload', () => api(`/tenders/${d.tender.id}/documents`, { method: 'POST', body: fd }), 'Uploaded. Reading it now.').catch(() => undefined);
    setReplaces(null);
    onChanged();
  };
  return (
    <Card>
      <CardHeader
        title="Documents"
        description="Bid document, change notices and the attachments they link to, from approved portal addresses only. Read in a sandbox; the same file under a new name is not read twice."
        icon="file"
        actions={
          <label className={cx('inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 text-[13px] font-medium hover:bg-sunken', busy === 'upload' && 'pointer-events-none opacity-50')}>
            <Icon name="upload" size={14} />Upload file
            <input type="file" accept={UPLOAD_ACCEPT} className="sr-only" onChange={(e) => upload(e.target.files?.[0])} />
          </label>
        }
      />
      {d.documents.length === 0 ? (
        <EmptyState icon="file" title="No documents">Upload the bid document if the portal link needs a captcha or has expired.</EmptyState>
      ) : (
        <ul className="divide-y divide-line">
          {d.documents.map((doc) => (
            <li key={doc.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-canvas text-muted"><Icon name="file" size={16} /></span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13.5px] font-medium">{doc.file_name}</p>
                <p className="text-[12px] text-muted">
                  {{ bid: 'Bid document', corrigendum: 'Change notice', upload: 'Uploaded by a person', attachment: 'Attachment' }[doc.kind] ?? doc.kind}
                  {doc.parent_document_id ? ` linked from ${d.documents.find((x) => x.id === doc.parent_document_id)?.file_name ?? 'the bid document'}` : ''}
                  {doc.pages ? ` · ${doc.pages} ${doc.format === 'xlsx' ? 'sheet' : doc.format === 'zip' ? 'part' : 'page'}${doc.pages === 1 ? '' : 's'}` : ''}{doc.size_bytes ? ` · ${(doc.size_bytes / 1024).toFixed(0)} KB` : ''}{doc.read_at ? ` · read ${formatIST(doc.read_at)}` : ''}
                </p>
                {(doc.format || doc.ocr_pages > 0) && (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {doc.format && <Badge>{FORMAT_LABEL[doc.format] ?? doc.format.toUpperCase()}</Badge>}
                    {doc.ocr_pages > 0 && <Badge tone="warn">Scan · {doc.ocr_pages} page{doc.ocr_pages === 1 ? '' : 's'} read by OCR{doc.ocr_confidence !== null ? `, ${Math.round(doc.ocr_confidence * 100)}% confidence` : ''}</Badge>}
                  </div>
                )}
                {doc.notes?.length > 0 && <ul className="mt-1 space-y-0.5 text-[12px] text-muted">{doc.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
                {doc.error && <p className="mt-0.5 text-[12px] text-bad">{doc.error}</p>}
              </div>
              <Badge tone={READ[doc.read_status]?.tone ?? 'neutral'} dot>{READ[doc.read_status]?.label ?? doc.read_status}</Badge>
              {doc.mime ? <Button size="sm" icon="external" onClick={() => open(doc.id)}>Open</Button> : null}
              {['failed', 'needs_manual'].includes(doc.read_status) && (
                <label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-ink px-2.5 text-[13px] font-medium text-white hover:bg-ink-2" onClick={() => setReplaces(doc.id)}>
                  <Icon name="upload" size={14} />Upload readable copy
                  <input type="file" accept={UPLOAD_ACCEPT} className="sr-only" onChange={(e) => upload(e.target.files?.[0])} />
                </label>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------- checklist ----------

export function ChecklistPanel({ d, onChanged }: { d: TenderDetail; onChanged: () => void }) {
  const me = useSession().data;
  const canReview = useCan('reviewer');
  const [title, setTitle] = useState('');
  const [waiving, setWaiving] = useState<ChecklistItem | null>(null);
  const [waiveReason, setWaiveReason] = useState('');
  const { busy, run } = useAction();
  const canEdit = (i: ChecklistItem) => canReview || d.tender.assignee_id === me?.user.id || i.assignee_id === me?.user.id;
  const closing = d.tender.closing_at ? new Date(d.tender.closing_at) : null;

  const update = async (i: ChecklistItem, patch: Record<string, unknown>) => {
    await run(`item:${i.id}`, () => api(`/checklist-items/${i.id}`, { method: 'PATCH', json: { expectedVersion: i.version, ...patch } })).catch(() => undefined);
    onChanged();
  };
  const add = async () => {
    if (title.trim().length < 2) return;
    await run('add', () => api(`/tenders/${d.tender.id}/checklist`, { method: 'POST', json: { title, required: true } }), 'Item added').catch(() => undefined);
    setTitle('');
    onChanged();
  };

  const items = d.checklist;
  const required = items.filter((i) => i.required && i.state !== 'no_longer_listed');
  const done = required.filter((i) => i.state !== 'todo').length;

  return (
    <Card>
      <CardHeader
        title="Document checklist"
        description="Built from the tender’s required documents plus the company’s standing documents. A re-read never deletes someone’s work."
        icon="check"
        actions={items.length ? <span className="num text-[13px] font-medium">{done}/{required.length} done</span> : undefined}
      />
      {items.length > 0 && (
        <div className="px-5 pt-3">
          <div className="h-1.5 overflow-hidden rounded-full bg-sunken"><div className="h-full rounded-full bg-ok transition-all" style={{ width: `${required.length ? (done / required.length) * 100 : 0}%` }} /></div>
        </div>
      )}
      {items.length === 0 ? (
        <EmptyState icon="check" title="No checklist yet">The checklist is created when the team marks the tender Interested.</EmptyState>
      ) : (
        <ul className="divide-y divide-line pt-2">
          {items.map((i) => {
            const expiresBefore = i.expires_on && closing && new Date(i.expires_on).getTime() < closing.getTime();
            const gone = i.state === 'no_longer_listed';
            return (
              <li key={i.id} className={cx('flex items-start gap-3 px-5 py-2.5', gone && 'opacity-60')}>
                <Checkbox checked={i.state === 'done'} disabled={!canEdit(i) || gone || i.state === 'waived' || busy === `item:${i.id}`} onChange={(v) => update(i, { state: v ? 'done' : 'todo' })} label={<span className="sr-only">Done</span>} className="mt-0.5" />
                <div className="min-w-0 flex-1">
                  <p className={cx('text-[13.5px]', i.state === 'done' && 'text-muted line-through decoration-line-strong', i.state === 'waived' && 'text-muted')}>{i.title}</p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] text-muted">
                    <span>{i.origin === 'tender' ? `From the tender${i.source_page ? `, page ${i.source_page}` : ''}` : i.origin === 'standing' ? 'Company document' : 'Added by a person'}</span>
                    {!i.required && <span>Optional</span>}
                    {i.expires_on && <span className={expiresBefore ? 'font-medium text-bad' : ''}>{expiresBefore ? 'Expires before closing' : 'Valid until'} {formatIST(i.expires_on).split(',')[0]}</span>}
                    {i.state === 'waived' && <Badge tone="neutral">Waived: {i.waive_reason}</Badge>}
                    {gone && <Badge tone="neutral">No longer listed</Badge>}
                    {i.assignee_name && <span>· {i.assignee_name}</span>}
                  </div>
                </div>
                {canEdit(i) && !gone && (
                  i.state === 'waived'
                    ? <Button size="sm" variant="ghost" onClick={() => update(i, { state: 'todo' })}>Undo waive</Button>
                    : i.state === 'todo' && <Button size="sm" variant="ghost" onClick={() => { setWaiving(i); setWaiveReason(''); }}>Waive</Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <form className="flex gap-2 border-t border-line px-5 py-3" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add an item, e.g. Signed MAF from OEM" aria-label="New checklist item" />
        <Button type="submit" icon="plus" loading={busy === 'add'} disabled={title.trim().length < 2}>Add</Button>
      </form>
      <Dialog open={!!waiving} onClose={() => setWaiving(null)} size="sm" title="Waive this item" description={waiving?.title}
        footer={<><Button onClick={() => setWaiving(null)}>Cancel</Button><Button variant="primary" disabled={waiveReason.trim().length < 3} onClick={async () => { if (waiving) await update(waiving, { state: 'waived', waiveReason }); setWaiving(null); }}>Waive</Button></>}>
        <Field label="Reason" required hint="Waived items count as done for “Ready for approval”."><Textarea value={waiveReason} onChange={(e) => setWaiveReason(e.target.value)} rows={2} autoFocus /></Field>
      </Dialog>
    </Card>
  );
}

// ---------- activity ----------

const DATE_FIELDS = new Set(['closing_at', 'opening_at', 'start_at', 'published_at', 'prebid_at', 'query_deadline_at', 'submitted_at']);
function fmtChange(field: string, v: unknown): string {
  if (v === null || v === undefined || v === '') return 'Not stated';
  if (DATE_FIELDS.has(field) && typeof v === 'string') return formatIST(v);
  if (field.endsWith('_paise') && typeof v === 'number') return formatINR(v);
  if (field === 'team_status') return TEAM_STATUS_LABEL[v as TeamStatus] ?? String(v);
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
const REASON_LABEL: Record<string, string> = {
  first_seen: 'First seen', listing_update: 'Portal listing changed', corrigendum: 'Change notice', document_read: 'Document read', fact_correction: 'Fact corrected',
  team: 'Team update', merge: 'Joined', added_by_hand: 'Added by hand', assignee_deactivated: 'Assignee deactivated', system: 'System',
};

export function ActivityPanel({ d, onChanged }: { d: TenderDetail; onChanged: () => void }) {
  const [body, setBody] = useState('');
  const { busy, run } = useAction();
  const post = async () => {
    if (!body.trim()) return;
    await run('comment', () => api(`/tenders/${d.tender.id}/comments`, { method: 'POST', json: { body } })).catch(() => undefined);
    setBody('');
    onChanged();
  };
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Comments" icon="chat" />
        {d.comments.length === 0 && <p className="px-5 pt-4 text-[13px] text-muted">No comments yet.</p>}
        <ul className="space-y-4 px-5 pt-4">
          {d.comments.map((c) => (
            <li key={c.id} className="flex gap-3">
              <Avatar name={c.user_name} size={28} />
              <div className="min-w-0">
                <p className="text-[12.5px]"><span className="font-medium">{c.user_name}</span> <span className="text-muted">· {formatIST(c.created_at)}</span></p>
                <p className="mt-0.5 whitespace-pre-wrap text-[13.5px] text-ink-2">{c.body}</p>
              </div>
            </li>
          ))}
        </ul>
        <form className="mt-4 flex flex-col gap-2 border-t border-line px-5 py-3" onSubmit={(e) => { e.preventDefault(); void post(); }}>
          <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={2} placeholder="Add a comment for the team" aria-label="Comment" onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void post(); }} />
          <div className="flex items-center justify-between"><span className="text-[11.5px] text-faint">Ctrl + Enter to post</span><Button type="submit" size="sm" variant="primary" loading={busy === 'comment'} disabled={!body.trim()}>Post</Button></div>
        </form>
      </Card>

      <Card>
        <CardHeader title="Decision history" icon="flag" description="Never edited or deleted." />
        {d.decisions.length === 0 ? <p className="px-5 py-4 text-[13px] text-muted">No decisions yet.</p> : (
          <ol className="space-y-3 px-5 py-4">
            {d.decisions.map((x, i) => (
              <li key={i} className="flex gap-3 text-[13px]">
                <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-ink-2" />
                <div>
                  <p><span className="font-medium">{TEAM_STATUS_LABEL[x.from_status]}</span> → <span className="font-medium">{TEAM_STATUS_LABEL[x.to_status]}</span> <span className="text-muted">by {x.user_name ?? 'the system'} via {x.channel}</span></p>
                  {x.reason && <p className="text-muted">Reason: {x.reason.replace(/_/g, ' ')}</p>}
                  <p className="text-[12px] text-faint">{formatIST(x.created_at)}</p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </Card>

      <Card>
        <CardHeader title="Change history" icon="history" description="Every version with old and new values." />
        <ol className="divide-y divide-line">
          {d.versions.map((v) => (
            <li key={v.version} className="px-5 py-3">
              <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
                <Badge tone={v.reason === 'corrigendum' ? 'warn' : 'neutral'}>v{v.version}</Badge>
                <span className="font-medium">{REASON_LABEL[v.reason] ?? v.reason}</span>
                <span className="text-muted">{v.actor_name ? `by ${v.actor_name} · ` : ''}{formatIST(v.seen_at)}</span>
              </div>
              <ul className="mt-1.5 space-y-0.5 text-[12.5px]">
                {v.changes.filter((c) => c.field !== 'first_seen').map((c, i) => (
                  <li key={i} className="text-ink-2">
                    <span className="text-muted">{FACT_LABEL[c.field] ?? c.field.replace(/_/g, ' ')}:</span> <span className="text-faint line-through">{fmtChange(c.field, c.old)}</span> → <span className="font-medium">{fmtChange(c.field, c.new)}</span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      </Card>

      <Card>
        <CardHeader title="Messages and reminders" icon="bell" />
        <div className="grid gap-5 px-5 py-4 md:grid-cols-2">
          <div>
            <h3 className="mb-2 text-[12px] font-medium text-muted">Upcoming reminders</h3>
            {d.reminders.length === 0 ? <p className="text-[13px] text-muted">None scheduled.</p> : (
              <ul className="space-y-1.5 text-[13px]">{d.reminders.map((r) => <li key={r.id} className="flex justify-between gap-2"><span>{REMINDER_LABEL[r.type as keyof typeof REMINDER_LABEL] ?? r.type}</span><span className="num text-muted"><DateIST at={r.due_at} /></span></li>)}</ul>
            )}
          </div>
          <div>
            <h3 className="mb-2 text-[12px] font-medium text-muted">Sent</h3>
            {d.messages.length === 0 ? <p className="text-[13px] text-muted">No messages yet.</p> : (
              <ul className="space-y-1.5 text-[13px]">{d.messages.slice(0, 10).map((m, i) => <li key={i} className="flex justify-between gap-2"><span className="truncate">{m.type.replace(/_/g, ' ')} → {m.recipient ?? '—'} <span className="text-faint">({m.channel})</span></span><Badge tone={m.state === 'delivered' || m.state === 'read' ? 'ok' : m.state === 'failed' ? 'bad' : m.state === 'held' ? 'warn' : 'neutral'}>{m.state}</Badge></li>)}</ul>
            )}
          </div>
        </div>
      </Card>
    </div>
  );
}

export { NotStated };
