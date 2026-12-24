'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { formatIST, formatINR, parseIndianAmount, parseIndianDateTime } from '@tf/domain';
import { Icon } from '@/components/icons';
import { Button, Card, CardHeader, cx, Field, Input, Notice, PageHeader, Select, Textarea, useToast } from '@/components/ui';
import { api, ApiError } from '@/lib/api';

const SOURCES = ['GeM (by hand)', 'CPPP (captcha)', 'Maharashtra tenders (captcha)', 'Other NIC portal', 'Gujarat nProcure', 'Issuer website', 'Alert email', 'Private company'];

interface Similar { id: string; title: string; tenderNumber: string; }

export default function AddTenderPage() {
  const router = useRouter();
  const toast = useToast();
  const [form, setForm] = useState({ title: '', buyer: '', tenderNumber: '', closingAt: '', portalUrl: '', valueText: '', state: '', sourceLabel: SOURCES[1]!, note: '' });
  const [files, setFiles] = useState<File[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [dup, setDup] = useState<{ existingId?: string; title?: string; similar?: Similar[] } | null>(null);
  const [drag, setDrag] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => { setForm((f) => ({ ...f, [k]: e.target.value })); setErrors((x) => ({ ...x, [k]: '' })); };

  // Live previews use the same tested parsers as the server.
  const closing = form.closingAt.trim() ? parseIndianDateTime(form.closingAt) : null;
  const value = form.valueText.trim() ? parseIndianAmount(form.valueText) : null;

  const validate = () => {
    const e: Record<string, string> = {};
    if (form.title.trim().length < 5) e.title = 'Enter the tender title';
    if (form.buyer.trim().length < 2) e.buyer = 'Enter the buyer';
    if (!closing) e.closingAt = 'Enter the closing date';
    else if (!closing.ok) e.closingAt = 'Use day-month-year, for example 21-08-2026 11:00';
    else if (closing.at.getTime() < Date.now()) e.closingAt = 'That closing date has passed';
    if (value && !value.ok) e.valueText = 'Could not read this amount. Try “38 lakh” or “₹38,00,000”.';
    if (form.portalUrl && !/^https?:\/\//.test(form.portalUrl)) e.portalUrl = 'Enter a full address starting with https://';
    setErrors(e);
    return !Object.keys(e).length;
  };

  const submit = async (force = false) => {
    if (!validate()) return;
    setBusy(true);
    setDup(null);
    const fd = new FormData();
    for (const [k, v] of Object.entries(form)) if (v) fd.append(k, v);
    if (force) fd.append('force', 'true');
    for (const f of files) fd.append('files', f);
    try {
      const r = await api<{ id: string }>('/tenders', { method: 'POST', body: fd });
      toast({ tone: 'ok', title: 'Tender added', body: files.length ? 'Reading the documents and scoring it now.' : 'Scoring it now.' });
      router.push(`/tenders/${r.id}`);
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.code === 'DUPLICATE' || e.code === 'POSSIBLE_DUPLICATE') setDup(e.details as typeof dup);
        else if (Object.keys(e.fieldErrors).length) setErrors(e.fieldErrors);
        else toast({ tone: 'bad', title: e.message });
      }
    } finally {
      setBusy(false);
    }
  };

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    const next = [...files, ...Array.from(list)].slice(0, 10);
    const tooBig = next.find((f) => f.size > 200 * 1024 * 1024);
    if (tooBig) return setErrors((x) => ({ ...x, files: `${tooBig.name} is larger than 200 MB` }));
    setFiles(next);
    setErrors((x) => ({ ...x, files: '' }));
  };

  return (
    <>
      <PageHeader title="Add a tender" description="For captcha portals, alert emails and anything found by hand. It goes through the same reading and scoring as tenders found automatically." />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate>
          {dup?.existingId && (
            <Notice tone="warn" icon="alert" title="This tender is already stored" action={<Link href={`/tenders/${dup.existingId}`} className="text-[13px] font-medium underline">Open it</Link>}>
              Same tender number and buyer: “{dup.title}”. Nothing was saved.
            </Notice>
          )}
          {dup?.similar && (
            <Notice tone="warn" icon="alert" title="Similar tenders already exist" action={<Button size="sm" variant="primary" loading={busy} onClick={() => submit(true)}>Save anyway</Button>}>
              <ul className="mt-1 space-y-0.5">{dup.similar.map((s) => <li key={s.id}><Link href={`/tenders/${s.id}`} className="underline">{s.title}</Link> <span className="font-mono text-[11.5px]">{s.tenderNumber}</span></li>)}</ul>
            </Notice>
          )}

          <Card>
            <CardHeader title="Tender details" description="Title, buyer and closing date are required unless the uploaded document provides them." />
            <div className="grid gap-4 p-5 sm:grid-cols-2">
              <Field label="Title" required error={errors.title} htmlFor="title" className="sm:col-span-2"><Input id="title" value={form.title} invalid={!!errors.title} onChange={set('title')} placeholder="Development of web portal for …" /></Field>
              <Field label="Buyer" required error={errors.buyer} htmlFor="buyer"><Input id="buyer" value={form.buyer} invalid={!!errors.buyer} onChange={set('buyer')} placeholder="Organisation name" /></Field>
              <Field label="Tender number" htmlFor="number" hint="Used to check for duplicates"><Input id="number" value={form.tenderNumber} onChange={set('tenderNumber')} placeholder="2026_MAHA_123456_1" className="font-mono" /></Field>
              <Field label="Closing date and time (IST)" required htmlFor="closing" error={errors.closingAt} hint={closing?.ok ? <span className="text-ok">Reads as {formatIST(closing.at, closing.timeStated)}</span> : 'Day-month-year, e.g. 21-08-2026 11:00'}>
                <Input id="closing" value={form.closingAt} invalid={!!errors.closingAt} onChange={set('closingAt')} placeholder="21-08-2026 11:00" inputMode="numeric" />
              </Field>
              <Field label="Estimated value" htmlFor="value" error={errors.valueText} hint={value?.ok ? <span className="text-ok">Reads as {formatINR(value.paise)}</span> : 'Leave empty if not stated. Unknown is not zero.'}>
                <Input id="value" value={form.valueText} invalid={!!errors.valueText} onChange={set('valueText')} placeholder="38 lakh" />
              </Field>
              <Field label="Where you found it" required htmlFor="source">
                <Select id="source" value={form.sourceLabel} onChange={set('sourceLabel')}>{SOURCES.map((s) => <option key={s}>{s}</option>)}</Select>
              </Field>
              <Field label="State" htmlFor="state"><Input id="state" value={form.state} onChange={set('state')} placeholder="Maharashtra" /></Field>
              <Field label="Portal link" htmlFor="url" error={errors.portalUrl} className="sm:col-span-2"><Input id="url" type="url" value={form.portalUrl} invalid={!!errors.portalUrl} onChange={set('portalUrl')} placeholder="https://mahatenders.gov.in/…" /></Field>
              <Field label="Note for the team" htmlFor="note" className="sm:col-span-2"><Textarea id="note" value={form.note} onChange={set('note')} rows={2} /></Field>
            </div>
          </Card>

          <Card>
            <CardHeader title="Documents" description="PDF files are read page by page with evidence. Word, Excel and ZIP are stored for people to open." />
            <div className="p-5">
              <div
                onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files); }}
                className={cx('flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-8 text-center transition-colors', drag ? 'border-brand bg-brand-soft' : 'border-line-strong bg-canvas')}
              >
                <Icon name="upload" size={20} className="text-muted" />
                <p className="mt-2 text-[13.5px] font-medium">Drop files here, or <button type="button" className="text-brand underline" onClick={() => fileRef.current?.click()}>choose files</button></p>
                <p className="mt-0.5 text-[12px] text-muted">PDF, Word, Excel or ZIP · up to 10 files · 200 MB each</p>
                <input ref={fileRef} type="file" multiple accept=".pdf,.doc,.docx,.xls,.xlsx,.zip" className="sr-only" onChange={(e) => addFiles(e.target.files)} />
              </div>
              {errors.files && <p className="mt-2 text-[12.5px] text-bad" role="alert">{errors.files}</p>}
              {files.length > 0 && (
                <ul className="mt-3 divide-y divide-line rounded-lg border border-line">
                  {files.map((f, i) => (
                    <li key={`${f.name}-${i}`} className="flex items-center gap-3 px-3 py-2 text-[13px]">
                      <Icon name="file" size={15} className="text-muted" />
                      <span className="min-w-0 flex-1 truncate">{f.name}</span>
                      <span className="num text-[12px] text-muted">{(f.size / 1024).toFixed(0)} KB</span>
                      <button type="button" className="rounded p-1 text-muted hover:bg-sunken hover:text-ink" onClick={() => setFiles((x) => x.filter((_, j) => j !== i))} aria-label={`Remove ${f.name}`}><Icon name="x" size={14} /></button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Card>

          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => router.back()}>Cancel</Button>
            <Button type="submit" variant="primary" loading={busy} icon="plus">Add tender</Button>
          </div>
        </form>

        <aside className="space-y-4">
          <Card>
            <CardHeader title="Daily sweep for captcha portals" icon="check" />
            <div className="space-y-2 px-5 py-4 text-[13px] text-ink-2">
              <p>These portals hide their full lists behind a captcha. The system never solves or bypasses one.</p>
              <ol className="list-decimal space-y-1 pl-5 text-muted">
                <li>Open the portal and search for software work.</li>
                <li>Complete the captcha yourself.</li>
                <li>Add each matching tender here.</li>
                <li>Record the sweep on the Sources page.</li>
              </ol>
              <Link href="/sources#sweep" className="inline-flex items-center gap-1 pt-1 font-medium text-brand hover:underline">Open sweep checklist<Icon name="arrowRight" size={13} /></Link>
            </div>
          </Card>
          <Notice tone="neutral" icon="shield">Never paste a portal username, password or digital signature anywhere in this system.</Notice>
        </aside>
      </div>
    </>
  );
}
